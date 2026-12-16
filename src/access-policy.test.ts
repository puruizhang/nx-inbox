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

test("allowlist parses display-name recipients and rejects spoofed or multi-address strings", () => {
  const policy = { enabled: true as const, addresses: ["A@Example.test"] };
  assert.equal(allowlistRejection(["Alice <a@example.test>"], policy), null);
  assert.equal(allowlistRejection(['"Doe, Alice" <A@Example.test>'], policy), null);
  assert.equal(allowlistRejection(["<a@example.test>"], policy), null);

  for (const rejected of [
    '"a@example.test" <evil@example.test>',
    "a@example.test, evil@example.test",
    "Alice <a@example.test> <evil@example.test>",
    "Group: a@example.test;",
    "a@example.test\r\nBcc: evil@example.test",
    "not-an-address",
    "",
  ]) {
    assert.equal(allowlistRejection([rejected], policy), "recipient_not_allowlisted", rejected);
  }
});
