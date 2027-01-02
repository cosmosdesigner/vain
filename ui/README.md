# Interface experimental Vain / Toad

O launcher chama este ponto de entrada com o Python do ambiente que contém
`batrachian-toad==0.6.20` (incluindo Textual):

```sh
/absolute/venv/bin/python -I -B /absolute/checkout/ui/main.py \
  /absolute/node /absolute/checkout/build/ui-bridge/server.js \
  /absolute/workspace /absolute/state "" ""
```

O cliente não cria um host de terminal ou ficheiros ACP. Executa os seis
argumentos recebidos como `argv` do subprocesso, sem shell nem alteração de
diretório, e lê JSON-RPC por linhas via pipes. O ID retornado por `session/new`
permanece fixo na ligação; `_vain/state` é a fonte de verdade para sessão visível,
transcrição e folhas de decisão.

- **Enter** envia; **Alt+Enter**, **Shift+Enter** ou **Ctrl+J** inserem uma linha.
- **Ctrl+P** abre `/actions`; **Ctrl+T** abre modelos; **Ctrl+R** abre sessões;
  **Ctrl+G** abre contexto. Os comandos `/…` também funcionam no compositor.
- Na última linha visual do rascunho, **↓** passa para o botão `⋯`. Usa **←/→**
  para percorrer os controlos e **↑** para voltar ao editor.
- **↑/↓**, **Enter** e cliques permitem escolher. Numa lista, **↓** na última
  opção leva a **Fechar**; **Esc** também fecha a folha. As folhas normais
  devolvem o foco ao editor e preservam o rascunho.
- Nas aprovações, a recusa está selecionada por predefinição. Selecionar a opção
  de autorização apenas prepara o botão de confirmação; ler o âmbito e
  selecionar explicitamente **Confirmar autorização** é um passo separado.
  Depois de uma decisão, **↑** em **Voltar ao pedido** retoma a edição sem
  deixar que um **Enter** repetido envie o rascunho.
- **Ctrl+X** ou **Ctrl+C** cancela; **Ctrl+Q** ou `/quit` sai.
- A transcrição mostra Markdown sem abrir ligações externas, com cartões de
  ferramentas expansíveis. A navegação em folhas preserva o rascunho.

Teste local, a partir de `ui/`, usando o mesmo Python (a fixture não usa o
runtime real, estado persistente, credenciais ou rede):

```sh
/absolute/venv/bin/python -I -B -m unittest discover -s tests
```
