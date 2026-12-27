export interface ModelPricing {
  inputInrPer1k: number;
  outputInrPer1k: number;
}

// List prices in INR per 1,000 tokens, at about 86 rupees per dollar
export const MODEL_PRICING_INR: Record<string, ModelPricing> = {
  "openai/gpt-oss-20b": { inputInrPer1k: 0.00645, outputInrPer1k: 0.0258 },
  "openai/gpt-oss-120b": { inputInrPer1k: 0.0129, outputInrPer1k: 0.0516 },
  "gemini-3.5-flash-lite": { inputInrPer1k: 0.0258, outputInrPer1k: 0.215 },
  "gemini-3.8-flash": { inputInrPer1k: 0.0645, outputInrPer1k: 0.3225 },
};

const DEFAULT_PRICING: ModelPricing = {
  inputInrPer1k: 0.05,
  outputInrPer1k: 0.15,
};

export function estimateTokensFromText(text: string): number {
  if (!text) return 0;
  // Rough 4 chars/token heuristic used only when provider omits usage
  return Math.max(1, Math.ceil(text.length / 4));
}

export function calculateCostInr(
  model: string,
  promptTokens: number,
  completionTokens: number,
): number {
  const pricing = MODEL_PRICING_INR[model] ?? DEFAULT_PRICING;
  const cost =
    (promptTokens / 1000) * pricing.inputInrPer1k +
    (completionTokens / 1000) * pricing.outputInrPer1k;
  return Number(cost.toFixed(6));
}

export function estimateMaxRequestCostInr(
  model: string,
  promptTokens: number,
  maxTokens = 512,
): number {
  return calculateCostInr(model, promptTokens, maxTokens);
}
