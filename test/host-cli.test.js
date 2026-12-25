import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  ROUTE_PREFIX,
  WRITE_INTENT_HEADER,
  WRITE_INTENT_VALUE,
  apply,
  handleDecklistRequest,
  isAuthorizedRequest,
  name as pluginName,
} from '../src/host/index.js';
import { runCli } from '../src/cli/index.js';
import { encodeDeckCode, loadState } from '../src/core/index.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '..', 'src', 'cli', 'index.js');

function makeTempDir(t, prefix = 'dsh-decklist-t7-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function installMockPlugin(profileDir, pkgName, { version = '1.0.0', cordisId, keywords = [] } = {}) {
  const pluginDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
  const pkgJson = { name: pkgName, version, keywords, description: `Mock ${pkgName}` };
  if (cordisId) {
    pkgJson.dsh = { bundle: { patch: './cordis.patch.yml' } };
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.writeFileSync(
      path.join(pluginDir, 'cordis.patch.yml'),
      `- insert:\n  - id: ${cordisId}\n    name: "${pkgName}"\n`,
      'utf8'
    );
  }
  writeJson(path.join(pluginDir, 'package.json'), pkgJson);
}

function createFixtureHome(t) {
  const dshHome = makeTempDir(t);
  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });

  writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    version: '1.0.0',
    dependencies: {
      '@deepseek-ai/core': '0.3.0',
      '@qingfeng155/dsh-decklist': '0.1.0',
      'alpha-dev': '1.2.3',
      'beta-notes': '2.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/core',
          '@qingfeng155/dsh-decklist',
          'alpha-dev',
          'beta-notes',
        ],
      },
    },
  });

  const patch = [
    '- insert:',
    '  - id: dsh-core',
    '    name: "@deepseek-ai/core"',
    '  - id: alpha-dev',
    '    name: alpha-dev',
    '    config:',
    '      theme: dark',
    '      apiKey: sk-super-secret-value-123456',
    '  - id: beta-notes',
    '    name: beta-notes',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch, 'utf8');

  installMockPlugin(profileDir, '@deepseek-ai/core', { version: '0.3.0', cordisId: 'dsh-core' });
  installMockPlugin(profileDir, '@qingfeng155/dsh-decklist', {
    version: '0.1.0',
    cordisId: 'dsh-decklist',
  });
  installMockPlugin(profileDir, 'alpha-dev', {
    version: '1.2.3',
    cordisId: 'alpha-dev',
    keywords: ['dev', 'debug'],
  });
  installMockPlugin(profileDir, 'beta-notes', {
    version: '2.0.0',
    cordisId: 'beta-notes',
    keywords: ['notes'],
  });

  return { dshHome, profileDir };
}

function makeMockReq({
  method = 'GET',
  url = `${ROUTE_PREFIX}/overview`,
  headers = {},
  remoteAddress = '127.0.0.1',
  rawBody,
  body,
} = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = { ...headers };
  req.socket = remoteAddress === null ? {} : { remoteAddress };

  process.nextTick(() => {
    if (rawBody !== undefined) {
      req.emit('data', Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody, 'utf8'));
    } else if (body !== undefined) {
      req.emit('data', Buffer.from(JSON.stringify(body), 'utf8'));
    }
    req.emit('end');
  });

  return req;
}

function makeMockRes() {
  const headers = new Map();
  let ended = false;
  let body = '';
  const res = {
    statusCode: 200,
    setHeader(k, v) {
      headers.set(String(k).toLowerCase(), String(v));
    },
    getHeader(k) {
      return headers.get(String(k).toLowerCase());
    },
    end(chunk = '') {
      body += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      ended = true;
    },
    get headers() {
      return headers;
    },
    get ended() {
      return ended;
    },
    get text() {
      return body;
    },
    json() {
      return JSON.parse(body);
    },
  };
  return res;
}

async function invokeHost(ctx, reqOpts, hostOpts) {
  const req = makeMockReq(reqOpts);
  const res = makeMockRes();
  await handleDecklistRequest(ctx, req, res, hostOpts);
  return res;
}

function writeHeaders(extra = {}) {
  return {
    [WRITE_INTENT_HEADER]: WRITE_INTENT_VALUE,
    'content-type': 'application/json',
    ...extra,
  };
}

function makeBufferIo(extra = {}) {
  let stdoutText = '';
  let stderrText = '';
  return {
    stdout: {
      write(chunk) {
        stdoutText += String(chunk);
      },
    },
    stderr: {
      write(chunk) {
        stderrText += String(chunk);
      },
    },
    get stdoutText() {
      return stdoutText;
    },
    get stderrText() {
      return stderrText;
    },
    ...extra,
  };
}

test('host metadata and authorization checks', () => {
  assert.equal(pluginName, 'dsh-decklist');
  assert.equal(ROUTE_PREFIX, '/api/dsh-decklist');
  assert.equal(WRITE_INTENT_HEADER, 'x-dsh-decklist-intent');
  assert.equal(WRITE_INTENT_VALUE, 'write');

  // Loopback addresses allowed
  for (const addr of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) {
    assert.equal(isAuthorizedRequest({ socket: { remoteAddress: addr }, headers: {} }).ok, true);
  }

  // Non-loopback and missing/empty remoteAddress blocked (fail-closed)
  for (const req of [
    { socket: { remoteAddress: '192.168.1.9' }, headers: {} },
    { socket: { remoteAddress: '' }, headers: {} },
    { socket: {}, headers: {} },
    { headers: {} },
  ]) {
    const blocked = isAuthorizedRequest(req);
    assert.equal(blocked.ok, false);
    assert.equal(blocked.status, 403);
  }

  // Trusted origins allowed
  for (const origin of [
    'dsh-app://desktop',
    'http://localhost:5173',
    'https://localhost:5173',
    'http://127.0.0.1:8080',
    'http://[::1]:8080',
  ]) {
    const res = isAuthorizedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { origin } });
    assert.equal(res.ok, true, `expected origin ${origin} to be allowed`);
  }

  // Untrusted, null, non-http local, & malformed origins blocked
  for (const origin of [
    'null',
    'https://evil.com',
    'https://localhost.evil.com',
    'file://localhost/etc/passwd',
    'ftp://127.0.0.1/data',
    'ws://[::1]:8080',
    'not-a-url',
  ]) {
    const res = isAuthorizedRequest({ socket: { remoteAddress: '127.0.0.1' }, headers: { origin } });
    assert.equal(res.ok, false, `expected origin ${origin} to be blocked`);
    assert.equal(res.status, 403);
  }

  // Cross-site blocked
  const cross = isAuthorizedRequest({
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'sec-fetch-site': 'cross-site' },
  });
  assert.equal(cross.ok, false);
  assert.equal(cross.status, 403);

  // Missing write intent blocked
  const missingIntent = isAuthorizedRequest(
    { socket: { remoteAddress: '127.0.0.1' }, headers: {} },
    { requireWriteIntent: true }
  );
  assert.equal(missingIntent.ok, false);
  assert.equal(missingIntent.status, 403);

  // Mixed-case write intent header accepted
  const mixedCaseIntent = isAuthorizedRequest(
    { socket: { remoteAddress: '127.0.0.1' }, headers: { 'X-DSH-Decklist-Intent': 'write' } },
    { requireWriteIntent: true }
  );
  assert.equal(mixedCaseIntent.ok, true);
});

test('host HTTP security guards: IP, headers, size cap, method, traversal, and allowLocalFile=false', async (t) => {
  const { dshHome } = createFixtureHome(t);
  const localFile = path.join(dshHome, 'secret-deck.json');
  writeJson(localFile, {
    schemaVersion: 1,
    id: 'local-file-deck',
    name: 'Local File Deck',
    plugins: [{ package: 'gamma-new', version: '1.0.0' }],
  });

  // 403 on non-loopback and missing/empty remoteAddress
  let res = await invokeHost({}, { remoteAddress: '192.168.1.9' }, { dshHome });
  assert.equal(res.statusCode, 403);
  assert.equal(res.getHeader('content-type'), 'application/json; charset=utf-8');
  assert.equal(res.getHeader('cache-control'), 'no-store');
  assert.equal(res.getHeader('x-content-type-options'), 'nosniff');

  res = await invokeHost({}, { remoteAddress: '' }, { dshHome });
  assert.equal(res.statusCode, 403);

  res = await invokeHost({}, { remoteAddress: null }, { dshHome });
  assert.equal(res.statusCode, 403);

  // 403 on cross-site
  res = await invokeHost({}, { headers: { 'sec-fetch-site': 'cross-site' } }, { dshHome });
  assert.equal(res.statusCode, 403);

  // 403 on untrusted, null, and non-http local origin
  res = await invokeHost({}, { headers: { origin: 'https://evil.com' } }, { dshHome });
  assert.equal(res.statusCode, 403);

  res = await invokeHost({}, { headers: { origin: 'null' } }, { dshHome });
  assert.equal(res.statusCode, 403);

  res = await invokeHost({}, { headers: { origin: 'file://localhost/tmp/a.html' } }, { dshHome });
  assert.equal(res.statusCode, 403);

  // 403 on POST missing write intent header
  res = await invokeHost(
    {},
    { method: 'POST', url: `${ROUTE_PREFIX}/switch`, body: { deckId: 'core-only' } },
    { dshHome }
  );
  assert.equal(res.statusCode, 403);

  // 413 on body > 256 KB
  const oversized = Buffer.alloc(256 * 1024 + 10, 'a');
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/plan`,
      headers: writeHeaders(),
      rawBody: oversized,
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 413);

  // 400 on invalid JSON body
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/plan`,
      headers: writeHeaders(),
      rawBody: '{not json',
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 400);

  // 405 on DELETE
  res = await invokeHost(
    {},
    { method: 'DELETE', url: `${ROUTE_PREFIX}/decks` },
    { dshHome }
  );
  assert.equal(res.statusCode, 405);

  // Local file paths MUST be blocked on HTTP /plan and /apply even if body tries allowLocalFile: true
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/plan`,
      headers: writeHeaders(),
      body: { profile: 'desktop', source: localFile, allowLocalFile: true },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /local file/i);

  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/apply`,
      headers: writeHeaders(),
      body: { profile: 'desktop', source: localFile, allowLocalFile: true },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 400);
  assert.match(res.json().error, /local file/i);

  // Path traversal rejected on profile param/body
  for (const reqOpts of [
    { method: 'GET', url: `${ROUTE_PREFIX}/overview?profile=../escape` },
    { method: 'GET', url: `${ROUTE_PREFIX}/snapshots?profile=../escape` },
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/decks`,
      headers: writeHeaders(),
      body: { profile: '../escape', op: 'pin', pinned: [] },
    },
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/rollback`,
      headers: writeHeaders(),
      body: { profile: '../escape', snapshotId: 'fake' },
    },
  ]) {
    res = await invokeHost({}, reqOpts, { dshHome });
    assert.equal(res.statusCode, 400);
    assert.match(res.json().error, /invalid profile name/i);
  }
});

test('host HTTP functional flow: overview, decks, export, plan, apply, switch, snapshots, uninstall, rollback', async (t) => {
  const { dshHome, profileDir } = createFixtureHome(t);
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const initialPkg = fs.readFileSync(pkgPath, 'utf8');
  const initialPatch = fs.readFileSync(patchPath, 'utf8');

  // 1. GET /overview
  let res = await invokeHost({}, { method: 'GET', url: `${ROUTE_PREFIX}/overview?profile=desktop` }, { dshHome });
  assert.equal(res.statusCode, 200);
  const overview = res.json();
  assert.equal(overview.ok, true);
  assert.equal(overview.profile, 'desktop');
  assert.equal(overview.defaultProfile, 'desktop');
  assert.deepEqual(overview.profiles, ['desktop']);
  assert.equal(typeof overview.cliAvailable, 'boolean');
  assert.ok(Array.isArray(overview.presets) && overview.presets.length === 4);
  const alphaPlugin = overview.plugins.find((p) => p.name === 'alpha-dev');
  assert.ok(alphaPlugin);
  assert.equal('dir' in alphaPlugin, false, 'sanitized plugin projection must not leak dir');
  assert.equal('pkg' in alphaPlugin, false, 'sanitized plugin projection must not leak raw pkg');

  // 2. POST /decks (upsert, pin, delete) — must not mutate DSH profile files
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/decks`,
      headers: writeHeaders(),
      body: {
        profile: 'desktop',
        op: 'upsert',
        deck: { id: 'focus', name: 'Focus Mode', plugins: ['alpha-dev'], tags: ['dev'] },
      },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().state.decks.length, 1);

  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/decks`,
      headers: writeHeaders(),
      body: { profile: 'desktop', op: 'pin', pinned: ['beta-notes'] },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json().state.pinned, ['beta-notes']);

  assert.equal(fs.readFileSync(pkgPath, 'utf8'), initialPkg);
  assert.equal(fs.readFileSync(patchPath, 'utf8'), initialPatch);

  // 3. POST /export (must redact secrets and produce DSHDECK1: code)
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/export`,
      headers: writeHeaders(),
      body: {
        profile: 'desktop',
        id: 'my-setup',
        name: 'My Setup',
        plugins: ['alpha-dev'],
      },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  const exportRes = res.json().result;
  assert.ok(exportRes.deckCode.startsWith('DSHDECK1:'));
  assert.doesNotMatch(JSON.stringify(exportRes.decklist), /sk-super-secret-value-123456/);
  assert.ok(exportRes.redactions.length >= 1);

  // 4. POST /plan using DSHDECK1: code
  const remoteDeckCode = encodeDeckCode({
    schemaVersion: 1,
    id: 'remote-pack',
    name: 'Remote Pack',
    plugins: [{ package: 'gamma-tool', version: '1.0.0', cordisId: 'gamma-tool' }],
  });
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/plan`,
      headers: writeHeaders(),
      body: { profile: 'desktop', source: remoteDeckCode },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().plan.sourceType, 'code');
  assert.equal(res.json().plan.items.to_install.length, 1);

  // 5. POST /apply using DSHDECK1: code with manualCommandsOnly
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/apply`,
      headers: writeHeaders(),
      body: {
        profile: 'desktop',
        source: remoteDeckCode,
        manualCommandsOnly: true,
      },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().result.manualCommands.length, 1);

  // 6. POST /switch (unpin beta-notes first so switch can disable it)
  await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/decks`,
      headers: writeHeaders(),
      body: { profile: 'desktop', op: 'pin', pinned: [] },
    },
    { dshHome }
  );

  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/switch`,
      headers: writeHeaders(),
      body: { profile: 'desktop', deckId: 'focus' },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  const switchRes = res.json().result;
  assert.equal(switchRes.changed, true);
  assert.ok(switchRes.snapshotId);
  assert.deepEqual(switchRes.disabled, ['beta-notes']);

  // 7. GET /snapshots
  res = await invokeHost({}, { method: 'GET', url: `${ROUTE_PREFIX}/snapshots?profile=desktop` }, { dshHome });
  assert.equal(res.statusCode, 200);
  const snapshots = res.json().snapshots;
  assert.ok(snapshots.length >= 1);
  assert.equal(snapshots[0].id, switchRes.snapshotId);

  // 8. POST /uninstall (remove applied deck record)
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/uninstall`,
      headers: writeHeaders(),
      body: { profile: 'desktop', deckId: 'remote-pack', mode: 'disable' },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().result.deckId, 'remote-pack');

  // 9. POST /decks delete
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/decks`,
      headers: writeHeaders(),
      body: { profile: 'desktop', op: 'delete', deckId: 'focus' },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().state.decks.some((d) => d.id === 'focus'), false);
  assert.equal(res.json().state.decks.some((d) => d.id === 'remote-pack'), true);

  // 10. POST /rollback back to pre-switch snapshot
  res = await invokeHost(
    {},
    {
      method: 'POST',
      url: `${ROUTE_PREFIX}/rollback`,
      headers: writeHeaders(),
      body: { profile: 'desktop', snapshotId: switchRes.snapshotId },
    },
    { dshHome }
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.json().result.snapshotId, switchRes.snapshotId);
  assert.equal(fs.readFileSync(patchPath, 'utf8'), initialPatch);
});

test('host apply(ctx) registers /api/dsh-decklist prefix route and 0 agent tools', () => {
  const registeredRoutes = [];
  const registeredTools = [];
  const effects = [];
  const logs = [];

  const child = {
    webServer: {
      register(spec) {
        registeredRoutes.push(spec);
      },
    },
    effect(fn, label) {
      effects.push(label);
      return fn();
    },
    tools: {
      register(tool) {
        registeredTools.push(tool);
      },
    },
  };

  const ctx = {
    inject(deps, cb) {
      assert.deepEqual(deps, ['webServer']);
      cb(child);
    },
    logger: {
      info(msg) {
        logs.push(msg);
      },
      warn(msg) {
        logs.push(msg);
      },
    },
    tools: child.tools,
  };

  apply(ctx);

  assert.equal(registeredRoutes.length, 1);
  assert.equal(registeredRoutes[0].kind, 'prefix');
  assert.equal(registeredRoutes[0].path, ROUTE_PREFIX);
  assert.equal(typeof registeredRoutes[0].handler, 'function');
  assert.equal(effects.length, 1);
  assert.equal(registeredTools.length, 0);
  assert.ok(logs.length >= 1);
});

test('offline CLI end-to-end flow and error exit codes', async (t) => {
  const { dshHome, profileDir } = createFixtureHome(t);
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const initialPatch = fs.readFileSync(patchPath, 'utf8');

  // help
  let io = makeBufferIo({ dshHome });
  let code = await runCli(['--help'], io);
  assert.equal(code, 0);
  assert.match(io.stdoutText, /dsh-decklist/);

  // list
  io = makeBufferIo({ dshHome });
  code = await runCli(['list', '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  const listData = JSON.parse(io.stdoutText);
  assert.equal(listData.profile, 'desktop');
  assert.equal(listData.presets.length, 4);

  // export --code
  io = makeBufferIo({ dshHome });
  code = await runCli(
    ['export', '--profile', 'desktop', '--id', 'cli-exp', '--name', 'CLI Export', '--code'],
    io
  );
  assert.equal(code, 0);
  const deckCode = io.stdoutText.trim();
  assert.ok(deckCode.startsWith('DSHDECK1:'));

  // export --out
  const outFile = path.join(dshHome, 'exported.json');
  io = makeBufferIo({ dshHome });
  code = await runCli(
    ['export', '--profile', 'desktop', '--id', 'cli-exp', '--name', 'CLI Export', '--no-config', '--out', outFile],
    io
  );
  assert.equal(code, 0);
  assert.ok(fs.existsSync(outFile));

  // plan <code> --json
  io = makeBufferIo({ dshHome });
  code = await runCli(['plan', deckCode, '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  const planData = JSON.parse(io.stdoutText);
  assert.equal(planData.sourceType, 'code');
  assert.equal(planData.decklist.id, 'cli-exp');

  // plan <local-file> --json (CLI allows local files)
  io = makeBufferIo({ dshHome });
  code = await runCli(['plan', outFile, '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(io.stdoutText).sourceType, 'file');

  // switch core-only
  io = makeBufferIo({ dshHome });
  code = await runCli(['switch', 'core-only', '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  const switchData = JSON.parse(io.stdoutText);
  assert.equal(switchData.deckId, 'core-only');
  assert.ok(switchData.snapshotId);
  assert.deepEqual(switchData.disabled.sort(), ['alpha-dev', 'beta-notes']);

  // apply <code> --manual-only
  const newDeckCode = encodeDeckCode({
    schemaVersion: 1,
    id: 'cli-manual',
    name: 'CLI Manual Pack',
    plugins: [{ package: 'delta-pack', version: '1.0.0', cordisId: 'delta-pack' }],
  });
  io = makeBufferIo({ dshHome });
  code = await runCli(
    ['apply', newDeckCode, '--profile', 'desktop', '--manual-only', '--yes', '--json'],
    io
  );
  assert.equal(code, 0);
  const applyData = JSON.parse(io.stdoutText);
  assert.equal(applyData.manualCommands.length, 1);
  assert.equal(loadState(dshHome, 'desktop').appliedDecks['cli-manual'] !== undefined, true);

  // uninstall
  io = makeBufferIo({ dshHome });
  code = await runCli(['uninstall', 'cli-manual', '--profile', 'desktop', '--mode', 'disable', '--json'], io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(io.stdoutText).deckId, 'cli-manual');

  // snapshots
  io = makeBufferIo({ dshHome });
  code = await runCli(['snapshots', '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  const snapData = JSON.parse(io.stdoutText);
  assert.ok(snapData.snapshots.some((s) => s.id === switchData.snapshotId));

  // rollback <snapshotId>
  io = makeBufferIo({ dshHome });
  code = await runCli(['rollback', switchData.snapshotId, '--profile', 'desktop', '--json'], io);
  assert.equal(code, 0);
  assert.equal(JSON.parse(io.stdoutText).snapshotId, switchData.snapshotId);
  assert.equal(fs.readFileSync(patchPath, 'utf8'), initialPatch);

  // Error exit code 1: unknown command
  io = makeBufferIo({ dshHome });
  code = await runCli(['bogus-cmd'], io);
  assert.equal(code, 1);
  assert.ok(io.stderrText.length > 0);

  // Error exit code 1: missing required argument or invalid profile traversal
  for (const args of [
    ['switch'],
    ['plan'],
    ['apply'],
    ['uninstall'],
    ['rollback'],
    ['list', '--profile', '../escape'],
  ]) {
    io = makeBufferIo({ dshHome });
    code = await runCli(args, io);
    assert.equal(code, 1, `expected exit code 1 for ${args.join(' ')}`);
    assert.ok(io.stderrText.length > 0);
  }

  // Direct CLI process invocation
  const { stdout } = await execFileAsync(process.execPath, [CLI_PATH, '--help']);
  assert.match(stdout, /dsh-decklist/);
});
