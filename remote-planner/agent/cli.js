#!/usr/bin/env node
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHuynoteClient } from './huynote.js';
import { runSyncCycle } from './sync.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const mode = argv.includes('--loop') ? 'loop' : argv.includes('--once') ? 'once' : 'help';
  return { mode };
}

function printHelp() {
  console.log(`Desknote Remote Planner - Windows Pull Agent

Usage:
  node agent/cli.js --once    Run one pull/apply/snapshot sync cycle
  node agent/cli.js --loop    Run continuously on REMOTE_PLANNER_INTERVAL_MS

Required environment variables:
  REMOTE_PLANNER_URL           Worker base URL (https://...)
  REMOTE_PLANNER_AGENT_TOKEN   Per-device 'agent' bearer token

Optional environment variables:
  HUYNOTE_CLI_PATH             Path to desk-note/cli.js (default: ../../cli.js)
  REMOTE_PLANNER_STATE_FILE    Path to local crash-recovery op ledger JSON
  REMOTE_PLANNER_WINDOW_DAYS   Forward schedule window in days (default: 14, max: 60)
  REMOTE_PLANNER_TIMEZONE      IANA timezone label (default: Asia/Saigon)
  REMOTE_PLANNER_INTERVAL_MS   Poll interval in --loop mode (default: 60000, min: 10000)
`);
}

async function main() {
  const { mode } = parseArgs(process.argv.slice(2));
  if (mode === 'help') {
    printHelp();
    return;
  }

  const workerUrl = process.env.REMOTE_PLANNER_URL;
  const agentToken = process.env.REMOTE_PLANNER_AGENT_TOKEN;
  if (!workerUrl || !agentToken) {
    console.error('Missing REMOTE_PLANNER_URL or REMOTE_PLANNER_AGENT_TOKEN.');
    process.exitCode = 1;
    return;
  }

  const defaultStateDir = path.join(
    process.env.LOCALAPPDATA || os.homedir(),
    'DesknoteRemotePlanner'
  );
  const stateFile =
    process.env.REMOTE_PLANNER_STATE_FILE || path.join(defaultStateDir, 'agent-state.json');
  const cliJsPath =
    process.env.HUYNOTE_CLI_PATH || path.resolve(__dirname, '..', '..', 'cli.js');
  const windowDays = Number(process.env.REMOTE_PLANNER_WINDOW_DAYS || 14);
  const timezone = process.env.REMOTE_PLANNER_TIMEZONE || 'Asia/Saigon';
  const intervalMs = Math.max(10000, Number(process.env.REMOTE_PLANNER_INTERVAL_MS || 60000));

  const huynote = createHuynoteClient({ cliJsPath });

  const runOnce = async () => {
    const result = await runSyncCycle({
      workerUrl,
      agentToken,
      huynote,
      stateFile,
      windowDays,
      timezone,
    });
    console.log(JSON.stringify(result));
  };

  if (mode === 'once') {
    await runOnce();
    return;
  }

  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runOnce();
    } catch (err) {
      console.error(JSON.stringify({ ok: false, error: err.message }));
    } finally {
      running = false;
    }
  };

  await tick();
  setInterval(tick, intervalMs);
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
