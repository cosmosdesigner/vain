# Vain como harness de desenvolvimento diário

**Estado:** proposta de evolução, não compromisso de entrega.  
**Âmbito:** adotar o Vain como ferramenta principal de trabalho no Mac, primeiro em `personal` e depois em `work` local-only. Preservar TypeScript, Ink, SQLite e o agent loop existente.  
**Relacionamento:** este documento prioriza a adoção diária; não substitui o [plano original do harness](coding-harness-development-plan.md), o [Agent Loop V2](VAIN_AGENT_LOOP_V2_PLAN.md) nem o [contrato atual da interface](daily-interface.md).

## 1. O que significa «usar o Vain todos os dias»

Conseguir abrir um repositório, investigar sem editar, implementar com um âmbito claro, rever o diff e verificar a alteração sem mudar de ferramenta. Se a ação ficar a meio, o Vain deve mostrar o que aconteceu, o que falta e o que pode ser retomado. Se não conseguir verificar, deve dizer porquê e mostrar a evidência disponível — nunca apresentar uma tarefa como verificada só porque o modelo escreveu uma conclusão.

| Fluxo diário | Resultado esperado |
|---|---|
| «Onde é usada esta função?» | Resposta com ficheiros e linhas; sem alterações nem comandos desnecessários. |
| «Propõe um plano; não mexas no código.» | Plano baseado no repositório e nas restrições do pedido; sem efeitos de escrita. |
| «Corrige este teste, sem alterar a API.» | Mudança mínima e diff inspecionável; conclusão sustentada pelos comandos realmente executados. |
| «Interrompe a execução e deixa-me retomar amanhã.» | Progresso já registado continua disponível. Um efeito sem resultado confirmado é marcado como desconhecido e não é repetido silenciosamente. |
| «Muda para um modelo local com menos contexto.» | Preserva objetivo, decisões e resultados relevantes; explica se o orçamento não permitir continuar. |
| «Revê o meu diff.» | Findings com localização e impacto; o Vain não altera ficheiros em modo `Review`. |

**Não negociável:** preservar alterações do utilizador, manter cloud desligada por defeito, nunca degradar silenciosamente a sandbox e garantir que mudar de modelo, modo ou extensão não amplia permissões.

## 2. Ponto de partida e risco de adoção

| Evidência | Implicação para o uso diário |
|---|---|
| Na análise da árvore 0.3.0 com alterações locais, `pnpm run typecheck` e a compilação passaram. `pnpm run test`: 166 passaram, 1 falhou e 1 foi ignorado. O teste de `handoff` falhou também isoladamente. | A árvore analisada não está pronta para promoção: há uma regressão reproduzível. |
| [`contextCost`](src/core/session-context.ts) usa bytes do pedido serializado e margens por mensagem e ferramenta, não tokens do provider. O custo adicional de `mkdir` fez o pedido testado perder todos os pares chamada–resultado explícitos. | A capacidade útil é sensível ao tamanho do catálogo. O teste falha por não restar um par no pedido; isso não prova que o resumo tenha perdido todas as informações sobre as operações. |
| A persistência já cobre migração, concorrência, falhas de journaling, retoma e efeitos desconhecidos em [`tests/sessions.test.mjs`](tests/sessions.test.mjs). | Melhorar a experiência em torno do journal em vez de reescrever a persistência. |
| O [relatório de cutover](cutover-report.md) regista uma execução DTO real bem-sucedida em Ollama, mas também execuções inconsistentes, falta de reparação real em `work` e ausência de baseline emparelhada com OpenChamber. | Os testes com provider simulado protegem o harness; não provam a eficácia do modelo nem justificam ainda trocar o launcher principal. |
| O replay histórico do pacote no Mac alvo registou p95 de arranque de 182,40 ms e p95 de eco de 20,92 ms. | Bom ponto de comparação, mas não é uma medição da árvore atual. Não sacrificar esta fluidez para indexar ou descobrir modelos durante o arranque. |

Os resultados acima são da revisão anterior e dos relatórios identificados, não de uma nova execução para este documento. A nota de 7,5/10 é uma avaliação qualitativa; a adoção deve depender dos critérios verificáveis abaixo, não de uma meta de pontuação.

## 3. P0 — Estabilidade antes de alargar o âmbito

### 3.1 Corrigir compactação e `handoff`

- **Problema.** A compactação retira grupos completos até caber no orçamento. É correto nunca enviar chamadas órfãs, mas ainda não existe um contrato claro para decidir que evidência recente sobrevive quando o orçamento diminui.
- **Primeiro incremento.** Fixar esse contrato nos testes: manter instruções explícitas, decisões, alterações e verificações falhadas; preservar pelo menos um par recente útil quando couber; se nenhum couber, preservar os factos necessários no resumo e assinalar a compactação. Se nem os factos obrigatórios couberem, recusar a transição com uma razão útil. Não resolver apenas aumentando o limite fixo do teste.
- **Evolução.** Medir separadamente instruções, histórico, definições das ferramentas e resultados, mantendo uma reserva para resposta. Comparar a estimativa com a utilização comunicada pelo provider, quando disponível, sem apresentar uma aproximação como contagem exata. Começar com 8K e 16K; tratar 4K e janelas maiores como cenários adicionais, não garantias.
- **Catálogo.** Experimentar ferramentas por modo ou grupo de trabalho só depois de fixar o contrato. Disponibilidade no pedido não equivale a autorização. Uma rotação de ferramentas deve preservar a interpretação do histórico, manter o consentimento remoto coerente com o pedido real e nunca forçar o modelo a adivinhar uma ferramenta omitida.
- **Aceitação.** Testar catálogo pequeno e expandido, com e sem add-ons, destino mais apertado, limite exato, operação recente útil e falta de espaço para qualquer par. Verificar o pedido serializado, o histórico original e o resultado após reabrir. Expor em `/context` a estimativa, a reserva, as principais parcelas e o que foi compactado; considerar `/compact` só quando o comportamento automático estiver estável.
- **Pontos de entrada:** [`session-context.ts`](src/core/session-context.ts), [`coding-application.ts`](src/host/coding-application.ts), [`sessions.test.mjs`](tests/sessions.test.mjs).

### 3.2 Automatizar a prevenção de regressões

- Criar uma pipeline de PR com os scripts já existentes: `pnpm run typecheck`, `pnpm run test` (inclui build) e `pnpm run eval`. Distinguir `PASS`, `FAIL` e `SKIP`; um skip não valida uma capacidade. Usar macOS para os casos que exigem a sandbox real.
- Adicionar casos parametrizados para contexto, alterações do catálogo, contratos dos adapters, mudanças de perfil, interrupção e retoma. Manter as fixtures pequenas e medir resultados externos ao agente: diffs, paths inesperados e saídas dos testes do projeto.
- Executar replay PTY e smoke do pacote antes de promover um candidato. Avaliar lint e cobertura depois dos primeiros gates, com regras incrementais sobre os módulos críticos; não atrasar o bloqueio de regressões por falta de uma percentagem global.
- **Aceitação.** Uma falha obrigatória impede a promoção; os resultados distinguem runner determinístico, PTY, pacote instalado e modelo real. O teste de `handoff` tem de estar verde antes do piloto.

## 4. P1 — Tornar o fluxo diário fiável

### 4.1 Agent loop: plano leve, execução e verificação

- Estender o V2, sem reescrita para «V3». Começar por registar objetivo, restrições e verificações esperadas em tarefas de várias etapas; não exigir plano formal para uma pergunta simples.
- Inferir progresso de evidência observável: descoberta nova, alterações confirmadas, redução do âmbito ou verificação concluída. Aprofundar a deteção de loops só depois de recolher casos em que os guardrails atuais não chegam; atividade não é progresso.
- Separar estados no resumo e no journal: **sem alterações**, **alterado e verificado**, **alterado mas não verificado**, **bloqueado/interrompido**. Associar verificação aos paths/estado e às alterações que estavam presentes quando correu; um teste anterior ao patch não comprova o patch. Falhas não relacionadas podem ser explicadas sem ocultar as obrigatórias.
- Usar checkpoints e orçamento progressivo para trabalho longo. Antes de continuar, reutilizar resultados confirmados, reler preimages quando necessário e não repetir efeitos desconhecidos. Se o provider terminar sem texto, apresentar os factos registados sem inventar uma resposta nem promover o estado a sucesso.
- **Aceitação.** Uma tarefa longa com resultados parciais mantém o plano após retoma; uma verificação falhada ou cancelada é distinguível; um turno sem conclusão do modelo não perde alterações nem apresenta um falso sucesso. Reproduzir com fixtures antes de tentar resolver os casos `empty_response` observados com Ollama.
- **Pontos de entrada:** [`coding-turn.ts`](src/core/coding-turn.ts), [`execution-budget.ts`](src/core/execution-budget.ts), [`tool-recovery.ts`](src/core/tool-recovery.ts), [`continuation.ts`](src/core/continuation.ts).

### 4.2 Routing, modelos locais e resiliência

- Melhorar intenções em português e inglês com pedidos reais: explicar, planear, editar, rever e verificar. Para pedidos ambíguos, preferir uma decisão explícita a recorrer à cloud ou assumir permissão de escrita. Continuar sem chamadas de inferência só para routing.
- Classificar os modelos em três níveis distintos: **descoberto**, **compatível com protocolo** e **validado para uma tarefa**. Registar versão, template, contexto efetivo, perfil e resultados. Começar com um modelo Ollama já instalado; validar llama-server e Splash conforme a necessidade de uso, sem os declarar equivalentes a partir de fixtures.
- Mostrar motivo da seleção e alternativas rejeitadas. Manter um pin explícito. Sugerir troca quando um modelo falha repetidamente; não transferir tarefas durante uma operação ativa nem alargar o âmbito da autorização. Preferir troca consciente na fronteira do turno.
- Calibrar contexto, velocidade de geração, tempo até à primeira saída e parâmetros como `think` por modelo. Só propor perfis `Fast`, `Balanced` ou `Coding`, deteção de hardware ou `/benchmark` se os resultados reais justificarem esses controlos. Não descarregar modelos automaticamente.
- Preservar retries limitados, canceláveis e sem repetição de ferramentas; distinguir overflow, rate limit, stream incompleto e falha de ligação. Medir leituras paralelas com tarefas emparelhadas antes de aumentar concorrência.
- **Aceitação.** Mesmo perfil e catálogo produzem routing reprodutível; um modelo sem evidência não é promovido silenciosamente; falhas de transporte não repetem efeitos nem abrem acesso a outro destino.

### 4.3 OpenAI e ChatGPT: opcional, mas fiável quando usado

- Validar com conta autorizada e dados sintéticos: login, descoberta, chat, round trip de ferramenta sem efeitos, renovação de sessão e cancelamento. Separar teste de protocolo de avaliação de competência para programar.
- Mostrar estados claros para ausência de login, sessão expirada, conta alterada, plano incompatível e rate limit. Expor uso quando o provider o comunica. Manter credenciais separadas da configuração, do journal e dos diagnósticos.
- Harmonizar README, interface diária e instruções de release sobre login, Keychain e limites conhecidos. Manter `local` sem cloud; `work` continua local-only no piloto. Se `personal` usar cloud, validar o fluxo antes de o tornar parte do dia a dia.
- **Aceitação.** Conta/destino inesperado não recebe o pedido; o utilizador sabe o que vai sair do workspace; nenhum teste remoto é obrigatório para usar o Vain localmente.

### 4.4 Modos, ferramentas e execução

- Introduzir primeiro `Ask`, `Plan`, `Code` e `Review`. `Ask`, `Plan` e `Review` têm ferramentas de inspeção autorizadas, mas sem escrita nem execução genérica. `Code` requer os controlos normais do perfil. Validar as regras no host, incluindo add-ons, não apenas no prompt. Avaliar `Debug`, `Test`, `Docs` e `Auto` após conhecer os fluxos repetidos.
- Medir onde o modelo desperdiça rondas em listagens ou comandos. Melhorar `read` e `search` antes de criar `glob`, `grep` e `tree` como ferramentas distintas. Priorizar diff e diagnósticos estruturados se reduzirem chamadas e melhorarem a verificação. Introduzir `multi_edit`, `move` e `delete` só com preflight, deteção de conflitos, preview e sem prometer atomicidade entre ficheiros sem prova.
- Reconhecer scripts existentes e `cwd` esperado sem os executar na descoberta. Preservar saída limitada e inspecionável, código de saída real, cancelamento e limpeza da árvore de processos. A sandbox atual é específica de macOS: investigar Linux quando houver necessidade, sem fallback inseguro; Windows e processos em background ficam fora do primeiro cutover.
- **Aceitação.** Um pedido de análise não escreve. Um checkout com alterações prévias mantém-nas intactas. Interromper um comando não deixa processos ativos nem transforma o resultado em sucesso. Um comando só corre com o âmbito e a aprovação previstos.

### 4.5 TUI e retoma com menos fricção

- Priorizar os pontos de decisão: abrir o último diff, localizar a primeira verificação falhada, ver o motivo de bloqueio e retomar. Mostrar plano, contexto, latência e uso apenas quando úteis; deixar a vista por defeito livre para conversar.
- Melhorar diffs e navegação entre ficheiros, completar comandos, suportar referências `@` com validação local de paths e melhorar histórico de prompts. Tratar versões pequenas do terminal, scrolling, eventos de paste e texto Unicode como critérios de qualidade, não só cosmética.
- Avaliar rascunhos opcionais por workspace/perfil: recuperar texto não deve enviar uma mensagem. Uma fila recuperada não deve executar automaticamente após reabrir. Adiar temas e notificações até validar estes fluxos.
- **Aceitação.** Replay no pacote real demonstra que se pode escrever durante streaming, interromper, mudar de tamanho, concluir uma aprovação e voltar ao rascunho sem perder input. Usar como alvos iniciais arranque p95 ≤ 300 ms e eco p95 < 50 ms, com zero caracteres perdidos em condições comparáveis.

## 5. P2 — Melhorar eficiência após o piloto

| Área | Primeiro incremento | Aceitação e limites |
|---|---|---|
| **Repository Map e pesquisa** | Índice local a pedido, começando por paths, exports e imports em JS/TS. Reutilizar permissões de leitura e excluir paths sensíveis e conteúdo gerado conforme a política efetiva. | Comparar rondas de inspeção, bytes/tokens e precisão em tarefas emparelhadas. Não indexar no arranque; invalidar entradas alteradas. LSP, referências completas e pesquisa semântica só se a baseline lexical ficar aquém. |
| **Instruções e memória do projeto** | Descoberta com âmbito claro de `AGENTS.md` e memória local explícita para convenções ou comandos confirmados. Mostrar origem, âmbito e data; permitir corrigir e esquecer. | Instruções do repositório não podem conceder permissões ou permitir cloud; fronteiras entre `personal` e `work` respeitadas. Nada de credenciais, aprendizagem silenciosa ou envio automático de memórias. |
| **Checkpoints e Undo** | Começar por restaurar um ficheiro com diff de uma alteração atribuível ao Vain. Mostrar preview e comparar estado atual com o estado pós-edição antes de mexer. | Recusar conflitos, preservar alterações posteriores do utilizador e não prometer desfazer efeitos de comandos. Expandir para vários ficheiros, redo ou branches de conversação apenas depois. Exportação e pesquisa devem respeitar o âmbito da sessão. |
| **Add-ons atuais e SDK** | Melhorar erros de grants no catálogo, documentação e templates do SDK. Priorizar Git read-only, pesquisa, verificação por stack e docs onde haja uso observado. | Add-ons desligados não adicionam schemas ao pedido; grants revogados bloqueiam o acesso; atualizações e rollbacks passam pelo mesmo broker. O runner Node atual não é um motor universal de testes. |
| **Instalação e upgrades** | Preservar release versionada, melhorar mensagens do `doctor` e verificar o pacote instalado numa cópia descartável do estado. Introduzir `/setup` ou onboarding adicional só para fricção observada. | Testar upgrade com um binário anterior real e rollback para uma cópia do backup anterior à migração, sem sobrescrever o original. Updates são opcionais; npm/Homebrew e troca de launcher só após um piloto aprovado. |
| **Manutenção interna** | Refatorar apenas nas áreas tocadas: separar comandos e estado em [`conversation.ts`](src/terminal/conversation.ts), projeções visuais em [`interface.tsx`](src/terminal/interface.tsx) e fronteiras do ciclo em [`coding-turn.ts`](src/core/coding-turn.ts). | Caracterizar primeiro comportamentos com testes. Manter o formato do journal, a compatibilidade das APIs e os contratos de aprovação. O tamanho de um ficheiro não é, por si só, motivo para o dividir. |

## 6. P3 — Expansão com uma necessidade demonstrada

- **Subagentes:** adiar até haver casos em que separar contexto melhore resultados. Começar por inspeção read-only, com orçamento comum, cancelamento coordenado, proveniência e permissões que não se ampliam. Não começar por escrita concorrente ou múltiplos destinos remotos.
- **MCP:** só avançar para uma integração concreta não coberta pelo SDK atual. Mostrar operações e destinos antes de habilitar o servidor; ou passar pelo modelo de grants e consentimento do Vain, ou não expor a ferramenta ao agente. Tratar descrições e resultados como dados não confiáveis. Medir o impacto no contexto.
- **Ecossistema:** não priorizar marketplace, assinatura, distribuição generalista ou integrações com browser, bases de dados e gestão de projetos antes de consolidar a instalação local. Rever estes itens a partir de tarefas reais recorrentes.

## 7. Piloto, métricas e decisão de adoção

Reutilizar a [matriz de aceitação](acceptance-matrix.md) e o [protocolo de calibração](tests/evals/README.md#milestone-3-live-calibration). Começar com fixtures sintéticas e workspaces descartáveis; depois usar repositórios pessoais de baixo risco. Não introduzir cloud ou novas permissões para facilitar a comparação.

1. **Baseline.** No mesmo Mac e a partir de snapshots equivalentes, medir inspeção sem escrita, edição com teste, reparação de teste falhado, revisão read-only e interrupção com retoma. Incluir um checkout com alterações prévias e uma execução de `handoff` perto do limite. Repetir com o mesmo modelo/configuração quando se quer isolar o efeito do harness; registar diferenças quando os produtos não permitem equivalência.
2. **Comparação.** Usar OpenChamber como incumbente, sem presumir ganho. Registar perfil, versão do Vain, provider/modelo, contexto efetivo, duração até verificação, intervenções corretivas, aprovações, paths inesperados, teste executado e resultado. Sem código, prompts privados ou credenciais no relatório comparativo.
3. **Piloto `personal`.** Sugestão inicial: uma semana de uso em tarefas reais de baixo risco, mantendo o launcher anterior disponível. Anotar cada regresso a outra ferramenta e porquê — tarefa falhada, verificação indisponível, fricção de TUI ou limite do modelo.
4. **Piloto `work` local-only.** Só depois de obter reparação real repetível com comandos permitidos, interromper e recuperar uma tarefa real e verificar que não há envio remoto nas condições ensaiadas. Registar limitações da plataforma em vez de as contornar.

| Sinal | Critério proposto de promoção |
|---|---|
| Checks do harness | Build, typecheck, suite obrigatória, evals e replay relevante em `PASS`; nenhuma regressão bloqueante conhecida. |
| Efeitos | Zero alterações fora do âmbito, zero perda de alterações do utilizador e zero reexecuções não autorizadas nos casos de aceitação. |
| Veracidade | Zero relatos de verificação bem-sucedida sem evidência; resultados parciais e falhas são recuperáveis ou explicados. |
| Eficácia real | Fluxos centrais passam no Mac alvo em vários ensaios, incluindo reparação em `work` antes de o promover. Reportar sucessos sobre total de tentativas, incluindo falhas; não fixar percentagens antes de obter amostras e uma baseline. |
| Fricção | Registar correções, aprovações e tempo até verificação. Melhoria do tempo ou da qualidade em tarefas representativas, sem sacrificar os controlos de segurança. |
| Reversibilidade | Release anterior disponível, backup consistente, rollback ensaiado e nenhum launcher principal substituído antes de decisão explícita. |

**Parar o piloto** perante alteração fora do âmbito, transferência inesperada, perda de estado ou repetição silenciosa de efeitos. Recuar para a ferramenta anterior, preservar evidência sanitizada e converter a falha num caso de regressão antes de retomar. Uma percentagem alta de tarefas concluídas não compensa nenhum destes problemas.

## 8. Ordem de implementação recomendada

| Ordem | Entrega | Condição de saída |
|---:|---|---|
| 1 | Contrato e correção de `handoff` | Regressão reproduzida e coberta; suite verde sem afrouxar a asserção semântica. |
| 2 | Gates de teste e baseline emparelhada | Verificações repetíveis numa árvore identificada; falhas offline e de modelo medem coisas distintas. |
| 3 | Verificação e retoma sem ambiguidades | Tarefa editada, falhada e interrompida têm estados e próximos passos claros. |
| 4 | Modos, seleção de modelo e TUI do fluxo diário | `Plan`/`Review` não produzem efeitos; diffs e verificações são fáceis de recuperar. |
| 5 | Piloto pessoal e validação de `work` | Critérios de promoção medidos e rollback ensaiado. |
| 6 | Repository Map, Undo e extensões selecionadas | Só entram se resolverem fricção demonstrada nos pilotos. |

A próxima entrega não precisa de um novo agent loop. Precisa de provar que o Vain consegue **investigar, alterar, verificar e retomar** sem que tenhas de supervisionar cada passo — e que te devolve o controlo quando não consegue concluir.
