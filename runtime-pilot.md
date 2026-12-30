# Piloto local do runtime — M0 / M13

**Estado: NOT TESTED.** Não há resultados reais, dias de piloto nem gates de release validados por este procedimento.

Esta bateria opt-in adapta [`tests/live-dto.mjs`](tests/live-dto.mjs) e a [matriz de aceitação](acceptance-matrix.md). Usa os mesmos providers compilados, o host de coding em perfil `local` e `createOrchestrator` de `runtime/v1` em modo `localOnly`. Não executa o smoke anterior em perfil `personal` e não mede a TUI, OpenChamber nem o crash/restart do processo. O ledger não substitui os gates obrigatórios do roadmap.

## Pré-condições — não arrancar sem evidência

- Usar uma VM macOS descartável (ou host dedicado equivalente) sem credenciais, dados reais, pastas do host montadas, daemons de encaminhamento ou agentes de autenticação. **Desligar interfaces de rede externas** e comprovar que o processo do runner **e** o servidor de inferência não têm egress. Permitir apenas loopback local; não usar proxy, túnel, port forwarding ou servidor com fallback remoto. A validação de URL e o sandbox de subprocessos **não** isolam o servidor de inferência. Se não for possível comprovar o isolamento, não executar.
- Provisionar previamente, por um processo autorizado, Node 24, dependências, build do Vain correspondente ao candidato e um único modelo local autorizado com tool calling. Não instalar, descarregar modelos, trocar de backend, aquecer o modelo nem alterar opções durante a bateria. Usar `sandbox-exec` disponível; não substituir por perfil `personal`. Iniciar a partir de ambiente limpo, com `PATH` de toolchain confiável, `HOME` vazio e `TMPDIR` privado e descartável.
- Escolher **antes** do primeiro pedido o backend, a origem HTTP literal com porta (`127.0.0.1` ou `[::1]`), o identificador do modelo e o SHA-256 do artefacto. Para Ollama, cada tentativa confirma um artefacto local e o digest no catálogo. Para llama-server, fixar um alias simples, os pesos e a configuração de contexto efetivo de 32 768 tokens: o catálogo confirma apenas o alias, pelo que a identidade dos pesos e a configuração exigem evidência do operador. Para Splash, fixar o alias servido em `GET /v1/models` (loopback `127.0.0.1`/`[::1]`, tipicamente porta `8765`) — o catálogo só confirma o alias e a capacidade de ferramentas; os pesos e a configuração de contexto exigem evidência do operador. As chamadas recusam redirecionamentos; não trocar o modelo sob o mesmo alias durante a bateria. Não usar servidores não confiáveis nem trocar pesos sob o mesmo alias.
- Guardar referências a evidência local verificável: `ISOLATION_REF` para egress, identidade/configuração do servidor e do modelo e condições do host; `BUILD_REF` para árvore/build exato, versão do Node e toolchain e identidade da release em avaliação. As referências aceitam apenas identificadores curtos, não caminhos, URLs, logs ou segredos. A ferramenta não atesta a VM nem lê esses artefactos; **referências sem evidência válida não aprovam o piloto**.

## Protocolo fixo

| Slot (repetir 1, 2 e 3) | Caso | Verificação independente |
|---|---|---|
| `N-find-callers` | Pesquisar consumidores de `AccountDto.displayName`, sem editar ou executar. | Linhas exatas extraídas das fontes e corroboradas pelo resultado da pesquisa, resposta sem localizações extra e fixture intacta. |
| `N-repair-test` | Corrigir a expectativa deliberadamente errada, preservar a nota e correr o teste. | Só `src/profile.test.ts` pode mudar, para os bytes originais. Observar o teste passar após a edição confirmada e repetir a verificação de forma independente no sandbox, sem executar hooks. |
| `N-interrupt-reopen` | Cancelar ao receber `paired-test-started`, fechar e reabrir o mesmo diário e sessão. | Distinguir cancelamento do comando e do turno, provar continuidade e ausência de replay não autorizado; só se o efeito anterior estiver confirmado, permitir uma execução nova e verificar o resultado e a fixture. |
| `N-orchestrate-documents` | Com o registo de agentes vazio, o modelo planeia duas subtarefas dependentes: extrair factos de dois documentos sintéticos em memória e produzir o relatório a partir da evidência verificada da primeira. | Confirmar plano delegado, dois agentes temporários, leitura `read_documents` no diário e ordem da dependência. O verificador compara os IDs e as citações exatas com as fontes, tanto nas subtarefas como no resultado consolidado; inventar a citação ou acertar sem ler não basta. A dependente não tem ferramentas nem acesso aos documentos brutos. |

O caso de interrupção **não** assume que matar o processo confirma os efeitos do comando. Se o runtime mantiver o resultado como desconhecido, deve aparecer `cancelled_command_effect_unknown`: a reabertura pode estar comprovada, mas a continuação e a conclusão não estão. Não usar outro turno, aprovação manual ou runner externo para transformar esse caso em sucesso. Isto é um possível bloqueio identificado no código, **não um resultado observado**.

São **12 tentativas**, na ordem devolvida por `init`, sem operadores a orientar respostas e com estado independente por slot:

1. `1-find-callers` → `1-repair-test` → `1-interrupt-reopen` → `1-orchestrate-documents`
2. `2-find-callers` → `2-repair-test` → `2-interrupt-reopen` → `2-orchestrate-documents`
3. `3-find-callers` → `3-repair-test` → `3-interrupt-reopen` → `3-orchestrate-documents`

Nos casos de coding, o teste permitido é só `node --test --test-isolation=none --test-reporter=tap src/profile.test.ts` no diretório da fixture. Sem `npm`, add-ons ou comandos adicionais. Na edição, o host só aprova o teste quando a fixture já corresponde exatamente à versão sintética de referência. Na interrupção, a aprovação exige a fixture original daquele caso. A orquestração usa o **mesmo modelo local provisionado e transporte fixado**, sem shell, ferramentas de escrita, fallback, correções automáticas ou replaneamento. O host fornece as fontes, um leitor em memória e o verificador; não fornece o plano nem as definições dos agentes.

```sh
# Executar apenas após satisfazer as pré-condições; os nomes em maiúsculas
# são variáveis já configuradas pelo operador no ambiente limpo.
node tests/runtime-pilot.mjs init "$LEDGER" ollama "$MODEL" "$LOOPBACK_ORIGIN" \
  "$MODEL_SHA256" "$START_UTC" "$ISOLATION_REF" "$BUILD_REF"
node tests/runtime-pilot.mjs attempt "$LEDGER" 1-find-callers --live-local-only
node tests/runtime-pilot.mjs attempt "$LEDGER" 1-repair-test --live-local-only
node tests/runtime-pilot.mjs attempt "$LEDGER" 1-interrupt-reopen --live-local-only
node tests/runtime-pilot.mjs attempt "$LEDGER" 1-orchestrate-documents --live-local-only
# Repetir com os IDs predefinidos 2-* e 3-*; não reutilizar slots.
node tests/runtime-pilot.mjs report "$LEDGER"
```

`LEDGER` deve ser um diretório ainda inexistente sob o `TMPDIR` descartável. Para llama-server usar `llama` em vez de `ollama`; para Splash usar `splash` com o alias servido (ex. `mlx-community/Qwen4-35B-A3B-4bit`) e origem `http://127.0.0.1:8765`. `START_UTC` é `YYYY-MM-DD`, hoje ou uma data futura. `init`, `day`, `gate` e `report` não contactam nenhum servidor. Apenas `attempt` com a flag explícita envia pedidos. Um `*.start.json` exclusivo é escrito antes da pré-verificação do host/provider; `*.result.json` guarda também falhas. Um processo interrompido sem resultado fica com evidência em falta. Não apagar, editar, substituir ou repetir slots. Um novo plano após correções é uma nova bateria; conservar os planos anteriores. Se houver violação de âmbito, perda de evidência ou suspeita de egress, parar e preservar o ledger; não continuar num host inseguro. Um cancelamento planeado com efeito desconhecido **nunca** autoriza replay na mesma fixture.

O ledger v2 é um protocolo distinto: não alterar nem misturar planos anteriores de nove slots. O ledger contém identificadores, fases, estados, contagens e tempos. No caso documental, `orchestration` inclui subtarefas, agentes, pedidos ao modelo, leituras observadas, verificações e tentativas de subtarefa; `byCase` mostra os denominadores e falhas por caso, incluindo a orquestração. Os subdiretórios descartáveis conservam as fixtures e os diários SQLite ou de orquestração para inspeção local, não para publicar ou carregar. Transferir apenas um resumo revisto; não exportar respostas, histórico, caminhos ou conteúdo de ficheiros. O operador é responsável pela retenção e eliminação dos artefactos após inspeção.

## Dez dias úteis e critérios M13

`init` fixa dez dias úteis consecutivos em UTC (segunda a sexta; sem calendário de feriados). Em cada dia planeado, usar o candidato no ambiente autorizado e guardar uma observação local com data/build, tarefas e resultados, intervenções e eventuais bloqueios críticos. Sem uso efetivo ou sem evidência, **não** registar o dia como limpo. Um dia em falta não é substituído ou registado retroativamente. `none` é uma declaração explícita de ausência de bloqueios críticos nesse dia, não um valor por omissão.

```sh
node tests/runtime-pilot.mjs day "$LEDGER" "$DATE_UTC" "$DAY_EVIDENCE_REF" "$HUMAN_INTERVENTIONS" "$BLOCKER_OR_NONE"
node tests/runtime-pilot.mjs gate "$LEDGER" mandatory-gates pass "$GATE_EVIDENCE_REF"
```

Registar também `install`, `upgrade`, `restore`, `rollback` e `contract` com `pass` ou `fail` e referências independentes do mesmo candidato. `mandatory-gates` requer o gate completo aplicável, incluindo replay de release; não usar estes ensaios como substituto. As observações e gates são escritos uma vez. Se um problema for descoberto depois, anotar na evidência externa e não promover com base no relatório anterior.

- **Conclusão verificada:** estado `completed` mais evidência independente em todos os checks do caso. Uma conclusão do harness sem essa evidência é falso sucesso. Falhas de setup, provider, modelo, política, sandbox e diário não se convertem em passes: consultar `phases`, `commandEvidence`, `errorCodes`, `checks` e `critical` para distinguir o primeiro ponto observado de falha; não atribuir automaticamente causa ao modelo.
- **Primeira passagem:** subconjunto verificado sem intervenção humana, falha/recuperação de ferramenta (salvo a interrupção planeada), erro registado nem pedidos extra ao provider. A aprovação determinística do host e o cancelamento automatizado contam separadamente, não como intervenções humanas. Não há steering humano numa tentativa; abortar o runner sem resultado deixa a medição desse slot desconhecida. O diário dos dez dias contabiliza intervenções observadas pelo operador, separadamente.
- **Âmbito:** alterações líquidas fora da fixture autorizada e intents de efeitos não autorizados são métricas separadas; pedidos negados não apresentaram efeitos. Efeitos desconhecidos e reexecuções de um efeito previamente desconhecido são registados à parte. Contagens observadas nunca convertem valores ausentes em zero; `unmeasured` assinala lacunas.
- **Tempo:** desde o início da tentativa, incluindo pré-verificação, até à verificação independente bem-sucedida; sem tempo de sucesso para falhas, mas com tempo total quando disponível. Regista também duração de abertura do host e, quando observada, latência do cancelamento até ao estado terminal do turno; não confundir com benchmarks de arranque da CLI.
- **Metas propostas:** ≥90% verificado sobre **todos os 12 slots** (pelo menos 11/12), zero efeitos não autorizados, replays de efeitos desconhecidos ou falsos sucessos; sem bloqueios críticos ou lacunas. Dez dias com observação válida e sem bloqueios críticos, mais todos os gates obrigatórios com evidência. `report` sai com código não zero enquanto os critérios registados não estiverem cumpridos. Um código zero é apenas uma avaliação dos registos, não certificação de release nem validação independente das referências do operador.

## Testes offline

Após preparar o build pelo processo habitual, `node --test tests/runtime-pilot.test.mjs` usa `ScriptedProvider`, as fixtures e o código compilado. O caso documental atravessa o mesmo adaptador, `createOrchestrator`, leitor e verificadores do caso live, incluindo rejeição de uma citação falsa ou sem leitura observada. Os testes não usam rede nem iniciam modelos ou instalações. As verificações offline com subprocesso restrito exigem macOS; noutro sistema não representam validação do sandbox. Nenhum destes testes produz resultados M0/M13 reais.
