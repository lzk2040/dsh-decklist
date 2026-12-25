import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(__dirname, '..', 'src', 'client', 'index.js');

function readClientSource() {
  return fs.readFileSync(CLIENT_PATH, 'utf8');
}

function createMockReact() {
  const states = [];
  const memos = [];
  const callbacks = [];
  const effects = [];
  const refs = [];
  let stateCursor = 0;
  let memoCursor = 0;
  let cbCursor = 0;
  let effectCursor = 0;
  let refCursor = 0;

  function depsEqual(prev, next) {
    if (!prev || !next || prev.length !== next.length) return false;
    for (let i = 0; i < prev.length; i++) {
      if (!Object.is(prev[i], next[i])) return false;
    }
    return true;
  }

  const Fragment = Symbol('React.Fragment');

  const React = {
    Fragment,
    createElement(type, props, ...children) {
      const normalizedChildren = children.flat(Infinity).filter((c) => c !== false && c !== null && c !== undefined);
      return { type, props: props || {}, children: normalizedChildren };
    },
    useState(initial) {
      const idx = stateCursor++;
      if (!(idx in states)) {
        states[idx] = typeof initial === 'function' ? initial() : initial;
      }
      const setState = (next) => {
        states[idx] = typeof next === 'function' ? next(states[idx]) : next;
      };
      return [states[idx], setState];
    },
    useCallback(fn, deps) {
      const idx = cbCursor++;
      const prev = callbacks[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        callbacks[idx] = { fn, deps };
      }
      return callbacks[idx].fn;
    },
    useMemo(factory, deps) {
      const idx = memoCursor++;
      const prev = memos[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        memos[idx] = { value: factory(), deps };
      }
      return memos[idx].value;
    },
    useEffect(effect, deps) {
      const idx = effectCursor++;
      const prev = effects[idx];
      if (!prev || !depsEqual(prev.deps, deps)) {
        effects[idx] = { effect, deps, pending: true };
      }
    },
    useRef(initial) {
      const idx = refCursor++;
      if (!(idx in refs)) {
        refs[idx] = { current: initial };
      }
      return refs[idx];
    },
  };

  return {
    React,
    render(Component) {
      stateCursor = 0;
      memoCursor = 0;
      cbCursor = 0;
      effectCursor = 0;
      refCursor = 0;
      return Component();
    },
    async flushEffects() {
      for (const entry of effects) {
        if (entry && entry.pending) {
          entry.pending = false;
          entry.effect();
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  };
}

function collectNodes(node, predicate, out = []) {
  if (!node || typeof node !== 'object') return out;
  if (predicate(node)) out.push(node);
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectNodes(child, predicate, out);
    }
  }
  return out;
}

function extractText(node) {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(extractText).join(' ');
  if (typeof node === 'object' && Array.isArray(node.children)) {
    return node.children.map(extractText).join(' ');
  }
  return '';
}

function loadClientModule({ mockReact, fetchImpl } = {}) {
  const source = readClientSource();
  let loaded = null;
  const requiredIds = [];
  const registered = [];
  const injectedSlots = [];

  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(spec) {
          loaded = spec;
        },
      },
      navigator: {},
    },
    fetch: fetchImpl || (async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) })),
    Blob: class MockBlob {},
    URL: {
      createObjectURL: () => 'blob:mock',
      revokeObjectURL: () => {},
    },
    FileReader: class MockFileReader {},
    document: {
      createElement: () => ({
        style: {},
        setAttribute() {},
        select() {},
        click() {},
      }),
      body: {
        appendChild() {},
        removeChild() {},
      },
      execCommand: () => true,
    },
    console,
    setTimeout,
    clearTimeout,
    encodeURIComponent,
    decodeURIComponent,
    Promise,
    Object,
    Array,
    Set,
    Map,
    Date,
    JSON,
    String,
    Number,
    Boolean,
    Error,
  };

  vm.runInNewContext(source, sandbox, { filename: 'src/client/index.js' });
  assert.ok(loaded, 'window.__ModuleLoader__.load should be called');

  const plugin = loaded.factory((id) => {
    requiredIds.push(id);
    if (id === 'react') {
      return mockReact.React;
    }
    throw new Error(`Unexpected require(${id})`);
  });

  const ctx = {
    slots: {
      inject(slotName, fn) {
        injectedSlots.push(slotName);
        return fn();
      },
      register(meta, component) {
        registered.push({ meta, component });
        return { meta, component };
      },
    },
  };

  plugin.apply(ctx);

  return { loaded, plugin, requiredIds, injectedSlots, registered };
}

test('client module registers DSH settings.section slot with exact contract', () => {
  const mockReact = createMockReact();
  const { loaded, plugin, requiredIds, injectedSlots, registered } = loadClientModule({ mockReact });

  assert.equal(loaded.id, '@qingfeng155/dsh-decklist');
  assert.deepEqual(requiredIds, ['react']);
  assert.equal(plugin.name, 'dsh-decklist-client');
  assert.deepEqual([...plugin.inject], ['slots']);
  assert.deepEqual(injectedSlots, ['settings.section']);
  assert.equal(registered.length, 1);

  const { meta, component } = registered[0];
  assert.equal(meta.name, 'settings.section');
  assert.equal(meta.id, 'dsh-decklist');
  assert.equal(meta.order, 56);
  assert.equal(meta.label(), '卡组配装');
  assert.deepEqual({ ...meta.inject() }, {});
  assert.equal(typeof component, 'function');
  assert.equal(component.name, 'DecklistSettingsPage');
});

test('client source enforces zero external deps, /api/dsh-decklist, and write-intent CSRF header', () => {
  const source = readClientSource();

  // Only require('react') is permitted; no ESM imports.
  assert.equal(/\bimport\s+/.test(source), false, 'client bundle must not use ESM import statements');
  const requireCalls = [...source.matchAll(/\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g)].map((m) => m[2]);
  assert.deepEqual(requireCalls, ['react']);

  // Uses /api/dsh-decklist API prefix and all expected routes.
  assert.match(source, /['"]\/api\/dsh-decklist['"]/);
  for (const endpoint of [
    '/overview',
    '/snapshots',
    '/decks',
    '/switch',
    '/export',
    '/plan',
    '/apply',
    '/uninstall',
    '/rollback',
  ]) {
    assert.ok(source.includes(endpoint), `expected client to reference endpoint ${endpoint}`);
  }

  // Write headers contain exact CSRF intent header.
  assert.match(source, /['"]X-DSH-Decklist-Intent['"]\s*:\s*['"]write['"]/);
  assert.match(source, /['"]Content-Type['"]\s*:\s*['"]application\/json['"]/);

  // Every POST fetch call must pass WRITE_HEADERS, and every mutation endpoint goes through postJson.
  const postMatches = [...source.matchAll(/method\s*:\s*['"]POST['"][\s\S]{0,120}/g)];
  assert.ok(postMatches.length >= 1, 'expected POST fetch helper using WRITE_HEADERS');
  for (const match of postMatches) {
    assert.match(match[0], /headers\s*:\s*WRITE_HEADERS/, `POST call missing WRITE_HEADERS: ${match[0]}`);
  }
  for (const ep of ['/decks', '/switch', '/export', '/plan', '/apply', '/uninstall', '/rollback']) {
    assert.match(source, new RegExp(`postJson\\s*\\(\\s*['"]${ep}['"]`), `expected postJson call for ${ep}`);
  }
});

test('DecklistSettingsPage renders header, tabs, and loaded views cleanly across all 3 tabs', async () => {
  const fetchCalls = [];
  const sampleOverview = {
    ok: true,
    dshHome: '/mock/.dsh',
    profiles: ['desktop', 'coding'],
    defaultProfile: 'desktop',
    profile: 'desktop',
    cliAvailable: false,
    plugins: [
      {
        name: '@deepseek-ai/dsh-core',
        bareName: 'dsh-core',
        versionSpec: '^0.3.0',
        installedVersion: '0.3.0',
        official: true,
        isSelf: false,
        inBundles: true,
        cordisIds: ['dsh-core'],
        patchDisabled: false,
        effectiveEnabled: true,
        isLocalSpec: false,
        exists: true,
        keywords: [],
        description: 'Official core',
      },
      {
        name: '@qingfeng155/dsh-decklist',
        bareName: 'dsh-decklist',
        versionSpec: '^0.1.0',
        installedVersion: '0.1.0',
        official: false,
        isSelf: true,
        inBundles: true,
        cordisIds: ['dsh-decklist'],
        patchDisabled: false,
        effectiveEnabled: true,
        isLocalSpec: false,
        exists: true,
        keywords: [],
        description: 'Self plugin',
      },
      {
        name: '@qingfeng155/dsh-checkup',
        bareName: 'dsh-checkup',
        versionSpec: '^0.4.0',
        installedVersion: '0.4.0',
        official: false,
        isSelf: false,
        inBundles: true,
        cordisIds: ['dsh-checkup'],
        patchDisabled: false,
        effectiveEnabled: true,
        isLocalSpec: false,
        exists: true,
        keywords: ['checkup'],
        description: 'Health checkup plugin',
      },
    ],
    state: {
      version: 1,
      activeDeckId: 'daily',
      pinned: ['@qingfeng155/dsh-checkup'],
      decks: [
        {
          id: 'daily',
          name: '日常开发',
          description: 'Everyday setup',
          plugins: ['@qingfeng155/dsh-checkup'],
          tags: ['dev'],
        },
      ],
      appliedDecks: {
        'sister-safety-demo': {
          packages: ['@qingfeng155/dsh-checkup'],
          installedPackages: ['@qingfeng155/dsh-checkup'],
          enabledPackages: [],
          seededConfigIds: [],
          seededConfigOwners: {},
          appliedAt: '2026-12-25T10:00:00.000Z',
          sourceType: 'json',
          snapshotId: 'snap-1',
        },
      },
    },
    presets: [
      { id: 'core-only', kind: 'dynamic-scene', name: 'Core Only', description: 'Core only', plugins: [] },
      {
        id: 'all-installed',
        kind: 'dynamic-scene',
        name: 'All Installed',
        description: 'All installed',
        plugins: ['@qingfeng155/dsh-checkup'],
      },
      {
        id: 'coding-auto',
        kind: 'dynamic-scene',
        name: 'Coding Auto',
        description: 'Coding auto',
        plugins: ['@qingfeng155/dsh-checkup'],
      },
      {
        id: 'sister-safety-demo',
        kind: 'static-decklist',
        name: 'Sister Safety Demo',
        description: 'Demo',
        decklist: {
          schemaVersion: 1,
          id: 'sister-safety-demo',
          name: 'Sister Safety Demo',
          plugins: [{ package: '@qingfeng155/dsh-checkup', version: '^0.4.0', cordisId: 'dsh-checkup' }],
        },
      },
    ],
  };

  const sampleSnapshots = {
    ok: true,
    profile: 'desktop',
    snapshots: [
      {
        id: '20261225T100000000Z-abcd1234',
        action: 'switch-deck',
        summary: 'Switched profile "desktop" to "daily"',
        deckId: 'daily',
        profile: 'desktop',
        createdAt: '2026-12-25T10:00:00.000Z',
        files: { 'package.json': true, 'cordis.patch.yml': true, 'state.json': true },
      },
    ],
  };

  const mockReact = createMockReact();
  const { registered } = loadClientModule({
    mockReact,
    fetchImpl: async (url, init = {}) => {
      fetchCalls.push({ url, init });
      if (String(url).includes('/overview')) {
        return { ok: true, status: 200, json: async () => sampleOverview };
      }
      if (String(url).includes('/snapshots')) {
        return { ok: true, status: 200, json: async () => sampleSnapshots };
      }
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    },
  });

  const DecklistSettingsPage = registered[0].component;

  // Initial synchronous render before effects fire
  const initialTree = mockReact.render(DecklistSettingsPage);
  assert.ok(initialTree && typeof initialTree === 'object');
  const initialText = extractText(initialTree);
  assert.match(initialText, /DSH Decklist/);
  assert.match(initialText, /我的卡组/);
  assert.match(initialText, /导入与抄作业/);
  assert.match(initialText, /快照回滚/);

  // Flush effects to load overview & snapshots
  await mockReact.flushEffects();
  assert.ok(fetchCalls.some((c) => String(c.url).startsWith('/api/dsh-decklist/overview')));
  assert.ok(fetchCalls.some((c) => String(c.url).startsWith('/api/dsh-decklist/snapshots')));

  // Tab 1 (Decks) after data load
  const decksTree = mockReact.render(DecklistSettingsPage);
  const decksText = extractText(decksTree);
  assert.match(decksText, /日常开发/);
  assert.match(decksText, /@qingfeng155\/dsh-checkup/);
  assert.match(decksText, /内置起步模板/);
  assert.match(decksText, /快照回滚 \(1\)/);

  // Trigger a POST mutation ("一键热切") and verify runtime CSRF write-intent header + body shape.
  const switchBtn = collectNodes(
    decksTree,
    (n) => n.type === 'button' && extractText(n).includes('一键热切')
  )[0];
  assert.ok(switchBtn, 'Hot-switch button should exist on deck card');
  switchBtn.props.onClick();
  await new Promise((resolve) => setTimeout(resolve, 10));
  const switchCall = fetchCalls.find((c) => String(c.url) === '/api/dsh-decklist/switch');
  assert.ok(switchCall, 'expected POST /api/dsh-decklist/switch');
  assert.equal(switchCall.init.method, 'POST');
  assert.equal(switchCall.init.headers['X-DSH-Decklist-Intent'], 'write');
  assert.equal(switchCall.init.headers['Content-Type'], 'application/json');
  assert.deepEqual(JSON.parse(switchCall.init.body), {
    profile: 'desktop',
    deckId: 'daily',
    allowBundleEdit: false,
  });

  // Switch to Tab 2 (Import & Plan)
  const importTabBtn = collectNodes(
    decksTree,
    (n) => n.type === 'button' && extractText(n).includes('导入与抄作业')
  )[0];
  assert.ok(importTabBtn, 'Import tab button should exist');
  importTabBtn.props.onClick();

  const importTree = mockReact.render(DecklistSettingsPage);
  const importText = extractText(importTree);
  assert.match(importText, /预演 Plan/);
  assert.match(importText, /套用后切为当前独占卡组/);
  assert.match(importText, /sister-safety-demo/);
  assert.match(importText, /整组卸载/);

  // Switch to Tab 3 (Snapshots & Rollback)
  const snapTabBtn = collectNodes(
    importTree,
    (n) => n.type === 'button' && extractText(n).includes('快照回滚')
  )[0];
  assert.ok(snapTabBtn, 'Snapshots tab button should exist');
  snapTabBtn.props.onClick();

  const snapTree = mockReact.render(DecklistSettingsPage);
  const snapText = extractText(snapTree);
  assert.match(snapText, /20261225T100000000Z-abcd1234/);
  assert.match(snapText, /一键回滚/);
  assert.match(snapText, /npx @qingfeng155\/dsh-decklist snapshots --profile desktop/);
});

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeProfileOverview(profile, deckName) {
  return {
    ok: true,
    dshHome: '/mock/.dsh',
    profiles: ['desktop', 'coding', 'sandbox', 'broken'],
    defaultProfile: 'desktop',
    profile,
    cliAvailable: true,
    plugins: [],
    state: {
      version: 1,
      activeDeckId: null,
      pinned: [],
      decks: [{ id: `${profile}-deck`, name: deckName, description: '', plugins: [], tags: [] }],
      appliedDecks: {},
    },
    presets: [],
  };
}

function makeJsonResponse(payload, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

test('profile switch clears stale snapshots, discards out-of-order responses, awaits snapshots for loading, and surfaces snapshot errors', async () => {
  const codingOverview = createDeferred();
  const brokenSnapshots = createDeferred();
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));

  const mockReact = createMockReact();
  const { registered } = loadClientModule({
    mockReact,
    fetchImpl: (url) => {
      const u = String(url);
      if (u === '/api/dsh-decklist/overview' || u === '/api/dsh-decklist/overview?profile=desktop') {
        return Promise.resolve(makeJsonResponse(makeProfileOverview('desktop', 'Desktop Deck')));
      }
      if (u === '/api/dsh-decklist/snapshots?profile=desktop') {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            profile: 'desktop',
            snapshots: [
              { id: 'snap-desktop-1', action: 'switch-deck', summary: 'Desktop snap', createdAt: '2026-12-25T10:00:00.000Z', files: {} },
            ],
          })
        );
      }
      if (u === '/api/dsh-decklist/overview?profile=coding') {
        return codingOverview.promise;
      }
      if (u === '/api/dsh-decklist/snapshots?profile=coding') {
        return Promise.resolve(makeJsonResponse({ ok: false, error: 'coding snap failure' }, 500));
      }
      if (u === '/api/dsh-decklist/overview?profile=sandbox') {
        return Promise.resolve(makeJsonResponse(makeProfileOverview('sandbox', 'Sandbox Deck')));
      }
      if (u === '/api/dsh-decklist/snapshots?profile=sandbox') {
        return Promise.resolve(
          makeJsonResponse({
            ok: true,
            profile: 'sandbox',
            snapshots: [
              { id: 'snap-sandbox-1', action: 'switch-deck', summary: 'Sandbox snap', createdAt: '2026-12-25T11:00:00.000Z', files: {} },
            ],
          })
        );
      }
      if (u === '/api/dsh-decklist/overview?profile=broken') {
        return Promise.resolve(makeJsonResponse(makeProfileOverview('broken', 'Broken Deck')));
      }
      if (u === '/api/dsh-decklist/snapshots?profile=broken') {
        return brokenSnapshots.promise;
      }
      return Promise.reject(new Error(`Unexpected URL: ${u}`));
    },
  });

  const DecklistSettingsPage = registered[0].component;
  mockReact.render(DecklistSettingsPage);
  await mockReact.flushEffects();

  // Confirm initial desktop overview & snapshot are rendered.
  let tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /Desktop Deck/);
  assert.match(extractText(tree), /快照回滚 \(1\)/);

  const selectProfile = (currentTree, nextProfile) => {
    const select = collectNodes(currentTree, (n) => n.type === 'select')[0];
    assert.ok(select, 'Profile selector should exist');
    select.props.onChange({ target: { value: nextProfile } });
  };

  // Switch to coding (slow overview) -> stale desktop snapshots must clear immediately.
  selectProfile(tree, 'coding');
  tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /快照回滚 \(0\)/);
  assert.match(extractText(tree), /刷新中\.\.\./);

  // Rapidly switch to sandbox (fast overview & snapshots).
  selectProfile(tree, 'sandbox');
  await tick();
  tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /Sandbox Deck/);
  assert.match(extractText(tree), /快照回滚 \(1\)/);
  assert.doesNotMatch(extractText(tree), /刷新中\.\.\./);

  // Resolve stale coding overview late -> must be discarded without clobbering sandbox or showing error.
  codingOverview.resolve(makeJsonResponse(makeProfileOverview('coding', 'Coding Deck')));
  await tick();
  tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /Sandbox Deck/);
  assert.doesNotMatch(extractText(tree), /Coding Deck/);
  assert.doesNotMatch(extractText(tree), /coding snap failure/);
  assert.match(extractText(tree), /快照回滚 \(1\)/);

  // Switch to broken: overview resolves first while snapshots are still pending -> loading stays true.
  selectProfile(tree, 'broken');
  await tick();
  tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /Broken Deck/);
  assert.match(extractText(tree), /快照回滚 \(0\)/);
  assert.match(extractText(tree), /刷新中\.\.\./);

  // Fail snapshots with HTTP 500 -> clears loading, keeps snapshots empty, surfaces error banner.
  brokenSnapshots.resolve(makeJsonResponse({ ok: false, error: 'disk error' }, 500));
  await tick();
  tree = mockReact.render(DecklistSettingsPage);
  assert.doesNotMatch(extractText(tree), /刷新中\.\.\./);
  assert.match(extractText(tree), /快照回滚 \(0\)/);
  assert.match(extractText(tree), /加载快照列表失败：disk error/);
});

test('plan and apply includes already_installed packages in selectedPackages while preserving subset selection', async () => {
  const fetchCalls = [];
  const tick = () => new Promise((resolve) => setTimeout(resolve, 10));
  const decklistJson = JSON.stringify({
    schemaVersion: 1,
    id: 'team-pack',
    name: 'Team Pack',
    plugins: [
      { package: '@qingfeng155/dsh-already', version: '^1.0.0' },
      { package: '@qingfeng155/dsh-enable', version: '^1.0.0' },
      { package: '@qingfeng155/dsh-install', version: '^1.0.0' },
      { package: '@qingfeng155/dsh-diff', version: '^2.0.0' },
    ],
  });

  const mockReact = createMockReact();
  const { registered } = loadClientModule({
    mockReact,
    fetchImpl: async (url, init = {}) => {
      const u = String(url);
      fetchCalls.push({ url: u, init });
      if (u.startsWith('/api/dsh-decklist/overview')) {
        return makeJsonResponse(makeProfileOverview('desktop', 'Desktop Deck'));
      }
      if (u.startsWith('/api/dsh-decklist/snapshots')) {
        return makeJsonResponse({ ok: true, profile: 'desktop', snapshots: [] });
      }
      if (u === '/api/dsh-decklist/plan') {
        return makeJsonResponse({
          ok: true,
          plan: {
            sourceType: 'json',
            decklist: { id: 'team-pack', name: 'Team Pack' },
            summary: {
              total: 4,
              alreadyInstalled: 1,
              toEnable: 1,
              toInstall: 1,
              versionDiff: 1,
              conflictCount: 0,
            },
            conflicts: [],
            items: {
              already_installed: [
                { package: '@qingfeng155/dsh-already', installedVersion: '1.0.0' },
              ],
              to_enable: [
                { package: '@qingfeng155/dsh-enable', installedVersion: '1.0.0', inBundles: true },
              ],
              to_install: [
                { package: '@qingfeng155/dsh-install', version: '^1.0.0', optional: false },
              ],
              version_diff: [
                {
                  package: '@qingfeng155/dsh-diff',
                  installedVersion: '1.5.0',
                  requestedVersion: '^2.0.0',
                },
              ],
              config_to_seed: [],
              config_skipped_existing: [],
              skipped_unsafe: [],
            },
          },
        });
      }
      if (u === '/api/dsh-decklist/apply') {
        return makeJsonResponse({
          ok: true,
          result: { summary: 'Applied team-pack', snapshotId: 'snap-apply-1', restartRequired: false },
        });
      }
      throw new Error(`Unexpected URL: ${u}`);
    },
  });

  const DecklistSettingsPage = registered[0].component;
  mockReact.render(DecklistSettingsPage);
  await mockReact.flushEffects();

  // Open Import & Plan tab
  let tree = mockReact.render(DecklistSettingsPage);
  const importTabBtn = collectNodes(
    tree,
    (n) => n.type === 'button' && extractText(n).includes('导入与抄作业')
  )[0];
  assert.ok(importTabBtn, 'Import tab button should exist');
  importTabBtn.props.onClick();

  // Paste decklist JSON and run "预演 Plan"
  tree = mockReact.render(DecklistSettingsPage);
  const textarea = collectNodes(tree, (n) => n.type === 'textarea')[0];
  assert.ok(textarea, 'Import textarea should exist');
  textarea.props.onChange({ target: { value: decklistJson } });

  tree = mockReact.render(DecklistSettingsPage);
  const planBtn = collectNodes(
    tree,
    (n) => n.type === 'button' && extractText(n).includes('预演 Plan')
  )[0];
  assert.ok(planBtn, 'Plan button should exist');
  planBtn.props.onClick();
  await tick();

  tree = mockReact.render(DecklistSettingsPage);
  assert.match(extractText(tree), /@qingfeng155\/dsh-already/);

  // Uncheck the to_install package to verify subset selection stays respected
  const installLabel = collectNodes(
    tree,
    (n) => n.type === 'label' && extractText(n).includes('@qingfeng155/dsh-install')
  )[0];
  assert.ok(installLabel, 'to_install label should exist');
  const installCheckbox = collectNodes(
    installLabel,
    (n) => n.type === 'input' && n.props.type === 'checkbox'
  )[0];
  assert.ok(installCheckbox, 'to_install checkbox should exist');
  installCheckbox.props.onChange({ target: { checked: false } });

  // Enable switchAfterApply ("套用后切为当前独占卡组")
  tree = mockReact.render(DecklistSettingsPage);
  const switchLabel = collectNodes(
    tree,
    (n) => n.type === 'label' && extractText(n).includes('套用后切为当前独占卡组')
  )[0];
  assert.ok(switchLabel, 'switchAfterApply label should exist');
  const switchCheckbox = collectNodes(
    switchLabel,
    (n) => n.type === 'input' && n.props.type === 'checkbox'
  )[0];
  assert.ok(switchCheckbox, 'switchAfterApply checkbox should exist');
  switchCheckbox.props.onChange({ target: { checked: true } });

  // Click "快照并安全套用"
  tree = mockReact.render(DecklistSettingsPage);
  const applyBtn = collectNodes(
    tree,
    (n) => n.type === 'button' && extractText(n).includes('快照并安全套用')
  )[0];
  assert.ok(applyBtn, 'Apply button should exist');
  applyBtn.props.onClick();
  await tick();

  const applyCall = fetchCalls.find((c) => c.url === '/api/dsh-decklist/apply');
  assert.ok(applyCall, 'expected POST /api/dsh-decklist/apply');
  assert.equal(applyCall.init.method, 'POST');
  assert.equal(applyCall.init.headers['X-DSH-Decklist-Intent'], 'write');
  const body = JSON.parse(applyCall.init.body);
  assert.equal(body.profile, 'desktop');
  assert.equal(body.switchAfterApply, true);
  assert.deepEqual(
    body.selectedPackages.sort(),
    [
      '@qingfeng155/dsh-already',
      '@qingfeng155/dsh-diff',
      '@qingfeng155/dsh-enable',
    ].sort()
  );
  assert.equal(body.selectedPackages.includes('@qingfeng155/dsh-install'), false);
});
