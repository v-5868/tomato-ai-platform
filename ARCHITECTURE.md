# Architecture
```mermaid
flowchart LR
  A[Team apps] --> G[Gateway]
  G --> P[Groq / Gemini]
  G --> R[(Redis: limits, budgets, breaker, trace stream)]
  G --> D[(Postgres)]
  R --> W[Trace worker] --> D
  U[Admin UI] --> D
  U --> R
```
## Request path
1. Check API key. 2. Validate body. 3. Rate limit. 4. Redact PII and check blocked topics. 5. Pick models by team policy. 6. Reserve budget. 7. Call provider with retry and fallback, then settle cost. 8. Queue a trace; a worker saves it to Postgres.
## Circuit breaker
5 failures in the window, with no success between, skip a provider for 30 seconds. Chaos failures do not count.
## At 10x traffic (expected, not load tested)
Provider rate limits first, then Postgres trace writes.
