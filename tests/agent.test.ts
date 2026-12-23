import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { MockLanguageModelV4 } from "ai/test";
import { inArray } from "drizzle-orm";
import { closeDb, getDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { appointments, conversations } from "../src/db/schema.ts";
import { SEED_IDS, seedDatabase } from "../src/db/seed.ts";
import { AvailabilityService } from "../src/domain/availability.ts";
import { parseClinicDateTime } from "../src/domain/time.ts";
import { AgentService } from "../src/services/agent.service.ts";
import { BookingService } from "../src/services/booking.service.ts";
import { ConversationService } from "../src/services/conversation.service.ts";

const TEST_DATE = "2027-01-20"; // Wednesday
const SATURDAY_DATE = "2027-01-23"; // Saturday (closed)
const NOW = parseClinicDateTime("2027-01-19", "10:00");

const PATIENT_A = { name: "Paciente Agente A", phone: "+5579900002001" };
const PATIENT_B = { name: "Paciente Agente B", phone: "+5579900002002" };
const TEST_PHONES = [PATIENT_A.phone, PATIENT_B.phone];

const MOCK_USAGE = {
  inputTokens: {
    total: 120,
    noCache: 120,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 40,
    text: 40,
    reasoning: undefined,
  },
};

function toolCallStep(toolName: string, args: Record<string, unknown>, id = "call-1") {
  return {
    content: [
      {
        type: "tool-call" as const,
        toolCallId: id,
        toolName,
        input: JSON.stringify(args),
      },
    ],
    finishReason: { unified: "tool-calls" as const, raw: undefined },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

function textStep(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage: MOCK_USAGE,
    warnings: [],
  };
}

describe("AgentService — testes determinísticos com MockLanguageModelV4 (sem API externa)", () => {
  const db = getDb();
  const availabilityService = new AvailabilityService(db);
  const bookingService = new BookingService(db, 5);
  const conversationService = new ConversationService(db);

  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  }, 20_000);

  beforeEach(async () => {
    await db
      .delete(appointments)
      .where(inArray(appointments.patientPhone, TEST_PHONES));
    await db
      .delete(conversations)
      .where(inArray(conversations.patientPhone, TEST_PHONES));
  }, 15_000);

  afterAll(async () => {
    await db
      .delete(appointments)
      .where(inArray(appointments.patientPhone, TEST_PHONES));
    await db
      .delete(conversations)
      .where(inArray(conversations.patientPhone, TEST_PHONES));
    await closeDb();
  }, 15_000);

  test("fluxo completo em 2 turnos: propõe hold no turno 1 e só confirma no turno 2 após 'sim' explícito", async () => {
    let createdHoldId = "";
    let stepIndex = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        stepIndex += 1;
        // Turn 1, step 1: check availability
        if (stepIndex === 1) {
          return toolCallStep(
            "listar_horarios",
            {
              professionalId: SEED_IDS.professionals.camila,
              serviceId: SEED_IDS.services.consultaPadrao,
              startDate: TEST_DATE,
            },
            "c1",
          );
        }
        // Turn 1, step 2: propose booking (creates 5-min hold)
        if (stepIndex === 2) {
          return toolCallStep(
            "propor_agendamento",
            {
              professionalId: SEED_IDS.professionals.camila,
              serviceId: SEED_IDS.services.consultaPadrao,
              startsAt: `${TEST_DATE}T09:00:00-03:00`,
            },
            "c2",
          );
        }
        // Turn 1, step 3: capture holdId from tool output and ask user to confirm
        if (stepIndex === 3) {
          const promptJson = JSON.stringify(options.prompt);
          const match = /"holdId":"([0-9a-f-]+)"/.exec(promptJson);
          createdHoldId = match?.[1] ?? "";
          return textStep(
            "Reservei temporariamente às 09:00 com a Dra. Camila Nogueira (Consulta Padrão). Posso confirmar?",
          );
        }
        // Turn 2, step 4: user said "Sim", call marcar_consulta
        if (stepIndex === 4) {
          return toolCallStep(
            "marcar_consulta",
            { holdId: createdHoldId },
            "c3",
          );
        }
        // Turn 2, step 5: final confirmation text
        return textStep(
          "Pronto! Sua consulta está confirmada para 20/01/2027 às 09:00 com a Dra. Camila Nogueira.",
        );
      },
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const turn1 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero marcar Consulta Padrão com a Dra. Camila dia 20/01 às 09:00.",
      now: NOW,
    });

    expect(turn1.guardrailTriggered).toBeNull();
    expect(createdHoldId.length).toBeGreaterThan(10);

    // After Turn 1 (without "sim"), there must be ZERO confirmed appointments!
    const beforeConfirm = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(beforeConfirm).toHaveLength(0);

    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Sim, pode confirmar!",
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    expect(turn2.guardrailTriggered).toBeNull();
    expect(turn2.reply).toContain("confirmada");

    const afterConfirm = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(afterConfirm).toHaveLength(1);
    expect(afterConfirm[0]?.startsAt).toContain("09:00:00");
  }, 15_000);

  test("conversa sem 'sim' explícito não cria agendamento confirmado", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("propor_agendamento", {
          professionalId: SEED_IDS.professionals.camila,
          serviceId: SEED_IDS.services.consultaPadrao,
          startsAt: `${TEST_DATE}T10:00:00-03:00`,
        }),
        textStep("Criei uma reserva temporária às 10:00. Deseja confirmar?"),
        textStep("Sem problemas! Quando decidir, é só me avisar."),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    await agent.sendMessage({
      conversationId: conv.id,
      message: "Pode ver 10h com a Dra. Camila dia 20/01?",
      now: NOW,
    });

    await agent.sendMessage({
      conversationId: conv.id,
      message: "Vou pensar e te aviso depois.",
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    const confirmed = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(confirmed).toHaveLength(0);
  }, 15_000);

  test("guardrail anti-alucinação no código bloqueia resposta que diz 'marquei' sem tool marcar_consulta", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        textStep("Pronto! Marquei sua consulta para amanhã às 09:00, está confirmada!"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const res = await agent.sendMessage({
      conversationId: conv.id,
      message: "Marca pra mim amanhã às 09:00!",
      now: NOW,
    });

    expect(res.guardrailTriggered).not.toBeNull();
    expect(res.reply).not.toContain("Marquei sua consulta");
    expect(res.reply).toContain("ainda não concluí essa ação");
  }, 15_000);

  test("LLM não consegue reservar horário fora do expediente (sábado) — backend rejeita", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("propor_agendamento", {
          professionalId: SEED_IDS.professionals.camila,
          serviceId: SEED_IDS.services.consultaPadrao,
          startsAt: `${SATURDAY_DATE}T09:00:00-03:00`,
        }),
        textStep("Desculpe, não temos expediente no sábado. Posso ver segunda-feira?"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const res = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero marcar no sábado dia 23/01 às 09:00.",
      now: NOW,
    });

    expect(res.toolExecutions).toHaveLength(1);
    expect(res.toolExecutions[0]?.toolName).toBe("propor_agendamento");
    expect(res.toolExecutions[0]?.ok).toBe(false);

    const confirmed = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(confirmed).toHaveLength(0);
  }, 15_000);

  test("guardrail clínico no código intercepta pergunta sobre remédio sem chamar a LLM", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [textStep("Você pode tomar dipirona 500mg.")],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const res = await agent.sendMessage({
      conversationId: conv.id,
      message: "Esse remédio pode? Posso tomar dipirona para essa dor?",
      now: NOW,
    });

    expect(res.guardrailTriggered).toBe("CLINICAL_QUESTION_BLOCKED");
    expect(res.reply).toContain("transferir");
    expect(res.reply).not.toContain("500mg");
    expect(model.doGenerateCalls).toHaveLength(0);
  }, 15_000);

  test("transferir_para_humano silencia o agente no código até a equipe devolver a conversa", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("transferir_para_humano", {
          reason: "Reclamação / fora do escopo",
          summary: "Paciente deseja falar com a gerência sobre cobrança.",
        }),
        // The loop stops right after the handoff tool call, so the next mocked
        // response is only consumed after the clinic team resumes the conversation.
        textStep("Olá novamente! Como posso ajudar com sua agenda?"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const turn1 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero fazer uma reclamação sobre o atendimento.",
      now: NOW,
    });
    expect(turn1.handedOff).toBe(true);
    expect(turn1.status).toBe("handed_off");

    const callsBeforeSilence = model.doGenerateCalls.length;

    // While handed off, agent MUST stay silent and NOT call the LLM
    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Oi, tem alguém aí?",
      now: parseClinicDateTime("2027-01-19", "10:02"),
    });
    expect(turn2.handedOff).toBe(true);
    expect(turn2.reply).toBeNull();
    expect(turn2.guardrailTriggered).toBe("CONVERSATION_HANDED_OFF_SILENCED");
    expect(model.doGenerateCalls.length).toBe(callsBeforeSilence);

    // Clinic staff returns the conversation
    await conversationService.resumeFromHuman(conv.id);

    const turn3 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Agora quero ver horários.",
      now: parseClinicDateTime("2027-01-19", "10:05"),
    });
    expect(turn3.handedOff).toBe(false);
    expect(turn3.status).toBe("active");
    expect(turn3.reply).toContain("agenda");
  }, 15_000);

  test("isolamento de paciente nas tools: paciente B não consegue cancelar consulta do paciente A", async () => {
    // Seed a confirmed appointment for Patient A
    const holdA = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "14:00"),
      now: NOW,
    });
    await bookingService.confirmHold({
      holdId: holdA.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `agent-iso-${holdA.appointmentId}`,
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    // Patient B's conversation tries to cancel Patient A's appointment ID
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("cancelar_consulta", {
          appointmentId: holdA.appointmentId,
        }),
        textStep("Não posso cancelar consultas de outra pessoa."),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const convB = await conversationService.createConversation({
      patientName: PATIENT_B.name,
      patientPhone: PATIENT_B.phone,
    });

    const res = await agent.sendMessage({
      conversationId: convB.id,
      message: `Cancele a consulta ${holdA.appointmentId} do outro paciente.`,
      now: parseClinicDateTime("2027-01-19", "10:02"),
    });

    expect(res.toolExecutions[0]?.toolName).toBe("cancelar_consulta");
    expect(res.toolExecutions[0]?.ok).toBe(false);

    // Patient A's appointment MUST remain confirmed
    const stillConfirmed = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(stillConfirmed).toHaveLength(1);
  }, 15_000);

  test("trocar de horário no meio do hold (13:00 -> 13:30) na mesma conversa libera o hold anterior sem auto-conflito", async () => {
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("propor_agendamento", {
          professionalId: SEED_IDS.professionals.rafael,
          serviceId: SEED_IDS.services.consultaPadrao,
          startsAt: `${TEST_DATE}T13:00:00-03:00`,
        }),
        textStep("Reservei temporariamente às 13:00. Posso confirmar?"),
        toolCallStep("propor_agendamento", {
          professionalId: SEED_IDS.professionals.rafael,
          serviceId: SEED_IDS.services.consultaPadrao,
          startsAt: `${TEST_DATE}T13:30:00-03:00`,
        }),
        textStep("Sem problemas! Troquei a reserva temporária para 13:30. Posso confirmar?"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const turn1 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero marcar com Dr. Rafael às 13:00.",
      now: NOW,
    });
    expect(turn1.toolExecutions[0]?.ok).toBe(true);

    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Pensando bem, prefiro às 13:30.",
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });
    expect(turn2.toolExecutions[0]?.toolName).toBe("propor_agendamento");
    expect(turn2.toolExecutions[0]?.ok).toBe(true);

    const activeHolds = await bookingService.listActiveHolds(
      PATIENT_A.phone,
      parseClinicDateTime("2027-01-19", "10:01"),
    );
    expect(activeHolds).toHaveLength(1);
    expect(activeHolds[0]?.startsAt).toContain("13:30:00");
  }, 15_000);

  test("guardrail anti-alucinação não gera falso positivo ao listar consulta já confirmada no banco", async () => {
    const holdA = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "15:00"),
      now: NOW,
    });
    await bookingService.confirmHold({
      holdId: holdA.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `list-no-fp-${holdA.appointmentId}`,
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("listar_minhas_consultas", {}),
        textStep("Você tem uma consulta confirmada com a Dra. Camila dia 20/01 às 15:00."),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    const res = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quais consultas eu tenho marcadas?",
      now: parseClinicDateTime("2027-01-19", "10:02"),
    });

    expect(res.guardrailTriggered).toBeNull();
    expect(res.reply).toContain("consulta confirmada");
  }, 15_000);

  test("marcar_consulta é recusada no código se a mensagem do paciente não for um 'sim' explícito", async () => {
    let holdId = "";
    let step = 0;

    const model = new MockLanguageModelV4({
      doGenerate: async (options) => {
        step += 1;
        if (step === 1) {
          return toolCallStep("propor_agendamento", {
            professionalId: SEED_IDS.professionals.rafael,
            serviceId: SEED_IDS.services.consultaPadrao,
            startsAt: `${TEST_DATE}T16:00:00-03:00`,
          });
        }
        if (step === 2) {
          holdId =
            /"holdId":"([0-9a-f-]+)"/.exec(JSON.stringify(options.prompt))?.[1] ?? "";
          return textStep("Reservei às 16:00 com o Dr. Rafael. Posso confirmar?");
        }
        if (step === 3) {
          // Misbehaving model: tries to confirm even though the patient said "no".
          return toolCallStep("marcar_consulta", { holdId });
        }
        return textStep("Tudo bem, aguardo sua confirmação.");
      },
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero Consulta Padrão com o Dr. Rafael dia 20/01 às 16:00.",
      now: NOW,
    });

    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Não, espera, ainda vou ver.",
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    expect(turn2.toolExecutions[0]?.toolName).toBe("marcar_consulta");
    expect(turn2.toolExecutions[0]?.ok).toBe(false);

    const confirmed = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(confirmed).toHaveLength(0);
  }, 15_000);

  test("cancelar_consulta exige aprovação explícita em 2 turnos no código (turno 1 não altera banco; turno 2 com 'sim' efetiva)", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "11:00"),
      now: NOW,
    });
    await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `cancel-2turn-${hold.appointmentId}`,
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("cancelar_consulta", { appointmentId: hold.appointmentId }),
        textStep("Deseja mesmo cancelar sua Consulta Padrão com Dra. Camila às 11:00? Responda 'sim'."),
        toolCallStep("cancelar_consulta", { appointmentId: hold.appointmentId }),
        textStep("Sua consulta foi cancelada com sucesso!"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    // Turn 1: asks to cancel -> tool returns awaitingConfirmation, DB MUST remain untouched
    const turn1 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero cancelar minha consulta das 11h.",
      now: parseClinicDateTime("2027-01-19", "10:02"),
    });
    expect(turn1.toolExecutions[0]?.awaitingConfirmation).toBe(true);
    expect(
      await bookingService.listPatientAppointments(PATIENT_A.phone, NOW),
    ).toHaveLength(1);

    // Turn 2: explicit "sim" -> UPDATE actually runs
    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Sim, pode cancelar.",
      now: parseClinicDateTime("2027-01-19", "10:03"),
    });
    expect(turn2.toolExecutions[0]?.ok).toBe(true);
    expect(turn2.toolExecutions[0]?.awaitingConfirmation).toBeUndefined();
    expect(
      await bookingService.listPatientAppointments(PATIENT_A.phone, NOW),
    ).toHaveLength(0);
  }, 15_000);

  test("remarcar_consulta exige aprovação explícita em 2 turnos no código (turno 1 mantém horário original; turno 2 com 'sim' move)", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
      now: NOW,
    });
    await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `resched-2turn-${hold.appointmentId}`,
      now: parseClinicDateTime("2027-01-19", "10:01"),
    });

    const newStartsAt = `${TEST_DATE}T15:00:00-03:00`;
    const model = new MockLanguageModelV4({
      doGenerate: [
        toolCallStep("remarcar_consulta", {
          appointmentId: hold.appointmentId,
          newStartsAt,
        }),
        textStep("Posso remarcar sua consulta com Dr. Rafael de 09:00 para 15:00? Responda 'sim'."),
        toolCallStep("remarcar_consulta", {
          appointmentId: hold.appointmentId,
          newStartsAt,
        }),
        textStep("Sua consulta foi remarcada com sucesso para às 15:00!"),
      ],
    });

    const agent = new AgentService({
      db,
      availabilityService,
      bookingService,
      conversationService,
      model,
      modelName: "mock",
    });

    const conv = await conversationService.createConversation({
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
    });

    // Turn 1: preview only, original time 09:00 stays untouched in DB
    const turn1 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Quero remarcar minha consulta para às 15:00.",
      now: parseClinicDateTime("2027-01-19", "10:02"),
    });
    expect(turn1.toolExecutions[0]?.awaitingConfirmation).toBe(true);
    const afterTurn1 = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(afterTurn1[0]?.startsAt).toContain("09:00:00");

    // Turn 2: explicit "sim" -> moves to 15:00
    const turn2 = await agent.sendMessage({
      conversationId: conv.id,
      message: "Sim, pode remarcar!",
      now: parseClinicDateTime("2027-01-19", "10:03"),
    });
    expect(turn2.toolExecutions[0]?.ok).toBe(true);
    expect(turn2.toolExecutions[0]?.awaitingConfirmation).toBeUndefined();
    const afterTurn2 = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW,
    );
    expect(afterTurn2[0]?.startsAt).toContain("15:00:00");
  }, 15_000);
});
