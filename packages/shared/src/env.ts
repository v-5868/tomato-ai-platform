import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default("0.0.0.0"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  EVAL_MODE: z
    .string()
    .default("false")
    .transform((v) => v.toLowerCase() === "true"),
  DATABASE_URL: z
    .string()
    .default("postgres://tomato:tomato_dev_password@localhost:5432/tomato"),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  GEMINI_API_KEY: z.string().default(""),
  GEMINI_BASE_URL: z.string().default("https://generativelanguage.googleapis.com/v1beta/openai"),
  GROQ_API_KEY: z.string().default(""),
  GROQ_BASE_URL: z.string().default("https://api.groq.com/openai/v1"),
  SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.97),
  SEMANTIC_CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  PROVIDER_TIMEOUT_MS: z.coerce.number().int().positive().default(30000),
  CB_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CB_WINDOW_SECONDS: z.coerce.number().int().positive().default(30),
  CB_COOLDOWN_SECONDS: z.coerce.number().int().positive().default(30),
  TRACE_STREAM_KEY: z.string().default("tomato:traces"),
});

export type Env = z.infer<typeof envSchema>;
export const env: Env = envSchema.parse(process.env);
