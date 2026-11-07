import { ChannelType, Client, Events, GatewayIntentBits, Partials, type Message } from "discord.js";
import { Conversation, loadPrompts } from "./ai/conversation.ts";
import { createEmbedder, createLanguageModel } from "./ai/model.ts";
import { readImage } from "./ai/ocr.ts";
import { createWebSearch } from "./ai/web-search.ts";
import { ConfigError, loadConfig, loadFileConfig } from "./config.ts";
import { openStore } from "./db/open.ts";
import { createCommandHandler, createInstallationHandler, createUsageHandler } from "./discord/commands.ts";
import { ConversationContext } from "./discord/context.ts";
import { DiscordGateway, observeChannel } from "./discord/gateway.ts";
import { createMessageIntake } from "./discord/intake.ts";
import { createMemoryHandler } from "./discord/memory-command.ts";
import { createMemoryDmHandler } from "./discord/memory-dm.ts";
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
  const fileConfig = await loadFileConfig();
  const config = loadConfig(process.env, fileConfig);
  const allowedMemoryUsers = new Set(fileConfig.rememberAllowedUserIds);
  const prompts = await loadPrompts();
  const store = await openStore(config.database);
  const journal = new Journal(config.spoolDir, (id, entry) => store.apply(id, entry));
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages],
    partials: [Partials.Channel],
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
  const embedder = config.embedding && createEmbedder(config.embedding);
  const handleCommand = createCommandHandler(journal,
    createInstallationHandler(store, installed, config.privacyPolicyUrl), createUsageHandler(store, config.llmProviders),
    createMemoryHandler(store, journal, allowedMemoryUsers, embedder));
  const handleMemoryDm = createMemoryDmHandler(store, journal, allowedMemoryUsers, embedder);
  const model = createLanguageModel(config.llmProviders, config.failover);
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
      embedder, config.ocrEnabled ? readImage : undefined,
      config.memoryMinSimilarity, config.conversation);
    const conversation = new Conversation(model, prompts,
      config.searxngUrl ? createWebSearch(config.searxngUrl) : undefined,
      config.embedding ? context.searchMemory.bind(context) : undefined);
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
  const intake = createMessageIntake(journal, installed, peers);
  function receive(message: Message, peerFinal = false) {
    if (!accepting || !client.user) return;
    if (message.channel.type === ChannelType.DM) {
      track(handleMemoryDm(message), "memory_dm_failed");
      return;
    }
    track(intake(message, client.user.id, peerFinal), "message_intake_failed");
  }
  client.on(Events.MessageCreate, (message) => receive(message));
  client.on(Events.MessageUpdate, (_, message) => {
    // Completed edits are deduplicated in the database; later edits cannot open a new turn.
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
