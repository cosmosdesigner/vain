# Vain — Roadmap do runtime e orquestrador de agentes

- **Estado:** proposta de evolução, não compromisso de entrega.
- **Base analisada:** Vain 0.3.0, commit `aeee3a6`.
- **Âmbito:** evoluir o Vain sem reescrever o agent loop nem interromper a sua utilização como harness diário. Este plano complementa o [roadmap de adoção diária](vain-daily-harness-roadmap.md) e o [plano do Agent Loop V2](VAIN_AGENT_LOOP_V2_PLAN.md).

## 1. Resultado pretendido

Uma aplicação entrega um objetivo, contexto, ferramentas e restrições ao Vain. O Vain decide se executa diretamente ou se decompõe e delega o trabalho. Quando precisa de delegar, procura um agente adequado e, se não o encontrar, pode criar uma definição temporária. Supervisiona a execução e devolve um resultado verificável ou explica o que ficou por concluir.

**O Vain não tem de trazer uma equipa. Tem de saber constituir, coordenar e supervisionar a equipa necessária.** O catálogo pode começar vazio. O utilizador ou uma aplicação podem fornecer definições de agentes; o orquestrador cria as que faltam, dentro da política autorizada. Um agente é uma definição declarativa — não código gerado para executar, nem um processo permanente por defeito.

```text
Vain TUI            Relay            Outras aplicações
    └─────────────────┴────────────────────┘
                      │
               Vain Runtime API
                      │
        Orchestrator · Registry · Agent Factory
                      │
       Agent Loop · Context · Policies · Recovery
                      │
       Providers · Tools · Storage · Verification
```

O Vain é responsável por planear, delegar, aplicar a política e registar o que aconteceu. Os consumidores fornecem objetivos, dados, ferramentas, regras de negócio, critérios de aceitação e uma interface para decisões humanas. **Programação é um conjunto de capacidades, não uma dependência do núcleo.** O Relay será um consumidor, não uma dependência nem a origem do contrato. O seu repositório não foi analisado; o mecanismo de integração ainda está por decidir.

## 2. Ponto de partida e risco

| O que existe | Como aproveitar |
|---|---|
| [`runCodingTurn`](src/core/coding-turn.ts) já executa turnos, recebe ferramentas, regista eventos e aplica orçamentos. | Reutilizar o ciclo; extrair apenas os pontos que ainda pressupõem `workspace`, patches ou comandos. |
| [`createCodingApplication`](src/host/coding-application.ts) compõe serviços, política e persistência; permite um turno ativo por instância. | Preservar o host de coding, criar uma entrada headless comum e começar com delegação sequencial. Não apresentar a exclusão atual como isolamento entre agentes. |
| [`routing.ts`](src/core/routing.ts) avalia capacidades, contexto e disponibilidade. | Preservar o encaminhamento determinístico. Separar compatibilidade de protocolo, evidência de tarefa e autorização. |
| [`sqlite-session-store.ts`](src/host/sqlite-session-store.ts), [sessões duráveis](durable-sessions.md) e [verificação de trabalho](src/core/work-verification.ts). | Manter os IDs e o significado das sessões atuais. Registar o plano e a relação entre tarefa e turnos para retoma da orquestração. |
| A CLI de conversação [exige TTY](src/terminal/cli.ts#L87); o [`@vain/sdk`](packages/sdk/package.json) é para extensões. | Não embutir a TUI nem obrigar a imports privados. Distinguir a futura API do runtime do SDK de add-ons. |

**Baseline da revisão de `aeee3a6`, não repetida para este documento:** build e typecheck passaram; 267 testes passaram e 1 teve skip esperado em macOS; evals determinísticos 6/6. No pacote extraído, arranque p95 de 175,46 ms em 30 amostras e eco do teclado p95 de 22,11 ms. O gate offline rejeitou o shim `.bin/tsc` no ambiente local (pnpm 12.29.0; CI fixa 10.11.0). O replay de release falhou duas vezes: esperava `cancelled · cancelled`, enquanto o detalhe mostrava `exit 255 · cancelled`. A reabertura e migração posteriores não foram atingidas nesse replay. Os resultados [históricos com Ollama real](cutover-report.md#live-ollama-04019-qwen359b) foram inconsistentes e a [comparação com OpenChamber](acceptance-matrix.md#paired-vain--openchamber-baseline-roadmap-82) continua sem amostras reais. Uma aprovação offline não prova eficácia do modelo.

## 3. Milestones e critérios de saída

**Caminho crítico: M0 → M1 → M2 → M3 → M4 → M5 → M6.** M5 entrega o primeiro orquestrador utilizável em piloto. M6 torna-o candidato a uma integração externa. M7–M10 só justificam expansão quando resolvem problemas medidos; não são pré-requisitos para ensaiar o Relay.

### M0 — Estabilizar e fixar a baseline

- **Entregar:** reproduzir o gate com as versões suportadas e resolver a incompatibilidade do shim, sem desativar validações. Distinguir no replay o resultado cancelado do comando, o estado do turno e a reabertura da sessão. Confirmar migração e restauro e clarificar permissões de escrita, sandbox e cloud.
- **Aceitação:** gate offline completo verde, incluindo o replay de release. Guardar a baseline de arranque, cancelamento e regressões. Repetir, num ambiente descartável e com modelo local autorizado, pesquisa, edição com teste e interrupção; registar falhas sem as confundir com problemas do harness.

### M1 — Executar sem terminal

- **Entregar:** introduzir uma API interna, sem Ink/React, que reutiliza o ciclo atual. Suportar execução, eventos, consulta de resultado, cancelamento, aprovação explícita e retoma do turno existente. Sem mecanismo de aprovação, devolver um estado acionável; nunca aprovar silenciosamente. Manter a TUI no mesmo motor e o fluxo atual disponível.
- **Aceitação:** um programa de teste executa sem TTY, recebe eventos, cancela, aprova ou rejeita e retoma trabalho interrompido. Os seis evals atuais e os replays da TUI mantêm o comportamento. Uma CLI `vain run` é opcional; não é condição para entregar a API.

### M2 — Provar independência de domínio

- **Entregar:** aceitar ferramentas, recursos e verificadores fornecidos pelo consumidor. Associar schema, permissões e efeitos às ferramentas, sem exigir workspace. Manter `read`, `search`, `patch` e `run` como capacidades do host de coding.
- **Aceitação:** um consumidor de referência analisa documentos sintéticos fornecidos em memória, sem Git, ferramentas de coding ou acesso ao filesystem como ferramenta da tarefa. Um verificador independente distingue um resultado correto de uma conclusão sem evidência. Os fluxos de coding continuam a passar.

### M3 — Definições e ciclo de vida de agentes

- **Entregar:** separar `AgentDefinition` (definição versionada), `AgentInstance` (contexto isolado) e `AgentExecution` (execução concreta). Permitir registo explícito pelo utilizador ou consumidor e execução direta. Uma definição contém instruções, capacidades, ferramentas permitidas, requisitos de modelo e limites; não concede permissões por si só.
- **Aceitação:** o runtime funciona com catálogo vazio; um utilizador e um programa conseguem fornecer definições. Execuções da mesma definição não partilham contexto implicitamente. A versão usada fica registada e uma edição posterior não muda o histórico. As definições persistentes sobrevivem ao reinício.

### M4 — Criar agentes conforme a necessidade

- **Entregar:** procurar uma definição elegível ou receber do modelo uma proposta estruturada. Validar schema, ferramentas, modelo e orçamento antes de instanciar. Implementar os modos `disabled`, `approval-required` e `automatic`. As definições dinâmicas são temporárias por omissão; persistência exige uma decisão explícita.
- **Aceitação:** com catálogo vazio é criado um agente válido; com um agente elegível demonstra-se reutilização. Ferramentas desconhecidas, destinos vedados, pedidos de privilégios superiores e excesso de agentes são recusados. O histórico mantém a definição usada, mesmo quando o agente deixa de estar disponível para novos trabalhos.

### M5 — Primeiro orquestrador utilizável

- **Entregar:** receber um objetivo, decidir entre execução direta e delegação, pedir esclarecimento quando falta uma decisão essencial e validar um plano com subtarefas, dependências e critérios de aceitação. Executar sequencialmente, reutilizar ou criar agentes e consolidar resultados. Expor na TUI, em modo experimental, pelo menos o plano, a tarefa ativa, os agentes escolhidos e o estado final.
- **Aceitação:** um pedido simples termina sem criar agentes. Um pedido composto, num catálogo vazio, cria agentes, delega pelo menos duas subtarefas dependentes e devolve evidência. Uma segunda execução demonstra reutilização de um agente registado. Planos inválidos, dependências cíclicas e subtarefas fora das restrições são rejeitados antes da execução.
- **Demonstração de produto:** analisar documentos fornecidos em memória e produzir um relatório com referências verificáveis. A aplicação só fornece objetivo, dados e ferramentas; não escolhe a equipa nem implementa um segundo loop.

### M6 — Supervisão, verificação e retoma da execução

- **Entregar:** distinguir resultados concluídos, parciais, bloqueados, falhados e cancelados. Validar evidências, limitar correções e replaneamento, e preservar o trabalho concluído. Persistir o plano, o estado das subtarefas, as aprovações e as referências aos turnos. Contabilizar no orçamento global o planeamento, os agentes e a verificação desde o início.
- **Aceitação:** um verificador falhado impede o estado `completed`; esgotar o orçamento devolve um resultado parcial explícito. Após reinício, o runtime não volta a executar subtarefas concluídas nem repete um efeito de resultado desconhecido. O cancelamento da execução impede o arranque de novas subtarefas. Retoma e aprovações são testadas sem TTY.

### M7 — Concorrência com limites

- **Entregar se houver ganho demonstrado:** paralelizar tarefas independentes e só de leitura primeiro. Manter efeitos de escrita serializados e, por omissão, uma inferência local simultânea. Não remover `exclusive()` sem validar isolamento e coordenação.
- **Aceitação:** tarefas dependentes não arrancam cedo, escritas conflituantes não correm em paralelo, o cancelamento é propagado e o orçamento global é respeitado. Comparar qualidade, tempo e consumo com a execução sequencial antes de aumentar concorrência.

### M8 — Contexto e memória

- **Entregar:** passar a cada agente só o objetivo, as restrições e as referências à evidência necessária. Separar contextos por consumidor e execução desde o primeiro piloto externo; aprofundar referências a artefactos, retenção e compactação apenas quando houver pressão de contexto medida.
- **Aceitação:** um agente não vê contexto privado de outro por omissão; não há acesso cruzado entre consumidores; compactar preserva decisões, evidência e falhas necessárias para continuar.

### M9 — Melhorar o encaminhamento com evidência

- **Entregar se fizer diferença:** ampliar o encaminhamento a capacidades de domínio e usar medições para escolher entre modelos elegíveis. Preservar pins, limites de contexto e consentimento para transferir dados. Não acrescentar uma chamada de routing a todos os pedidos.
- **Aceitação:** explicar a escolha do modelo; um destino inelegível nunca recebe contexto; o modo local-only funciona; uma falha não provoca transferência silenciosa para outro provider.

### M10 — Tornar a orquestração confortável na TUI

- **Entregar:** melhorar a navegação de plano, agentes, evidências, aprovações e consumo, sem complicar o percurso direto. Reutilizar os controlos existentes de sessão, retoma e cancelamento onde o significado for compatível.
- **Aceitação:** é possível perceber o que está a acontecer, intervir e retomar sem abrir logs. Metas propostas no ambiente de referência: arranque p95 abaixo de 300 ms e eco do teclado p95 abaixo de 50 ms.

### M11 — Contrato público do runtime

- **Entregar:** disponibilizar uma superfície mínima e versionada para executar, consumir eventos e resultados, decidir aprovações, cancelar e retomar. Documentar tipos, semântica de retoma e erros. `@vain/runtime` é uma opção de distribuição, não uma decisão já tomada. Usar um contrato experimental no piloto; estabilizar o contrato após feedback dos consumidores.
- **Aceitação:** um consumidor externo executa contra o pacote compilado, sem imports privados, TTY ou conhecimento dos protocolos dos providers. O `@vain/sdk` continua disponível para add-ons.

### M12 — Validar com Relay e um segundo domínio

- **Entregar:** analisar o Relay e mapear as fronteiras de execução, ferramentas, dados, estados e aprovações. Escolher execução embebida ou noutro processo com base na stack e nos requisitos reais de isolamento. Validar primeiro um fluxo estreito, inicialmente sequencial.
- **Aceitação:** TUI, consumidor de documentos e Relay usam o mesmo motor. O Relay não duplica o agent loop e não há imports nem condições específicas de Relay no Vain. Cada consumidor mantém sessões, contexto e políticas separados. Um requisito exclusivo de Relay fica no seu adaptador ou nas suas ferramentas, não no núcleo.

### M13 — Adoção como plataforma principal

- **Entregar:** validar instalação, upgrade, restauro e rollback, fechar regressões e estabilizar o contrato. Fazer um piloto de utilização diária e selecionar antecipadamente tarefas e repetições com modelos reais. Contar também tentativas falhadas.
- **Aceitação:** checks obrigatórios verdes; zero efeitos não autorizados, repetições automáticas de efeitos desconhecidos ou falsos sucessos na bateria acordada. Medir conclusão verificada à primeira, intervenções humanas, efeitos fora do âmbito e tempo até à verificação. **Metas propostas, a calibrar com a baseline:** ≥90% de sucesso na bateria real selecionada e 10 dias úteis de piloto sem bloqueios críticos antes de promover para 1.0.

## 4. Invariantes de execução

- **A autoridade é do host.** Um plano ou agente pode pedir acesso; não o pode conceder. Aplicar a interseção das políticas do consumidor, da tarefa e do agente no momento da operação, incluindo trabalho retomado.
- **Aprovar o efeito, não apenas o plano.** Aprovar a criação de um agente não aprova automaticamente ferramentas, escritas, processos nem envio de contexto para cloud. Manter local-only e comportamento fail-closed onde aplicáveis.
- **Orçamento global com sub-limites.** Limitar número de agentes, tempo, rondas, ferramentas e tentativas. Controlar tokens ou custo com as medições disponíveis, sem tratar estimativas ou valores ausentes como utilização real. Sem delegação recursiva no MVP.
- **O journal é fonte de evidência.** Ligar a tarefa às definições usadas, decisões, efeitos, verificações e estados finais. Distinguir mensagem do modelo, resultado observado da ferramenta e confirmação independente. Retoma não é garantia de execução exatamente uma vez.
- **O percurso simples mantém-se simples.** Não fazer descoberta de modelos, arrancar agentes ou criar orquestrações desnecessárias na abertura da TUI. A delegação tem de justificar o custo adicional.

## 5. Como executar o plano sem o transformar numa reescrita

1. **Primeira entrega:** M0, seguido de um consumidor headless mínimo a executar o ciclo atual. Não mover diretórios nem criar packages por antecipação.
2. **Primeiro resultado diferenciador:** M5, com uma demonstração de coding e outra de documentos, ambas com o mesmo motor e catálogo inicialmente vazio. Medir o custo da delegação contra a execução direta.
3. **Primeiro piloto externo:** após M6, oferecer um contrato experimental ao consumidor de referência e ao Relay, sujeito à inspeção do seu repositório. Antecipar a fatia de M11/M12 necessária ao piloto; não esperar por concorrência, memória avançada, routing adaptativo ou uma nova TUI.
4. **Só ampliar após evidência:** adiar microserviços, execução distribuída, marketplace, memória vetorial, agentes residentes em background e delegação recursiva. Preservar TypeScript, Node.js, SQLite e a TUI atual.

**Definition of Done por milestone:** entrega demonstrável; critérios de aceitação automatizados onde aplicável; typecheck, build, testes e evals obrigatórios verdes; compatibilidade verificada; documentação atualizada; resultados `PASS`, `FAIL` ou `NOT TESTED` com comandos e limitações. Os testes determinísticos medem regressões do runtime. Só a bateria com modelos reais mede a eficácia da orquestração.
