const generate = {
  name: "vain_docs",
    description: "Generate a Markdown API reference draft from one source file and its documentation comments.",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", maxLength: 1024 }, title: { type: "string", maxLength: 120 } },
    required: ["path"],
    additionalProperties: false,
  },
};

export default {
  id: "vain-docs",
  name: "Source documentation · Markdown",
  version: "1.0.0",
  sdkVersion: 1,
  entry: "entry.js",
  capabilities: [{ type: "read", pathPattern: "." }],
  contributions: { tools: [generate], commands: [] },
  services: {},
};
