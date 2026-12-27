import { anthropicAdapter } from "./anthropic.js";
import { openaiAdapter } from "./openai.js";
import { ProviderAdapter, ProviderName } from "./types.js";

export interface RouteCandidate {
  provider: ProviderName;
  model: string;
}

export const ADAPTERS: Record<ProviderName, ProviderAdapter> = {
  openai: openaiAdapter,
  anthropic: anthropicAdapter,
};

const POLICY_ROUTES: Record<"cheapest" | "fastest" | "quality", RouteCandidate[]> = {
  cheapest: [
    { provider: "anthropic", model: "claude-haiku-5-5" },
    { provider: "openai", model: "gpt-4o-mini" },
  ],
  fastest: [
    { provider: "openai", model: "gpt-4o-mini" },
    { provider: "anthropic", model: "claude-haiku-5-5" },
  ],
  quality: [
    { provider: "anthropic", model: "claude-sonnet-5-5" },
    { provider: "openai", model: "gpt-4o" },
  ],
};

const KNOWN_MODELS: Record<string, ProviderName> = {
  "gpt-4o-mini": "openai",
  "gpt-4o": "openai",
  "claude-haiku-5-5": "anthropic",
  "claude-sonnet-5-5": "anthropic",
};

/**
 * Resolves model="auto" or any unknown model name to the team's policy route.
 * Never returns 404 for unknown models.
 */
export function resolveRouteCandidates(
  requestedModel: string | undefined,
  policy: "cheapest" | "fastest" | "quality",
): RouteCandidate[] {
  const normalized = (requestedModel ?? "auto").trim();
  const policyList = POLICY_ROUTES[policy] ?? POLICY_ROUTES.cheapest;

  if (!normalized || normalized === "auto" || !(normalized in KNOWN_MODELS)) {
    return [...policyList];
  }

  const primaryProvider = KNOWN_MODELS[normalized];
  const fallback = policyList.filter((c) => c.provider !== primaryProvider);
  return [{ provider: primaryProvider, model: normalized }, ...fallback];
}

/**
 * Parses X-Tomato-Chaos: fail-provider=<name>
 */
export function parseChaosFailProvider(headerValue: string | undefined): ProviderName | null {
  if (!headerValue) return null;
  const match = headerValue.match(/fail-provider\s*=\s*([a-z0-9_-]+)/i);
  if (!match) return null;
  const candidate = match[1].toLowerCase();
  if (candidate === "openai" || candidate === "anthropic") {
    return candidate;
  }
  return null;
}
