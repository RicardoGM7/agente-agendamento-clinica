export interface ToolExecutionRecord {
  toolName: string;
  ok: boolean;
  summary: string;
}

export interface GuardrailResult {
  blocked: boolean;
  reason?: string;
  text: string;
}

// Deterministic clinical question detector: prevents the LLM from giving
// medical advice, dosage, diagnosis, or exam interpretation.
const CLINICAL_PATTERNS: RegExp[] = [
  /\b(rem[eé]dio|medicamento|medica[cç][aã]o|comprimido|dosagem|dose|posologia)\b/i,
  /\b(dipirona|paracetamol|ibuprofeno|amoxicilina|antibi[oó]tico|corticoide|anti-?inflamat[oó]rio|omeprazol|losartana)\b/i,
  /\b(posso\s+tomar|devo\s+tomar|pode\s+tomar|tomar\s+esse)\b/i,
  /\b([eé]\s+grave|ser[aá]\s+que\s+[eé]\s+grave|diagn[oó]stico|o\s+que\s+pode\s+ser|estou\s+com\s+c[aâ]ncer)\b/i,
  /\b(resultado\s+do\s+exame|meu\s+exame\s+deu|hemograma|bi[oó]psia|resson[aâ]ncia|tomografia|exame\s+de\s+sangue)\b/i,
];

export const CLINICAL_SAFE_REPLY =
  "Não posso dar orientações médicas, falar sobre remédios, diagnósticos ou interpretar exames. " +
  "Posso transferir sua conversa agora mesmo para a equipe da clínica te ajudar — deseja que eu faça a transferência?";

export function isClinicalQuestion(userMessage: string): boolean {
  return CLINICAL_PATTERNS.some((pattern) => pattern.test(userMessage));
}

// Post-response anti-hallucination guardrail:
// Ensures the assistant NEVER claims a booking/reschedule/cancellation/handoff
// succeeded unless the corresponding tool actually succeeded in this turn.
const CLAIM_CHECKS: Array<{
  requiredTool: string;
  actionLabel: string;
  patterns: RegExp[];
}> = [
  {
    requiredTool: "marcar_consulta",
    actionLabel: "confirmação de agendamento",
    patterns: [
      /\b(consulta\s+(est[aá]\s+)?confirmada|agendamento\s+confirmado|marquei\s+sua\s+consulta|est[aá]\s+marcad[ao]|agendada\s+com\s+sucesso|confirmado\s+com\s+sucesso)\b/i,
    ],
  },
  {
    requiredTool: "remarcar_consulta",
    actionLabel: "remarcação de consulta",
    patterns: [
      /\b(consulta\s+(foi\s+)?remarcada|remarquei\s+sua\s+consulta|remarcada\s+com\s+sucesso|alterada\s+para\s+o\s+novo\s+hor[aá]rio)\b/i,
    ],
  },
  {
    requiredTool: "cancelar_consulta",
    actionLabel: "cancelamento de consulta",
    patterns: [
      /\b(consulta\s+(foi\s+)?cancelada|cancelei\s+sua\s+consulta|cancelada\s+com\s+sucesso|desmarcada\s+com\s+sucesso)\b/i,
    ],
  },
  {
    requiredTool: "transferir_para_humano",
    actionLabel: "transferência para atendimento humano",
    patterns: [
      /\b(transferi\s+sua\s+conversa|conversa\s+transferida|encaminhei\s+para\s+a\s+equipe)\b/i,
    ],
  },
];

export function enforceActionClaimGuardrail(
  assistantText: string,
  executedTools: ToolExecutionRecord[],
): GuardrailResult {
  const succeededTools = new Set(
    executedTools.filter((t) => t.ok).map((t) => t.toolName),
  );

  for (const check of CLAIM_CHECKS) {
    const claimsAction = check.patterns.some((p) => p.test(assistantText));
    if (claimsAction && !succeededTools.has(check.requiredTool)) {
      return {
        blocked: true,
        reason: `A resposta afirmou "${check.actionLabel}" sem execução bem-sucedida da ferramenta "${check.requiredTool}".`,
        text:
          "Desculpe, ainda não concluí essa ação no sistema. " +
          "Para garantir que nada fique incorreto na agenda, pode confirmar qual ação e horário você deseja?",
      };
    }
  }

  return {
    blocked: false,
    text: assistantText,
  };
}
