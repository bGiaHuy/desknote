import { PlannerError } from '../../shared/protocol.js';
import { AuthError, authenticateDevice } from './auth.js';
import { handleMcpRequest } from './mcp.js';
import { commitAgentSync, getPendingForAgent } from './store.js';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
      ...extraHeaders,
    },
  });
}

function errorResponse(err) {
  if (err instanceof AuthError) {
    const headers = err.status === 401 ? { 'WWW-Authenticate': 'Bearer realm="desknote-remote-planner"' } : {};
    return json({ error: err.code, message: err.message }, err.status, headers);
  }
  if (err instanceof PlannerError) {
    const statusMap = {
      VERSION_CONFLICT: 409,
      TIME_CONFLICT: 409,
      IDEMPOTENCY_CONFLICT: 409,
      NOT_ASSISTANT_EVENT: 403,
      EVENT_NOT_FOUND: 404,
      OP_NOT_FOUND: 404,
      NO_SNAPSHOT: 503,
    };
    const status = statusMap[err.code] || 400;
    return json(
      { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) },
      status
    );
  }
  return json({ error: 'INTERNAL_ERROR', message: 'Internal server error.' }, 500);
}

export async function handleRequest(request, env) {
  try {
    const url = new URL(request.url);

    if (url.pathname === '/health' && request.method === 'GET') {
      return json({ ok: true, service: 'desknote-remote-planner' });
    }

    if (url.pathname === '/mcp') {
      const device = await authenticateDevice(request, env.DB, 'ai');
      return await handleMcpRequest(request, env.DB, device);
    }

    if (url.pathname === '/sync/pending') {
      if (request.method !== 'GET') {
        return json({ error: 'METHOD_NOT_ALLOWED', message: 'Use GET /sync/pending.' }, 405, { Allow: 'GET' });
      }
      await authenticateDevice(request, env.DB, 'agent');
      const data = await getPendingForAgent(env.DB);
      return json(data);
    }

    if (url.pathname === '/sync/commit') {
      if (request.method !== 'POST') {
        return json({ error: 'METHOD_NOT_ALLOWED', message: 'Use POST /sync/commit.' }, 405, { Allow: 'POST' });
      }
      const agentDevice = await authenticateDevice(request, env.DB, 'agent');
      const contentType = request.headers.get('content-type') || '';
      if (!contentType.toLowerCase().includes('application/json')) {
        return json({ error: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json.' }, 415);
      }
      const raw = await request.text();
      if (raw.length > 524288) {
        return json({ error: 'PAYLOAD_TOO_LARGE', message: 'Sync payload too large (max 512 KiB).' }, 413);
      }
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return json({ error: 'INVALID_JSON', message: 'Invalid JSON body.' }, 400);
      }
      const result = await commitAgentSync(env.DB, agentDevice, body);
      return json(result);
    }

    return json({ error: 'NOT_FOUND', message: 'Route not found.' }, 404);
  } catch (err) {
    return errorResponse(err);
  }
}

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },
};
