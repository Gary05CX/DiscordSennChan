import { ChannelType, Client, Events, GatewayIntentBits, type Message } from "discord.js";
import { Conversation, loadPrompts } from "./ai/conversation.ts";
import { createEmbedder, createLanguageModel } from "./ai/model.ts";
import { readImage } from "./ai/ocr.ts";
import { createWebSearch } from "./ai/web-search.ts";
import { ConfigError, loadConfig } from "./config.ts";
import { PostgresStore } from "./db/store.ts";
import { createCommandHandler, createInstallationHandler, createUsageHandler } from "./discord/commands.ts";
import { ConversationContext } from "./discord/context.ts";
import { DiscordGateway, participantMessage, messageTrigger, observeChannel, snapshot } from "./discord/gateway.ts";
import { ChatWorker } from "./discord/worker.ts";
import { Journal, JournalError } from "./logging/journal.ts";
import { thinkingText } from "./types.ts";

function report(kind: string, error?: unknown) {
  // Keep private payloads, URLs, SQL details and secrets out of journald.
  const code = error instanceof JournalError ? error.message :
    (error && typeof error === "object" && "code" in error &&
      typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : undefined);
  console.error(JSON.stringify({ kind, code }));
}

async function start() {
  const config = loadConfig();
  const prompts = await loadPrompts();
  const store = new PostgresStore(config.databaseUrl);
  const journal = new Journal(config.spoolDir, (id, entry) => store.apply(id, entry));
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
    allowedMentions: { parse: [], repliedUser: false },
    rest: {
      timeout: 10_000,
      retries: 0,
      // Keep delivery retries bounded so each attempt checks channel scope before publishing.
      rejectOnRateLimit: ({ method, route }) =>
        route.startsWith("/channels/") && ((method === "POST" && route.endsWith("/messages")) ||
          (method === "PATCH" && route.includes("/messages/"))),
    },
  });
  await store.verify();
  await journal.initialize();
  await journal.flush();
  await store.recoverProcessing();
  await store.recoverCommands();
  const installed = await store.installed();
  const peers = new Set(config.peers.ids);
  const handleCommand = createCommandHandler(journal,
    createInstallationHandler(store, installed, config.privacyPolicyUrl), createUsageHandler(store, config.llm));
  const model = createLanguageModel(config.llm);
  let accepting = true;
  let stopping = false;
  let workerLoop: Promise<void> | undefined;
  const active = new Set<Promise<void>>();

  function track(task: Promise<void>, kind: string) {
    const pending = task.catch((error) => report(kind, error));
    active.add(pending);
    void pending.finally(() => active.delete(pending));
  }

  const flushLoop = (async () => {
    let failed = false;
    while (!stopping) {
      try {
        await journal.flush();
        if (failed) console.info(JSON.stringify({ kind: "journal_recovered" }));
        failed = false;
      } catch (error) {
        if (!failed) report("journal_flush_failed", error);
        failed = true;
      }
      await Bun.sleep(failed ? 1000 : 150);
    }
  })();

  client.once(Events.ClientReady, (ready) => {
    const discord = new DiscordGateway(ready, peers);
    const context = new ConversationContext(store, discord,
      config.embedding && createEmbedder(config.embedding), config.ocrEnabled ? readImage : undefined);
    const conversation = new Conversation(model, prompts,
      config.searxngUrl ? createWebSearch(config.searxngUrl) : undefined);
    const worker = new ChatWorker(store, journal, discord, context, conversation, config.peers);
    console.info(JSON.stringify({ kind: "ready", botId: ready.user.id, guilds: ready.guilds.cache.size }));
    workerLoop = (async () => {
      let failed = false;
      while (accepting) {
        try {
          await worker.tick();
          failed = false;
        } catch (error) {
          if (!failed) report("worker_failed", error);
          if (error instanceof JournalError) {
            // An audit entry could not be written. Stop so startup can reconcile the interrupted turn.
            void shutdown(1);
            return;
          }
          failed = true;
        }
        await Bun.sleep(failed ? 1000 : 150);
      }
    })();
  });
  const intake = new Map<string, Promise<void>>();
  function receive(message: Message, peerFinal = false) {
    if (!accepting || !client.user || !participantMessage(message, client.user.id, peers) ||
        message.channel.type !== ChannelType.GuildText) return;
    const channel = observeChannel(message.channel);
    const botId = client.user.id;
    const enabled = installed.has(channel.channelId);
    // Preserve event order even when fetching a reply reference is slow.
    const input = snapshot(message, "user");
    const pending = (intake.get(channel.channelId) ?? Promise.resolve()).then(async () => {
      const peerPending = Boolean(input.isBot && input.text === thinkingText);
      const blockedPeer = input.isBot && !enabled;
      const { trigger, referenceLookupFailed } = peerPending || blockedPeer ? {} :
        await messageTrigger(message, botId, enabled);
      await journal.append({
        kind: "incoming", channel, messageId: message.id, trigger, referenceLookupFailed,
        installedAtReceipt: enabled,
        message: input, peerPending, peerFinal,
        intakeReason: peerPending ? "peer_thinking" : blockedPeer ? "peer_not_installed" : undefined,
      });
    });
    const settled = pending.catch(() => {});
    intake.set(channel.channelId, settled);
    void settled.finally(() => { if (intake.get(channel.channelId) === settled) intake.delete(channel.channelId); });
    track(pending, "message_intake_failed");
  }
  client.on(Events.MessageCreate, (message) => receive(message));
  client.on(Events.MessageUpdate, (_, message) => {
    // Completed edits are deduplicated in PostgreSQL; later edits cannot open a new turn.
    if (!message.partial && message.author.bot && peers.has(message.author.id) && message.content !== thinkingText) {
      receive(message, true);
    }
  });
  client.on(Events.ChannelUpdate, (old, channel) => {
    if (!accepting || old.type !== ChannelType.GuildText || channel.type !== ChannelType.GuildText ||
        old.nsfw === channel.nsfw) return;
    track(journal.append({ kind: "channel", channel: observeChannel(channel) }), "channel_observation_failed");
  });
  client.on(Events.InteractionCreate, (interaction) => {
    if (!accepting || !interaction.isChatInputCommand()) return;
    track(handleCommand(interaction), "command_failed");
  });
  client.on(Events.Error, (error) => report("discord_error", error));

  async function shutdown(code: number) {
    if (!accepting) return;
    accepting = false;
    const deadline = setTimeout(() => process.exit(code), 28_000);
    deadline.unref();
    await Promise.allSettled([...active, workerLoop]);
    await journal.written();
    await journal.flush().catch((error) => report("journal_shutdown_flush_failed", error));
    stopping = true;
    await flushLoop;
    client.destroy();
    await store.close();
    clearTimeout(deadline);
    process.exitCode = code;
  }
  process.once("SIGINT", () => void shutdown(0));
  process.once("SIGTERM", () => void shutdown(0));
  try {
    await client.login(config.discord.token);
  } catch (error) {
    report("discord_login_failed", error);
    await shutdown(1);
  }
}

if (import.meta.main) {
  await start().catch((error) => {
    if (error instanceof ConfigError) {
      console.error(JSON.stringify({ kind: "configuration_failed", message: error.message }));
    } else {
      report("startup_failed", error);
    }
    process.exit(1);
  });
}
