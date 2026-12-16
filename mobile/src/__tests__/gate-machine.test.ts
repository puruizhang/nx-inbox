import test from "node:test";
import assert from "node:assert/strict";
import {
  normalizeServerBaseUrl,
  type DraftGateState,
  type DraftId,
  type MailboxId,
} from "@contract/index";
import {
  buildProbeCandidates,
  classifyRecipients,
  computeRemainingMs,
  formatCountdownMmSs,
  isPrivateLanHostname,
  parsePairingUri,
  parseServerDateOffsetMs,
  splitPlaceholderSegments,
} from "../api/url-and-gate-utils.ts";
import {
  computeBlockingCodes,
  draftGateReducer,
  mergeGateQueue,
} from "../state/gate-machine.ts";

const DRAFT_ID = "drf_test_1" as DraftId;
const MAILBOX_ID = "mbx_work_1" as MailboxId;
const SENT_MAILBOX_ID = "mbx_sent_1" as MailboxId;

test("DraftGateState transitions cover loading, dry-run, 409 lock, sent, rejected, and expiry", () => {
  let state: DraftGateState = { kind: "loading" };

  state = draftGateReducer(state, {
    type: "LOAD_SUCCESS",
    draftId: DRAFT_ID,
    status: "prepared",
    remainingMs: 120_000,
  });
  assert.equal(state.kind, "prepared");
  assert.equal(state.confirmed, false);
  assert.equal(state.dryRunOnce, false);

  state = draftGateReducer(state, { type: "TOGGLE_DRY_RUN_ONCE", dryRunOnce: true });
  assert.equal(state.kind, "prepared");
  assert.equal(state.dryRunOnce, true);

  state = draftGateReducer(state, { type: "SUBMIT_START" });
  assert.equal(state.kind, "prepared");
  assert.equal(state.submitting, true);
  assert.equal(state.confirmed, true);

  // Dry-run succeeds while preserving prepared status
  state = draftGateReducer(state, { type: "SEND_DRY_RUN_OK", draftId: DRAFT_ID });
  assert.equal(state.kind, "prepared");
  assert.equal(state.submitting, false);
  assert.equal(state.confirmed, false);

  // 409 send_in_progress locks into sending state
  state = draftGateReducer(state, { type: "SUBMIT_START" });
  state = draftGateReducer(state, { type: "SEND_LOCKED", draftId: DRAFT_ID });
  assert.deepEqual(state, { kind: "sending", draftId: DRAFT_ID });

  state = draftGateReducer(state, {
    type: "LOAD_SUCCESS",
    draftId: DRAFT_ID,
    status: "send_unknown",
    remainingMs: 90_000,
  });
  assert.deepEqual(state, { kind: "send_unknown", draftId: DRAFT_ID });
  state = draftGateReducer(state, { type: "SEND_UNKNOWN", draftId: DRAFT_ID });
  assert.deepEqual(state, { kind: "send_unknown", draftId: DRAFT_ID });

  // Reloading prepared -> real send succeeds
  state = draftGateReducer(state, {
    type: "LOAD_SUCCESS",
    draftId: DRAFT_ID,
    status: "prepared",
    remainingMs: 90_000,
  });
  state = draftGateReducer(state, { type: "SUBMIT_START" });
  state = draftGateReducer(state, {
    type: "SEND_SUCCESS",
    draftId: DRAFT_ID,
    sentMailboxId: SENT_MAILBOX_ID,
  });
  assert.deepEqual(state, {
    kind: "sent",
    draftId: DRAFT_ID,
    dryRun: false,
    sentMailboxId: SENT_MAILBOX_ID,
  });

  // Cross-person rejection records reason code
  const prepared: DraftGateState = {
    kind: "prepared",
    draftId: DRAFT_ID,
    confirmed: false,
    dryRunOnce: false,
    submitting: false,
  };
  const rejected = draftGateReducer(prepared, {
    type: "REJECT_SUCCESS",
    draftId: DRAFT_ID,
    rejectReason: "wrong_recipient",
  });
  assert.deepEqual(rejected, {
    kind: "rejected",
    draftId: DRAFT_ID,
    rejectReason: "wrong_recipient",
  });

  // Countdown tick to 0 transitions prepared -> expired
  const expired = draftGateReducer(prepared, { type: "TICK_EXPIRED" });
  assert.deepEqual(expired, { kind: "expired", draftId: DRAFT_ID });
});

test("mergeGateQueue merges personal drafts and approvals sorted by expiresAt ASC", () => {
  const merged = mergeGateQueue(
    [
      {
        id: "drf_later" as DraftId,
        mailboxId: MAILBOX_ID,
        to: ["a@acme.test"],
        cc: [],
        bcc: [],
        subject: "Later",
        createdAt: "2026-12-13T10:00:00.000Z",
        expiresAt: "2026-12-13T10:25:00.000Z",
        dryRun: false,
        from: "me@acme.test",
        status: "prepared",
        source: "mcp",
      },
    ],
    [
      {
        id: "drf_urgent" as DraftId,
        mailboxId: MAILBOX_ID,
        to: ["ext@partner.org"],
        cc: [],
        bcc: [],
        subject: "Urgent Approval",
        createdAt: "2026-12-13T10:01:00.000Z",
        expiresAt: "2026-12-13T10:04:00.000Z",
        dryRun: false,
        from: "team@acme.test",
        status: "prepared",
        source: "mcp",
        ownerEmail: "colleague@acme.test",
      },
    ],
  );

  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, "drf_urgent");
  assert.equal(merged[0].isApproval, true);
  assert.equal(merged[1].id, "drf_later");
  assert.equal(merged[1].isApproval, false);
});

test("computeBlockingCodes locks on rule warnings, zero quota, expired countdown, or offline", () => {
  const blockedByRuleAndQuota = computeBlockingCodes({
    ruleWarnings: [{ code: "leftover_placeholder", message: "仍有未替换的占位符，未提交" }],
    quotaRemaining: 0,
    remainingMs: 0,
    isOffline: true,
  });
  assert.deepEqual(blockedByRuleAndQuota.sort(), [
    "expired",
    "leftover_placeholder",
    "offline",
    "quota_exceeded",
  ]);

  const unblocked = computeBlockingCodes({
    ruleWarnings: [],
    quotaRemaining: 5,
    remainingMs: 300_000,
    isOffline: false,
  });
  assert.deepEqual(unblocked, []);
});

test("normalizeServerBaseUrl and buildProbeCandidates enforce HTTPS and probe root + /nx-inbox", () => {
  assert.equal(normalizeServerBaseUrl("mail.acme.example/"), "https://mail.acme.example");
  assert.equal(normalizeServerBaseUrl("https://mail.acme.example/nx-inbox/"), "https://mail.acme.example/nx-inbox");

  const rootProbe = buildProbeCandidates("mail.acme.example", false);
  assert.deepEqual(rootProbe.candidates, [
    "https://mail.acme.example",
    "https://mail.acme.example/nx-inbox",
  ]);

  const subpathProbe = buildProbeCandidates("https://mail.acme.example/nx-inbox/", false);
  assert.deepEqual(subpathProbe.candidates, ["https://mail.acme.example/nx-inbox"]);

  assert.throws(
    () => buildProbeCandidates("http://mail.acme.example", true),
    /公网服务器仅允许使用 HTTPS/,
  );
  assert.throws(
    () => buildProbeCandidates("http://192.168.1.20:3000", false),
    /风险确认/,
  );

  const lanProbe = buildProbeCandidates("http://192.168.1.20:3000/", true);
  assert.deepEqual(lanProbe.candidates, [
    "http://192.168.1.20:3000",
    "http://192.168.1.20:3000/nx-inbox",
  ]);
  assert.equal(isPrivateLanHostname("100.88.10.2"), true);
  assert.equal(isPrivateLanHostname("node.tailnet.ts.net"), true);
  assert.equal(isPrivateLanHostname("mail.acme.example"), false);
});

test("HTTP Date clockOffsetMs calibrates remaining countdown accurately", () => {
  const localNowMs = Date.parse("2026-12-13T10:00:00.000Z");
  // Server clock is 2 minutes ahead of local device clock.
  const offsetMs = parseServerDateOffsetMs("Sun, 13 Dec 2026 10:02:00 GMT", localNowMs);
  assert.equal(offsetMs, 120_000);

  const remainingMs = computeRemainingMs(
    "2026-12-13T10:12:00.000Z",
    offsetMs,
    localNowMs,
  );
  assert.equal(remainingMs, 10 * 60_000);
  assert.equal(formatCountdownMmSs(remainingMs), "10:00");
});

test("classifyRecipients detects external domains and splitPlaceholderSegments highlights tokens", () => {
  const tagged = classifyRecipients(
    ["Alice <alice@acme.com>", "bob@external.io", "Carol <carol@ACME.COM>"],
    "sender@acme.com",
  );
  assert.equal(tagged[0].isExternal, false);
  assert.equal(tagged[1].isExternal, true);
  assert.equal(tagged[1].domain, "external.io");
  assert.equal(tagged[2].isExternal, false);

  const segments = splitPlaceholderSegments("您好 {client_name}，请在 {due_date} 前回复。");
  assert.deepEqual(segments, [
    { text: "您好 ", isPlaceholder: false },
    { text: "{client_name}", isPlaceholder: true },
    { text: "，请在 ", isPlaceholder: false },
    { text: "{due_date}", isPlaceholder: true },
    { text: " 前回复。", isPlaceholder: false },
  ]);

  const parsedPair = parsePairingUri(
    "nxinbox://pair?server=https%3A%2F%2Fmail.acme.example%2Fnx-inbox&code=abc123",
  );
  assert.equal(parsedPair.serverBaseUrl, "https://mail.acme.example/nx-inbox");
  assert.equal(parsedPair.hostLabel, "mail.acme.example");
  assert.equal(parsedPair.subpathLabel, "/nx-inbox");
  assert.equal(parsedPair.code, "abc123");
  assert.equal(parsedPair.isHttp, false);
});
