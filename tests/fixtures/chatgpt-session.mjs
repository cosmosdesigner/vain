/** Complete synthetic account record; only use with an injected store or transport. */
export function chatGPTFixture(hostId, subject = "fixture-account", overrides = {}) {
  const claims = Buffer.from(JSON.stringify({ sub: subject })).toString("base64url");
  return {
    hostId, clientId: "fixture-client", accessToken: "fixture-access", refreshToken: "fixture-refresh",
    idToken: `fixture.${claims}.fixture`, expiresAt: Date.now() + 60_000,
    scopes: ["chatgpt.tokens.use.direct"], ...overrides,
  };
}

export function chatGPTMemory(value) {
  return {
    value,
    async load() { return this.value; },
    async save(record) { this.value = record; },
    async clear() { this.value = undefined; },
  };
}
