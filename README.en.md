<div align="center">

# Nx Inbox

**Self-Hosted Email MCP Hub & Human-in-the-Loop Mail Workbench for AI Agents**

Unify **IMAP/SMTP**, **Microsoft 365 / Outlook.com**, and **Gmail API** behind one controlled MCP & Web gateway — let AI read, search, organize, and draft emails while humans always keep the final send trigger.

[![License: MIT](https://img.shields.io/badge/License-MIT-0f766e.svg)](./LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-2563eb.svg)](./deploy/mcp-api.md)
[![Vue 3](https://img.shields.io/badge/Frontend-Vue%203%20%2B%20TypeScript-42b883.svg)](./web)
[![Version](https://img.shields.io/badge/Version-0.9.1-475569.svg)](./CHANGELOG.md)

[简体中文](./README.md) · **English**

[Features](#-features) · [Screenshots](#-screenshots) · [Architecture](#-architecture) · [Quick Start](#-quick-start) · [Connect AI](#-connect-ai-clients) · [Webhooks](#-real-time-inbound-webhooks) · [Security](#-security--privacy)

<br />

<img src="./docs/screenshots/inbox.png" alt="Nx Inbox Workbench" width="100%" />

</div>

---

## Why Nx Inbox

Giving AI agents raw access to production email accounts creates three immediate risks: exposed credentials, irreversible accidental sends, and fragmented provider APIs.

**Nx Inbox** runs as a self-hosted control plane on your own infrastructure:

- **AI handles triage and drafting**: list mailboxes, search subjects/bodies, inspect threads, organize folders, claim messages across multiple agents, and prepare draft replies or calendar RSVP drafts.
- **Humans own the send trigger**: personal and named API tokens never carry the `send` scope. Outbound delivery requires a persisted draft snapshot, send-gate checks (empty body, leftover placeholders, duplicate sends, missing attachments, recipient allowlists, hourly quotas), and explicit human confirmation in an authenticated browser session.
- **Real-time push to downstream automations**: hybrid `IMAP IDLE` + reconciliation and OAuth polling push signed HTTPS webhooks to Dify, n8n, Slack/Feishu bots, or custom agent pipelines.

---

## ✨ Features

| Capability | Details |
| --- | --- |
| **Multi-Protocol Mailbox Hub** | Connect **IMAP/SMTP**, **Microsoft Graph** (Microsoft 365 & consumer Outlook.com), and **Gmail API** in one self-hosted instance. |
| **Native MCP Server** | Standard Streamable HTTP `/mcp` endpoint with 18 scope-gated tools (12 mail/draft/claim/send tools + 6 personal-access-token mailbox connection tools) and built-in one-click prompt, generic `mcpServers` JSON snippets, and connection parameters for any MCP client or agent. |
| **Human-in-the-Loop Send Gate** | Ships with `NX_INBOX_SEND_DRY_RUN=true` by default. Enforces outbound guards (placeholder detection, duplicate suppression, missing-attachment check, allowlists, hourly limits, and single-submit idempotency). |
| **Real-Time Inbound Webhooks** | **IMAP IDLE push + 60s fallback reconciliation** for IMAP and 30s lightweight polling for Graph/Gmail, backed by SQLite watermarks & deduplication, public-HTTPS SSRF guard, redirect blocking, and HMAC-SHA256 signing. |
| **Team Roles & Cross-User Approvals** | Supports `member`, `approver`, and `admin` roles, per-mailbox grant matrix (`read`/`draft`/`organize`/`confirm`), approval queues with rejection reason codes, and mailbox-scoped named tokens. |
| **Privacy-First, Metadata-Only Audit** | Encrypts mailbox credentials and webhook secrets at rest with **AES-256-GCM**. Audit and delivery logs store only actions, identities, timings, and reason codes — never email bodies, subjects, or plaintext secrets. |
| **Modern Web Workbench** | Responsive Vue 3 workbench featuring folder views, draft gate, approvals, visual Webhook management, and a built-in interactive user manual (`/help/guide`). |

---

## 📸 Screenshots

### One-Click AI Client Onboarding (`/help/ai`)

Pre-populated prompt hero card with your instance MCP URL and personal token, plus generic JSON config and form-parameter setup guides for any Streamable HTTP MCP client.

<img src="./docs/screenshots/ai-guide.png" alt="AI Integration Guide" width="100%" />

### Visual Webhook Management (`/settings/webhooks`)

Manage HTTPS targets, event subscriptions, mailbox scoping, opt-in subject/text payloads, test pings, secret rotation, and the latest 30 metadata-only delivery logs.

<img src="./docs/screenshots/webhooks.png" alt="Webhook Management UI" width="100%" />

---

## 🏗 Architecture

<img src="./docs/architecture.en.png" alt="Nx Inbox System Architecture" width="100%" />

<details>
<summary>View plain-text Mermaid source</summary>

```mermaid
flowchart LR
  subgraph Clients["Clients & Downstream Consumers"]
    AI["AI Agents\n(MCP Clients / IDEs / CLIs / Agents)"]
    Web["Web Browser\n(Session Auth + Approval Gate)"]
    HookTarget["Webhook Receivers\n(Dify / n8n / Custom Services)"]
  end

  subgraph Core["Nx Inbox Server (Node.js 20 + TypeScript + Vue 3)"]
    MCP["Streamable HTTP /mcp\n(18 Scope-Gated Tools)"]
    API["REST API & Web Workbench\n(Draft Gate / Approvals / Policy / Webhooks)"]
    Guard["Send Gate & Outbound Guard\n(Placeholders / Allowlist / Quota / Idempotency)"]
    Watcher["Hybrid Mail Watcher\n(IMAP IDLE + Fallback / OAuth Poll)"]
    Store[("SQLite\nAES-256-GCM Secrets · Watermarks · Metadata Audit")]
  end

  subgraph Providers["Upstream Mail Providers"]
    IMAP["IMAP / SMTP"]
    MS["Microsoft Graph\n(M365 / Outlook.com)"]
    GM["Gmail API"]
  end

  AI -->|Bearer Token| MCP
  Web -->|HttpOnly Session Cookie| API
  MCP --> Guard
  API --> Guard
  Guard --> IMAP & MS & GM
  MCP --> Store
  API --> Store
  Watcher -->|IDLE / Poll| IMAP & MS & GM
  Watcher --> Store
  Watcher -->|HTTPS + HMAC-SHA256| HookTarget
```

</details>

---

## 🚀 Quick Start

### Option 1: Docker Compose (Recommended)

The Compose service binds to `127.0.0.1:18000` by default; put Nginx or Caddy in front for TLS termination.

```bash
git clone https://github.com/puruizhang/nx-inbox.git
cd nx-inbox/deploy

cp .env.example .env
cp config.example.yaml config.yaml
chmod 600 .env config.yaml
```

Generate 32-byte random hex secrets and configure `deploy/.env`:

```bash
openssl rand -hex 32
```

Key variables to set (see [`deploy/.env.example`](./deploy/.env.example) for the full template):

- `NX_INBOX_API_TOKEN` — service token (`read,draft,organize`)
- `NX_INBOX_SEND_TOKEN` — separate send-scope service token
- `NX_INBOX_CREDENTIALS_KEY` — 32-byte hex/base64 key for AES-256-GCM credential & webhook secret encryption
- `NX_INBOX_OPEN_REGISTRATION=true` — enable temporarily to register the first user (automatically promoted to `admin` on an empty database), then set back to `false`

Build and start:

```bash
# Default subpath mount (/nx-inbox/)
docker compose up -d --build

# For root-domain deployment (e.g. https://inbox.example.com/), build with VITE_BASE=/
# docker build --build-arg VITE_BASE=/ -t nx-inbox:local ..
# docker compose up -d --no-build

# Health check
curl -sS http://127.0.0.1:18000/health
```

---

### Option 2: Run Locally from Source

Requires **Node.js 20+**.

```bash
# 1. Install dependencies
npm ci
npm --prefix web ci

# 2. Typecheck & run full test suite (backend + web)
npm run typecheck
npm test

# 3. Build server & frontend
npm run build
npm --prefix web run build

# 4. Start server (listens on 0.0.0.0:8000)
NX_INBOX_API_TOKEN=local-reader \
NX_INBOX_SEND_TOKEN=local-sender \
NX_INBOX_AUTH_PATH=./data/accounts.sqlite \
NX_INBOX_AUDIT_PATH=./data/audit.sqlite \
NX_INBOX_CREDENTIALS_KEY=$(openssl rand -hex 32) \
  npm start
```

Development mode: run `npm run dev` in terminal 1 and `npm --prefix web run dev` in terminal 2.

---

## 🤖 Connect AI Clients

After signing in, open **Help → Use in AI** (`/help/ai`) to copy a pre-filled prompt or `mcp.json` snippet:

```json
{
  "mcpServers": {
    "Nx Inbox": {
      "url": "https://inbox.example.com/mcp",
      "headers": {
        "Authorization": "Bearer <your-personal-or-named-token>"
      }
    }
  }
}
```

### MCP Tools

| Tool | Required Scope | Description |
| --- | --- | --- |
| `list_mailboxes` | `read` | List authorized mailbox connections and folders |
| `search` | `read` | Search by subject/sender; set `includeBody: true` to scan plain-text bodies |
| `read` | `read` | Read plain-text body and attachment metadata (no raw HTML or binary bytes) |
| `download_attachment` | `read` | Download attachment bytes up to 10 MB |
| `list_thread` | `read` | Fetch message summaries belonging to the same thread |
| `prepare_draft` | `draft` | Create a 30-minute draft snapshot with optional attachments and `idempotency_key` |
| `get_draft` | `draft` | Inspect draft snapshot and metadata |
| `prepare_calendar_reply` | `draft` | Prepare an `accept` / `decline` / `tentative` calendar RSVP draft |
| `organize` | `organize` | `mark_read`, `star`, `unstar`, `archive`, `junk`, or `move` (no permanent delete) |
| `claim_messages` / `complete_claim` | `read` | Lease-based message claiming to prevent duplicate multi-agent processing |
| `send` | `send` | Visible only to the dedicated send-scope service token; requires `confirmed: true` |
| `list_mailbox_connections` | Personal Token | List your IMAP and OAuth mailbox connections, SMTP status, and OAuth availability (no secrets returned) |
| `connect_imap_mailbox` | Personal Token | Connect and verify an IMAP mailbox (password or app-specific code) with optional SMTP settings |
| `update_imap_mailbox` | Personal Token | Update host, port, credentials, or SMTP settings on an owned IMAP connection and re-probe |
| `start_oauth_connect` | Personal Token | Generate an OAuth authorization URL for `google`, `microsoft`, or `outlook` |
| `set_mailbox_enabled` | Personal Token | Enable or disable an owned IMAP or OAuth mailbox connection |
| `delete_mailbox_connection` | Personal Token | Delete an owned IMAP or OAuth mailbox connection (requires `confirmed: true`) |

> Full MCP/REST reference, scope matrix, and error codes: [`deploy/mcp-api.md`](./deploy/mcp-api.md).

---

## 🔔 Real-Time Inbound Webhooks

Configure webhooks visually at **Settings → Webhooks** (`/settings/webhooks`, session-only — Bearer tokens are rejected):

- **Events**: `mail.received`, `draft.rejected`, `send.dry_run`, `send.submitted`, `send.failed`.
- **Payload privacy**: `mail.received` sends metadata only by default (`event`, `at`, `webhookId`, `mailboxId`, `connectionId`, `messageId`, `from`, `receivedAt`, `hasAttachments`). Per-webhook toggles allow opting in to `includeSubject` and `includeText` (plain text capped at 8,192 chars, never written to delivery logs).
- **Delivery hardening**:
  - Public `https://` targets only; DNS resolution is validated both on save and right before dispatch to block loopback, RFC1918, link-local, metadata, ULA, and IPv4-mapped IPv6 ranges.
  - Redirects (`3xx`) are disabled (`redirect: "manual"`).
  - Bounded backoff retries (0s → 5s → 20s) on network errors, `429`, and `5xx`; no retries on `4xx`/`3xx`.

### Receiver Signature Verification (Node.js)

Every request carries `X-Nx-Inbox-Event`, `X-Nx-Inbox-Delivery`, `X-Nx-Inbox-Timestamp`, and `X-Nx-Inbox-Signature` (`v1=<hex>`):

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifySignature(rawBody, timestamp, signatureHeader, secret) {
  const expected =
    "v1=" +
    createHmac("sha256", secret)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
  const a = Buffer.from(signatureHeader || "");
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
```

---

## ⚙️ Key Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `NX_INBOX_SEND_DRY_RUN` | `true` | Dry-run mode; confirmed sends simulate delivery without transmitting |
| `NX_INBOX_SEND_HOURLY_LIMIT` | `20` | Instance-wide hourly send limit (overridable per connection in UI) |
| `NX_INBOX_CREDENTIALS_KEY` | — | 32-byte hex/base64 key for AES-256-GCM encryption |
| `NX_INBOX_AUTH_PATH` | `/var/lib/nx-inbox/accounts.sqlite` | SQLite path for users, mailboxes, drafts, webhooks, and watermarks |
| `NX_INBOX_AUDIT_PATH` | `/var/lib/nx-inbox/audit.sqlite` | SQLite path for metadata-only audit events |
| `NX_INBOX_CACHE_PATH` | `$(dirname NX_INBOX_AUTH_PATH)/mail-cache.sqlite` | Optional SQLite mail cache path; set to `off` or `disabled` to disable caching |
| `NX_INBOX_PUBLIC_BASE` | `/nx-inbox` | Public URL prefix (set to `/` for root-domain hosting) |
| `NX_INBOX_TRUST_PROXY` | `false` | Set to `true` behind a trusted reverse proxy to read client IP from `X-Forwarded-For` / `X-Real-IP` for rate limiting |
| `NX_INBOX_COOKIE_SECURE` | `false` | Set to `true` behind HTTPS reverse proxies |
| `NX_INBOX_OPEN_REGISTRATION` | `false` | Allow self-signup (keep `false` after creating the initial admin) |
| `GOOGLE_CLIENT_ID` / `SECRET` / `REDIRECT_URI` | — | Optional Google OAuth app credentials for Gmail API |
| `MS_CLIENT_ID` / `SECRET` / `REDIRECT_URI` / `MS_TENANT` | — | Optional Microsoft Entra app credentials for M365 / Outlook.com |
| `CLAMAV_HOST` / `CLAMAV_PORT` | — | Optional ClamAV daemon for inbound attachment scanning |
| `NX_INBOX_LLM_REVIEW` | `false` | Optional OpenAI-compatible off-topic review before outbound send |
| `NX_INBOX_LLM_REVIEW_FAIL_OPEN` | `false` | Optional: allow send when LLM review is enabled but unreachable (defaults to `false`, failing with 503) |
| `NX_INBOX_PUSH_RELAY_URL` | — | Optional HTTPS relay URL for zero-body `apns_relay` / `fcm_relay` mobile push |

---

## 🛡️ Security & Privacy

- **No silent sends**: Personal and named tokens never receive `send`; real delivery always passes draft snapshot + outbound guards + explicit confirmation.
- **Zero-body audit**: Audit and webhook delivery tables store only metadata and reason codes — never message bodies, subjects, tokens, or passwords.
- **Secrets outside images and Git**: Never commit `deploy/.env` or `deploy/config.yaml`.
- **Session-only admin boundaries**: Send policy, approval queues, cross-user confirmations, and webhook management reject Bearer tokens even when paired with a session.

---

## 📚 Documentation

- [MCP & REST API Reference](./deploy/mcp-api.md)
- [Deployment & Operations Guide](./deploy/README.md)
- [Changelog](./CHANGELOG.md)

---

## 📄 License

Released under the [MIT License](./LICENSE).
