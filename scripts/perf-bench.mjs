#!/usr/bin/env node

import { writeFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { performance } from "node:perf_hooks";

const args = process.argv.slice(2);
function argValue(flag, fallback = "") {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
}

const BASE = (argValue("--base") || process.env.NX_PERF_BASE || "http://127.0.0.1:18000").replace(/\/$/, "");
const TRACK = (argValue("--track") || "A").toUpperCase();
const OUT = argValue("--out") || "";
const STEP_SECONDS = Math.max(5, Number(argValue("--step-sec") || process.env.NX_PERF_STEP_SEC || 12));
const SOAK_SECONDS = Math.max(15, Number(argValue("--soak-sec") || process.env.NX_PERF_SOAK_SEC || 120));
const REMOTE_GAP_MS = Math.max(3000, Number(process.env.NX_PERF_REMOTE_GAP_MS || 3200));
const EMAIL = process.env.NX_PERF_EMAIL || "";
const PASSWORD = process.env.NX_PERF_PASSWORD || "";

if (!EMAIL || !PASSWORD) {
  console.error("Missing NX_PERF_EMAIL or NX_PERF_PASSWORD");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function summarizeLatencies(samples) {
  if (!samples.length) return { count: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0, mean: 0 };
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  return {
    count: sorted.length,
    min: Number(sorted[0].toFixed(2)),
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: Number(sorted[sorted.length - 1].toFixed(2)),
    mean: Number((sum / sorted.length).toFixed(2)),
  };
}

async function timedFetch(url, options = {}) {
  const t0 = performance.now();
  try {
    const res = await fetch(url, options);
    const text = await res.text();
    const ms = performance.now() - t0;
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {}
    return { ok: res.ok, status: res.status, ms, bytes: Buffer.byteLength(text), json, text, error: null };
  } catch (err) {
    return {
      ok: false,
      status: 0,
      ms: performance.now() - t0,
      bytes: 0,
      json: null,
      text: "",
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

async function login() {
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  if (!res.ok) throw new Error(`Login failed: HTTP ${res.status}`);
  const rawCookie = res.headers.get("set-cookie") || "";
  const cookie = rawCookie.split(";")[0];
  if (!cookie) throw new Error("Login returned no session cookie");

  const cfgRes = await timedFetch(`${BASE}/api/account/access-config`, { headers: { cookie } });
  const accessToken = cfgRes.json?.accessToken || "";
  return { cookie, accessToken };
}

async function logout(cookie) {
  await fetch(`${BASE}/api/auth/logout`, { method: "POST", headers: { cookie } }).catch(() => undefined);
}

async function runTrackA(cookie) {
  const result = { track: "A", base: BASE, startedAt: new Date().toISOString() };

  const coldBoxes = await timedFetch(`${BASE}/api/mail/mailboxes`, { headers: { cookie } });
  const mailboxes = coldBoxes.json?.mailboxes || [];
  const warmBoxLatencies = [];
  let warmBoxErrors = 0;
  for (let i = 0; i < 5; i++) {
    const r = await timedFetch(`${BASE}/api/mail/mailboxes`, { headers: { cookie } });
    warmBoxLatencies.push(r.ms);
    if (!r.ok || (r.json?.mailboxes?.length ?? 0) !== mailboxes.length) warmBoxErrors += 1;
  }
  result.A1_mailboxes = {
    coldMs: Number(coldBoxes.ms.toFixed(2)),
    coldStatus: coldBoxes.status,
    mailboxCount: mailboxes.length,
    warm: summarizeLatencies(warmBoxLatencies),
    warmErrors: warmBoxErrors,
  };

  const inboxesByConn = new Map();
  for (const box of mailboxes) {
    const cid = box.connectionId || box.id;
    const prev = inboxesByConn.get(cid);
    if (!prev || (box.folderRole === "inbox" && prev.folderRole !== "inbox")) {
      inboxesByConn.set(cid, box);
    }
  }
  const targetInboxes = [...inboxesByConn.values()];

  result.A2_A3_A4_A5_perConnection = [];
  for (const box of targetInboxes) {
    await sleep(REMOTE_GAP_MS);

    const coldUrl = `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(box.id)}&limit=25`;
    const coldSearch = await timedFetch(coldUrl, { headers: { cookie } });
    const coldSync = coldSearch.json?.syncStatus || null;

    const backfillStart = performance.now();
    let finalSync = coldSync;
    let pollCount = 0;
    while (finalSync && finalSync.state === "syncing" && pollCount < 30) {
      await sleep(2000);
      pollCount += 1;
      const poll = await timedFetch(coldUrl, { headers: { cookie } });
      finalSync = poll.json?.syncStatus || finalSync;
    }
    const backfillElapsedMs =
      coldSync?.state === "syncing" ? Number((performance.now() - backfillStart).toFixed(2)) : 0;

    const firstMsg = coldSearch.json?.messages?.[0];
    const sampleKeyword = firstMsg?.subject?.trim()?.slice(0, 4) || "通知";
    const sampleSender = (firstMsg?.from || "").split("@")[0]?.slice(0, 6) || "";
    const warmQueries = [
      { name: "list_p1", url: `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(box.id)}&limit=25` },
      { name: "keyword", url: `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(box.id)}&query=${encodeURIComponent(sampleKeyword)}&limit=25` },
      { name: "sender", url: `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(box.id)}&sender=${encodeURIComponent(sampleSender)}&limit=25` },
      { name: "page2", url: `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(box.id)}&cursor=25&limit=25` },
    ];
    const warmStats = {};
    for (const q of warmQueries) {
      const samples = [];
      let errors = 0;
      let cacheHits = 0;
      let lastCount = 0;
      for (let i = 0; i < 5; i++) {
        const r = await timedFetch(q.url, { headers: { cookie } });
        samples.push(r.ms);
        if (!r.ok) errors += 1;
        if (r.json?.syncStatus?.fromCache === true) cacheHits += 1;
        lastCount = r.json?.messages?.length ?? 0;
      }
      warmStats[q.name] = { ...summarizeLatencies(samples), errors, cacheHits, lastCount };
    }

    const refreshSamples = [];
    let refreshErrors = 0;
    for (let i = 0; i < 3; i++) {
      await sleep(REMOTE_GAP_MS);
      const r = await timedFetch(`${coldUrl}&refresh=1`, { headers: { cookie } });
      refreshSamples.push(r.ms);
      if (!r.ok || r.json?.syncStatus?.fromCache !== false) refreshErrors += 1;
    }

    result.A2_A3_A4_A5_perConnection.push({
      connectionId: box.connectionId,
      mailboxId: box.id,
      address: box.address,
      provider: box.provider,
      A2_coldFirstPage: {
        ms: Number(coldSearch.ms.toFixed(2)),
        status: coldSearch.status,
        returnedCount: coldSearch.json?.messages?.length ?? 0,
        syncStatus: coldSync,
      },
      A3_backfill: {
        polls: pollCount,
        elapsedMs: backfillElapsedMs,
        finalSync,
      },
      A4_warm: warmStats,
      A5_refresh: {
        ...summarizeLatencies(refreshSamples),
        errors: refreshErrors,
      },
    });
  }

  const crossSamples = [];
  let crossErrors = 0;
  let crossMailboxErrors = 0;
  let crossHits = 0;
  let crossCount = 0;
  for (let i = 0; i < 5; i++) {
    const r = await timedFetch(`${BASE}/api/mail/search?query=&limit=25`, { headers: { cookie } });
    crossSamples.push(r.ms);
    if (!r.ok) crossErrors += 1;
    crossMailboxErrors += r.json?.mailboxErrors?.length ?? 0;
    if (r.json?.syncStatus?.fromCache === true) crossHits += 1;
    crossCount = r.json?.messages?.length ?? 0;
  }
  result.A6_crossMailbox = {
    ...summarizeLatencies(crossSamples),
    errors: crossErrors,
    mailboxErrors: crossMailboxErrors,
    cacheHits: crossHits,
    returnedCount: crossCount,
  };
  result.finishedAt = new Date().toISOString();
  return result;
}

async function runLoadStep(name, concurrency, durationSec, requestFn) {
  const endAt = performance.now() + durationSec * 1000;
  const latencies = [];
  let okCount = 0;
  let errCount = 0;
  let status5xx = 0;
  let cacheHits = 0;
  let totalBytes = 0;
  let aborted = false;
  let abortReason = "";
  const statusCounts = {};
  const tStart = performance.now();

  const worker = async () => {
    while (performance.now() < endAt && !aborted) {
      const r = await requestFn();
      latencies.push(r.ms);
      totalBytes += r.bytes || 0;
      const code = String(r.status);
      statusCounts[code] = (statusCounts[code] || 0) + 1;
      if (r.ok && !r.appError) {
        okCount += 1;
      } else {
        errCount += 1;
        if (r.status >= 500) status5xx += 1;
      }
      if (r.fromCache) cacheHits += 1;
      const total = okCount + errCount;
      if (status5xx > 0) {
        aborted = true;
        abortReason = `HTTP ${r.status} detected`;
      } else if (total >= 30 && errCount / total > 0.02) {
        aborted = true;
        abortReason = `error rate ${(errCount / total * 100).toFixed(1)}% > 2%`;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));
  const elapsedSec = (performance.now() - tStart) / 1000;
  const total = okCount + errCount;
  return {
    name,
    concurrency,
    elapsedSec: Number(elapsedSec.toFixed(2)),
    total,
    ok: okCount,
    errors: errCount,
    errorRatePct: total ? Number(((errCount / total) * 100).toFixed(2)) : 0,
    rps: Number((total / Math.max(0.001, elapsedSec)).toFixed(2)),
    cacheHits,
    totalKB: Number((totalBytes / 1024).toFixed(1)),
    statusCounts,
    latency: summarizeLatencies(latencies),
    aborted,
    ...(abortReason ? { abortReason } : {}),
  };
}

async function runTrackB(cookie, accessToken) {
  const result = { track: "B", base: BASE, stepSeconds: STEP_SECONDS, soakSeconds: SOAK_SECONDS, startedAt: new Date().toISOString() };

  const boxRes = await timedFetch(`${BASE}/api/mail/mailboxes`, { headers: { cookie } });
  const boxes = boxRes.json?.mailboxes || [];
  const primary = boxes.find((b) => b.folderRole === "inbox") || boxes[0];
  if (!primary) throw new Error("No mailbox found for Track B");
  result.targetMailboxId = primary.id;
  result.targetAddress = primary.address;

  await timedFetch(`${BASE}/api/mail/search?mailboxId=${encodeURIComponent(primary.id)}&limit=25`, {
    headers: { cookie },
  });

  result.B1_health = [];
  for (const c of [1, 5, 10, 20, 40]) {
    const step = await runLoadStep(`health_c${c}`, c, STEP_SECONDS, async () => {
      const r = await timedFetch(`${BASE}/health`);
      return { ...r, appError: r.json?.ok !== true, fromCache: false };
    });
    result.B1_health.push(step);
    if (step.aborted) break;
  }

  result.B2_cachedSearch = [];
  const searchUrl = `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(primary.id)}&limit=25`;
  for (const c of [1, 5, 10, 20, 40]) {
    const step = await runLoadStep(`search_c${c}`, c, STEP_SECONDS, async () => {
      const r = await timedFetch(searchUrl, { headers: { cookie } });
      return {
        ...r,
        appError: !Array.isArray(r.json?.messages),
        fromCache: r.json?.syncStatus?.fromCache === true,
      };
    });
    result.B2_cachedSearch.push(step);
    if (step.aborted) break;
  }

  result.B3_mcp = [];
  let rpcId = 1;
  if (accessToken) {
    for (const c of [1, 5, 10, 20]) {
      const step = await runLoadStep(`mcp_c${c}`, c, STEP_SECONDS, async () => {
        const id = rpcId++;
        const isList = id % 2 === 0;
        const payload = {
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: isList
            ? { name: "list_mailboxes", arguments: {} }
            : { name: "search", arguments: { query: "", mailboxId: primary.id } },
        };
        const r = await timedFetch(`${BASE}/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${accessToken}`,
          },
          body: JSON.stringify(payload),
        });
        const hasRpcError = Boolean(r.json?.error) || r.json?.result?.isError === true;
        return { ...r, appError: hasRpcError, fromCache: true };
      });
      result.B3_mcp.push(step);
      if (step.aborted) break;
    }
  }

  if (SOAK_SECONDS > 0) {
    let seq = 0;
    result.B4_soak = await runLoadStep("mixed_soak_c10", 10, SOAK_SECONDS, async () => {
      const slot = seq++ % 10;
      if (slot < 7) {
        const r = await timedFetch(searchUrl, { headers: { cookie } });
        return { ...r, appError: !Array.isArray(r.json?.messages), fromCache: r.json?.syncStatus?.fromCache === true };
      }
      if (slot < 9) {
        const r = await timedFetch(`${BASE}/api/mail/mailboxes`, { headers: { cookie } });
        return { ...r, appError: !Array.isArray(r.json?.mailboxes), fromCache: true };
      }
      const id = rpcId++;
      const r = await timedFetch(`${BASE}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${accessToken}` },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "search", arguments: { query: "", mailboxId: primary.id } },
        }),
      });
      return { ...r, appError: Boolean(r.json?.error), fromCache: true };
    });
  }

  result.finishedAt = new Date().toISOString();
  return result;
}

async function runTrackC(cookie) {
  const result = { track: "C", base: BASE, startedAt: new Date().toISOString() };
  const boxRes = await timedFetch(`${BASE}/api/mail/mailboxes`, { headers: { cookie } });
  const boxes = boxRes.json?.mailboxes || [];
  const primary = boxes.find((b) => b.folderRole === "inbox") || boxes[0];
  if (!primary) throw new Error("No mailbox found for Track C");

  const listRes = await timedFetch(`${BASE}/api/mail/search?mailboxId=${encodeURIComponent(primary.id)}&limit=10`, {
    headers: { cookie },
  });
  const messages = listRes.json?.messages || [];
  const sampleMsgs = messages.slice(0, 3);

  result.C1_singleReads = [];
  for (const msg of sampleMsgs) {
    await sleep(REMOTE_GAP_MS);
    const r = await timedFetch(
      `${BASE}/api/mail/messages/${encodeURIComponent(msg.id)}?mailboxId=${encodeURIComponent(primary.id)}`,
      { headers: { cookie } },
    );
    result.C1_singleReads.push({
      messageId: msg.id,
      status: r.status,
      ms: Number(r.ms.toFixed(2)),
      bytes: r.bytes,
      attachments: r.json?.message?.attachments?.length ?? 0,
      hasHtml: Boolean(r.json?.message?.html),
    });
  }

  const target = sampleMsgs[0];
  if (target) {
    const originalStarred = Boolean(target.starred);
    const actions = originalStarred
      ? ["unstar", "star", "unstar", "star", "unstar", "star"]
      : ["star", "unstar", "star", "unstar", "star", "unstar"];
    const searchUrl = `${BASE}/api/mail/search?mailboxId=${encodeURIComponent(primary.id)}&limit=25`;
    let stopReaders = false;
    const readLatencies = [];
    let readErrors = 0;

    const readers = Promise.all(
      Array.from({ length: 10 }, async () => {
        while (!stopReaders) {
          const r = await timedFetch(searchUrl, { headers: { cookie } });
          readLatencies.push(r.ms);
          if (!r.ok) readErrors += 1;
        }
      }),
    );

    const writeResults = [];
    for (const action of actions) {
      await sleep(2500);
      const r = await timedFetch(
        `${BASE}/api/mail/messages/${encodeURIComponent(target.id)}/organize`,
        {
          method: "POST",
          headers: { cookie, "content-type": "application/json" },
          body: JSON.stringify({ mailboxId: primary.id, action }),
        },
      );
      writeResults.push({ action, status: r.status, ms: Number(r.ms.toFixed(2)), ok: r.ok });
    }
    stopReaders = true;
    await readers;

    result.C2_walContention = {
      targetMessageId: target.id,
      originalStarred,
      restored: writeResults.at(-1)?.ok === true,
      writes: writeResults,
      writeLatency: summarizeLatencies(writeResults.map((w) => w.ms)),
      concurrentReads: {
        ...summarizeLatencies(readLatencies),
        errors: readErrors,
      },
    };
  }

  result.finishedAt = new Date().toISOString();
  return result;
}

async function main() {
  const { cookie, accessToken } = await login();
  const output = { base: BASE, track: TRACK, timestamp: new Date().toISOString() };
  try {
    if (TRACK === "A" || TRACK === "ALL") output.A = await runTrackA(cookie);
    if (TRACK === "B" || TRACK === "ALL") output.B = await runTrackB(cookie, accessToken);
    if (TRACK === "C" || TRACK === "ALL") output.C = await runTrackC(cookie);
  } finally {
    await logout(cookie);
  }
  const serialized = JSON.stringify(output, null, 2);
  if (OUT) {
    mkdirSync(dirname(OUT), { recursive: true });
    writeFileSync(OUT, serialized);
  }
  console.log(serialized);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
