export function withoutBotMention(text: string, botId: string): string {
  return text.replaceAll(`<@${botId}>`, "").replaceAll(`<@!${botId}>`, "").trim();
}

export function languagePrompt(text: string): string {
  const ownText = text.replace(/```[\s\S]*?```|`[^`\n]+`/g, "")
    .replace(/^\s*>.*$/gm, "").replace(/https?:\/\/\S+/g, "");
  if (/(?:唔|冇|嘅|喺|佢|啲|咗|嚟|畀|哋|咁|係咪|點解|點樣|乜嘢|而家)/u.test(ownText)) {
    return "用自然的香港粵語（繁體字）回答。";
  }
  if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Cyrillic}\p{Script=Arabic}]/u.test(ownText) ||
      (!/\p{Script=Han}/u.test(ownText) && /\p{L}{2,}/u.test(ownText))) {
    return "以目前使用者明確使用的語言回答。";
  }
  return "用臺灣繁體中文和自然的國語書面語回答，採用臺灣常用詞彙。";
}

export function hasRepeatedClosingMarkers(text: string): boolean {
  // Look for a runaway closing sequence at the end, including replies previously truncated with an ellipsis.
  return /(?:[}\]]\s*`{3,}\s*){4}[}\]`\s…]*$/u.test(text);
}

export function publicReply(text: string): string | undefined {
  if (hasRepeatedClosingMarkers(text)) return undefined;
  const visible = text
    .replace(/&lt;(\/?(?:think|thinking|reasoning|analysis)\b.*?)&gt;/gi, "<$1>")
    .replace(/<(think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/\[(think|thinking|reasoning|analysis)\][\s\S]*?\[\/\1\]/gi, "")
    .replace(/^```(?:think|thinking|reasoning|analysis)[ \t]*\r?\n[\s\S]*?(?:^```[ \t]*\r?$|(?![\s\S]))/gim, "");
  const parts = visible.split(/(```[\s\S]*?```|`[^`\n]+`)/);
  const sources = /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:來源|資料來源|參考資料|參考來源|sources?|references?|citations?)(?:\*\*)?\s*(?=[:：]|$)/im;
  let body = "";
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 1) {
      body += part;
      continue;
    }
    const sourceStart = part.search(sources);
    body += (sourceStart < 0 ? part : part.slice(0, sourceStart))
      .replace(/!?\[([^\]\n]+)\]\((?:https?:\/\/|\/\/)[^)]+\)/gi, "$1")
      .replace(/<?(?:https?:\/\/|www\.)[^\s<>]+>?/gi, "")
      .replace(/\[\^?\d+(?:\s*[,–-]\s*\d+)*\](?![[(\w])|【\d+】/g, "")
      .replace(/\[\[?source[_ -]?\d+\]?\]/gi, "");
    if (sourceStart >= 0) break;
  }
  const cleaned = body.trim();
  if (!cleaned || /(?:<|\[)\/?(?:think|thinking|reasoning|analysis)\b/i.test(cleaned) ||
      /^\s*(?:#{1,6}\s+)?(?:\*\*)?(?:思考(?:過程)?|推理(?:過程)?|思路|reasoning|analysis|chain of thought)(?:\*\*)?\s*[:：]/im.test(cleaned)) {
    return undefined;
  }
  if (cleaned.length <= 2000) return cleaned;
  // Do not cut a surrogate pair in half at Discord's limit.
  return cleaned.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, "") + "…";
}
