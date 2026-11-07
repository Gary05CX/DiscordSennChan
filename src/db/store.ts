import postgres from "postgres";
import { latestMigration } from "./migrate.ts";
import { conversationDefaults, type PeerPolicy } from "../config.ts";
import { fragment, postgresDatabase, type Database, type Query } from "./query.ts";
import { temporaryError, thinkingText, type Attachment, type Audit, type ChannelObservation, type ChannelScope, type ChatMessage, type JournalEntry, type Turn } from "../types.ts";

export type InstallationAction = "install" | "uninstall";
export interface MemoryMessage extends ChatMessage { knowledge?: true }

type ScopeRow = {
  guild_id: string; channel_id: string; adult: boolean; epoch: number;
  observed_at: Date; history_after: Date | null;
};
type MessageRow = {
  id: string; author_id: string; author_name: string; role: ChatMessage["role"];
  content: string; created_at: Date; reference_id: string | null; ocr: string | null;
  author_is_bot: boolean;
  knowledge?: boolean;
};
type AttachmentRow = {
  message_id: string; id: string; filename: string; url: string; content_type: string | null;
  bytes: string; width: number | null; height: number | null;
};
type TurnRow = ScopeRow & MessageRow & {
  trigger: Turn["trigger"]; state: Turn["state"];
  reply: string | null; send_started_at: Date | null; send_attempts: number;
  thinking_id: string | null; thinking_started_at: Date | null;
};

function scope(row: ScopeRow): ChannelScope {
  return {
    guildId: row.guild_id, channelId: row.channel_id, adult: row.adult, epoch: row.epoch,
    observedAt: row.observed_at.toISOString(), historyAfter: row.history_after?.toISOString() ?? null,
  };
}

async function readMessages(sql: Query, rows: MessageRow[]): Promise<MemoryMessage[]> {
  if (!rows.length) return [];
  const attachments = await sql<AttachmentRow[]>`
    SELECT * FROM message_attachments WHERE message_id = ANY(${rows.map(({ id }) => id)}::text[])
    ORDER BY message_id, position`;
  const byMessage = new Map<string, Attachment[]>();
  for (const attachment of attachments) {
    const images = byMessage.get(attachment.message_id) ?? [];
    images.push({
      id: attachment.id, filename: attachment.filename, url: attachment.url,
      contentType: attachment.content_type, bytes: Number(attachment.bytes),
      width: attachment.width, height: attachment.height,
    });
    byMessage.set(attachment.message_id, images);
  }
  return rows.map((row) => ({
    id: row.id, authorId: row.author_id, author: row.author_name, role: row.role,
    text: row.content, createdAt: row.created_at.toISOString(), referenceId: row.reference_id,
    attachments: byMessage.get(row.id) ?? [],
    ...(row.author_is_bot && { isBot: true }),
    ...(row.ocr !== null && { ocr: row.ocr }),
    ...(row.knowledge && { knowledge: true as const }),
  }));
}

function turn(row: TurnRow, message: ChatMessage): Turn {
  return {
    id: row.id, scope: scope(row), message, trigger: row.trigger,
    state: row.state, reply: row.reply, sendStartedAt: row.send_started_at?.toISOString() ?? null,
    thinkingId: row.thinking_id, thinkingStartedAt: row.thinking_started_at?.toISOString() ?? null,
    sendAttempts: row.send_attempts,
  };
}

async function observe(sql: Query, channel: ChannelObservation, boundary = channel.observedAt) {
  const [row] = await sql<ScopeRow[]>`
    INSERT INTO channels (id, guild_id, adult, observed_at)
    VALUES (${channel.channelId}, ${channel.guildId}, ${channel.adult}, ${channel.observedAt})
    ON CONFLICT (id) DO UPDATE SET
      epoch = channels.epoch + (channels.adult <> excluded.adult AND
        excluded.observed_at >= channels.observed_at)::integer,
      history_after = CASE WHEN channels.adult <> excluded.adult AND
        excluded.observed_at >= channels.observed_at THEN ${boundary}::timestamptz
        ELSE channels.history_after END,
      adult = CASE WHEN excluded.observed_at >= channels.observed_at THEN excluded.adult ELSE channels.adult END,
      observed_at = greatest(channels.observed_at, excluded.observed_at)
    RETURNING id AS channel_id, guild_id, adult, epoch, observed_at, history_after
  `;
  return scope(row);
}

async function addMessage(sql: Query, channel: ChannelScope, message: ChatMessage) {
  const inserted = await sql`
    INSERT INTO messages (id, channel_id, epoch, author_id, author_name, role, content, created_at, reference_id, ocr, author_is_bot)
    VALUES (${message.id}, ${channel.channelId}, ${channel.epoch}, ${message.authorId}, ${message.author},
      ${message.role}, ${message.text}, ${message.createdAt}, ${message.referenceId}, ${message.ocr ?? null},
      ${message.isBot ?? message.role === "assistant"})
    ON CONFLICT (id) DO NOTHING RETURNING id
  `;
  if (!inserted.length || !message.attachments.length) return;
  for (const [index, attachment] of message.attachments.entries()) {
    await sql`INSERT INTO message_attachments
      (message_id, position, id, filename, url, content_type, bytes, width, height)
      VALUES (${message.id}, ${index + 1}, ${attachment.id}, ${attachment.filename}, ${attachment.url},
        ${attachment.contentType}, ${attachment.bytes}, ${attachment.width}, ${attachment.height})`;
  }
}

export class Store {
  protected get duckdb() { return this.database.driver === "duckdb"; }
  private get query() { return this.database.query; }

  constructor(private readonly database: Database, private readonly migration: number) {}

  private get rowLock() { return this.duckdb ? fragment`` : fragment`FOR UPDATE`; }
  private get snowflakeType() { return this.duckdb ? fragment`DECIMAL(20,0)` : fragment`numeric`; }
  private get vectorType() { return this.duckdb ? fragment`DOUBLE[]` : fragment`vector`; }

  private async addAudit(sql: Query, id: string, turnId: string | null, event: Audit, commandId?: string) {
    await sql`INSERT INTO audit_events (id, turn_id, command_interaction_id, stage, outcome, route_id, requested_model)
      VALUES (${id}, ${turnId}, ${commandId ?? null}, ${event.stage}, ${event.outcome}, ${event.routeId ?? null}, ${event.requestedModel ?? null})`;
    if (event.data != null) {
      const payload = JSON.stringify(event.data);
      if (this.duckdb) {
        await sql`INSERT INTO audit_event_fields
          (event_id, ordinal, path, value_type, text_value, number_value, boolean_value, vector_values)
          WITH RECURSIVE tree AS MATERIALIZED (SELECT * FROM json_tree(${payload}::JSON)),
          fields(id, path, kind, value) AS (
            SELECT id, []::TEXT[], lower(type), value FROM tree WHERE parent IS NULL
            UNION ALL
            SELECT t.id, list_append(f.path, t.key),
              CASE WHEN ${event.stage} = 'embedding' AND len(f.path) = 2 AND f.path[1] = 'data'
                AND t.key = 'embedding' AND t.type = 'ARRAY'
                AND NOT EXISTS (SELECT 1 FROM json_each(t.value) WHERE type NOT IN ('DOUBLE', 'BIGINT', 'UBIGINT'))
              THEN 'embedding' ELSE lower(t.type) END, t.value
            FROM fields f JOIN tree t ON t.parent = f.id WHERE f.kind IN ('array', 'object')
          )
          SELECT ${id}::UUID, row_number() OVER (ORDER BY id), path,
            CASE WHEN kind = 'varchar' THEN 'string' WHEN kind IN ('double', 'bigint', 'ubigint') THEN 'number' ELSE kind END,
            CASE WHEN kind = 'varchar' THEN json_extract_string(value, '$') END,
            CASE WHEN kind IN ('double', 'bigint', 'ubigint') THEN value::TEXT END,
            CASE WHEN kind = 'boolean' THEN value::BOOLEAN END,
            CASE WHEN kind = 'embedding' THEN value::DOUBLE[] END
          FROM fields WHERE len(path) > 0 OR value::TEXT <> '{}'`;
      } else {
        await sql`SELECT write_audit_fields(${id}, ${event.stage}, ${payload}::text::jsonb)`;
      }
    }
    if (!this.duckdb && turnId && (event.stage === "trigger" || event.stage === "turn" || event.stage === "delivery")) {
      await sql`SELECT refresh_turn_log(${turnId})`;
    }
  }

  async verify() {
    const rows = await this.query`SELECT version FROM bot_migrations WHERE version = ${this.migration}`;
    if (rows.length !== 1) throw new Error("Run the latest database migrations");
  }

  async installed() {
    const rows = await this.query<{ id: string }[]>`SELECT id FROM channels WHERE installed_at IS NOT NULL`;
    return new Set(rows.map((row) => row.id));
  }

  async claimPeerTurn(turn: Turn, policy: PeerPolicy) {
    return this.database.transaction(async (tx) => {
      // Serializes competing claims for this bot's channel, including multiple workers.
      if (!this.duckdb) await tx`SELECT pg_advisory_xact_lock(hashtextextended(${turn.scope.channelId}, 7))`;
      if (!turn.message.isBot || !policy.ids.includes(turn.message.authorId) || !policy.maxTurnsPerHuman) {
        return { allowed: false, reason: "peer_disabled" };
      }
      const [channel] = await tx<{ active: boolean }[]>`SELECT
        installed_at <= ${turn.message.createdAt}::timestamptz AND epoch = ${turn.scope.epoch} AS active
        FROM channels WHERE id = ${turn.scope.channelId}`;
      if (!channel?.active) return { allowed: false, reason: "peer_not_installed" };
      const [human] = await tx<{ id: string }[]>`SELECT m.id FROM messages m JOIN channels c ON c.id = m.channel_id
        WHERE m.channel_id = ${turn.scope.channelId} AND m.epoch = ${turn.scope.epoch}
          AND NOT m.author_is_bot AND m.role = 'user' AND m.id::${this.snowflakeType} < ${turn.id}::${this.snowflakeType}
          AND m.created_at >= c.installed_at
          AND m.created_at >= now() - ${policy.humanWindowSeconds} * interval '1 second'
          AND m.created_at <= now()
        ORDER BY m.id::${this.snowflakeType} DESC LIMIT 1`;
      if (!human) return { allowed: false, reason: "peer_no_recent_human" };
      const [budget] = await tx<{ used: number; cooling: boolean }[]>`SELECT
        (SELECT count(*)::integer FROM peer_turn_claims WHERE channel_id = ${turn.scope.channelId}
          AND epoch = ${turn.scope.epoch} AND human_message_id = ${human.id}) AS used,
        EXISTS (SELECT 1 FROM peer_turn_claims WHERE channel_id = ${turn.scope.channelId}
          AND claimed_at > now() - ${policy.cooldownSeconds} * interval '1 second') AS cooling`;
      if (budget.used >= policy.maxTurnsPerHuman) return { allowed: false, reason: "peer_turn_limit", humanId: human.id };
      if (budget.cooling) return { allowed: false, reason: "peer_cooldown", humanId: human.id };
      const rows = await tx`INSERT INTO peer_turn_claims (turn_id, channel_id, epoch, human_message_id)
        VALUES (${turn.id}, ${turn.scope.channelId}, ${turn.scope.epoch}, ${human.id})
        ON CONFLICT DO NOTHING RETURNING turn_id`;
      return { allowed: rows.length === 1, reason: rows.length ? "peer_reserved" : "peer_duplicate", humanId: human.id };
    });
  }

  async usageTotals(model: string, routeId?: string, includeUnattributed = false) {
    const [totals] = await this.query<{
      matched: number; uncached: number; cached: number; output: number;
    }[]>`
      WITH responses AS (
        SELECT lower(COALESCE(e.requested_model, fields.model)) = lower(${model}) AS same_model,
          fields.input, COALESCE(fields.cached, '0') AS cached, fields.output
        FROM audit_events e
        CROSS JOIN LATERAL (
          SELECT
            max(text_value) FILTER (WHERE path = ARRAY['model']) AS model,
            max(coalesce(number_value::text, text_value))
              FILTER (WHERE path IN (ARRAY['usage', 'prompt_tokens'], ARRAY['usage', 'input_tokens'])) AS input,
            coalesce(
              max(coalesce(number_value::text, text_value, nullif(value_type, 'null'))) FILTER (WHERE path IN
                (ARRAY['usage', 'prompt_tokens_details', 'cached_tokens'], ARRAY['usage', 'input_tokens_details', 'cached_tokens'])),
              max(coalesce(number_value::text, text_value)) FILTER (WHERE path = ARRAY['usage', 'prompt_cache_hit_tokens'])
            ) AS cached,
            max(coalesce(number_value::text, text_value))
              FILTER (WHERE path IN (ARRAY['usage', 'completion_tokens'], ARRAY['usage', 'output_tokens'])) AS output
          FROM audit_event_fields WHERE event_id = e.id
        ) fields
        WHERE e.outcome = 'received'
          AND (${routeId ?? null}::text IS NULL OR e.route_id = ${routeId ?? null}
            OR (${includeUnattributed} AND e.route_id IS NULL))
          AND e.stage IN ('decide', 'filter_input', 'filter_output', 'draft', 'search_gate', 'answer')
      ), tokens AS (
        SELECT same_model,
          CASE WHEN input ~ '^[0-9]{1,18}$' THEN input::bigint END AS input,
          CASE WHEN cached ~ '^[0-9]{1,18}$' THEN cached::bigint END AS cached,
          CASE WHEN output ~ '^[0-9]{1,18}$' THEN output::bigint END AS output
        FROM responses
      ), metered AS (
        SELECT *, same_model AND cached <= input AND output IS NOT NULL AS matched FROM tokens
      )
      SELECT (count(*) FILTER (WHERE matched))::float8 AS matched,
        COALESCE(sum(input - cached) FILTER (WHERE matched), 0)::float8 AS uncached,
        COALESCE(sum(cached) FILTER (WHERE matched), 0)::float8 AS cached,
        COALESCE(sum(output) FILTER (WHERE matched), 0)::float8 AS output
      FROM metered
    `;
    return totals;
  }

  async changeInstallation(
    channel: ChannelObservation,
    action: InstallationAction,
    interaction: { id: string; userId: string; occurredAt: string },
  ) {
    return this.database.transaction(async (tx) => {
      await observe(tx, channel);
      const event = await tx`
        INSERT INTO channel_installation_events (interaction_id, guild_id, channel_id, actor_id, action, occurred_at)
        VALUES (${interaction.id}, ${channel.guildId}, ${channel.channelId}, ${interaction.userId},
          ${action}, ${interaction.occurredAt})
        ON CONFLICT DO NOTHING RETURNING interaction_id`;
      if (!event.length) {
        const [existing] = await tx<{ enabled: boolean }[]>`
          SELECT installed_at IS NOT NULL AS enabled FROM channels WHERE id = ${channel.channelId}`;
        return { changed: false, enabled: existing.enabled };
      }
      const enabled = action === "install";
      const rows = await tx`UPDATE channels
        SET installed_at = ${enabled ? interaction.occurredAt : null},
            installed_by = ${enabled ? interaction.userId : null}
        WHERE id = ${channel.channelId} AND (installed_at IS NOT NULL) <> ${enabled} RETURNING id`;
      const changed = rows.length === 1;
      if (changed) {
        await tx`UPDATE channel_installation_events SET changed = true WHERE interaction_id = ${interaction.id}`;
      }
      return { changed, enabled };
    });
  }

  async apply(id: string, entry: JournalEntry) {
    await this.database.transaction(async (tx) => {
      const receipt = await tx`INSERT INTO journal_receipts VALUES (${id})
        ON CONFLICT DO NOTHING RETURNING id`;
      if (!receipt.length) return;
      if (entry.kind === "command_received") {
        const command = entry.invocation;
        await tx`INSERT INTO command_log (
          interaction_id, guild_id, channel_id, actor_id, user_nickname, command_name, occurred_at, outcome, input_text
        ) VALUES (${command.interactionId}, ${command.guildId}, ${command.channelId},
          ${command.actorId}, ${command.userNickname}, ${command.commandName}, ${command.occurredAt}, 'received',
          ${command.inputText ?? null})
          ON CONFLICT (interaction_id) DO NOTHING`;
        return;
      }
      if (entry.kind === "command_result") {
        const result = entry.result;
        await tx`UPDATE command_log SET outcome = ${result.outcome}, result_code = ${result.code},
          completed_at = ${entry.completedAt}, reply_text = ${result.reply ?? null},
          reply_status = ${result.reply === undefined ? null : "pending"},
          setting_changed = ${result.installation?.changed ?? null},
          installed_after = ${result.installation?.enabled ?? null}
          WHERE interaction_id = ${entry.interactionId} AND outcome = 'received'`;
        return;
      }
      if (entry.kind === "command_reply") {
        await tx`UPDATE command_log SET reply_status = ${entry.status}
          WHERE interaction_id = ${entry.interactionId} AND reply_status = 'pending'`;
        return;
      }
      if (entry.kind === "command_audit") {
        await this.addAudit(tx, id, null, entry.event, entry.interactionId);
        return;
      }
      if (entry.kind === "channel") {
        await observe(tx, entry.channel);
        return;
      }
      if (entry.kind === "incoming") {
        // A duplicate Gateway event must not update the channel epoch.
        const seen = await tx`SELECT id, peer_pending FROM turns WHERE id = ${entry.messageId} ${this.rowLock}`;
        const revision = seen.length && seen[0].peer_pending && entry.peerFinal && entry.message?.isBot;
        if (seen.length && !revision) return;
        const channel = await observe(tx, entry.channel, entry.message?.createdAt);
        const stale = channel.adult !== entry.channel.adult ||
          (entry.message && channel.historyAfter && entry.message.createdAt < channel.historyAfter);
        const eligible = Boolean(entry.trigger && entry.message && !stale && !entry.peerPending);
        if (revision && entry.message) {
          // A peer edits its Thinking placeholder into its answer. This may queue exactly once.
          await tx`UPDATE messages SET content = ${entry.message.text}, reference_id = ${entry.message.referenceId}
            WHERE id = ${entry.messageId}`;
          await tx`UPDATE turns SET peer_pending = false, trigger = ${entry.trigger ?? null},
            state = ${eligible ? "queued" : "skipped"}, installed_at_receipt = ${entry.installedAtReceipt ?? null}
            WHERE id = ${entry.messageId}`;
          await this.addAudit(tx, id, entry.messageId, { stage: "trigger", outcome: eligible ? entry.trigger! : "skipped",
            data: { reason: entry.intakeReason, peerFinal: true, text: entry.message.text, stale: Boolean(stale) } });
          return;
        }
        if (entry.message) {
          // Retain the input even when its obsolete age scope prevents processing.
          await addMessage(tx, stale ? { ...channel, epoch: -1 } : channel, entry.message);
        }
        const rows = await tx`
          INSERT INTO turns (id, channel_id, epoch, adult, trigger, state, installed_at_receipt, peer_pending)
          VALUES (${entry.messageId}, ${channel.channelId}, ${channel.epoch},
                  ${channel.adult}, ${entry.trigger ?? null}, ${eligible ? "queued" : "skipped"},
                  ${entry.installedAtReceipt ?? (entry.trigger === "installed" ? true : null)}, ${entry.peerPending ?? false})
          ON CONFLICT DO NOTHING RETURNING id
        `;
        if (!rows.length) return;
        await this.addAudit(tx, id, entry.messageId, {
          stage: "trigger", outcome: eligible ? entry.trigger! : "skipped",
          data: { stale: Boolean(stale), referenceLookupFailed: entry.referenceLookupFailed ?? false,
            reason: entry.intakeReason, peerPending: entry.peerPending ?? false },
        });
        return;
      }
      if (entry.kind === "audit") {
        await this.addAudit(tx, id, entry.turnId, entry.event);
        return;
      }
      if (entry.kind === "thinking") {
        if (entry.outcome === "started") {
          await tx`UPDATE turns SET thinking_started_at = now() WHERE id = ${entry.turnId}`;
        } else if (entry.outcome === "posted") {
          await tx`UPDATE turns SET thinking_id = ${entry.messageId} WHERE id = ${entry.turnId}`;
        } else if (entry.outcome === "rejected") {
          await tx`UPDATE turns SET thinking_started_at = NULL WHERE id = ${entry.turnId}`;
        }
        await this.addAudit(tx, id, entry.turnId, {
          stage: "thinking", outcome: entry.outcome,
          data: entry.outcome === "posted" ? { messageId: entry.messageId, text: thinkingText } : undefined,
        });
        return;
      }
      if (entry.kind === "finish") {
        await tx`UPDATE turns SET state = CASE WHEN ${entry.reply != null} OR thinking_started_at IS NOT NULL
          THEN 'ready' ELSE ${entry.outcome} END,
          reply = ${entry.reply ?? null} WHERE id = ${entry.turnId} AND state = 'processing'`;
        await this.addAudit(tx, id, entry.turnId, {
          stage: "turn", outcome: entry.outcome, data: { reply: entry.reply, detail: entry.data },
        });
        return;
      }
      if (entry.message) {
        const [row] = await tx<ScopeRow[]>`
          SELECT t.channel_id, t.epoch, t.adult, c.guild_id, c.observed_at, c.history_after
          FROM turns t JOIN channels c ON c.id = t.channel_id WHERE t.id = ${entry.turnId}`;
        await addMessage(tx, scope(row), entry.message);
      }
      await tx`UPDATE turns SET state = ${entry.outcome}, response_id = ${entry.message?.id ?? null}
        WHERE id = ${entry.turnId} AND state IN ('ready', 'sending')`;
      await this.addAudit(tx, id, entry.turnId, { stage: "delivery", outcome: entry.outcome,
        data: { responseId: entry.message?.id, detail: entry.data } });
    });
  }

  async recoverCommands() {
    await this.database.transaction(async (tx) => {
      // The setting change can commit before the handler records its reply.
      await tx`UPDATE command_log c SET
        outcome = CASE WHEN e.changed THEN 'succeeded' ELSE 'no_change' END,
        result_code = CASE WHEN e.changed THEN 'settings_changed' ELSE 'settings_unchanged' END,
        setting_changed = e.changed, installed_after = e.action = 'install'
        FROM channel_installation_events e
        WHERE c.interaction_id = e.interaction_id AND c.outcome = 'received'`;
      await tx`UPDATE command_log SET outcome = 'interrupted', result_code = 'process_restarted'
        WHERE outcome = 'received' AND NOT EXISTS (
          SELECT 1 FROM manual_memories m WHERE m.interaction_id = command_log.interaction_id
        )`;
      await tx`UPDATE command_log SET outcome = 'succeeded', result_code = 'memory_stored_recovered'
        WHERE outcome = 'received' AND command_name = 'remember' AND EXISTS (
          SELECT 1 FROM manual_memories m WHERE m.interaction_id = command_log.interaction_id
        )`;
      await tx`UPDATE command_log SET reply_status = 'unknown' WHERE reply_status = 'pending'`;
    });
  }

  async recoverProcessing() {
    await this.database.transaction(async (tx) => {
      const rows = await tx<{ id: string }[]>`UPDATE turns
        SET state = CASE WHEN (trigger = 'installed' OR EXISTS (
                           SELECT 1 FROM messages m WHERE m.id = turns.id AND m.author_is_bot)) AND thinking_started_at IS NULL
                         THEN 'interrupted' ELSE 'ready' END,
            reply = CASE WHEN (trigger = 'installed' OR EXISTS (
                           SELECT 1 FROM messages m WHERE m.id = turns.id AND m.author_is_bot)) AND thinking_started_at IS NULL
                         THEN NULL ELSE ${temporaryError} END
        WHERE state = 'processing' RETURNING id`;
      for (const row of rows) {
        await this.addAudit(tx, crypto.randomUUID(), row.id, {
          stage: "turn", outcome: "interrupted", data: { reason: "process_restarted" },
        });
      }
    });
  }

  async next(): Promise<Turn | undefined> {
    return this.database.transaction(async (tx) => {
      const [pending] = await tx<{ id: string; state: string }[]>`SELECT id, state FROM turns
        WHERE state IN ('queued', 'ready', 'sending')
        ORDER BY id::${this.snowflakeType} ${this.duckdb ? fragment`` : fragment`FOR UPDATE SKIP LOCKED`} LIMIT 1`;
      if (!pending) return undefined;
      if (pending.state === "queued") {
        await tx`UPDATE turns SET state = 'processing' WHERE id = ${pending.id}`;
        await this.addAudit(tx, crypto.randomUUID(), pending.id, { stage: "turn", outcome: "started" });
      }
      const [row] = await tx<TurnRow[]>`
        SELECT m.id, m.author_id, m.author_name, m.role, m.content, m.created_at, m.reference_id, m.ocr, m.author_is_bot,
          t.channel_id, t.epoch, t.adult, t.trigger, t.state, t.reply,
          t.send_started_at, t.send_attempts, t.thinking_id, t.thinking_started_at,
          c.guild_id, c.observed_at, c.history_after
        FROM turns t JOIN channels c ON c.id = t.channel_id
        JOIN messages m ON m.id = t.id WHERE t.id = ${pending.id}`;
      const [message] = await readMessages(tx, [row]);
      return turn(row, message);
    });
  }

  async channelMatches(channel: ChannelScope, automaticMessageTime?: string) {
    const [row] = await this.query<{ matches: boolean }[]>`SELECT
      (guild_id = ${channel.guildId} AND adult = ${channel.adult} AND epoch = ${channel.epoch}
        AND (${automaticMessageTime ?? null}::timestamptz IS NULL
          OR installed_at <= ${automaticMessageTime ?? null}::timestamptz)) AS matches
      FROM channels WHERE id = ${channel.channelId}`;
    return row?.matches === true;
  }

  async startSending(id: string) {
    return this.database.transaction(async (tx) => {
      const [row] = await tx<{ send_started_at: Date; send_attempts: number }[]>`
        UPDATE turns SET state = 'sending', send_started_at = COALESCE(send_started_at, now()),
          send_attempts = send_attempts + 1 WHERE id = ${id} AND state IN ('ready', 'sending')
        RETURNING send_started_at, send_attempts`;
      if (!this.duckdb) await tx`UPDATE turn_log SET state = 'sending' WHERE message_id = ${id}`;
      return { startedAt: row.send_started_at.toISOString(), attempts: row.send_attempts };
    });
  }

  async recent(current: Turn, limit = conversationDefaults.historyMessages): Promise<ChatMessage[]> {
    const rows = await this.query<MessageRow[]>`
      SELECT * FROM messages WHERE channel_id = ${current.scope.channelId}
        AND epoch = ${current.scope.epoch} AND id::${this.snowflakeType} < ${current.id}::${this.snowflakeType}
      ORDER BY id::${this.snowflakeType} DESC LIMIT ${limit}`;
    return readMessages(this.query, rows);
  }

  async saveContext(current: Turn, messages: ChatMessage[]) {
    await this.database.transaction(async (tx) => {
      for (const message of messages) await addMessage(tx, current.scope, message);
    });
  }

  async saveOcr(id: string, text: string) {
    await this.query`UPDATE messages SET ocr = ${text} WHERE id = ${id}`;
  }

  async missingVectors(key: string, ids: string[]) {
    const rows = await this.query<{ message_id: string }[]>`SELECT message_id FROM message_embeddings
      WHERE model_key = ${key} AND message_id = ANY(${ids}::text[])`;
    const known = new Set(rows.map((row) => row.message_id));
    return ids.filter((id) => !known.has(id));
  }

  async saveVectors(key: string, values: { id: string; vector: number[] }[]) {
    await this.database.transaction(async (tx) => {
      for (const { id, vector } of values) {
        await tx`INSERT INTO message_embeddings (message_id, model_key, embedding)
          VALUES (${id}, ${key}, ${JSON.stringify(vector)}::${this.vectorType})
          ON CONFLICT (message_id, model_key) DO UPDATE SET embedding = excluded.embedding`;
      }
    });
  }

  async memoryScope(channel: ChannelObservation) {
    return this.database.transaction((tx) => observe(tx, channel));
  }

  async remember(channel: ChannelScope | null, source: { interactionId: string; actorId: string; userNickname: string },
    key: string, chunks: { text: string; vector: number[] }[]): Promise<number | undefined> {
    return this.database.transaction(async (tx) => {
      // The command is durably logged first; serialize duplicate deliveries of its interaction.
      const command = await tx`SELECT interaction_id FROM command_log
        WHERE interaction_id = ${source.interactionId} AND command_name = 'remember'
          AND guild_id IS NOT DISTINCT FROM ${channel?.guildId ?? null}
          AND (${channel?.channelId ?? null}::text IS NULL OR channel_id = ${channel?.channelId ?? null})
          AND actor_id = ${source.actorId} ${this.rowLock}`;
      if (!command.length) return;
      const existing = await tx`SELECT chunk_index FROM manual_memories WHERE interaction_id = ${source.interactionId}`;
      if (existing.length) return existing.length;
      if (channel) {
        const [current] = await tx`SELECT guild_id, adult, epoch FROM channels WHERE id = ${channel.channelId} ${this.rowLock}`;
        if (!current || current.guild_id !== channel.guildId || current.adult !== channel.adult ||
            current.epoch !== channel.epoch) return;
      }
      for (const [index, chunk] of chunks.entries()) {
        await tx`INSERT INTO manual_memories
          (interaction_id, chunk_index, channel_id, epoch, actor_id, user_nickname, content, model_key, embedding)
          VALUES (${source.interactionId}, ${index}, ${channel?.channelId ?? null}, ${channel?.epoch ?? null}, ${source.actorId},
            ${source.userNickname}, ${chunk.text}, ${key}, ${JSON.stringify(chunk.vector)}::${this.vectorType})`;
      }
      return chunks.length;
    });
  }

  async search(current: Turn, key: string, query: number[], olderThan: string, excluded: string[],
    minSimilarity = 0.7, limit = conversationDefaults.memoryResults) {
    const dimensions = this.duckdb ? fragment`len` : fragment`vector_dims`;
    const value = fragment`${JSON.stringify(query)}::${this.vectorType}`;
    const distance = this.duckdb ? fragment`list_cosine_distance(embedding, ${value})` :
      fragment`embedding <=> ${value}`;
    const rows = await this.query<MessageRow[]>`
      WITH candidates AS MATERIALIZED (
        SELECT m.id, m.author_id, m.author_name, m.role, m.content, m.created_at, m.reference_id, m.ocr,
          m.author_is_bot, e.embedding, false AS knowledge
        FROM message_embeddings e JOIN messages m ON m.id = e.message_id
        WHERE m.channel_id = ${current.scope.channelId} AND m.epoch = ${current.scope.epoch}
          AND m.id::${this.snowflakeType} < ${olderThan}::${this.snowflakeType} AND NOT (m.id = ANY(${excluded}::text[]))
          AND e.model_key = ${key} AND ${dimensions}(e.embedding) = ${query.length}
        UNION ALL
        SELECT 'knowledge:' || k.interaction_id || ':' || k.chunk_index, k.actor_id, k.user_nickname,
          'user', k.content, k.created_at, NULL::text, NULL::text, false, k.embedding, true
        FROM manual_memories k
        WHERE (k.channel_id IS NULL OR (k.channel_id = ${current.scope.channelId} AND k.epoch = ${current.scope.epoch}))
          AND k.model_key = ${key} AND ${dimensions}(k.embedding) = ${query.length}
      )
      SELECT id, author_id, author_name, role, content, created_at, reference_id, ocr, author_is_bot, knowledge
      FROM candidates WHERE 1 - (${distance}) >= ${minSimilarity}
      ORDER BY ${distance},
        knowledge DESC, CASE WHEN NOT knowledge THEN id::${this.snowflakeType} END DESC, created_at DESC, id DESC LIMIT ${limit}`;
    return readMessages(this.query, rows);
  }

  close() { return this.database.close(); }
}

export class PostgresStore extends Store {
  readonly sql: postgres.Sql;

  constructor(url: string) {
    const sql = postgres(url, { max: 5, connect_timeout: 5, idle_timeout: 30 });
    super(postgresDatabase(sql), latestMigration);
    this.sql = sql;
  }
}
