import type { ChannelScope, ChatMessage, Turn } from "../src/types.ts";

export const botId = "222000000000000001";
export const userId = "222000000000000002";
export const initialScope: ChannelScope = {
  guildId: "333000000000000001",
  channelId: "333000000000000002",
  adult: false,
  epoch: 0,
  observedAt: "2026-11-04T00:00:00.000Z",
  historyAfter: null,
};

export function message(id: string, text = "這個問題怎麼解？"): ChatMessage {
  return {
    id, authorId: userId, author: "小明", role: "user", text,
    createdAt: "2026-11-04T00:00:00.000Z", referenceId: null, attachments: [],
  };
}

export function turn(overrides: Partial<Turn> = {}): Turn {
  const input = message("555000000000000002");
  return {
    id: input.id, message: input, scope: initialScope, trigger: "mention", state: "processing",
    reply: null, thinkingId: null, thinkingStartedAt: null, sendStartedAt: null, sendAttempts: 0, ...overrides,
  };
}
