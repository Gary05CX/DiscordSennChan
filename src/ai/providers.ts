// OpenAI-compatible API roots. Presets never activate a route on their own.
export const providerPresets = {
  openai: { baseUrl: "https://api.openai.com/v1", keyEnv: "OPENAI_API_KEY", tokenParameter: "max_completion_tokens" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", keyEnv: "OPENROUTER_API_KEY" },
  deepseek: { baseUrl: "https://api.deepseek.com", keyEnv: "DEEPSEEK_API_KEY" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyEnv: "GEMINI_API_KEY" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", keyEnv: "GROQ_API_KEY", tokenParameter: "max_completion_tokens" },
  mistral: { baseUrl: "https://api.mistral.ai/v1", keyEnv: "MISTRAL_API_KEY" },
  together: { baseUrl: "https://api.together.ai/v1", keyEnv: "TOGETHER_API_KEY" },
  fireworks: { baseUrl: "https://api.fireworks.ai/inference/v1", keyEnv: "FIREWORKS_API_KEY" },
  xai: { baseUrl: "https://api.x.ai/v1", keyEnv: "XAI_API_KEY" },
  wafer: { baseUrl: "https://pass.wafer.ai/v1", keyEnv: "WAFER_API_KEY" },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1" },
  lmstudio: { baseUrl: "http://127.0.0.1:1234/v1" },
  vllm: { baseUrl: "http://127.0.0.1:8000/v1" },
} satisfies Record<string, {
  baseUrl: string; keyEnv?: string; tokenParameter?: "max_tokens" | "max_completion_tokens";
}>;

export type ProviderName = keyof typeof providerPresets;
export const providerNames = Object.keys(providerPresets) as [ProviderName, ...ProviderName[]];

export function preset(name: ProviderName | undefined): {
  baseUrl: string; keyEnv?: string; tokenParameter?: "max_tokens" | "max_completion_tokens";
} | undefined {
  return name === undefined ? undefined : providerPresets[name];
}
