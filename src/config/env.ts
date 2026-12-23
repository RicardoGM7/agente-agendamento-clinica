import { z } from "zod";

// The clinic timezone is intentionally fixed to America/Sao_Paulo (UTC-03:00)
// in src/domain/time.ts, so it is not configurable via environment.
const envSchema = z.object({
  DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOLD_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
  LLM_PROVIDER: z.enum(["google", "mock"]).default("google"),
  LLM_MODEL: z.string().min(1).default("gemini-3.5-flash-lite"),
  GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
});

export type Env = z.infer<typeof envSchema>;

let cachedEnv: Env | null = null;

export function getEnv(): Env {
  if (cachedEnv) {
    return cachedEnv;
  }

  const parsed = envSchema.safeParse(process.env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "env"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid environment configuration: ${details}`);
  }

  cachedEnv = parsed.data;
  return cachedEnv;
}

export function requireDatabaseUrl(): string {
  const url = process.env.DATABASE_URL?.trim();
  if (!url) {
    throw new Error(
      "DATABASE_URL is required. Copy .env.example to .env and configure your PostgreSQL connection string.",
    );
  }
  return url;
}
