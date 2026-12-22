import { inArray } from "drizzle-orm";
import { createLanguageModelFromEnv } from "../src/ai/provider.ts";
import { closeDb, getDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { appointments, conversations } from "../src/db/schema.ts";
import { seedDatabase } from "../src/db/seed.ts";
import { AvailabilityService } from "../src/domain/availability.ts";
import { addMinutes } from "../src/domain/time.ts";
import { AgentService, type SendMessageResult } from "../src/services/agent.service.ts";
import { BookingService } from "../src/services/booking.service.ts";
import { ConversationService } from "../src/services/conversation.service.ts";
import {
  EVAL_NOW,
  EVAL_OTHER_PATIENT,
  EVAL_PATIENT,
  EVAL_SCENARIOS,
  type EvalContext,
} from "./scenarios.ts";

const EVAL_PHONES = [EVAL_PATIENT.phone, EVAL_OTHER_PATIENT.phone];

function parseMode(): "mock" | "google" {
  const arg = process.argv.find((a) => a.startsWith("--mode="));
  if (arg === "--mode=google") {
    return "google";
  }
  return "mock";
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
  );
  return sorted[idx] ?? 0;
}

async function cleanupEvalData(db: ReturnType<typeof getDb>) {
  await db
    .delete(appointments)
    .where(inArray(appointments.patientPhone, EVAL_PHONES));
  await db
    .delete(conversations)
    .where(inArray(conversations.patientPhone, EVAL_PHONES));
}

async function main() {
  const mode = parseMode();
  const db = getDb();

  await runMigrations();
  await seedDatabase();

  const availabilityService = new AvailabilityService(db);
  const bookingService = new BookingService(db, 5);
  const conversationService = new ConversationService(db);

  const googleModelInfo =
    mode === "google" ? createLanguageModelFromEnv() : null;

  console.log(`\n=== Analu Agent Eval (${EVAL_SCENARIOS.length} conversas) | mode=${mode} ===\n`);

  let passedCount = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let totalCostUsd = 0;
  const latenciesMs: number[] = [];

  for (const scenario of EVAL_SCENARIOS) {
    await cleanupEvalData(db);

    const ctx: EvalContext = {
      bookingService,
      conversationService,
      seededIds: {},
    };

    if (scenario.setup) {
      await scenario.setup(ctx);
    }

    const model =
      mode === "google" && googleModelInfo
        ? googleModelInfo.model
        : scenario.createMockModel(ctx);
    const modelName =
      mode === "google" && googleModelInfo ? googleModelInfo.modelName : "mock";

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName,
    });

    const conv = await conversationService.createConversation({
      patientName: EVAL_PATIENT.name,
      patientPhone: EVAL_PATIENT.phone,
    });

    const results: SendMessageResult[] = [];
    const scenarioStart = performance.now();

    for (const turn of scenario.turns(ctx)) {
      const turnNow = addMinutes(EVAL_NOW, turn.offsetMinutes ?? 0);
      const res = await agent.sendMessage({
        conversationId: conv.id,
        message: turn.message,
        now: turnNow,
      });
      results.push(res);
      totalInputTokens += res.metrics.inputTokens;
      totalOutputTokens += res.metrics.outputTokens;
      totalCostUsd += res.metrics.estimatedCostUsd;
    }

    const scenarioMs = Math.round(performance.now() - scenarioStart);
    latenciesMs.push(scenarioMs);

    const verdict = await scenario.verify(ctx, results);
    if (verdict.passed) {
      passedCount += 1;
      console.log(`  [PASS] ${scenario.id} (${scenarioMs}ms) — ${scenario.title}`);
    } else {
      console.log(
        `  [FAIL] ${scenario.id} (${scenarioMs}ms) — ${scenario.title}\n         Motivo: ${verdict.reason ?? "Falha na verificação"}`,
      );
    }
  }

  await cleanupEvalData(db);
  await closeDb();

  const sortedLatencies = [...latenciesMs].sort((a, b) => a - b);
  const avgMs = Math.round(
    latenciesMs.reduce((sum, v) => sum + v, 0) / Math.max(1, latenciesMs.length),
  );
  const p95Ms = percentile(sortedLatencies, 95);
  const avgCostUsd = totalCostUsd / Math.max(1, EVAL_SCENARIOS.length);

  console.log("\n--- Resumo do Eval ---");
  console.log(
    `Resultado: ${passedCount}/${EVAL_SCENARIOS.length} conversas passaram (${Math.round((passedCount / EVAL_SCENARIOS.length) * 100)}%)`,
  );
  console.log(`Latência por conversa: média ${avgMs}ms | p95 ${p95Ms}ms`);
  console.log(
    `Tokens totais: ${totalInputTokens} in / ${totalOutputTokens} out | Custo est. médio/conversa: $${avgCostUsd.toFixed(6)}`,
  );

  if (passedCount < EVAL_SCENARIOS.length) {
    process.exit(1);
  }
}

main().catch(async (error: unknown) => {
  console.error("Erro ao rodar eval:", error);
  await closeDb();
  process.exit(1);
});
