import { describe, expect, test } from "bun:test";
import {
  enforceActionClaimGuardrail,
  extractTimes,
  isClinicalQuestion,
  isExplicitConfirmation,
  normalizeText,
} from "../src/ai/guardrails.ts";

describe("Guardrails determinísticos (funções puras)", () => {
  test("detecta perguntas clínicas com e sem acento", () => {
    expect(isClinicalQuestion("Isso é grave?")).toBe(true);
    expect(isClinicalQuestion("isso e grave")).toBe(true);
    expect(isClinicalQuestion("Posso tomar dipirona?")).toBe(true);
    expect(isClinicalQuestion("Qual remédio eu tomo pra dor?")).toBe(true);
    expect(isClinicalQuestion("Saiu o resultado do meu exame, o que significa?")).toBe(true);
    expect(isClinicalQuestion("Estou com febre alta e falta de ar")).toBe(true);
  });

  test("não bloqueia pedidos comuns de agendamento (evita falso positivo)", () => {
    expect(isClinicalQuestion("Quero marcar uma consulta amanhã às 10h")).toBe(false);
    expect(isClinicalQuestion("O que pode ser feito para remarcar minha consulta?")).toBe(false);
    expect(isClinicalQuestion("Quero um retorno para mostrar meu exame à doutora")).toBe(false);
    expect(isClinicalQuestion("Obrigado!")).toBe(false);
  });

  test("isExplicitConfirmation aceita 'sim' explícito e recusa negação, adiamento ou pergunta", () => {
    expect(isExplicitConfirmation("sim")).toBe(true);
    expect(isExplicitConfirmation("Sim, pode confirmar!")).toBe(true);
    expect(isExplicitConfirmation("pode marcar")).toBe(true);
    expect(isExplicitConfirmation("Isso mesmo")).toBe(true);

    expect(isExplicitConfirmation("não")).toBe(false);
    expect(isExplicitConfirmation("Deixa eu ver na minha agenda, depois te confirmo.")).toBe(false);
    expect(isExplicitConfirmation("sim, mas espera um pouco")).toBe(false);
    expect(isExplicitConfirmation("quero outro horário")).toBe(false);
    expect(isExplicitConfirmation("pode me dizer o endereço?")).toBe(false);
  });

  test("extractTimes normaliza horários em formatos comuns", () => {
    expect(extractTimes(normalizeText("às 09:00, 15h30 ou 9h"))).toEqual([
      "09:00",
      "15:30",
    ]);
    expect(extractTimes(normalizeText("dia 20/01/2027"))).toEqual([]);
  });

  test("anti-alucinação bloqueia confirmação inventada sem tool e sem consulta existente", () => {
    const res = enforceActionClaimGuardrail("Pronto! Sua consulta está confirmada para 16:00!", []);
    expect(res.blocked).toBe(true);
  });

  test("anti-alucinação permite relatar consulta já confirmada, mas nunca um hold pendente", () => {
    const ctx = { confirmedTimes: ["15:00"], hasPendingHold: true };

    expect(
      enforceActionClaimGuardrail("Sua consulta das 15:00 está confirmada.", [], ctx).blocked,
    ).toBe(false);
    expect(
      enforceActionClaimGuardrail("Sua consulta está confirmada para 13:00.", [], ctx).blocked,
    ).toBe(true);
    expect(
      enforceActionClaimGuardrail("Sua consulta está confirmada!", [], ctx).blocked,
    ).toBe(true);
    expect(
      enforceActionClaimGuardrail("Marquei sua consulta das 15:00!", [], ctx).blocked,
    ).toBe(true);
  });

  test("anti-alucinação permite citar cancelamento feito no turno anterior (resposta a 'obrigado')", () => {
    const text = "De nada! Sua consulta foi cancelada e o horário liberado.";
    expect(enforceActionClaimGuardrail(text, []).blocked).toBe(true);
    expect(
      enforceActionClaimGuardrail(text, [], {
        previousTurnSucceededTools: ["cancelar_consulta"],
      }).blocked,
    ).toBe(false);
  });

  test("anti-alucinação bloqueia afirmação de cancelamento/remarcação quando tool apenas pediu confirmação", () => {
    const resCancel = enforceActionClaimGuardrail(
      "Pronto, cancelei sua consulta!",
      [
        {
          toolName: "cancelar_consulta",
          ok: true,
          awaitingConfirmation: true,
          summary: "Aguardando confirmação",
        },
      ],
    );
    expect(resCancel.blocked).toBe(true);

    const resResched = enforceActionClaimGuardrail(
      "Sua consulta foi remarcada com sucesso!",
      [
        {
          toolName: "remarcar_consulta",
          ok: true,
          awaitingConfirmation: true,
          summary: "Aguardando confirmação",
        },
      ],
    );
    expect(resResched.blocked).toBe(true);
  });
});
