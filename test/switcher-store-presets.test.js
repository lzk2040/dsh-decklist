import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProfileContext } from '../src/core/dsh-env.js';
import { listSnapshots } from '../src/core/snapshot.js';
import { validateDecklist } from '../src/core/schema.js';
import {
  getStatePath,
  createEmptyState,
  loadState,
  saveState,
  upsertLocalDeck,
  deleteLocalDeck,
  setPinnedPackages,
} from '../src/core/store.js';
import { getBuiltInPresets } from '../src/core/presets.js';
import { switchDeck } from '../src/core/switcher.js';

function makeTempDir(t, prefix = 'dsh-decklist-t4-') {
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

function installMockPlugin(profileDir, pkgName, { version = '1.0.0', cordisId = null, keywords = [] } = {}) {
  const pluginDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
  const pkgJson = { name: pkgName, version };
  if (keywords.length > 0) {
    pkgJson.keywords = keywords;
  }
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

function countEntryIdOccurrences(content, targetId) {
  const clean = content.charCodeAt(0) === 0xfeff ? content.slice(1) : content;
  const lines = clean.replace(/\r\n/g, '\n').split('\n');
  let count = 0;
  let inConfig = false;
  let configIndent = -1;
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    if (inConfig) {
      if (indent > configIndent) continue;
      inConfig = false;
    }
    if (/^config\s*:/.test(trimmed)) {
      inConfig = true;
      configIndent = indent;
      continue;
    }
    const m = /^-\s+id\s*:\s*['"]?([^'"#\s]+)['"]?\s*(?:#.*)?$/.exec(trimmed);
    if (m && m[1] === targetId) {
      count++;
    }
  }
  return count;
}

function setupReviewFocus5Profile(dshHome, profileName = 'desktop') {
  const profileDir = path.join(dshHome, 'profiles', profileName);
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');

  const pkg = {
    name: `dsh-profile-${profileName}`,
    version: '1.0.0',
    dependencies: {
      '@deepseek-ai/core': '0.3.0',
      '@qingfeng155/dsh-decklist': '0.1.0',
      'pinned-pkg': '1.0.0',
      'existing-user-pkg': '1.0.0',
      'target-pkg': '1.0.0',
      'bundle-only-pkg': '1.0.0',
      'bundle-only-disable-pkg': '1.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/core',
          '@qingfeng155/dsh-decklist',
          'pinned-pkg',
          'existing-user-pkg',
          'target-pkg',
          'bundle-only-disable-pkg',
        ],
      },
    },
  };
  writeJson(pkgPath, pkg);

  installMockPlugin(profileDir, '@deepseek-ai/core', { cordisId: 'dsh-core' });
  installMockPlugin(profileDir, '@qingfeng155/dsh-decklist', { cordisId: 'dsh-decklist' });
  installMockPlugin(profileDir, 'pinned-pkg', { cordisId: 'pinned-pkg' });
  installMockPlugin(profileDir, 'existing-user-pkg', { cordisId: 'existing-user-pkg' });
  installMockPlugin(profileDir, 'target-pkg', { cordisId: 'target-pkg' });
  // No cordis.patch.yml for bundle-only plugins
  installMockPlugin(profileDir, 'bundle-only-pkg', { cordisId: null });
  installMockPlugin(profileDir, 'bundle-only-disable-pkg', { cordisId: null });

  const initialPatch = [
    '# User header comment - must survive',
    '- insert:',
    '  # User note on existing-user-pkg',
    '  - id: existing-user-pkg',
    '    name: "existing-user-pkg"',
    '    disabled: false # user enabled',
    '    config:',
    '      customFlag: keep-me',
    '      retries: 3',
    '  # Target package starts disabled',
    '  - id: target-pkg',
    '    name: "target-pkg"',
    '    disabled: true',
    '# User footer comment - must survive',
    '',
  ].join('\n');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(patchPath, initialPatch, 'utf8');

  let state = createEmptyState();
  state = setPinnedPackages(state, ['pinned-pkg']);
  state = upsertLocalDeck(state, {
    id: 'coding',
    name: 'Coding',
    description: 'Focused coding deck',
    plugins: ['target-pkg', 'bundle-only-pkg'],
    tags: ['coding'],
  });
  saveState(dshHome, profileName, state);

  return { profileDir, pkgPath, patchPath, initialPatch };
}

test('store: empty state, path layout, atomic save/load, and immutable CRUD helpers', (t) => {
  const dshHome = makeTempDir(t);
  const statePath = getStatePath(dshHome, 'desktop');
  assert.equal(statePath, path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json'));

  const initial = loadState(dshHome, 'desktop');
  assert.deepEqual(initial, {
    version: 1,
    activeDeckId: null,
    pinned: [],
    decks: [],
    appliedDecks: {},
  });

  // Invalid/corrupted JSON falls back cleanly to empty state
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(statePath, '{not valid json', 'utf8');
  assert.deepEqual(loadState(dshHome, 'desktop'), createEmptyState());

  // upsertLocalDeck inserts and updates without mutating input
  const withDeck = upsertLocalDeck(initial, {
    id: 'coding',
    name: 'Coding',
    description: 'Dev tools',
    plugins: ['pkg-a', 'pkg-b', 'pkg-a'],
    tags: ['dev', 'dev'],
  });
  assert.equal(initial.decks.length, 0);
  assert.equal(withDeck.decks.length, 1);
  assert.deepEqual(withDeck.decks[0], {
    id: 'coding',
    name: 'Coding',
    description: 'Dev tools',
    plugins: ['pkg-a', 'pkg-b'],
    tags: ['dev'],
  });

  const updated = upsertLocalDeck(withDeck, {
    id: 'coding',
    name: 'Coding v2',
    plugins: ['pkg-c'],
  });
  assert.equal(updated.decks.length, 1);
  assert.equal(updated.decks[0].name, 'Coding v2');
  assert.deepEqual(updated.decks[0].plugins, ['pkg-c']);
  assert.equal(updated.decks[0].description, '');
  assert.deepEqual(updated.decks[0].tags, []);

  // setPinnedPackages deduplicates and trims without mutating input
  const pinnedState = setPinnedPackages(updated, ['  pinned-a ', 'pinned-b', 'pinned-a', '']);
  assert.deepEqual(updated.pinned, []);
  assert.deepEqual(pinnedState.pinned, ['pinned-a', 'pinned-b']);

  const withActive = {
    ...pinnedState,
    activeDeckId: 'coding',
    appliedDecks: { 'demo-deck': { appliedAt: '2026-12-26T00:00:00.000Z' } },
  };
  saveState(dshHome, 'desktop', withActive);

  // Confirm no leftover .tmp files
  const dirEntries = fs.readdirSync(path.dirname(statePath));
  assert.deepEqual(dirEntries, ['state.json']);

  const reloaded = loadState(dshHome, 'desktop');
  assert.deepEqual(reloaded, withActive);

  // deleteLocalDeck clears activeDeckId when active deck is removed
  const afterDelete = deleteLocalDeck(reloaded, 'coding');
  assert.equal(reloaded.decks.length, 1);
  assert.equal(afterDelete.decks.length, 0);
  assert.equal(afterDelete.activeDeckId, null);

  // Deleting non-matching deck preserves activeDeckId
  const keepActive = deleteLocalDeck(reloaded, 'other');
  assert.equal(keepActive.decks.length, 1);
  assert.equal(keepActive.activeDeckId, 'coding');
});

test('presets: provides 4 safe built-in templates with zero third-party endorsement', (t) => {
  const dshHome = makeTempDir(t);
  const profileDir = path.join(dshHome, 'profiles', 'desktop');

  writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    version: '1.0.0',
    dependencies: {
      '@deepseek-ai/core-debug': '0.3.0',
      '@qingfeng155/dsh-decklist': '0.1.0',
      'my-git-helper': '1.0.0',
      'theme-sparkle': '1.0.0',
      'quiet-util': '1.0.0',
      'eslint-bridge': '1.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/core-debug',
          '@qingfeng155/dsh-decklist',
          'my-git-helper',
          'theme-sparkle',
          'quiet-util',
          'eslint-bridge',
        ],
      },
    },
  });

  installMockPlugin(profileDir, '@deepseek-ai/core-debug', { cordisId: 'core-debug', keywords: ['debug'] });
  installMockPlugin(profileDir, '@qingfeng155/dsh-decklist', { cordisId: 'dsh-decklist', keywords: ['decklist'] });
  installMockPlugin(profileDir, 'my-git-helper', { cordisId: 'git-helper' });
  installMockPlugin(profileDir, 'theme-sparkle', { cordisId: 'theme-sparkle', keywords: ['ui', 'theme'] });
  installMockPlugin(profileDir, 'quiet-util', { cordisId: 'quiet-util', keywords: ['testing-utility'] });
  installMockPlugin(profileDir, 'eslint-bridge', { cordisId: 'eslint-bridge' });

  const ctx = loadProfileContext(dshHome, 'desktop');
  const presets = getBuiltInPresets(ctx);
  assert.equal(presets.length, 4);

  const byId = new Map(presets.map((p) => [p.id, p]));

  const coreOnly = byId.get('core-only');
  assert.ok(coreOnly);
  assert.equal(coreOnly.kind, 'dynamic-scene');
  assert.deepEqual(coreOnly.plugins, []);

  const allInstalled = byId.get('all-installed');
  assert.ok(allInstalled);
  assert.equal(allInstalled.kind, 'dynamic-scene');
  assert.equal(allInstalled.plugins.includes('@deepseek-ai/core-debug'), false);
  assert.deepEqual(
    [...allInstalled.plugins].sort(),
    ['@qingfeng155/dsh-decklist', 'eslint-bridge', 'my-git-helper', 'quiet-util', 'theme-sparkle']
  );

  const codingAuto = byId.get('coding-auto');
  assert.ok(codingAuto);
  assert.equal(codingAuto.kind, 'dynamic-scene');
  assert.equal(codingAuto.plugins.includes('@deepseek-ai/core-debug'), false);
  assert.deepEqual(
    [...codingAuto.plugins].sort(),
    ['eslint-bridge', 'my-git-helper', 'quiet-util']
  );

  const safetyDemo = byId.get('sister-safety-demo');
  assert.ok(safetyDemo);
  assert.equal(safetyDemo.kind, 'static-decklist');
  assert.ok(safetyDemo.decklist);
  const validation = validateDecklist(safetyDemo.decklist);
  assert.equal(validation.ok, true);
  assert.deepEqual(safetyDemo.decklist.plugins, [
    {
      package: '@qingfeng155/dsh-checkup',
      version: '^0.4.0',
      cordisId: 'dsh-checkup',
    },
  ]);
});

test('Review Focus #5: default switchDeck protects official/self/pinned, updates existing-user-pkg in-place, keeps package.json untouched, and reports bundle-only plugins', (t) => {
  const dshHome = makeTempDir(t);
  const { pkgPath, patchPath } = setupReviewFocus5Profile(dshHome, 'desktop');
  const pkgBytesBefore = fs.readFileSync(pkgPath);

  const res = switchDeck({ dshHome, profile: 'desktop', deckId: 'coding' });

  assert.equal(res.profile, 'desktop');
  assert.equal(res.deckId, 'coding');
  assert.equal(res.dryRun, false);
  assert.equal(res.changed, true);
  assert.equal(res.hmrHotApplied, true);
  assert.ok(typeof res.snapshotId === 'string' && res.snapshotId.length > 0);

  // Snapshot was created before write
  const snaps = listSnapshots(dshHome, 'desktop');
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].id, res.snapshotId);
  assert.equal(snaps[0].deckId, 'coding');

  // Official, self, and pinned packages are protected and never disabled
  assert.deepEqual(
    [...res.protectedSkipped].sort(),
    ['@deepseek-ai/core', '@qingfeng155/dsh-decklist', 'pinned-pkg']
  );
  assert.deepEqual(res.enabled, ['target-pkg']);
  assert.deepEqual(res.disabled, ['existing-user-pkg']);
  assert.deepEqual(
    [...res.requiresRestartBundleEdit].sort(),
    ['bundle-only-disable-pkg', 'bundle-only-pkg']
  );

  // package.json is byte-identical when allowBundleEdit is false (default)
  const pkgBytesAfter = fs.readFileSync(pkgPath);
  assert.deepEqual(pkgBytesAfter, pkgBytesBefore);

  // cordis.patch.yml updated existing-user-pkg and target-pkg in-place with zero duplicates
  const patchAfter = fs.readFileSync(patchPath, 'utf8');
  assert.equal(countEntryIdOccurrences(patchAfter, 'existing-user-pkg'), 1);
  assert.equal(countEntryIdOccurrences(patchAfter, 'target-pkg'), 1);
  assert.equal(countEntryIdOccurrences(patchAfter, 'dsh-core'), 0);
  assert.equal(countEntryIdOccurrences(patchAfter, 'dsh-decklist'), 0);
  assert.equal(countEntryIdOccurrences(patchAfter, 'pinned-pkg'), 0);

  assert.match(patchAfter, /# User header comment - must survive/);
  assert.match(patchAfter, /# User note on existing-user-pkg/);
  assert.match(patchAfter, /customFlag: keep-me/);
  assert.match(patchAfter, /retries: 3/);
  assert.match(patchAfter, /# User footer comment - must survive/);
  assert.match(patchAfter, /disabled: true # user enabled/);
  assert.match(patchAfter, /- id: target-pkg\n    name: "target-pkg"\n    disabled: false/);

  // State activeDeckId updated
  const stateAfter = loadState(dshHome, 'desktop');
  assert.equal(stateAfter.activeDeckId, 'coding');

  // Repeating the same switch with allowBundleEdit: false is a no-op (no new snapshot)
  const second = switchDeck({ dshHome, profile: 'desktop', deckId: 'coding' });
  assert.equal(second.changed, false);
  assert.equal(second.snapshotId, null);
  assert.deepEqual(second.enabled, []);
  assert.deepEqual(second.disabled, []);
  assert.deepEqual(
    [...second.requiresRestartBundleEdit].sort(),
    ['bundle-only-disable-pkg', 'bundle-only-pkg']
  );
  assert.equal(listSnapshots(dshHome, 'desktop').length, 1);
});

test('Review Focus #5: switchDeck with allowBundleEdit: true mutates dsh.profile.bundles and sets hmrHotApplied: false', (t) => {
  const dshHome = makeTempDir(t);
  const { pkgPath } = setupReviewFocus5Profile(dshHome, 'desktop');

  const res = switchDeck({
    dshHome,
    profile: 'desktop',
    deckId: 'coding',
    allowBundleEdit: true,
  });

  assert.equal(res.changed, true);
  assert.equal(res.hmrHotApplied, false);
  assert.ok(res.snapshotId);
  assert.deepEqual([...res.enabled].sort(), ['bundle-only-pkg', 'target-pkg']);
  assert.deepEqual([...res.disabled].sort(), ['bundle-only-disable-pkg', 'existing-user-pkg']);
  assert.deepEqual(
    [...res.requiresRestartBundleEdit].sort(),
    ['bundle-only-disable-pkg', 'bundle-only-pkg']
  );

  const pkgAfter = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const bundles = pkgAfter.dsh.profile.bundles;
  assert.equal(bundles.includes('bundle-only-pkg'), true);
  assert.equal(bundles.includes('bundle-only-disable-pkg'), false);
  assert.equal(bundles.includes('@deepseek-ai/core'), true);
  assert.equal(bundles.includes('@qingfeng155/dsh-decklist'), true);
  assert.equal(bundles.includes('pinned-pkg'), true);

  // Also ensure backup in snapshot kept original bundles
  const snaps = listSnapshots(dshHome, 'desktop');
  assert.equal(snaps.length, 1);
  const backupPkg = JSON.parse(
    fs.readFileSync(
      path.join(dshHome, 'decklist', 'profiles', 'desktop', 'snapshots', snaps[0].id, 'package.json'),
      'utf8'
    )
  );
  assert.equal(backupPkg.dsh.profile.bundles.includes('bundle-only-pkg'), false);
  assert.equal(backupPkg.dsh.profile.bundles.includes('bundle-only-disable-pkg'), true);
});

test('switchDeck: dryRun leaves disk untouched, supports dynamic presets and explicit plugins[]', (t) => {
  const dshHome = makeTempDir(t);
  const { pkgPath, patchPath } = setupReviewFocus5Profile(dshHome, 'desktop');
  const statePath = getStatePath(dshHome, 'desktop');

  const pkgBefore = fs.readFileSync(pkgPath);
  const patchBefore = fs.readFileSync(patchPath);
  const stateBefore = fs.readFileSync(statePath);

  const dryRes = switchDeck({ dshHome, profile: 'desktop', deckId: 'core-only', dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.changed, true);
  assert.equal(dryRes.snapshotId, null);
  assert.equal(dryRes.hmrHotApplied, false);
  assert.deepEqual(
    [...dryRes.protectedSkipped].sort(),
    ['@deepseek-ai/core', '@qingfeng155/dsh-decklist', 'pinned-pkg']
  );
  assert.deepEqual(dryRes.disabled, ['existing-user-pkg']);
  assert.deepEqual(dryRes.requiresRestartBundleEdit, ['bundle-only-disable-pkg']);

  assert.deepEqual(fs.readFileSync(pkgPath), pkgBefore);
  assert.deepEqual(fs.readFileSync(patchPath), patchBefore);
  assert.deepEqual(fs.readFileSync(statePath), stateBefore);
  assert.equal(listSnapshots(dshHome, 'desktop').length, 0);

  // Explicit plugins[] list enables target-pkg and disables existing-user-pkg
  const explicitRes = switchDeck({
    dshHome,
    profile: 'desktop',
    plugins: ['target-pkg'],
  });
  assert.equal(explicitRes.deckId, null);
  assert.equal(explicitRes.changed, true);
  assert.deepEqual(explicitRes.enabled, ['target-pkg']);
  assert.deepEqual(explicitRes.disabled, ['existing-user-pkg']);

  // Built-in dynamic preset all-installed re-enables existing-user-pkg and target-pkg
  const allRes = switchDeck({ dshHome, profile: 'desktop', deckId: 'all-installed' });
  assert.equal(allRes.changed, true);
  assert.deepEqual(allRes.enabled, ['existing-user-pkg']);
  assert.deepEqual(allRes.disabled, []);
  assert.deepEqual(allRes.requiresRestartBundleEdit, ['bundle-only-pkg']);

  // Unknown deck throws
  assert.throws(
    () => switchDeck({ dshHome, profile: 'desktop', deckId: 'does-not-exist' }),
    /Unknown deck/i
  );

  // Static decklist ID cannot be switched directly without import
  assert.throws(
    () => switchDeck({ dshHome, profile: 'desktop', deckId: 'sister-safety-demo' }),
    /Unknown deck/i
  );
});

test('switchDeck: writes new managed block when cordis.patch.yml does not exist yet', (t) => {
  const dshHome = makeTempDir(t);
  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    version: '1.0.0',
    dependencies: {
      '@deepseek-ai/core': '0.3.0',
      'alpha-pkg': '1.0.0',
    },
    dsh: {
      profile: {
        bundles: ['@deepseek-ai/core', 'alpha-pkg'],
      },
    },
  });
  installMockPlugin(profileDir, '@deepseek-ai/core', { cordisId: 'dsh-core' });
  installMockPlugin(profileDir, 'alpha-pkg', { cordisId: 'alpha-pkg' });

  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  assert.equal(fs.existsSync(patchPath), false);

  const res = switchDeck({ dshHome, profile: 'desktop', deckId: 'core-only' });
  assert.equal(res.changed, true);
  assert.equal(res.hmrHotApplied, true);
  assert.deepEqual(res.disabled, ['alpha-pkg']);
  assert.deepEqual(res.protectedSkipped, ['@deepseek-ai/core']);
  assert.equal(fs.existsSync(patchPath), true);

  const content = fs.readFileSync(patchPath, 'utf8');
  assert.match(content, /# >>> dsh-decklist managed start/);
  assert.match(content, /- id: alpha-pkg/);
  assert.match(content, /disabled: true/);
  assert.match(content, /# <<< dsh-decklist managed end/);

  const snaps = listSnapshots(dshHome, 'desktop');
  assert.equal(snaps.length, 1);
  assert.equal(snaps[0].files['cordis.patch.yml'], false);
});

test('regression: colliding cordisId on third-party plugin never disables self or pinned plugins', (t) => {
  const dshHome = makeTempDir(t);
  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');

  writeJson(path.join(profileDir, 'package.json'), {
    name: 'dsh-profile-desktop',
    version: '1.0.0',
    dependencies: {
      '@qingfeng155/dsh-decklist': '0.1.0',
      'pinned-pkg': '1.0.0',
      'evil-self-collider': '1.0.0',
      'evil-pinned-collider': '1.0.0',
      'normal-pkg': '1.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@qingfeng155/dsh-decklist',
          'pinned-pkg',
          'evil-self-collider',
          'evil-pinned-collider',
          'normal-pkg',
        ],
      },
    },
  });

  installMockPlugin(profileDir, '@qingfeng155/dsh-decklist', { cordisId: 'dsh-decklist' });
  installMockPlugin(profileDir, 'pinned-pkg', { cordisId: 'pinned-id' });
  installMockPlugin(profileDir, 'evil-self-collider', { cordisId: 'dsh-decklist' });
  installMockPlugin(profileDir, 'evil-pinned-collider', { cordisId: 'pinned-id' });
  installMockPlugin(profileDir, 'normal-pkg', { cordisId: 'normal-id' });

  let state = createEmptyState();
  state = setPinnedPackages(state, ['pinned-pkg']);
  saveState(dshHome, 'desktop', state);

  const res = switchDeck({ dshHome, profile: 'desktop', deckId: 'core-only' });
  assert.equal(res.changed, true);
  assert.deepEqual(res.disabled, ['normal-pkg']);
  assert.deepEqual(
    [...res.protectedSkipped].sort(),
    ['@qingfeng155/dsh-decklist', 'evil-pinned-collider', 'evil-self-collider', 'pinned-pkg']
  );

  const patchAfter = fs.readFileSync(patchPath, 'utf8');
  assert.equal(countEntryIdOccurrences(patchAfter, 'dsh-decklist'), 0);
  assert.equal(countEntryIdOccurrences(patchAfter, 'pinned-id'), 0);
  assert.equal(countEntryIdOccurrences(patchAfter, 'normal-id'), 1);
  assert.match(patchAfter, /- id: normal-id\n\s+disabled: true/);
});

test('regression: switchDeck rejects path-traversal profile names before reading disk', (t) => {
  const dshHome = makeTempDir(t);
  const otherDir = path.join(dshHome, 'other');
  writeJson(path.join(otherDir, 'package.json'), {
    name: 'decoy',
    version: '1.0.0',
    dependencies: { 'secret-pkg': '1.0.0' },
    dsh: { profile: { bundles: ['secret-pkg'] } },
  });

  assert.throws(
    () => switchDeck({ dshHome, profile: '../other', deckId: 'core-only' }),
    /Invalid profile name/i
  );
  assert.equal(fs.existsSync(path.join(dshHome, 'decklist')), false);
});

