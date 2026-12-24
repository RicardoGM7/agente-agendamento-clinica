import { google } from "@ai-sdk/google";
import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { getEnv } from "../config/env.ts";

// Gemini Flash public reference pricing (USD per 1M tokens)
// Used for transparent cost estimation in evals and README.
const MODEL_PRICING_PER_MILLION: Record<
  string,
  { inputUsd: number; outputUsd: number }
> = {
  "gemini-3.5-flash-lite": { inputUsd: 0.3, outputUsd: 2.5 },
  "gemini-2.5-flash": { inputUsd: 0.3, outputUsd: 2.5 },
  "gemini-2.0-flash": { inputUsd: 0.1, outputUsd: 0.4 },
  "gemini-2.5-flash-lite": { inputUsd: 0.1, outputUsd: 0.4 },
};

export function estimateCostUsd(
  modelName: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const pricing =
    MODEL_PRICING_PER_MILLION[modelName] ??
    MODEL_PRICING_PER_MILLION["gemini-3.5-flash-lite"]!;
  const inputCost = (inputTokens / 1_000_000) * pricing.inputUsd;
  const outputCost = (outputTokens / 1_000_000) * pricing.outputUsd;
  return Number((inputCost + outputCost).toFixed(6));
}

export function createOfflineFallbackMockModel(): LanguageModel {
  return new MockLanguageModelV4({
    doGenerate: async () => ({
      content: [
        {
          type: "text",
          text: "Modo mock ativo. Configure LLM_PROVIDER=google e GOOGLE_GENERATIVE_AI_API_KEY no .env para conversar com o Gemini.",
        },
      ],
      finishReason: { unified: "stop", raw: undefined },
      usage: {
        inputTokens: {
          total: 10,
          noCache: 10,
          cacheRead: undefined,
          cacheWrite: undefined,
        },
        outputTokens: {
          total: 15,
          text: 15,
          reasoning: undefined,
        },
      },
      warnings: [],
    }),
  });
}

export function createLanguageModelFromEnv(): {
  model: LanguageModel;
  provider: "google" | "mock";
  modelName: string;
} {
  const env = getEnv();

  if (env.LLM_PROVIDER === "mock") {
    return {
      model: createOfflineFallbackMockModel(),
      provider: "mock",
      modelName: "mock",
    };
  }

  if (!env.GOOGLE_GENERATIVE_AI_API_KEY?.trim()) {
    throw new Error(
      "GOOGLE_GENERATIVE_AI_API_KEY é obrigatória quando LLM_PROVIDER=google. " +
        "Configure no .env ou use LLM_PROVIDER=mock para rodar offline.",
    );
  }

  return {
    model: google(env.LLM_MODEL),
    provider: "google",
    modelName: env.LLM_MODEL,
  };
}
