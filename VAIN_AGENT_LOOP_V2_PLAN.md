# Vain Agent Loop v2 — Plano de desenvolvimento

## 1. Visão do produto

O objetivo é transformar o Vain num agente de programação capaz de trabalhar autonomamente em tarefas complexas, mantendo a segurança, previsibilidade e eficiência necessárias para utilização diária, especialmente com modelos locais.

O Vain deve conseguir investigar, implementar, testar, identificar erros, corrigir e verificar novamente sem exigir intervenção constante do utilizador.

Inspiração:

- **OpenCode:** gestão de agentes, conclusão controlada e experiência interativa.
- **Pi:** simplicidade do ciclo de execução, continuidade, recuperação de erros e gestão de contexto.
- **Vain:** isolamento, controlo de permissões, execução local, histórico persistente e independência de fornecedores.

Não se pretende copiar integralmente nenhuma destas arquiteturas. O Vain já tem componentes importantes que devem ser preservados.

---

## 2. Diagnóstico da arquitetura atual

| Componente | Estado atual | Prioridade |
|---|---|---|
| Agent loop | Limites rígidos de execução | 🔴 P0 |
| Timeout | 180 segundos para todo o turno | 🔴 P0 |
| Recuperação de ferramentas | Demasiado restritiva em determinadas falhas | 🔴 P0 |
| Deteção de ciclos | Centrada em falhas repetidas | 🔴 P0 |
| Finalização de tarefas | Pode terminar sem resposta útil | 🔴 P0 |
| Gestão de contexto | Compactação factual já implementada | 🟠 P1 |
| Execução de ferramentas | Sequencial | 🟠 P1 |
| Recuperação de providers | Necessita de política uniforme | 🟠 P1 |
| Continuação de tarefas | Apenas turnos ainda ativos | 🟠 P1 |
| Observabilidade | Métricas parciais existentes | 🟠 P1 |
| Orientação em tempo real | Fila de pedidos existente | 🟡 P2 |
| Experiência TUI | Necessita de comunicar melhor o progresso | 🟡 P2 |
| Avaliação com modelos reais | Necessita de cobertura específica | 🔴 P0 |

### O que preservar

- SQLite e histórico persistente.
- Sistema de eventos.
- Sandbox de comandos.
- Perfis `work` e `personal`.
- Aprovações de operações.
- Proteção contra escritas concorrentes.
- Verificação de alterações através de hashes.
- Recuperação de operações com resultado desconhecido.
- Compatibilidade com Ollama, Splash, llama-server e OpenAI.
- Arquitetura de add-ons.
- Compactação factual independente do provider.

**Não reescrever o Vain de raiz.** A evolução deve ser incremental, com compatibilidade e testes em cada etapa.

---

## 3. Arquitetura proposta

```text
                    USER
                      │
                      ▼
             ┌─────────────────┐
             │    Vain TUI     │
             └────────┬────────┘
                      │
                      ▼
             ┌─────────────────┐
             │ Session Manager │
             └────────┬────────┘
                      │
                      ▼
       ┌──────────────────────────────┐
       │       Agent Loop v2          │
       │                              │
       │  Execution Budget            │
       │  Progress Detection          │
       │  Recovery Policy             │
       │  Context Management          │
       │  Completion Policy           │
       └──────────────┬───────────────┘
                      │
          ┌───────────┴───────────┐
          ▼                       ▼
  ┌────────────────┐     ┌─────────────────┐
  │ Model Provider │     │ Tool Scheduler  │
  │                │     │                 │
  │ Ollama         │     │ Read / Search   │
  │ Splash         │     │ Write / Patch   │
  │ llama-server   │     │ Run / Add-ons   │
  │ OpenAI         │     └────────┬────────┘
  └────────────────┘              │
                                  ▼
                         ┌─────────────────┐
                         │ Security Policy │
                         │ Approvals       │
                         │ Sandbox         │
                         └─────────────────┘

        Todas as operações relevantes
                      │
                      ▼
           ┌─────────────────────┐
           │ Event Journal       │
           │ SQLite              │
           │ Metrics             │
           └─────────────────────┘
```

O `coding-turn.ts` continua a coordenar o ciclo. As responsabilidades que começarem a crescer são extraídas gradualmente para módulos especializados, evitando criar um novo framework interno.

---

## 4. Fase 0 — Baseline e diagnóstico

**Prioridade:** P0  
**Estimativa:** 1–2 dias

Antes de alterar o comportamento, medir o problema.

### 0.1. Instrumentação do ciclo

Registar, por turno:

- Tempo total.
- Tempo ativo.
- Tempo à espera de aprovação.
- Tempo à espera do primeiro token.
- Tempo de inferência.
- Tempo de execução das ferramentas.
- Número de rondas.
- Número de chamadas de ferramentas.
- Leituras repetidas.
- Ferramentas falhadas.
- Recuperações efetuadas.
- Tokens utilizados, quando reportados.
- Compactações efetuadas.
- Motivo de conclusão.

Não guardar conteúdo adicional de ficheiros, credenciais ou prompts nas métricas.

### 0.2. Diagnóstico através da TUI

Expandir `/summary` e `/details`.

Exemplo:

```text
Turn diagnostics
─────────────────────────────────────

Model                 Qwen4
Provider              Splash

Duration              3m 00s
Model inference       2m 41s
Tool execution        12s
Approval waiting      7s

Model rounds          18 / 32
Tool calls            23 / 32
Repeated reads        8
Recovered failures    1

Stopped because       Time budget
Last operation        Model inference
```

### 0.3. Bateria de avaliação

Criar cenários reproduzíveis:

| ID | Cenário |
|---|---|
| E01 | Ler e explicar um ficheiro |
| E02 | Localizar uma função num projeto |
| E03 | Corrigir um erro num ficheiro |
| E04 | Refatorizar vários ficheiros |
| E05 | Executar testes e corrigir falhas |
| E06 | Recuperar de um caminho inexistente |
| E07 | Recuperar de argumentos inválidos |
| E08 | Investigar uma falha de sandbox |
| E09 | Detetar leituras repetidas |
| E10 | Executar uma tarefa superior a três minutos |
| E11 | Recuperar de uma interrupção |
| E12 | Trabalhar com contexto reduzido |
| E13 | Cancelar uma operação demorada |
| E14 | Respeitar uma operação recusada |
| E15 | Preservar alterações locais existentes |

Utilizar inicialmente o `scripted-provider` para avaliações determinísticas e, posteriormente, modelos reais com autorização.

### Ficheiros envolvidos

```text
src/core/coding-turn.ts
src/host/daily-application.ts
src/terminal/transcript.ts
src/terminal/conversation.ts

tests/evals/
tests/coding-loop.test.mjs
```

### Critérios de aceitação

- [ ] Identificar onde foi gasto o tempo de cada turno.
- [ ] Distinguir inferência, ferramentas e aprovação.
- [ ] Identificar operações repetidas.
- [ ] Produzir baseline antes das alterações comportamentais.
- [ ] Não introduzir pedidos adicionais ao modelo.
- [ ] Não persistir dados sensíveis nas métricas.

---

## 5. Fase 1 — Execution Budget v2

**Prioridade:** P0  
**Estimativa:** 2–3 dias

### 1.1. Separar os diferentes limites

Atualmente:

```typescript
interface TurnBudget {
  modelRounds: number;
  toolCalls: number;
  timeoutMs: number;
  repeatFailures: number;
}
```

Proposta de evolução:

```typescript
interface ExecutionBudget {
  modelRounds: number;
  toolCalls: number;

  maxActiveMs: number;
  providerIdleMs: number;
  toolTimeoutMs: number;
  commandTimeoutMs: number;

  repeatFailures: number;
  maxStagnantRounds: number;
}
```

Os nomes são propostas para discussão durante a implementação, não interfaces já existentes.

### 1.2. Novos valores iniciais propostos

| Configuração | Atual | Proposta |
|---|---:|---:|
| Rondas | 16 | 64 |
| Chamadas de ferramentas | 32 | 128 |
| Tempo total | 180 s | 30 min de trabalho ativo |
| Inatividade do provider | Não separada no ciclo | 300 s |
| Ferramenta genérica | Não uniforme | 60 s |
| Comando | Dependente da implementação | 120 s |
| Falhas idênticas | 2 | 2 |
| Rondas sem progresso | Não existe | 4 |

Os valores devem ser calibrados após a fase de avaliação, não assumidos como definitivos. Os limites mais restritivos impostos por ferramentas, add-ons e políticas de segurança continuam a prevalecer.

### 1.3. Relógio de execução

Novo ficheiro proposto: `src/core/execution-budget.ts`.

Responsabilidades:

- Medir tempo ativo com relógio monotónico.
- Suspender a contabilização durante aprovações humanas.
- Aplicar limites independentes.
- Distinguir cancelamento de timeout.
- Libertar temporizadores e listeners no final.
- Manter o orçamento consumido durante recuperação de sessões.
- Permitir testes com relógio controlado.

Estados:

```text
START
  │
  ▼
ACTIVE ───────────────► COMPLETED
  │
  ├──► WAITING_APPROVAL
  │           │
  │           └──► ACTIVE
  │
  ├──► IDLE_TIMEOUT
  ├──► ACTIVE_BUDGET_EXHAUSTED
  └──► CANCELLED
```

### 1.4. Timeout de inatividade

O temporizador do provider deve ser renovado quando existe atividade válida de transporte ou inferência, incluindo eventos de streaming relevantes. Não deve ser renovado por eventos artificiais da interface.

É particularmente importante para modelos locais que podem demorar algum tempo até produzirem o primeiro token.

### 1.5. Compatibilidade de configuração

Continuar a aceitar:

```json
{
  "turnBudget": {
    "modelRounds": 32,
    "timeoutMs": 180000
  }
}
```

Regras propostas:

- Configurações antigas continuam válidas.
- Um `timeoutMs` definido explicitamente mantém a semântica anterior.
- Novas configurações podem utilizar os limites separados.
- Não modificar automaticamente configurações pessoais.
- Sessões anteriores mantêm os limites registados no seu início.
- Validar conflitos entre propriedades antigas e novas.

Atualizar o schema de `daily-config.ts`, que atualmente limita `timeoutMs` a 900 000 ms.

### Testes obrigatórios

- [ ] Uma execução produtiva pode ultrapassar 180 segundos.
- [ ] Provider sem atividade termina no limite configurado.
- [ ] Aprovação humana não consome tempo ativo na nova política.
- [ ] Streaming contínuo não provoca timeout de inatividade.
- [ ] Streaming infinito continua limitado pelo orçamento absoluto.
- [ ] Cancelamento permanece imediato.
- [ ] Retomar uma sessão não reinicia indevidamente o orçamento.
- [ ] Configurações antigas continuam funcionais.

---

## 6. Fase 2 — Graceful Completion

**Prioridade:** P0  
**Estimativa:** 1–2 dias

Inspirada no mecanismo de última ronda do OpenCode.

### 2.1. Problema atual

O Vain pode executar várias operações e terminar com `blocked · model_round_budget`, sem apresentar uma conclusão útil.

### 2.2. Novo comportamento

Reservar capacidade para produzir uma resposta final:

```text
Ronda 1–62
  └── Execução normal

Ronda 63
  └── Aviso de aproximação ao limite

Ronda 64
  └── Ferramentas desativadas
      Resposta final obrigatória
```

Aplicar o mesmo princípio quando o orçamento de ferramentas estiver esgotado ou existir aproximação previsível ao limite de tempo ativo. A última ronda deve respeitar as autorizações de envio ao provider.

### 2.3. Instrução final proposta

```text
You are approaching the execution limit.

Do not request additional tools.

Summarize:
- What you investigated.
- What you changed.
- What you verified.
- What remains incomplete.
- What prevented completion.
- The recommended next action.

Never claim that an operation succeeded unless its
result confirms it.
```

### 2.4. Resposta de emergência local

Se o provider não responder, o limite absoluto expirar ou não houver contexto suficiente, gerar um resumo factual através dos eventos existentes. Não depender de uma última inferência para comunicar o estado da tarefa.

```text
Investigation incomplete

Inspected files
  ✓ workspace-command.ts
  ✓ coding-turn.ts
  ✓ tool-recovery.ts

Changes
  No files modified

Verification
  Not executed

Reason
  Provider stopped responding.
```

### 2.5. Estados de conclusão

Evoluir gradualmente, sem quebrar imediatamente o contrato público existente:

| Estado semântico | Significado |
|---|---|
| `completed` | Execução concluída |
| `partial` | Existe progresso útil, mas incompleto |
| `paused` | Aguarda decisão ou continuação |
| `blocked` | Existe um impedimento real |
| `cancelled` | Interrupção pelo utilizador |
| `failed` | Erro técnico irrecuperável |

Inicialmente, estes estados podem existir como classificação adicional na apresentação e no resumo, preservando os estados atuais do SDK e do journal.

### Critérios de aceitação

- [ ] O utilizador recebe sempre um resumo factual quando possível.
- [ ] A ronda final não executa ferramentas.
- [ ] Não ultrapassa os limites configurados.
- [ ] Não apresenta trabalho parcial como concluído.
- [ ] Não apresenta testes não executados como aprovados.
- [ ] Uma falha do provider não impede o resumo local.
- [ ] Não são efetuadas inferências adicionais após cancelamento.

---

## 7. Fase 3 — Intelligent Tool Recovery

**Prioridade:** P0  
**Estimativa:** 2–3 dias

Pretende resolver bloqueios como `unresolved_tool_failures`.

### 3.1. Classificar falhas

| Falha | Classificação proposta | Ação |
|---|---|---|
| Ficheiro inexistente durante pesquisa | Exploratória | Tentar alternativa |
| Pesquisa sem resultados | Resultado válido | Continuar |
| Argumentos inválidos | Recuperável | Informar como corrigir |
| Comando inexistente | Recuperável ou bloqueante conforme objetivo | Procurar alternativa |
| Erro temporário do provider | Transitória | Retry limitado |
| Testes falhados | Verificação pendente | Corrigir e repetir |
| Hash de ficheiro desatualizado | Conflito | Voltar a ler antes de editar |
| Escrita com resultado desconhecido | Crítica | Reconciliar antes de continuar |
| Permissão recusada | Política | Respeitar a decisão |
| Sandbox indisponível | Segurança | Não executar sem isolamento |

### 3.2. Modelo de recuperação

```typescript
type FailureCategory =
  | "exploratory"
  | "recoverable"
  | "transient"
  | "verification"
  | "conflict"
  | "security"
  | "unknown_effect";
```

Evoluir `src/core/tool-recovery.ts`. A classificação deve basear-se no código de erro, operação e evidência disponível, não apenas no texto produzido pelo modelo.

### 3.3. Exemplo

Uma leitura exploratória falhada não deve impedir automaticamente a conclusão se o agente encontrou e validou o ficheiro correto por outro caminho. A falha continua registada. Se o pedido depender especificamente daquele ficheiro, a ausência continua relevante.

### 3.4. Proteções

- Uma escrita desconhecida nunca é considerada bem-sucedida sem reconciliação.
- Um teste falhado não é considerado aprovado porque outro comando funcionou.
- Uma ferramenta recusada não pode ser contornada com outra ferramenta equivalente.
- Uma operação com efeitos externos não é repetida automaticamente.
- Uma falha de segurança não pode ser apagada pelo modelo.

### Critérios de aceitação

- [ ] Falhas exploratórias não bloqueiam tarefas independentes concluídas.
- [ ] Falhas de verificação permanecem visíveis.
- [ ] Operações críticas continuam protegidas.
- [ ] Histórico preserva todas as falhas.
- [ ] O comportamento é consistente após `/resume`.
- [ ] Não existem regressões nos testes de recuperação atuais.

---

## 8. Fase 4 — Progress Detection e Anti-Loop

**Prioridade:** P0  
**Estimativa:** 2–3 dias

Aumentar o limite para 64 rondas sem detetar ciclos apenas permitiria ao modelo repetir o mesmo erro durante mais tempo.

### 4.1. Novo módulo

`src/core/progress-tracker.ts`

Manter informação limitada ao turno atual:

```typescript
interface OperationObservation {
  tool: string;
  inputFingerprint: string;
  outputFingerprint: string;
  round: number;
  successful: boolean;
  workspaceRevision: number;
}
```

Os fingerprints servem apenas para comparação de operações, sem duplicar conteúdo de ficheiros nas métricas.

### 4.2. O que constitui progresso

| Operação | Progresso |
|---|---|
| Ler um ficheiro novo | Sim |
| Ler diferentes linhas do mesmo ficheiro | Sim |
| Repetir uma leitura igual sem alterações | Não |
| Ler um ficheiro depois de o modificar | Sim |
| Alterar um ficheiro | Sim |
| Executar testes depois de uma correção | Sim |
| Repetir o mesmo teste sem alterações | Geralmente não |
| Obter um resultado diferente numa pesquisa | Sim |
| Alterar argumentos sem obter informação | Não necessariamente |

### 4.3. Padrões a detetar

- Repetição simples: `read A`, `read A`, `read A`.
- Ciclo alternado: `read A`, `search B`, repetido.
- Ciclo de falhas: o mesmo comando inválido várias vezes.
- Exploração improdutiva: repetição da mesma pesquisa e dos mesmos resultados.

### 4.4. Recuperação progressiva

| Deteção | Ação proposta |
|---|---|
| Primeira repetição | Registar |
| Repetições consecutivas sem novidade | Enviar orientação ao modelo |
| Persistência do mesmo padrão | Solicitar estratégia alternativa |
| Quatro rondas sem progresso após avaliação | Preparar conclusão parcial ou pedir orientação |

Exemplo de orientação interna:

```text
You have already inspected this exact file range.
The content has not changed.

Use the evidence already collected. Choose a different
operation, make the required change, or explain what
information is still missing.
```

Não bloquear automaticamente uma leitura apenas por apresentar o mesmo caminho. O intervalo, o conteúdo e as alterações intermédias são relevantes.

### Critérios de aceitação

- [ ] Detetar repetições idênticas.
- [ ] Detetar ciclos alternados.
- [ ] Não confundir paginação com repetição.
- [ ] Não impedir releituras após alterações.
- [ ] Não suprimir verificações legítimas.
- [ ] Limitar memória utilizada pelo tracker.
- [ ] Não depender do modelo para reconhecer o ciclo.
- [ ] Evitar ciclos de recuperação infinitos.

---

## 9. Fase 5 — Gestão inteligente de contexto

**Prioridade:** P1  
**Estimativa:** 2–3 dias

O Vain já possui compactação factual em `src/core/session-context.ts`. Melhorar o mecanismo existente, sem o substituir por resumos gerados pelo modelo em todas as rondas.

### 5.1. Organização do contexto

```text
┌────────────────────────────────────┐
│ System instructions               │
├────────────────────────────────────┤
│ User objective                    │
├────────────────────────────────────┤
│ Security and workspace rules      │
├────────────────────────────────────┤
│ Relevant accumulated facts        │
├────────────────────────────────────┤
│ Current changes                   │
├────────────────────────────────────┤
│ Pending verification and errors   │
├────────────────────────────────────┤
│ Recent conversation               │
├────────────────────────────────────┤
│ Reserved output capacity          │
└────────────────────────────────────┘
```

### 5.2. Estratégia de compactação

- Preservar instruções originais do utilizador.
- Preservar alterações efetuadas.
- Preservar verificações pendentes.
- Preservar falhas críticas.
- Compactar resultados antigos e redundantes.
- Evitar reenviar integralmente o mesmo conteúdo várias vezes.
- Manter pares de chamadas e resultados consistentes.
- Assinalar explicitamente conteúdo omitido.
- Exigir nova leitura antes de editar conteúdo que já não esteja disponível integralmente.

### 5.3. Otimização para modelos locais

Testar contextos de 8K e 16K. Contextos maiores só quando o modelo e a memória o permitirem; 16K é a referência inicial para desenvolvimento local.

Não aumentar automaticamente o contexto do modelo nem alterar configurações do Ollama.

### 5.4. Resultados excessivos

Apresentar resumos úteis de resultados grandes, mantendo o resultado completo acessível localmente quando o armazenamento já o suporta. Não obrigar o modelo a processar output irrelevante.

### Critérios de aceitação

- [ ] Reduzir tokens redundantes.
- [ ] Preservar o objetivo original.
- [ ] Preservar erros por resolver.
- [ ] Preservar integridade de chamadas e resultados.
- [ ] Nunca editar com conteúdo omitido ou desatualizado.
- [ ] Manter compatibilidade entre providers.
- [ ] Não efetuar inferências adicionais para compactação por defeito.

---

## 10. Fase 6 — Provider Resilience

**Prioridade:** P1  
**Estimativa:** 2 dias

### 6.1. Novo módulo

`src/core/provider-retry.ts`

### 6.2. Política proposta

| Erro | Retry automático |
|---|---|
| HTTP 429 | Sim, respeitando `Retry-After` |
| HTTP 502 | Sim |
| HTTP 503 | Sim |
| HTTP 504 | Sim |
| Falha de ligação transitória | Sim |
| Inatividade antes de produzir resposta | Limitado |
| HTTP 401 | Não |
| HTTP 403 | Não |
| Configuração inválida | Não |
| Contexto excedido | Tentar compactação segura |
| Cancelamento do utilizador | Não |
| Resposta parcialmente processada | Não repetir cegamente |

### 6.3. Backoff

Valores iniciais propostos:

```text
Attempt 1    imediato
Retry 1      ~2 segundos
Retry 2      ~4 segundos
Retry 3      ~8 segundos
```

Adicionar variação temporal, respeitar os limites do turno e manter os retries numa única camada. Não alterar automaticamente para um provider remoto sem autorização, especialmente no perfil `work`.

### Critérios de aceitação

- [ ] Recuperar de falhas transitórias simuladas.
- [ ] Não repetir ferramentas já executadas.
- [ ] Não duplicar respostas ou efeitos.
- [ ] Respeitar cancelamento durante backoff.
- [ ] Respeitar orçamento total.
- [ ] Não mudar silenciosamente de provider.
- [ ] Não repetir pedidos recusados ou inválidos.

---

## 11. Fase 7 — Tool Scheduler

**Prioridade:** P1  
**Estimativa:** 2–3 dias

Atualmente, as ferramentas são executadas sequencialmente, mesmo quando várias leituras são independentes.

### 7.1. Novo módulo

`src/core/tool-scheduler.ts`

### 7.2. Política de concorrência

| Ferramenta | Execução proposta |
|---|---|
| `read` | Paralela quando independente |
| `search` | Paralela quando independente |
| `write` | Sequencial |
| `patch` | Sequencial |
| `run` | Sequencial inicialmente |
| Add-ons | Sequencial por defeito |
| Operações com aprovação | Coordenadas individualmente |

Concorrência inicial proposta: máximo de quatro operações de leitura.

### 7.3. Barreiras de execução

```text
read A ──┐
read B ──┼──► patch A ──► run tests
read C ──┘
```

Uma ferramenta que altera o workspace estabelece uma barreira.

Preservar ordem lógica dos resultados, `callId`, aprovações, escrita consistente no journal, recuperação, cancelamento e limites de memória. Reutilizar `src/core/call-order.ts`.

### Critérios de aceitação

- [ ] Leituras independentes podem executar simultaneamente.
- [ ] Escritas não entram em corrida.
- [ ] Comandos permanecem sequenciais inicialmente.
- [ ] A ordem lógica dos resultados é determinística.
- [ ] Uma operação recusada nunca é executada.
- [ ] Recuperação não duplica efeitos.
- [ ] Existe configuração para regressar à execução sequencial.

---

## 12. Fase 8 — Continuação e recuperação de tarefas

**Prioridade:** P1  
**Estimativa:** 2–3 dias

Atualmente, `resumeTurn` rejeita um turno cujo último evento seja `complete`. Assim, um turno concluído tecnicamente como `blocked · time_budget` não é necessariamente retomável através de `/resume`.

### 8.1. `/resume`

Retoma um turno tecnicamente interrompido ou à espera de decisão. Preserva as garantias atuais.

### 8.2. `/continue`

Novo comando para continuar uma tarefa cuja execução anterior terminou de forma parcial. Cria um novo turno associado ao anterior e preserva objetivo, evidências, alterações, testes, trabalho pendente e motivo da interrupção.

Não altera retroativamente o turno anterior.

### 8.3. Continuação com outro modelo

O utilizador pode selecionar outro modelo através de `/models` e depois usar `/continue`. O novo modelo recebe o contexto factual necessário, respeitando as políticas de transferência de informação entre providers.

### 8.4. Proteções

- Não repetir automaticamente comandos com efeitos desconhecidos.
- Não reutilizar aprovações fora do respetivo âmbito.
- Voltar a validar ficheiros que possam ter sido alterados externamente.
- Nunca enviar contexto local para a cloud sem autorização.
- Não continuar indefinidamente sem intervenção humana.

### Critérios de aceitação

- [ ] `/resume` mantém compatibilidade.
- [ ] `/continue` funciona depois de um orçamento esgotado.
- [ ] O novo turno referencia o anterior.
- [ ] Não existem efeitos duplicados.
- [ ] Mudanças de modelo respeitam permissões.
- [ ] Histórico anterior permanece imutável.
- [ ] O utilizador pode abandonar a tarefa.

---

## 13. Fase 9 — Steering em tempo real

**Prioridade:** P2  
**Estimativa:** 2 dias

Atualmente, o Vain tem uma fila de pedidos. A proposta é também permitir orientar uma tarefa em curso.

### 9.1. Ações

| Ação | Comportamento |
|---|---|
| Enter durante execução | Adicionar à fila, preservando comportamento atual |
| `/steer mensagem` | Orientar a tarefa atual |
| Esc | Interromper operação |
| `/go` | Continuar fila pausada |
| `/drop` | Remover pedido da fila |
| `/continue` | Continuar tarefa incompleta |

Validar atalhos adicionais contra os existentes.

### 9.2. Exemplo

```text
/steer Não alteres a sandbox. Analisa apenas o tratamento do stderr.
```

O agente recebe a orientação antes da próxima inferência segura, sem iniciar uma nova tarefa.

### 9.3. Segurança

Uma orientação não deve alterar uma aprovação retroativamente, modificar uma operação já autorizada, executar uma ferramenta diretamente, ultrapassar políticas ou ser interpretada como output de uma ferramenta.

Se uma autorização pendente se tornar incompatível com a nova orientação, deve ser reavaliada antes da execução.

### Critérios de aceitação

- [ ] Enviar orientação durante uma investigação.
- [ ] Aplicar orientação na ronda seguinte.
- [ ] Preservar ordem das mensagens.
- [ ] Distinguir steering de follow-up.
- [ ] Persistir orientações relevantes no histórico.
- [ ] Não interferir com a segurança das aprovações.

---

## 14. Fase 10 — Vain Signal: experiência de execução

**Prioridade:** P2  
**Estimativa:** 2–3 dias

Preservar a identidade visual atual e expandi-la para comunicar o que o agente está realmente a fazer.

### 10.1. Estado normal

```text
●─ vain / vain · personal

  › Corrige o problema da sandbox do Git

  ◌ Investigating

  ├─ ✓ search  libxcrun
  ├─ ✓ read    workspace-command.ts
  ├─ ✓ read    coding-turn.ts
  └─ ◌ model   Analysing results…

  3 operations · 4 rounds · 42s

╭─ Enter queue · /steer guide · Esc interrupt ───
›  █
╰─ working · Qwen4 · Splash
```

### 10.2. Operações demoradas

Mostrar provider, ronda atual, tempo de espera e duração total.

### 10.3. Recuperação automática

```text
! Repeated inspection detected

↳ Reusing existing evidence
↳ Requesting a different strategy
```

### 10.4. Trabalho parcial

```text
◐ Investigation incomplete

✓ Located sandbox restriction
✓ Identified affected runtime
○ Correction not applied
○ Tests not executed

/continue    /models    /details
```

### 10.5. Conclusão

Apresentar alterações e verificações com base em eventos reais. Nunca confiar apenas nas afirmações do modelo.

### 10.6. Apresentação de erros de ferramentas

Corrigir a visualização de `/tools`, para que comandos compridos não escondam estado, código de saída ou erro. Distinguir `stderr` de falha: alguns comandos escrevem validamente nesse canal.

O problema específico da sandbox Xcode e de pipelines deve continuar a ser uma correção independente.

---

## 15. Estrutura de ficheiros proposta

```text
src/
├── core/
│   ├── coding-turn.ts          # Coordenação principal
│   ├── execution-budget.ts     # Novo
│   ├── progress-tracker.ts     # Novo
│   ├── completion-policy.ts    # Novo
│   ├── provider-retry.ts       # Novo
│   ├── tool-scheduler.ts       # Novo
│   ├── tool-recovery.ts        # Evoluir
│   ├── session-context.ts      # Evoluir
│   ├── call-order.ts           # Reutilizar
│   └── routing.ts              # Preservar
├── host/
│   ├── coding-application.ts
│   ├── daily-application.ts
│   ├── daily-config.ts
│   └── workspace-command.ts
├── providers/
│   ├── internal-types.ts
│   ├── ollama-provider.ts
│   ├── splash-provider.ts
│   ├── llama-server-provider.ts
│   └── openai-login.ts
└── terminal/
    ├── conversation.ts
    ├── interface.tsx
    ├── transcript.ts
    ├── activity.ts
    ├── actions.ts
    └── theme.ts
```

Testes adicionais propostos:

```text
tests/
├── execution-budget.test.mjs
├── progress-tracker.test.mjs
├── completion-policy.test.mjs
├── provider-retry.test.mjs
├── tool-scheduler.test.mjs
├── continuation.test.mjs
├── steering.test.mjs
├── coding-loop.test.mjs
├── tool-recovery.test.mjs
├── sessions.test.mjs
├── terminal-replay.py
└── evals/
```

Criar apenas os módulos cuja responsabilidade justifique a separação durante a implementação.

---

## 16. Configuração futura proposta

Esta configuração ainda não é suportada; é uma proposta de contrato futuro:

```json
{
  "turnBudget": {
    "modelRounds": 64,
    "toolCalls": 128,
    "maxActiveMs": 1800000,
    "providerIdleMs": 300000,
    "toolTimeoutMs": 60000,
    "commandTimeoutMs": 120000,
    "repeatFailures": 2,
    "maxStagnantRounds": 4
  },
  "execution": {
    "parallelReads": 4,
    "gracefulCompletion": true,
    "progressDetection": true
  },
  "retry": {
    "enabled": true,
    "maxRetries": 3,
    "baseDelayMs": 2000,
    "maxDelayMs": 60000
  }
}
```

A maioria dos utilizadores não deverá precisar de definir estas propriedades. O Vain deve funcionar bem com os valores por defeito.

---

## 17. Estratégia de testes

### 17.1. Testes unitários

Cobrir relógios e orçamentos, classificação de falhas, deteção de ciclos, recuperação de providers, decisões de conclusão, concorrência, compactação e cancelamento.

Os testes devem importar e exercitar o código-fonte real ou artefactos compilados pelo projeto. Não criar uma segunda implementação manual para fazer os testes passar.

### 17.2. Testes de integração

Utilizar o provider scripted e fixtures para validar:

```text
User request
    ↓
Model call
    ↓
Tool execution
    ↓
Failure
    ↓
Recovery
    ↓
Verification
    ↓
Final response
```

Incluir encerramento inesperado e recuperação SQLite.

### 17.3. Testes PTY

Alargar o replay existente para validar progresso, tempos, recuperação, aprovações, cancelamento, steering, continuação, redimensionamento, preservação do texto escrito e fila.

### 17.4. Testes com modelos reais

| Provider | Objetivo |
|---|---|
| Scripted | Correção lógica e regressões |
| Splash / Qwen4 | Experiência real atualmente utilizada |
| Ollama | Compatibilidade com inferência local |
| llama-server | Compatibilidade de streaming e ferramentas |
| OpenAI | Compatibilidade remota, mediante autorização |

Separar testes determinísticos de avaliações de qualidade. Executar sem modelos locais grandes em paralelo e sem transmitir código privado desnecessariamente.

---

## 18. Indicadores de sucesso

Objetivos futuros de qualidade, não resultados já obtidos:

| Indicador | Objetivo |
|---|---:|
| Cenários determinísticos críticos | 100% |
| Tarefas reais simples concluídas | ≥ 95% |
| Tarefas reais multif ficheiro concluídas | ≥ 85% |
| Redução de leituras redundantes | ≥ 60% |
| Interrupções pelo antigo limite de 180 s em tarefas produtivas com novos defaults | 0 |
| Conclusões sem resumo útil quando existem eventos disponíveis | 0 |
| Escritas duplicadas após recuperação | 0 |
| Operações sem autorização | 0 |
| Falsas declarações de testes aprovados | 0 nos cenários avaliados |
| Caracteres perdidos na TUI | 0 |
| Arranque TUI p95 | < 250 ms |
| Latência de escrita p95 | < 50 ms |

Objetivos dependentes do modelo devem ser medidos com a mesma versão, configuração, conjunto de tarefas e número de repetições.

A baseline anterior da TUI foi de aproximadamente 174 ms de arranque p95 e 20 ms de latência de escrita p95.

---

## 19. Roadmap de implementação

### Milestone 1 — Reliability

| Tarefa | Prioridade | Estimativa |
|---|---|---:|
| Baseline e diagnóstico | P0 | 1–2 dias |
| Execution Budget v2 | P0 | 2–3 dias |
| Graceful Completion | P0 | 1–2 dias |
| Intelligent Tool Recovery | P0 | 2–3 dias |
| Progress Detection | P0 | 2–3 dias |

**Total estimado: 8–13 dias.**

Resultado esperado: o Vain consegue trabalhar durante mais tempo, recuperar de falhas normais, identificar ciclos e comunicar trabalho incompleto.

### Milestone 2 — Efficiency

| Tarefa | Prioridade | Estimativa |
|---|---|---:|
| Context Management | P1 | 2–3 dias |
| Provider Resilience | P1 | 2 dias |
| Tool Scheduler | P1 | 2–3 dias |
| Continuação e recuperação | P1 | 2–3 dias |

**Total estimado: 8–11 dias.**

Resultado esperado: tarefas mais eficientes e possibilidade de continuar investigações sem começar do zero.

### Milestone 3 — Interactive Agent

| Tarefa | Prioridade | Estimativa |
|---|---|---:|
| Steering | P2 | 2 dias |
| Vain Signal: execução | P2 | 2–3 dias |
| Avaliações reais e calibração | P0 | 2–4 dias |
| Documentação e hardening | P1 | 1–2 dias |

**Total estimado: 7–11 dias.**

### Estimativa global

| Milestone | Esforço |
|---|---:|
| Reliability | 8–13 dias |
| Efficiency | 8–11 dias |
| Interactive Agent | 7–11 dias |
| **Total** | **23–35 dias** |

Estimativas indicativas de esforço de engenharia, incluindo testes e correções, não compromissos de calendário.

---

## 20. Estratégia de commits e revisão

Evitar uma alteração gigantesca que seja difícil de testar ou reverter.

Sequência proposta:

```text
01  test: establish agent execution reliability baseline
02  feat: add turn execution diagnostics
03  feat: introduce independent execution budgets
04  feat: add provider inactivity detection
05  feat: preserve execution budgets across recovery
06  feat: add graceful turn completion
07  feat: classify recoverable tool failures
08  feat: detect stagnant agent execution
09  feat: improve factual context compaction
10  feat: retry transient provider failures
11  feat: schedule independent read-only tools
12  feat: continue partially completed tasks
13  feat: support active turn steering
14  feat: improve terminal execution feedback
15  test: expand agent reliability evaluations
16  docs: document agent execution policies
```

Cada alteração deve ser individualmente verificável.

### Quality gates por incremento

Scripts atualmente existentes:

```bash
pnpm run typecheck
pnpm run build
pnpm test
pnpm run eval
git diff --check
```

Quando aplicável:

```bash
python3 tests/terminal-replay.py build/terminal/cli.js --launches 30
```

O projeto não apresenta atualmente um script `lint` no `package.json`. Não inventar um gate de lint como se já existisse.

Cada milestone exige compilação, typecheck, testes obrigatórios, avaliações relevantes, replay PTY quando aplicável, revisão independente sem problemas bloqueantes, compatibilidade com configurações anteriores, ausência de regressões de segurança e documentação atualizada.

---

## 21. Riscos principais

| Risco | Mitigação |
|---|---|
| Agente executar indefinidamente | Orçamento absoluto e deteção de estagnação |
| Maior consumo de tokens | Compactação e deteção de redundância |
| Retry duplicar operações | Separar inferência de execução de ferramentas |
| Paralelismo provocar corrupção | Apenas leituras independentes inicialmente |
| Ignorar falhas relevantes | Classificação conservadora e evidência factual |
| Perder contexto importante | Checkpoints factuais e releitura obrigatória |
| Quebrar sessões antigas | Compatibilidade e testes de recuperação |
| Reduzir segurança | Manter sandbox, permissões e aprovações |
| Modelo local demasiado lento | Timeouts de inatividade e métricas separadas |
| Complexidade excessiva | Implementação incremental e módulos pequenos |

---

## 22. Fora do âmbito inicial

- Novos add-ons.
- Novos providers.
- Sistema multiagente autónomo.
- Delegação automática entre modelos.
- Memória vetorial.
- Indexação neural do projeto.
- Alteração integral da TUI.
- Migração de framework.
- Reescrita do armazenamento SQLite.
- Desativação ou flexibilização geral da sandbox.
- Alterações automáticas à configuração global.

Estas funcionalidades podem ser consideradas depois de o motor principal demonstrar fiabilidade.

---

## 23. Recomendação final

Organizar a evolução em três versões propostas:

```text
Vain 0.3.x — Estado atual
    │
    ▼
Vain 0.4.0 — Reliability
    Orçamentos inteligentes
    Recuperação de erros
    Anti-loop
    Conclusão controlada
    │
    ▼
Vain 0.5.0 — Efficiency
    Gestão de contexto
    Paralelismo seguro
    Provider retries
    Continuação
    │
    ▼
Vain 0.6.0 — Interactive Agent
    Steering
    Progresso em tempo real
    Experiência de recuperação
    Avaliações com modelos reais
```

Começar exclusivamente pelo Milestone 1. Antes de avançar para o seguinte, utilizar o próprio Vain para tentar resolver as tarefas que originaram os screenshots desta conversa.

Um dos testes de aceitação mais importantes será conseguir investigar e corrigir um problema real do seu próprio código, sem ciclos improdutivos, sem parar arbitrariamente ao fim de três minutos e sem esconder o trabalho por concluir.

---

## Estado e fecho do plano

As fases 0–9 já têm implementação e cobertura automatizada no repositório. As
interfaces e valores propostos neste documento não são o contrato atual; consultar
[a documentação da interface](daily-interface.md#continuing-partial-work).
Por exemplo, a concorrência é definida em `turnBudget.parallelReads`.

- **Reliability:** [a matriz offline](tests/evals/README.md) mapeia E01–E15 para
  avaliações e suites determinísticas. O caso de 210 s usa um relógio controlado;
  não demonstra uma tarefa real longa. A
  [baseline interativa emparelhada](acceptance-matrix.md) continua por registar.
- **Efficiency:** compactação, retries, leituras paralelas e continuação já
  existem. Falta medir contexto a 8K e 16K e comparar tarefas equivalentes
  antes de ajustar os valores por defeito.
- **Interactive Agent:** steering, tempos de execução, estado das ferramentas
  e cartões de conclusão já existem. A regressão visual deve ser verificada
  por replay PTY, separadamente das avaliações de qualidade.
- **Validação real:** seguir o [protocolo de calibração local](tests/evals/README.md#milestone-3-live-calibration)
  com autorização. Repetir uma tarefa longa e a reparação no perfil `work`; o
  [relatório de cutover](cutover-report.md) não regista uma reparação `work`
  bem-sucedida com um modelo real. Registar também a compatibilidade dos restantes
  providers previstos, respeitando as permissões de envio. Não considerar as
  metas da secção 18 atingidas sem medições comparáveis.

Nesta validação offline, `git diff --check`, `pnpm run typecheck` e
`pnpm run build` passaram; `pnpm test` registou 152 aprovações, zero falhas
e um skip dependente da plataforma; `pnpm run eval` passou 6/6. O replay
PTY com 30 arranques mediu 173,83 ms de arranque p95 e 22,61 ms de eco p95,
sem caracteres perdidos. A avaliação real não foi executada: o endpoint
local do Ollama em `127.0.0.1:11434` não estava acessível.
