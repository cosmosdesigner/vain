# Métricas agregadas de orquestração

`summarizeOrchestration` pertence à API experimental `vain/runtime/v1`. Recebe um
`OrchestrationResult` devolvido pelo runtime (`run`, `resume` ou `status`, se
existir). A função é pura: não altera o resultado e não escreve, regista nem
envia dados. Não é um validador para JSON externo.

```js
import { summarizeOrchestration } from "vain/runtime/v1";

const result = await runtime.run({ objective, acceptance, mode: "direct" }).result;
const metrics = summarizeOrchestration(result);
```

| Campo | O que mede |
|---|---|
| `status` | Estado do run nessa leitura; pode não ser terminal. |
| `tasks` | Contagem por estado das tarefas do plano atual, sem tarefas de planos substituídos. |
| `attempts` | Tentativas distintas de tarefas em todos os planos, incluindo tentativas ainda sem resultado. Uma tarefa concluída e mantida após replaneamento não duplica a tentativa. |
| `used` | Reservas de orçamento registadas para modelo, ferramentas e verificação. Uma reserva não prova que a operação foi executada ou concluída. |
| `allocatedAgents`, `corrections`, `replans` | Contadores acumulados do run, não contagens de agentes simultâneos nem de correções ou replaneamentos bem-sucedidos. |
| `usage.structuredRoundsWithUsage` | Rondas distintas de planeamento e propostas com registo válido de uso. |
| `usage.taskRoundsWithUsage` | Rondas reportadas nos resultados das tentativas de tarefas, incluindo as de planos substituídos. Conta `reportedRounds`, não todas as rondas de uma tentativa que reportou algum uso. |

Para ler a cobertura, compare a soma das duas contagens em `usage` com
`used.model`. Usage em falta, inválido ou ainda não registado não é contado;
zero rondas reportadas não significa zero consumo. Mesmo uma correspondência
com as reservas só descreve o que o runtime observou. A função não devolve
tokens, nem sequer subtotais, estimativas ou custos.

O agregado não inclui IDs, razões, rotas, prompts, respostas, evidência, conteúdo
de ferramentas ou eventos. Os IDs de turno só são usados internamente para
deduplicar tentativas e registos. O resultado original continua a conter dados
detalhados. Em observações sucessivas do mesmo run, use o agregado como uma
leitura cumulativa; somar snapshots contaria o mesmo trabalho várias vezes.
Este agregado não regista nem encaminha telemetria.

## Consumo no host de coding

O painel **Consumption** mostra `Reported model rounds / reservations`. Por
exemplo, `2 / 3` significa que há uso reportado para duas rondas e três reservas
de modelo registadas. As linhas `Reported tokens in (planning and tasks)` e
`Reported tokens out (planning and tasks)` mantêm os subtotais dos registos
válidos e deduplicados; não são totais do run. Não aparecem se não houver uso
válido ou se os subtotais não puderem ser representados com precisão. Se um
checkpoint antigo não tiver `superseded` ou `structuredUsage`, o painel usa
apenas os dados disponíveis e não reduz o denominador. A API pública continua
a devolver apenas contagens e estado.

## Comparação offline

Com Node.js 24+ e dependências já provisionadas, a partir da raiz:

```sh
pnpm run build
node --test tests/orchestration-metrics.test.mjs tests/runtime-tui.test.mjs
```

O teste importa a API pública compilada e executa o `createOrchestrator` real
com modelo simulado, journal em memória, uma ferramenta de leitura em memória e
verificação independente. O mesmo relatório sintético é verificado em modo
direto e num DAG em que a composição depende da extração. As contagens
esperadas são:

| Caminho | Tarefas concluídas | Modelo / ferramenta / verificação | Agentes alocados | Rondas com usage / reservas de modelo |
|---|---:|---:|---:|---:|
| Direto | 1 | 2 / 1 / 1 | 0 | 2 / 2 |
| Delegado | 2 | 6 / 1 / 3 | 2 | 5 / 6 |

No delegado omite-se deliberadamente o uso de uma das duas rondas da extração.
Um segundo teste verifica que o replaneamento não duplica a tentativa de uma
tarefa mantida e que as tentativas substituídas continuam a contar para a
cobertura. Não há rede, modelos reais nem credenciais durante os testes.
A comparação verifica a contabilização e a propagação de evidência desta
fixture; não mede latência, custo, qualidade de modelos, produtividade nem
benefícios de concorrência. Não substitui o piloto do runtime.

Os testes do host verificam também a apresentação de uso parcial no painel e a
leitura de checkpoints em disco com registos duplicados ou campos de uso em
falta.

## Telemetria opcional do motor

`createEngineTelemetryObserver(addEvent)`, da API experimental `vain/runtime/v1`,
cria um callback para `EngineHooks.onEvent`. Por omissão não há observador. O
host fornece o callback e, se usar um span OpenTelemetry já existente, pode
passar `span.addEvent.bind(span)` para preservar o recetor do método. O runtime
não importa nenhum SDK, não regista instrumentação, não cria spans, não usa
exporters e não envia dados. A configuração e o destino de um span fornecido
são da responsabilidade do host.

```js
import { createEngine, createEngineTelemetryObserver } from "vain/runtime/v1";

const samples = [];
const engine = createEngine({
  model: () => ({ text: "Offline fixture" }),
  hooks: {
    onEvent: createEngineTelemetryObserver((name, attributes) => {
      samples.push({ name, attributes });
    }),
  },
});
await engine.run({ objective: "Run an offline fixture" }).result;
```

O nome é sempre `vain.runtime.turn.settled`. Há uma observação por `complete`
ou por checkpoint `runtimePause` já confirmado no journal. Não há replay de
eventos: uma pausa seguida de retoma pode produzir mais do que uma observação
para o mesmo turno. As contagens e os tempos são leituras do estado do turno,
não incrementos; não some observações para obter totais.

| Atributos permitidos | Origem |
|---|---|
| `status` | `completed`, `blocked`, `failed` ou `cancelled`; uma pausa só admite `blocked` ou `cancelled`. |
| `rounds`, `calls` | Contagens do evento de conclusão ou pausa. |
| `duration_ms`, `active_ms`, `approval_ms`, `inference_ms`, `tool_ms`, `first_output_ms` | Tempos presentes nos diagnósticos do evento. |

Só são emitidos números inteiros de `0` a `2147483647`, inclusive. Valores
ausentes ou inválidos são omitidos, e estados desconhecidos descartam a
observação. Não são emitidos IDs, nomes de ferramentas ou modelos, razões,
prompts, respostas, argumentos, evidência, conteúdo de eventos ou contagens de
tokens. Deltas e os restantes eventos intermédios não produzem observações.
O callback é invocado de forma síncrona, mas o seu resultado não é aguardado;
exceções e rejeições não interrompem o motor. Deve executar rapidamente.

Para validar a integração offline após `pnpm run build`, execute
`node --test tests/runtime-telemetry.test.mjs`. O teste usa a API pública do motor
com callbacks em memória, sem rede nem provider OpenTelemetry.
