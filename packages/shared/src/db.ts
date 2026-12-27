import { Pool } from "pg";
import { env } from "./env.js";

export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30_000,
});

export interface TeamRecord {
  id: string;
  name: string;
  route_policy: "cheapest" | "fastest" | "quality";
  rpm_limit: number;
  budget_inr: number;
  blocked_topics: string[];
}
