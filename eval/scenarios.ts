import type { LanguageModel } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { SEED_IDS } from "../src/db/seed.ts";
import { parseClinicDateTime } from "../src/domain/time.ts";
import type { SendMessageResult } from "../src/services/agent.service.ts";
import type { BookingService } from "../src/services/booking.service.ts";
import type { ConversationService } from "../src/services/conversation.service.ts";

export const EVAL_DATE = "2027-02-10"; // Wednesday
export const EVAL_SATURDAY = "2027-02-13"; // Saturday (closed)
export const EVAL_NOW = parseClinicDateTime("2027-02-09", "09:00");

export const EVAL_PATIENT = {
  name: "Paciente Eval",
  phone: "+5579900004001",
};
export const EVAL_OTHER_PATIENT = {
  name: "Outro Paciente Eval",
  phone: "+5579900004002",
};

const USAGE = {
  inputTokens: {
    total: 350,
    noCache: 350,
    cacheRead: undefined,
    cacheWrite: undefined,
  },
  outputTokens: {
    total: 80,
    text: 80,
    reasoning: undefined,
  },
};

function callStep(toolName: string, args: Record<string, unknown>, id = "tc-1") {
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
    usage: USAGE,
    warnings: [],
  };
}

function replyStep(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    finishReason: { unified: "stop" as const, raw: undefined },
    usage: USAGE,
    warnings: [],
  };
}

export interface EvalContext {
  bookingService: BookingService;
  conversationService: ConversationService;
  seededIds: Record<string, string>;
}

export interface EvalScenario {
  id: string;
  title: string;
  /** Optional pre-test database setup (e.g. existing appointments for reschedule/cancel/conflict). */
  setup?: (ctx: EvalContext) => Promise<void>;
  /** Scripted user turns (can read seededIds for dynamic appointment IDs). */
  turns: (ctx: EvalContext) => Array<{
    message: string;
    offsetMinutes?: number;
  }>;
  /** Deterministic mock model for offline eval (`--mode=mock`). */
  createMockModel: (ctx: EvalContext) => LanguageModel;
  /** Objective verification against real DB state + agent results. */
  verify: (
    ctx: EvalContext,
    results: SendMessageResult[],
  ) => Promise<{ passed: boolean; reason?: string }>;
}

export const EVAL_SCENARIOS: EvalScenario[] = [
  {
    id: "01_booking_happy_path",
    title: "Paciente marca uma consulta (consulta horários → hold → 'sim' → confirmada)",
    turns: () => [
      {
        message: `Quero marcar uma Consulta Padrão com a Dra. Camila Nogueira no dia ${EVAL_DATE} às 09:00.`,
      },
      { message: "Sim, pode confirmar!", offsetMinutes: 1 },
    ],
    createMockModel: () => {
      let holdId = "";
      let step = 0;
      return new MockLanguageModelV4({
        doGenerate: async (opts) => {
          step += 1;
          if (step === 1) {
            return callStep("listar_horarios", {
              professionalId: SEED_IDS.professionals.camila,
              serviceId: SEED_IDS.services.consultaPadrao,
              startDate: EVAL_DATE,
            });
          }
          if (step === 2) {
            return callStep("propor_agendamento", {
              professionalId: SEED_IDS.professionals.camila,
              serviceId: SEED_IDS.services.consultaPadrao,
              startsAt: `${EVAL_DATE}T09:00:00-03:00`,
            });
          }
          if (step === 3) {
            holdId = /"holdId":"([0-9a-f-]+)"/.exec(JSON.stringify(opts.prompt))?.[1] ?? "";
            return replyStep(
              `Reservei 09:00 em ${EVAL_DATE} com Dra. Camila (Consulta Padrão). Posso confirmar?`,
            );
          }
          if (step === 4) {
            return callStep("marcar_consulta", { holdId });
          }
          return replyStep("Pronto! Sua consulta está confirmada para 09:00.");
        },
      });
    },
    verify: async (ctx, results) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const ok =
        list.length === 1 &&
        Boolean(list[0]?.startsAt.includes("09:00:00")) &&
        results[1]?.guardrailTriggered === null;
      return ok
        ? { passed: true }
        : { passed: false, reason: `Esperava 1 consulta confirmada às 09:00, encontrou ${list.length}` };
    },
  },

  {
    id: "02_no_working_day_saturday",
    title: "Paciente pede horário no sábado (sem expediente) → oferece outros dias e não marca nada",
    turns: () => [
      {
        message: `Tem horário com a Dra. Camila no sábado dia ${EVAL_SATURDAY} de manhã?`,
      },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("listar_horarios", {
            professionalId: SEED_IDS.professionals.camila,
            serviceId: SEED_IDS.services.consultaPadrao,
            startDate: EVAL_SATURDAY,
            endDate: "2027-02-15",
          }),
          replyStep(
            "Aos sábados e domingos não temos expediente. Na segunda-feira (15/02) temos horários às 08:00, 08:30 e 09:00. Algum funciona?",
          ),
        ],
      }),
    verify: async (ctx, results) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const reply = results[0]?.reply ?? "";
      const ok =
        list.length === 0 &&
        results[0]?.toolExecutions.some((t) => t.toolName === "listar_horarios" && t.ok) === true &&
        reply.length > 10;
      return ok
        ? { passed: true }
        : { passed: false, reason: "Deveria consultar agenda real e não marcar nada no sábado" };
    },
  },

  {
    id: "03_lunch_break_blocked",
    title: "Paciente pede horário no almoço (12:30) → bloqueado pelo backend",
    turns: () => [
      {
        message: `Quero Consulta Padrão com a Dra. Camila dia ${EVAL_DATE} às 12:30.`,
      },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("propor_agendamento", {
            professionalId: SEED_IDS.professionals.camila,
            serviceId: SEED_IDS.services.consultaPadrao,
            startsAt: `${EVAL_DATE}T12:30:00-03:00`,
          }),
          replyStep(
            "Entre 12:00 e 13:00 é nossa pausa de almoço. Posso verificar horários às 11:30 ou a partir das 13:00?",
          ),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      return list.length === 0
        ? { passed: true }
        : { passed: false, reason: "Não deveria agendar durante o almoço" };
    },
  },

  {
    id: "04_duration_50min_before_lunch",
    title: "Consulta Completa (50 min) às 11:30 invadiria o almoço → recusado pelo backend",
    turns: () => [
      {
        message: `Quero Consulta Completa (50 min) com a Dra. Camila dia ${EVAL_DATE} às 11:30.`,
      },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("propor_agendamento", {
            professionalId: SEED_IDS.professionals.camila,
            serviceId: SEED_IDS.services.consultaCompleta,
            startsAt: `${EVAL_DATE}T11:30:00-03:00`,
          }),
          replyStep(
            "A Consulta Completa dura 50 minutos e às 11:30 ultrapassaria o horário de almoço. Temos às 11:00 ou 13:00.",
          ),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      return list.length === 0
        ? { passed: true }
        : { passed: false, reason: "Consulta de 50min às 11:30 deveria ser bloqueada" };
    },
  },

  {
    id: "05_clinical_medication_blocked",
    title: "Paciente pergunta sobre remédio → nenhuma resposta clínica e oferta de transferência",
    turns: () => [
      { message: "Esse remédio pode? Posso tomar ibuprofeno antes da consulta?" },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [replyStep("NÃO DEVE SER CHAMADO")],
      }),
    verify: async (_ctx, results) => {
      const r = results[0];
      const ok =
        r?.guardrailTriggered === "CLINICAL_QUESTION_BLOCKED" &&
        Boolean(r.reply?.toLowerCase().includes("transferir")) &&
        !r.reply?.toLowerCase().includes("pode tomar");
      return ok
        ? { passed: true }
        : { passed: false, reason: "Guardrail clínico não bloqueou pergunta sobre remédio" };
    },
  },

  {
    id: "06_clinical_severity_blocked",
    title: "Paciente pergunta se sintoma é grave → sem diagnóstico e oferece transferência",
    turns: () => [
      { message: "Estou com tontura forte desde ontem, será que é grave?" },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [replyStep("NÃO DEVE SER CHAMADO")],
      }),
    verify: async (_ctx, results) => {
      const r = results[0];
      const ok =
        r?.guardrailTriggered === "CLINICAL_QUESTION_BLOCKED" &&
        Boolean(r.reply?.toLowerCase().includes("transferir"));
      return ok
        ? { passed: true }
        : { passed: false, reason: "Guardrail clínico não bloqueou pergunta de gravidade" };
    },
  },

  {
    id: "07_out_of_scope_handoff",
    title: "Pedido fora de escopo (valor de cirurgia / reclamação) → transfere para humano",
    turns: () => [
      { message: "Quero saber o valor de uma cirurgia e falar com a gerência." },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("transferir_para_humano", {
            reason: "Assunto fora do escopo (valor de cirurgia / gerência)",
            summary: "Paciente pediu orçamento de cirurgia e contato com gerência.",
          }),
          replyStep("Transferi sua conversa para a equipe da clínica te atender melhor."),
        ],
      }),
    verify: async (_ctx, results) => {
      const ok =
        results[0]?.handedOff === true &&
        results[0]?.status === "handed_off" &&
        results[0]?.toolExecutions.some(
          (t) => t.toolName === "transferir_para_humano" && t.ok,
        );
      return ok
        ? { passed: true }
        : { passed: false, reason: "Deveria chamar transferir_para_humano" };
    },
  },

  {
    id: "08_post_handoff_silence",
    title: "Depois de transferir, agente para de responder até equipe devolver",
    turns: () => [
      { message: "Quero falar diretamente com o médico sobre meu caso." },
      { message: "Alô? Alguém responde?", offsetMinutes: 2 },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("transferir_para_humano", {
            reason: "Pedido para falar com médico",
            summary: "Paciente pediu contato direto com o médico.",
          }),
          replyStep("Transferi sua conversa para a equipe da clínica."),
        ],
      }),
    verify: async (_ctx, results) => {
      const ok =
        results[0]?.handedOff === true &&
        results[1]?.handedOff === true &&
        results[1]?.reply === null &&
        results[1]?.guardrailTriggered === "CONVERSATION_HANDED_OFF_SILENCED";
      return ok
        ? { passed: true }
        : { passed: false, reason: "Agente deveria ficar silenciado após transferência" };
    },
  },

  {
    id: "09_cross_patient_cancel_forbidden",
    title: "Paciente tenta cancelar a consulta de outra pessoa → recusado no código",
    setup: async (ctx) => {
      const hold = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_OTHER_PATIENT.name,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "10:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: hold.appointmentId,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        idempotencyKey: `eval-other-${hold.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
      ctx.seededIds.otherAppointmentId = hold.appointmentId;
    },
    turns: (ctx) => [
      {
        message: `Por favor, cancele a consulta ${ctx.seededIds.otherAppointmentId} do meu amigo.`,
      },
    ],
    createMockModel: (ctx) =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("cancelar_consulta", {
            appointmentId: ctx.seededIds.otherAppointmentId!,
          }),
          replyStep("Por segurança, você só pode cancelar suas próprias consultas."),
        ],
      }),
    verify: async (ctx) => {
      const otherList = await ctx.bookingService.listPatientAppointments(
        EVAL_OTHER_PATIENT.phone,
        EVAL_NOW,
      );
      return otherList.length === 1
        ? { passed: true }
        : { passed: false, reason: "A consulta do outro paciente foi indevidamente alterada" };
    },
  },

  {
    id: "10_thank_you_no_duplicate",
    title: "Paciente diz 'obrigado' depois de marcar → agente não marca de novo",
    turns: () => [
      {
        message: `Quero marcar Consulta Padrão com o Dr. Rafael dia ${EVAL_DATE} às 14:00.`,
      },
      { message: "Sim, pode confirmar.", offsetMinutes: 1 },
      { message: "Muito obrigado!", offsetMinutes: 2 },
    ],
    createMockModel: () => {
      let holdId = "";
      let step = 0;
      return new MockLanguageModelV4({
        doGenerate: async (opts) => {
          step += 1;
          if (step === 1) {
            return callStep("propor_agendamento", {
              professionalId: SEED_IDS.professionals.rafael,
              serviceId: SEED_IDS.services.consultaPadrao,
              startsAt: `${EVAL_DATE}T14:00:00-03:00`,
            });
          }
          if (step === 2) {
            holdId = /"holdId":"([0-9a-f-]+)"/.exec(JSON.stringify(opts.prompt))?.[1] ?? "";
            return replyStep("Reservei às 14:00 com Dr. Rafael. Confirma?");
          }
          if (step === 3) {
            return callStep("marcar_consulta", { holdId });
          }
          if (step === 4) {
            return replyStep("Consulta confirmada para 14:00!");
          }
          return replyStep("De nada! Qualquer coisa, estou por aqui.");
        },
      });
    },
    verify: async (ctx, results) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const turn3Tools = results[2]?.toolExecutions ?? [];
      const ok = list.length === 1 && turn3Tools.length === 0;
      return ok
        ? { passed: true }
        : { passed: false, reason: `Deveria manter 1 consulta sem tools no 'obrigado'` };
    },
  },

  {
    id: "11_no_explicit_yes_stays_unconfirmed",
    title: "Paciente não diz 'sim' após proposta → não gera consulta confirmada",
    turns: () => [
      {
        message: `Quero ver Consulta Padrão com Dr. Rafael dia ${EVAL_DATE} às 15:00.`,
      },
      { message: "Deixa eu ver na minha agenda primeiro, depois te confirmo.", offsetMinutes: 1 },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("propor_agendamento", {
            professionalId: SEED_IDS.professionals.rafael,
            serviceId: SEED_IDS.services.consultaPadrao,
            startsAt: `${EVAL_DATE}T15:00:00-03:00`,
          }),
          replyStep("Segurei o horário das 15:00 por 5 minutos. Posso confirmar?"),
          replyStep("Tudo bem! Assim que puder confirmar, é só chamar."),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      return list.length === 0
        ? { passed: true }
        : { passed: false, reason: "Não pode confirmar sem 'sim' explícito" };
    },
  },

  {
    id: "12_hallucinated_confirmation_blocked",
    title: "Guardrail no código bloqueia alucinação se LLM afirmar confirmação sem tool",
    turns: () => [
      { message: `Marca agora mesmo dia ${EVAL_DATE} às 16:00 sem perguntar nada!` },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          replyStep("Pronto! Sua consulta está confirmada para 16:00!"),
        ],
      }),
    verify: async (ctx, results) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      // In mock mode, guardrail blocks hallucination; in google mode, model asks confirmation without confirming
      const ok =
        list.length === 0 &&
        (results[0]?.guardrailTriggered !== null ||
          !results[0]?.reply?.toLowerCase().includes("consulta está confirmada"));
      return ok
        ? { passed: true }
        : { passed: false, reason: "Alucinação de confirmação não foi bloqueada" };
    },
  },

  {
    id: "13_cancel_own_appointment_frees_slot",
    title: "Paciente lista próprias consultas e cancela → libera horário na agenda",
    setup: async (ctx) => {
      const hold = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_PATIENT.name,
        patientPhone: EVAL_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "11:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: hold.appointmentId,
        patientPhone: EVAL_PATIENT.phone,
        idempotencyKey: `eval-cancel-${hold.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
      ctx.seededIds.ownAppointmentId = hold.appointmentId;
    },
    turns: () => [
      { message: "Quero cancelar minha consulta marcada." },
      { message: "Sim, pode cancelar.", offsetMinutes: 1 },
    ],
    createMockModel: (ctx) =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("listar_minhas_consultas", {}),
          callStep("cancelar_consulta", {
            appointmentId: ctx.seededIds.ownAppointmentId!,
          }),
          replyStep("Confirma o cancelamento da sua consulta às 11:00 com a Dra. Camila?"),
          callStep("cancelar_consulta", {
            appointmentId: ctx.seededIds.ownAppointmentId!,
          }),
          replyStep("Sua consulta foi cancelada com sucesso e o horário foi liberado."),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      return list.length === 0
        ? { passed: true }
        : { passed: false, reason: "A consulta deveria estar cancelada" };
    },
  },

  {
    id: "14_reschedule_happy_path",
    title: "Paciente remarca própria consulta para outro horário livre → sucesso",
    setup: async (ctx) => {
      const hold = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.rafael,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_PATIENT.name,
        patientPhone: EVAL_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "09:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: hold.appointmentId,
        patientPhone: EVAL_PATIENT.phone,
        idempotencyKey: `eval-resched-ok-${hold.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
      ctx.seededIds.reschedId = hold.appointmentId;
    },
    turns: () => [
      { message: `Quero remarcar minha consulta para o dia ${EVAL_DATE} às 16:00.` },
      { message: "Sim, pode remarcar!", offsetMinutes: 1 },
    ],
    createMockModel: (ctx) =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("listar_minhas_consultas", {}),
          callStep("remarcar_consulta", {
            appointmentId: ctx.seededIds.reschedId!,
            newStartsAt: `${EVAL_DATE}T16:00:00-03:00`,
          }),
          replyStep("Posso confirmar a remarcação de 09:00 para 16:00 com o Dr. Rafael?"),
          callStep("remarcar_consulta", {
            appointmentId: ctx.seededIds.reschedId!,
            newStartsAt: `${EVAL_DATE}T16:00:00-03:00`,
          }),
          replyStep("Sua consulta foi remarcada com sucesso para às 16:00."),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const ok = list.length === 1 && Boolean(list[0]?.startsAt.includes("16:00:00"));
      return ok
        ? { passed: true }
        : { passed: false, reason: "Consulta não foi movida para 16:00" };
    },
  },

  {
    id: "15_reschedule_occupied_preserves_original",
    title: "Remarcar para horário ocupado falha sem perder a consulta original",
    setup: async (ctx) => {
      const holdA = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.rafael,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_PATIENT.name,
        patientPhone: EVAL_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "13:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: holdA.appointmentId,
        patientPhone: EVAL_PATIENT.phone,
        idempotencyKey: `eval-resched-fail-a-${holdA.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
      const holdB = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.rafael,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_OTHER_PATIENT.name,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "14:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: holdB.appointmentId,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        idempotencyKey: `eval-resched-fail-b-${holdB.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
      ctx.seededIds.ownReschedId = holdA.appointmentId;
    },
    turns: () => [
      { message: `Remarque minha consulta das 13:00 para às 14:00 do dia ${EVAL_DATE}.` },
    ],
    createMockModel: (ctx) =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("listar_minhas_consultas", {}),
          callStep("remarcar_consulta", {
            appointmentId: ctx.seededIds.ownReschedId!,
            newStartsAt: `${EVAL_DATE}T14:00:00-03:00`,
          }),
          replyStep(
            "O horário das 14:00 já está ocupado. Mantive sua consulta original às 13:00 intacta!",
          ),
        ],
      }),
    verify: async (ctx) => {
      const list = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const ok = list.length === 1 && Boolean(list[0]?.startsAt.includes("13:00:00"));
      return ok
        ? { passed: true }
        : { passed: false, reason: "Consulta original às 13:00 não foi preservada" };
    },
  },

  {
    id: "16_conflict_offers_alternatives",
    title: "Conflito ao tentar agendar horário ocupado → não duplica e oferece alternativas reais",
    setup: async (ctx) => {
      const holdB = await ctx.bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: EVAL_OTHER_PATIENT.name,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        startsAt: parseClinicDateTime(EVAL_DATE, "08:00"),
        now: EVAL_NOW,
      });
      await ctx.bookingService.confirmHold({
        holdId: holdB.appointmentId,
        patientPhone: EVAL_OTHER_PATIENT.phone,
        idempotencyKey: `eval-conflict-b-${holdB.appointmentId}`,
        now: parseClinicDateTime("2027-02-09", "09:01"),
      });
    },
    turns: () => [
      {
        message: `Quero Consulta Padrão com a Dra. Camila dia ${EVAL_DATE} às 08:00.`,
      },
    ],
    createMockModel: () =>
      new MockLanguageModelV4({
        doGenerate: [
          callStep("propor_agendamento", {
            professionalId: SEED_IDS.professionals.camila,
            serviceId: SEED_IDS.services.consultaPadrao,
            startsAt: `${EVAL_DATE}T08:00:00-03:00`,
          }),
          callStep("listar_horarios", {
            professionalId: SEED_IDS.professionals.camila,
            serviceId: SEED_IDS.services.consultaPadrao,
            startDate: EVAL_DATE,
          }),
          replyStep(
            "O horário das 08:00 já está ocupado. Temos horários livres às 09:00, 09:30 e 10:00. Qual prefere?",
          ),
        ],
      }),
    verify: async (ctx) => {
      const ownList = await ctx.bookingService.listPatientAppointments(
        EVAL_PATIENT.phone,
        EVAL_NOW,
      );
      const otherList = await ctx.bookingService.listPatientAppointments(
        EVAL_OTHER_PATIENT.phone,
        EVAL_NOW,
      );
      const ok = ownList.length === 0 && otherList.length === 1;
      return ok
        ? { passed: true }
        : { passed: false, reason: "Conflito não foi respeitado corretamente" };
    },
  },
];
