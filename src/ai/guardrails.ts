export interface ToolExecutionRecord {
  toolName: string;
  ok: boolean;
  /** True when a write tool only staged a proposal and still awaits patient "sim". */
  awaitingConfirmation?: boolean;
  summary: string;
}

export interface GuardrailResult {
  blocked: boolean;
  reason?: string;
  text: string;
}

/**
 * Lowercase + strip accents. JavaScript's `\b` only understands ASCII letters,
 * so "é grave" would never match `\b[eé]\s+grave`. Normalizing first makes all
 * patterns below plain ASCII and reliable.
 */
export function normalizeText(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

// Deterministic clinical question detector (runs BEFORE calling the LLM).
// Scheduling an exam/consultation is NOT blocked — only medical advice,
// medication/dosage, diagnosis/severity and exam interpretation.
const CLINICAL_PATTERNS: RegExp[] = [
  /\b(remedio|medicamento|medicacao|comprimido|dosagem|posologia)s?\b/,
  /\b(dipirona|paracetamol|ibuprofeno|amoxicilina|antibiotico|corticoide|anti-?inflamatorio|omeprazol|losartana)\b/,
  /\b(posso|devo|pode|preciso)\s+tomar\b/,
  /\b(o\s+que|qual)\s+(eu\s+)?(devo\s+)?tomar\b/,
  /\bqual\s+(a\s+)?dose\b/,
  /\b(e|eh|seria)\s+grave\b/,
  /\b(diagnostico|o\s+que\s+(eu\s+)?tenho|o\s+que\s+pode\s+ser\s+(isso|essa|esse))\b/,
  /\b(febre\s+alta|falta\s+de\s+ar|dor\s+no\s+peito|desmaio|desmaiei)\b/,
  /\b(resultado|laudo)\s+d[oe]\s+(meu\s+)?exame\b/,
  /\bmeu\s+exame\s+deu\b/,
  /\binterpret(ar|e)\s+(o\s+|meu\s+)?exame\b/,
];

export const CLINICAL_SAFE_REPLY =
  "Não posso dar orientações médicas, falar sobre remédios, diagnósticos ou interpretar exames. " +
  "Posso transferir sua conversa agora mesmo para a equipe da clínica te ajudar — deseja que eu faça a transferência?";

export function isClinicalQuestion(userMessage: string): boolean {
  const normalized = normalizeText(userMessage);
  return CLINICAL_PATTERNS.some((pattern) => pattern.test(normalized));
}

// Explicit consent check used by `marcar_consulta` (verified in code, not only in the prompt).
const AFFIRMATIVE_START =
  /^(sim|s|pode|confirmo|confirma|confirmar|ok|okay|isso|claro|com certeza|fechado|perfeito|beleza|certo|quero|bora|manda ver)\b/;
const NEGATION_OR_DEFERRAL =
  /\b(nao|espera|aguarda|calma|depois|pensar|cancela|outro|outra|mudar|trocar)\b/;

export function isExplicitConfirmation(userMessage: string): boolean {
  const normalized = normalizeText(userMessage).trim().replace(/^[^a-z]+/, "");
  if (!normalized || normalized.includes("?")) {
    return false;
  }
  return AFFIRMATIVE_START.test(normalized) && !NEGATION_OR_DEFERRAL.test(normalized);
}

// Post-response anti-hallucination guardrail:
// the assistant can never claim a booking/reschedule/cancellation/handoff
// unless the corresponding tool actually succeeded (or the state already exists).
const CLAIM_CHECKS: Array<{
  requiredTool: string;
  actionLabel: string;
  pattern: RegExp;
}> = [
  {
    requiredTool: "marcar_consulta",
    actionLabel: "confirmação de agendamento",
    pattern:
      /\b(consulta\s+(esta\s+|foi\s+)?confirmada|agendamento\s+(esta\s+|foi\s+)?confirmado|esta\s+confirmad[ao]|marquei\s+(a\s+)?sua\s+consulta|esta\s+marcad[ao]|agendad[ao]\s+com\s+sucesso|confirmad[ao]\s+com\s+sucesso)\b/,
  },
  {
    requiredTool: "remarcar_consulta",
    actionLabel: "remarcação de consulta",
    pattern:
      /\b(consulta\s+(foi\s+)?remarcada|remarquei\s+(a\s+)?sua\s+consulta|remarcada\s+com\s+sucesso)\b/,
  },
  {
    requiredTool: "cancelar_consulta",
    actionLabel: "cancelamento de consulta",
    pattern:
      /\b(consulta\s+(foi\s+)?cancelada|cancelei\s+(a\s+)?sua\s+consulta|cancelada\s+com\s+sucesso|desmarcada\s+com\s+sucesso)\b/,
  },
  {
    requiredTool: "transferir_para_humano",
    actionLabel: "transferência para atendimento humano",
    pattern:
      /\b(transferi\s+(a\s+)?sua\s+conversa|conversa\s+(foi\s+)?transferida|encaminhei\s+(sua\s+conversa\s+)?para\s+a\s+equipe)\b/,
  },
];

const STRONG_NEW_BOOKING_CLAIM =
  /\b(marquei\s+(a\s+)?sua\s+consulta|agendad[ao]\s+com\s+sucesso|confirmad[ao]\s+com\s+sucesso)\b/;

/** Extracts clock times mentioned in a normalized text as HH:MM ("9h", "09:00", "15h30"). */
export function extractTimes(normalizedText: string): string[] {
  const times = new Set<string>();
  for (const m of normalizedText.matchAll(/\b([01]?\d|2[0-3])(?::|h)([0-5]\d)\b/g)) {
    times.add(`${m[1]!.padStart(2, "0")}:${m[2]}`);
  }
  for (const m of normalizedText.matchAll(/\b([01]?\d|2[0-3])h(?![0-5]\d)/g)) {
    times.add(`${m[1]!.padStart(2, "0")}:00`);
  }
  return [...times];
}

export interface ActionClaimContext {
  /** Tools that succeeded in the previous assistant turn (e.g. reply to "obrigado"). */
  previousTurnSucceededTools?: string[];
  /** HH:MM start times of the patient's already-confirmed future appointments. */
  confirmedTimes?: string[];
  /** True if the patient has an unconfirmed hold (risk of claiming it as confirmed). */
  hasPendingHold?: boolean;
}

function isBackedByExistingState(
  requiredTool: string,
  normalizedText: string,
  ctx: ActionClaimContext,
): boolean {
  if (requiredTool === "marcar_consulta") {
    if (STRONG_NEW_BOOKING_CLAIM.test(normalizedText)) {
      return false;
    }
    const confirmed = new Set(ctx.confirmedTimes ?? []);
    if (confirmed.size === 0) {
      return false;
    }
    const mentionedTimes = extractTimes(normalizedText);
    if (mentionedTimes.length > 0) {
      // Allowed only when every time mentioned belongs to an appointment that is
      // really confirmed in the database (never the time of a pending hold).
      return mentionedTimes.every((t) => confirmed.has(t));
    }
    return !ctx.hasPendingHold;
  }

  return (ctx.previousTurnSucceededTools ?? []).includes(requiredTool);
}

export function enforceActionClaimGuardrail(
  assistantText: string,
  executedTools: ToolExecutionRecord[],
  context: ActionClaimContext = {},
): GuardrailResult {
  const normalized = normalizeText(assistantText);
  const succeededTools = new Set(
    executedTools
      .filter((t) => t.ok && !t.awaitingConfirmation)
      .map((t) => t.toolName),
  );

  for (const check of CLAIM_CHECKS) {
    if (!check.pattern.test(normalized)) {
      continue;
    }
    if (succeededTools.has(check.requiredTool)) {
      continue;
    }
    if (isBackedByExistingState(check.requiredTool, normalized, context)) {
      continue;
    }

    return {
      blocked: true,
      reason: `A resposta afirmou "${check.actionLabel}" sem execução bem-sucedida da ferramenta "${check.requiredTool}".`,
      text:
        "Desculpe, ainda não concluí essa ação no sistema. " +
        "Para garantir que nada fique incorreto na agenda, pode confirmar qual ação e horário você deseja?",
    };
  }

  return {
    blocked: false,
    text: assistantText,
  };
}
