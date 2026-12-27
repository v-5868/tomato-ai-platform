# Tomato AI Platform — Phase 1 (Gateway + Eval Contract + Chaos)

OpenAI-compatible LLM gateway built with **Node.js / TypeScript (Fastify)**, **Postgres (`pgvector`)**, and **Redis**.

## Quickstart

```bash
cp .env.example .env
# Add real OPENAI_API_KEY and ANTHROPIC_API_KEY in .env
docker compose up -d
npm install
npm test
npm run dev:gateway
```

## Verify the Eval Contract

```bash
# 1. Canonical provider names (used by X-Tomato-Chaos)
curl http://localhost:8080/api/eval/providers

# 2. Provision an eval team (requires EVAL_MODE=true)
curl -X POST http://localhost:8080/api/eval/team \
  -H "Content-Type: application/json" \
  -d '{"rpm": 60, "budget_inr": 500, "blocked_topics": ["crypto"]}'

# 3. Call with model="auto" + chaos failover header
curl -X POST http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer <API_KEY>" \
  -H "Content-Type: application/json" \
  -H "X-Tomato-Chaos: fail-provider=openai" \
  -d '{"model":"auto","messages":[{"role":"user","content":"Say ok"}]}'
```

## Next Modules to Add (Days 2–4)
- `apps/worker`: Redis Streams consumer → Postgres `traces` batch writer + prompt eval runner
- Semantic cache lookup/write using `pgvector` (`semantic_cache` table already migrated)
- JSON-schema output validation + 1 automatic repair retry
- `apps/agent`: Tomato refund agent on seeded `orders` (`ORD-1001`..`ORD-1004`)
- Minimal dashboard + bonus MCP server

## Admin UI and trace worker

Set ADMIN_TOKEN in .env, then run `npm run dev:worker` and `npm run dev:admin`, and open http://localhost:8081
