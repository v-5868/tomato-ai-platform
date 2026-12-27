import crypto from "node:crypto";
import cors from "@fastify/cors";
import Fastify, { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  ADAPTERS,
  parseChaosFailProvider,
  resolveRouteCandidates,
} from "../../../packages/providers/src/router.js";
import {
  CANONICAL_PROVIDERS,
  ChatCompletionRequest,
  ChatCompletionResponse,
  ProviderAttempt,
  ProviderError,
  ProviderName,
} from "../../../packages/providers/src/types.js";
import { pool, TeamRecord } from "../../../packages/shared/src/db.js";
import { env } from "../../../packages/shared/src/env.js";
import {
  findBlockedTopic,
  hashApiKey,
  redactPii,
  sha256Hex,
} from "../../../packages/shared/src/guardrails.js";
import {
  calculateCostInr,
  estimateMaxRequestCostInr,
  estimateTokensFromText,
} from "../../../packages/shared/src/pricing.js";
import {
  checkRpmRateLimit,
  enqueueTrace,
  getBreakerState,
  reconcileBudgetInr,
  recordProviderFailure,
  recordProviderSuccess,
  redis,
  reserveBudgetInr,
} from "../../../packages/shared/src/redis.js";

const evalTeamSchema = z.object({
  rpm: z.number().int().positive().max(10_000).optional(),
  budget_inr: z.number().positive().optional(),
  blocked_topics: z.array(z.string()).optional(),
});

const chatRequestSchema = z.object({
  model: z.string().default("auto"),
  messages: z
    .array(
      z.object({
        role: z.enum(["system", "user", "assistant", "tool"]),
        content: z.string().nullable().default(""),
        name: z.string().optional(),
        tool_call_id: z.string().optional(),
        tool_calls: z.any().optional(),
      }),
    )
    .min(1),
  temperature: z.number().min(0).max(2).optional(),
  max_tokens: z.number().int().positive().max(16_384).optional(),
  stream: z.boolean().optional(),
  tools: z.array(z.any()).optional(),
  tool_choice: z.any().optional(),
  response_format: z.any().optional(),
});

async function resolveTeamByApiKey(
  rawKey: string,
): Promise<{ team: TeamRecord; keyHash: string } | null> {
  const keyHash = hashApiKey(rawKey);
  const cacheKey = `auth:key:${keyHash}`;
  const cached = await redis.get(cacheKey);
  if (cached) {
    return { team: JSON.parse(cached) as TeamRecord, keyHash };
  }

  const res = await pool.query<TeamRecord>(
    `SELECT t.id, t.name, t.route_policy, t.rpm_limit, t.budget_inr::float8 AS budget_inr, t.blocked_topics
     FROM api_keys k
     JOIN teams t ON t.id = k.team_id
     WHERE k.key_hash = $1 AND k.is_active = true
     LIMIT 1`,
    [keyHash],
  );

  if (!res.rows.length) return null;
  const team = res.rows[0];
  await redis.set(cacheKey, JSON.stringify(team), "EX", 300);
  return { team, keyHash };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function openAiError(
  message: string,
  type: string,
  code: string | null = null,
) {
  return { error: { message, type, param: null, code } };
}

const app = Fastify({ logger: true });
await app.register(cors, { origin: true });

app.get("/", async () => ({ name: "Tomato AI Gateway", status: "ok", chat: "POST /v1/chat/completions" }));

app.get("/health", async () => {
  return { status: "ok", eval_mode: env.EVAL_MODE };
});

// Exact eval contract #2
app.get("/api/eval/providers", async () => {
  return { providers: CANONICAL_PROVIDERS };
});

// Exact eval contract #1 — guarded by EVAL_MODE=true, returns only {"api_key": "..."}
app.post("/api/eval/team", async (req: FastifyRequest, reply: FastifyReply) => {
  if (!env.EVAL_MODE) {
    return reply
      .code(404)
      .send(openAiError("Eval endpoints are disabled", "not_found_error"));
  }

  const parsed = evalTeamSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    return reply
      .code(400)
      .send(openAiError("Invalid team payload", "invalid_request_error"));
  }

  const rpm = parsed.data.rpm ?? 60;
  const budgetInr = parsed.data.budget_inr ?? 1000;
  const blockedTopics = parsed.data.blocked_topics ?? [];
  const teamName = `eval-${crypto.randomUUID().slice(0, 8)}`;
  const rawApiKey = `tmt_live_${crypto.randomBytes(24).toString("hex")}`;
  const keyHash = hashApiKey(rawApiKey);

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const teamRes = await client.query<{ id: string }>(
      `INSERT INTO teams (name, route_policy, rpm_limit, budget_inr, blocked_topics)
       VALUES ($1, 'cheapest', $2, $3, $4)
       RETURNING id`,
      [teamName, rpm, budgetInr, blockedTopics],
    );
    const teamId = teamRes.rows[0].id;
    await client.query(
      `INSERT INTO api_keys (team_id, key_hash, key_prefix, label)
       VALUES ($1, $2, $3, 'eval')`,
      [teamId, keyHash, rawApiKey.slice(0, 12)],
    );
    await client.query("COMMIT");

    return reply.code(200).send({ api_key: rawApiKey });
  } catch (err) {
    await client.query("ROLLBACK");
    req.log.error(err, "Failed to create eval team");
    return reply
      .code(500)
      .send(openAiError("Failed to create eval team", "server_error"));
  } finally {
    client.release();
  }
});

// Hot path: OpenAI-compatible POST /v1/chat/completions
app.post(
  "/v1/chat/completions",
  async (req: FastifyRequest, reply: FastifyReply) => {
    const startMs = Date.now();
    const requestId =
      (req.headers["x-request-id"] as string | undefined) ||
      `req_${crypto.randomUUID()}`;
    const sessionId = (req.headers["x-session-id"] as string | undefined) || null;
    reply.header("X-Request-Id", requestId);

    // 1. Auth
    const authHeader = req.headers.authorization;
    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return reply
        .code(401)
        .send(
          openAiError(
            "Missing Authorization: Bearer <api_key> header",
            "authentication_error",
            "missing_api_key",
          ),
        );
    }

    const rawKey = authHeader.slice(7).trim();
    const resolved = await resolveTeamByApiKey(rawKey);
    if (!resolved) {
      return reply
        .code(401)
        .send(
          openAiError(
            "Invalid API key",
            "authentication_error",
            "invalid_api_key",
          ),
        );
    }
    const { team, keyHash } = resolved;

    // 2. Validate body
    const parsedBody = chatRequestSchema.safeParse(req.body);
    if (!parsedBody.success) {
      return reply
        .code(400)
        .send(
          openAiError(
            `Invalid request body: ${parsedBody.error.issues[0]?.message ?? "schema error"}`,
            "invalid_request_error",
          ),
        );
    }
    const payload = parsedBody.data as ChatCompletionRequest;

    // 3. Rate limit (Redis Lua sliding window RPM)
    const rl = await checkRpmRateLimit(keyHash, team.rpm_limit, requestId);
    if (!rl.allowed) {
      reply.header("Retry-After", String(rl.retryAfterSeconds));
      return reply
        .code(429)
        .send(
          openAiError(
            `Rate limit exceeded (${team.rpm_limit} RPM). Retry in ${rl.retryAfterSeconds}s.`,
            "rate_limit_error",
            "rate_limit_exceeded",
          ),
        );
    }

    // 4. Guardrails IN: PII redaction + blocked topics (before cache/provider/logs)
    const redactedTypes = new Set<string>();
    const sanitizedMessages = payload.messages.map((m) => {
      if (!m.content) return m;
      const result = redactPii(m.content);
      result.redactedTypes.forEach((t) => redactedTypes.add(t));
      return { ...m, content: result.text };
    });

    const userJoinedText = sanitizedMessages
      .filter((m) => m.role === "user")
      .map((m) => m.content ?? "")
      .join("\n");

    const blockedHit = findBlockedTopic(userJoinedText, team.blocked_topics);
    if (blockedHit) {
      await enqueueTrace({
        request_id: requestId,
        session_id: sessionId,
        team_id: team.id,
        route_policy: team.route_policy,
        requested_model: payload.model,
        status_code: 400,
        error_type: "policy_violation",
        latency_ms: Date.now() - startMs,
        cache_hit: false,
        fallback_used: false,
        redacted_prompt_hash: sha256Hex(userJoinedText),
      });

      return reply
        .code(400)
        .send(
          openAiError(
            `Request violates team blocked-topics policy (${blockedHit}).`,
            "policy_violation",
            "blocked_topic",
          ),
        );
    }

    const sanitizedRequest: ChatCompletionRequest = {
      ...payload,
      messages: sanitizedMessages,
    };
    const promptHash = sha256Hex(
      sanitizedMessages.map((m) => `${m.role}:${m.content ?? ""}`).join("|"),
    );

    // 5. Routing & Chaos hook
    const candidates = resolveRouteCandidates(payload.model, team.route_policy);
    const chaosFailProvider = parseChaosFailProvider(
      req.headers["x-tomato-chaos"] as string | undefined,
    );

    // 6. Pre-flight INR budget check
    const estPromptTokens = estimateTokensFromText(
      sanitizedMessages.map((m) => m.content ?? "").join(" "),
    );
    const reservedCostInr = estimateMaxRequestCostInr(
      candidates[0].model,
      estPromptTokens,
      payload.max_tokens ?? 512,
    );
    const budgetCheck = await reserveBudgetInr(
      team.id,
      team.budget_inr,
      reservedCostInr,
    );
    if (!budgetCheck.allowed) {
      return reply
        .code(429)
        .send(
          openAiError(
            `Team budget exhausted (limit ₹${team.budget_inr.toFixed(2)}, spent ₹${budgetCheck.currentSpendInr.toFixed(2)}).`,
            "insufficient_quota",
            "budget_exceeded",
          ),
        );
    }

    // 7. Execute provider calls with retry, jitter, circuit breaker, chaos bypass, fallback
    const attempts: ProviderAttempt[] = [];
    let selectedProvider: ProviderName | null = null;
    let selectedModel: string | null = null;
    let lastError: unknown = null;

    const executeWithRetry = async <T>(
      candidate: { provider: ProviderName; model: string },
      fn: (signal: AbortSignal) => Promise<T>,
    ): Promise<T> => {
      // Chaos hook: throw 503 BEFORE calling provider, DO NOT trip real circuit breaker
      if (chaosFailProvider === candidate.provider) {
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          status: 503,
          latency_ms: 0,
          error: `Chaos injected failure for ${candidate.provider}`,
          chaos: true,
        });
        throw new ProviderError(
          candidate.provider,
          `Chaos injected 503 for ${candidate.provider}`,
          503,
          false,
        );
      }

      const breaker = await getBreakerState(candidate.provider);
      if (breaker === "open") {
        attempts.push({
          provider: candidate.provider,
          model: candidate.model,
          status: 503,
          latency_ms: 0,
          error: "circuit_breaker_open",
        });
        throw new ProviderError(
          candidate.provider,
          `Circuit breaker open for ${candidate.provider}`,
          503,
          false,
        );
      }

      const maxAttempts = 2;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const attemptStart = Date.now();
        const controller = new AbortController();
        const timer = setTimeout(
          () => controller.abort(),
          env.PROVIDER_TIMEOUT_MS,
        );
        try {
          const result = await fn(controller.signal);
          clearTimeout(timer);
          await recordProviderSuccess(candidate.provider);
          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            status: 200,
            latency_ms: Date.now() - attemptStart,
          });
          return result;
        } catch (err) {
          clearTimeout(timer);
          const isAbort = err instanceof Error && err.name === "AbortError";
          const status =
            err instanceof ProviderError ? err.status : isAbort ? 504 : 502;
          const retryable =
            err instanceof ProviderError ? err.retryable : true;
          attempts.push({
            provider: candidate.provider,
            model: candidate.model,
            status,
            latency_ms: Date.now() - attemptStart,
            error: err instanceof Error ? err.message.slice(0, 160) : "error",
          });

          if (attempt < maxAttempts && retryable) {
            const jitter = Math.floor(Math.random() * 120);
            await sleep(150 * attempt + jitter);
            continue;
          }

          await recordProviderFailure(candidate.provider);
          throw err;
        }
      }
      throw new Error("Unreachable retry loop exit");
    };

    // Streaming branch
    if (payload.stream) {
      let headersSent = false;
      let ttftMs: number | null = null;

      for (const candidate of candidates) {
        try {
          const adapter = ADAPTERS[candidate.provider];
          const streamResult = await executeWithRetry(
            candidate,
            async (signal) => {
              return adapter.chatStream(
                sanitizedRequest,
                candidate.model,
                signal,
                (chunk) => {
                  if (!headersSent) {
                    headersSent = true;
                    ttftMs = Date.now() - startMs;
                    reply.raw.writeHead(200, {
                      "Content-Type": "text/event-stream; charset=utf-8",
                      "Cache-Control": "no-cache, no-transform",
                      Connection: "keep-alive",
                      "X-Request-Id": requestId,
                      "X-Tomato-Provider": candidate.provider,
                    });
                  }
                  reply.raw.write(`data: ${JSON.stringify(chunk)}\n\n`);
                },
              );
            },
          );

          selectedProvider = candidate.provider;
          selectedModel = candidate.model;
          if (!headersSent) {
            reply.raw.writeHead(200, {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
            });
          }
          reply.raw.write("data: [DONE]\n\n");
          reply.raw.end();

          const usageEstimated = !streamResult.usage;
          const promptTokens = streamResult.usage?.prompt_tokens ?? estPromptTokens;
          const completionTokens =
            streamResult.usage?.completion_tokens ??
            estimateTokensFromText(streamResult.accumulatedText);
          const actualCostInr = calculateCostInr(
            candidate.model,
            promptTokens,
            completionTokens,
          );
          await reconcileBudgetInr(team.id, reservedCostInr, actualCostInr);

          await enqueueTrace({
            request_id: requestId,
            session_id: sessionId,
            team_id: team.id,
            route_policy: team.route_policy,
            requested_model: payload.model,
            selected_provider: selectedProvider,
            selected_model: selectedModel,
            provider_attempts: attempts,
            prompt_tokens: promptTokens,
            completion_tokens: completionTokens,
            usage_estimated: usageEstimated,
            cost_inr: actualCostInr,
            latency_ms: Date.now() - startMs,
            ttft_ms: ttftMs,
            status_code: 200,
            cache_hit: false,
            fallback_used: attempts.length > 1,
            redacted_prompt_hash: promptHash,
          });
          return reply;
        } catch (err) {
          lastError = err;
          if (headersSent) break;
        }
      }

      if (!headersSent) {
        await reconcileBudgetInr(team.id, reservedCostInr, 0);
        return reply
          .code(502)
          .send(
            openAiError(
              lastError instanceof Error
                ? lastError.message
                : "All providers failed",
              "server_error",
              "provider_unavailable",
            ),
          );
      }
      reply.raw.end();
      return reply;
    }

    // Non-streaming branch
    let responseData: ChatCompletionResponse | null = null;
    for (const candidate of candidates) {
      try {
        const adapter = ADAPTERS[candidate.provider];
        responseData = await executeWithRetry(candidate, (signal) =>
          adapter.chat(sanitizedRequest, candidate.model, signal),
        );
        selectedProvider = candidate.provider;
        selectedModel = candidate.model;
        break;
      } catch (err) {
        lastError = err;
      }
    }

    if (!responseData || !selectedModel || !selectedProvider) {
      await reconcileBudgetInr(team.id, reservedCostInr, 0);
      await enqueueTrace({
        request_id: requestId,
        session_id: sessionId,
        team_id: team.id,
        route_policy: team.route_policy,
        requested_model: payload.model,
        provider_attempts: attempts,
        status_code: 502,
        error_type: "provider_unavailable",
        latency_ms: Date.now() - startMs,
        cache_hit: false,
        fallback_used: attempts.length > 1,
        redacted_prompt_hash: promptHash,
      });
      return reply
        .code(502)
        .send(
          openAiError(
            lastError instanceof Error
              ? lastError.message
              : "All providers failed",
            "server_error",
            "provider_unavailable",
          ),
        );
    }

    const usageEstimated =
      !responseData.usage || responseData.usage.total_tokens === 0;
    const promptTokens = responseData.usage?.prompt_tokens || estPromptTokens;
    const completionTokens =
      responseData.usage?.completion_tokens ||
      estimateTokensFromText(responseData.choices[0]?.message?.content ?? "");
    const actualCostInr = calculateCostInr(
      selectedModel,
      promptTokens,
      completionTokens,
    );
    await reconcileBudgetInr(team.id, reservedCostInr, actualCostInr);

    await enqueueTrace({
      request_id: requestId,
      session_id: sessionId,
      team_id: team.id,
      route_policy: team.route_policy,
      requested_model: payload.model,
      selected_provider: selectedProvider,
      selected_model: selectedModel,
      provider_attempts: attempts,
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      usage_estimated: usageEstimated,
      cost_inr: actualCostInr,
      latency_ms: Date.now() - startMs,
      status_code: 200,
      cache_hit: false,
      fallback_used: attempts.length > 1,
      redacted_prompt_hash: promptHash,
      pii_redacted_types: [...redactedTypes],
    });

    reply.header("X-Tomato-Provider", selectedProvider);
    reply.header("X-Tomato-Fallback", attempts.length > 1 ? "true" : "false");
    return reply.code(200).send(responseData);
  },
);

const start = async () => {
  try {
    await app.listen({ port: env.PORT, host: env.HOST });
    app.log.info(
      `Tomato Gateway listening on http://${env.HOST}:${env.PORT} (EVAL_MODE=${env.EVAL_MODE})`,
    );
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
};

start();

