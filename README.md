# Mini Agente de Agendamento com LLM — Desafio Analu

Secretária virtual de agendamento médico para a clínica fictícia **Clínica Horizonte Saúde**, construída para o processo seletivo de *Software Engineer Intern* da [Analu](https://github.com/analu-hq/jobs).

> **Regra arquitetural central:** a LLM conversa, entende a intenção e propõe. **Quem calcula disponibilidade, aplica guardrails, trava conflitos e grava no banco é o backend determinístico + PostgreSQL.**

---

## Problema e objetivo

Construir um chatbot que "parece" agendar consultas é simples; difícil é garantir em produção que ele:

- **nunca grave horários inválidos** fora do expediente, durante o almoço, no passado ou em conflito com outro paciente;
- **bloqueie afirmações de ação concluída** (como "marquei!") quando a ferramenta correspondente não executou com sucesso;
- **nunca efetive agendamentos, remarcações ou cancelamentos** sem consentimento explícito do paciente em dois turnos;
- **respeite privacidade** (o paciente só vê, remarca e cancela as próprias consultas);
- **aplique uma camada determinística pré-LLM** que bloqueia perguntas clínicas detectadas (remédios, dosagens, diagnósticos ou exames) sem responder clinicamente, e **transfira para um humano** quando o assunto foge do escopo, ficando em silêncio até a equipe devolver a conversa.

Todos os dados do projeto são **100% fictícios** (LGPD).

---

## Arquitetura

```mermaid
flowchart TD
    PatientCLI["Paciente (CLI)"] --> Agent["AgentService (AI SDK + Guardrails no Código)"]
    PatientHTTP["Paciente (HTTP API)"] --> Hono["API Hono (4 rotas + Zod)"]
    Hono --> Agent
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
2. **Aprovação humana obrigatória em 2 turnos para TODAS as escritas na agenda ([src/services/booking.service.ts](src/services/booking.service.ts) e [src/ai/tools.ts](src/ai/tools.ts)):**
   - **Agendar:** `propor_agendamento` cria apenas uma reserva temporária (`status = 'held'`, TTL 5 min, `created_in_turn`); `marcar_consulta` só confirma em **turno posterior** após resposta explícita (`isExplicitConfirmation`), com `idempotency_key` gerada no servidor.
   - **Remarcar e Cancelar:** na 1ª chamada, `remarcar_consulta` / `cancelar_consulta` executam validação somente leitura (`previewReschedule` / `previewCancellation`), registram a proposta em `conversations.pending_action_json` e retornam `requiresConfirmation: true` **sem alterar `appointments`**. O `UPDATE` real só acontece no turno seguinte após `"sim"` explícito do paciente.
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

- **Uso real (`LLM_PROVIDER=google`, modelo padrão `gemini-3.5-flash-lite`):** escolhido pelo equilíbrio entre qualidade de *tool calling* em português e custo por conversa — além de oferecer camada gratuita no Google AI Studio para avaliação rápida; a latência medida no eval foi alta nas conversas com múltiplos *tool calls* e permanece um ponto de otimização.
- **Modo offline e testes (`LLM_PROVIDER=mock`):** no servidor/CLI, fornece um mock simples para rodar sem chave de API; já a suíte de testes (`tests/`) e o eval offline (`eval/`) usam mocks roteirizados (`MockLanguageModelV4`) para validar ferramentas, guardrails e transações no PostgreSQL de forma determinística — o que acelera o feedback, mas não substitui a avaliação com modelo real.

---

## Ferramentas do agente (7 tools)

| Ferramenta | Papel |
|---|---|
| `listar_horarios` | Consulta horários livres reais de um profissional num período (`startDate`..`endDate`, até 7 dias) |
| `propor_agendamento` | Cria reserva temporária (`hold` de 5 min) e devolve resumo para confirmação explícita |
| `marcar_consulta` | Confirma definitivamente o `hold` após "sim" explícito, com `idempotency_key` |
| `listar_minhas_consultas` | Lista consultas futuras confirmadas apenas do paciente da conversa |
| `remarcar_consulta` | Prepara a remarcação sem alterar o banco e, após confirmação explícita em outro turno, move a consulta atomicamente (preservando a original em caso de conflito) |
| `cancelar_consulta` | Prepara o cancelamento sem alterar o banco e, após confirmação explícita em outro turno, cancela a consulta e libera o horário |
| `transferir_para_humano` | Transfere a conversa para a equipe com motivo e resumo e silencia o agente |

---

## Como rodar localmente

### Pré-requisitos
- [Bun](https://bun.sh/) 1.2+
- PostgreSQL 16 (via **Docker Compose** ou serviço gerenciado como **Neon**)

### 1. Instalar dependências e configurar ambiente

```bash
bun install --frozen-lockfile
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

O seed cria a **Clínica Horizonte Saúde** (fictícia), 2 profissionais (**Dra. Camila Nogueira** — Clínica Geral; **Dr. Rafael Tavares** — Dermatologia), ambos com buffer de 10 min entre consultas, 2 serviços (**Consulta Padrão** 30 min; **Consulta Completa** 50 min) e expediente seg–sex `08:00–12:00` e `13:00–18:00` (almoço `12:00–13:00`, sábado/domingo fechado).

### 3. Conversar no terminal (CLI) ou subir a API HTTP

```bash
# Interface interativa de conversa no terminal (com /devolver, /nova e /sair)
bun run chat

# Ou subir a API HTTP Hono na porta 3000
bun run dev
```

---

## Como rodar os testes e o eval

> **Pré-requisito:** os testes de integração (`tests/booking.integration.test.ts`, `tests/agent.test.ts`, `tests/http.test.ts`) e a suíte de eval (`bun run eval`) exigem o PostgreSQL acessível pela `DATABASE_URL` configurada no `.env` (ex.: após `docker compose up -d`). Apenas os testes unitários puros (`tests/availability.test.ts` e `tests/guardrails.test.ts`) rodam sem banco.

```bash
# Checagem estrita de tipos
bun run typecheck

# Suíte completa (43 testes: domínio puro, guardrails, integração/concorrência no Postgres, agente mock e rotas HTTP)
bun run test

# Suíte de eval com 16 conversas roteirizadas (modo offline determinístico)
bun run eval

# Eval contra o Gemini real (requer GOOGLE_GENERATIVE_AI_API_KEY no .env)
bun run eval --mode=google
```

### Cobertura verificada
- **8 testes unitários de disponibilidade** ([tests/availability.test.ts](tests/availability.test.ts)): expediente, almoço, fim de semana, passado, 30 vs. 50 min, buffer antes/depois, hold ativo vs. expirado, cancelado e período multi-dia.
- **8 testes unitários de guardrails** ([tests/guardrails.test.ts](tests/guardrails.test.ts)): detecção clínica com e sem acento (sem falso positivo), validação de confirmação explícita em código, extração de horários e anti-alucinação (inclusive quando a tool apenas pediu confirmação).
- **11 testes de integração e concorrência real no PostgreSQL** ([tests/booking.integration.test.ts](tests/booking.integration.test.ts)): 2 requisições simultâneas (`Promise.all`), retry idempotente, rejeição de reuso de chave de idempotência em outra reserva, guardrail de 2 turnos, hold expirado, cancelamento, remarcação para ocupado preservando original, isolamento entre pacientes, grade de slots (rejeita `09:17`), bloqueio de sobreposição do mesmo paciente entre médicos diferentes e bloqueio de cancelar/remarcar consulta passada.
- **12 testes do agente com `MockLanguageModelV4`** ([tests/agent.test.ts](tests/agent.test.ts)): fluxo 2 turnos para agendar, cancelar e remarcar, recusa sem "sim", recusa de `marcar_consulta` no código sem confirmação explícita, bloqueio de alucinação, rejeição de sábado, bloqueio clínico pré-LLM, silenciamento pós-transferência até `/resume`, isolamento de paciente, troca de horário no hold (`13:00 → 13:30`) sem auto-conflito e listagem sem falso positivo.
- **4 testes da API Hono** ([tests/http.test.ts](tests/http.test.ts)): healthcheck, validação Zod (`400`) e fluxo HTTP completo.
- **16 conversas roteirizadas no eval** ([eval/scenarios.ts](eval/scenarios.ts)): **16/16 (100%)** no modo determinístico, cobrindo todos os exemplos do enunciado da Analu + casos de borda.

---

## Custo aproximado por conversa e latência

Medições reais coletadas executando a suíte de **16 conversas** (`bun run eval --mode=google`) contra **`gemini-3.5-flash-lite`** (preço de referência: US\$ 0,30 / 1M tokens de entrada e US\$ 2,50 / 1M tokens de saída) + PostgreSQL remoto no Neon (São Paulo):

| Métrica | Modo real (`--mode=google`, `gemini-3.5-flash-lite`) | Modo offline (`--mode=mock`) |
|---|---|---|
| Taxa de aprovação | **16/16 (100%)** | **16/16 (100%)** |
| Latência média por conversa *(soma dos turnos)* | **9,76 s** *(490–584 ms nos bloqueios clínicos pré-LLM)* | **2,01 s** |
| Latência p95 por conversa | **24,51 s** *(conversas multi-turno com múltiplos tool calls)* | **5,26 s** |
| Tokens totais (16 conversas) | **146.035 in / 3.262 out** | *(tokens fictícios do mock)* |
| Custo total estimado (16 conversas) | **US\$ 0,05197** | *(não aplicável — simulação offline)* |
| Custo médio estimado por conversa | **US\$ 0,003248** *(~US\$ 0,00325 / conversa)* | *(não aplicável — simulação offline)* |

- **Observação de engenharia:** as perguntas clínicas detectadas (`05` e `06`) são interceptadas antes da chamada à LLM, sem custo de tokens de modelo e respondendo em **~500 ms**. Já as conversas multi-turno com múltiplos *tool calls* concentraram a maior parte da latência e dos tokens de entrada.
- Para reproduzir os números na sua chave do Gemini, basta rodar `bun run eval --mode=google`.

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

### 4. Cancelamento em 2 turnos liberando horário
> **Paciente:** Preciso cancelar minha consulta marcada.  
> **Analu:** *(chama `listar_minhas_consultas` e `cancelar_consulta` em modo preview, preparando o cancelamento sem alterar a agenda)* Encontrei sua consulta em **23/12/2026 às 09:00** com a **Dra. Camila Nogueira** (Consulta Padrão). Posso cancelar?  
> **Paciente:** Sim.  
> **Analu:** *(chama `cancelar_consulta` novamente após a confirmação explícita, validando `patientPhone` da sessão)* Pronto! Sua consulta foi cancelada e o horário já foi liberado na agenda.

---

## Decisões e trade-offs

- **Múltiplos blocos em `working_hours` em vez de colunas de almoço:** modelar `08:00–12:00` e `13:00–18:00` simplifica o motor de disponibilidade e suporta múltiplas pausas ou dias fechados (sem linhas) sem `NULL`s extras.
- **`blocked_ends_at` na constraint `EXCLUDE USING gist`:** em vez de validar buffer só na aplicação, o próprio PostgreSQL protege `[starts_at, ends_at + buffer_min)`. Trade-off: exige `btree_gist` (nativo no Postgres 16) e expiração explícita de holds vencidos dentro da transação antes de checar conflito (pois `NOW()` não é `IMMUTABLE` em predicados parciais).
- **4 rotas Hono essenciais em vez de CRUD REST amplo:** toda lógica de agendamento vive desacoplada em `src/domain/` e `src/services/`, consumida pelas tools e testes; a API HTTP expõe apenas o necessário para o canal de conversa, mantendo o código enxuto e fácil de ler.
- **Migration SQL única sem `drizzle-kit` snapshots:** como `btree_gist` e `EXCLUDE USING gist` exigem SQL explícito, manter um único `drizzle/0000_initial.sql` idempotente + `src/db/migrate.ts` elimina arquivos JSON de snapshot e reduz complexidade operacional.
- **Guardrail clínico por regex determinístico:** reduz o risco de orientação clínica indevida e evita custo de LLM nos casos clínicos detectados deterministicamente. Trade-off: expressões muito incomuns ou com erros graves de digitação podem passar para o system prompt (que mantém segunda camada de defesa).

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
