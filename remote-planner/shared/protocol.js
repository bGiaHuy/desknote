// Shared validation, interval math, ownership rules, and hashing for Worker + Windows agent.

export const ASSISTANT_ID_PREFIX = 'rp_';
export const ASSISTANT_ID_RE = /^rp_[a-f0-9]{16}$/;
export const ASSISTANT_NOTE_MARKER = '[remote-planner:assistant]';
export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
export const DEVICE_ID_RE = /^[a-z0-9][a-z0-9_-]{1,63}$/;
export const OP_ACTIONS = Object.freeze(['create_event', 'update_event', 'delete_event']);

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const END_TIME_RE = /^(([01]\d|2[0-3]):[0-5]\d|24:00)$/;
const DAY_MS = 86400000;

export function validDate(s) {
  if (typeof s !== 'string' || !DATE_RE.test(s) || s < '1900-01-01' || s > '9999-12-31') return false;
  const ts = Date.parse(`${s}T12:00:00Z`);
  return Number.isFinite(ts) && new Date(ts).toISOString().slice(0, 10) === s;
}

export function validTime(s, { allow24 = false } = {}) {
  if (typeof s !== 'string') return false;
  return allow24 ? END_TIME_RE.test(s) : TIME_RE.test(s);
}

export function timeToMinutes(hhmm) {
  if (hhmm === '24:00') return 1440;
  const [h, m] = hhmm.split(':').map(Number);
  return h * 60 + m;
}

export function minutesToTime(total) {
  const clamped = Math.max(0, Math.min(1440, Math.round(total)));
  if (clamped === 1440) return '24:00';
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

export function addDays(isoDate, delta) {
  const ms = Date.parse(`${isoDate}T00:00:00Z`) + delta * DAY_MS;
  return new Date(ms).toISOString().slice(0, 10);
}

export function daysBetween(from, to) {
  return Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
}

export function isAssistantEvent(item) {
  if (!item || typeof item !== 'object') return false;
  const id = item.sourceId || item.id;
  if (item.kind !== undefined && item.kind !== 'event') return false;
  if (typeof id !== 'string' || !ASSISTANT_ID_RE.test(id)) return false;
  if (typeof item.notes !== 'string' || !item.notes.includes(ASSISTANT_NOTE_MARKER)) return false;
  if (item.repeat !== undefined && item.repeat !== 'none') return false;
  return true;
}

export function buildAssistantNotes(opId, deviceId) {
  return `${ASSISTANT_NOTE_MARKER} op=${opId} device=${deviceId}`;
}

export function validateIdempotencyKey(key) {
  if (typeof key !== 'string' || !IDEMPOTENCY_KEY_RE.test(key)) {
    throw new PlannerError('INVALID_INPUT', 'idempotencyKey must be 8-128 chars of [A-Za-z0-9._:-].');
  }
  return key;
}

export function validateBaseVersion(version) {
  if (!Number.isInteger(version) || version < 0) {
    throw new PlannerError('INVALID_INPUT', 'baseVersion must be a non-negative integer.');
  }
  return version;
}

export function validateEventId(eventId) {
  if (typeof eventId !== 'string' || !ASSISTANT_ID_RE.test(eventId)) {
    throw new PlannerError('NOT_ASSISTANT_EVENT', 'Only assistant-created events (rp_<16 hex>) may be modified.');
  }
  return eventId;
}

export function validateEventFields(input, { windowFrom = null, windowTo = null } = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new PlannerError('INVALID_INPUT', 'Event fields must be an object.');
  }
  const allowed = new Set(['title', 'date', 'time', 'endTime', 'notify']);
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw new PlannerError('INVALID_INPUT', `Unsupported event field: ${key}`);
    }
  }
  if (typeof input.title !== 'string') {
    throw new PlannerError('INVALID_INPUT', 'title is required.');
  }
  const title = input.title.trim();
  if (!title || title.length > 200 || /[\r\n\0]/.test(title)) {
    throw new PlannerError('INVALID_INPUT', 'title must be 1-200 single-line characters.');
  }
  if (!validDate(input.date)) {
    throw new PlannerError('INVALID_INPUT', 'date must be a valid YYYY-MM-DD.');
  }
  if (windowFrom && input.date < windowFrom) {
    throw new PlannerError('OUT_OF_WINDOW', `date ${input.date} is before synced window ${windowFrom}.`);
  }
  if (windowTo && input.date > windowTo) {
    throw new PlannerError('OUT_OF_WINDOW', `date ${input.date} is after synced window ${windowTo}.`);
  }
  if (!validTime(input.time)) {
    throw new PlannerError('INVALID_INPUT', 'time must be HH:mm (24-hour).');
  }
  if (!validTime(input.endTime)) {
    throw new PlannerError('INVALID_INPUT', 'endTime must be HH:mm (24-hour).');
  }
  const startMin = timeToMinutes(input.time);
  const endMin = timeToMinutes(input.endTime);
  if (endMin <= startMin) {
    throw new PlannerError('INVALID_INPUT', 'endTime must be after time on the same date.');
  }
  if (endMin - startMin < 5 || endMin - startMin > 16 * 60) {
    throw new PlannerError('INVALID_INPUT', 'Event duration must be between 5 minutes and 16 hours.');
  }
  const notify = input.notify === undefined ? true : input.notify;
  if (typeof notify !== 'boolean') {
    throw new PlannerError('INVALID_INPUT', 'notify must be a boolean.');
  }
  return { title, date: input.date, time: input.time, endTime: input.endTime, notify };
}

export function validateMinimalSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new PlannerError('INVALID_SNAPSHOT', 'Snapshot must be an object.');
  }
  if (!validDate(snapshot.windowFrom) || !validDate(snapshot.windowTo) || snapshot.windowTo < snapshot.windowFrom) {
    throw new PlannerError('INVALID_SNAPSHOT', 'Snapshot windowFrom/windowTo must be valid YYYY-MM-DD range.');
  }
  if (daysBetween(snapshot.windowFrom, snapshot.windowTo) > 90) {
    throw new PlannerError('INVALID_SNAPSHOT', 'Snapshot window cannot exceed 90 days.');
  }
  const timezone = typeof snapshot.timezone === 'string' && snapshot.timezone.length > 0 && snapshot.timezone.length <= 64
    ? snapshot.timezone
    : 'Asia/Saigon';

  if (!Array.isArray(snapshot.busyBlocks) || snapshot.busyBlocks.length > 5000) {
    throw new PlannerError('INVALID_SNAPSHOT', 'busyBlocks must be an array.');
  }
  const cleanBusy = [];
  for (const b of snapshot.busyBlocks) {
    if (!b || typeof b !== 'object' || !validDate(b.date) || !validTime(b.start) || !validTime(b.end, { allow24: true })) {
      throw new PlannerError('INVALID_SNAPSHOT', 'Invalid busyBlock entry.');
    }
    if (timeToMinutes(b.end) <= timeToMinutes(b.start)) {
      throw new PlannerError('INVALID_SNAPSHOT', 'busyBlock end must be after start.');
    }
    // Strict allowlist: never persist extra/private keys even if sent.
    cleanBusy.push({ date: b.date, start: b.start, end: b.end });
  }

  if (!Array.isArray(snapshot.assistantEvents) || snapshot.assistantEvents.length > 1000) {
    throw new PlannerError('INVALID_SNAPSHOT', 'assistantEvents must be an array.');
  }
  const cleanEvents = [];
  const seenIds = new Set();
  for (const ev of snapshot.assistantEvents) {
    if (!ev || typeof ev !== 'object' || !ASSISTANT_ID_RE.test(ev.id) || seenIds.has(ev.id)) {
      throw new PlannerError('INVALID_SNAPSHOT', 'Invalid or duplicate assistantEvent id.');
    }
    seenIds.add(ev.id);
    const fields = validateEventFields({
      title: ev.title,
      date: ev.date,
      time: ev.time,
      endTime: ev.endTime,
      notify: ev.notify,
    });
    cleanEvents.push({ id: ev.id, ...fields });
  }

  return {
    windowFrom: snapshot.windowFrom,
    windowTo: snapshot.windowTo,
    timezone,
    busyBlocks: mergeBusyBlocks(cleanBusy),
    assistantEvents: cleanEvents.sort((a, b) => (a.date + a.time + a.id).localeCompare(b.date + b.time + b.id)),
  };
}

export function mergeBusyBlocks(blocks) {
  const byDate = new Map();
  for (const b of blocks) {
    const start = timeToMinutes(b.start);
    const end = timeToMinutes(b.end);
    if (end <= start) continue;
    const list = byDate.get(b.date) || [];
    list.push([start, end]);
    byDate.set(b.date, list);
  }
  const merged = [];
  for (const date of [...byDate.keys()].sort()) {
    const intervals = byDate.get(date).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const acc = [];
    for (const [s, e] of intervals) {
      if (!acc.length || s > acc[acc.length - 1][1]) acc.push([s, e]);
      else acc[acc.length - 1][1] = Math.max(acc[acc.length - 1][1], e);
    }
    for (const [s, e] of acc) {
      merged.push({ date, start: minutesToTime(s), end: minutesToTime(e) });
    }
  }
  return merged;
}

export function projectEffectiveState(snapshot, pendingOps = []) {
  const busyBlocks = snapshot?.busyBlocks || [];
  const eventsById = new Map((snapshot?.assistantEvents || []).map((ev) => [ev.id, { ...ev }]));

  for (const op of pendingOps) {
    const rawPayload = op.payload !== undefined ? op.payload : op.payload_json;
    const payload = typeof rawPayload === 'string' ? JSON.parse(rawPayload) : rawPayload;
    const eventId = op.event_id || op.eventId;
    if (op.action === 'create_event') {
      eventsById.set(eventId, { id: eventId, ...payload });
    } else if (op.action === 'update_event') {
      const existing = eventsById.get(eventId);
      if (existing) eventsById.set(eventId, { ...existing, ...payload, id: eventId });
    } else if (op.action === 'delete_event') {
      eventsById.delete(eventId);
    }
  }

  return {
    busyBlocks,
    assistantEvents: [...eventsById.values()].sort((a, b) => (a.date + a.time + a.id).localeCompare(b.date + b.time + b.id)),
    assistantEventsById: eventsById,
  };
}

export function findConflicts({ date, time, endTime }, busyBlocks, assistantEvents, excludeEventId = null) {
  const start = timeToMinutes(time);
  const end = timeToMinutes(endTime);
  const conflicts = [];

  for (const b of busyBlocks) {
    if (b.date !== date) continue;
    const bs = timeToMinutes(b.start);
    const be = timeToMinutes(b.end);
    if (start < be && bs < end) {
      conflicts.push({ source: 'busy', date: b.date, start: b.start, end: b.end });
    }
  }

  for (const ev of assistantEvents) {
    if (ev.id === excludeEventId || ev.date !== date) continue;
    const es = timeToMinutes(ev.time);
    const ee = timeToMinutes(ev.endTime);
    if (start < ee && es < end) {
      conflicts.push({ source: 'assistant_event', eventId: ev.id, date: ev.date, start: ev.time, end: ev.endTime });
    }
  }

  return conflicts;
}

export function canonicalStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalStringify(value[k])}`).join(',')}}`;
}

export async function sha256Hex(text) {
  const bytes = new TextEncoder().encode(text);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function generateAssistantEventId() {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${ASSISTANT_ID_PREFIX}${hex}`;
}

export class PlannerError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'PlannerError';
    this.code = code;
    this.details = details;
  }
}
