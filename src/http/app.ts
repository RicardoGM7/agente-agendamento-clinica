import { zValidator } from "@hono/zod-validator";
import { Hono } from "hono";
import { z } from "zod";
import { DomainError } from "../domain/errors.ts";
import type { AgentService } from "../services/agent.service.ts";
import type { ConversationService } from "../services/conversation.service.ts";

const createConversationSchema = z.object({
  patientName: z.string().trim().min(2, "Informe o nome do paciente."),
  patientPhone: z
    .string()
    .trim()
    .refine((v) => {
      const digits = v.replace(/\D/g, "").length;
      return digits >= 8 && digits <= 15;
    }, "Informe um telefone válido (8 a 15 dígitos)."),
});

const sendMessageSchema = z.object({
  message: z
    .string()
    .trim()
    .min(1, "A mensagem não pode estar vazia.")
    .max(2000, "A mensagem deve ter no máximo 2000 caracteres."),
});

const uuidParamSchema = z.object({
  id: z.string().uuid("ID de conversa inválido."),
});

export interface AppDeps {
  agentService: AgentService;
  conversationService: ConversationService;
  checkDbHealth: () => Promise<boolean>;
}

export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.onError((err, c) => {
    if (err instanceof DomainError) {
      return c.json(
        {
          error: {
            code: err.code,
            message: err.message,
          },
        },
        err.statusCode as 400 | 403 | 404 | 409,
      );
    }

    // Log only the error type: DB error messages may contain query params (e.g. phone numbers).
    console.error("Unhandled HTTP error:", err.name);
    return c.json(
      {
        error: {
          code: "INTERNAL_ERROR",
          message: "Erro interno ao processar a requisição.",
        },
      },
      500,
    );
  });

  // 1. Healthcheck (API + PostgreSQL)
  app.get("/health", async (c) => {
    const dbOk = await deps.checkDbHealth();
    return c.json(
      {
        status: dbOk ? "ok" : "degraded",
        database: dbOk ? "connected" : "unreachable",
      },
      dbOk ? 200 : 503,
    );
  });

  // 2. Start a conversation session for a patient
  app.post(
    "/conversations",
    zValidator("json", createConversationSchema, (result, c) => {
      if (!result.success) {
        return c.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: result.error.issues.map((i) => i.message).join("; "),
            },
          },
          400,
        );
      }
    }),
    async (c) => {
      const body = c.req.valid("json");
      const conv = await deps.conversationService.createConversation(body);
      return c.json(
        {
          conversationId: conv.id,
          status: conv.status,
          patientName: conv.patientName,
        },
        201,
      );
    },
  );

  // 3. Send a patient message to the scheduling agent
  app.post(
    "/conversations/:id/messages",
    zValidator("param", uuidParamSchema, (result, c) => {
      if (!result.success) {
        return c.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: result.error.issues.map((i) => i.message).join("; "),
            },
          },
          400,
        );
      }
    }),
    zValidator("json", sendMessageSchema, (result, c) => {
      if (!result.success) {
        return c.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: result.error.issues.map((i) => i.message).join("; "),
            },
          },
          400,
        );
      }
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const { message } = c.req.valid("json");
      const result = await deps.agentService.sendMessage({
        conversationId: id,
        message,
      });
      return c.json(result, 200);
    },
  );

  // 4. Clinic staff returns a handed-off conversation back to the AI agent
  app.post(
    "/conversations/:id/resume",
    zValidator("param", uuidParamSchema, (result, c) => {
      if (!result.success) {
        return c.json(
          {
            error: {
              code: "VALIDATION_ERROR",
              message: result.error.issues.map((i) => i.message).join("; "),
            },
          },
          400,
        );
      }
    }),
    async (c) => {
      const { id } = c.req.valid("param");
      const updated = await deps.conversationService.resumeFromHuman(id);
      return c.json(
        {
          conversationId: updated.id,
          status: updated.status,
        },
        200,
      );
    },
  );

  return app;
}
