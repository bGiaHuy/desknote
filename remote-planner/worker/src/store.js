import {
  OP_ACTIONS,
  PlannerError,
  canonicalStringify,
  findConflicts,
  generateAssistantEventId,
  projectEffectiveState,
  sha256Hex,
  validDate,
  validateBaseVersion,
  validateEventFields,
  validateEventId,
  validateIdempotencyKey,
  validateMinimalSnapshot,
} from '../../shared/protocol.js';

function formatOp(row) {
  return {
    seq: row.seq,
    opId: row.op_id,
    deviceId: row.device_id,
    idempotencyKey: row.idempotency_key,
    action: row.action,
    eventId: row.event_id,
    payload: JSON.parse(row.payload_json),
    baseVersion: row.base_version,
    targetVersion: row.target_version,
    status: row.status,
    reason: row.result_reason || null,
    createdAt: row.created_at,
    resolvedAt: row.resolved_at || null,
  };
}

async function readStateRow(db) {
  const row = await db.prepare('SELECT * FROM planner_state WHERE id = 1').first();
  if (!row) {
    throw new PlannerError('STATE_UNINITIALIZED', 'Database planner_state row is missing. Run migrations.');
  }
  return row;
}

async function readPendingOps(db) {
  const { results } = await db
    .prepare('SELECT * FROM queued_ops WHERE status = ?1 ORDER BY seq ASC')
    .bind('pending')
    .all();
  return results || [];
}

export async function getSnapshotView(db, { from = null, to = null } = {}) {
  if (from !== null && from !== undefined && !validDate(from)) {
    throw new PlannerError('INVALID_INPUT', 'from must be YYYY-MM-DD.');
  }
  if (to !== null && to !== undefined && !validDate(to)) {
    throw new PlannerError('INVALID_INPUT', 'to must be YYYY-MM-DD.');
  }
  if (from && to && to < from) {
    throw new PlannerError('INVALID_INPUT', 'to must be on or after from.');
  }

  const state = await readStateRow(db);
  const pendingOps = await readPendingOps(db);
  const snapshot = state.snapshot_json ? JSON.parse(state.snapshot_json) : null;

  if (!snapshot) {
    return {
      stateVersion: state.state_version,
      snapshotVersion: state.snapshot_version,
      hasSnapshot: false,
      windowFrom: null,
      windowTo: null,
      timezone: state.timezone,
      snapshotUpdatedAt: null,
      pendingOpsCount: pendingOps.length,
      busyBlocks: [],
      assistantEvents: [],
    };
  }

  const effective = projectEffectiveState(snapshot, pendingOps);
  const inRange = (d) => (!from || d >= from) && (!to || d <= to);

  return {
    stateVersion: state.state_version,
    snapshotVersion: state.snapshot_version,
    hasSnapshot: true,
    windowFrom: state.window_from,
    windowTo: state.window_to,
    timezone: state.timezone,
    snapshotUpdatedAt: state.snapshot_updated_at,
    pendingOpsCount: pendingOps.length,
    busyBlocks: effective.busyBlocks.filter((b) => inRange(b.date)),
    assistantEvents: effective.assistantEvents.filter((ev) => inRange(ev.date)),
  };
}

export async function enqueueOperation(db, device, { action, eventId, fields, baseVersion, idempotencyKey }) {
  if (!OP_ACTIONS.includes(action)) {
    throw new PlannerError('INVALID_INPUT', `Unsupported action: ${action}`);
  }
  validateIdempotencyKey(idempotencyKey);
  validateBaseVersion(baseVersion);

  const normalizedRequest = {
    action,
    eventId: action === 'create_event' ? null : validateEventId(eventId),
    fields: action === 'delete_event' ? null : (fields || null),
  };
  const requestHash = await sha256Hex(canonicalStringify(normalizedRequest));

  // 1. Idempotency check before checking current version so retries always succeed cleanly.
  const existing = await db
    .prepare('SELECT * FROM queued_ops WHERE device_id = ?1 AND idempotency_key = ?2 LIMIT 1')
    .bind(device.deviceId, idempotencyKey)
    .first();

  if (existing) {
    if (existing.request_hash !== requestHash) {
      throw new PlannerError(
        'IDEMPOTENCY_CONFLICT',
        'idempotencyKey was already used with different request parameters.'
      );
    }
    return {
      idempotentReplay: true,
      operation: formatOp(existing),
      stateVersion: existing.target_version,
    };
  }

  // 2. Load current state + snapshot + pending ops.
  const state = await readStateRow(db);
  if (!state.snapshot_json) {
    throw new PlannerError(
      'NO_SNAPSHOT',
      'No local schedule snapshot has been synced yet. Wait for the Windows pull agent.'
    );
  }
  if (baseVersion !== state.state_version) {
    throw new PlannerError(
      'VERSION_CONFLICT',
      `Stale baseVersion ${baseVersion}; current stateVersion is ${state.state_version}. Re-read snapshot and retry.`,
      { baseVersion, currentVersion: state.state_version }
    );
  }

  const snapshot = JSON.parse(state.snapshot_json);
  const pendingOps = await readPendingOps(db);
  const effective = projectEffectiveState(snapshot, pendingOps);

  // 3. Domain validation, assistant ownership enforcement, and conflict rejection.
  let targetEventId;
  let payload;

  if (action === 'create_event') {
    const clean = validateEventFields(fields, {
      windowFrom: state.window_from,
      windowTo: state.window_to,
    });
    const conflicts = findConflicts(clean, effective.busyBlocks, effective.assistantEvents);
    if (conflicts.length > 0) {
      throw new PlannerError('TIME_CONFLICT', 'Event conflicts with existing schedule.', { conflicts });
    }
    targetEventId = generateAssistantEventId();
    payload = clean;
  } else if (action === 'update_event') {
    targetEventId = validateEventId(eventId);
    const currentEvent = effective.assistantEventsById.get(targetEventId);
    if (!currentEvent) {
      throw new PlannerError(
        'EVENT_NOT_FOUND',
        `Assistant-created event '${targetEventId}' was not found in the active schedule.`
      );
    }
    if (!fields || typeof fields !== 'object' || Array.isArray(fields) || Object.keys(fields).length === 0) {
      throw new PlannerError('INVALID_INPUT', 'update_event requires at least one field to update.');
    }
    const merged = {
      title: fields.title !== undefined ? fields.title : currentEvent.title,
      date: fields.date !== undefined ? fields.date : currentEvent.date,
      time: fields.time !== undefined ? fields.time : currentEvent.time,
      endTime: fields.endTime !== undefined ? fields.endTime : currentEvent.endTime,
      notify: fields.notify !== undefined ? fields.notify : currentEvent.notify,
    };
    // Reject unknown keys explicitly before merging hides them.
    for (const key of Object.keys(fields)) {
      if (!['title', 'date', 'time', 'endTime', 'notify'].includes(key)) {
        throw new PlannerError('INVALID_INPUT', `Unsupported event field: ${key}`);
      }
    }
    const clean = validateEventFields(merged, {
      windowFrom: state.window_from,
      windowTo: state.window_to,
    });
    const conflicts = findConflicts(clean, effective.busyBlocks, effective.assistantEvents, targetEventId);
    if (conflicts.length > 0) {
      throw new PlannerError('TIME_CONFLICT', 'Updated event conflicts with existing schedule.', { conflicts });
    }
    payload = clean;
  } else {
    targetEventId = validateEventId(eventId);
    if (!effective.assistantEventsById.has(targetEventId)) {
      throw new PlannerError(
        'EVENT_NOT_FOUND',
        `Assistant-created event '${targetEventId}' was not found in the active schedule.`
      );
    }
    payload = {};
  }

  // 4. Atomic versioned commit via version_log PK + D1 batch transaction.
  const opId = `op_${crypto.randomUUID().replace(/-/g, '')}`;
  const nextVersion = baseVersion + 1;
  const now = Date.now();
  const payloadJson = canonicalStringify(payload);

  try {
    await db.batch([
      db
        .prepare('INSERT INTO version_log (version, kind, actor_device_id, created_at) VALUES (?1, ?2, ?3, ?4)')
        .bind(nextVersion, 'enqueue', device.deviceId, now),
      db
        .prepare('UPDATE planner_state SET state_version = ?1 WHERE id = 1 AND state_version = ?2')
        .bind(nextVersion, baseVersion),
      db
        .prepare(
          `INSERT INTO queued_ops
            (op_id, device_id, idempotency_key, request_hash, action, event_id, payload_json, base_version, target_version, status, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'pending', ?10)`
        )
        .bind(
          opId,
          device.deviceId,
          idempotencyKey,
          requestHash,
          action,
          targetEventId,
          payloadJson,
          baseVersion,
          nextVersion,
          now
        ),
    ]);
  } catch (err) {
    // Handle concurrent idempotent retry race cleanly.
    const raced = await db
      .prepare('SELECT * FROM queued_ops WHERE device_id = ?1 AND idempotency_key = ?2 LIMIT 1')
      .bind(device.deviceId, idempotencyKey)
      .first();
    if (raced) {
      if (raced.request_hash !== requestHash) {
        throw new PlannerError('IDEMPOTENCY_CONFLICT', 'idempotencyKey was already used with different parameters.');
      }
      return {
        idempotentReplay: true,
        operation: formatOp(raced),
        stateVersion: raced.target_version,
      };
    }
    const latest = await readStateRow(db);
    if (latest.state_version !== baseVersion || /UNIQUE|PRIMARY KEY/i.test(String(err?.message || ''))) {
      throw new PlannerError(
        'VERSION_CONFLICT',
        `Concurrent update detected; current stateVersion is ${latest.state_version}. Re-read snapshot and retry.`,
        { baseVersion, currentVersion: latest.state_version }
      );
    }
    throw err;
  }

  const created = await db.prepare('SELECT * FROM queued_ops WHERE op_id = ?1').bind(opId).first();
  return {
    idempotentReplay: false,
    operation: formatOp(created),
    stateVersion: nextVersion,
  };
}

export async function getOperation(db, device, { opId = null, idempotencyKey = null } = {}) {
  let row = null;
  if (opId) {
    if (typeof opId !== 'string' || !/^op_[a-f0-9]{32}$/.test(opId)) {
      throw new PlannerError('INVALID_INPUT', 'Invalid opId.');
    }
    row = await db
      .prepare('SELECT * FROM queued_ops WHERE op_id = ?1 AND device_id = ?2 LIMIT 1')
      .bind(opId, device.deviceId)
      .first();
  } else if (idempotencyKey) {
    validateIdempotencyKey(idempotencyKey);
    row = await db
      .prepare('SELECT * FROM queued_ops WHERE device_id = ?1 AND idempotency_key = ?2 LIMIT 1')
      .bind(device.deviceId, idempotencyKey)
      .first();
  } else {
    throw new PlannerError('INVALID_INPUT', 'Provide either opId or idempotencyKey.');
  }

  if (!row) {
    throw new PlannerError('OP_NOT_FOUND', 'Operation not found for this device.');
  }
  return formatOp(row);
}

export async function listOperations(db, device, { status = null, limit = 20 } = {}) {
  const safeLimit = Number.isInteger(limit) ? Math.max(1, Math.min(50, limit)) : 20;
  if (status !== null && status !== undefined && !['pending', 'applied', 'rejected'].includes(status)) {
    throw new PlannerError('INVALID_INPUT', 'status must be pending, applied, or rejected.');
  }
  const stmt = status
    ? db
        .prepare('SELECT * FROM queued_ops WHERE device_id = ?1 AND status = ?2 ORDER BY seq DESC LIMIT ?3')
        .bind(device.deviceId, status, safeLimit)
    : db
        .prepare('SELECT * FROM queued_ops WHERE device_id = ?1 ORDER BY seq DESC LIMIT ?2')
        .bind(device.deviceId, safeLimit);

  const { results } = await stmt.all();
  return (results || []).map(formatOp);
}

export async function getPendingForAgent(db) {
  const state = await readStateRow(db);
  const pendingOps = await readPendingOps(db);
  return {
    stateVersion: state.state_version,
    snapshotVersion: state.snapshot_version,
    snapshotHash: state.snapshot_hash || null,
    pendingOps: pendingOps.map(formatOp),
  };
}

export async function commitAgentSync(db, agentDevice, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PlannerError('INVALID_INPUT', 'Sync commit body must be an object.');
  }
  const baseStateVersion = validateBaseVersion(body.baseStateVersion);
  const acks = body.acks === undefined ? [] : body.acks;
  if (!Array.isArray(acks) || acks.length > 200) {
    throw new PlannerError('INVALID_INPUT', 'acks must be an array of at most 200 items.');
  }

  const cleanSnapshot = validateMinimalSnapshot(body.snapshot);
  const snapshotJson = canonicalStringify(cleanSnapshot);
  const snapshotHash = await sha256Hex(snapshotJson);

  const state = await readStateRow(db);
  if (baseStateVersion !== state.state_version) {
    throw new PlannerError(
      'VERSION_CONFLICT',
      `State version advanced to ${state.state_version} during sync. Re-pull pending operations.`,
      { baseStateVersion, currentVersion: state.state_version }
    );
  }

  const seenAckIds = new Set();
  const validatedAcks = [];
  for (const ack of acks) {
    if (!ack || typeof ack !== 'object' || typeof ack.opId !== 'string' || !/^op_[a-f0-9]{32}$/.test(ack.opId)) {
      throw new PlannerError('INVALID_INPUT', 'Invalid ack opId.');
    }
    if (seenAckIds.has(ack.opId)) {
      throw new PlannerError('INVALID_INPUT', `Duplicate ack opId: ${ack.opId}`);
    }
    seenAckIds.add(ack.opId);
    if (!['applied', 'rejected'].includes(ack.status)) {
      throw new PlannerError('INVALID_INPUT', 'Ack status must be applied or rejected.');
    }
    const reason = ack.reason === undefined || ack.reason === null ? null : String(ack.reason).slice(0, 300);
    if (ack.status === 'rejected' && !reason) {
      throw new PlannerError('INVALID_INPUT', 'Rejected ack requires a reason.');
    }
    const row = await db.prepare('SELECT op_id, status FROM queued_ops WHERE op_id = ?1').bind(ack.opId).first();
    if (!row) {
      throw new PlannerError('OP_NOT_FOUND', `Unknown opId in ack: ${ack.opId}`);
    }
    if (row.status === 'pending') {
      validatedAcks.push({ opId: ack.opId, status: ack.status, reason });
    }
  }

  const nextStateVersion = baseStateVersion + 1;
  const nextSnapshotVersion = state.snapshot_version + 1;
  const now = Date.now();

  const statements = [
    db
      .prepare('INSERT INTO version_log (version, kind, actor_device_id, created_at) VALUES (?1, ?2, ?3, ?4)')
      .bind(nextStateVersion, 'sync_commit', agentDevice.deviceId, now),
    ...validatedAcks.map((ack) =>
      db
        .prepare(
          `UPDATE queued_ops SET status = ?1, result_reason = ?2, resolved_at = ?3
           WHERE op_id = ?4 AND status = 'pending'`
        )
        .bind(ack.status, ack.reason, now, ack.opId)
    ),
    db
      .prepare(
        `UPDATE planner_state
         SET state_version = ?1,
             snapshot_version = ?2,
             window_from = ?3,
             window_to = ?4,
             timezone = ?5,
             snapshot_json = ?6,
             snapshot_hash = ?7,
             snapshot_updated_at = ?8,
             agent_device_id = ?9
         WHERE id = 1 AND state_version = ?10`
      )
      .bind(
        nextStateVersion,
        nextSnapshotVersion,
        cleanSnapshot.windowFrom,
        cleanSnapshot.windowTo,
        cleanSnapshot.timezone,
        snapshotJson,
        snapshotHash,
        now,
        agentDevice.deviceId,
        baseStateVersion
      ),
  ];

  try {
    await db.batch(statements);
  } catch (err) {
    const latest = await readStateRow(db);
    if (latest.state_version !== baseStateVersion || /UNIQUE|PRIMARY KEY/i.test(String(err?.message || ''))) {
      throw new PlannerError(
        'VERSION_CONFLICT',
        `Concurrent write detected; stateVersion is now ${latest.state_version}. Re-pull pending operations.`,
        { baseStateVersion, currentVersion: latest.state_version }
      );
    }
    throw err;
  }

  return {
    stateVersion: nextStateVersion,
    snapshotVersion: nextSnapshotVersion,
    ackedCount: validatedAcks.length,
    snapshotHash,
  };
}
