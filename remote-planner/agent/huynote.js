import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PlannerError, validDate } from '../shared/protocol.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CLI_JS = path.resolve(__dirname, '..', '..', 'cli.js');

function defaultExecFile(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (err, stdout, stderr) => {
      if (err) {
        const detail = (stderr || stdout || err.message || '').trim();
        reject(new Error(`huynote execution failed: ${detail}`));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function validateExecutableSpec({ cliJsPath, executablePath }) {
  if (executablePath) {
    if (typeof executablePath !== 'string' || !executablePath.trim()) {
      throw new PlannerError('INVALID_CONFIG', 'executablePath must be a non-empty path.');
    }
    // Never allow shell batch wrappers (.cmd/.bat) because shell:false rejects them on Windows
    // and cmd.exe risks shell metacharacter injection. Use node + cli.js or a native .exe.
    if (/\.(cmd|bat)$/i.test(executablePath.trim())) {
      throw new PlannerError(
        'INVALID_CONFIG',
        'Batch/CMD shims are disallowed to prevent shell injection. Point cliJsPath to desk-note/cli.js instead.'
      );
    }
    return { bin: executablePath.trim(), prefixArgs: [] };
  }
  const resolvedCli = path.resolve(cliJsPath || DEFAULT_CLI_JS);
  return { bin: process.execPath, prefixArgs: [resolvedCli] };
}

export function createHuynoteClient({
  cliJsPath = DEFAULT_CLI_JS,
  executablePath = null,
  tempDir = null,
  timeoutMs = 15000,
  env = undefined,
  execFileImpl = defaultExecFile,
} = {}) {
  const { bin, prefixArgs } = validateExecutableSpec({ cliJsPath, executablePath });
  const baseTempDir = tempDir || path.join(os.tmpdir(), 'desknote-remote-planner');

  async function runArgs(cliArgs) {
    const options = {
      shell: false,
      windowsHide: true,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...(env ? { env } : {}),
    };
    const { stdout } = await execFileImpl(bin, [...prefixArgs, ...cliArgs], options);
    const trimmed = String(stdout || '').trim();
    if (!trimmed) {
      throw new Error('huynote returned empty output.');
    }
    return JSON.parse(trimmed);
  }

  return {
    async schedule(from, to) {
      if (!validDate(from) || !validDate(to) || to < from) {
        throw new PlannerError('INVALID_INPUT', 'schedule requires valid YYYY-MM-DD from/to dates.');
      }
      const result = await runArgs(['schedule', '--from', from, '--to', to]);
      if (!Array.isArray(result)) {
        throw new Error('huynote schedule returned non-array JSON.');
      }
      return result;
    },

    async request(payload) {
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new PlannerError('INVALID_INPUT', 'huynote request payload must be a JSON object.');
      }
      const allowedCommands = new Set(['event.add', 'event.update', 'event.delete']);
      if (!allowedCommands.has(payload.command)) {
        throw new PlannerError(
          'DISALLOWED_COMMAND',
          `Remote planner agent only permits event.add, event.update, or event.delete (got ${payload.command}).`
        );
      }

      fs.mkdirSync(baseTempDir, { recursive: true, mode: 0o700 });
      const tmpPath = path.join(baseTempDir, `rp-req-${crypto.randomBytes(12).toString('hex')}.json`);
      try {
        fs.writeFileSync(tmpPath, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
        return await runArgs(['request', tmpPath]);
      } finally {
        try {
          fs.rmSync(tmpPath, { force: true });
        } catch {
          // Best-effort cleanup of temp request file.
        }
      }
    },
  };
}
