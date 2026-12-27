import { PlannerError } from '../../shared/protocol.js';
import { enqueueOperation, getOperation, getSnapshotView, listOperations } from './store.js';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const SERVER_INFO = { name: 'desknote-remote-planner', version: '1.0.0' };

export const MCP_TOOLS = [
  {
    name: 'planner_get_snapshot',
    description:
      'Read the minimal private schedule snapshot (redacted busy blocks plus assistant-owned dated events, including pending offline writes) and current stateVersion.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        from: { type: 'string', description: 'Optional start date filter (YYYY-MM-DD).' },
        to: { type: 'string', description: 'Optional end date filter (YYYY-MM-DD).' },
      },
    },
  },
  {
    name: 'planner_create_event',
    description:
      'Queue an atomic, versioned, idempotent creation of a dated assistant-owned event. Rejects time conflicts and stale baseVersion.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['baseVersion', 'idempotencyKey', 'title', 'date', 'time', 'endTime'],
      properties: {
        baseVersion: { type: 'integer', minimum: 0, description: 'Expected current stateVersion from planner_get_snapshot.' },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        date: { type: 'string', description: 'YYYY-MM-DD within synced snapshot window.' },
        time: { type: 'string', description: 'Start time HH:mm (24-hour).' },
        endTime: { type: 'string', description: 'End time HH:mm (24-hour), after time.' },
        notify: { type: 'boolean', description: 'Enable desktop notification (default true).' },
      },
    },
  },
  {
    name: 'planner_update_event',
    description:
      'Queue an atomic, versioned, idempotent update to an assistant-created dated event (rp_... ID only). Rejects conflicts and non-assistant events.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['baseVersion', 'idempotencyKey', 'eventId'],
      properties: {
        baseVersion: { type: 'integer', minimum: 0 },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        eventId: { type: 'string', description: 'Assistant event ID (rp_<16 hex>).' },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        date: { type: 'string', description: 'YYYY-MM-DD.' },
        time: { type: 'string', description: 'HH:mm.' },
        endTime: { type: 'string', description: 'HH:mm.' },
        notify: { type: 'boolean' },
      },
    },
  },
  {
    name: 'planner_delete_event',
    description:
      'Queue an atomic, versioned, idempotent deletion of an assistant-created dated event (rp_... ID only).',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['baseVersion', 'idempotencyKey', 'eventId'],
      properties: {
        baseVersion: { type: 'integer', minimum: 0 },
        idempotencyKey: { type: 'string', minLength: 8, maxLength: 128 },
        eventId: { type: 'string', description: 'Assistant event ID (rp_<16 hex>).' },
      },
    },
  },
  {
    name: 'planner_get_operation',
    description: 'Check synchronization status (pending, applied, rejected) of a queued write by opId or idempotencyKey.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        opId: { type: 'string' },
        idempotencyKey: { type: 'string' },
      },
    },
  },
  {
    name: 'planner_list_operations',
    description: 'List recent queued operations created by this device.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        status: { type: 'string', enum: ['pending', 'applied', 'rejected'] },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
  },
];

function jsonRpcResponse(payload, status = 200, protocolVersion = DEFAULT_PROTOCOL_VERSION) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'MCP-Protocol-Version': protocolVersion,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

function rpcOk(id, result, protocolVersion) {
  return jsonRpcResponse({ jsonrpc: '2.0', id, result }, 200, protocolVersion);
}

function rpcErr(id, code, message, data = undefined, status = 200, protocolVersion = DEFAULT_PROTOCOL_VERSION) {
  const error = data === undefined ? { code, message } : { code, message, data };
  return jsonRpcResponse({ jsonrpc: '2.0', id: id ?? null, error }, status, protocolVersion);
}

async function runTool(db, device, name, args) {
  const input = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  switch (name) {
    case 'planner_get_snapshot':
      return getSnapshotView(db, { from: input.from ?? null, to: input.to ?? null });
    case 'planner_create_event': {
      const { baseVersion, idempotencyKey, ...fields } = input;
      return enqueueOperation(db, device, {
        action: 'create_event',
        baseVersion,
        idempotencyKey,
        fields,
      });
    }
    case 'planner_update_event': {
      const { baseVersion, idempotencyKey, eventId, ...fields } = input;
      return enqueueOperation(db, device, {
        action: 'update_event',
        eventId,
        baseVersion,
        idempotencyKey,
        fields,
      });
    }
    case 'planner_delete_event': {
      const { baseVersion, idempotencyKey, eventId } = input;
      return enqueueOperation(db, device, {
        action: 'delete_event',
        eventId,
        baseVersion,
        idempotencyKey,
      });
    }
    case 'planner_get_operation':
      return getOperation(db, device, { opId: input.opId ?? null, idempotencyKey: input.idempotencyKey ?? null });
    case 'planner_list_operations':
      return { operations: await listOperations(db, device, { status: input.status ?? null, limit: input.limit }) };
    default:
      throw new PlannerError('UNKNOWN_TOOL', `Unknown MCP tool: ${name}`);
  }
}

export async function handleMcpRequest(request, db, device) {
  if (request.method === 'GET') {
    return new Response(JSON.stringify({ error: 'SSE stream not enabled on stateless endpoint; use POST /mcp.' }), {
      status: 405,
      headers: {
        Allow: 'POST, DELETE',
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }
  if (request.method === 'DELETE') {
    return new Response(null, {
      status: 204,
      headers: { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' },
    });
  }
  if (request.method !== 'POST') {
    return new Response(JSON.stringify({ error: 'Method not allowed.' }), {
      status: 405,
      headers: { Allow: 'POST, DELETE', 'Content-Type': 'application/json; charset=utf-8' },
    });
  }

  const contentType = request.headers.get('content-type') || '';
  if (!contentType.toLowerCase().includes('application/json')) {
    return rpcErr(null, -32600, 'Content-Type must be application/json.', undefined, 415);
  }

  const accept = request.headers.get('accept');
  if (accept && !/(application\/json|text\/event-stream|\*\/\*)/i.test(accept)) {
    return rpcErr(null, -32600, 'Accept header must allow application/json or text/event-stream.', undefined, 406);
  }

  const headerProto = request.headers.get('mcp-protocol-version');
  const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.includes(headerProto) ? headerProto : DEFAULT_PROTOCOL_VERSION;

  const rawBody = await request.text();
  if (rawBody.length > 65536) {
    return rpcErr(null, -32600, 'Request payload too large (max 64 KiB).', undefined, 413, protocolVersion);
  }

  let msg;
  try {
    msg = JSON.parse(rawBody);
  } catch {
    return rpcErr(null, -32700, 'Parse error: invalid JSON.', undefined, 400, protocolVersion);
  }

  if (!msg || typeof msg !== 'object' || Array.isArray(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
    return rpcErr(msg?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.', undefined, 400, protocolVersion);
  }

  // Notifications have no id and expect 202 Accepted with no body.
  if (msg.id === undefined) {
    return new Response(null, {
      status: 202,
      headers: {
        'MCP-Protocol-Version': protocolVersion,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      },
    });
  }

  if (msg.method === 'initialize') {
    const requested = msg.params?.protocolVersion;
    const negotiated = SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : DEFAULT_PROTOCOL_VERSION;
    return rpcOk(
      msg.id,
      {
        protocolVersion: negotiated,
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions:
          'Read planner_get_snapshot first to get stateVersion and busyBlocks. Only create, update, or delete dated assistant events (rp_...) in non-conflicting slots.',
      },
      negotiated
    );
  }

  if (msg.method === 'ping') {
    return rpcOk(msg.id, {}, protocolVersion);
  }

  if (msg.method === 'tools/list') {
    return rpcOk(msg.id, { tools: MCP_TOOLS }, protocolVersion);
  }

  if (msg.method === 'tools/call') {
    const toolName = msg.params?.name;
    const toolArgs = msg.params?.arguments;
    if (typeof toolName !== 'string' || !toolName) {
      return rpcErr(msg.id, -32602, 'tools/call requires params.name.', undefined, 200, protocolVersion);
    }
    try {
      const result = await runTool(db, device, toolName, toolArgs);
      return rpcOk(
        msg.id,
        {
          content: [{ type: 'text', text: JSON.stringify(result) }],
          structuredContent: result,
          isError: false,
        },
        protocolVersion
      );
    } catch (err) {
      if (err instanceof PlannerError) {
        const payload = { error: err.code, message: err.message, ...(err.details ? { details: err.details } : {}) };
        return rpcOk(
          msg.id,
          {
            content: [{ type: 'text', text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: true,
          },
          protocolVersion
        );
      }
      return rpcErr(msg.id, -32603, 'Internal server error.', undefined, 500, protocolVersion);
    }
  }

  return rpcErr(msg.id, -32601, `Method not found: ${msg.method}`, undefined, 200, protocolVersion);
}
