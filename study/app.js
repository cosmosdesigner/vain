(function () {
  "use strict";

  const icons = {
    grid: '<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>',
    book: '<path d="M12 6a8 8 0 0 0-9-2v15a8 8 0 0 1 9 2 8 8 0 0 1 9-2V4a8 8 0 0 0-9 2Zm0 0v15"/>',
    branch: '<circle cx="6" cy="5" r="2"/><circle cx="18" cy="6" r="2"/><circle cx="6" cy="19" r="2"/><path d="M6 7v10m12-9a7 7 0 0 1-7 7H6"/>',
    cards: '<rect x="7" y="7" width="13" height="14" rx="2"/><path d="M17 3H5a2 2 0 0 0-2 2v12m8-5h5m-5 4h3"/>',
    search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 4 4"/>',
    menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
    arrow: '<path d="M4 12h15m-6-6 6 6-6 6"/>',
    back: '<path d="M20 12H5m6-6-6 6 6 6"/>',
    clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7v5l3 2"/>',
    check: '<path d="m5 12 4 4 10-10"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="m7 9 3 3-3 3m6 0h4"/>',
    model: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9 3v3m6-3v3M9 18v3m6-3v3M3 9h3m-3 6h3m12-6h3m-3 6h3"/><rect x="10" y="10" width="4" height="4" rx=".5"/>',
    shield: '<path d="m12 3 8 3v5c0 5-4 8-8 10-4-2-8-5-8-10V6l8-3Zm-3 9 2 2 4-4"/>',
    history: '<path d="M4 11a8 8 0 1 1 2 6m-2-2v4h4m4-11v4l3 2"/>',
    external: '<path d="M13 4h7v7m0-7-10 10m8-1v6a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h6"/>',
  };
  const icon = name => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${icons[name]}</svg>`;
  const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
  const text = value => String(value).replace(/[&<>"']/g, character => entities[character]);
  const paragraphs = value => value.trim().split(/\n\s*\n|\r?\n/).filter(Boolean).map(p => `<p>${text(p)}</p>`).join("");
  const byId = id => document.getElementById(id);
  const core = window.VainStudy;
  const lessons = Array.isArray(window.VAIN_LESSONS) ? window.VAIN_LESSONS : [];
  const progress = core.openProgress(lessons, () => window.localStorage);
  const view = byId("view");
  const search = byId("search");
  const menu = byId("menu-button");
  const labels = { inicio: "Visão geral", licoes: "Lições", licao: "Lições", fluxo: "Fluxo do Vain", pratica: "Prática de entrevista", pesquisa: "Pesquisa" };
  const lessonUrl = lesson => `#licao/${encodeURIComponent(lesson.id)}`;
  const practiceUrl = lesson => lesson ? `#pratica/${encodeURIComponent(lesson.id)}` : "#pratica";
  const practiceFilter = () => lessons.some(lesson => lesson.id === route.lessonId && lesson.questions.length) ? route.lessonId : "";
  const number = value => String(value).padStart(2, "0");
  const lessonCount = value => `${value} ${value === 1 ? "lição" : "lições"}`;
  const actionLink = (url, label, variant = "primary") => `<a class="button ${variant}" href="${text(url)}">${text(label)} ${icon("arrow")}</a>`;
  const intro = (eyebrow, title, lead) => `<header class="page-intro"><p class="eyebrow"><span></span>${text(eyebrow)}</p><h1>${text(title)}</h1><p>${text(lead)}</p></header>`;
  let route;
  let practice = { index: 0, revealed: false };
  let flow = { scenario: "answer", step: 0 };

  document.querySelectorAll("[data-icon]").forEach(node => { node.innerHTML = icon(node.dataset.icon); });

  function announce(message) { byId("announcement").textContent = message; }

  function updateProgress() {
    const count = progress.value.completed.length;
    byId("sidebar-count").textContent = `${count} de ${lessonCount(lessons.length)}`;
    byId("sidebar-progress").max = lessons.length || 1;
    byId("sidebar-progress").value = count;
    byId("storage-note").textContent = progress.persistent ? "Guardado neste navegador." : "O progresso só fica nesta página.";
  }

  function lessonRows(items) {
    if (!items.length) return '<p class="empty">Ainda não há lições disponíveis.</p>';
    return `<ol class="lesson-list">${items.map(lesson => {
      const complete = progress.value.completed.includes(lesson.id);
      return `<li><a class="lesson-row" href="${text(lessonUrl(lesson))}">
        <span class="lesson-index">${complete ? `${icon("check")}<span class="visually-hidden">Concluída</span>` : number(lessons.indexOf(lesson) + 1)}</span>
        <span class="lesson-row-text"><span class="lesson-category">${text(lesson.category)}</span><strong>${text(lesson.title)}</strong><span class="lesson-summary">${text(lesson.summary)}</span></span>
        <span class="lesson-duration">${icon("clock")} ${text(lesson.minutes)} min</span><span class="row-arrow">${icon("arrow")}</span>
      </a></li>`;
    }).join("")}</ol>`;
  }

  function dashboard() {
    const rec = core.recommendation(lessons, progress.value);
    const practiceCount = core.questionsFor(lessons).length;
    const cta = {
      start: "Começar a estudar", resume: "Retomar lição", next: "Continuar percurso",
    };
    const complete = progress.value.completed.length;
    return `<section class="hero">
      <div class="hero-copy"><p class="eyebrow"><span></span> MANUAL DE CAMPO / VAIN</p>
        <h1>Estuda o Vain<span class="brand-cursor">.</span></h1>
        <p>Do pedido no terminal ao resultado verificável. Aprende como o agente escolhe modelos, governa ferramentas e regista o trabalho.</p>
        <div class="hero-actions">${rec.lesson ? actionLink(lessonUrl(rec.lesson), cta[rec.kind]) : rec.kind === "review" ? actionLink("#licoes", "Rever as lições") : ""}
          <a class="text-link" href="#fluxo">${icon("branch")} Explorar o fluxo</a></div>
      </div>
      <figure class="hero-art" aria-hidden="true"><img src="branch.svg" alt="" width="540" height="330"><figcaption><span>FIG. 01</span> A ANATOMIA DE UM TURNO</figcaption></figure>
    </section>
    <section class="dashboard-status" aria-label="Resumo do percurso">
      <div class="status-item"><span class="tile-icon">${icon("book")}</span><div><span class="metric-label">PERCURSO</span><strong>${lessonCount(lessons.length)}</strong></div></div>
      <div class="status-item"><span class="tile-icon">${icon("check")}</span><div><span class="metric-label">CONCLUÍDAS</span><strong>${complete} <span>de ${lessons.length}</span></strong></div></div>
      <div class="status-item"><span class="tile-icon">${icon("cards")}</span><div><span class="metric-label">ENTREVISTA</span><strong>${practiceCount} ${practiceCount === 1 ? "pergunta" : "perguntas"}</strong></div></div>
    </section>
    <div class="dashboard-columns">
      <section aria-labelledby="path-title"><div class="section-head"><div><p class="eyebrow">01 / PERCURSO</p><h2 id="path-title">Lições do guia</h2></div><a class="text-link" href="#licoes">Ver todas ${icon("arrow")}</a></div>
        ${lessonRows(lessons.slice(0, 4))}
      </section>
      <aside class="dashboard-aside" aria-label="Recursos de estudo"><div class="section-head"><div><p class="eyebrow">02 / LABORATÓRIO</p><h2>Do saber ao explicar</h2></div></div>
        <a class="resource" href="#fluxo"><span class="tile-icon">${icon("branch")}</span><strong>Anatomia de um turno</strong><p>Segue dois pedidos e vê onde o percurso muda.</p><span class="resource-link">Abrir diagrama ${icon("arrow")}</span></a>
        <a class="resource" href="#pratica"><span class="tile-icon">${icon("cards")}</span><strong>Simular uma entrevista</strong><p>Responde em voz alta, compara e decide o que rever.</p><span class="resource-link">Praticar respostas ${icon("arrow")}</span></a>
      </aside>
    </div>`;
  }

  function sources(paths) {
    return paths.map(path => {
      const url = core.sourceUrl(path);
      return `<li>${url ? `<a href="${text(url)}"><code>${text(path)}</code>${icon("external")}</a>` : `<code>${text(path)}</code>`}</li>`;
    }).join("");
  }

  function lessonPage(lesson) {
    if (!lesson) return `${intro("PERCURSO", "Lição não encontrada", "Esta lição não está disponível nesta cópia do guia.")}${actionLink("#licoes", "Voltar às lições")}`;
    const index = lessons.indexOf(lesson);
    const complete = progress.value.completed.includes(lesson.id);
    const previous = lessons[index - 1];
    const next = lessons[index + 1];
    return `<a class="text-link back-link" href="#licoes">${icon("back")} Todas as lições</a>
      ${intro(`LIÇÃO ${number(index + 1)} / ${lesson.category}`, lesson.title, lesson.summary)}
      <div class="lesson-meta"><span>${icon("clock")} ${text(lesson.minutes)} min de leitura</span>${complete ? `<span class="complete">${icon("check")} Concluída</span>` : ""}</div>
      <div class="reading-layout">
        <article class="reading" aria-label="Conteúdo da lição">
          ${lesson.sections.map((section, i) => `<section id="section-${i}" tabindex="-1"><h2>${text(section.title)}</h2>${paragraphs(section.body)}</section>`).join("")}
          <section class="lesson-actions" aria-label="Ações da lição">
            <button type="button" class="button primary" id="toggle-complete" data-action="complete">${icon("check")} ${complete ? "Anular conclusão" : "Marcar como concluída"}</button>
            ${lesson.questions.length ? actionLink(practiceUrl(lesson), "Praticar esta lição", "secondary") : ""}
          </section>
          <nav class="lesson-pagination" aria-label="Lições adjacentes">
            ${previous ? `<a href="${text(lessonUrl(previous))}">${icon("back")} <span>Anterior<br><strong>${text(previous.title)}</strong></span></a>` : "<span></span>"}
            ${next ? `<a href="${text(lessonUrl(next))}"><span>Seguinte<br><strong>${text(next.title)}</strong></span> ${icon("arrow")}</a>` : ""}
          </nav>
        </article>
        <aside class="reading-aside" aria-label="Referências da lição">
          ${lesson.sections.length ? `<div class="reference"><h2>Nesta lição</h2><ol class="contents-list">${lesson.sections.map((section, i) =>
            `<li><button type="button" data-action="section" data-index="${i}"><span>${number(i + 1)}</span>${text(section.title)}</button></li>`).join("")}</ol></div>` : ""}
          ${lesson.sources.length ? `<div class="reference"><h2>Fontes no repositório</h2><ul class="source-list">${sources(lesson.sources)}</ul></div>` : ""}
        </aside>
      </div>`;
  }

  function practicePage() {
    const filter = practiceFilter();
    const queue = core.questionsFor(lessons, filter);
    const card = queue[practice.index];
    const results = progress.value.assessments;
    const known = queue.filter(question => results[question.key] === "known").length;
    const review = queue.filter(question => results[question.key] === "review").length;
    const evaluated = card && results[card.key];
    return `${intro("LABORATÓRIO / RECORDAÇÃO ATIVA", "Prática de entrevista", "Formula a tua resposta antes de revelar a referência. Depois, assinala o que já sabes explicar e o que precisas de rever.")}
      <div class="practice-toolbar"><label for="practice-filter">Filtrar por lição</label><select id="practice-filter">
        <option value="">Todas as lições</option>${lessons.filter(lesson => lesson.questions.length).map(lesson => `<option value="${text(lesson.id)}"${filter === lesson.id ? " selected" : ""}>${text(lesson.title)}</option>`).join("")}
      </select><p class="practice-totals">${known} ${known === 1 ? "dominada" : "dominadas"} <span>·</span> ${review} a rever</p></div>
      ${card ? `<article class="practice-card" aria-labelledby="question-title">
        <div class="practice-card-top"><p class="eyebrow">PERGUNTA ${number(practice.index + 1)} / ${number(queue.length)}</p><a class="text-link" href="${text(lessonUrl(card.lesson))}">${text(card.lesson.title)} ${icon("arrow")}</a></div>
        <h2 id="question-title" tabindex="-1">${text(card.q)}</h2>
        ${evaluated ? `<p class="assessment-label">Autoavaliação: ${evaluated === "known" ? "Consigo explicar" : "Preciso de rever"}</p>` : ""}
        ${practice.revealed ? `<div class="answer" id="practice-answer" tabindex="-1"><h3>Resposta de referência</h3>${paragraphs(card.a)}</div>
          <div class="assessment"><span>Como correu?</span>
            <button type="button" id="assess-review" class="button secondary" data-action="assess" data-result="review" aria-pressed="${evaluated === "review"}">Preciso de rever</button>
            <button type="button" id="assess-known" class="button secondary" data-action="assess" data-result="known" aria-pressed="${evaluated === "known"}">${icon("check")} Consigo explicar</button>
          </div>`
          : `<button type="button" class="button primary" data-action="reveal">Revelar resposta ${icon("arrow")}</button>`}
      </article>
      <div class="practice-pagination"><button type="button" class="button secondary" data-action="question" data-offset="-1"${practice.index === 0 ? " disabled" : ""}>${icon("back")} Anterior</button>
        <button type="button" class="button secondary" data-action="question" data-offset="1"${practice.index === queue.length - 1 ? " disabled" : ""}>Seguinte ${icon("arrow")}</button></div>`
        : '<p class="empty">Não há perguntas de prática disponíveis.</p>'}`;
  }

  const steps = [
    { title: "Terminal", icon: "terminal", source: "src/terminal/conversation.ts", answer: "O terminal entrega o pedido à aplicação diária. Num pedido explicativo, o modo Ask permite inspeção, não alterações nem execução de comandos.", tool: "O terminal entrega o pedido à aplicação diária. Um pedido explícito para executar testes pode ser encaminhado em modo Code; isso ainda não autoriza um comando." },
    { title: "Seleção", icon: "branch", source: "src/core/routing.ts", answer: "A seleção verifica a elegibilidade do modelo para o pedido e o contexto disponível. Uma escolha explícita (pin) não contorna as verificações de elegibilidade.", tool: "Para um pedido de execução, a aplicação inclui a capacidade de executar na seleção. O modelo e o contexto têm de ser elegíveis antes de o turno avançar." },
    { title: "Modelo", icon: "model", source: "src/core/coding-turn.ts", answer: "Neste exemplo, o modelo devolve uma resposta completa em texto, sem pedir uma ferramenta. O turno segue para o registo sem passar por uma ação no workspace.", tool: "Neste exemplo, o modelo propõe uma chamada à ferramenta run. Uma proposta numa resposta em curso ou truncada não é, por si só, uma chamada executável." },
    { title: "Ferramentas", icon: "shield", source: "src/host/coding-application.ts", answer: "Este ramo não é usado neste exemplo. Noutro pedido em modo Ask, o modelo pode usar ferramentas de inspeção que a política permita.", tool: "O anfitrião verifica a política e exige aprovação para o comando. Uma recusa impede a execução. Se a chamada for autorizada e executada, o resultado regressa ao ciclo do modelo." },
    { title: "Registo", icon: "history", source: "src/host/sqlite-session-store.ts", answer: "Numa sessão durável, os eventos do turno e a resposta ficam no registo. Uma afirmação do modelo, por si só, não prova que o código foi verificado.", tool: "Numa sessão durável, a aprovação, a intenção antes da execução e o resultado são registados. Confirma o resultado da ferramenta antes de afirmares que os testes passaram." },
  ];

  function flowPage() {
    const { scenario, step } = flow;
    const active = steps[step];
    const answer = scenario === "answer";
    return `${intro("LABORATÓRIO / DIAGRAMA INTERATIVO", "Anatomia de um turno", "Escolhe um cenário e percorre as etapas. O diagrama compara dois percursos possíveis, sem executar comandos ou contactar modelos.")}
      <div class="flow-workbench">
        <div class="flow-header"><div><p class="eyebrow">SELECIONA UM CENÁRIO</p><div class="segmented" role="group" aria-label="Cenário do turno">
          <button type="button" id="flow-answer" data-action="scenario" data-scenario="answer" aria-pressed="${answer}">Resposta direta</button>
          <button type="button" id="flow-tool" data-action="scenario" data-scenario="tool" aria-pressed="${!answer}">Com ferramenta</button>
        </div></div><p class="sample"><span>EXEMPLO DE PEDIDO</span> «${answer ? "Explica o que é uma sessão durável." : "Executa os testes do projeto."}»</p></div>
        <div class="flow-diagram ${answer ? "flow-direct" : "flow-tool"}">
          <svg class="flow-wires" viewBox="0 0 1000 100" preserveAspectRatio="none" aria-hidden="true"><path d="M100 60H500"/><path class="wire-tools" d="M500 60H900"/><path class="wire-bypass" d="M500 60C565 60 548 8 625 8H775C852 8 835 60 900 60"/><path class="wire-loop" d="M700 60C700 92 655 92 625 92H590C530 92 500 92 500 60"/></svg>
          <ol class="flow-steps" aria-label="Etapas do turno">${steps.map((item, index) =>
            `<li><button type="button" id="step-${index}" data-action="step" data-index="${index}" aria-pressed="${index === step}" aria-controls="flow-detail"${answer && index === 3 ? ' class="bypassed"' : ""}><span class="step-number">${number(index + 1)}</span><span class="step-icon">${icon(item.icon)}</span><strong>${item.title}</strong>${answer && index === 3 ? '<small>Não usado</small>' : ""}</button></li>`).join("")}</ol>
        </div>
        <p class="flow-legend">${answer ? "A resposta direta segue para o registo sem passar pelas ferramentas." : "Quando a chamada é executada, o resultado regressa ao modelo."}</p>
        <section class="flow-detail" id="flow-detail" aria-labelledby="flow-detail-title">
          <span class="tile-icon">${icon(active.icon)}</span><div><p class="eyebrow">ETAPA ${number(step + 1)} / ${number(steps.length)}</p><h2 id="flow-detail-title">${active.title}</h2><p>${active[scenario]}</p>
          <ul class="source-list">${sources([active.source])}</ul></div>
        </section>
      </div>`;
  }

  function searchPage(query) {
    const results = core.searchLessons(lessons, query);
    return `${intro("PROCURAR NO GUIA", "Pesquisar lições", "Pesquisa por termos no conteúdo, títulos, perguntas ou caminhos das fontes.")}
      ${query.trim() ? `<h2 class="results-heading">${lessonCount(results.length)} ${results.length === 1 ? "encontrada" : "encontradas"} para «${text(query)}»</h2>
        ${results.length ? lessonRows(results) : '<p class="empty">Nenhuma lição corresponde a todos os termos. Experimenta uma pesquisa mais curta.</p>'}`
        : '<p class="empty">Escreve um termo no campo de pesquisa acima.</p>'}`;
  }

  function render() {
    const page = route.page;
    const lesson = lessons.find(item => item.id === route.id);
    const title = lesson?.title ?? labels[page];
    document.title = `Vain — ${title}`;
    byId("breadcrumb").textContent = labels[page];
    document.querySelectorAll("[data-nav]").forEach(link => {
      if (link.dataset.nav === (page === "licao" ? "licoes" : page)) {
        link.setAttribute("aria-current", page === "licao" ? "location" : "page");
      } else link.removeAttribute("aria-current");
    });
    updateProgress();
    switch (page) {
      case "licoes": view.innerHTML = intro("PERCURSO / BIBLIOTECA", "Lições do guia", "Segue a ordem do percurso ou escolhe um tema para rever.") + lessonRows(lessons); break;
      case "licao": view.innerHTML = lessonPage(lesson); break;
      case "pratica": view.innerHTML = practicePage(); break;
      case "fluxo": view.innerHTML = flowPage(); break;
      case "pesquisa": view.innerHTML = searchPage(route.query); break;
      default: view.innerHTML = dashboard();
    }
  }

  function setMenu(open) {
    document.body.classList.toggle("menu-open", open);
    menu.setAttribute("aria-expanded", String(open));
  }

  function navigate(focus) {
    const next = core.parseRoute(window.location.hash);
    if (next.page === "pratica" && (route?.page !== "pratica" || route.lessonId !== next.lessonId)) {
      practice = { index: 0, revealed: false };
    }
    route = next;
    if (route.page === "licao" && lessons.some(lesson => lesson.id === route.id) && progress.value.last !== route.id) {
      progress.update({ last: route.id });
    }
    search.value = route.page === "pesquisa" ? route.query : "";
    setMenu(false);
    render();
    if (focus) {
      const heading = view.querySelector("h1");
      heading.tabIndex = -1;
      heading.focus({ preventScroll: true });
      window.scrollTo(0, 0);
    }
  }

  byId("search-form").addEventListener("submit", event => {
    event.preventDefault();
    const hash = `#pesquisa/${encodeURIComponent(search.value.trim())}`;
    if (window.location.hash === hash) navigate(true);
    else window.location.hash = hash;
  });
  document.querySelector(".skip-link").addEventListener("click", event => {
    event.preventDefault();
    byId("main").focus();
  });
  menu.addEventListener("click", () => {
    const open = menu.getAttribute("aria-expanded") !== "true";
    setMenu(open);
    if (open) (document.querySelector(".navigation a[aria-current]") ?? document.querySelector(".navigation a")).focus();
  });
  byId("sidebar").addEventListener("click", event => {
    const link = event.target.closest("a");
    if (link && link.hash === window.location.hash) navigate(true);
  });
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && menu.getAttribute("aria-expanded") === "true") {
      setMenu(false);
      if (menu.getClientRects().length) menu.focus();
    }
    if (event.key === "/" && !event.ctrlKey && !event.metaKey && !event.altKey &&
        !event.target.matches("input, textarea, select, [contenteditable]")) {
      event.preventDefault();
      setMenu(false);
      search.focus();
    }
  });
  view.addEventListener("change", event => {
    if (event.target.id !== "practice-filter") return;
    const lesson = lessons.find(item => item.id === event.target.value);
    window.location.hash = practiceUrl(lesson);
  });
  view.addEventListener("click", event => {
    const button = event.target.closest("button[data-action]");
    if (!button) return;
    const { action, index, offset, result, scenario } = button.dataset;
    if (action === "section") {
      byId(`section-${index}`).focus({ preventScroll: true });
      byId(`section-${index}`).scrollIntoView();
    } else if (action === "complete") {
      const completed = progress.value.completed;
      const wasComplete = completed.includes(route.id);
      progress.update({ completed: wasComplete ? completed.filter(id => id !== route.id) : [...completed, route.id] });
      render();
      byId("toggle-complete").focus({ preventScroll: true });
      announce(wasComplete ? "Conclusão anulada." : "Lição concluída.");
    } else if (action === "reveal") {
      practice.revealed = true;
      render();
      byId("practice-answer").focus();
    } else if (action === "question") {
      practice = { index: practice.index + Number(offset), revealed: false };
      render();
      byId("question-title").focus();
    } else if (action === "assess") {
      const card = core.questionsFor(lessons, practiceFilter())[practice.index];
      if (!card || !practice.revealed) return;
      progress.update({ assessments: { ...progress.value.assessments, [card.key]: result } });
      render();
      byId(`assess-${result}`).focus({ preventScroll: true });
      announce("Autoavaliação atualizada.");
    } else if (action === "scenario" || action === "step") {
      if (action === "scenario") flow.scenario = scenario;
      else flow.step = Number(index);
      render();
      byId(button.id).focus({ preventScroll: true });
      announce(`Etapa ${flow.step + 1}: ${steps[flow.step].title}. ${steps[flow.step][flow.scenario]}`);
    }
  });
  window.addEventListener("hashchange", () => navigate(true));
  navigate(false);
}());
