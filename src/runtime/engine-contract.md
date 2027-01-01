# Headless engine (experimental)

`createEngine`, disponível em `vain/runtime/v1`, usa a entrada genérica `runExecutionTurn`, sem TTY, Git ou workspace. A interface de coding usa o mesmo ciclo de execução, mas acrescenta o seu próprio contexto, plano, evidência de ficheiros e verificação de comandos. O `model` recebe `objective`, `resources`, `messages`, os schemas das ferramentas disponíveis e um `AbortSignal`. Devolve texto, chamadas `{ name, input }` e, opcionalmente, utilização medida. Não recebe formatos de nenhum provider.

```ts
const engine = createEngine({ model, tools, policy, verify, journal, hooks });
const turn = engine.run({ objective, resources, onEvent });
const result = await turn.result;

if (result.approval) {
  const { sessionId, turnId, approval } = result;
  // `decision` é uma decisão explícita do utilizador ou da aplicação.
  await engine.resume({ sessionId, turnId, approval: { id: approval.id, decision } }).result;
}
```

- `run` e `resume` devolvem imediatamente `sessionId`, `turnId`, `cancel()` e `result`. `engine.result({ sessionId, turnId })` consulta o último resultado assente no journal ou devolve `null`. Falhas do journal rejeitam a promessa; não são tratadas como execução concluída.
- O host fornece ferramentas de confiança com schema JSON, permissões e efeito (`read`, `write`, `external`). `read` não pode produzir um efeito externo. Sem política, só leituras sem permissões são autorizadas automaticamente. Uma aprovação diz respeito à chamada e à definição exatas; atualizar `revision` quando mudarem a implementação ou a semântica do efeito. A política atual pode recusar uma operação já aprovada. Uma aprovação malformada rejeita `result` sem alterar o pedido pendente.
- `verify` é independente, só de leitura e recebe a resposta candidata, os recursos e os eventos observados. Uma verificação negativa termina o turno com `failed` e `reason: "verification_failed"`. Sem verificador, a ausência de `verification` distingue uma resposta não verificada. Uma verificação sem resultado persistido pode ser repetida em retoma.
- `journal` guarda objetivos, recursos, decisões, efeitos e resultados. Por omissão é memória local. Para sobreviver a reinícios, a aplicação fornece persistência com escrita atómica por lote, leitura ordenada e sem truncar resultados, e garante um único escritor por turno (ou implementa `withTurn`). Deve proteger os dados do journal como protege os inputs da aplicação.
- Cancelar sinaliza os callbacks e interrompe o loop, mas não termina código do host à força nem desfaz efeitos. Uma intenção de escrita/efeito externo sem resultado confirmado exige reconciliação. `acknowledgeUnknownEffect: callId` regista que o efeito não será repetido: o turno pode continuar a recolher informação, mas não permite novas escritas/efeitos externos nem declara sucesso.
- `hooks.reserve` permite reservar orçamento global antes de cada operação de modelo, ferramenta ou verificação. `false` bloqueia com `global_budget`; não há reembolso automático. `hooks.onEvent` e `onEvent` do turno observam os eventos depois do commit; não substituem o journal.

`tests/runtime-engine.test.mjs` exercita offline dois domínios: citar uma linha de um documento em memória com evidência observada, e propor e registar uma reposição de stock sujeita a aprovação e conferência independente. Os modelos e os dados são sintéticos; não medem qualidade de modelos reais.

## Journal SQLite offline

```ts
import { createEngine, createSqliteEngineJournal } from "vain/runtime/v1";

// `db` é uma ligação node:sqlite DatabaseSync já aberta pelo host.
const journal = createSqliteEngineJournal(db, "warehouse-a");
const engine = createEngine({ model, tools, verify, journal });
```

- O adaptador usa apenas `main.vain_engine_events_v1` e `main.vain_engine_writers_v1`: tabelas `TEMP` homónimas não interferem. Não abre ficheiros, não fecha a ligação e não altera as configurações SQLite. O host escolhe o caminho, as permissões e o ciclo de vida da ligação; mantém-na aberta até os turnos terminarem. Usar um ficheiro local protegido, journaling persistente (`DELETE` ou `WAL`, por exemplo) e `synchronous=FULL` ou mais forte para durabilidade; `:memory:` não sobrevive a reinícios. O host pode configurar `busy_timeout`; erros de contenção ou I/O são propagados, não tratados como commits confirmados. O adaptador não deve ser chamado dentro de uma transação do host.
- A chave é `(consumerId, sessionId, turnId)`. Os IDs são strings não vazias nem constituídas só por espaços, Unicode bem formado e sem NUL; não são normalizados. Consumidores distintos podem reutilizar os mesmos IDs de sessão e turno. Esta separação não é controlo de acesso para quem pode abrir ou modificar a base de dados. O journal contém os dados originais do turno; incluir ficheiros auxiliares e backups na proteção.
- Cada lote não vazio é acrescentado numa transação síncrona curta, em ordem de chegada dentro da mesma chave e na ordem dos eventos fornecidos. Um evento com identidade incompatível ou ID repetido no turno rejeita todo o lote. Não há deduplicação silenciosa nem retry automático. A leitura devolve todos os eventos confirmados, por ordem, sem truncar resultados.
- `withTurn` reserva a chave numa linha SQLite já confirmada antes de executar `run` ou `resume`. Só um driver que use o adaptador pode conduzir a mesma chave no mesmo ficheiro, incluindo em ligações e processos distintos. Um segundo driver é rejeitado antes de invocar callbacks. Não há transações abertas enquanto se aguarda pelo modelo, por consentimento, por ferramentas ou pelo verificador. Leituras não precisam de reserva; um `appendEvents` direto é permitido apenas sem reserva ou no contexto do seu titular. SQL externo e outros journals não fazem parte deste protocolo.
- A reserva é removida ao terminar, mesmo quando o turno rejeita. Uma saída abrupta ou erro ao libertar a reserva pode deixá-la persistente: **não expira e não é retomada automaticamente**. Antes de intervir, pôr a aplicação em manutenção, excluir todos os drivers concorrentes e confirmar que o titular anterior e os seus callbacks já não podem agir. O operador pode consultar `owner` com `SELECT owner FROM main.vain_engine_writers_v1 WHERE consumer_id = ? AND session_id = ? AND turn_id = ?` e remover **apenas** essa linha: `DELETE FROM main.vain_engine_writers_v1 WHERE consumer_id = ? AND session_id = ? AND turn_id = ? AND owner = ?`. Não apagar nem reescrever eventos para desbloquear o turno. Reabrir com o mesmo `consumerId` e usar `resume` para um turno já registado; `result` consulta o estado confirmado mesmo com uma reserva por resolver.
- SQLite não torna efeitos externos transacionais nem garante execução exatamente uma vez. Uma intenção confirmada sem resultado continua a exigir reconciliação após reinício; nunca deve ser repetida. O reconhecimento explícito mantém o turno impedido de executar novas escritas. Um resultado de verificação confirmado permanece disponível após reabrir.

`tests/sqlite-engine-journal.test.mjs` usa `vain/runtime/v1`, SQLite real e processos Node distintos para exercitar reabertura, aprovação, verificação, interrupção de uma escrita, isolamento, concorrência e rollback.

## Snapshots de orquestração em SQLite

```ts
import { createOrchestrator, createSqliteOrchestrationJournal } from "vain/runtime/v1";
import type { OrchestrationSnapshot } from "vain/runtime/v1";

const journal = createSqliteOrchestrationJournal<OrchestrationSnapshot>(db);
const orchestration = createOrchestrator({ ...options, consumerId: "warehouse-a", journal });
```

- O host fornece uma ligação `DatabaseSync` aberta e gravável. Aplicam-se os mesmos cuidados de permissões e durabilidade descritos acima. Este adaptador não gere a ligação nem altera configurações SQLite. Pode partilhar a base de dados com o journal do engine, mas usa uma tabela própria, `vain_orchestration_snapshots_v1`.
- A tabela guarda apenas o snapshot mais recente por `(consumerId, runId)`, com a mesma validação de chaves e revisões dos outros journals. `commit(key, null, value)` só cria uma chave ausente (revisão `0`); os commits seguintes exigem a revisão atual e incrementam-na. A escrita condicional é atómica entre ligações, sem abrir uma transação para serialização ou callbacks. Uma revisão concorrente resulta em `JournalConflictError`; erros SQLite, por exemplo `SQLITE_BUSY`, são propagados sem retry. O adaptador rejeita chamadas numa transação do host, incluindo se um getter ou `toJSON` deixar uma transação aberta antes da escrita. Cabe ao host encerrá-la.
- Como no journal de ficheiros, o snapshot é serializado em JSON, não clonado por referência. Aplicam-se as conversões normais de JSON; valores sem representação na propriedade `value` e snapshots inválidos são rejeitados. Após fechar e reabrir a ligação, `status(runId)` e `resume({ runId, ... })` usam o estado confirmado do mesmo consumidor. O CAS protege o snapshot, não torna os efeitos externos transacionais nem substitui as regras de recuperação de um worker interrompido.
