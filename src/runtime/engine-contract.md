# Headless engine (experimental)

`createEngine` em `src/runtime/engine.ts` reutiliza `runCodingTurn`, sem TTY, Git ou workspace. O `model` recebe `objective`, `resources`, `messages`, os schemas das ferramentas disponíveis e um `AbortSignal`. Devolve texto, chamadas `{ name, input }` e, opcionalmente, utilização medida. Não recebe formatos de nenhum provider.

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
- O host fornece ferramentas de confiança com schema JSON, permissões e efeito (`read`, `write`, `external`). `read` não pode produzir um efeito externo. Sem política, só leituras sem permissões são autorizadas automaticamente. Uma aprovação diz respeito à chamada e à definição exatas; atualizar `revision` quando mudarem a implementação ou a semântica do efeito. A política atual pode recusar uma operação já aprovada.
- `verify` é independente, só de leitura e recebe a resposta candidata, os recursos e os eventos observados. Uma verificação negativa termina o turno com `failed` e `reason: "verification_failed"`. Sem verificador, a ausência de `verification` distingue uma resposta não verificada. Uma verificação sem resultado persistido pode ser repetida em retoma.
- `journal` guarda objetivos, recursos, decisões, efeitos e resultados. Por omissão é memória local. Para sobreviver a reinícios, a aplicação fornece persistência com escrita atómica por lote, leitura ordenada e sem truncar resultados, e garante um único escritor por turno (ou implementa `withTurn`). Deve proteger os dados do journal como protege os inputs da aplicação.
- Cancelar sinaliza os callbacks e interrompe o loop, mas não termina código do host à força nem desfaz efeitos. Uma intenção de escrita/efeito externo sem resultado confirmado exige reconciliação. `acknowledgeUnknownEffect: callId` regista que o efeito não será repetido: o turno pode continuar a recolher informação, mas não permite novas escritas/efeitos externos nem declara sucesso.
- `hooks.reserve` permite reservar orçamento global antes de cada operação de modelo, ferramenta ou verificação. `false` bloqueia com `global_budget`; não há reembolso automático. `hooks.onEvent` e `onEvent` do turno observam os eventos depois do commit; não substituem o journal.
