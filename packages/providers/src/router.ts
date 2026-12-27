import { geminiAdapter, groqAdapter } from "./openai.js";
import { ProviderAdapter, ProviderName } from "./types.js";

export interface RouteCandidate {
  provider: ProviderName;
  model: string;
}

export const ADAPTERS: Record<ProviderName, ProviderAdapter> = {
  gemini: geminiAdapter,
  groq: groqAdapter,
};

const g20 = { provider: "groq", model: "openai/gpt-oss-20b" } as const;
const g120 = { provider: "groq", model: "openai/gpt-oss-120b" } as const;
const lite = { provider: "gemini", model: "gemini-3.5-flash-lite" } as const;
const flash = { provider: "gemini", model: "gemini-3.8-flash" } as const;

const POLICY_ROUTES: Record<"cheapest" | "fastest" | "quality", RouteCandidate[]> = {
  cheapest: [g20, lite],
  fastest: [g20, lite],
  quality: [flash, g120],
};

const KNOWN_MODELS: Record<string, ProviderName> = {
  "openai/gpt-oss-20b": "groq",
  "openai/gpt-oss-120b": "groq",
  "gemini-3.5-flash-lite": "gemini",
  "gemini-3.8-flash": "gemini",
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
  if (candidate === "gemini" || candidate === "groq") {
    return candidate;
  }
  return null;
}
