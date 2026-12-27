export interface ModelPricing {
  inputInrPer1k: number;
  outputInrPer1k: number;
}

// Indicative INR pricing per 1,000 tokens (adjust to match billing rate sheet)
export const MODEL_PRICING_INR: Record<string, ModelPricing> = {
  "gpt-4o-mini": { inputInrPer1k: 0.013, outputInrPer1k: 0.052 },
  "gpt-4o": { inputInrPer1k: 0.215, outputInrPer1k: 0.86 },
  "claude-haiku-5-5": { inputInrPer1k: 0.0086, outputInrPer1k: 0.043 },
  "claude-sonnet-5-5": { inputInrPer1k: 0.172, outputInrPer1k: 0.86 },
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
