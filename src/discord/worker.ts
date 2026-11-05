import { ModelError, type RecordAudit } from "../ai/model.ts";
import type { PeerPolicy } from "../config.ts";
import type { Conversation } from "../ai/conversation.ts";
import type { PostgresStore } from "../db/store.ts";
import { JournalError, type Journal } from "../logging/journal.ts";
import { temporaryError, thinkingText, type Turn } from "../types.ts";
import type { ConversationContext } from "./context.ts";
import { DeliveryRejected, type DiscordGateway } from "./gateway.ts";

const nonceWindowMs = 60_000;
const maxSendAttempts = 2;
const expired = (startedAt: string | null) => !!startedAt &&
  Date.now() - Date.parse(startedAt) >= nonceWindowMs;

class ScopeChanged extends Error {}

export class ChatWorker {
  constructor(
    private readonly store: Pick<PostgresStore, "next" | "startSending" | "channelMatches"> &
      Partial<Pick<PostgresStore, "claimPeerTurn">>,
    private readonly journal: Pick<Journal, "commit">,
    private readonly discord: Pick<DiscordGateway, "inspect" | "send" | "edit" | "findThinking" | "discardThinking">,
    private readonly context: Pick<ConversationContext, "build">,
    private readonly conversation: Pick<Conversation, "run">,
    private readonly peers?: PeerPolicy,
  ) {}

  async tick() {
    const turn = await this.store.next();
    if (!turn) return;
    if (turn.state === "processing") await this.generate(turn);
    else await this.deliver(turn);
  }

  private audit(turnId: string): RecordAudit {
    return (event) => this.journal.commit({ kind: "audit", turnId, event });
  }

  private async currentScope(turn: Turn) {
    const automaticMessageTime = turn.trigger === "installed" || turn.message.isBot ? turn.message.createdAt : undefined;
    if (!(await this.store.channelMatches(turn.scope, automaticMessageTime))) return false;
    const observed = await this.discord.inspect(turn.scope);
    if (!observed) return false;
    if (observed.adult !== turn.scope.adult) {
      await this.journal.commit({ kind: "channel", channel: observed });
      return false;
    }
    return this.store.channelMatches(turn.scope, automaticMessageTime);
  }

  private async generate(turn: Turn) {
    const audit = this.audit(turn.id);
    const requireCurrentScope = async () => {
      await audit({ stage: "channel_scope", outcome: "started" });
      if (!(await this.currentScope(turn))) throw new ScopeChanged();
      await audit({ stage: "channel_scope", outcome: "confirmed" });
    };
    let acknowledged = false;
    const automatic = turn.trigger === "installed" || turn.message.isBot;
    const onAutomaticReply = async () => {
      await requireCurrentScope();
      acknowledged = await this.showThinking(turn);
    };
    let result: Awaited<ReturnType<Conversation["run"]>>;
    try {
      await requireCurrentScope();
      if (turn.message.isBot) {
        const reservation = this.peers && this.store.claimPeerTurn
          ? await this.store.claimPeerTurn(turn, this.peers) : { allowed: false, reason: "peer_disabled" };
        await audit({ stage: "peer_gate", outcome: reservation.allowed ? "allowed" : "blocked", data: reservation });
        if (!reservation.allowed) {
          await audit({ stage: "decision", outcome: "skip", data: { reason: reservation.reason } });
          await this.journal.commit({ kind: "finish", turnId: turn.id, outcome: "skipped", data: { reason: reservation.reason } });
          return;
        }
      }
      if (!automatic) acknowledged = await this.showThinking(turn);
      const context = await this.context.build(turn, audit);
      result = await this.conversation.run(turn, context, audit, requireCurrentScope,
        automatic ? onAutomaticReply : undefined);
    } catch (error) {
      if (error instanceof JournalError) throw error;
      await this.journal.commit({
        kind: "finish", turnId: turn.id, outcome: "failed",
        reply: !(error instanceof ScopeChanged) && (!automatic || acknowledged)
          ? temporaryError : undefined,
        data: { reason: error instanceof ScopeChanged ? "scope_or_installation_changed" :
          error instanceof ModelError ? error.message : "context_or_platform_failure" },
      });
      return;
    }
    await this.journal.commit({ kind: "finish", turnId: turn.id, ...result });
  }

  private async showThinking(turn: Turn) {
    await this.journal.commit({ kind: "thinking", turnId: turn.id, outcome: "started" });
    let message;
    try {
      message = await this.discord.send(turn.scope.channelId, turn.id, thinkingText);
    } catch (error) {
      const rejected = error instanceof DeliveryRejected;
      await this.journal.commit({
        kind: "thinking", turnId: turn.id, outcome: rejected ? "rejected" : "uncertain",
      });
      return !rejected;
    }
    await this.journal.commit({
      kind: "thinking", turnId: turn.id, outcome: "posted", messageId: message.id,
    });
    return true;
  }

  private async findThinking(turn: Turn) {
    if (turn.thinkingId) return turn.thinkingId;
    if (!turn.thinkingStartedAt) return undefined;
    let messageId: string | undefined;
    try {
      messageId = await this.discord.findThinking(turn.scope.channelId, turn.id, turn.thinkingStartedAt);
    } catch {
      await this.audit(turn.id)({ stage: "thinking", outcome: "lookup_failed" });
    }
    if (messageId) {
      await this.journal.commit({ kind: "thinking", turnId: turn.id, outcome: "posted", messageId });
    }
    return messageId;
  }

  private async discardThinking(turn: Turn, messageId: string | undefined) {
    if (!messageId) return;
    let outcome;
    try {
      const deleted = await this.discord.discardThinking(turn.scope.channelId, messageId);
      outcome = deleted ? "discarded" : "discard_not_needed";
    } catch {
      outcome = "discard_failed";
    }
    await this.audit(turn.id)({ stage: "thinking", outcome, data: { messageId } });
  }

  private async deliver(turn: Turn) {
    const audit = this.audit(turn.id);
    const thinkingId = await this.findThinking(turn);
    const uncertain = turn.state === "sending" || (!!turn.thinkingStartedAt && !thinkingId);
    const failure = uncertain ? "delivery_unknown" : "delivery_failed";
    const nonceExpired = () => !thinkingId &&
      (expired(turn.thinkingStartedAt) || expired(turn.sendStartedAt));
    if (turn.sendAttempts >= maxSendAttempts || nonceExpired()) {
      await this.discardThinking(turn, thinkingId);
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "nonce_retry_expired_or_exhausted" } });
      return;
    }
    if (!turn.reply) {
      await this.discardThinking(turn, thinkingId);
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "missing_reply" } });
      return;
    }
    const { attempts, startedAt } = await this.store.startSending(turn.id);
    const stage = thinkingId ? "discord_edit" : "discord_send";
    await audit({ stage, outcome: "started", data: { nonce: turn.id, messageId: thinkingId, attempts } });
    let current = false;
    try {
      current = await this.currentScope(turn);
    } catch (error) {
      if (error instanceof JournalError) throw error;
      await audit({ stage: "delivery_scope", outcome: "failed" });
    }
    if (!current || (!thinkingId && (expired(startedAt) || nonceExpired()))) {
      await this.discardThinking(turn, thinkingId);
      await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
        data: { reason: "scope_or_nonce_changed_before_send" } });
      return;
    }
    let message;
    let pendingEditId = thinkingId;
    try {
      if (!pendingEditId) {
        message = await this.discord.send(turn.scope.channelId, turn.id, turn.reply);
        // A retried create can return the Thinking message for the same nonce.
        if (turn.thinkingStartedAt && message.text === thinkingText) {
          pendingEditId = message.id;
          await this.journal.commit({
            kind: "thinking", turnId: turn.id, outcome: "posted", messageId: pendingEditId,
          });
          await audit({ stage: "discord_edit", outcome: "started", data: { messageId: pendingEditId, attempts } });
        }
      }
      if (pendingEditId) {
        message = await this.discord.edit(turn.scope.channelId, pendingEditId, turn.reply);
      }
    } catch (error) {
      if (error instanceof JournalError) throw error;
      if (error instanceof DeliveryRejected) {
        await this.discardThinking(turn, pendingEditId);
        await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: failure,
          data: { reason: "discord_rejected", code: error.message, attempts } });
      } else {
        await audit({ stage: pendingEditId ? "discord_edit" : stage, outcome: "uncertain", data: { attempts } });
      }
      return;
    }
    await this.journal.commit({ kind: "delivery", turnId: turn.id, outcome: "sent", message });
  }
}
