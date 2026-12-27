CREATE EXTENSION IF NOT EXISTS "pgcrypto";
CREATE EXTENSION IF NOT EXISTS "vector";

CREATE TABLE IF NOT EXISTS teams (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  route_policy TEXT NOT NULL DEFAULT 'cheapest' CHECK (route_policy IN ('cheapest', 'fastest', 'quality')),
  rpm_limit INTEGER NOT NULL DEFAULT 60,
  budget_inr NUMERIC(12, 4) NOT NULL DEFAULT 1000.0000,
  blocked_topics TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS api_keys (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT 'default',
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS prompts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  version TEXT NOT NULL,
  template TEXT NOT NULL,
  variables TEXT[] NOT NULL DEFAULT '{}',
  model_policy TEXT NOT NULL DEFAULT 'cheapest',
  is_live BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (name, version)
);

CREATE INDEX IF NOT EXISTS idx_prompts_live ON prompts(name, is_live) WHERE is_live = true;

CREATE TABLE IF NOT EXISTS semantic_cache (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  model_class TEXT NOT NULL,
  system_prompt_hash TEXT NOT NULL,
  prompt_hash TEXT NOT NULL,
  embedding vector(1536) NOT NULL,
  response_json JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_semantic_cache_lookup
  ON semantic_cache(team_id, model_class, system_prompt_hash, expires_at);

CREATE TABLE IF NOT EXISTS traces (
  id BIGSERIAL PRIMARY KEY,
  request_id TEXT NOT NULL,
  session_id TEXT,
  team_id UUID NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  route_policy TEXT NOT NULL,
  requested_model TEXT NOT NULL,
  selected_provider TEXT,
  selected_model TEXT,
  provider_attempts JSONB NOT NULL DEFAULT '[]'::jsonb,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  completion_tokens INTEGER NOT NULL DEFAULT 0,
  usage_estimated BOOLEAN NOT NULL DEFAULT false,
  cost_inr NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ttft_ms INTEGER,
  status_code INTEGER NOT NULL DEFAULT 200,
  error_type TEXT,
  cache_hit BOOLEAN NOT NULL DEFAULT false,
  fallback_used BOOLEAN NOT NULL DEFAULT false,
  redacted_prompt_hash TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_traces_team_created ON traces(team_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_traces_request_id ON traces(request_id);

-- Seeded mock orders for M8 reference refund agent
CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  customer_name TEXT NOT NULL,
  item_name TEXT NOT NULL,
  amount_inr NUMERIC(10, 2) NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('delivered', 'refunded', 'processing')),
  delivered_at TIMESTAMPTZ,
  refunded_at TIMESTAMPTZ
);

INSERT INTO orders (order_id, customer_name, item_name, amount_inr, status, delivered_at, refunded_at)
VALUES
  ('ORD-1001', 'Aarav Sharma', 'Tomato Fresh Produce Box', 849.00, 'delivered', now() - interval '2 days', NULL),
  ('ORD-1002', 'Meera Nair', 'Wireless Kitchen Scale', 1599.00, 'delivered', now() - interval '12 days', NULL),
  ('ORD-1003', 'Rohan Verma', 'Cast Iron Skillet', 2499.00, 'refunded', now() - interval '4 days', now() - interval '1 day'),
  ('ORD-1004', 'Priya Patel', 'Artisan Coffee Pack', 699.00, 'delivered', now() - interval '1 day', NULL)
ON CONFLICT (order_id) DO NOTHING;

-- Default seeded prompt versions for M6
INSERT INTO prompts (name, version, template, variables, model_policy, is_live)
VALUES
  ('refund', 'v1', 'You are Tomato refund support. Help with order {{order_id}}. Be concise and follow the 7-day return policy.', ARRAY['order_id'], 'cheapest', true),
  ('refund', 'v2', 'You are Tomato refund resolution assistant. Always verify order {{order_id}} via get_order, call check_refund_eligibility, and only call issue_refund if eligible. Never echo customer PII.', ARRAY['order_id'], 'cheapest', false)
ON CONFLICT (name, version) DO NOTHING;
