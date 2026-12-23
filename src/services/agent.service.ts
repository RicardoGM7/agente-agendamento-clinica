import { generateText, hasToolCall, isStepCount, type LanguageModel } from "ai";
import {
  CLINICAL_SAFE_REPLY,
  enforceActionClaimGuardrail,
  isClinicalQuestion,
  type ToolExecutionRecord,
} from "../ai/guardrails.ts";
import { estimateCostUsd } from "../ai/provider.ts";
import { buildSystemPrompt } from "../ai/system-prompt.ts";
import { createAgentTools } from "../ai/tools.ts";
import type { Database } from "../db/index.ts";
import {
  professionals,
  services,
  type ConversationMessage,
} from "../db/schema.ts";
import { SEED_IDS } from "../db/seed.ts";
import type { AvailabilityService } from "../domain/availability.ts";
import { formatClinicDisplay, toClinicDateString } from "../domain/time.ts";
import type { BookingService } from "./booking.service.ts";
import {
  parsePendingAction,
  type ConversationService,
} from "./conversation.service.ts";

export interface TurnMetrics {
  durationMs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}

export interface SendMessageResult {
  conversationId: string;
  status: "active" | "handed_off";
  reply: string | null;
  handedOff: boolean;
  guardrailTriggered: string | null;
  toolExecutions: ToolExecutionRecord[];
  metrics: TurnMetrics;
}

export interface AgentServiceDeps {
  db: Database;
  availabilityService: AvailabilityService;
  bookingService: BookingService;
  conversationService: ConversationService;
  model: LanguageModel;
  modelName: string;
}

function extractTokenCount(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (value && typeof value === "object" && "total" in value) {
    const total = (value as { total?: unknown }).total;
    if (typeof total === "number" && Number.isFinite(total)) {
      return total;
    }
  }
  return 0;
}

const HANDOFF_REPLY =
  "Transferi sua conversa para a equipe da clínica. Em breve uma pessoa vai continuar o seu atendimento por aqui.";
const DEFAULT_REPLY =
  "Como posso ajudar você com o seu agendamento na Clínica Horizonte Saúde?";

function getPreviousTurnSucceededTools(history: ConversationMessage[]): string[] {
  const lastAssistant = [...history].reverse().find((m) => m.role === "assistant");
  if (!lastAssistant?.toolCallsJson) {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(lastAssistant.toolCallsJson);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter(
        (r): r is ToolExecutionRecord =>
          typeof r === "object" &&
          r !== null &&
          (r as ToolExecutionRecord).ok === true &&
          (r as ToolExecutionRecord).awaitingConfirmation !== true &&
          typeof (r as ToolExecutionRecord).toolName === "string",
      )
      .map((r) => r.toolName);
  } catch {
    return [];
  }
}

export class AgentService {
  constructor(private readonly deps: AgentServiceDeps) {}

  async sendMessage(input: {
    conversationId: string;
    message: string;
    now?: Date;
  }): Promise<SendMessageResult> {
    const startedAt = performance.now();
    const now = input.now ?? new Date();
    const trimmedMessage = input.message.trim();

    const conversation = await this.deps.conversationService.getConversation(
      input.conversationId,
    );

    // Guardrail in code: once handed off to a human, the agent stays silent
    // and never calls the LLM until the clinic team resumes the conversation.
    if (conversation.status === "handed_off") {
      await this.deps.conversationService.appendMessage(
        conversation.id,
        "user",
        trimmedMessage,
      );

      return {
        conversationId: conversation.id,
        status: "handed_off",
        reply: null,
        handedOff: true,
        guardrailTriggered: "CONVERSATION_HANDED_OFF_SILENCED",
        toolExecutions: [],
        metrics: {
          durationMs: Math.round(performance.now() - startedAt),
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
        },
      };
    }

    const currentTurn = await this.deps.conversationService.incrementTurn(
      conversation.id,
      now,
    );

    await this.deps.conversationService.appendMessage(
      conversation.id,
      "user",
      trimmedMessage,
    );

    // Guardrail in code: clinical questions (medications, dosage, diagnosis,
    // exam interpretation) are intercepted before calling the LLM.
    if (isClinicalQuestion(trimmedMessage)) {
      await this.deps.conversationService.appendMessage(
        conversation.id,
        "assistant",
        CLINICAL_SAFE_REPLY,
      );

      return {
        conversationId: conversation.id,
        status: "active",
        reply: CLINICAL_SAFE_REPLY,
        handedOff: false,
        guardrailTriggered: "CLINICAL_QUESTION_BLOCKED",
        toolExecutions: [],
        metrics: {
          durationMs: Math.round(performance.now() - startedAt),
          inputTokens: 0,
          outputTokens: 0,
          estimatedCostUsd: 0,
        },
      };
    }

    const [profList, serviceList, history, activeHolds, confirmedAppointments] =
      await Promise.all([
        this.deps.db.select().from(professionals),
        this.deps.db.select().from(services),
        this.deps.conversationService.listMessages(conversation.id),
        this.deps.bookingService.listActiveHolds(conversation.patientPhone, now),
        this.deps.bookingService.listPatientAppointments(
          conversation.patientPhone,
          now,
        ),
      ]);

    const pendingAction = parsePendingAction(conversation.pendingActionJson);

    const systemPrompt = buildSystemPrompt({
      clinicName: SEED_IDS.clinicName,
      todayDate: toClinicDateString(now),
      currentTimeDisplay: formatClinicDisplay(now),
      patientName: conversation.patientName,
      professionals: profList,
      services: serviceList,
      activeHolds,
      confirmedAppointments,
      pendingAction,
    });

    const toolExecutions: ToolExecutionRecord[] = [];
    const tools = createAgentTools({
      availabilityService: this.deps.availabilityService,
      bookingService: this.deps.bookingService,
      conversationService: this.deps.conversationService,
      conversationId: conversation.id,
      patientName: conversation.patientName,
      patientPhone: conversation.patientPhone,
      currentTurn,
      userMessage: trimmedMessage,
      pendingAction,
      now,
      onToolExecuted: (record) => {
        toolExecutions.push(record);
      },
    });

    const messages = history.map((msg) => ({
      role: msg.role,
      content: msg.content,
    }));

    const result = await generateText({
      model: this.deps.model,
      system: systemPrompt,
      messages,
      tools,
      // Stop the loop right after a handoff: the agent must not keep acting.
      stopWhen: [isStepCount(6), hasToolCall("transferir_para_humano")],
    });

    // Guardrail in code: verify the model did not hallucinate a booking/cancel/reschedule/handoff.
    const handedOff = toolExecutions.some(
      (t) => t.toolName === "transferir_para_humano" && t.ok,
    );
    const checked = enforceActionClaimGuardrail(result.text.trim(), toolExecutions, {
      previousTurnSucceededTools: getPreviousTurnSucceededTools(history),
      confirmedTimes: confirmedAppointments.map((a) => a.startsAt.slice(11, 16)),
      hasPendingHold:
        activeHolds.length > 0 ||
        toolExecutions.some((t) => t.toolName === "propor_agendamento" && t.ok),
    });
    const finalReply = checked.text || (handedOff ? HANDOFF_REPLY : DEFAULT_REPLY);

    await this.deps.conversationService.appendMessage(
      conversation.id,
      "assistant",
      finalReply,
      toolExecutions,
    );

    const inputTokens = extractTokenCount(result.totalUsage?.inputTokens ?? result.usage?.inputTokens);
    const outputTokens = extractTokenCount(result.totalUsage?.outputTokens ?? result.usage?.outputTokens);

    return {
      conversationId: conversation.id,
      status: handedOff ? "handed_off" : "active",
      reply: finalReply,
      handedOff,
      guardrailTriggered: checked.blocked ? (checked.reason ?? "HALLUCINATION_BLOCKED") : null,
      toolExecutions,
      metrics: {
        durationMs: Math.round(performance.now() - startedAt),
        inputTokens,
        outputTokens,
        estimatedCostUsd: estimateCostUsd(
          this.deps.modelName,
          inputTokens,
          outputTokens,
        ),
      },
    };
  }
}
