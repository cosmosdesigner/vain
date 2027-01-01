# Vain — Caso de engenharia e guia

Abre [`index.html`](index.html) diretamente no navegador (`file://`) para
apresentar o caso de engenharia. Não precisa de rede, servidor, instalação ou
build.

## Apresentação

O caso abre com o mapa do SDK. O seletor C4 mostra quatro ampliações do sistema:
contexto, contentores, componentes do host e código da fronteira portátil. Os
diagramas são SVG locais; em ecrãs estreitos, a área focável desliza na
horizontal. O fluxo navegável que se segue liga cada etapa aos contratos,
permissões, consumidores e fontes no repositório. O mapa funciona sem JavaScript.

A demonstração é sintética: permite comparar aprovação, recusa e interrupção
sem executar comandos, contactar modelos, abrir sessões ou guardar escolhas.
Sem JavaScript, os três desfechos continuam legíveis. As medições PTY e os
replays com respostas controladas vêm do relatório de cutover e estão separados
da simulação.

Para partilhar apenas a apresentação, copia `index.html`, `showcase.css`,
`showcase.js` e `mark.svg` para a mesma pasta e abre `index.html`. Não partilhes
a pasta `study/` completa: o guia e os seus dados históricos não são
necessários nem estão ligados a partir da apresentação. Os links de evidência
com `../` só abrem se os ficheiros de referência do repositório estiverem nos
caminhos relativos originais; a apresentação e a demonstração funcionam sem eles.

## Guia complementar

Abre [`guia.html`](guia.html) separadamente, com JavaScript. O guia mantém as
lições, pesquisa, diagrama interativo e prática. Guarda o progresso no
`localStorage` do navegador com a chave `vain-study:v1`, quando disponível;
caso contrário, o progresso fica em memória. Os agregados históricos existem
só no guia, não são uma taxa de sucesso e não incluem ligações para sessões reais.

## Validação

A partir da raiz do repositório:

```sh
node --test study/*.test.*
```

Os testes verificam o isolamento do guia, os assets, as âncoras, as referências
locais, os controlos e SVG do C4 e o contexto das medições. Executam o script
real da demonstração com uma interface DOM mínima e exercitam o arranque do guia,
as suas rotas, pesquisa e progresso.
Não substituem a validação num navegador:

1. Abrir `study/index.html` via `file://`, sem rede, e confirmar a navegação e
   o desenho em largura móvel e desktop.
2. No mapa, usar Tab e as setas para percorrer os quatro níveis C4. Em móvel,
   deslizar em cada diagrama; com teclado, focar a área e usar as setas.
   Seguir as ligações do fluxo e confirmar a leitura dos detalhes sem JavaScript.
3. Na demonstração, usar Tab e as setas para trocar de desfecho; confirmar a
   atualização de cada resultado e dos respetivos links de evidência. Desativar
   JavaScript e confirmar que os três desfechos ficam disponíveis.
4. Abrir `study/guia.html` diretamente, com JavaScript, e confirmar que abrem
   uma lição, uma pesquisa, o fluxo e o link de regresso à apresentação.
