import { expect, test } from "bun:test";
import { ChannelType, Collection, MessageType, type Message } from "discord.js";
import { createMessageIntake } from "../src/discord/intake.ts";
import { thinkingText, type JournalEntry } from "../src/types.ts";
import { botId, initialScope, userId } from "./fixtures.ts";

const peerId = "222000000000000003";
const mention = { content: `<@${botId}> 問題`, mentions: { users: new Set([botId]), repliedUser: null } };
const reply = { type: MessageType.Reply, reference: { messageId: "previous", channelId: initialScope.channelId } };

function incoming(id: string, overrides: Record<string, unknown> = {}): Message {
  return {
    id, type: MessageType.Default, content: "旁人的對話", channelId: initialScope.channelId,
    channel: { id: initialScope.channelId, guildId: initialScope.guildId, type: ChannelType.GuildText, nsfw: false },
    author: { id: userId, bot: false, displayName: "小明" },
    createdAt: new Date(initialScope.observedAt), attachments: new Collection(),
    mentions: { users: new Set<string>(), repliedUser: null },
    ...overrides,
  } as unknown as Message;
}

function setup(enabled = false) {
  const entries: JournalEntry[] = [];
  const installed = new Set(enabled ? [initialScope.channelId] : []);
  const intake = createMessageIntake({ append: async (entry) => { entries.push(entry); } }, installed, new Set([peerId]));
  return { entries, installed, receive: (message: Message, peerFinal = false) => intake(message, botId, peerFinal) };
}

test("uninstalled channels do not write ambient messages or peer events to the journal", async () => {
  const { entries, receive } = setup();
  await receive(incoming("1"));
  await receive(incoming("2", { content: `<@${botId}>` })); // Mention text without an actual user mention.
  await receive(incoming("3", { ...reply, fetchReference: async () => ({ author: { id: userId } }) }));
  await receive(incoming("4", { ...reply, fetchReference: async () => { throw new Error("missing reference"); } }));
  const peer = { author: { id: peerId, bot: true, displayName: "另一隻 Bot" } };
  await receive(incoming("5", { ...peer, ...mention }));
  await receive(incoming("6", { ...peer, content: thinkingText }));
  await receive(incoming("6", { ...peer, content: "完成回答" }), true);
  expect(entries).toEqual([]);
});

test("human mentions and replies are recorded without installing the channel", async () => {
  const { entries, receive } = setup();
  await receive(incoming("1", mention));
  await receive(incoming("2", { ...reply, fetchReference: async () => ({ author: { id: botId } }) }));
  await receive(incoming("3", { ...reply, mentions: { users: new Set(), repliedUser: { id: botId } } }));
  expect(entries).toMatchObject([
    { kind: "incoming", messageId: "1", trigger: "mention", installedAtReceipt: false,
      message: { text: mention.content, authorId: userId } },
    { kind: "incoming", messageId: "2", trigger: "reply", installedAtReceipt: false },
    { kind: "incoming", messageId: "3", trigger: "reply", installedAtReceipt: false },
  ]);
});

test("install enables ambient logging and uninstall stops it while keeping explicit calls", async () => {
  const { entries, installed, receive } = setup();
  await receive(incoming("1"));
  installed.add(initialScope.channelId);
  await receive(incoming("2"));
  const peer = { author: { id: peerId, bot: true, displayName: "另一隻 Bot" } };
  await receive(incoming("3", { ...peer, content: thinkingText }));
  await receive(incoming("3", { ...peer, content: "完成回答" }), true);
  installed.delete(initialScope.channelId);
  await receive(incoming("4"));
  await receive(incoming("5", mention));
  expect(entries).toMatchObject([
    { messageId: "2", trigger: "installed", installedAtReceipt: true },
    { messageId: "3", trigger: undefined, installedAtReceipt: true,
      peerPending: true, intakeReason: "peer_thinking" },
    { messageId: "3", trigger: "installed", installedAtReceipt: true, peerPending: false, peerFinal: true },
    { messageId: "5", trigger: "mention", installedAtReceipt: false },
  ]);
});

test("slow reply lookups preserve receipt order and installation state", async () => {
  const { entries, installed, receive } = setup(true);
  const reference = Promise.withResolvers<{ author: { id: string } }>();
  const first = receive(incoming("1", { ...reply, fetchReference: () => reference.promise }));
  installed.delete(initialScope.channelId);
  const ignored = receive(incoming("2"));
  const next = receive(incoming("3", mention));
  expect(entries).toEqual([]);
  reference.resolve({ author: { id: botId } });
  await Promise.all([first, ignored, next]);
  expect(entries).toMatchObject([
    { messageId: "1", trigger: "reply", installedAtReceipt: true },
    { messageId: "3", trigger: "mention", installedAtReceipt: false },
  ]);
});

test("a journal failure is reported and does not block later calls in the same channel", async () => {
  const entries: JournalEntry[] = [];
  let attempts = 0;
  const receive = createMessageIntake({ append: async (entry) => {
    if (++attempts === 1) throw new Error("journal unavailable");
    entries.push(entry);
  } }, new Set(), new Set());
  await expect(receive(incoming("1", mention), botId)).rejects.toThrow("journal unavailable");
  await receive(incoming("2", mention), botId);
  expect(entries).toMatchObject([{ messageId: "2", trigger: "mention" }]);
});
