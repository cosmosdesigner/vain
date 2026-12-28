const run = {
  name: "vain_test",
  description: "Run the workspace's Node.js built-in test suite (node --test).",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};
const command = {
  name: "test",
  description: "Run the workspace's Node.js built-in test suite.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
};

export default {
  id: "vain-test",
  name: "Test runner · Node.js",
  version: "1.0.0",
  sdkVersion: 1,
  entry: "entry.js",
  capabilities: [],
  contributions: { tools: [run], commands: [command] },
  services: {
    processes: [
      { contribution: "vain_test", executable: "/usr/bin/env", args: ["node", "--test"] },
      { contribution: "test", executable: "/usr/bin/env", args: ["node", "--test"] },
    ],
  },
};
