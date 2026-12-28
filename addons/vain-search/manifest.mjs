const search = {
  name: "vain_search",
  description: "Search workspace source with local token and character-ngram vector similarity.",
  inputSchema: {
    type: "object",
    properties: {
      query: { type: "string", minLength: 2, maxLength: 256 },
      path: { type: "string", maxLength: 1024 },
      limit: { type: "integer" },
    },
    required: ["query"],
    additionalProperties: false,
  },
};

export default {
  id: "vain-search",
  name: "Workspace search · local vectors",
  version: "1.0.0",
  sdkVersion: 1,
  entry: "entry.js",
  capabilities: [],
  contributions: { tools: [search], commands: [] },
  services: { search: ["."] },
};
