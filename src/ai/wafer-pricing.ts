import { z } from "zod";
import type { ModelConfig } from "../config.ts";

const waferBaseUrl = "https://pass.wafer.ai/v1";
const price = z.number().finite().nonnegative().nullish();
const catalog = z.object({ data: z.array(z.object({ id: z.string(), wafer: z.unknown() })) });
const modelCard = z.object({ pricing: z.object({
  currency: z.literal("usd"),
  input_cents_per_million: price,
  input_microcents_per_million: price,
  cache_read_cents_per_million: price,
  cache_read_microcents_per_million: price,
  output_cents_per_million: price,
  output_microcents_per_million: price,
}) });

// Convert either catalog unit to USD per million tokens. Prefer exact microcents.
function dollars(cents: number | null | undefined, microcents: number | null | undefined) {
  if (microcents != null) return microcents / 100_000_000;
  if (cents != null) return cents / 100;
}

export async function waferPrices(config: ModelConfig) {
  if (config.baseUrl.replace(/\/+$/, "") !== waferBaseUrl) return;
  try {
    const response = await fetch(`${waferBaseUrl}/models`, {
      headers: config.apiKey ? { authorization: `Bearer ${config.apiKey}` } : {},
      signal: AbortSignal.timeout(5_000),
      redirect: "error",
    });
    if (!response.ok) {
      await response.body?.cancel();
      return;
    }
    const models = catalog.parse(await response.json());
    const model = models.data.find(({ id }) => id.toLowerCase() === config.model.toLowerCase());
    const { pricing } = modelCard.parse(model?.wafer);
    const input = dollars(pricing.input_cents_per_million, pricing.input_microcents_per_million);
    const cached = dollars(pricing.cache_read_cents_per_million, pricing.cache_read_microcents_per_million);
    const output = dollars(pricing.output_cents_per_million, pricing.output_microcents_per_million);
    if (input !== undefined && output !== undefined) return { input, cached, output };
  } catch {
    // Let /usage report that rates are unavailable.
  }
}
