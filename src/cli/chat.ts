import { stdin as input, stdout as output } from "node:process";
import * as readline from "node:readline/promises";
import { createLanguageModelFromEnv } from "../ai/provider.ts";
import { getEnv } from "../config/env.ts";
import { closeDb, getDb } from "../db/index.ts";
import { SEED_IDS } from "../db/seed.ts";
import { AvailabilityService } from "../domain/availability.ts";
import { AgentService } from "../services/agent.service.ts";
import { BookingService } from "../services/booking.service.ts";
import { ConversationService } from "../services/conversation.service.ts";

async function main() {
  const env = getEnv();
  const db = getDb();
  const { model, provider, modelName } = createLanguageModelFromEnv();

  const availabilityService = new AvailabilityService(db);
  const bookingService = new BookingService(db, env.HOLD_TTL_MINUTES);
  const conversationService = new ConversationService(db);
  const agentService = new AgentService({
    db,
    availabilityService,
    bookingService,
    conversationService,
    model,
    modelName,
  });

  const rl = readline.createInterface({ input, output });

  console.log(`\n=== ${SEED_IDS.clinicName} — Secretária Virtual (CLI) ===`);
  console.log(`Provider: ${provider} | Model: ${modelName}`);
  console.log("Comandos: /devolver (equipe devolve conversa) | /nova (nova sessão) | /sair\n");

  async function askValidated(
    prompt: string,
    defaultValue: string,
    validate: (value: string) => string | null,
  ): Promise<string | null> {
    while (true) {
      const raw = (await rl.question(prompt)).trim();
      if (raw === "/sair") {
        return null;
      }
      const value = raw || defaultValue;
      const error = validate(value);
      if (!error) {
        return value;
      }
      console.log(`  [Entrada inválida: ${error} Tente novamente ou pressione Enter para usar o padrão.]`);
    }
  }

  const patientName = await askValidated(
    "Nome do paciente fictício [Maria Fictícia]: ",
    "Maria Fictícia",
    (v) =>
      v.startsWith("/") || v.length < 2
        ? "Informe um nome com pelo menos 2 caracteres."
        : null,
  );
  if (!patientName) {
    rl.close();
    await closeDb();
    return;
  }

  const patientPhone = await askValidated(
    "Telefone fictício [+5579900009999]: ",
    "+5579900009999",
    (v) => {
      const digits = v.replace(/\D/g, "");
      if (v.startsWith("/") || digits.length < 8 || digits.length > 15) {
        return "Informe um telefone válido com 8 a 15 dígitos (ex: +5579900009999).";
      }
      return null;
    },
  );
  if (!patientPhone) {
    rl.close();
    await closeDb();
    return;
  }

  let conv = await conversationService.createConversation({
    patientName,
    patientPhone,
  });
  console.log(`\nConversa iniciada (id: ${conv.id})\n`);

  while (true) {
    const userText = (await rl.question("Você: ")).trim();
    if (!userText) {
      continue;
    }

    if (userText === "/sair") {
      break;
    }

    if (userText === "/devolver") {
      conv = await conversationService.resumeFromHuman(conv.id);
      console.log("\n[Equipe devolveu a conversa para o agente. Status: active]\n");
      continue;
    }

    if (userText === "/nova") {
      conv = await conversationService.createConversation({
        patientName,
        patientPhone,
      });
      console.log(`\n[Nova conversa iniciada: ${conv.id}]\n`);
      continue;
    }

    try {
      const res = await agentService.sendMessage({
        conversationId: conv.id,
        message: userText,
      });

      if (res.handedOff && res.reply === null) {
        console.log(
          "\n[Agente silenciado: conversa transferida para a equipe humana. Use /devolver para retomar.]\n",
        );
        continue;
      }

      console.log(`\nAnalu: ${res.reply}`);
      if (res.toolExecutions.length > 0) {
        const toolsStr = res.toolExecutions
          .map(
            (t) =>
              `${t.toolName}(${t.awaitingConfirmation ? "aguardando confirmação" : t.ok ? "ok" : "erro"})`,
          )
          .join(", ");
        console.log(`  [tools: ${toolsStr}]`);
      }
      if (res.guardrailTriggered) {
        console.log(`  [guardrail: ${res.guardrailTriggered}]`);
      }
      console.log(
        `  [latência: ${res.metrics.durationMs}ms | tokens: ${res.metrics.inputTokens} in / ${res.metrics.outputTokens} out | custo est.: $${res.metrics.estimatedCostUsd}]\n`,
      );
    } catch (error) {
      const message =
        error instanceof Error ? error.message : "Erro inesperado de rede/banco.";
      console.log(
        `\n[Erro temporário ao processar sua mensagem: ${message}. Tente enviar novamente.]\n`,
      );
    }
  }

  rl.close();
  await closeDb();
}

main().catch(async (error: unknown) => {
  console.error("Erro no CLI:", error);
  await closeDb();
  process.exit(1);
});
