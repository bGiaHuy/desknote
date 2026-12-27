import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createHuynoteClient } from '../agent/huynote.js';
import { buildMinimalSnapshot } from '../agent/snapshot.js';
import { runSyncCycle } from '../agent/sync.js';
import { ASSISTANT_NOTE_MARKER, sha256Hex } from '../shared/protocol.js';
import { handleRequest } from '../worker/src/index.js';
import { SqliteD1Database } from './d1-sqlite.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATION_PATH = path.resolve(__dirname, '..', 'worker', 'migrations', '0001_init.sql');

const AI_TOKEN_1 = 'dnp_ai_test_token_device_one_000000000001';
const AI_TOKEN_2 = 'dnp_ai_test_token_device_two_000000000002';
const AGENT_TOKEN = 'dnp_agent_test_token_windows_00000000001';
const REVOKED_TOKEN = 'dnp_ai_revoked_device_token_000000000003';

async function seedDb() {
  const db = new SqliteD1Database(MIGRATION_PATH);
  const now = Date.now();
  const entries = [
    ['ai-laptop', 'Remote AI Laptop', 'ai', AI_TOKEN_1, null],
    ['ai-phone', 'Remote AI Phone', 'ai', AI_TOKEN_2, null],
    ['win-desktop', 'Windows Desknote Agent', 'agent', AGENT_TOKEN, null],
    ['ai-old', 'Revoked AI Client', 'ai', REVOKED_TOKEN, now - 1000],
  ];
  for (const [id, name, role, token, revokedAt] of entries) {
    const hash = await sha256Hex(token);
    await db
      .prepare(
        'INSERT INTO devices (device_id, name, role, token_hash, token_prefix, revoked_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)'
      )
      .bind(id, name, role, hash, token.slice(0, 14), revokedAt, now)
      .run();
  }
  return db;
}

async function callWorker(db, urlPath, { method = 'GET', token = null, body = null, headers = {} } = {}) {
  const reqHeaders = new Headers(headers);
  if (token) reqHeaders.set('Authorization', `Bearer ${token}`);
  if (body !== null && !reqHeaders.has('Content-Type')) {
    reqHeaders.set('Content-Type', 'application/json');
  }
  const req = new Request(`https://planner.example.test${urlPath}`, {
    method,
    headers: reqHeaders,
    body: body === null ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
  });
  const res = await handleRequest(req, { DB: db });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  return { status: res.status, headers: res.headers, json };
}

async function callMcpTool(db, token, name, args = {}, id = 1) {
  const res = await callWorker(db, '/mcp', {
    method: 'POST',
    token,
    headers: { Accept: 'application/json, text/event-stream' },
    body: {
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name, arguments: args },
    },
  });
  assert.equal(res.status, 200);
  return res.json.result;
}

function makeFakeDesknote(initialEvents = [], initialRoutines = [], initialTasks = []) {
  const state = {
    events: initialEvents.map((e) => ({ ...e })),
    routines: initialRoutines.map((r) => ({ ...r })),
    tasks: initialTasks.map((t) => ({ ...t })),
    requestCalls: [],
  };

  return {
    state,
    huynote: {
      async schedule(from, to) {
        const out = [];
        for (const t of state.tasks) {
          if (t.date && t.date >= from && t.date <= to) {
            out.push({ ...t, kind: 'task', sourceId: t.id });
          }
          if (t.plannedDate && t.plannedDate >= from && t.plannedDate <= to) {
            out.push({
              ...t,
              date: t.plannedDate,
              time: t.plannedTime || '',
              endTime: t.endTime || '',
              title: `Work · ${t.title}`,
              kind: 'task',
              sourceId: t.id,
              occurrenceType: 'work',
            });
          }
        }
        for (const e of state.events) {
          if (e.date >= from && e.date <= to) {
            out.push({ ...e, kind: 'event', sourceId: e.id, done: false });
          }
        }
        for (const r of state.routines) {
          if (r.date >= from && r.date <= to) {
            out.push({ ...r, kind: 'routine', sourceId: r.id });
          }
        }
        return out;
      },
      async request(payload) {
        state.requestCalls.push(JSON.parse(JSON.stringify(payload)));
        if (payload.command === 'event.add') {
          if (state.events.some((e) => e.id === payload.id)) {
            throw new Error(`Duplicate event ID: ${payload.id}`);
          }
          const created = { id: payload.id, ...payload.fields };
          state.events.push(created);
          return created;
        }
        if (payload.command === 'event.update') {
          const ev = state.events.find((e) => e.id === payload.id);
          if (!ev) throw new Error(`Not found: ${payload.id}`);
          Object.assign(ev, payload.fields);
          return ev;
        }
        if (payload.command === 'event.delete') {
          const idx = state.events.findIndex((e) => e.id === payload.id);
          if (idx === -1) throw new Error(`Not found: ${payload.id}`);
          state.events.splice(idx, 1);
          return { deleted: payload.id };
        }
        throw new Error(`Unsupported command: ${payload.command}`);
      },
    },
  };
}

function makeWorkerFetch(db, { failNextCommit = false } = {}) {
  let shouldFailCommit = failNextCommit;
  return async (url, init = {}) => {
    const parsed = new URL(url);
    if (shouldFailCommit && parsed.pathname === '/sync/commit') {
      shouldFailCommit = false;
      throw new Error('Simulated network drop before commit response');
    }
    const req = new Request(url, init);
    return handleRequest(req, { DB: db });
  };
}

let tempDirs = [];
afterEach(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  tempDirs = [];
});

describe('1. Per-device Bearer Auth & Role Isolation', () => {
  it('enforces valid, unrevoked, role-matched bearer tokens', async () => {
    const db = await seedDb();
    try {
      const health = await callWorker(db, '/health');
      assert.equal(health.status, 200);
      assert.equal(health.json.ok, true);

      // Missing auth -> 401
      const noAuth = await callWorker(db, '/mcp', { method: 'POST', body: { jsonrpc: '2.0', id: 1, method: 'ping' } });
      assert.equal(noAuth.status, 401);
      assert.match(noAuth.headers.get('www-authenticate') || '', /Bearer/);

      // Bad token -> 401
      const badAuth = await callWorker(db, '/mcp', {
        method: 'POST',
        token: 'dnp_ai_wrong_token_00000000000000000000',
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
      });
      assert.equal(badAuth.status, 401);

      // Revoked token -> 401 TOKEN_REVOKED
      const revoked = await callWorker(db, '/mcp', {
        method: 'POST',
        token: REVOKED_TOKEN,
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
      });
      assert.equal(revoked.status, 401);
      assert.equal(revoked.json.error, 'TOKEN_REVOKED');

      // Role mismatch: AI cannot call /sync/pending, Agent cannot call /mcp
      const aiOnSync = await callWorker(db, '/sync/pending', { token: AI_TOKEN_1 });
      assert.equal(aiOnSync.status, 403);
      assert.equal(aiOnSync.json.error, 'FORBIDDEN_ROLE');

      const agentOnMcp = await callWorker(db, '/mcp', {
        method: 'POST',
        token: AGENT_TOKEN,
        body: { jsonrpc: '2.0', id: 1, method: 'ping' },
      });
      assert.equal(agentOnMcp.status, 403);
      assert.equal(agentOnMcp.json.error, 'FORBIDDEN_ROLE');
    } finally {
      db.close();
    }
  });
});

describe('2. MCP Streamable HTTP Transport', () => {
  it('handles initialize, notifications, ping, tools/list, and HTTP methods', async () => {
    const db = await seedDb();
    try {
      const init = await callWorker(db, '/mcp', {
        method: 'POST',
        token: AI_TOKEN_1,
        headers: { Accept: 'application/json, text/event-stream' },
        body: {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-03-26',
            capabilities: {},
            clientInfo: { name: 'test-ai', version: '1.0' },
          },
        },
      });
      assert.equal(init.status, 200);
      assert.equal(init.headers.get('mcp-protocol-version'), '2025-03-26');
      assert.equal(init.json.result.protocolVersion, '2025-03-26');
      assert.equal(init.json.result.serverInfo.name, 'desknote-remote-planner');

      const notif = await callWorker(db, '/mcp', {
        method: 'POST',
        token: AI_TOKEN_1,
        body: { jsonrpc: '2.0', method: 'notifications/initialized' },
      });
      assert.equal(notif.status, 202);

      const ping = await callWorker(db, '/mcp', {
        method: 'POST',
        token: AI_TOKEN_1,
        body: { jsonrpc: '2.0', id: 2, method: 'ping' },
      });
      assert.equal(ping.status, 200);
      assert.deepEqual(ping.json.result, {});

      const tools = await callWorker(db, '/mcp', {
        method: 'POST',
        token: AI_TOKEN_1,
        body: { jsonrpc: '2.0', id: 3, method: 'tools/list' },
      });
      const names = tools.json.result.tools.map((t) => t.name);
      assert.deepEqual(names, [
        'planner_get_snapshot',
        'planner_create_event',
        'planner_update_event',
        'planner_delete_event',
        'planner_get_operation',
        'planner_list_operations',
      ]);

      const getRes = await callWorker(db, '/mcp', { method: 'GET', token: AI_TOKEN_1 });
      assert.equal(getRes.status, 405);

      const delRes = await callWorker(db, '/mcp', { method: 'DELETE', token: AI_TOKEN_1 });
      assert.equal(delRes.status, 204);

      const badJson = await callWorker(db, '/mcp', { method: 'POST', token: AI_TOKEN_1, body: '{bad' });
      assert.equal(badJson.status, 400);
      assert.equal(badJson.json.error.code, -32700);
    } finally {
      db.close();
    }
  });
});

describe('3. Private Minimal Snapshot Redaction', () => {
  it('strips all user titles, notes, subtasks, sourceRefs and merges overnight busy blocks', () => {
    const rawOccurrences = [
      // Previous night overnight sleep routine spilling into 2026-12-28 00:00-06:30
      {
        id: 'sleep1',
        sourceId: 'sleep1',
        kind: 'routine',
        title: 'SECRET_SLEEP_ROUTINE',
        notes: 'PRIVATE_HEALTH_NOTE',
        date: '2026-12-27',
        time: '22:30',
        endTime: '06:30',
        done: false,
      },
      // Private user task with sensitive fields
      {
        id: 'task1',
        sourceId: 'task1',
        kind: 'task',
        occurrenceType: 'work',
        title: 'SECRET_SALARY_NEGOTIATION',
        notes: 'CONFIDENTIAL_BOSS_EMAIL',
        desc: 'PRIVATE_DESC',
        subtasks: [{ id: 's1', text: 'SECRET_SUBTASK', done: false }],
        sourceRefs: [{ source: 'gmail', id: 'm1', threadId: 't1' }],
        date: '2026-12-28',
        time: '09:00',
        endTime: '10:00',
        done: false,
      },
      // Adjacent private user event (should merge with 09:00-10:00 into 09:00-11:30!)
      {
        id: 'evt_user',
        sourceId: 'evt_user',
        kind: 'event',
        title: 'SECRET_DOCTOR_APPOINTMENT',
        notes: 'MEDICAL_RECORD_123',
        date: '2026-12-28',
        time: '10:00',
        endTime: '11:30',
        repeat: 'none',
        important: true,
        done: false,
      },
      // Completed routine should not block
      {
        id: 'done_r',
        sourceId: 'done_r',
        kind: 'routine',
        title: 'COMPLETED_WORKOUT',
        date: '2026-12-28',
        time: '12:00',
        endTime: '12:30',
        done: true,
      },
      // Conditional 2NDFE exam with notify:false should not block
      {
        id: 'exam_2ndfe',
        sourceId: 'exam_2ndfe',
        kind: 'event',
        title: 'SECRET_2NDFE_EXAM',
        notes: '2NDFE conditional',
        date: '2026-12-28',
        time: '13:00',
        endTime: '14:00',
        notify: false,
        done: false,
      },
      // Assistant-owned event: minimal fields kept, notes stripped
      {
        id: 'rp_0123456789abcdef',
        sourceId: 'rp_0123456789abcdef',
        kind: 'event',
        title: 'AI Focus Block',
        notes: `${ASSISTANT_NOTE_MARKER} op=op_abc device=ai-laptop`,
        date: '2026-12-28',
        time: '15:00',
        endTime: '16:00',
        repeat: 'none',
        notify: true,
        done: false,
      },
    ];

    const snap = buildMinimalSnapshot(rawOccurrences, {
      windowFrom: '2026-12-28',
      windowTo: '2027-01-03',
      timezone: 'Asia/Saigon',
    });

    const serialized = JSON.stringify(snap);
    for (const secret of [
      'SECRET_SLEEP_ROUTINE',
      'PRIVATE_HEALTH_NOTE',
      'SECRET_SALARY_NEGOTIATION',
      'CONFIDENTIAL_BOSS_EMAIL',
      'PRIVATE_DESC',
      'SECRET_SUBTASK',
      'SECRET_DOCTOR_APPOINTMENT',
      'MEDICAL_RECORD_123',
      'SECRET_2NDFE_EXAM',
      'COMPLETED_WORKOUT',
      ASSISTANT_NOTE_MARKER,
      'gmail',
    ]) {
      assert.equal(serialized.includes(secret), false, `Snapshot leaked secret string: ${secret}`);
    }

    assert.deepEqual(snap.busyBlocks, [
      { date: '2026-12-28', start: '00:00', end: '06:30' },
      { date: '2026-12-28', start: '09:00', end: '11:30' },
    ]);
    assert.deepEqual(snap.assistantEvents, [
      {
        id: 'rp_0123456789abcdef',
        title: 'AI Focus Block',
        date: '2026-12-28',
        time: '15:00',
        endTime: '16:00',
        notify: true,
      },
    ]);
  });
});

describe('4. Atomic Versioned Idempotent Offline Queue & Conflict Rejection', () => {
  it('enforces baseVersion OCC, idempotency, conflict checks, and assistant-only mutations', async () => {
    const db = await seedDb();
    try {
      // Before any snapshot exists -> NO_SNAPSHOT
      const noSnap = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 0,
        idempotencyKey: 'create-before-snap',
        title: 'Early Event',
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(noSnap.isError, true);
      assert.equal(noSnap.structuredContent.error, 'NO_SNAPSHOT');

      // Agent pushes initial snapshot (version 0 -> 1)
      const commit1 = await callWorker(db, '/sync/commit', {
        method: 'POST',
        token: AGENT_TOKEN,
        body: {
          baseStateVersion: 0,
          acks: [],
          snapshot: {
            windowFrom: '2026-12-28',
            windowTo: '2027-01-03',
            timezone: 'Asia/Saigon',
            busyBlocks: [
              { date: '2026-12-28', start: '00:00', end: '06:30' },
              { date: '2026-12-28', start: '09:00', end: '11:00' },
            ],
            assistantEvents: [],
          },
        },
      });
      assert.equal(commit1.status, 200);
      assert.equal(commit1.json.stateVersion, 1);

      // Conflict against busy block -> rejected
      const busyConflict = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'conflict-busy-001',
        title: 'Overlaps Morning',
        date: '2026-12-28',
        time: '10:30',
        endTime: '11:30',
      });
      assert.equal(busyConflict.isError, true);
      assert.equal(busyConflict.structuredContent.error, 'TIME_CONFLICT');

      // Out-of-window date -> rejected
      const outOfWindow = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'out-of-window-001',
        title: 'Too Far',
        date: '2027-02-01',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(outOfWindow.isError, true);
      assert.equal(outOfWindow.structuredContent.error, 'OUT_OF_WINDOW');

      // Reject mutating a non-assistant event ID
      const nonAssistant = await callMcpTool(db, AI_TOKEN_1, 'planner_delete_event', {
        baseVersion: 1,
        idempotencyKey: 'del-user-event-001',
        eventId: 'user_evt_123',
      });
      assert.equal(nonAssistant.isError, true);
      assert.equal(nonAssistant.structuredContent.error, 'NOT_ASSISTANT_EVENT');

      // Valid create while Windows is offline (version 1 -> 2)
      const created = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'create-slot-0001',
        title: 'Study Systems Design',
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(created.isError, false);
      assert.equal(created.structuredContent.idempotentReplay, false);
      assert.equal(created.structuredContent.stateVersion, 2);
      const eventId = created.structuredContent.operation.eventId;
      assert.match(eventId, /^rp_[a-f0-9]{16}$/);

      // Exact idempotent replay (even with old baseVersion=1!) -> returns same op, no version bump
      const replay = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'create-slot-0001',
        title: 'Study Systems Design',
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(replay.isError, false);
      assert.equal(replay.structuredContent.idempotentReplay, true);
      assert.equal(replay.structuredContent.operation.opId, created.structuredContent.operation.opId);
      assert.equal(replay.structuredContent.operation.eventId, eventId);

      // Reusing same idempotencyKey with different payload -> IDEMPOTENCY_CONFLICT
      const keyReuse = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 2,
        idempotencyKey: 'create-slot-0001',
        title: 'Different Title',
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(keyReuse.isError, true);
      assert.equal(keyReuse.structuredContent.error, 'IDEMPOTENCY_CONFLICT');

      // Stale baseVersion with a new key -> VERSION_CONFLICT
      const stale = await callMcpTool(db, AI_TOKEN_2, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'stale-write-0001',
        title: 'Stale Write',
        date: '2026-12-28',
        time: '16:00',
        endTime: '17:00',
      });
      assert.equal(stale.isError, true);
      assert.equal(stale.structuredContent.error, 'VERSION_CONFLICT');
      assert.equal(stale.structuredContent.details.currentVersion, 2);

      // Second AI device cannot overlap the pending offline event created by AI device 1
      const pendingConflict = await callMcpTool(db, AI_TOKEN_2, 'planner_create_event', {
        baseVersion: 2,
        idempotencyKey: 'overlap-pending-01',
        title: 'Double Book',
        date: '2026-12-28',
        time: '14:30',
        endTime: '15:30',
      });
      assert.equal(pendingConflict.isError, true);
      assert.equal(pendingConflict.structuredContent.error, 'TIME_CONFLICT');

      // Device isolation: AI device 2 cannot inspect AI device 1's op
      const crossDeviceOp = await callMcpTool(db, AI_TOKEN_2, 'planner_get_operation', {
        opId: created.structuredContent.operation.opId,
      });
      assert.equal(crossDeviceOp.isError, true);
      assert.equal(crossDeviceOp.structuredContent.error, 'OP_NOT_FOUND');

      // AI device 1 updates its queued offline event (version 2 -> 3)
      const updated = await callMcpTool(db, AI_TOKEN_1, 'planner_update_event', {
        baseVersion: 2,
        idempotencyKey: 'update-slot-0001',
        eventId,
        time: '15:00',
        endTime: '16:00',
      });
      assert.equal(updated.isError, false);
      assert.equal(updated.structuredContent.stateVersion, 3);

      // Snapshot projection reflects updated offline event at 15:00-16:00
      const snap = await callMcpTool(db, AI_TOKEN_1, 'planner_get_snapshot', {});
      assert.equal(snap.structuredContent.stateVersion, 3);
      assert.equal(snap.structuredContent.pendingOpsCount, 2);
      assert.equal(snap.structuredContent.assistantEvents.length, 1);
      assert.equal(snap.structuredContent.assistantEvents[0].time, '15:00');

      // Concurrent write simulation: two distinct devices race on baseVersion=3
      const [raceA, raceB] = await Promise.all([
        callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
          baseVersion: 3,
          idempotencyKey: 'race-device1-0001',
          title: 'Race Winner A',
          date: '2026-12-29',
          time: '10:00',
          endTime: '11:00',
        }),
        callMcpTool(db, AI_TOKEN_2, 'planner_create_event', {
          baseVersion: 3,
          idempotencyKey: 'race-device2-0001',
          title: 'Race Contender B',
          date: '2026-12-29',
          time: '13:00',
          endTime: '14:00',
        }),
      ]);
      const successes = [raceA, raceB].filter((r) => !r.isError);
      const conflicts = [raceA, raceB].filter((r) => r.isError && r.structuredContent.error === 'VERSION_CONFLICT');
      assert.equal(successes.length, 1);
      assert.equal(conflicts.length, 1);
      assert.equal(successes[0].structuredContent.stateVersion, 4);
    } finally {
      db.close();
    }
  });
});

describe('5. End-to-End Windows Pull Agent Sync, Live Conflict Rejection & Crash Recovery', () => {
  it('syncs queued ops to Desknote, rejects live local conflicts, and recovers from mid-sync crash idempotently', async () => {
    const db = await seedDb();
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-agent-test-'));
    tempDirs.push(tmpDir);
    const stateFile = path.join(tmpDir, 'agent-state.json');

    try {
      const fake = makeFakeDesknote(
        [
          {
            id: 'user_class1',
            title: 'Private Class',
            date: '2026-12-28',
            time: '08:00',
            endTime: '10:00',
            repeat: 'none',
            important: false,
            notes: 'User owned',
          },
          // Impostor ID without assistant marker: agent must NEVER mutate/delete this!
          {
            id: 'rp_aaaaaaaaaaaaaaaa',
            title: 'User Event With Spoofed Prefix',
            date: '2026-12-28',
            time: '12:00',
            endTime: '13:00',
            repeat: 'none',
            important: false,
            notes: 'Created manually by user',
          },
        ],
        [],
        []
      );

      const workerFetch = makeWorkerFetch(db);
      const todayFn = () => '2026-12-28';

      // Initial sync publishes minimal snapshot (stateVersion: 0 -> 1)
      const sync1 = await runSyncCycle({
        workerUrl: 'https://planner.example.test',
        agentToken: AGENT_TOKEN,
        huynote: fake.huynote,
        stateFile,
        windowDays: 7,
        todayFn,
        fetchImpl: workerFetch,
      });
      assert.equal(sync1.ok, true);
      assert.equal(sync1.stateVersion, 1);

      // Remote AI queues 2 events while Windows is offline
      const op1 = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 1,
        idempotencyKey: 'e2e-create-0001',
        title: 'Read Distributed Systems Paper',
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
      });
      assert.equal(op1.isError, false);

      const op2 = await callMcpTool(db, AI_TOKEN_1, 'planner_create_event', {
        baseVersion: 2,
        idempotencyKey: 'e2e-create-0002',
        title: 'Write Summary',
        date: '2026-12-28',
        time: '16:00',
        endTime: '17:00',
      });
      assert.equal(op2.isError, false);

      // Before Windows syncs, user adds a live local event at 16:30-17:30 -> creates a live conflict with op2!
      fake.state.events.push({
        id: 'local_urgent',
        title: 'PRIVATE_CALL',
        date: '2026-12-28',
        time: '16:30',
        endTime: '17:30',
        repeat: 'none',
        important: false,
        notes: 'Personal',
      });

      // Run pull agent sync
      const sync2 = await runSyncCycle({
        workerUrl: 'https://planner.example.test',
        agentToken: AGENT_TOKEN,
        huynote: fake.huynote,
        stateFile,
        windowDays: 7,
        todayFn,
        fetchImpl: workerFetch,
      });
      assert.equal(sync2.ok, true);
      assert.equal(sync2.appliedCount, 1);
      assert.equal(sync2.rejectedCount, 1);

      // Verify local Desknote has op1 (with assistant note marker) and NOT op2
      const event1Id = op1.structuredContent.operation.eventId;
      const event2Id = op2.structuredContent.operation.eventId;
      const saved1 = fake.state.events.find((e) => e.id === event1Id);
      assert.ok(saved1);
      assert.equal(saved1.repeat, 'none');
      assert.equal(saved1.important, false);
      assert.match(saved1.notes, /\[remote-planner:assistant\]/);
      assert.equal(fake.state.events.find((e) => e.id === event2Id), undefined);

      // Remote AI checks operation statuses
      const st1 = await callMcpTool(db, AI_TOKEN_1, 'planner_get_operation', {
        opId: op1.structuredContent.operation.opId,
      });
      assert.equal(st1.structuredContent.status, 'applied');

      const st2 = await callMcpTool(db, AI_TOKEN_1, 'planner_get_operation', {
        opId: op2.structuredContent.operation.opId,
      });
      assert.equal(st2.structuredContent.status, 'rejected');
      assert.match(st2.structuredContent.reason, /LOCAL_TIME_CONFLICT/);

      // Crash-recovery test: queue op3 (delete event1), drop network right before /sync/commit!
      const snapNow = await callMcpTool(db, AI_TOKEN_1, 'planner_get_snapshot', {});
      const op3 = await callMcpTool(db, AI_TOKEN_1, 'planner_delete_event', {
        baseVersion: snapNow.structuredContent.stateVersion,
        idempotencyKey: 'e2e-delete-0003',
        eventId: event1Id,
      });
      assert.equal(op3.isError, false);

      const callsBeforeCrash = fake.state.requestCalls.length;
      const flakyFetch = makeWorkerFetch(db, { failNextCommit: true });
      await assert.rejects(
        () =>
          runSyncCycle({
            workerUrl: 'https://planner.example.test',
            agentToken: AGENT_TOKEN,
            huynote: fake.huynote,
            stateFile,
            windowDays: 7,
            todayFn,
            fetchImpl: flakyFetch,
          }),
        /Simulated network drop/
      );
      // Local delete ran once and was recorded in stateFile
      assert.equal(fake.state.requestCalls.length, callsBeforeCrash + 1);
      assert.equal(fake.state.events.find((e) => e.id === event1Id), undefined);

      // Retry sync after crash -> must NOT call huynote.request again, must ack cleanly!
      const syncRecover = await runSyncCycle({
        workerUrl: 'https://planner.example.test',
        agentToken: AGENT_TOKEN,
        huynote: fake.huynote,
        stateFile,
        windowDays: 7,
        todayFn,
        fetchImpl: workerFetch,
      });
      assert.equal(syncRecover.ok, true);
      assert.equal(fake.state.requestCalls.length, callsBeforeCrash + 1);

      const st3 = await callMcpTool(db, AI_TOKEN_1, 'planner_get_operation', {
        opId: op3.structuredContent.operation.opId,
      });
      assert.equal(st3.structuredContent.status, 'applied');

      // Spoofed prefix event without assistant marker is untouched and invisible to assistantEvents
      assert.ok(fake.state.events.find((e) => e.id === 'rp_aaaaaaaaaaaaaaaa'));
      const finalSnap = await callMcpTool(db, AI_TOKEN_1, 'planner_get_snapshot', {});
      assert.equal(finalSnap.structuredContent.assistantEvents.length, 0);
      assert.equal(JSON.stringify(finalSnap.structuredContent).includes('PRIVATE_CALL'), false);
    } finally {
      db.close();
    }
  });
});

describe('6. No Shell Injection & Safe huynote Execution', () => {
  it('uses execFile with shell:false, temp JSON files, and rejects unsafe commands/args/urls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rp-huynote-sec-'));
    tempDirs.push(tmpDir);

    const invocations = [];
    const client = createHuynoteClient({
      cliJsPath: path.join(tmpDir, 'cli.js'),
      tempDir: tmpDir,
      execFileImpl: async (bin, args, options) => {
        const snapshot = { bin, args: [...args], options: { ...options }, fileContent: null };
        if (args[1] === 'request') {
          snapshot.fileContent = fs.readFileSync(args[2], 'utf8');
        }
        invocations.push(snapshot);
        return { stdout: args[1] === 'schedule' ? '[]' : '{"ok":true}', stderr: '' };
      },
    });

    const adversarialTitle = '$(whoami) & calc.exe | del * " ; --evil';
    await client.request({
      command: 'event.add',
      id: 'rp_1234567890abcdef',
      fields: {
        title: adversarialTitle,
        date: '2026-12-28',
        time: '14:00',
        endTime: '15:00',
        repeat: 'none',
        important: false,
        notify: true,
        notes: ASSISTANT_NOTE_MARKER,
      },
    });

    assert.equal(invocations.length, 1);
    assert.equal(invocations[0].options.shell, false);
    assert.equal(invocations[0].options.windowsHide, true);
    assert.equal(invocations[0].args[1], 'request');
    // Adversarial title must NEVER appear in CLI arguments
    assert.equal(invocations[0].args.join(' ').includes('whoami'), false);
    assert.equal(invocations[0].args.join(' ').includes('calc.exe'), false);
    // Data was passed safely inside JSON file and cleaned up immediately
    assert.equal(JSON.parse(invocations[0].fileContent).fields.title, adversarialTitle);
    assert.equal(fs.existsSync(invocations[0].args[2]), false);

    // Reject shell metacharacters in schedule dates
    await assert.rejects(() => client.schedule('2026-12-28 & calc', '2026-12-29'), { code: 'INVALID_INPUT' });

    // Reject disallowed huynote commands (tasks, routines, batch, delete)
    await assert.rejects(() => client.request({ command: 'add', fields: { title: 'Task' } }), { code: 'DISALLOWED_COMMAND' });
    await assert.rejects(() => client.request({ command: 'routine.add', fields: { title: 'R' } }), { code: 'DISALLOWED_COMMAND' });
    await assert.rejects(() => client.request({ command: 'batch', operations: [] }), { code: 'DISALLOWED_COMMAND' });

    // Reject .cmd / .bat shims
    assert.throws(() => createHuynoteClient({ executablePath: 'C:\\bin\\huynote.cmd' }), { code: 'INVALID_CONFIG' });

    // Reject insecure non-localhost HTTP URLs in sync agent
    await assert.rejects(
      () =>
        runSyncCycle({
          workerUrl: 'http://remote.example.com',
          agentToken: AGENT_TOKEN,
          huynote: client,
        }),
      { code: 'INSECURE_URL' }
    );
  });
});
