const stop = new Set(["the", "and", "for", "from", "with", "that", "this", "are", "was", "is", "to", "of", "in", "on", "a", "an"]);
const dimensions = 512;

function hash(text) {
  let value = 2166136261;
  for (let i = 0; i < text.length; i++) value = Math.imul(value ^ text.charCodeAt(i), 16777619);
  return value >>> 0;
}

function vector(text) {
  const result = new Map();
  const tokens = text.toLowerCase().match(/[a-z0-9_$]+/g) || [];
  const add = (feature, weight) => {
    const bucket = hash(feature) % dimensions;
    result.set(bucket, (result.get(bucket) || 0) + weight);
  };
  for (const token of tokens) {
    if (token.length > 1 && !stop.has(token)) add(`t:${token}`, 2);
    const padded = `_${token}_`;
    for (let i = 0; i + 3 <= padded.length; i++) add(`g:${padded.slice(i, i + 3)}`, 1);
  }
  return result;
}

function similarity(left, right) {
  let dot = 0, leftNorm = 0, rightNorm = 0;
  for (const value of left.values()) leftNorm += value * value;
  for (const [key, value] of right) {
    rightNorm += value * value;
    dot += value * (left.get(key) || 0);
  }
  return leftNorm && rightNorm ? dot / Math.sqrt(leftNorm * rightNorm) : 0;
}

globalThis.vainAddon = {
  invoke(name, input, host) {
    if (name !== "vain_search") return { ok: false, error: "Unknown search operation" };
    const query = input.query.trim();
    const root = input.path || ".";
    const limit = Math.max(1, Math.min(Number.isInteger(input.limit) ? input.limit : 5, 10));
    const queryVector = vector(query);
    const terms = [...new Set(query.toLowerCase().match(/[a-z0-9_$]{2,}/g) || [])].slice(0, 8);
    const matches = new Map();
    let truncated = false;
    for (const term of terms.length ? terms : [query]) {
      const result = host.search(root, term);
      truncated ||= result.truncated;
      for (const item of result.entries) {
        const key = `${item.path}:${item.line}`;
        if (!matches.has(key)) matches.set(key, item);
      }
    }
    const ranked = [...matches.values()].map((item) => ({
      path: item.path,
      line: item.line,
      score: Number(similarity(queryVector, vector(`${item.path}\n${item.text || ""}`)).toFixed(4)),
      excerpt: (item.text || "").slice(0, 1200),
    }));
    ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path) || a.line - b.line);
    return {
      ok: true,
      method: "local sparse token and character-ngram vectors (no model or network)",
      examinedMatches: matches.size,
      truncated,
      results: ranked.slice(0, limit),
    };
  },
};
