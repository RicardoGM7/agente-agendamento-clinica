import { tool } from "ai";
import { z } from "zod";
import type { AvailabilityService } from "../domain/availability.ts";
import { DomainError } from "../domain/errors.ts";
import type { BookingService } from "../services/booking.service.ts";
import type { ConversationService } from "../services/conversation.service.ts";
import type { ToolExecutionRecord } from "./guardrails.ts";

export interface AgentToolsContext {
  availabilityService: AvailabilityService;
  bookingService: BookingService;
  conversationService: ConversationService;
  conversationId: string;
  patientName: string;
  patientPhone: string;
  currentTurn: number;
  now: Date;
  onToolExecuted: (record: ToolExecutionRecord) => void;
}

function formatToolError(error: unknown): {
  ok: false;
  code: string;
  error: string;
} {
  if (error instanceof DomainError) {
    return { ok: false, code: error.code, error: error.message };
  }
  return {
    ok: false,
    code: "INTERNAL_ERROR",
    error: "Não foi possível completar a operação no momento.",
  };
}

export function createAgentTools(ctx: AgentToolsContext) {
  return {
    listar_horarios: tool({
      description:
        "Lista horários reais livres de um profissional para um serviço em uma data ou período (até 7 dias, formato YYYY-MM-DD).",
      inputSchema: z.object({
        professionalId: z.string().uuid(),
        serviceId: z.string().uuid(),
        startDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use o formato YYYY-MM-DD"),
        endDate: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/, "Use o formato YYYY-MM-DD")
          .optional(),
      }),
      execute: async ({ professionalId, serviceId, startDate, endDate }) => {
        try {
          const result = await ctx.availabilityService.getAvailableSlots({
            professionalId,
            serviceId,
            startDate,
            endDate,
            now: ctx.now,
          });
          ctx.onToolExecuted({
            toolName: "listar_horarios",
            ok: true,
            summary: `${result.slots.length} horários livres entre ${result.startDate} e ${result.endDate}`,
          });
          return {
            ok: true as const,
            professional: result.professional.name,
            service: result.service.name,
            durationMin: result.service.durationMin,
            startDate: result.startDate,
            endDate: result.endDate,
            totalSlots: result.slots.length,
            slots: result.slots,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "listar_horarios",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    propor_agendamento: tool({
      description:
        "Cria uma reserva temporária (hold de 5 minutos) no horário escolhido e retorna um resumo para o paciente confirmar antes de marcar definitivamente.",
      inputSchema: z.object({
        professionalId: z.string().uuid(),
        serviceId: z.string().uuid(),
        startsAt: z
          .string()
          .datetime({ offset: true })
          .describe("Data e hora ISO 8601 com offset, ex: 2026-12-23T09:00:00-03:00"),
      }),
      execute: async ({ professionalId, serviceId, startsAt }) => {
        try {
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
          ctx.onToolExecuted({
            toolName: "propor_agendamento",
            ok: true,
            summary: `Hold ${hold.appointmentId} criado para ${hold.display}`,
          });
          return {
            ok: true as const,
            holdId: hold.appointmentId,
            status: hold.status,
            professional: hold.professionalName,
            service: hold.serviceName,
            durationMin: hold.durationMin,
            display: hold.display,
            startsAt: hold.startsAt,
            holdExpiresAt: hold.holdExpiresAt,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "propor_agendamento",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    marcar_consulta: tool({
      description:
        "Confirma definitivamente uma reserva temporária (hold) após o paciente dizer 'sim' explicitamente. Nunca chame sem consentimento explícito do paciente.",
      inputSchema: z.object({
        holdId: z.string().uuid(),
        idempotencyKey: z.string().min(4).optional(),
      }),
      execute: async ({ holdId, idempotencyKey }) => {
        try {
          const key =
            idempotencyKey?.trim() || `confirm:${ctx.conversationId}:${holdId}`;
          const { booking, idempotentReplay } =
            await ctx.bookingService.confirmHold({
              holdId,
              patientPhone: ctx.patientPhone,
              idempotencyKey: key,
              currentTurn: ctx.currentTurn,
              now: ctx.now,
            });
          ctx.onToolExecuted({
            toolName: "marcar_consulta",
            ok: true,
            summary: `Consulta ${booking.appointmentId} confirmada para ${booking.display}`,
          });
          return {
            ok: true as const,
            idempotentReplay,
            appointmentId: booking.appointmentId,
            status: booking.status,
            professional: booking.professionalName,
            service: booking.serviceName,
            display: booking.display,
            startsAt: booking.startsAt,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "marcar_consulta",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    listar_minhas_consultas: tool({
      description:
        "Lista apenas as consultas futuras confirmadas do paciente autenticado nesta conversa.",
      inputSchema: z.object({}),
      execute: async () => {
        try {
          const list = await ctx.bookingService.listPatientAppointments(
            ctx.patientPhone,
            ctx.now,
          );
          ctx.onToolExecuted({
            toolName: "listar_minhas_consultas",
            ok: true,
            summary: `${list.length} consultas futuras encontradas`,
          });
          return {
            ok: true as const,
            total: list.length,
            appointments: list.map((a) => ({
              appointmentId: a.appointmentId,
              professional: a.professionalName,
              service: a.serviceName,
              display: a.display,
              startsAt: a.startsAt,
            })),
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "listar_minhas_consultas",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    remarcar_consulta: tool({
      description:
        "Move uma consulta confirmada do paciente desta conversa para um novo horário livre.",
      inputSchema: z.object({
        appointmentId: z.string().uuid(),
        newStartsAt: z
          .string()
          .datetime({ offset: true })
          .describe("Nova data e hora ISO 8601 com offset, ex: 2026-12-23T15:00:00-03:00"),
      }),
      execute: async ({ appointmentId, newStartsAt }) => {
        try {
          const moved = await ctx.bookingService.rescheduleAppointment({
            appointmentId,
            patientPhone: ctx.patientPhone,
            newStartsAt: new Date(newStartsAt),
            now: ctx.now,
          });
          ctx.onToolExecuted({
            toolName: "remarcar_consulta",
            ok: true,
            summary: `Consulta ${moved.appointmentId} remarcada para ${moved.display}`,
          });
          return {
            ok: true as const,
            appointmentId: moved.appointmentId,
            professional: moved.professionalName,
            service: moved.serviceName,
            display: moved.display,
            startsAt: moved.startsAt,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "remarcar_consulta",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    cancelar_consulta: tool({
      description:
        "Cancela uma consulta do paciente desta conversa e libera o horário na agenda.",
      inputSchema: z.object({
        appointmentId: z.string().uuid(),
      }),
      execute: async ({ appointmentId }) => {
        try {
          const cancelled = await ctx.bookingService.cancelAppointment({
            appointmentId,
            patientPhone: ctx.patientPhone,
            now: ctx.now,
          });
          ctx.onToolExecuted({
            toolName: "cancelar_consulta",
            ok: true,
            summary: `Consulta ${cancelled.appointmentId} cancelada`,
          });
          return {
            ok: true as const,
            appointmentId: cancelled.appointmentId,
            status: cancelled.status,
            display: cancelled.display,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "cancelar_consulta",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),

    transferir_para_humano: tool({
      description:
        "Transfere a conversa para a equipe humana da clínica com um motivo e resumo. Após transferir, o agente para de responder até a equipe devolver a conversa.",
      inputSchema: z.object({
        reason: z.string().min(3),
        summary: z.string().min(5),
      }),
      execute: async ({ reason, summary }) => {
        try {
          await ctx.conversationService.handoffToHuman(
            ctx.conversationId,
            reason,
            summary,
            ctx.now,
          );
          ctx.onToolExecuted({
            toolName: "transferir_para_humano",
            ok: true,
            summary: `Transferida: ${reason}`,
          });
          return {
            ok: true as const,
            status: "handed_off" as const,
            reason,
            summary,
          };
        } catch (error) {
          const formatted = formatToolError(error);
          ctx.onToolExecuted({
            toolName: "transferir_para_humano",
            ok: false,
            summary: formatted.error,
          });
          return formatted;
        }
      },
    }),
  };
}
