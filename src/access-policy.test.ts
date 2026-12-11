import assert from "node:assert/strict";
import { test } from "node:test";
import {
  allowlistRejection,
  levelAllows,
  scopesForProfile,
  TOKEN_PROFILES,
} from "./access-policy.js";

test("token profiles never include send", () => {
  for (const profile of TOKEN_PROFILES) {
    const scopes = scopesForProfile(profile);
    assert.equal(scopes.includes("send" as never), false);
  }
  assert.deepEqual(scopesForProfile("readonly"), ["read"]);
  assert.deepEqual(scopesForProfile("draft"), ["read", "draft"]);
  assert.deepEqual(scopesForProfile("organize"), ["read", "draft", "organize"]);
});

test("mailbox levels accumulate and stop at confirm", () => {
  assert.equal(levelAllows("confirm", "organize"), true);
  assert.equal(levelAllows("draft", "organize"), false);
  assert.equal(levelAllows("read", "read"), true);
  assert.equal(levelAllows("none", "read"), false);
});

test("allowlist is case-insensitive and disabled policy means no extra rejection", () => {
  assert.equal(allowlistRejection(["A@Example.test"], { enabled: false }), null);
  assert.equal(allowlistRejection(["A@Example.test"], undefined), null);
  assert.equal(allowlistRejection(["a@example.test"], { enabled: true, addresses: ["A@Example.test"] }), null);
  assert.equal(
    allowlistRejection(["other@example.test"], { enabled: true, addresses: ["a@example.test"] }),
    "recipient_not_allowlisted",
  );
  assert.equal(
    allowlistRejection(["a@example.test"], { enabled: true, addresses: [] }),
    "recipient_not_allowlisted",
  );
});
