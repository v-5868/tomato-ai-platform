import crypto from "node:crypto";
import { readFile } from "node:fs/promises";
import Fastify from "fastify";
import { pool } from "../../../packages/shared/src/db.js";
import { hashApiKey } from "../../../packages/shared/src/guardrails.js";
import { redis } from "../../../packages/shared/src/redis.js";

const TOKEN = process.env.ADMIN_TOKEN;
if (!TOKEN) throw new Error("Set ADMIN_TOKEN in .env");
const digest = (s: string) => crypto.createHash("sha256").update(s).digest();

const app = Fastify({ logger: true });
app.addHook("onRequest", async (req, reply) => {
  if (!req.url.startsWith("/admin/")) return;
  if (!crypto.timingSafeEqual(digest(req.headers.authorization ?? ""), digest(`Bearer ${TOKEN}`)))
    return reply.code(401).send({ error: "Wrong admin token" });
});

app.get("/", async (_req, reply) =>
  reply.type("text/html").send(await readFile(new URL("../public/index.html", import.meta.url))));

// The gateway caches team settings per key, so clear them after a change
async function forget(teamId: string) {
  const { rows } = await pool.query("SELECT key_hash FROM api_keys WHERE team_id=$1", [teamId]);
  if (rows.length) await redis.del(...rows.map((r) => `auth:key:${r.key_hash}`));
}
async function newKey(teamId: string) {
  const key = `tmt_live_${crypto.randomBytes(24).toString("hex")}`;
  await pool.query("INSERT INTO api_keys (team_id,key_hash,key_prefix) VALUES ($1,$2,$3)",
    [teamId, hashApiKey(key), key.slice(0, 14)]);
  return key;
}

app.get("/admin/teams", async () => {
  const { rows } = await pool.query(`
    SELECT t.id, t.name, t.route_policy, t.rpm_limit, t.budget_inr::float8 AS budget_inr, t.blocked_topics,
      COALESCE(s.requests,0)::int AS requests, s.p50, s.p95, COALESCE(s.errors,0)::int AS errors,
      COALESCE(s.hits,0)::int AS hits,
      (SELECT COALESCE(json_agg(json_build_object('id',k.id,'prefix',k.key_prefix)),'[]')
         FROM api_keys k WHERE k.team_id=t.id AND k.is_active) AS keys
    FROM teams t LEFT JOIN (
      SELECT team_id, count(*) AS requests,
        percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50,
        percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95,
        count(*) FILTER (WHERE status_code >= 500) AS errors,
        count(*) FILTER (WHERE cache_hit) AS hits
      FROM traces GROUP BY team_id) s ON s.team_id=t.id
    ORDER BY t.created_at DESC`);
  return Promise.all(rows.map(async (t) =>
    ({ ...t, spent_inr: Number((await redis.get(`budget:spend:${t.id}`)) ?? 0) })));
});

type TeamBody = { name?: string; route_policy?: string; rpm_limit?: number; budget_inr?: number; blocked_topics?: string[] };
const teamSchema = { body: { type: "object", properties: {
  name: { type: "string", minLength: 1 }, route_policy: { enum: ["cheapest", "fastest", "quality"] },
  rpm_limit: { type: "integer", minimum: 1 }, budget_inr: { type: "number", minimum: 0 },
  blocked_topics: { type: "array", items: { type: "string" } } } } };
const values = (b: TeamBody) =>
  [b.name ?? null, b.route_policy ?? null, b.rpm_limit ?? null, b.budget_inr ?? null, b.blocked_topics ?? null];

app.post<{ Body: TeamBody }>("/admin/teams", { schema: teamSchema }, async (req) => {
  const { rows } = await pool.query(`INSERT INTO teams (name,route_policy,rpm_limit,budget_inr,blocked_topics)
    VALUES (COALESCE($1,'new team'),COALESCE($2,'cheapest'),COALESCE($3,60),COALESCE($4,1000),COALESCE($5,'{}'::text[]))
    RETURNING id`, values(req.body));
  return { api_key: await newKey(rows[0].id) };
});
app.patch<{ Params: { id: string }; Body: TeamBody }>("/admin/teams/:id", { schema: teamSchema }, async (req) => {
  await pool.query(`UPDATE teams SET name=COALESCE($1,name), route_policy=COALESCE($2,route_policy),
    rpm_limit=COALESCE($3,rpm_limit), budget_inr=COALESCE($4,budget_inr),
    blocked_topics=COALESCE($5,blocked_topics) WHERE id=$6`, [...values(req.body), req.params.id]);
  await forget(req.params.id);
  return { ok: true };
});
app.post<{ Params: { id: string } }>("/admin/teams/:id/keys", async (req) => ({ api_key: await newKey(req.params.id) }));
app.delete<{ Params: { id: string } }>("/admin/keys/:id", async (req) => {
  const { rows } = await pool.query("UPDATE api_keys SET is_active=false WHERE id=$1 RETURNING key_hash", [req.params.id]);
  if (rows[0]) await redis.del(`auth:key:${rows[0].key_hash}`);
  return { ok: true };
});

app.get("/admin/traces", async () => (await pool.query(`
  SELECT r.created_at, t.name AS team, r.selected_provider, r.selected_model, r.prompt_tokens + r.completion_tokens AS tokens,
    r.cost_inr::float8 AS cost_inr, r.latency_ms, r.status_code, r.cache_hit, r.fallback_used
  FROM traces r JOIN teams t ON t.id=r.team_id ORDER BY r.id DESC LIMIT 100`)).rows);

app.get("/admin/prompts", async () =>
  (await pool.query("SELECT id,name,version,template,is_live FROM prompts ORDER BY name,created_at")).rows);
app.post<{ Body: { name: string; version: string; template: string } }>("/admin/prompts",
  { schema: { body: { type: "object", required: ["name", "version", "template"], properties: {
    name: { type: "string", minLength: 1 }, version: { type: "string", minLength: 1 }, template: { type: "string", minLength: 1 } } } } },
  async (req) => {
    const { name, version, template } = req.body;
    const vars = [...new Set([...template.matchAll(/\{\{\s*(\w+)\s*\}\}/g)].map((m) => m[1]))];
    await pool.query("INSERT INTO prompts (name,version,template,variables) VALUES ($1,$2,$3,$4)", [name, version, template, vars]);
    return { ok: true };
  });
// One statement, so there is never a moment with two live versions
app.post<{ Params: { id: string } }>("/admin/prompts/:id/promote", async (req) => {
  await pool.query("UPDATE prompts SET is_live = (id=$1) WHERE name = (SELECT name FROM prompts WHERE id=$1)", [req.params.id]);
  return { ok: true };
});

await app.listen({ port: Number(process.env.ADMIN_PORT ?? 8081), host: "0.0.0.0" });
