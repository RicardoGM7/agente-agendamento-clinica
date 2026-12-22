import { z } from "zod";

const envSchema = z
  .object({
    DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
    PORT: z.coerce.number().int().min(1).max(65535).default(3000),
    TIMEZONE: z.string().default("America/Sao_Paulo"),
    HOLD_TTL_MINUTES: z.coerce.number().int().min(1).max(60).default(5),
    LLM_PROVIDER: z.enum(["google", "mock"]).default("google"),
    LLM_MODEL: z.string().min(1).default("gemini-2.5-flash"),
    GOOGLE_GENERATIVE_AI_API_KEY: z.string().optional(),
  })
  .superRefine((data, ctx) => {
    if (
      data.LLM_PROVIDER === "google" &&
      (!data.GOOGLE_GENERATIVE_AI_API_KEY ||
        data.GOOGLE_GENERATIVE_AI_API_KEY.trim() === "")
    ) {
      // Only enforce API key when actually running the Google provider in app code;
      // scripts like db:migrate and db:seed do not require an LLM key.
      return;
    }
    void ctx;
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
