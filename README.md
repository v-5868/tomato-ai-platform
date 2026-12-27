# Tomato AI Platform
An OpenAI-compatible LLM gateway: one API, per-team keys, fallback between Groq and Gemini, rupee budgets, rate limits, PII redaction and request traces.
- Live gateway: https://tomato-gateway-s3bu.onrender.com (`/health` shows status)
- Admin UI (needs a token): https://tomato-admin-qbfp.onrender.com
- Design: [ARCHITECTURE.md](ARCHITECTURE.md)
## Try it
1. `POST /api/eval/team` returns an `api_key`.
2. `POST /v1/chat/completions` with `Authorization: Bearer <api_key>` and `"model":"auto"`.
3. Add the header `X-Tomato-Chaos: fail-provider=groq` to see fallback to Gemini.
## Works
Chat completions (streaming and tool-call pass-through), routing policies, retry, fallback, circuit breaker, rate limits, rupee budgets, PII redaction, blocked topics, traces, admin UI.
## Not built yet
Semantic cache, JSON-schema repair, token budgets, eval runs, refund agent, load test.
## Known limitations
No half-open breaker probe. A caller's bad request counts against the provider. Tool arguments and replies are not redacted. Saved prompts are not used by the gateway. Array message content and the developer role are rejected.
## Run locally
Copy `.env.example` to `.env`, set the keys, then `docker compose up -d`, `npm install`, `npm run dev:gateway`, `npm run dev:worker`, `npm run dev:admin`.
