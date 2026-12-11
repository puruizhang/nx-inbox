import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultGraphEndpoints, GraphProvider } from "./graph-provider.js";

test("a personal Outlook connection refreshes against the consumers token endpoint", async () => {
  const calls: string[] = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    if (url.includes("/token")) {
      return new Response(JSON.stringify({ access_token: "at", expires_in: 3600 }), { status: 200 });
    }
    return new Response(JSON.stringify({ value: [] }), { status: 200 });
  };
  try {
    const provider = new GraphProvider({
      connectionId: "personal-1",
      address: "person@outlook.example",
      refreshToken: "rt",
      clientId: "id",
      clientSecret: "secret",
      endpoints: defaultGraphEndpoints("consumers"),
    });
    await provider.listMailboxes();
    assert.ok(calls.some((url) => url.startsWith("https://login.microsoftonline.com/consumers/oauth2/v2.0/token")));
    assert.equal(calls.some((url) => url.includes("/organizations/")), false);
  } finally {
    globalThis.fetch = original;
  }
});
