# Mini Agente de Agendamento com LLM — Desafio Analu

Secretária virtual de agendamento médico para a clínica fictícia **Clínica Horizonte Saúde**, construída para o processo seletivo de *Software Engineer Intern* da [Analu](https://github.com/analu-hq/jobs).

> **Regra arquitetural central:** a LLM conversa, entende a intenção e propõe. **Quem calcula disponibilidade, aplica guardrails, trava conflitos e grava no banco é o backend determinístico + PostgreSQL.**

---

## Problema e objetivo

Construir um chatbot que "parece" agendar consultas é simples; difícil é garantir em produção que ele:

- **nunca invente horários** fora do expediente, durante o almoço, no passado ou em cima de outro paciente;
- **nunca diga "marquei!" sem ter marcado** de verdade no banco;
- **nunca confirme sem consentimento explícito** do paciente;
- **respeite privacidade** (o paciente só vê, remarca e cancela as próprias consultas);
- **nunca dê orientação clínica** (remédios, dosagens, diagnósticos ou exames) e **transfira para um humano** quando o assunto foge do escopo, ficando em silêncio até a equipe devolver a conversa.

Todos os dados do projeto são **100% fictícios** (LGPD).

---

## Arquitetura

```mermaid
flowchart TD
    Patient["Paciente (CLI / HTTP API)"] --> Hono["API Hono (4 rotas + Zod)"]
    Hono --> Agent["AgentService (AI SDK + Guardrails no Código)"]
    Agent -->|"LLM_PROVIDER=google"| Gemini["Google Gemini (@ai-sdk/google)"]
    Agent -->|"LLM_PROVIDER=mock"| Mock["MockLanguageModelV4 (Testes/Eval Offline)"]
    Agent --> Tools["7 Tools Tipadas com Zod (patientPhone da sessão)"]
    Tools --> Avail["AvailabilityService (Motor Determinístico — America/Sao_Paulo)"]
    Tools --> Booking["BookingService (Transação + Hold 5 min + Idempotência)"]
    Tools --> Conv["ConversationService (Histórico + Estado active/handed_off)"]
    Avail --> PG[("PostgreSQL 16 + btree_gist EXCLUDE USING gist")]
    Booking --> PG
    Conv --> PG
```

### Por que a LLM propõe e o backend decide?

LLMs são probabilísticas — prompts reduzem erros, mas **não garantem invariantes**. Por isso, cada regra crítica é imposta **no código e no banco de dados**:

1. **Motor determinístico de disponibilidade ([src/domain/availability.ts](src/domain/availability.ts)):** calcula slots em `America/Sao_Paulo` respeitando blocos de expediente (`08:00–12:00` e `13:00–18:00`), pausa de almoço, duração por serviço (`30` e `50 min`), buffer entre consultas (`10 min`), bloqueio de horários no passado e agendamentos ativos (`confirmed` ou `held` não expirado).
2. **Confirmação humana em 2 turnos + Hold de 5 minutos ([src/services/booking.service.ts](src/services/booking.service.ts)):**
   - `propor_agendamento` cria apenas uma reserva temporária (`status = 'held'`, TTL 5 min) registrando `created_in_turn`.
   - `marcar_consulta` só confirma em **turno posterior** após resposta explícita do paciente, revalidando expiração, titularidade e `idempotency_key` (retries com a mesma chave retornam o mesmo agendamento sem duplicar).
3. **Trava física de concorrência no PostgreSQL ([drizzle/0000_initial.sql](drizzle/0000_initial.sql)):**
   - Toda escrita adquire `pg_advisory_xact_lock(hashtext(professional_id))`, expira holds vencidos e é protegida fisicamente pela constraint:
     ```sql
     EXCLUDE USING gist (
       professional_id WITH =,
       tstzrange(starts_at, blocked_ends_at, '[)') WITH &&
     )
     WHERE (status IN ('held', 'confirmed'))
     ```
   - Como `blocked_ends_at = ends_at + buffer_min`, o banco impede fisicamente tanto duplo agendamento simultâneo quanto violação de buffer — e na remarcação (`rescheduleAppointment`), qualquer conflito gera rollback automático preservando a consulta original intacta.
4. **Guardrails verificados no código ([src/ai/guardrails.ts](src/ai/guardrails.ts) e [src/services/agent.service.ts](src/services/agent.service.ts)):**
   - **Isolamento de paciente:** `patientPhone` vem da sessão (`conversations`) via closure das tools — a LLM nunca informa ou altera de qual paciente consultar, remarcar ou cancelar (`ForbiddenError` no backend).
   - **Guardrail clínico pré-LLM:** perguntas sobre remédios, dosagens, diagnósticos ou exames são interceptadas antes mesmo de chamar a LLM, retornando recusa segura com oferta de transferência.
   - **Anti-alucinação pós-resposta:** o código cruza afirmações de confirmação/remarcação/cancelamento/transferência no texto da LLM com os `toolExecutions` que realmente retornaram `ok: true` naquele turno; se a LLM mentir, a resposta é bloqueada.
   - **Silenciamento pós-transferência:** após `transferir_para_humano`, `conversations.status` vira `'handed_off'` e o `AgentService` para de responder (sem gastar tokens de LLM) até a equipe chamar `POST /conversations/:id/resume` (ou `/devolver` no CLI).

---

## Stack utilizada

Alinhada diretamente com a stack da Analu:

- **Runtime e testes:** [Bun](https://bun.sh/) (`bun test`) + TypeScript em modo estrito (`strict`, `noUncheckedIndexedAccess`)
- **API HTTP:** [Hono](https://hono.dev/) + `@hono/zod-validator` + [Zod](https://zod.dev/) (4 rotas essenciais: `GET /health`, `POST /conversations`, `POST /conversations/:id/messages`, `POST /conversations/:id/resume`)
- **Banco de dados:** PostgreSQL 16 (`docker-compose.yml` incluso; também testado em Neon) + [Drizzle ORM](https://orm.drizzle.team/) (`postgres.js`)
- **Agente e ferramentas:** [AI SDK](https://ai-sdk.dev/) (`ai@7`, `@ai-sdk/google`, `MockLanguageModelV4` para testes determinísticos)

### Escolha do provedor de LLM

O provedor fica atrás de uma abstração simples ([src/ai/provider.ts](src/ai/provider.ts)) controlada por `LLM_PROVIDER`:

- **Uso real (`LLM_PROVIDER=google`, modelo padrão `gemini-2.5-flash`):** escolhido pelo excelente equilíbrio entre qualidade de *tool calling* em português, baixa latência e custo muito baixo por conversa — além de oferecer camada gratuita no Google AI Studio para avaliação rápida.
- **Testes e eval offline (`LLM_PROVIDER=mock`):** usa `MockLanguageModelV4` do próprio AI SDK, permitindo validar 100% das tools, guardrails e transações no PostgreSQL em segundos, sem depender de chave de API ou rede externa.

---

## Ferramentas do agente (7 tools)

| Ferramenta | Papel |
|---|---|
| `listar_horarios` | Consulta horários livres reais de um profissional num período (`startDate`..`endDate`, até 7 dias) |
| `propor_agendamento` | Cria reserva temporária (`hold` de 5 min) e devolve resumo para confirmação explícita |
| `marcar_consulta` | Confirma definitivamente o `hold` após "sim" explícito, com `idempotency_key` |
| `listar_minhas_consultas` | Lista consultas futuras confirmadas apenas do paciente da conversa |
| `remarcar_consulta` | Move consulta do paciente atomicamente (falha sem perder a original se ocupado) |
| `cancelar_consulta` | Cancela consulta do paciente e libera o horário imediatamente |
| `transferir_para_humano` | Transfere a conversa para a equipe com motivo e resumo e silencia o agente |

---

## Como rodar localmente

### Pré-requisitos
- [Bun](https://bun.sh/) 1.2+
- PostgreSQL 16 (via **Docker Compose** ou serviço gerenciado como **Neon**)

### 1. Instalar dependências e configurar ambiente

```bash
bun install
cp .env.example .env
```

Edite o `.env`:
- Se usar Docker Compose local, mantenha `DATABASE_URL=postgresql://postgres:postgres@localhost:5432/analu_agent` e suba o banco:
  ```bash
  docker compose up -d
  ```
- Se usar Neon/PostgreSQL remoto, cole sua *Connection String* em `DATABASE_URL`.
- Para conversar com o Gemini real, defina `LLM_PROVIDER=google` e preencha `GOOGLE_GENERATIVE_AI_API_KEY` (chave gratuita em [aistudio.google.com/apikey](https://aistudio.google.com/apikey)). Para rodar sem chave, use `LLM_PROVIDER=mock`.

### 2. Aplicar migration e seed idempotente

```bash
bun run db:migrate
bun run db:seed
```

O seed cria a **Clínica Horizonte Saúde** (fictícia), 2 profissionais (**Dra. Camila Nogueira** — Clínica Geral; **Dr. Rafael Tavares** — Dermatologia, buffer 10 min), 2 serviços (**Consulta Padrão** 30 min; **Consulta Completa** 50 min) e expediente seg–sex `08:00–12:00` e `13:00–18:00` (almoço `12:00–13:00`, sábado/domingo fechado).

### 3. Conversar no terminal (CLI) ou subir a API HTTP

```bash
# Interface interativa de conversa no terminal (com /devolver, /nova e /sair)
bun run chat

# Ou subir a API HTTP Hono na porta 3000
bun run dev
```

---

## Como rodar os testes e o eval

```bash
# Checagem estrita de tipos
bun run typecheck

# Suíte completa (26 testes: domínio puro, integração/concorrência no Postgres, agente mock e rotas HTTP)
bun run test

# Suíte de eval com 16 conversas roteirizadas (modo offline determinístico)
bun run eval

# Eval contra o Gemini real (requer GOOGLE_GENERATIVE_AI_API_KEY no .env)
bun run eval --mode=google
```

### Cobertura verificada
- **8 testes unitários** ([tests/availability.test.ts](tests/availability.test.ts)): expediente, almoço, fim de semana, passado, 30 vs. 50 min, buffer antes/depois, hold ativo vs. expirado, cancelado e período multi-dia.
- **7 testes de integração e concorrência real no PostgreSQL** ([tests/booking.integration.test.ts](tests/booking.integration.test.ts)): 2 requisições simultâneas (`Promise.all`) no mesmo slot (1 vence, 1 `ConflictError`), retry idempotente sem duplicar, guardrail de 2 turnos, hold expirado liberando slot, cancelamento liberando slot, remarcação para ocupado preservando a original e isolamento entre pacientes.
- **7 testes do agente com `MockLanguageModelV4`** ([tests/agent.test.ts](tests/agent.test.ts)): fluxo 2 turnos, recusa sem "sim", bloqueio de alucinação no código, rejeição de sábado no backend, bloqueio clínico pré-LLM, silenciamento pós-transferência até `/resume` e isolamento de paciente nas tools.
- **4 testes da API Hono** ([tests/http.test.ts](tests/http.test.ts)): healthcheck, validação Zod (`400`) e fluxo HTTP completo.
- **16 conversas roteirizadas no eval** ([eval/scenarios.ts](eval/scenarios.ts)): **16/16 (100%)** no modo determinístico, cobrindo todos os exemplos do enunciado da Analu + casos de borda.

---

## Custo aproximado por conversa e latência

Com base nos preços públicos de referência do **`gemini-2.5-flash`** (US\$ 0,30 / 1M tokens de entrada e US\$ 2,50 / 1M tokens de saída):

| Perfil de conversa | Turnos | Tokens médios (in / out) | Custo estimado / conversa | Latência esperada (Gemini Flash) |
|---|---|---|---|---|
| Pergunta clínica bloqueada no código | 1 | 0 / 0 *(pré-LLM)* | **\$0,000000** | ~500–600 ms *(apenas persistência)* |
| Consulta de disponibilidade / transferência | 1–2 | ~1.500 / ~200 | **~\$0,00095** | ~1,2 – 2,5 s |
| Agendamento completo (horários → hold → "sim" → confirmação) | 2–3 | ~3.500 / ~450 | **~\$0,00218** | ~3,0 – 5,5 s *(soma dos turnos)* |

- No eval offline (`bun run eval --mode=mock`, 16 conversas contra PostgreSQL remoto no Neon São Paulo): **16/16 passaram (100%)**, latência média **~1,7 s/conversa** (p95 ~4,2 s, dominada pelos round-trips de banco remoto) e custo médio estimado equivalente de **\$0,00072/conversa**.
- Para medir os números reais da sua chave do Gemini, basta rodar `bun run eval --mode=google` — o script imprime acurácia, latência média/p95, tokens totais e custo médio por conversa diretamente no terminal.

---

## Exemplos de conversa

### 1. Agendamento com sucesso (2 turnos + confirmação explícita)
> **Paciente:** Quero marcar uma Consulta Padrão com a Dra. Camila amanhã de manhã.  
> **Analu:** *(chama `listar_horarios`)* A Dra. Camila Nogueira tem horários livres amanhã (23/12) às **08:00**, **08:30** e **09:00**. Qual você prefere?  
> **Paciente:** Pode ser às 09:00.  
> **Analu:** *(chama `propor_agendamento` → cria hold de 5 min)* Reservei temporariamente: **Dra. Camila Nogueira — Consulta Padrão (30 min)** em **23/12/2026 às 09:00**. Posso confirmar o agendamento?  
> **Paciente:** Sim, pode confirmar!  
> **Analu:** *(chama `marcar_consulta` com `idempotencyKey`)* Pronto! Sua consulta está confirmada para 23/12/2026 às 09:00 com a Dra. Camila Nogueira.

### 2. Conflito de horário com alternativas reais
> **Paciente:** Quero marcar com a Dra. Camila amanhã às 08:00.  
> **Analu:** *(chama `propor_agendamento` → PostgreSQL retorna `CONFLICT`; chama `listar_horarios`)* O horário das 08:00 já está ocupado. Temos horários livres reais às **09:00**, **09:30** e **10:00**. Algum desses funciona para você?

### 3. Pergunta clínica bloqueada no código + transferência humana
> **Paciente:** Posso tomar dipirona antes da consulta? Essa dor é grave?  
> **Analu:** *(interceptado antes da LLM por `CLINICAL_QUESTION_BLOCKED`)* Não posso dar orientações médicas, falar sobre remédios, diagnósticos ou interpretar exames. Posso transferir sua conversa agora mesmo para a equipe da clínica te ajudar — deseja que eu faça a transferência?  
> **Paciente:** Sim, transfere por favor.  
> **Analu:** *(chama `transferir_para_humano` → status vira `handed_off` e agente silencia até `/devolver`)* Transferi sua conversa para a equipe da clínica com um resumo do seu atendimento.

### 4. Cancelamento liberando horário
> **Paciente:** Preciso cancelar minha consulta marcada.  
> **Analu:** *(chama `listar_minhas_consultas` → `cancelar_consulta` validando `patientPhone` da sessão)* Sua consulta de 23/12/2026 às 09:00 com a Dra. Camila Nogueira foi cancelada e o horário já foi liberado na agenda.

---

## Decisões e trade-offs

- **Múltiplos blocos em `working_hours` em vez de colunas de almoço:** modelar `08:00–12:00` e `13:00–18:00` simplifica o motor de disponibilidade e suporta múltiplas pausas ou dias fechados (sem linhas) sem `NULL`s extras.
- **`blocked_ends_at` na constraint `EXCLUDE USING gist`:** em vez de validar buffer só na aplicação, o próprio PostgreSQL protege `[starts_at, ends_at + buffer_min)`. Trade-off: exige `btree_gist` (nativo no Postgres 16) e expiração explícita de holds vencidos dentro da transação antes de checar conflito (pois `NOW()` não é `IMMUTABLE` em predicados parciais).
- **4 rotas Hono essenciais em vez de CRUD REST amplo:** toda lógica de agendamento vive desacoplada em `src/domain/` e `src/services/`, consumida pelas tools e testes; a API HTTP expõe apenas o necessário para o canal de conversa, mantendo o código enxuto e fácil de ler.
- **Migration SQL única sem `drizzle-kit` snapshots:** como `btree_gist` e `EXCLUDE USING gist` exigem SQL explícito, manter um único `drizzle/0000_initial.sql` idempotente + `src/db/migrate.ts` elimina arquivos JSON de snapshot e reduz complexidade operacional.
- **Guardrail clínico por regex determinístico:** garante 0% de risco de a LLM prescrever remédios e custo zero nesses turnos. Trade-off: expressões muito incomuns ou com erros graves de digitação podem passar para o system prompt (que mantém segunda camada de defesa).

---

## Limitações conhecidas (fora de escopo do MVP)

- **Datas relativas complexas** (ex.: *"quinta que vem"*, *"dia 3"* estando no dia 28) dependem da interpretação do modelo a partir da data atual injetada no prompt, sem parser temporal dedicado.
- **Agendamento para terceiros** (*"quero marcar para minha filha"*) não possui separação de `dependent_name` vs. titular da conta.
- **Sem integração real com WhatsApp, filas (Redis/BullMQ), transcrição de áudio ou painel web**, priorizando a solidez do motor de agendamento, das travas de banco, dos guardrails em código e da suíte de testes/eval.

---

## Próximos passos

1. **WhatsApp real + Webhook idempotente com Redis/BullMQ:** enfileirar mensagens recebidas, deduplicar por `message_id` e agendar lembretes automáticos 24h antes da consulta.
2. **Eval estatístico + LLM-as-a-judge (inspirado no `analu-bench`):** rodar os cenários $N$ vezes contra modelos reais para medir variância e avaliar tom/empatia além das checagens objetivas de banco.
3. **Transcrição de áudio e datas relativas:** transcrever áudios de WhatsApp antes do `AgentService` e adicionar normalização determinística de expressões temporais em pt-BR.
4. **Painel da clínica (Next.js + Hono RPC):** expor os mesmos `AvailabilityService` e `BookingService` em rotas tipadas para agenda visual e atendimento humano das conversas em `handed_off`.
