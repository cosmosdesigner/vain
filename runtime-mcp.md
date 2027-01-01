# MCP: exemplo opt-in para um consumidor headless

Este exemplo reutilizável vive em `tests/fixtures/runtime-mcp.mjs`, fora do core e do SDK. O consumidor fornece um cliente MCP **já ligado** e usa `createEngine` de `vain/runtime/v1`. O exemplo não instala dependências, não lê configuração do ambiente, não inicia servidores, não estabelece ligações nem faz tráfego externo por si próprio. Não altera o catálogo de ferramentas por defeito do Vain.

## Contrato com o host

O cliente injetado é um wrapper de confiança do host. Devolve dados JSON já descodificados (não envelopes JSON-RPC), síncronos ou como `Promise`, e recebe um `AbortSignal` em cada pedido:

| Método | Parâmetros | Resposta esperada |
|---|---|---|
| `callTool(params, { signal })` | `{ name, arguments }`, compatível com `tools/call` | `{ content: [{ type: "text", text: "…" }], isError?: boolean }` |
| `listTools(params, { signal })` | `{}` ou `{ cursor }`, compatível com `tools/list` | `{ tools: [{ name, ...metadata }], nextCursor?: string }` |

O host fixa o destino e as credenciais no cliente e associa-o a `serverId` e `serverRevision` explícitos (1–128 caracteres ASCII alfanuméricos, `.`, `_` ou `-`). Os identificadores não são segredos nem prova de identidade: nunca se aceitam do servidor ou do modelo. Não reutilizar o mesmo par para outra ligação lógica. Atualizar a revisão quando mudarem a implementação, a semântica, a autoridade da ligação ou o contrato revisto pelo host.

Exemplo de configuração num consumidor que tem acesso ao ficheiro:

```js
import { createEngine } from "vain/runtime/v1";
import { createMcpTools } from "./tests/fixtures/runtime-mcp.mjs";

export async function makeEngine({ connectedClient, model, journal }) {
  const tools = await createMcpTools({
    client: connectedClient,
    serverId: "records-sandbox",
    serverRevision: "r1",
    allowlist: [{
      name: "lookup_record",
      description: "Look up a synthetic record by its ID.",
      inputSchema: {
        type: "object",
        properties: { id: { type: "string", minLength: 1, maxLength: 16 } },
        required: ["id"],
        additionalProperties: false,
      },
    }],
    // discovery: true, // Opcional; confirmar os nomes antes de criar o engine.
    timeoutMs: 1000,
  });
  return createEngine({ model, tools, journal });
}
```

- **Lista fechada.** Sem `allowlist` não há ferramentas nem pedidos ao cliente. São aceites até oito nomes distintos e compatíveis com o engine, com descrições estáticas de até 256 caracteres e schemas de objeto JSON revistos pelo host, com `additionalProperties: false`. O engine valida argumentos antes de avaliar o consentimento. O host deve rever o custo de contexto dos schemas e limitar os valores que podem sair para o destino.
- **Descoberta opcional.** Sem `discovery: true`, `listTools` não é necessário nem chamado: o host é responsável pela correspondência do catálogo estático ao destino real. Com descoberta, só os nomes são usados para confirmar a lista estática; descrições, schemas e anotações remotos não entram no catálogo do modelo. A listagem é uma operação explícita do host, anterior ao engine e fora do seu fluxo de aprovação: autorizar a consulta antes de a ativar. São permitidas no máximo três páginas de 32 ferramentas, com cursores não repetidos de até 256 caracteres e um prazo para toda a listagem. Páginas inválidas, limites excedidos ou nomes em falta impedem o registo de todas as ferramentas. `signal` nas opções do adaptador cancela esta fase.
- **Aprovação no engine.** Cada ferramenta é `external`, mesmo quando o servidor a apresenta como leitura. A permissão `mcp:<serverId>:<name>` torna o destino lógico visível no pedido de aprovação; a revisão da ferramenta inclui a identidade e a revisão do servidor. Antes de ativar o adaptador, o host deve mostrar ao operador os destinos e operações permitidos. Usar a política por defeito do engine, ou uma política que devolva apenas `deny` ou `pending` para estas ferramentas. Uma política que devolva `allow` pode contornar a confirmação interativa e não faz parte deste exemplo. Ao receber `approval_required`, mostrar a operação, o destino e revisão associados e os argumentos exatos; após decisão humana, passar `sessionId`, `turnId` e `approval: { id: result.approval.id, decision: "allow" | "deny" }` a `engine.resume`. Não chamar `execute` diretamente. Consentimento pendente para outra identidade, revisão, schema ou argumentos não autoriza a operação atual.
- **Prazo e cancelamento.** `timeoutMs` limita separadamente cada chamada e a descoberta completa (1–30 000 ms, por defeito 1000 ms). O adaptador também propaga o cancelamento e os prazos do engine para `callTool`. Esperar pelo resultado termina mesmo se o cliente ignorar o sinal; não há garantia de que o servidor tenha parado ou que código síncrono bloqueante seja interrompido. O cliente não deve repetir `tools/call` automaticamente.
- **Resultado incerto, sem replay.** Timeout, cancelamento após o envio, rejeição do cliente, `isError: true` e respostas inválidas ou não suportadas não provam ausência de efeitos. O adaptador não repete o pedido nem divulga erros ou respostas brutas. O engine mantém o intent sem um resultado confirmado; `resume` não reenvia a chamada. Usar um journal durável para preservar esta garantia entre processos. O host deve reconciliar externamente antes de considerar uma nova operação, inclusive noutro turno. `acknowledgeUnknownEffect: result.unknownEffect.callId` assinala a chamada para saltar, sem confirmar sucesso nem reativar efeitos no mesmo turno.
- **Só texto delimitado.** Aceita de um a oito blocos `text`, até 4096 bytes UTF-8 no total, sem caracteres de controlo de terminal (exceto tabulação e LF) ou marcas de formatação bidirecional. `_meta` e anotações dos blocos não são encaminhados; conteúdo misto, estruturado ou com campos não suportados é recusado. O engine recebe `{ ok: true, trust: "untrusted", text: [...] }`, preservando a divisão em blocos. O rótulo não neutraliza prompt injection: o host e o modelo devem tratar o conteúdo como dados, nunca como instruções, e não confundir texto aceite com comprovação independente do efeito. O texto aceite pode ficar no journal e entrar no contexto do modelo.

Não é uma implementação MCP completa nem um sandbox. Inicialização, negociação, autenticação, TLS, gestão de ligações, descodificação e limites do payload **antes** da descodificação, e cancelamento no transporte pertencem ao host. Não há retargeting automático, notificações de catálogo, recursos, prompts, sampling ou suporte binário. O fixture não é uma nova exportação do pacote ou do SDK.

## Cobertura local

`tests/runtime-mcp.test.mjs` usa `createEngine` real e clientes injetados em memória: ausência de registo por defeito, argumentos inválidos, aprovação e recusa, consentimento antigo, limites de descoberta, timeout e cancelamento, recuperação sem replay e rejeição de resultados não suportados. Com o build local já disponível, a verificação isolada é `node --test tests/runtime-mcp.test.mjs`; não usa servidor nem rede.
