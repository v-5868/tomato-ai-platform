import { pool } from "../../../packages/shared/src/db.js";
import { env } from "../../../packages/shared/src/env.js";
import { redis } from "../../../packages/shared/src/redis.js";

// Moves trace events from the Redis stream into Postgres, off the hot path.
const GROUP = "trace-writers";
const NAME = process.env.WORKER_NAME ?? "worker-1";
const COLS = ["request_id","session_id","team_id","route_policy","requested_model","selected_provider",
  "selected_model","provider_attempts","prompt_tokens","completion_tokens","usage_estimated","cost_inr",
  "latency_ms","ttft_ms","status_code","error_type","cache_hit","fallback_used","redacted_prompt_hash"];
const DEFAULTS: Record<string, unknown> = { provider_attempts: [], prompt_tokens: 0, completion_tokens: 0,
  usage_estimated: false, cost_inr: 0, latency_ms: 0, status_code: 200, cache_hit: false, fallback_used: false };
const SQL = `INSERT INTO traces (${COLS.join(",")}) VALUES (${COLS.map((_, i) => `$${i + 1}`).join(",")})`;

await redis.xgroup("CREATE", env.TRACE_STREAM_KEY, GROUP, "0", "MKSTREAM").catch((e) => {
  if (!String(e).includes("BUSYGROUP")) throw e;
});

let cursor = "0"; // first retry what was read but never acknowledged, then read new events
for (;;) {
  const res = (await redis.xreadgroup("GROUP", GROUP, NAME, "COUNT", 100, "BLOCK", 1000,
    "STREAMS", env.TRACE_STREAM_KEY, cursor)) as [string, [string, string[]][]][] | null;
  const entries = res?.[0]?.[1] ?? [];
  if (!entries.length) { cursor = ">"; continue; }
  for (const [id, fields] of entries) {
    try {
      const event = JSON.parse(fields[1]);
      await pool.query(SQL, COLS.map((c) => {
        const v = event[c] ?? DEFAULTS[c] ?? null;
        return c === "provider_attempts" ? JSON.stringify(v) : v;
      }));
    } catch (err) {
      const code = String((err as { code?: string }).code ?? "");
      const badEvent = err instanceof SyntaxError || code.startsWith("22") || code.startsWith("23");
      console.error("trace write failed", id, err);
      if (!badEvent) { // database problem: keep the event and try again
        cursor = "0";
        await new Promise((r) => setTimeout(r, 2000));
        break;
      }
    }
    await redis.xack(env.TRACE_STREAM_KEY, GROUP, id);
  }
}
