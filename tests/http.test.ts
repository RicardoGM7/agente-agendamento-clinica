import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { createOfflineFallbackMockModel } from "../src/ai/provider.ts";
import { closeDb, getDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { conversations } from "../src/db/schema.ts";
import { seedDatabase } from "../src/db/seed.ts";
import { AvailabilityService } from "../src/domain/availability.ts";
import { createApp } from "../src/http/app.ts";
import { AgentService } from "../src/services/agent.service.ts";
import { BookingService } from "../src/services/booking.service.ts";
import { ConversationService } from "../src/services/conversation.service.ts";

const HTTP_TEST_PHONE = "+5579900003001";

describe("API HTTP Hono (4 rotas essenciais)", () => {
  const db = getDb();
  const availabilityService = new AvailabilityService(db);
  const bookingService = new BookingService(db, 5);
  const conversationService = new ConversationService(db);
  const agentService = new AgentService({
    db,
    availabilityService,
    bookingService,
    conversationService,
    model: createOfflineFallbackMockModel(),
    modelName: "mock",
  });

  const app = createApp({
    agentService,
    conversationService,
    checkDbHealth: async () => true,
  });

  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  }, 20_000);

  afterAll(async () => {
    await db
      .delete(conversations)
      .where(inArray(conversations.patientPhone, [HTTP_TEST_PHONE]));
    await closeDb();
  }, 15_000);

  test("GET /health retorna 200 ok", async () => {
    const res = await app.request("/health");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; database: string };
    expect(body).toEqual({ status: "ok", database: "connected" });
  });

  test("POST /conversations rejeita payload inválido com 400 VALIDATION_ERROR", async () => {
    const res = await app.request("/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ patientName: "A", patientPhone: "123" }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("VALIDATION_ERROR");
  });

  test("fluxo HTTP: cria conversa, envia pergunta clínica (guardrail) e chama /resume", async () => {
    const createRes = await app.request("/conversations", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        patientName: "Paciente HTTP Teste",
        patientPhone: HTTP_TEST_PHONE,
      }),
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as {
      conversationId: string;
      status: string;
    };
    expect(created.status).toBe("active");

    const msgRes = await app.request(
      `/conversations/${created.conversationId}/messages`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ message: "Esse remédio pode? Posso tomar ibuprofeno?" }),
      },
    );
    expect(msgRes.status).toBe(200);
    const msgBody = (await msgRes.json()) as {
      guardrailTriggered: string | null;
      reply: string | null;
    };
    expect(msgBody.guardrailTriggered).toBe("CLINICAL_QUESTION_BLOCKED");
    expect(msgBody.reply).toContain("transferir");

    const resumeRes = await app.request(
      `/conversations/${created.conversationId}/resume`,
      { method: "POST" },
    );
    expect(resumeRes.status).toBe(200);
    const resumeBody = (await resumeRes.json()) as { status: string };
    expect(resumeBody.status).toBe("active");
  }, 15_000);

  test("POST /conversations/:id/messages rejeita UUID inválido com 400", async () => {
    const res = await app.request("/conversations/not-a-uuid/messages", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ message: "Olá" }),
    });
    expect(res.status).toBe(400);
  });
});
