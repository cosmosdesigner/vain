# Runtime · integração com o Relay (M12)

Mapeamento de integração do kit Relay para o milestone M12 do [roadmap do runtime](vain-agent-runtime-roadmap.md). O Relay é um **consumidor** de um runtime de agentes, não um fornecedor: executa OpenCode através do adaptador `@relay/m0` e trata o resultado como dados. Este documento descreve as fronteiras de execução, ferramentas, dados, estados e aprovações do Relay, a decisão de stack e isolamento, o contrato estreito disponível para integração e a possibilidade de teste local seguro. Nada aqui é uma dependência do Vain; o contrato é do Vain e o Relay adapta-se a ele.

**Leitura obrigatória antes de concluir:** secções do [roadmap](vain-agent-runtime-roadmap.md) (M12), o [contrato do engine](src/runtime/engine-contract.md) e o [contrato de orquestração](src/host/orchestration-contract.ts).

## 1. Modelo de execução do Relay

O Relay corre num único processo por instalação: `apps/local` (Node 24 + Hono) serve o build e `/api` na mesma origem local, escuta exclusivamente em loopback (`127.0.0.1:4317` para o perfil `local`; outros perfis usam porta derivada do hash do perfil). O serviço sobrevive ao fechar de uma tab e mantém execuções ativas até ser encerrado; ao sair com execuções ativas, apresenta a lista e pede uma escolha explícita.

A execução de código é delegada a um **runtime de agentes externo** (OpenCode), acedido por contrato `AgentRuntime`. O Relay não implementa o seu próprio loop de modelo; orquestra sessões OpenCode, captura os seus eventos e resultados, e valida o diff antes de aceitar.

### Caminho de uma execução

1. **Validar** input, revisão, modo de autonomia e permissões. A UI envia IDs; o servidor resolve diretórios e comandos.
2. **Transação SQLite de escrita**: carregar as tarefas do perfil, chamar `plan()` (cálculo puro do próximo lote elegível), reservar worktrees e criar runs em `starting`. Reservas em arranque são tratadas como ocupadas.
3. **Fora da transação**: preparar o worktree, validar o modelo e iniciar a sessão única. Persistir o identificador antes do primeiro pedido. Se o processo cair durante o arranque, reconciliar antes de tentar outra vez.
4. **Capturar** eventos, pedidos de autorização e resultados. Uma sessão suspensa mantém o worktree. Libertar capacidade apenas quando a execução parou efetivamente.
5. **Concluir** com evidências, incluindo diff, comandos, códigos de saída e SHA. Falhas e bloqueios só impedem dependentes.
6. **No arranque** reconciliar processos, sessões, locks e HEAD. Marcar `interrupted` quando a posse é incerta. Exigir revisão antes de repetir efeitos externos. Nunca remover um worktree com alterações pendentes automaticamente.

### Worktrees e leases

Cada tarefa recebe um worktree Git canónico por feature/repo, com reserva de escrita exclusiva. O índice único `writer` sobre `job(tree)` nas estados `starting|running|paused|interrupted` impede dois writers no mesmo worktree. O branch é `relay/<featureId>`. Um worktree **não isola código**: o processo local tem os privilégios do utilizador, por isso o Relay limita ambiente, acesso a segredos e saídas de rede com políticas do SO e desativa previews de código não confiável quando não há isolamento adequado.

### Diretórios temporários por feature

Cada execução de agente cria um diretório de runtime temporário sob a pasta do perfil (`mkdtempSync` de `runtime-*` em `~/.relay/<perfil>/`), removido no fim (`rmSync` recursivo). O modelo só é aceite se for um modelo Ollama local sem prefixo de provider e com suporte a ferramentas.

## 2. Ferramentas

O OpenCode expõe as ferramentas ao agente (`read`, `edit`, etc.); o Relay não define ferramentas próprias, mas controla o acesso através de permissões. O prompt do adaptador instrui explicitamente: "Use read and edit."

As permissões são configuradas por padrão de negação:
- **Negar por omissão**: `{ permission: 'edit', pattern: '*', action: 'deny' }`.
- **Se gravável**: permitir edições na pasta autorizada (`folder + '/*'`).
- **Negar sempre**: `.git`, `.git/*`, `*/.git/*` e serviços irmãos (para impedir acesso indirecto a outros serviços).

Os comandos Git (com `--no-optional-locks`, `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_TERMINAL_PROMPT=0`, timeout de 8 s e buffer de 16 MiB) são executados pela função `git()` do próprio Relay (catalog.ts), não como ferramentas do agente. Não há shell genérica nem comandos arbitrários por HTTP.

A validação de impacto (`verify`) é independente, só de leitura, e recebe a resposta candidata, os recursos e os eventos observados. Uma verificação negativa impede o estado `completed`. Sem verificador, a ausência de `verification` distingue uma resposta não verificada.

**Regra de ouro:** aprovar o efeito, não apenas o plano. Aprovar a criação de um agente não aprova automaticamente ferramentas, escritas, processos nem envio de contexto para cloud. Manter local-only e comportamento fail-closed onde aplicável.

## 3. Dados

O Relay usa SQLite com Drizzle, migrações versionadas (`001-local.sql` a `012-profile.sql`) e chaves estrangeiras, em modo de bloqueio `EXCLUSIVE`. Guardar o mínimo necessário; usar o armazenamento protegido do SO para credenciais. A configuração partilhável inclui nomes lógicos e exclui caminhos locais, conversas e tokens.

### Tabelas principais

| Domínio | Tabelas |
|---|---|
| Instalação e sessão | `installation`, `session` |
| Workspace e projeto | `workspace`, `project`, `connection`, `repository`, `project_repo`, `service` |
| Feature e plano | `feature`, `feature_project`, `plan_revision`, `plan_message`, `plan_file`, `plan_approval` |
| Execução | `job`, `checkout`, `task_export`, `agent_model`, `agent_session`, `agent_event`, `private_message`, `approved_job` |
| Sincronização | `sync_target`, `remote_ref`, `outbox`, `sync_log`, `sync_map`, `knowledge` (FTS5) |
| Contexto e âmbito | `context_selection`, `scope_review` |
| Design e revisão | `design_target`, `review_result`, `review_images`, `review_session`, `review_approval`, `review_correction`, `feature_design` |
| Entrega e extensão | `delivery_proposal`, `delivery_receipt`, `extension`, `extension_grant`, `metric`, `profile_backup` |

### Contratos (zod)

Os contratos de entrada e saída são validados em runtime com IDs opacos, datas UTC, revisão inteira e erros tipificados. Os schemas principais (`packages/contracts/index.ts`) definem `snapshot`, `policy`, `preferences`, `command`, `request`, `agentAction`, `workRequest`, `contextRequest`, `planAction`, `reviewAction`, `deliveryAction`, `extensionRequest` e `profileRestore`. A autonomia é `Manual | Assisted | Auto`; a concorrência é um inteiro entre 1 e 5.

## 4. Estados

### Estados de job

`pending | running | paused | blocked | failed | done` (mais `starting` e `interrupted` internos, usados na recuperação após queda).

### Estados de evento de agente

`running | answered | error | interrupted | validated | stopped`.

### Estágios de sincronização

`Pending | In progress | Needs attention | Ready for validation | Done`.

### Autonomia

`Manual | Assisted | Auto`, definida por preferência do utilizador ou por política da organização (`~/.relay/<perfil>/policy.json`). A política pode fixar autonomia, concorrência e modelos permitidos, e revogar alterações que a contrariem.

## 5. Aprovações

A cadeia de aprovação do Relay associa a revisão, o hash do âmbito, os serviços `Modify`, os caminhos, as refs, os contratos e as operações autorizadas ao utilizador. A instrução "implementa" só é válida quando inequívoca e associada à versão apresentada. Repetir o pedido não duplica runs. Aprovar Build não autoriza publicação.

### Mecanismo

- **Hash de revisão**: `p.approval.hash === a.hash` — a aprovação só é aceite se o hash do âmbito corresponder à revisão apresentada.
- **Tabela `approved_job`**: liga feature, revisão, serviço e job; só jobs com entrada nesta tabela são elegíveis para execução.
- **`If-Match`**: cada mutação de plano exige a revisão atual; conflito devolve 409 com diferenças.
- **Política da organização**: `~/.relay/<perfil>/policy.json` pode fixar `autonomy`, `concurrency`, `allowAnalysis` e `allowedModels`. A política tem precedência sobre a preferência do utilizador.

### Limites da aprovação

- A aprovação de Build não autoriza publicação.
- Um alargamento de âmbito exige nova decisão; o trabalho independente mantém a sessão original.
- Em Review, pedir uma correção cria uma tarefa ligada à evidência. Corrigir dentro do âmbito em Build ou propor revisão em Plan. Invalidar apenas provas dependentes, conservar histórico e validar o conjunto antes da entrega.

## 6. Decisão de stack e isolamento

A decisão entre execução **embebida** ou **noutro processo** baseia-se na stack e nos requisitos reais de isolamento.

### Stack

O Vain e o Relay partilham a mesma stack: TypeScript, Node.js, SQLite. O Vain já expõe um runtime headless (`createEngine` em `src/runtime/engine.ts`) e um orquestrador (`createOrchestrator` em `src/runtime/orchestrator.ts`), ambos sem TTY, Git ou workspace obrigatórios. O Relay integra este runtime como um adaptador `AgentRuntime`, tal como faz com o OpenCode SDK.

### Isolamento

O Relay impõe:
- **Diretórios temporários por feature** sob a pasta do perfil.
- **Worktrees Git por feature/repo** com reserva de escrita exclusiva.
- **Padrões de permissão** que negam `.git` e serviços irmãos por omissão.
- **Modelos locais apenas**: rejeita `/cloud/i` no ID do modelo, exige suporte a ferramentas via `checkModel`.

A decisão de stack e isolamento é, portanto, **embebida**: o runtime do Vain corre dentro do processo do Relay, tal como o SDK OpenCode. Não há isolamento adicional entre o runtime e o host; o host (Relay) é responsável por aplicar políticas, limites e verificação.

## 7. Contrato estreito

O contrato estreito disponível para integração é a API do runtime do Vain, exposta através de `src/runtime/v1.ts`:

### Engine

```ts
const engine = createEngine({ model, tools, policy, verify, journal, hooks });
const turn = engine.run({ objective, resources, onEvent });
const result = await turn.result;
```

- `run` e `resume` devolvem imediatamente `sessionId`, `turnId`, `cancel()` e `result`.
- O host fornece ferramentas de confiança com schema JSON, permissões e efeito (`read`, `write`, `external`). `read` não pode produzir um efeito externo.
- Sem política, só leituras sem permissões são autorizadas automaticamente. Uma aprovação diz respeito à chamada e à definição exatas.
- `verify` é independente, só de leitura e recebe a resposta candidata, os recursos e os eventos observados.
- `journal` guarda objetivos, recursos, decisões, efeitos e resultados. Por omissão é memória local.

### Orchestrator

```ts
const orchestrator = createOrchestrator({ consumerId, routing, modelFor, verify, ... });
const run = orchestrator.run({ objective, acceptance, mode });
```

- `run` e `resume` devolvem `runId`, `result`, `cancel()`.
- O orquestrador decide entre execução direta e delegação, pede esclarecimento quando falta uma decisão essencial e valida um plano com subtarefas, dependências e critérios de aceitação.
- Cada consumidor mantém sessões, contexto e políticas separados. Um requisito exclusivo de Relay fica no seu adaptador ou nas suas ferramentas, não no núcleo.

## 8. Possibilidade de teste local seguro

O Relay usa fixtures e repositórios temporários para testes, sem exigir serviços externos nem dados privados:

- **`RELAY_WORK_JSON`** — adaptador JSON de só leitura para testes de trabalho.
- **`RELAY_KANEO_*`** — testes live de Kaneo, ignorados sem configuração.
- **`RELAY_CHROMIUM` / `M0_CHROMIUM`** — executável Chromium do Playwright para testes de browser.
- **`RELAY_PENPOT_*`** — adaptador Penpot, ignorado sem instalação configurada.

Portanto, **sim**, é possível testar localmente com segurança usando fixtures e repositórios temporários, sem exigir serviços externos nem dados privados. Os testes de serviço não ligam porta; os de browser ligam uma porta local que o ambiente de sandbox pode bloquear (`EPERM` no `listen` de `127.0.0.1`).

## 9. Toolchain (pnpm 10.11.0)

**Evidência:** pnpm 10.11.0 **não está disponível offline**.

- O pnpm instalado globalmente é **12.29.0** (`~/.nvm/versions/node/v24.22.1/lib/node_modules/pnpm`).
- `~/.npm/_cacache` contém apenas os metadados do packument (`pnpm.json`, 1,9 MB, que menciona a string de versão "10.11.0") e o tarball `pnpm-12.29.0.tgz` — **nenhum tarball 10.11.0 existe em disco** (`find ~ -name "*pnpm-10.11.0*"` → nada).
- O store do pnpm (`~/Library/pnpm/store/v10`, `v11`) contém apenas dependências de projeto, não o binário do pnpm.

O CI do Vain fixa 10.11.0 através de instalação de rede (`npm install --global --ignore-scripts --no-audit --no-fund pnpm@10.11.0` em `.github/workflows/quality.yml`). O `package.json` do Vain declara `"packageManager": "pnpm@10.x"`. Qualquer uso de 10.11.0 requer download de rede, não permitido neste ambiente.

## 10. Limites deste mapeamento

Este documento é uma **proposta de integração**, não um compromisso de entrega. Os detalhes concretos da integração (API exacta, adaptação de contratos, limites de concorrência) ficam sujeitos à validação com o consumidor de referência e com o próprio Relay, tal como estabelecido no roadmap M12. Nenhuma alteração no código do Vain ou do Relay é autorizada por este documento; é apenas um mapeamento de fronteiras.