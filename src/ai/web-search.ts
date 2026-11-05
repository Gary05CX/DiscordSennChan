import { z } from "zod";

export interface Evidence {
  title: string;
  snippet: string;
  url: string;
}

const responseSchema = z.object({ results: z.array(z.unknown()) });
const resultSchema = z.object({
  title: z.string(),
  content: z.string().optional(),
  url: z.string().url(),
});

export function publicQuery(query: string): string | undefined {
  const value = query.trim().replace(/\s+/g, " ");
  return value.length >= 2 && value.length <= 160 &&
    !/(?:@|https?:|www\.|discord\.gg|\d{8,}|\+\d[\d ()-]{7,}|\b(?:api[_ -]?key|bearer|password|token)\b)/i.test(value)
    ? value : undefined;
}

export function createWebSearch(baseUrl: string) {
  return async (query: string): Promise<Evidence[]> => {
    const url = new URL(`${baseUrl.replace(/\/+$/, "")}/search`);
    url.searchParams.set("q", query);
    url.searchParams.set("format", "json");
    const response = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: "error" });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("search_http_error");
    }
    const { results } = responseSchema.parse(await response.json());
    const evidence: Evidence[] = [];
    const seen = new Set<string>();
    for (const item of results) {
      const result = resultSchema.safeParse(item);
      if (!result.success) continue;
      const link = new URL(result.data.url);
      if (!["https:", "http:"].includes(link.protocol) || link.username || link.password ||
          seen.has(link.href)) continue;
      seen.add(link.href);
      evidence.push({
        title: result.data.title.slice(0, 200),
        snippet: result.data.content?.slice(0, 600) ?? "",
        url: link.href,
      });
      if (evidence.length === 5) break;
    }
    return evidence;
  };
}

export type WebSearch = ReturnType<typeof createWebSearch>;
