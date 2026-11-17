import { expect, spyOn, test } from "bun:test";
import { ChannelType, InteractionContextType, MessageFlags, MessageType, PermissionFlagsBits, PermissionsBitField,
  type ChatInputCommandInteraction, type Message } from "discord.js";
import { commands, createCommandHandler, createInstallationHandler, createUsageHandler, installationCommands } from "../src/discord/commands.ts";
import { messageTrigger } from "../src/discord/gateway.ts";
import type { JournalEntry } from "../src/types.ts";
import { botId, initialScope, userId } from "./fixtures.ts";

test("install and uninstall require Manage Channels and apply state in interaction order", async () => {
  expect(installationCommands.map((command) => command.toJSON().default_member_permissions)).toEqual(["16", "16"]);
  const installed = new Set<string>();
  const actions: string[] = [];
  const first = Promise.withResolvers<void>();
  const installation = createInstallationHandler({
    async changeInstallation(_, action) {
      actions.push(action);
      if (action === "install") await first.promise;
      return { changed: true, enabled: action === "install" };
    },
  }, installed);
  const audit: JournalEntry[] = [];
  const handler = createCommandHandler({ append: async (entry) => { audit.push(entry); } }, installation,
    async () => { throw new Error("unexpected usage command"); });
  const replies: string[] = [];
  const interaction = {
    channel: { type: ChannelType.GuildText, id: initialScope.channelId, guildId: initialScope.guildId, nsfw: false },
    guildId: initialScope.guildId,
    channelId: initialScope.channelId,
    createdAt: new Date(initialScope.observedAt),
    user: { id: userId, displayName: "Discord 名稱" },
    member: { nick: "伺服器暱稱" },
    memberPermissions: new PermissionsBitField(),
    appPermissions: new PermissionsBitField([
      PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.ReadMessageHistory,
    ]),
    reply: async ({ content }: { content: string }) => { replies.push(content); },
    deferred: false,
    async deferReply() { this.deferred = true; },
    editReply: async (content: string) => { replies.push(content); },
  };
  let interactionNumber = 0;
  const call = (input: typeof interaction, commandName: "install" | "uninstall") =>
    handler({ ...input, id: String(++interactionNumber), commandName } as unknown as ChatInputCommandInteraction);
  await call(interaction, "install");
  await call(interaction, "uninstall");
  expect(actions).toEqual([]);
  expect(replies.at(-1)).toContain("管理頻道");
  expect(audit.slice(0, 3)).toMatchObject([
    { kind: "command_received", invocation: {
      interactionId: "1", guildId: initialScope.guildId, channelId: initialScope.channelId,
      actorId: userId, userNickname: "伺服器暱稱", commandName: "install", occurredAt: initialScope.observedAt,
    } },
    { kind: "command_result", interactionId: "1",
      result: { outcome: "denied", code: "missing_manage_channels", reply: replies[0] } },
    { kind: "command_reply", interactionId: "1", status: "sent" },
  ]);
  interaction.memberPermissions = new PermissionsBitField(PermissionFlagsBits.ManageChannels);
  const enabling = call(interaction, "install");
  const disabling = call({ ...interaction, appPermissions: new PermissionsBitField() }, "uninstall");
  await Bun.sleep(0);
  expect(actions).toEqual(["install"]);
  first.resolve();
  await Promise.all([enabling, disabling]);
  expect(actions).toEqual(["install", "uninstall"]);
  expect(installed.size).toBe(0);
  expect(replies.at(-1)).toContain("已關閉");
  expect(audit.find((entry) => entry.kind === "command_result" && entry.interactionId === "4")).toMatchObject({
    result: { outcome: "succeeded", code: "settings_changed", installation: { changed: true, enabled: false } },
  });
});

test("usage privately estimates token costs for ordinary server members", async () => {
  const model = "DeepSeek-V4.1-Flash";
  expect(commands.find((command) => command.name === "usage")?.toJSON()).toMatchObject({
    default_member_permissions: null,
    contexts: [InteractionContextType.Guild],
  });
  const queries: string[] = [];
  const usage = createUsageHandler({
    async usageTotals(model) {
      queries.push(model);
      return { matched: 3, uncached: 36_000, cached: 39_723, output: 100_001 };
    },
  }, { baseUrl: "https://pass.wafer.ai/v1/", model, apiKey: "test-key" });
  const audit: JournalEntry[] = [];
  const handler = createCommandHandler({ append: async (entry) => { audit.push(entry); } },
    async () => { throw new Error("unexpected installation command"); }, usage);
  const replies: string[] = [];
  const interaction = {
    commandName: "usage",
    guildId: initialScope.guildId as string | null,
    channelId: initialScope.channelId,
    createdAt: new Date(initialScope.observedAt),
    user: { id: userId, displayName: "Discord 名稱" },
    member: null,
    inGuild: () => true,
    memberPermissions: new PermissionsBitField(),
    reply: async ({ content, flags }: { content: string; flags?: MessageFlags }) => {
      expect(flags).toBeUndefined();
      replies.push(content);
    },
    deferred: false,
    async deferReply({ flags }: { flags: MessageFlags }) {
      expect(flags).toBe(MessageFlags.Ephemeral);
      this.deferred = true;
    },
    editReply: async (content: string) => { replies.push(content); },
  };
  let interactionNumber = 0;
  const call = (input = interaction) =>
    handler({ ...input, id: String(++interactionNumber) } as unknown as ChatInputCommandInteraction);
  await call({ ...interaction, guildId: null, inGuild: () => false });
  expect(queries).toEqual([]);
  expect(audit[1]).toMatchObject({ kind: "command_result", result: { outcome: "denied", code: "guild_required" } });
  expect(replies.at(-1)).toContain("請在伺服器內執行");

  const fetcher = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json({ data: [
    { id: "another-model" },
    { id: model.toLowerCase(), wafer: { pricing: {
      currency: "usd", input_cents_per_million: 20, input_microcents_per_million: 19_500_000,
      cache_read_cents_per_million: 1, cache_read_microcents_per_million: 600_000,
      output_cents_per_million: 65,
    } } },
  ] })).mockResolvedValue(new Response(null, { status: 503 }));
  try {
    await call();
    expect(queries).toEqual([model]);
    expect(fetcher.mock.calls[0][0]).toBe("https://pass.wafer.ai/v1/models");
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).get("authorization")).toBe("Bearer test-key");
    expect(replies.at(-1)).toBe("累積費用估算：US$0.072258988");
    await call();
    expect(replies.at(-1)).toBe("暫時無法取得適用的 Wafer 費率。");
    expect(audit[0]).toMatchObject({ kind: "command_received", invocation: { userNickname: "Discord 名稱" } });
    expect(audit[4]).toMatchObject({ kind: "command_result", result: {
      outcome: "succeeded", code: "estimate_returned", reply: "累積費用估算：US$0.072258988",
    } });
    expect(audit[7]).toMatchObject({ kind: "command_result", result: { outcome: "failed", code: "pricing_unavailable" } });
    await expect(call({ ...interaction, editReply: async () => { throw new Error("transport timeout"); } }))
      .rejects.toThrow("transport timeout");
    expect(audit.at(-1)).toEqual({ kind: "command_reply", interactionId: "4", status: "unknown" });
  } finally {
    fetcher.mockRestore();
  }
});

test("a message only triggers outside installed channels when directly mentioning or replying to the bot", async () => {
  const incoming = {
    type: MessageType.Default,
    content: "旁人的對話",
    channelId: initialScope.channelId,
    mentions: { users: new Set<string>(), repliedUser: null },
  };
  const call = (msg: unknown, enabled: boolean) => messageTrigger(msg as Message, botId, enabled);
  expect(await call(incoming, false)).toEqual({ trigger: undefined });
  expect(await call(incoming, true)).toEqual({ trigger: "installed" });
  expect(await call({ ...incoming, content: `<@${botId}> 問題`,
    mentions: { users: new Set([botId]) } }, false)).toEqual({ trigger: "mention" });
  expect(await call({ ...incoming, type: MessageType.Reply,
    reference: { messageId: "1", channelId: initialScope.channelId },
    fetchReference: async () => ({ author: { id: botId } }),
  }, false)).toEqual({ trigger: "reply" });
  expect(await call({ ...incoming, type: MessageType.Reply,
    reference: { messageId: "1", channelId: "another" }, mentions: { repliedUser: { id: botId } },
  }, false)).toEqual({ trigger: undefined });
});
