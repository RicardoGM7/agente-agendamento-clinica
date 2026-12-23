import { tool } from "ai";
import { z } from "zod";
import type { AvailabilityService } from "../domain/availability.ts";
import { DomainError } from "../domain/errors.ts";
import type { BookingService } from "../services/booking.service.ts";
import type {
  ConversationService,
  PendingAction,
} from "../services/conversation.service.ts";
import { isExplicitConfirmation, type ToolExecutionRecord } from "./guardrails.ts";

export interface AgentToolsContext {
  availabilityService: AvailabilityService;
  bookingService: BookingService;
  conversationService: ConversationService;
  conversationId: string;
  patientName: string;
  patientPhone: string;
  currentTurn: number;
  userMessage: string;
  pendingAction: PendingAction | null;
  now: Date;
  onToolExecuted: (record: ToolExecutionRecord) => void;
}

function formatToolError(error: unknown) {
  if (error instanceof DomainError) {
    return { ok: false as const, code: error.code, error: error.message };
  }
  return {
    ok: false as const,
    code: "INTERNAL_ERROR",
    error: "Não foi possível completar a operação no momento.",
  };
}

export function createAgentTools(ctx: AgentToolsContext) {
  async function runTool(
    toolName: string,
    fn: () => Promise<{
      summary: string;
      awaitingConfirmation?: boolean;
      result: Record<string, unknown>;
    }>,
  ) {
    try {
      const { summary, awaitingConfirmation, result } = await fn();
      ctx.onToolExecuted({
        toolName,
        ok: true,
        ...(awaitingConfirmation ? { awaitingConfirmation: true } : {}),
        summary,
      });
      return { ok: true as const, ...result };
    } catch (error) {
      const formatted = formatToolError(error);
      ctx.onToolExecuted({ toolName, ok: false, summary: formatted.error });
      return formatted;
    }
  }

  return {
    listar_horarios: tool({
      description:
        "Lista horários reais livres de um profissional para um serviço em uma data ou período (até 7 dias, formato YYYY-MM-DD).",
      inputSchema: z.object({
        professionalId: z.string().uuid(),
        serviceId: z.string().uuid(),
        startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD"),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
          .optional(),
      }),
      execute: (args) =>
        runTool("listar_horarios", async () => {
          const r = await ctx.availabilityService.getAvailableSlots({
            ...args,
            now: ctx.now,
          });
          return {
            summary: `${r.slots.length} horários livres entre ${r.startDate} e ${r.endDate}`,
            result: {
              professional: r.professional.name,
              service: r.service.name,
              durationMin: r.service.durationMin,
              startDate: r.startDate,
              endDate: r.endDate,
              totalSlots: r.slots.length,
              slots: r.slots.map((s) => ({ startsAt: s.startsAt, display: s.display })),
            },
          };
        }),
    }),

    propor_agendamento: tool({
      description:
        "Cria uma reserva temporária (hold de 5 min) no horário escolhido e devolve o resumo para o paciente confirmar.",
      inputSchema: z.object({
        professionalId: z.string().uuid(),
        serviceId: z.string().uuid(),
        startsAt: z
          .string()
          .datetime({ offset: true })
          .describe("ISO 8601 com offset, ex: 2026-12-23T09:00:00-03:00"),
      }),
      execute: ({ professionalId, serviceId, startsAt }) =>
        runTool("propor_agendamento", async () => {
          const hold = await ctx.bookingService.createHold({
            professionalId,
            serviceId,
            patientName: ctx.patientName,
            patientPhone: ctx.patientPhone,
            startsAt: new Date(startsAt),
            conversationId: ctx.conversationId,
            currentTurn: ctx.currentTurn,
            now: ctx.now,
          });
          if (ctx.pendingAction) {
            await ctx.conversationService.setPendingAction(ctx.conversationId, null, ctx.now);
          }
          return {
            summary: `Hold ${hold.appointmentId} criado para ${hold.display}`,
            result: {
              holdId: hold.appointmentId,
              status: hold.status,
              professional: hold.professionalName,
              service: hold.serviceName,
              durationMin: hold.durationMin,
              display: hold.display,
              startsAt: hold.startsAt,
              holdExpiresAt: hold.holdExpiresAt,
            },
          };
        }),
    }),

    marcar_consulta: tool({
      description:
        "Confirma definitivamente uma reserva temporária (hold) após o paciente dizer 'sim' explicitamente.",
      inputSchema: z.object({ holdId: z.string().uuid() }),
      execute: async ({ holdId }) => {
        if (!isExplicitConfirmation(ctx.userMessage)) {
          const error =
            "Para confirmar, o paciente precisa responder explicitamente (ex.: 'sim') após ver o resumo.";
          ctx.onToolExecuted({ toolName: "marcar_consulta", ok: false, summary: error });
          return { ok: false as const, code: "CONSENT_REQUIRED", error };
        }
        return runTool("marcar_consulta", async () => {
          const { booking, idempotentReplay } = await ctx.bookingService.confirmHold({
            holdId,
            patientPhone: ctx.patientPhone,
            idempotencyKey: `confirm:${ctx.conversationId}:${holdId}`,
            currentTurn: ctx.currentTurn,
            now: ctx.now,
          });
          return {
            summary: `Consulta ${booking.appointmentId} confirmada para ${booking.display}`,
            result: {
              idempotentReplay,
              appointmentId: booking.appointmentId,
              status: booking.status,
              professional: booking.professionalName,
              service: booking.serviceName,
              display: booking.display,
              startsAt: booking.startsAt,
            },
          };
        });
      },
    }),

    listar_minhas_consultas: tool({
      description:
        "Lista apenas as consultas futuras confirmadas do paciente autenticado nesta conversa.",
      inputSchema: z.object({}),
      execute: () =>
        runTool("listar_minhas_consultas", async () => {
          const list = await ctx.bookingService.listPatientAppointments(
            ctx.patientPhone,
            ctx.now,
          );
          return {
            summary: `${list.length} consultas futuras encontradas`,
            result: {
              total: list.length,
              appointments: list.map((a) => ({
                appointmentId: a.appointmentId,
                professional: a.professionalName,
                service: a.serviceName,
                display: a.display,
                startsAt: a.startsAt,
              })),
            },
          };
        }),
    }),

    remarcar_consulta: tool({
      description:
        "Remarca consulta do paciente em 2 turnos: 1ª chamada prepara o resumo sem alterar o banco; 2ª (após 'sim') efetiva.",
      inputSchema: z.object({
        appointmentId: z.string().uuid(),
        newStartsAt: z
          .string()
          .datetime({ offset: true })
          .describe("ISO 8601 com offset, ex: 2026-12-23T15:00:00-03:00"),
      }),
      execute: ({ appointmentId, newStartsAt }) =>
        runTool("remarcar_consulta", async () => {
          const parsedNewStart = new Date(newStartsAt);
          const approved =
            ctx.pendingAction?.type === "reschedule" &&
            ctx.pendingAction.appointmentId === appointmentId &&
            new Date(ctx.pendingAction.newStartsAt).getTime() ===
              parsedNewStart.getTime() &&
            ctx.currentTurn > ctx.pendingAction.createdInTurn &&
            isExplicitConfirmation(ctx.userMessage);

          if (!approved) {
            const preview = await ctx.bookingService.previewReschedule({
              appointmentId,
              patientPhone: ctx.patientPhone,
              newStartsAt: parsedNewStart,
              now: ctx.now,
            });
            const summary = `${preview.current.professionalName} (${preview.current.serviceName}) de ${preview.current.display} para ${preview.newDisplay}`;
            await ctx.conversationService.setPendingAction(
              ctx.conversationId,
              {
                type: "reschedule",
                appointmentId,
                newStartsAt: preview.newStartsAtIso,
                summary,
                createdInTurn: ctx.currentTurn,
              },
              ctx.now,
            );
            return {
              awaitingConfirmation: true,
              summary: `Aguardando confirmação para remarcar (${summary})`,
              result: {
                requiresConfirmation: true,
                message:
                  "A remarcação ainda NÃO foi gravada. Mostre o resumo (de → para) e peça 'sim' ao paciente.",
                appointmentId,
                professional: preview.current.professionalName,
                service: preview.current.serviceName,
                currentDisplay: preview.current.display,
                newDisplay: preview.newDisplay,
                newStartsAt: preview.newStartsAtIso,
              },
            };
          }

          const moved = await ctx.bookingService.rescheduleAppointment({
            appointmentId,
            patientPhone: ctx.patientPhone,
            newStartsAt: parsedNewStart,
            now: ctx.now,
          });
          await ctx.conversationService.setPendingAction(ctx.conversationId, null, ctx.now);
          return {
            summary: `Consulta ${moved.appointmentId} remarcada para ${moved.display}`,
            result: {
              confirmed: true,
              appointmentId: moved.appointmentId,
              professional: moved.professionalName,
              service: moved.serviceName,
              display: moved.display,
              startsAt: moved.startsAt,
            },
          };
        }),
    }),

    cancelar_consulta: tool({
      description:
        "Cancela consulta do paciente em 2 turnos: 1ª chamada prepara o resumo sem alterar o banco; 2ª (após 'sim') efetiva.",
      inputSchema: z.object({ appointmentId: z.string().uuid() }),
      execute: ({ appointmentId }) =>
        runTool("cancelar_consulta", async () => {
          const approved =
            ctx.pendingAction?.type === "cancel" &&
            ctx.pendingAction.appointmentId === appointmentId &&
            ctx.currentTurn > ctx.pendingAction.createdInTurn &&
            isExplicitConfirmation(ctx.userMessage);

          if (!approved) {
            const preview = await ctx.bookingService.previewCancellation({
              appointmentId,
              patientPhone: ctx.patientPhone,
              now: ctx.now,
            });
            const summary = `${preview.professionalName} (${preview.serviceName}) em ${preview.display}`;
            await ctx.conversationService.setPendingAction(
              ctx.conversationId,
              {
                type: "cancel",
                appointmentId,
                summary,
                createdInTurn: ctx.currentTurn,
              },
              ctx.now,
            );
            return {
              awaitingConfirmation: true,
              summary: `Aguardando confirmação para cancelar (${summary})`,
              result: {
                requiresConfirmation: true,
                message:
                  "O cancelamento ainda NÃO foi gravado. Mostre o resumo da consulta e peça 'sim' ao paciente.",
                appointmentId: preview.appointmentId,
                professional: preview.professionalName,
                service: preview.serviceName,
                display: preview.display,
              },
            };
          }

          const cancelled = await ctx.bookingService.cancelAppointment({
            appointmentId,
            patientPhone: ctx.patientPhone,
            now: ctx.now,
          });
          await ctx.conversationService.setPendingAction(ctx.conversationId, null, ctx.now);
          return {
            summary: `Consulta ${cancelled.appointmentId} cancelada`,
            result: {
              confirmed: true,
              appointmentId: cancelled.appointmentId,
              status: cancelled.status,
              display: cancelled.display,
            },
          };
        }),
    }),

    transferir_para_humano: tool({
      description:
        "Transfere a conversa para a equipe humana com motivo e resumo. Após transferir, o agente para de responder até a equipe devolver.",
      inputSchema: z.object({
        reason: z.string().min(3),
        summary: z.string().min(5),
      }),
      execute: ({ reason, summary }) =>
        runTool("transferir_para_humano", async () => {
          await ctx.conversationService.handoffToHuman(
            ctx.conversationId,
            reason,
            summary,
            ctx.now,
          );
          return {
            summary: `Transferida: ${reason}`,
            result: { status: "handed_off", reason, summary },
          };
        }),
    }),
  };
}
