#!/usr/bin/env node
import crypto from 'node:crypto';
import { DEVICE_ID_RE, sha256Hex } from '../shared/protocol.js';

function sqlQuote(str) {
  return `'${String(str).replace(/'/g, "''")}'`;
}

async function main() {
  const args = process.argv.slice(2);
  const flags = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i].startsWith('--')) {
      flags[args[i].slice(2)] = args[i + 1];
      i++;
    }
  }

  const deviceId = flags['device-id'];
  const role = flags.role;
  const name = flags.name || deviceId;

  if (!deviceId || !DEVICE_ID_RE.test(deviceId) || !['ai', 'agent'].includes(role)) {
    console.error(
      'Usage: node scripts/provision-device.js --device-id <id> --role <ai|agent> [--name "Display Name"]\n' +
        '  device-id: lowercase alphanumeric, _, - (2-64 chars)'
    );
    process.exitCode = 1;
    return;
  }

  const randomPart = crypto.randomBytes(32).toString('base64url');
  const rawToken = `dnp_${role}_${randomPart}`;
  const tokenHash = await sha256Hex(rawToken);
  const tokenPrefix = rawToken.slice(0, 14);
  const createdAt = Date.now();

  const insertSql =
    `INSERT INTO devices (device_id, name, role, token_hash, token_prefix, created_at) ` +
    `VALUES (${sqlQuote(deviceId)}, ${sqlQuote(name)}, ${sqlQuote(role)}, ${sqlQuote(tokenHash)}, ${sqlQuote(tokenPrefix)}, ${createdAt});`;

  const revokeSql =
    `UPDATE devices SET revoked_at = ${createdAt} WHERE device_id = ${sqlQuote(deviceId)};`;

  console.log('# 1) Store this bearer token privately on the target device (never commit or store in D1):');
  console.log(`BEARER_TOKEN=${rawToken}`);
  console.log('');
  console.log('# 2) Register the hashed token in Cloudflare D1:');
  console.log(`npx wrangler d1 execute desknote-remote-planner --remote --command "${insertSql}"`);
  console.log('');
  console.log('# 3) To revoke this device later:');
  console.log(`npx wrangler d1 execute desknote-remote-planner --remote --command "${revokeSql}"`);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
