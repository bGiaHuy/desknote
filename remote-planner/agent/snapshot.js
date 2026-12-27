import {
  addDays,
  isAssistantEvent,
  mergeBusyBlocks,
  minutesToTime,
  timeToMinutes,
  validDate,
  validTime,
} from '../shared/protocol.js';

const DEFAULT_DURATION_MINUTES = 45;

function pushIntervalClipped(target, date, startMin, endMin, windowFrom, windowTo) {
  if (endMin <= startMin) {
    // Overnight session (e.g. sleep 22:30-06:30): split across midnight.
    if (date >= windowFrom && date <= windowTo && startMin < 1440) {
      target.push({ date, start: minutesToTime(startMin), end: '24:00' });
    }
    const nextDate = addDays(date, 1);
    if (nextDate >= windowFrom && nextDate <= windowTo && endMin > 0) {
      target.push({ date: nextDate, start: '00:00', end: minutesToTime(Math.min(1440, endMin)) });
    }
    return;
  }

  if (endMin > 1440) {
    if (date >= windowFrom && date <= windowTo && startMin < 1440) {
      target.push({ date, start: minutesToTime(startMin), end: '24:00' });
    }
    const nextDate = addDays(date, 1);
    const spillover = Math.min(1440, endMin - 1440);
    if (nextDate >= windowFrom && nextDate <= windowTo && spillover > 0) {
      target.push({ date: nextDate, start: '00:00', end: minutesToTime(spillover) });
    }
    return;
  }

  if (date >= windowFrom && date <= windowTo) {
    target.push({ date, start: minutesToTime(startMin), end: minutesToTime(endMin) });
  }
}

export function buildMinimalSnapshot(occurrences, { windowFrom, windowTo, timezone = 'Asia/Saigon' }) {
  const rawBusy = [];
  const assistantMap = new Map();

  for (const item of occurrences || []) {
    if (!item || typeof item !== 'object' || !validDate(item.date)) continue;
    // Skip completed items so completed tasks/routines do not artificially block future planning.
    if (item.done === true) continue;
    // Match Desknote work-planner.js: conditional 2NDFE exam placeholders with notify:false do not block.
    if (item.kind === 'event' && item.notify === false && /2NDFE/.test(String(item.notes || ''))) continue;

    if (isAssistantEvent(item)) {
      if (
        item.date >= windowFrom &&
        item.date <= windowTo &&
        validTime(item.time) &&
        validTime(item.endTime) &&
        timeToMinutes(item.endTime) > timeToMinutes(item.time)
      ) {
        const id = item.sourceId || item.id;
        // Strict allowlist: never include notes or internal fields in remote snapshot.
        assistantMap.set(id, {
          id,
          title: String(item.title || '').trim(),
          date: item.date,
          time: item.time,
          endTime: item.endTime,
          notify: item.notify !== false,
        });
      }
      continue;
    }

    // All non-assistant items (user events, routines, tasks) are redacted to opaque busy time spans.
    if (!validTime(item.time)) continue;

    const startMin = timeToMinutes(item.time);
    const endMin = validTime(item.endTime)
      ? timeToMinutes(item.endTime)
      : startMin + (Number.isInteger(item.durationMinutes) && item.durationMinutes > 0 ? item.durationMinutes : DEFAULT_DURATION_MINUTES);

    pushIntervalClipped(rawBusy, item.date, startMin, endMin, windowFrom, windowTo);
  }

  const assistantEvents = [...assistantMap.values()].sort((a, b) =>
    (a.date + a.time + a.id).localeCompare(b.date + b.time + b.id)
  );

  return {
    windowFrom,
    windowTo,
    timezone,
    busyBlocks: mergeBusyBlocks(rawBusy),
    assistantEvents,
  };
}
