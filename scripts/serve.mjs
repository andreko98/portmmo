// Starts and stops the local server (wrangler dev) and kills only the process tree it started.
//
//   node scripts/serve.mjs start [--config wrangler.dev.jsonc] [--port 8790] [--inspector-port 8791]
//                                [--state .wrangler/state] [--var KEY:VALUE ...]
//   node scripts/serve.mjs stop  [--port 8790]
//   node scripts/serve.mjs status [--port 8790]
//
// start refuses busy ports, creates .dev.vars with random session keys when it is missing, builds the
// client, applies the D1 migrations to the local database and waits for GET /api/health.
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dirname, '..');
const wrangler = join(root, 'node_modules', 'wrangler', 'bin', 'wrangler.js');
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: 'string', default: 'wrangler.dev.jsonc' },
    port: { type: 'string', default: '8790' },
    'inspector-port': { type: 'string', default: '8791' },
    state: { type: 'string', default: '.wrangler/state' },
    var: { type: 'string', multiple: true, default: [] },
    'skip-build': { type: 'boolean', default: false },
  },
});
const port = Number(values.port);
const inspectorPort = Number(values['inspector-port']);
const pidFile = join(root, '.wrangler', `serve-${port}.json`);
const logFile = join(root, '.wrangler', `serve-${port}.log`);

function portBusy(p) {
  return new Promise((done) => {
    const socket = connect({ host: '127.0.0.1', port: p });
    socket.once('connect', () => (socket.destroy(), done(true)));
    socket.once('error', () => done(false));
  });
}

function run(args, label) {
  const result = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${label} failed (exit ${result.status})`);
}

async function waitForHealth(seconds) {
  for (let i = 0; i < seconds * 2; i++) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (response.ok) return await response.json();
    } catch {
      // not listening yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

function killTree(pid) {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } else {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      // already gone
    }
  }
}

async function start() {
  if (existsSync(pidFile)) throw new Error(`${pidFile} exists: run "stop --port ${port}" first`);
  for (const p of [port, inspectorPort]) {
    if (await portBusy(p)) throw new Error(`port ${p} is in use by another process; not starting`);
  }
  const devVars = join(root, '.dev.vars');
  if (!existsSync(devVars)) {
    const secret = randomBytes(32).toString('base64url');
    writeFileSync(devVars, `SESSION_KEYS="dev:${secret}"\n`);
    console.log('created .dev.vars with a random local session key');
  }
  if (!values['skip-build'])
    run([join(root, 'node_modules', 'vite', 'bin', 'vite.js'), 'build'], 'vite build');
  const state = resolve(root, values.state);
  run(
    [
      wrangler,
      'd1',
      'migrations',
      'apply',
      'DB',
      '--local',
      '-c',
      values.config,
      '--persist-to',
      state,
    ],
    'D1 migrations',
  );
  mkdirSync(join(root, '.wrangler'), { recursive: true });
  const out = openSync(logFile, 'w');
  const args = [
    wrangler,
    'dev',
    '-c',
    values.config,
    '--ip',
    '127.0.0.1',
    '--port',
    String(port),
    '--inspector-port',
    String(inspectorPort),
    '--persist-to',
    state,
    '--show-interactive-dev-session=false',
    ...values.var.flatMap((v) => ['--var', v]),
  ];
  const child = spawn(process.execPath, args, {
    cwd: root,
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
  });
  child.unref();
  writeFileSync(
    pidFile,
    JSON.stringify({ pid: child.pid, port, inspectorPort, config: values.config, state }, null, 2),
  );
  console.log(
    `started wrangler dev (pid ${child.pid}) on http://127.0.0.1:${port}, log ${logFile}`,
  );
  const health = await waitForHealth(90);
  if (!health) {
    killTree(child.pid);
    rmSync(pidFile, { force: true });
    throw new Error(`no healthy answer from :${port} within 90 s; see ${logFile}`);
  }
  console.log(`health: ${JSON.stringify(health)}`);
}

async function stop() {
  if (!existsSync(pidFile)) {
    console.log(`no server started by this script on :${port}`);
    return;
  }
  const { pid, inspectorPort: ip } = JSON.parse(readFileSync(pidFile, 'utf8'));
  killTree(pid);
  for (let i = 0; i < 20 && ((await portBusy(port)) || (await portBusy(ip))); i++) {
    await new Promise((r) => setTimeout(r, 250));
  }
  rmSync(pidFile, { force: true });
  const busy = [(await portBusy(port)) && port, (await portBusy(ip)) && ip].filter(Boolean);
  console.log(
    `stopped pid ${pid} and its children; ports still busy: ${busy.join(', ') || 'none'}`,
  );
  if (busy.length) process.exitCode = 1;
}

async function status() {
  const started = existsSync(pidFile) ? JSON.parse(readFileSync(pidFile, 'utf8')) : null;
  console.log(
    JSON.stringify({ started, portBusy: await portBusy(port), health: await waitForHealth(0.5) }),
  );
}

const command = { start, stop, status }[positionals[0] ?? ''];
if (!command) {
  console.error('usage: node scripts/serve.mjs start|stop|status [options]');
  process.exit(2);
}
command().catch((error) => {
  console.error(error.message);
  process.exit(1);
});
