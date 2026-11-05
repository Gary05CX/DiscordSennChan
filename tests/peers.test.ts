import { expect, spyOn, test } from "bun:test";
import { ChannelType, MessageType, type Message } from "discord.js";
import postgres from "postgres";
import { Conversation, loadPrompts } from "../src/ai/conversation.ts";
import { waferPrices } from "../src/ai/wafer-pricing.ts";
import { peerPolicy } from "../src/config.ts";
import { migrate } from "../src/db/migrate.ts";
import { PostgresStore } from "../src/db/store.ts";
import { contextMessage } from "../src/discord/context.ts";
import { participantMessage } from "../src/discord/gateway.ts";
import { ChatWorker } from "../src/discord/worker.ts";
import { thinkingText, type JournalEntry } from "../src/types.ts";
import { botId, initialScope, message, turn } from "./fixtures.ts";

const peerId = "222000000000000003";
const policy = peerPolicy({ PEER_BOT_IDS: peerId });
const peerTurn = () => turn({ message: { ...turn().message, authorId: peerId, isBot: true } });

test("only allowlisted peer bots participate, and peer settings have finite bounds", () => {
  const input = { channel: { type: ChannelType.GuildText }, type: MessageType.Default,
    author: { id: peerId, bot: true } };
  const accepts = (value: unknown) => participantMessage(value as Message, botId, new Set([peerId]));
  expect(accepts(input)).toBe(true);
  expect(accepts({ ...input, webhookId: "webhook" })).toBe(false);
  expect(accepts({ ...input, author: { id: botId, bot: true } })).toBe(false);
  expect(accepts({ ...input, author: { id: "unknown", bot: true } })).toBe(false);
  expect(accepts({ ...input, author: { id: "human", bot: false } })).toBe(true);
  expect(policy).toEqual({ ids: [peerId], maxTurnsPerHuman: 1, cooldownSeconds: 60, humanWindowSeconds: 120 });
  expect(peerPolicy({ PEER_BOT_IDS: `${peerId}, ${peerId}` }).ids).toEqual([peerId]);
  for (const env of [{ PEER_MAX_TURNS_PER_HUMAN: "4" }, { PEER_COOLDOWN_SECONDS: "0" },
    { PEER_HUMAN_WINDOW_SECONDS: "Infinity" }, { PEER_BOT_IDS: "invalid" }]) {
    expect(() => peerPolicy(env)).toThrow();
  }
});

test("a bot mention still goes through the personality-aware skip decision", async () => {
  const prompts = await loadPrompts();
  const current = peerTurn();
  const service = new Conversation({ async json(stage, prompt, schema) {
    expect(stage).toBe("decide");
    expect(prompt[0].content).toContain(prompts.general);
    expect(JSON.parse(prompt[1].content).current).toMatchObject({ authorId: peerId, isBot: true });
    return schema.parse({ action: "skip", reason: "已有充分答案" });
  } }, prompts);
  const result = await service.run(current, { self: { id: botId },
    current: contextMessage(current.message, botId, true), history: [] }, async () => {}, async () => {},
    async () => { throw new Error("a skipped bot message must stay silent"); });
  expect(result).toEqual({ outcome: "skipped" });
});

test("peer budget blocks before context, models and Thinking even on an explicit mention", async () => {
  const entries: JournalEntry[] = [];
  const unexpected = async (): Promise<never> => { throw new Error("must not run"); };
  const worker = new ChatWorker({ next: async () => peerTurn(), channelMatches: async () => true,
    startSending: unexpected, claimPeerTurn: async () => ({ allowed: false, reason: "peer_turn_limit" }) },
  { commit: async (entry) => { entries.push(entry); } },
  { inspect: async () => initialScope, send: unexpected, edit: unexpected, findThinking: unexpected, discardThinking: unexpected },
  { build: unexpected }, { run: unexpected }, policy);
  await worker.tick();
  expect(entries).toContainEqual({ kind: "audit", turnId: peerTurn().id,
    event: { stage: "peer_gate", outcome: "blocked", data: { allowed: false, reason: "peer_turn_limit" } } });
  expect(entries.at(-1)).toMatchObject({ kind: "finish", outcome: "skipped", data: { reason: "peer_turn_limit" } });
});

test.each(["GLM-5.3-Flash", "Qwen3.8-27B"])("Wafer pricing selects %s from the account catalog", async (model) => {
  // Fixture rates only: production always fetches the account's current catalog.
  const fetcher = spyOn(globalThis, "fetch").mockResolvedValue(Response.json({ data: [
    { id: "unrelated" }, { id: model.toLowerCase(), wafer: { pricing: { currency: "usd",
      input_cents_per_million: 7, input_microcents_per_million: 6_500_000,
      cache_read_cents_per_million: 2, output_cents_per_million: 30 } } },
  ] }));
  try {
    expect(await waferPrices({ baseUrl: "https://pass.wafer.ai/v1", apiKey: "fixture-key", model }))
      .toEqual({ input: 0.065, cached: 0.02, output: 0.3 });
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer fixture-key");
  } finally { fetcher.mockRestore(); }
});

const testUrl = process.env.TEST_DATABASE_URL;
test.skipIf(!testUrl)("peer limits survive restart, reserve atomically, and finalize edited placeholders once", async () => {
  const admin = postgres(testUrl!, { max: 1, onnotice: () => {} });
  const schema = "peers_" + crypto.randomUUID().replaceAll("-", "");
  const url = new URL(testUrl!);
  url.searchParams.set("search_path", `${schema},public`);
  const store = new PostgresStore(url.href);
  const now = new Date().toISOString();
  const scope = { ...initialScope, observedAt: now };
  const human = { ...message("600000000000000001"), createdAt: now };
  const peer = (id: string) => ({ ...message(id, "補充答案"), authorId: peerId, isBot: true, createdAt: now });
  const apply = (entry: JournalEntry) => store.apply(crypto.randomUUID(), entry);
  try {
    await admin`CREATE SCHEMA ${admin(schema)}`;
    await migrate(url.href);
    await store.changeInstallation(scope, "install", { id: "install", userId: human.authorId, occurredAt: now });
    await apply({ kind: "incoming", channel: scope, messageId: human.id, message: human });
    expect((await store.sql`SELECT input_text FROM turn_log WHERE message_id = ${human.id}`)[0].input_text).toBe(human.text);
    for (const id of ["600000000000000002", "600000000000000003"]) {
      await apply({ kind: "incoming", channel: scope, messageId: id, message: peer(id), trigger: "mention" });
    }
    const first = (await store.next())!;
    expect(first.message.isBot).toBe(true);
    const claims = await Promise.all([store.claimPeerTurn(first, policy), store.claimPeerTurn(first, policy)]);
    expect(claims.filter(({ allowed }) => allowed)).toHaveLength(1);
    await store.recoverProcessing();
    expect((await store.sql`SELECT state, reply FROM turns WHERE id = ${first.id}`)[0])
      .toMatchObject({ state: "interrupted", reply: null });
    const restarted = new PostgresStore(url.href);
    try {
      const second = (await restarted.next())!;
      expect(await restarted.claimPeerTurn(second, policy)).toMatchObject({ allowed: false, reason: "peer_turn_limit" });
      await apply({ kind: "finish", turnId: second.id, outcome: "skipped" });
    } finally { await restarted.close(); }

    const placeholder = peer("600000000000000004");
    placeholder.text = thinkingText;
    await apply({ kind: "incoming", channel: scope, messageId: placeholder.id, message: placeholder, peerPending: true });
    expect(await store.next()).toBeUndefined();
    const final: JournalEntry = { kind: "incoming", channel: scope, messageId: placeholder.id,
      message: { ...placeholder, text: "完成回答" }, trigger: "installed", peerFinal: true, installedAtReceipt: true };
    await apply(final);
    await apply(final);
    const completed = (await store.next())!;
    expect(completed.message).toMatchObject({ text: "完成回答", isBot: true });
    await apply({ kind: "finish", turnId: completed.id, outcome: "skipped" });
    await apply(final);
    expect(await store.next()).toBeUndefined();

    // New humans reopen the anchor budget, while the channel cooldown still applies.
    const human2 = { ...human, id: "600000000000000005" };
    await apply({ kind: "incoming", channel: scope, messageId: human2.id, message: human2 });
    const peer2 = peer("600000000000000006");
    await apply({ kind: "incoming", channel: scope, messageId: peer2.id, message: peer2, trigger: "installed" });
    const next = (await store.next())!;
    expect(await store.claimPeerTurn(next, policy)).toMatchObject({ allowed: false, reason: "peer_cooldown" });
    await store.sql`UPDATE peer_turn_claims SET claimed_at = now() - interval '61 seconds'`;
    expect(await store.claimPeerTurn(next, policy)).toMatchObject({ allowed: true, humanId: human2.id });
    await store.sql`UPDATE messages SET created_at = now() - interval '121 seconds' WHERE NOT author_is_bot`;
    expect(await store.claimPeerTurn(next, policy)).toMatchObject({ allowed: false, reason: "peer_no_recent_human" });
    await store.changeInstallation(scope, "uninstall", { id: "uninstall", userId: human.authorId, occurredAt: now });
    expect(await store.claimPeerTurn(next, policy)).toMatchObject({ allowed: false, reason: "peer_not_installed" });
  } finally {
    await store.close();
    await admin`DROP SCHEMA IF EXISTS ${admin(schema)} CASCADE`;
    await admin.end();
  }
}, 20_000);
