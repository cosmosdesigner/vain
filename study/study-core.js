(function () {
  "use strict";

  const storageKey = "vain-study:v1";
  const pages = new Set(["inicio", "licoes", "fluxo", "pratica", "pesquisa"]);

  function parseRoute(hash) {
    const [page, ...rest] = hash.replace(/^#/, "").split("/");
    let value;
    try { value = decodeURIComponent(rest.join("/")); }
    catch { return { page: "inicio" }; }
    if (page === "licao" && value) return { page, id: value };
    if (page === "pesquisa") return { page, query: value };
    if (page === "pratica") return { page, lessonId: value };
    return { page: pages.has(page) ? page : "inicio" };
  }

  function normalize(value) {
    return value.normalize("NFD").replace(/\p{M}/gu, "").toLocaleLowerCase("pt-PT");
  }

  function searchLessons(lessons, query) {
    const words = normalize(query).trim().split(/\s+/).filter(Boolean);
    if (!words.length) return [];
    return lessons.filter(lesson => {
      const text = normalize([
        lesson.title, lesson.category, lesson.summary, ...lesson.sources,
        ...lesson.sections.flatMap(section => [section.title, section.body]),
        ...lesson.questions.flatMap(question => [question.q, question.a]),
      ].join(" "));
      return words.every(word => text.includes(word));
    });
  }

  function questionsFor(lessons, lessonId = "") {
    return lessons.filter(lesson => !lessonId || lesson.id === lessonId).flatMap(lesson =>
      lesson.questions.map((question, index) => ({
        ...question, key: JSON.stringify([lesson.id, index]), lesson,
      }))
    );
  }

  function sanitizeProgress(value, lessons) {
    const input = value && typeof value === "object" ? value : {};
    const ids = new Set(lessons.map(lesson => lesson.id));
    const keys = new Set(questionsFor(lessons).map(question => question.key));
    return {
      last: ids.has(input.last) ? input.last : null,
      completed: [...new Set((Array.isArray(input.completed) ? input.completed : []).filter(id => ids.has(id)))],
      assessments: Object.fromEntries(Object.entries(input.assessments ?? {}).filter(
        ([key, result]) => keys.has(key) && (result === "known" || result === "review")
      )),
    };
  }

  function openProgress(lessons, getStorage) {
    let storage;
    let value = sanitizeProgress(null, lessons);
    try {
      storage = getStorage();
      value = sanitizeProgress(JSON.parse(storage?.getItem(storageKey) ?? "null"), lessons);
    } catch (error) {
      if (!(error instanceof SyntaxError)) storage = undefined;
    }
    return {
      get persistent() { return Boolean(storage); },
      get value() { return value; },
      update(changes) {
        value = sanitizeProgress({ ...value, ...changes }, lessons);
        try { storage?.setItem(storageKey, JSON.stringify(value)); }
        catch { storage = undefined; }
        return value;
      },
    };
  }

  function recommendation(lessons, progress) {
    const last = lessons.find(lesson => lesson.id === progress.last);
    if (last && !progress.completed.includes(last.id)) return { kind: "resume", lesson: last };
    const next = lessons.find(lesson => !progress.completed.includes(lesson.id));
    if (next) return { kind: last || progress.completed.length ? "next" : "start", lesson: next };
    return { kind: lessons.length ? "review" : "empty" };
  }

  function sourceUrl(path) {
    const parts = path.split("/");
    if (parts.some(part => !part || part.startsWith(".") || /[\\:%?#\s\u0000-\u001f]/u.test(part))) return null;
    if (["state", "node_modules"].includes(parts[0])) return null;
    return `../${parts.map(encodeURIComponent).join("/")}`;
  }

  const api = { parseRoute, searchLessons, questionsFor, openProgress, recommendation, sourceUrl };
  if (typeof module === "object" && module.exports) module.exports = api;
  else window.VainStudy = api;
}());
