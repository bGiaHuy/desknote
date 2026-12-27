import fs from 'node:fs';
import path from 'node:path';
import {
  ASSISTANT_ID_RE,
  OP_ACTIONS,
  PlannerError,
  addDays,
  buildAssistantNotes,
  findConflicts,
  validateEventFields,
} from '../shared/protocol.js';
import { buildMinimalSnapshot } from './snapshot.js';

const MAX_LEDGER_ENTRIES = 500;

export function localIsoToday(now = new Date()) {
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function readLocalState(stateFile) {
  if (!stateFile || !fs.existsSync(stateFile)) {
    return { resolvedOps: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.resolvedOps && typeof parsed.resolvedOps === 'object') {
      return { resolvedOps: parsed.resolvedOps };
    }
  } catch {
    // Fall back to empty state if file is unreadable.
  }
  return { resolvedOps: {} };
}

function writeLocalState(stateFile, state) {
  if (!stateFile) return;
  const entries = Object.entries(state.resolvedOps);
  if (entries.length > MAX_LEDGER_ENTRIES) {
    entries.sort((a, b) => (a[1].resolvedAt || 0) - (b[1].resolvedAt || 0));
    state.resolvedOps = Object.fromEntries(entries.slice(entries.length - MAX_LEDGER_ENTRIES));
  }
  fs.mkdirSync(path.dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, stateFile);
}

async function fetchJson(fetchImpl, url, options) {
  const res = await fetchImpl(url, options);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { raw: text };
  }
  return { status: res.status, ok: res.ok, data };
}

function assertSafeWorkerUrl(workerUrl) {
  let parsed;
  try {
    parsed = new URL(workerUrl);
  } catch {
    throw new PlannerError('INVALID_CONFIG', 'workerUrl must be a valid URL.');
  }
  const isLocal = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocal)) {
    throw new PlannerError('INSECURE_URL', 'workerUrl must use https:// (http:// is allowed only for localhost/127.0.0.1).');
  }
  return parsed.toString().replace(/\/+$/, '');
}

async function applySingleOpLocally({ op, huynote, liveBusyBlocks, liveAssistantMap, windowFrom, windowTo }) {
  if (!OP_ACTIONS.includes(op.action)) {
    return { status: 'rejected', reason: `UNSUPPORTED_ACTION: ${op.action}` };
  }
  if (typeof op.eventId !== 'string' || !ASSISTANT_ID_RE.test(op.eventId)) {
    return { status: 'rejected', reason: 'NOT_ASSISTANT_EVENT: eventId is not assistant-owned.' };
  }

  if (op.action === 'create_event') {
    if (liveAssistantMap.has(op.eventId)) {
      return { status: 'rejected', reason: 'EVENT_ALREADY_EXISTS: eventId already exists locally.' };
    }
    let clean;
    try {
      clean = validateEventFields(op.payload, { windowFrom, windowTo });
    } catch (err) {
      return { status: 'rejected', reason: `${err.code || 'INVALID_INPUT'}: ${err.message}` };
    }
    const conflicts = findConflicts(clean, liveBusyBlocks, [...liveAssistantMap.values()]);
    if (conflicts.length > 0) {
      return {
        status: 'rejected',
        reason: `LOCAL_TIME_CONFLICT: overlaps ${conflicts[0].date} ${conflicts[0].start}-${conflicts[0].end}`,
      };
    }
    await huynote.request({
      command: 'event.add',
      id: op.eventId,
      fields: {
        title: clean.title,
        date: clean.date,
        time: clean.time,
        endTime: clean.endTime,
        repeat: 'none',
        important: false,
        notify: clean.notify,
        notes: buildAssistantNotes(op.opId, op.deviceId),
      },
    });
    liveAssistantMap.set(op.eventId, { id: op.eventId, ...clean });
    return { status: 'applied', reason: null };
  }

  if (op.action === 'update_event') {
    const existing = liveAssistantMap.get(op.eventId);
    if (!existing) {
      return { status: 'rejected', reason: 'NOT_ASSISTANT_EVENT_OR_MISSING: event not owned by assistant or deleted locally.' };
    }
    let clean;
    try {
      clean = validateEventFields(op.payload, { windowFrom, windowTo });
    } catch (err) {
      return { status: 'rejected', reason: `${err.code || 'INVALID_INPUT'}: ${err.message}` };
    }
    const conflicts = findConflicts(clean, liveBusyBlocks, [...liveAssistantMap.values()], op.eventId);
    if (conflicts.length > 0) {
      return {
        status: 'rejected',
        reason: `LOCAL_TIME_CONFLICT: overlaps ${conflicts[0].date} ${conflicts[0].start}-${conflicts[0].end}`,
      };
    }
    await huynote.request({
      command: 'event.update',
      id: op.eventId,
      fields: {
        title: clean.title,
        date: clean.date,
        time: clean.time,
        endTime: clean.endTime,
        repeat: 'none',
        important: false,
        notify: clean.notify,
        notes: buildAssistantNotes(op.opId, op.deviceId),
      },
    });
    liveAssistantMap.set(op.eventId, { id: op.eventId, ...clean });
    return { status: 'applied', reason: null };
  }

  // delete_event
  if (!liveAssistantMap.has(op.eventId)) {
    return { status: 'rejected', reason: 'NOT_ASSISTANT_EVENT_OR_MISSING: event not owned by assistant or already deleted.' };
  }
  await huynote.request({
    command: 'event.delete',
    id: op.eventId,
  });
  liveAssistantMap.delete(op.eventId);
  return { status: 'applied', reason: null };
}

export async function runSyncCycle({
  workerUrl,
  agentToken,
  huynote,
  stateFile = null,
  windowDays = 14,
  timezone = 'Asia/Saigon',
  todayFn = localIsoToday,
  fetchImpl = globalThis.fetch,
  maxRetries = 2,
}) {
  const baseUrl = assertSafeWorkerUrl(workerUrl);
  if (typeof agentToken !== 'string' || agentToken.length < 24) {
    throw new PlannerError('INVALID_CONFIG', 'agentToken is required.');
  }
  if (!huynote || typeof huynote.schedule !== 'function' || typeof huynote.request !== 'function') {
    throw new PlannerError('INVALID_CONFIG', 'huynote client with schedule() and request() is required.');
  }

  const safeWindowDays = Math.max(1, Math.min(60, Number(windowDays) || 14));
  const windowFrom = todayFn();
  const windowTo = addDays(windowFrom, safeWindowDays);
  const queryFrom = addDays(windowFrom, -1);
  const authHeaders = { Authorization: `Bearer ${agentToken}` };

  const localState = readLocalState(stateFile);
  let totalApplied = 0;
  let totalRejected = 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const pendingRes = await fetchJson(fetchImpl, `${baseUrl}/sync/pending`, {
      method: 'GET',
      headers: authHeaders,
    });
    if (!pendingRes.ok) {
      throw new Error(`GET /sync/pending failed (${pendingRes.status}): ${JSON.stringify(pendingRes.data)}`);
    }

    const { stateVersion, pendingOps = [] } = pendingRes.data;
    const rawOccurrences = await huynote.schedule(queryFrom, windowTo);
    const liveSnapshot = buildMinimalSnapshot(rawOccurrences, { windowFrom, windowTo, timezone });
    const liveAssistantMap = new Map(liveSnapshot.assistantEvents.map((ev) => [ev.id, { ...ev }]));

    const acks = [];
    let mutatedLocally = false;

    for (const op of pendingOps) {
      const prior = localState.resolvedOps[op.opId];
      if (prior) {
        acks.push({
          opId: op.opId,
          status: prior.status,
          ...(prior.reason ? { reason: prior.reason } : {}),
        });
        continue;
      }

      const outcome = await applySingleOpLocally({
        op,
        huynote,
        liveBusyBlocks: liveSnapshot.busyBlocks,
        liveAssistantMap,
        windowFrom,
        windowTo,
      });

      localState.resolvedOps[op.opId] = {
        status: outcome.status,
        reason: outcome.reason || null,
        resolvedAt: Date.now(),
      };
      writeLocalState(stateFile, localState);

      if (outcome.status === 'applied') {
        mutatedLocally = true;
        totalApplied++;
      } else {
        totalRejected++;
      }

      acks.push({
        opId: op.opId,
        status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
      });
    }

    const freshOccurrences = mutatedLocally ? await huynote.schedule(queryFrom, windowTo) : rawOccurrences;
    const nextSnapshot = buildMinimalSnapshot(freshOccurrences, { windowFrom, windowTo, timezone });

    const commitRes = await fetchJson(fetchImpl, `${baseUrl}/sync/commit`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        baseStateVersion: stateVersion,
        acks,
        snapshot: nextSnapshot,
      }),
    });

    if (commitRes.ok) {
      return {
        ok: true,
        attempts: attempt + 1,
        appliedCount: totalApplied,
        rejectedCount: totalRejected,
        ...commitRes.data,
      };
    }

    if (commitRes.status === 409 && commitRes.data?.error === 'VERSION_CONFLICT' && attempt < maxRetries) {
      continue;
    }

    throw new Error(`POST /sync/commit failed (${commitRes.status}): ${JSON.stringify(commitRes.data)}`);
  }

  throw new Error('Sync exceeded maximum retries due to concurrent updates.');
}
