import { Redis } from "ioredis";
import { env } from "./env.js";

export const redis = new Redis(env.REDIS_URL, {
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
});

// Atomic sliding-window RPM rate limiter using a Redis Sorted Set
const RATE_LIMIT_LUA = `
local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]

redis.call('ZREMRANGEBYSCORE', key, 0, now - window)
local current = redis.call('ZCARD', key)

if current >= limit then
  local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retry_ms = window
  if oldest[2] then
    retry_ms = math.max(1000, window - (now - tonumber(oldest[2])))
  end
  return {0, current, math.ceil(retry_ms / 1000)}
end

redis.call('ZADD', key, now, member)
redis.call('PEXPIRE', key, window)
return {1, current + 1, 0}
`;

export interface RateLimitResult {
  allowed: boolean;
  currentCount: number;
  retryAfterSeconds: number;
}

export async function checkRpmRateLimit(
  apiKeyHash: string,
  rpmLimit: number,
  requestId: string,
): Promise<RateLimitResult> {
  const now = Date.now();
  const windowMs = 60_000;
  const key = `ratelimit:rpm:${apiKeyHash}`;
  const res = (await redis.eval(
    RATE_LIMIT_LUA,
    1,
    key,
    String(now),
    String(windowMs),
    String(rpmLimit),
    `${now}:${requestId}`,
  )) as [number, number, number];

  return {
    allowed: res[0] === 1,
    currentCount: Number(res[1]),
    retryAfterSeconds: Number(res[2]),
  };
}

// Per-provider circuit breaker: open after N failures in W sec, half-open after cooldown
export type BreakerState = "closed" | "open" | "half_open";

export async function getBreakerState(provider: string): Promise<BreakerState> {
  const stateKey = `cb:${provider}:state`;
  const val = await redis.get(stateKey);
  if (val === "open") return "open";
  if (val === "half_open") return "half_open";
  return "closed";
}

export async function recordProviderSuccess(provider: string): Promise<void> {
  await redis
    .multi()
    .del(`cb:${provider}:failures`)
    .del(`cb:${provider}:state`)
    .exec();
}

export async function recordProviderFailure(provider: string): Promise<void> {
  const failKey = `cb:${provider}:failures`;
  const stateKey = `cb:${provider}:state`;
  const count = await redis.incr(failKey);
  if (count === 1) {
    await redis.expire(failKey, env.CB_WINDOW_SECONDS);
  }
  if (count >= env.CB_FAILURE_THRESHOLD) {
    await redis.set(stateKey, "open", "EX", env.CB_COOLDOWN_SECONDS);
  }
}

export async function reserveBudgetInr(
  teamId: string,
  budgetLimitInr: number,
  estimatedCostInr: number,
): Promise<{ allowed: boolean; currentSpendInr: number }> {
  const spendKey = `budget:spend:${teamId}`;
  const newTotal = await redis.incrbyfloat(spendKey, estimatedCostInr);
  const numericTotal = Number(newTotal);
  if (numericTotal > budgetLimitInr) {
    await redis.incrbyfloat(spendKey, -estimatedCostInr);
    return { allowed: false, currentSpendInr: numericTotal - estimatedCostInr };
  }
  return { allowed: true, currentSpendInr: numericTotal };
}

export async function reconcileBudgetInr(
  teamId: string,
  reservedCostInr: number,
  actualCostInr: number,
): Promise<number> {
  const delta = actualCostInr - reservedCostInr;
  if (Math.abs(delta) < 1e-9) {
    const val = await redis.get(`budget:spend:${teamId}`);
    return Number(val ?? 0);
  }
  const updated = await redis.incrbyfloat(`budget:spend:${teamId}`, delta);
  return Math.max(0, Number(updated));
}

export async function enqueueTrace(payload: Record<string, unknown>): Promise<void> {
  try {
    await redis.xadd(
      env.TRACE_STREAM_KEY,
      "MAXLEN",
      "~",
      "50000",
      "*",
      "event",
      JSON.stringify(payload),
    );
  } catch {
    // Trace pipeline must never break the hot path response
  }
}
