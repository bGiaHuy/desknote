import { sha256Hex, timingSafeEqualHex } from '../../shared/protocol.js';

export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'AuthError';
    this.status = status;
    this.code = code;
  }
}

export function extractBearerToken(request) {
  const header = request.headers.get('authorization') || request.headers.get('Authorization');
  if (!header) {
    throw new AuthError(401, 'MISSING_TOKEN', 'Missing Authorization: Bearer token.');
  }
  const match = /^Bearer\s+([A-Za-z0-9._~+/-]{24,256})$/.exec(header.trim());
  if (!match) {
    throw new AuthError(401, 'INVALID_TOKEN_FORMAT', 'Invalid Bearer token format.');
  }
  return match[1];
}

export async function authenticateDevice(request, db, requiredRole) {
  const rawToken = extractBearerToken(request);
  const tokenHash = await sha256Hex(rawToken);

  const row = await db
    .prepare(
      'SELECT device_id, name, role, token_hash, revoked_at FROM devices WHERE token_hash = ?1 LIMIT 1'
    )
    .bind(tokenHash)
    .first();

  if (!row || !timingSafeEqualHex(row.token_hash, tokenHash)) {
    throw new AuthError(401, 'UNAUTHORIZED', 'Invalid device token.');
  }
  if (row.revoked_at !== null && row.revoked_at !== undefined) {
    throw new AuthError(401, 'TOKEN_REVOKED', 'Device token has been revoked.');
  }
  if (requiredRole && row.role !== requiredRole) {
    throw new AuthError(403, 'FORBIDDEN_ROLE', `Device role '${row.role}' cannot access this endpoint.`);
  }

  // Update last_seen_at without blocking auth on transient write contention.
  try {
    await db
      .prepare('UPDATE devices SET last_seen_at = ?1 WHERE device_id = ?2')
      .bind(Date.now(), row.device_id)
      .run();
  } catch {
    // Non-critical telemetry update.
  }

  return {
    deviceId: row.device_id,
    name: row.name,
    role: row.role,
  };
}
