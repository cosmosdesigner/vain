// Curated project history. The SQLite snapshot contains aggregates only.
window.VAIN_LESSONS.splice(1, 0,
  {
    id: "sessoes-reais-do-vain",
    title: "O que as sessões reais mostram",
    category: "História do projeto",
    summary: "Lê o journal como evidência de execução e aprende a não confundir um turno concluído com uma tarefa verificada.",
    minutes: 9,
    sections: [
      {
        title: "Uma fotografia do uso real",
        body: "Uma consulta SQLite só de leitura, limitada ao workspace do Vain, encontrou 22 sessões, 54 turnos e 54 eventos finais: 35 completed, 15 blocked, 3 cancelled e 1 failed. Foram também registados 27 eventos de compactação. É uma fotografia do journal local, não uma atualização em tempo real. O site não inclui transcrições, instruções, argumentos de ferramentas, resultados de comandos ou identificadores das sessões.",
      },
      {
        title: "O que os números permitem dizer",
        body: "Os turnos não são tarefas independentes e podem pertencer à mesma sessão. Um estado blocked pode ser uma recusa esperada pela política; não é automaticamente um erro do modelo. Um evento de compactação não prova perda de decisões, nem equivale a uma sessão compactada. E completed é um estado do turno: para verificar uma alteração, é preciso ligar o diff às verificações que correram sobre a versão certa. Não apresentes 35/54 como taxa de sucesso do Vain.",
      },
      {
        title: "Como preparar um caso da tua autoria",
        body: "Escolhe localmente uma sessão útil com /sessions e abre /details. Anota com as tuas palavras: (1) o objetivo e o que estava fora do âmbito, (2) a decisão que tomaste e a alternativa rejeitada, (3) um resultado observável — por exemplo, um diff ou um teste posterior à edição — e (4) o que continuou por verificar. Se houve interrupção, separa o estado do turno do estado dos efeitos. Liga a história a um teste ou commit, sem levar texto privado para a entrevista.",
      },
    ],
    sources: ["daily-interface.md", "src/host/sqlite-session-store.ts", "src/sdk/index.ts", "durable-sessions.md"],
    questions: [
      { q: "Qual é a diferença entre completed e changed_verified?", a: "O primeiro descreve como terminou o turno. O segundo descreve uma alteração sustentada por verificações aplicáveis. Para o defender, mostra as alterações, o âmbito das verificações e a evidência de que correram sobre a versão alterada." },
      { q: "Consegues concluir que um modelo é melhor com estes dados?", a: "Não. O uso real não controla modelo, tarefa, dificuldade ou condições. Para essa conclusão, preciso de casos emparelhados, critérios independentes e denominadores explícitos; devo registar também bloqueios esperados e casos sem evidência." },
    ],
  },
  {
    id: "objetivos-decisoes-e-evolucao",
    title: "Objetivos e decisões: do terminal ao runtime",
    category: "História do projeto",
    summary: "Reconstrói a evolução do Vain a partir do código, dos commits e dos critérios que ainda faltam cumprir.",
    minutes: 15,
    sections: [
      {
        title: "Objetivo inicial: trabalhar no terminal sem ceder controlo",
        body: "O Vain nasceu como agente de programação local-first: pesquisar, editar e verificar num workspace existente, com inferência local por defeito, aprovação de efeitos sensíveis e registo durável. O roadmap de adoção diária propõe começar no Mac em personal e depois em work local-only. A meta não é maximizar ações autónomas: é preservar alterações do utilizador, expor a evidência e tornar uma interrupção recuperável.",
      },
      {
        title: "Decisão 1 — recuperar sem fingir execução exatamente uma vez",
        body: "O journal distingue a intenção de um efeito do seu resultado. Depois de uma interrupção, o patch é reconciliado com o estado do ficheiro. Um comando iniciado sem resultado registado pode já ter tido efeitos; a retoma não o corre novamente por defeito. A alternativa, repetir tudo para simplificar o fluxo, melhora a aparência da retoma mas pode duplicar efeitos. O cutover documenta uma retoma e migração de uma fixture SQLite v1; isso não equivale a provar rollback com um executável antigo nem resistência a perda de energia.",
      },
      {
        title: "Decisão 2 — não confundir atividade com progresso",
        body: "O commit ee4df0e passou a representar uma ronda vazia do modelo como um bloqueio com diagnóstico em vez de lançar uma exceção. O commit 8ab2ba1 acrescentou deteção de estagnação com testes do ciclo e do tracker. Conta esta evolução como uma decisão sobre estados e sinais observáveis, não como prova de que o Ollama deixou de falhar. O relatório de cutover documenta sucesso num caso DTO em Ollama, mas também inconsistência em execuções reais e uma comparação ainda não medida com o OpenChamber.",
      },
      {
        title: "Decisão 3 — evoluir para uma API headless sem criar outro motor",
        body: "O roadmap do runtime separa a política e o ciclo de execução das convenções específicas de coding. O commit db3a0e4 introduziu runtime e orquestração em src/runtime, a API pública vain/runtime/v1 e uma fixture de documentos em memória. Em vez de obrigar um consumidor a pilotar a TUI ou a trazer uma equipa fixa, o runtime pode executar diretamente ou delegar segundo um plano validado. Um agente é uma definição declarativa; não é código executável gerado nem obtém permissões ao ser registado. O SDK de add-ons resolve um problema diferente.",
      },
      {
        title: "Objetivo seguinte — provar adoção, não só a integração",
        body: "Depois de db3a0e4, 29515b9 acrescentou OpenRouter como provider remoto opcional. Aumentar a cobertura de adapters não resolve a eficácia do modelo local nem valida adoção diária. O protocolo de piloto define 12 tentativas, critérios independentes, dez dias úteis e gates; está marcado NOT TESTED. Na entrevista, distingue comportamento implementado, evidência determinística, piloto real e trabalho futuro. Não atribuas a ti próprio uma decisão só porque a consegues explicar: prepara o teu contributo concreto.",
      },
    ],
    sources: ["vain-daily-harness-roadmap.md", "cutover-report.md", "durable-sessions.md", "src/core/progress-tracker.ts", "tests/progress-tracker.test.mjs", "vain-agent-runtime-roadmap.md", "src/runtime/v1.ts", "tests/fixtures/runtime-documents.mjs", "runtime-pilot.md"],
    questions: [
      { q: "Porque não reexecutar automaticamente um comando interrompido?", a: "O journal pode provar que foi iniciada a operação, não que os seus efeitos foram revertidos. A repetição silenciosa pode duplicá-los. A opção defensável é identificar o efeito como desconhecido, inspecionar o resultado e, quando fizer sentido, pedir nova aprovação para uma nova tentativa." },
      { q: "O que ainda impediria promover o Vain a ferramenta diária?", a: "Sem um piloto concluído com o candidato exato e casos reais controlados, não tenho evidência de consistência. Exigiria verificação independente, zero replays indevidos de efeitos desconhecidos, gates da release e observação em uso diário; não usaria uma boa demo ou fixtures como substituto." },
    ],
  }
);
