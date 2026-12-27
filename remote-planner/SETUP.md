# Desknote Remote Planner — Setup & Architecture

[Hướng dẫn và prompt cho máy AI khác](CLIENT-VI.md)

Self-hosted Cloudflare Worker + D1 MCP Streamable HTTP server and Windows pull agent for letting remote AI clients inspect redacted availability and queue dated assistant-owned events into local Desknote via `huynote`.

## Brief Comparison of Alternatives

| Layer | Chosen Approach | Existing Alternatives Considered | Why This Fit Best |
| --- | --- | --- | --- |
| Edge MCP Server | Pure ESM Cloudflare Worker (`worker/src/mcp.js`, zero deps) | Cloudflare Agents SDK (`createMcpHandler`), FastMCP, Vercel MCP, AWS Lambda/API Gateway, Fly.io containers | Zero build/runtime dependencies, native Streamable HTTP JSON-RPC 2.0, stateless edge execution with low latency and simple auditing. |
| Edge Storage & Concurrency | Cloudflare D1 (SQLite) + `version_log` PK + `db.batch()` OCC | Cloudflare Durable Objects, Cloudflare KV, Supabase/Neon Postgres | D1 gives SQLite transactions (`db.batch`) on free/low-cost edge tier; `version_log` PRIMARY KEY enforces strict optimistic concurrency without requiring Durable Objects or external Postgres. KV lacks atomic transactional writes. |
| Local-First Sync | Windows pull agent calling `huynote schedule` + `huynote request` (`shell: false`) | Direct Google Calendar sync, Cloudflare Tunnel exposing local PC, Composio SaaS gateway | Keeps Desknote local-first and primary, requires zero inbound ports on Windows, works seamlessly when the PC is offline, and strips all private titles/notes before anything leaves Windows. |

## Architecture & Security Guarantees

- **Per-device Bearer Authentication (`devices` table):** Each device (`role = 'ai'` for `/mcp`, `role = 'agent'` for `/sync/*`) gets a distinct random bearer token (`dnp_<role>_...`). Only SHA-256 hashes are stored in D1 and verified with constant-time comparison; individual devices can be revoked independently.
- **Atomic, Versioned, Idempotent Offline Queue:**
  - Every state mutation (`enqueue` or `sync_commit`) writes `baseVersion + 1` into `version_log(version PRIMARY KEY)` inside a single D1 `db.batch()` transaction, rolling back concurrent writes automatically (`VERSION_CONFLICT`).
  - Remote AI mutations require `idempotencyKey` + `baseVersion`; identical retries replay the original operation safely, while key reuse with altered payloads returns `IDEMPOTENCY_CONFLICT`.
  - The Windows pull agent persists resolved operation IDs in a local crash-recovery ledger (`agent-state.json`) before committing acks, preventing duplicate writes if the network drops mid-sync.
- **Assistant-Only Dated Event Scope & Conflict Rejection:**
  - Remote AI can only create, update, or delete same-day dated events (`date`, `time`, `endTime`, `repeat: 'none'`, `important: false`) tagged with ID `rp_<16 hex>` and note marker `[remote-planner:assistant]`.
  - Both the Worker (against snapshot + pending offline queue) and the Windows agent (against live `huynote schedule`, including overnight sessions) reject overlapping slots.
- **Private Minimal Snapshot:**
  - User tasks, routines, notes, descriptions, subtasks, `sourceRefs`, and user event titles are stripped locally on Windows and collapsed into merged opaque `busyBlocks` (`{ date, start, end }`).
  - Only assistant-owned events retain `{ id, title, date, time, endTime, notify }`.
- **No Shell Injection:**
  - `agent/huynote.js` invokes `process.execPath` (`node`) directly with `desk-note/cli.js` and `shell: false`, rejects `.cmd`/`.bat` shims, validates ISO dates strictly, allows only `event.add` / `event.update` / `event.delete`, and passes payloads solely through temporary JSON files cleaned up in `finally`.

## Setup Steps (Manual — Not Deployed Automatically)

### Prerequisites
- Node.js >= 22.5 (tested on Node 24; zero npm dependencies required for tests or agent).
- Cloudflare account + Wrangler CLI (`npx wrangler`) when you are ready to deploy.
- Local Desknote installation (`../cli.js`).

### 1. Run Automated Tests Locally

```powershell
cd $env:USERPROFILE\Projects\desk-note\remote-planner
npm test
```

Tests run against an in-memory SQLite D1 adapter (`node:sqlite`) and a mocked `huynote` runner; they never touch `%APPDATA%/Desknote/tasknest.json` or deploy anything.

### 2. Create D1 Database & Apply Schema

```powershell
cd $env:USERPROFILE\Projects\desk-note\remote-planner\worker
npx wrangler d1 create desknote-remote-planner
```

Copy `worker/wrangler.toml.example` to `worker/wrangler.toml` first. Copy the returned `database_id` into `remote-planner/worker/wrangler.toml`, then apply the migration:

```powershell
npx wrangler d1 migrations apply desknote-remote-planner --remote
```

### 3. Provision Per-Device Bearer Tokens

Generate separate tokens for your Windows pull agent and each remote AI client:

```powershell
cd $env:USERPROFILE\Projects\desk-note\remote-planner
node scripts/provision-device.js --device-id win-desktop --role agent --name "Windows Desknote Agent"
node scripts/provision-device.js --device-id ai-laptop --role ai --name "Remote AI Laptop"
```

Run the printed `npx wrangler d1 execute ...` commands to insert the SHA-256 token hashes into D1, and save each raw `BEARER_TOKEN` privately on its respective device.

### 4. Deploy Worker

```powershell
cd $env:USERPROFILE\Projects\desk-note\remote-planner\worker
npx wrangler deploy
```

### 5. Configure Remote AI MCP Client

Point your MCP Streamable HTTP client at:

- **URL:** `https://<your-worker>.workers.dev/mcp`
- **Transport:** Streamable HTTP (`POST /mcp`, JSON-RPC 2.0, `MCP-Protocol-Version: 2025-03-26`)
- **Headers:** `Authorization: Bearer <your-ai-device-token>`

Exposed MCP tools:
- `planner_get_snapshot` — read `stateVersion`, redacted `busyBlocks`, and effective `assistantEvents`
- `planner_create_event` — queue a non-conflicting dated assistant event
- `planner_update_event` — queue an update to an existing `rp_...` assistant event
- `planner_delete_event` — queue deletion of an existing `rp_...` assistant event
- `planner_get_operation` — inspect sync status (`pending` / `applied` / `rejected`) by `opId` or `idempotencyKey`
- `planner_list_operations` — list recent operations for the calling device

### 6. Run Windows Pull Agent

Test one sync cycle (replace placeholders with your deployed URL and `agent` token):

```powershell
cd $env:USERPROFILE\Projects\desk-note\remote-planner
$env:REMOTE_PLANNER_URL = "https://<your-worker>.workers.dev"
$env:REMOTE_PLANNER_AGENT_TOKEN = "<your-agent-device-token>"
node agent/cli.js --once
```

For continuous background polling, use `--loop` (`REMOTE_PLANNER_INTERVAL_MS`, default `60000` ms) or register a Windows Task Scheduler job running `node agent/cli.js --once` every 1–5 minutes under your local user account.
