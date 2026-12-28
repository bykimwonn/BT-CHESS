/* Deployment entrypoint and startup-order checks.
 *
 * Providers fail a deploy when nothing binds a port quickly ("No open ports
 * detected"), and they keep a stale dashboard start command such as
 * `node server.js`. These checks run the real production entrypoints and prove:
 *   1. the port is bound in milliseconds, before migrations and engine checks;
 *   2. the legacy `node server.js` command reaches the compiled server;
 *   3. health is 200 only when the service is genuinely ready to serve;
 *   4. incomplete configuration keeps the port bound and reports every problem
 *      over /api/health instead of crash-looping;
 *   5. a missing build fails immediately with actionable guidance (no runtime
 *      build that would blow the port-scan window);
 *   6. the runtime and start command stay pinned.
 */
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.dirname(import.meta.dirname);
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'rookstone-deploy-'));
const results = [];

let nextPort = 4700 + Math.floor(Math.random() * 200);
const takePort = () => nextPort++;

function baseEnv(port, extra = {}) {
  return {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: String(port),
    SESSION_SECRET: 'deploy-entrypoint-test-secret-0123456789abcdef',
    PUBLIC_ORIGIN: `https://chess.test`,
    CORS_ORIGINS: `https://chess.test`,
    TRUST_PROXY: '0',
    OPERATING_MODE: 'free',
    ALLOW_EMBEDDED_DB: 'true',
    PGLITE_DIR: path.join(dataDir, `pglite-${port}`),
    LOG_LEVEL: 'info',
    ENGINE_ENABLED: 'false',
    ...extra,
  };
}

function start(command, args, env, cwd = root) {
  const child = spawn(command, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  child.log = '';
  child.stdout.on('data', (chunk) => { child.log += chunk; });
  child.stderr.on('data', (chunk) => { child.log += chunk; });
  return child;
}

function waitForExit(child, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`process did not exit within ${timeoutMs} ms\n${child.log}`));
    }, timeoutMs);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

/** Time from spawn until the process accepts a TCP connection on `port`. */
async function waitForPort(port, timeoutMs = 20_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const open = await new Promise((resolve) => {
      const socket = net.connect({ port, host: '127.0.0.1' });
      socket.setTimeout(400);
      socket.once('connect', () => { socket.destroy(); resolve(true); });
      socket.once('timeout', () => { socket.destroy(); resolve(false); });
      socket.once('error', () => { socket.destroy(); resolve(false); });
    });
    if (open) return Date.now() - started;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`port ${port} never opened within ${timeoutMs} ms`);
}

async function getJson(url) {
  const response = await fetch(url);
  return { status: response.status, body: await response.json().catch(() => null) };
}

async function waitForReady(port, timeoutMs = 45_000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const health = await getJson(`http://127.0.0.1:${port}/api/health`);
      if (health.status === 200) return { ...health, readyMs: Date.now() - started };
      last = health;
    } catch (error) {
      last = { status: 0, body: { error: error.message } };
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`service never became ready (last: ${JSON.stringify(last)})`);
}

async function stop(child) {
  child.kill('SIGTERM');
  return waitForExit(child, 20_000);
}


/**
 * A Postgres stand-in that rejects the startup handshake with 28P01, the exact
 * error a Render deploy looped on when its DATABASE_URL held a stale password.
 * Speaking just enough wire protocol keeps the test offline and instant.
 */
function startRejectingPostgres() {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    let saidNoToSsl = false;
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length < 8) return;
      if (!saidNoToSsl && buffer.readInt32BE(4) === 80877103) {
        saidNoToSsl = true;
        buffer = buffer.subarray(8);
        socket.write('N');
      }
      const length = buffer.length >= 4 ? buffer.readInt32BE(0) : 0;
      if (length === 0 || buffer.length < length) return;
      buffer = buffer.subarray(length);
      const field = (code, value) => Buffer.concat([Buffer.from(code, 'latin1'), Buffer.from(`${value}\0`, 'utf8')]);
      const body = Buffer.concat([
        field('S', 'FATAL'),
        field('V', 'FATAL'),
        field('C', '28P01'),
        field('M', 'password authentication failed for user "postgres"'),
        Buffer.from([0]),
      ]);
      const header = Buffer.alloc(5);
      header.write('E', 0, 'latin1');
      header.writeInt32BE(body.length + 4, 1);
      socket.end(Buffer.concat([header, body]));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// ---------------------------------------------------------------------------
// 1. The legacy provider command must work and must bind the port immediately.
// ---------------------------------------------------------------------------
assert.ok(existsSync(path.join(root, 'dist-server', 'server', 'index.js')), 'run `npm run build:server` first');

const portA = takePort();
const server = start(process.execPath, ['server.js'], baseEnv(portA));
try {
  const portOpenMs = await waitForPort(portA);
  const health = await waitForReady(portA);
  results.push(`port bound in ${portOpenMs} ms (Render allows 60 s), ready in ${health.readyMs} ms`);
  assert.ok(portOpenMs < 20_000, `port must bind well inside the platform scan window, took ${portOpenMs} ms`);
  assert.equal(health.body.status, 'ok');
  assert.equal(health.body.database, 'pglite');
  assert.match(server.log, /Starting compiled server/, 'entrypoint should report which compiled server it launched');
  assert.match(server.log, /port bound; initializing/, 'port should be bound before initialization work');

  const missing = await fetch(`http://127.0.0.1:${portA}/api/does-not-exist`);
  assert.equal(missing.status, 404, 'unknown API routes should 404, not crash the process');

  const shutdown = await stop(server);
  assert.ok(shutdown.code === 0 || shutdown.signal === 'SIGTERM', `expected clean shutdown, got code ${shutdown.code}`);
  results.push('legacy `node server.js` served /api/health 200, unknown API route 404, clean SIGTERM shutdown');

  // -------------------------------------------------------------------------
  // 2. Incomplete configuration: port stays bound, every problem is reported.
  // -------------------------------------------------------------------------
  const portB = takePort();
  const brokenEnv = baseEnv(portB);
  delete brokenEnv.SESSION_SECRET;
  delete brokenEnv.PUBLIC_ORIGIN;
  delete brokenEnv.CORS_ORIGINS;
  brokenEnv.ALLOW_EMBEDDED_DB = 'false';
  brokenEnv.PGLITE_DIR = path.join(dataDir, 'unused');
  const misconfigured = start(process.execPath, ['server.js'], brokenEnv);
  try {
    const portOpenMs = await waitForPort(portB);
    const deadline = Date.now() + 30_000;
    let health = null;
    while (Date.now() < deadline) {
      health = await getJson(`http://127.0.0.1:${portB}/api/health`);
      if (health.status === 503 && Array.isArray(health.body?.problems) && health.body.problems.length) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(health.status, 503, 'incomplete configuration must fail health checks');
    const problems = health.body.problems.join('\n');
    assert.match(problems, /SESSION_SECRET must be set to at least 32/);
    assert.match(problems, /DATABASE_URL must point at PostgreSQL/);
    assert.match(problems, /PUBLIC_ORIGIN must be the exact HTTPS origin/);
    assert.match(misconfigured.log, /production configuration is incomplete/i);

    // It must not crash-loop: still answering after several seconds.
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const again = await getJson(`http://127.0.0.1:${portB}/api/health`);
    assert.equal(again.status, 503);
    assert.equal(misconfigured.exitCode, null, 'process must stay up to report the problem');

    const shutdownB = await stop(misconfigured);
    assert.ok(shutdownB.code === 0 || shutdownB.signal === 'SIGTERM', `expected clean shutdown, got code ${shutdownB.code}`);
    results.push(`misconfiguration kept port bound (${portOpenMs} ms) and reported 3 problems over /api/health 503`);
  } finally {
    if (misconfigured.exitCode === null) misconfigured.kill('SIGKILL');
  }

  // -------------------------------------------------------------------------
  // 2b. Render injects RENDER_EXTERNAL_URL, so PUBLIC_ORIGIN/CORS_ORIGINS are
  //     optional there; only the secret and database remain operator-supplied.
  // -------------------------------------------------------------------------
  const portC = takePort();
  const renderEnv = baseEnv(portC, {
    RENDER_EXTERNAL_URL: 'https://rookstone-arena.onrender.com',
    RENDER_EXTERNAL_HOSTNAME: 'rookstone-arena.onrender.com',
  });
  delete renderEnv.PUBLIC_ORIGIN;
  delete renderEnv.CORS_ORIGINS;
  const onRender = start(process.execPath, ['server.js'], renderEnv);
  try {
    const portOpenMs = await waitForPort(portC);
    const ready = await waitForReady(portC);
    assert.equal(ready.body.status, 'ok');
    assert.match(onRender.log, /"publicOriginSource":"platform"/, 'origin should be derived from the platform URL');
    assert.match(onRender.log, /"publicOrigin":"https:\/\/rookstone-arena\.onrender\.com"/);
    results.push(`platform origin derived from RENDER_EXTERNAL_URL (port ${portOpenMs} ms, ready ${ready.readyMs} ms)`);
    await stop(onRender);
  } finally {
    if (onRender.exitCode === null) onRender.kill('SIGKILL');
  }

  // -------------------------------------------------------------------------
  // 2b-ii. A rejected database password is not transient: the service must keep
  //        answering and explain the fix instead of restart-looping (28P01).
  // -------------------------------------------------------------------------
  const rejectingPg = await startRejectingPostgres();
  const portAuth = takePort();
  const authEnv = baseEnv(portAuth, {
    DB_DRIVER: 'postgres',
    ALLOW_EMBEDDED_DB: 'false',
    DATABASE_URL: `postgresql://postgres:wrong-password@127.0.0.1:${rejectingPg.port}/postgres`,
  });
  const rejectedDb = start(process.execPath, ['server.js'], authEnv);
  try {
    const portOpenMs = await waitForPort(portAuth);
    const deadline = Date.now() + 30_000;
    let health = null;
    while (Date.now() < deadline) {
      health = await getJson(`http://127.0.0.1:${portAuth}/api/health`);
      if (health.status === 503 && Array.isArray(health.body?.problems) && health.body.problems.length) break;
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.equal(health.status, 503, 'a rejected password must fail health checks');
    const problems = health.body.problems.join('\n');
    assert.match(problems, /password authentication failed/i);
    assert.match(problems, /percent-encoded/i, 'the report must name the encoding trap');
    assert.match(problems, /Fix DATABASE_URL/, 'the report must tell the operator what to change');
    assert.match(rejectedDb.log, /"database":"host=127\.0\.0\.1:\d+ db=postgres user=postgres ssl=off"/, 'startup must describe the target first');
    assert.match(rejectedDb.log, /staying up to report the problem/i);
    assert.match(rejectedDb.log, /databaseHints/, 'the structured log must carry the hints');

    await new Promise((resolve) => setTimeout(resolve, 3_000));
    assert.equal(rejectedDb.exitCode, null, 'a credential failure must not restart-loop');
    const again = await getJson(`http://127.0.0.1:${portAuth}/api/health`);
    assert.equal(again.status, 503);
    assert.ok(!JSON.stringify(again.body).includes('wrong-password'), 'health must never echo the credential');

    results.push(`rejected password kept the port bound (${portOpenMs} ms) and reported guidance over /api/health 503`);
    const shutdownRejected = await stop(rejectedDb);
    assert.ok(shutdownRejected.code === 0 || shutdownRejected.signal === 'SIGTERM');
  } finally {
    if (rejectedDb.exitCode === null) rejectedDb.kill('SIGKILL');
    await rejectingPg.close();
  }

  // -------------------------------------------------------------------------
  // 2d. Vercel's system URL supplies an origin for deployments that have not
  //     configured a custom canonical PUBLIC_ORIGIN yet.
  // -------------------------------------------------------------------------
  const portVercel = takePort();
  const vercelEnv = baseEnv(portVercel, { VERCEL_PROJECT_PRODUCTION_URL: 'btchess.vercel.app' });
  delete vercelEnv.PUBLIC_ORIGIN;
  delete vercelEnv.CORS_ORIGINS;
  const onVercel = start(process.execPath, ['server.js'], vercelEnv);
  try {
    const portOpenMs = await waitForPort(portVercel);
    const ready = await waitForReady(portVercel);
    assert.equal(ready.body.status, 'ok');
    assert.match(onVercel.log, /"publicOriginSource":"platform"/);
    assert.match(onVercel.log, /"publicOrigin":"https:\/\/btchess\.vercel\.app"/);
    results.push(`platform origin derived from VERCEL_PROJECT_PRODUCTION_URL (port ${portOpenMs} ms)`);
    await stop(onVercel);
  } finally {
    if (onVercel.exitCode === null) onVercel.kill('SIGKILL');
  }

  // -------------------------------------------------------------------------
  // 3. Missing build fails immediately, without a runtime build.
  // -------------------------------------------------------------------------
  const emptyDir = mkdtempSync(path.join(os.tmpdir(), 'rookstone-empty-'));
  writeFileSync(path.join(emptyDir, 'server.js'), readFileSync(path.join(root, 'server.js')));
  const noBuild = start(process.execPath, ['server.js'], baseEnv(takePort()), emptyDir);
  const noBuildExit = await waitForExit(noBuild, 20_000);
  assert.equal(noBuildExit.code, 1, 'missing build should exit non-zero');
  assert.match(noBuild.log, /compiled server is missing/i);
  assert.match(noBuild.log, /npm ci --include=dev && npm run build/);
  assert.match(noBuild.log, /intentionally does not build at runtime/i);
  assert.doesNotMatch(noBuild.log, /> rookstone-arena@1\.0\.0 build/, 'must not start a build during the start phase');
  results.push('missing build exits 1 with build/start/Node guidance and performs no runtime build');

  // -------------------------------------------------------------------------
  // 3b. Infrastructure failures (here: an unreachable PostgreSQL) must exit so
  //     the platform restarts the service, unlike deterministic config errors.
  // -------------------------------------------------------------------------
  const portD = takePort();
  const unreachable = start(process.execPath, ['server.js'], baseEnv(portD, {
    ALLOW_EMBEDDED_DB: 'false',
    DATABASE_URL: 'postgresql://rookstone:secret@127.0.0.1:1/rookstone?sslmode=disable',
    DB_POOL_SIZE: '1',
  }));
  const unreachableExit = await waitForExit(unreachable, 60_000);
  assert.equal(unreachableExit.code, 1, 'infrastructure failure must exit non-zero for a platform restart');
  assert.match(unreachable.log, /failed during startup/i);
  results.push('unreachable database exits 1 (platform restart) instead of holding a dead port');

  // -------------------------------------------------------------------------
  // 3c. The build must happen during install, because a host may keep its
  //     default `npm install` build command and never run `npm run build`.
  // -------------------------------------------------------------------------
  const pkgScripts = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).scripts;
  assert.match(pkgScripts.postinstall, /vendor-engine\.mjs && node scripts\/build-if-needed\.mjs/,
    'postinstall must vendor the engine and then build');

  const buildIfNeeded = path.join(root, 'scripts', 'build-if-needed.mjs');
  assert.ok(existsSync(buildIfNeeded), 'scripts/build-if-needed.mjs must exist');

  // Idempotent: with artifacts present it must not rebuild.
  const skipRun = spawnSync(process.execPath, [buildIfNeeded], { cwd: root, encoding: 'utf8' });
  assert.equal(skipRun.status, 0);
  assert.match(skipRun.stdout, /artifacts are already present; skipping/);

  // Opt-out for hosts that run an explicit build.
  const optedOut = spawnSync(process.execPath, [buildIfNeeded], { cwd: root, env: { ...process.env, ROOKSTONE_SKIP_BUILD: '1' }, encoding: 'utf8' });
  assert.equal(optedOut.status, 0);
  assert.match(optedOut.stdout, /ROOKSTONE_SKIP_BUILD=1/);

  // Docker copies only scripts before `npm ci`: no sources yet, must not fail.
  const scriptOnly = mkdtempSync(path.join(os.tmpdir(), 'rookstone-scripts-'));
  mkdirSync(path.join(scriptOnly, 'scripts'), { recursive: true });
  copyFileSync(buildIfNeeded, path.join(scriptOnly, 'scripts', 'build-if-needed.mjs'));
  const noSources = spawnSync(process.execPath, [path.join(scriptOnly, 'scripts', 'build-if-needed.mjs')], { cwd: scriptOnly, encoding: 'utf8' });
  assert.equal(noSources.status, 0, 'install must not fail when sources are absent');
  assert.match(noSources.stdout, /sources are not present yet/);

  // A production-only install has no compiler: warn, do not break the install.
  const noToolchain = mkdtempSync(path.join(os.tmpdir(), 'rookstone-notool-'));
  mkdirSync(path.join(noToolchain, 'scripts'), { recursive: true });
  mkdirSync(path.join(noToolchain, 'server'), { recursive: true });
  writeFileSync(path.join(noToolchain, 'server', 'index.ts'), 'export {};\n');
  copyFileSync(buildIfNeeded, path.join(noToolchain, 'scripts', 'build-if-needed.mjs'));
  const noCompiler = spawnSync(process.execPath, [path.join(noToolchain, 'scripts', 'build-if-needed.mjs')], { cwd: noToolchain, encoding: 'utf8' });
  assert.equal(noCompiler.status, 0, 'a devDependency-free install must not fail');
  assert.match(noCompiler.stderr, /Build tools \(typescript, vite\) are not installed/);
  assert.match(noCompiler.stderr, /npm ci --include=dev && npm run build/);

  // The Docker dependency layer must carry the script it now invokes.
  const dockerfile = readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /COPY scripts\/build-if-needed\.mjs/, 'Dockerfile must copy the build script before npm ci');

  results.push('install-phase build present, idempotent, opt-out and toolchain-less installs stay green');

  // -------------------------------------------------------------------------
  // 4. Runtime and start command stay pinned to what was verified.
  // -------------------------------------------------------------------------
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.start, /dist-server\/server\/index\.js/);
  assert.equal(pkg.engines.node, '>=22.12.0 <23', 'Node range must exclude unverified major versions');
  assert.equal(readFileSync(path.join(root, '.node-version'), 'utf8').trim(), '22.22.3');

  const renderYaml = readFileSync(path.join(root, 'render.yaml'), 'utf8');
  assert.match(renderYaml, /NODE_VERSION[\s\S]{0,40}22\.22\.3/, 'render.yaml should pin Node');
  assert.match(renderYaml, /startCommand: npm start/);
  assert.match(renderYaml, /healthCheckPath: \/api\/health/);
  assert.match(renderYaml, /buildCommand: npm ci --include=dev && npm run build/);
  results.push('Node 22.22.3, build command, start command and health path pinned');

  // Two legal shapes: the serverless function (today) or a proxy to the Render
  // service (after the split). Both must send every /api depth to Express and
  // keep the SPA fallback last, so a cut-over cannot half-apply. Email never
  // leaves Vercel: Render cannot send SMTP mail, so the function survives the
  // cut-over specifically to keep /api/auth and /api/admin/email working.
  const { MAIL_EDGE_ROUTES, apiCatchAll, mailEdgeRules, toRenderConfig, validateConfig } = await import('../scripts/lib/render-cutover.mjs');
  const vercel = JSON.parse(readFileSync(path.join(root, 'vercel.json'), 'utf8'));
  const shape = validateConfig(vercel);
  assert.deepEqual(shape.problems, [], `vercel.json shape is invalid: ${shape.problems.join('; ')}`);
  assert.ok(existsSync(path.join(root, 'api', 'index.ts')), 'api/index.ts must exist in both shapes');
  const apiFunctions = readdirSync(path.join(root, 'api'), { recursive: true })
    .map((entry) => String(entry).replaceAll('\\', '/'))
    .filter((entry) => entry.endsWith('.ts'));
  assert.deepEqual(apiFunctions.sort(), ['index.ts'],
    'only api/index.ts may be deployed; a bracketed catch-all only matches one segment');
  if (shape.mode === 'render') {
    const mail = mailEdgeRules(vercel);
    assert.equal(mail.length, MAIL_EDGE_ROUTES.length, 'every mail route must stay on Vercel');
    for (const rule of mail) assert.equal(rule.destination, '/api', `${rule.source} must not be proxied to Render`);
    assert.match(String(apiCatchAll(vercel)?.destination), /^https:\/\//, 'the rest of /api should go to Render');
    results.push('Render cut-over keeps /api/auth and /api/admin/email on Vercel (mail cannot leave Render), SPA fallback last');
  } else {
    results.push('Vercel /api is served by one serverless function, SPA fallback last');
  }

  // Prove the cut-over itself — even while the repo is still in function mode —
  // so a mail route can never be pointed at Render unnoticed.
  const rehearsal = toRenderConfig(vercel, 'https://rookstone-api.onrender.com');
  assert.deepEqual(validateConfig(rehearsal).problems, []);
  assert.deepEqual(mailEdgeRules(rehearsal).map((rule) => rule.destination), MAIL_EDGE_ROUTES.map(() => '/api'));
  assert.ok(String(apiCatchAll(rehearsal)?.destination).endsWith('/api/$1'));
  results.push('cut-over rehearsal: /api/auth and /api/admin/email stay on Vercel, the rest forwards to Render');

  console.log('deploy entrypoint checks passed');
  for (const line of results) console.log(`  - ${line}`);
  process.exit(0);
} catch (error) {
  console.error(error);
  console.error(`--- server log ---\n${server?.log ?? ''}`);
  server?.kill('SIGKILL');
  process.exit(1);
}
