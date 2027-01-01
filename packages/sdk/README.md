# `@vain/sdk`

SDK público de add-ons. Use `@vain/sdk` para tipos e validação,
`@vain/sdk/schemas` para os schemas JSON e `@vain/sdk/bundle` para criar
pacotes portáveis em Node.js. Use `@vain/sdk/testing` para testar callbacks
portáveis com fixtures em memória. Para executar tarefas headless, use
`vain/runtime/v1`, um contrato separado e experimental.

## Testar um callback portável

```ts
import type { PortableAddon } from "@vain/sdk";
import { createPortableAddonHarness } from "@vain/sdk/testing";

const addon: PortableAddon = {
  invoke(_name, { path }, host) {
    return { ok: true, lines: host.read(String(path)).totalLines };
  },
};

const harness = createPortableAddonHarness(addon, {
  contributions: [{
    name: "count_lines",
    description: "Count lines in synthetic text",
    inputSchema: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
      additionalProperties: false,
    },
  }],
  fixtures: { reads: { "sample.txt": "first\nsecond\n" } },
});

harness.invoke("count_lines", { path: "sample.txt" }, { read: ["sample.txt"] });
// { ok: true, lines: 2 }
harness.history;
// [{ operation: "read", outcome: "allowed" }]
```

Pode usar as contribuições de ferramentas ou comandos do manifesto. O
`invoke` valida o input contra o respetivo schema antes de chamar o
callback. Cada chamada começa sem permissões; indique os paths exatos em
`read` e `search`, e conceda `storageRead` e `storageWrite` separadamente.
As permissões expiram quando o callback termina. `capability` indica se
há permissão, não se a fixture existe. Uma operação não autorizada lança
`PortableTestError` com o código `capability_denied`.

As fixtures de pesquisa são definidas por pares exatos de `path` e `query`,
com `entries` e `truncated` opcional. Para testar zero resultados, forneça
`entries: []`. Uma leitura ou pesquisa autorizada sem fixture lança
`fixture_missing`. O armazenamento é independente por harness, persiste
entre chamadas nesse harness e devolve `null` para chaves ausentes.
O histórico regista apenas o tipo e o resultado de cada operação, sem
paths, pesquisas, chaves ou valores.

**Não é uma sandbox.** O harness chama diretamente callbacks síncronos de
confiança no processo de testes. Não avalia código-fonte, não reproduz as
políticas do Vain nem acede a ficheiros, à rede ou a processos. O método
`host.process()` é sempre recusado; o callback continua a ter as permissões
normais do próprio processo de testes.

## Exemplo offline no checkout: contagem de palavras

No checkout do Vain, `packages/sdk/examples/word-count.ts` valida um manifesto
e declara uma ferramenta que conta palavras em texto fornecido, sem pedir
acesso a ficheiros, processos ou rede. O SDK empacota o manifesto e o script
num arquivo JSON; o host Vain é responsável pela validação de instalação
e pela execução do guest.

O tarball inclui o README, o manifesto do pacote, o JavaScript compilado e as
declarações TypeScript. Não inclui o código-fonte, o exemplo nem os testes.
Com as dependências do projeto disponíveis e Node.js 24+, a partir da raiz do checkout:

```sh
cd packages/sdk
node --run build:consumer
node .consumer-build/examples/word-count.js > word-count.vain-addon
node --run test
```

Os testes compilam um consumidor TypeScript que usa apenas os exports
públicos do pacote e executam o JavaScript produzido contra `dist`. Os scripts
usam o TypeScript já provisionado em `node_modules` na raiz do repositório, sem
recorrer a um compilador global, invocar o gestor de pacotes, instalar dependências
ou criar um lockfile no SDK.

## Compatibilidade e versões

O número da versão de `@vain/sdk` é independente de `sdkVersion: 1`,
que identifica o protocolo do manifesto portável. As versões menores do SDK
1.x podem acrescentar exports sem alterar os contratos existentes de
`@vain/sdk`, `@vain/sdk/bundle` e `@vain/sdk/schemas`. O novo subpath
`@vain/sdk/testing` é uma adição experimental para testes de autoria, não uma
alteração ao protocolo, e pode mudar entre versões menores. Fixe a versão exata
do SDK que testou se depender desse subpath e reveja as alterações antes de atualizar.
