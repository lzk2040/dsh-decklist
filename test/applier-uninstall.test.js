import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadProfileContext } from '../src/core/dsh-env.js';
import { rollbackSnapshot, listSnapshots } from '../src/core/snapshot.js';
import { loadState, saveState, createEmptyState, setPinnedPackages, upsertLocalDeck } from '../src/core/store.js';
import { detectDshCli, applyDecklist, uninstallDeck } from '../src/core/applier.js';
import * as core from '../src/core/index.js';

function makeTempDir(t, prefix = 'dsh-decklist-t6-') {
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

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function installMockPlugin(
  profileDir,
  pkgName,
  { version = '1.0.0', cordisId = null, addToPackage = false, addToBundles = false } = {}
) {
  const pluginDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
  const pkgJson = { name: pkgName, version };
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

  if (addToPackage || addToBundles) {
    const profilePkgPath = path.join(profileDir, 'package.json');
    const profilePkg = readJson(profilePkgPath);
    if (addToPackage) {
      profilePkg.dependencies = profilePkg.dependencies || {};
      profilePkg.dependencies[pkgName] = version;
    }
    if (addToBundles) {
      profilePkg.dsh = profilePkg.dsh || {};
      profilePkg.dsh.profile = profilePkg.dsh.profile || {};
      profilePkg.dsh.profile.bundles = profilePkg.dsh.profile.bundles || [];
      if (!profilePkg.dsh.profile.bundles.includes(pkgName)) {
        profilePkg.dsh.profile.bundles.push(pkgName);
      }
    }
    writeJson(profilePkgPath, profilePkg);
  }
}

function createBaseProfile(dshHome, profileName = 'desktop', { pkg, patch } = {}) {
  const profileDir = path.join(dshHome, 'profiles', profileName);
  fs.mkdirSync(profileDir, { recursive: true });
  const defaultPkg = {
    name: `dsh-profile-${profileName}`,
    version: '1.0.0',
    dependencies: {
      '@deepseek-ai/core': '0.3.0',
      '@qingfeng155/dsh-decklist': '0.1.0',
      'existing-pkg': '1.0.0',
      'pinned-pkg': '1.0.0',
      'preinstalled-disabled': '1.0.0',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/core',
          '@qingfeng155/dsh-decklist',
          'existing-pkg',
          'pinned-pkg',
          'preinstalled-disabled',
        ],
      },
    },
  };
  writeJson(path.join(profileDir, 'package.json'), pkg ?? defaultPkg);
  const defaultPatch = [
    '# user profile patch',
    '- insert:',
    '  - id: existing-id',
    '    name: existing-pkg',
    '  - id: pinned-id',
    '    name: pinned-pkg',
    '  - id: predisabled-id',
    '    name: preinstalled-disabled',
    '    disabled: true',
    '',
  ].join('\n');
  fs.writeFileSync(path.join(profileDir, 'cordis.patch.yml'), patch ?? defaultPatch, 'utf8');

  installMockPlugin(profileDir, '@deepseek-ai/core', { version: '0.3.0', cordisId: 'dsh-core' });
  installMockPlugin(profileDir, '@qingfeng155/dsh-decklist', { version: '0.1.0', cordisId: 'dsh-decklist' });
  installMockPlugin(profileDir, 'existing-pkg', { version: '1.0.0', cordisId: 'existing-id' });
  installMockPlugin(profileDir, 'pinned-pkg', { version: '1.0.0', cordisId: 'pinned-id' });
  installMockPlugin(profileDir, 'preinstalled-disabled', { version: '1.0.0', cordisId: 'predisabled-id' });

  return profileDir;
}

function makeFakeCliRunner(profileDir, catalog) {
  const calls = [];
  const runner = async (command, args, options) => {
    calls.push({ command, args, options });
    assert.equal(options?.shell, false, 'CLI runner must always be called with shell: false');
    assert.ok(Array.isArray(args), 'CLI runner must receive argument array');

    const spec = args[args.length - 1];
    const atIdx = spec.lastIndexOf('@');
    const pkgName = atIdx > 0 ? spec.slice(0, atIdx) : spec;
    const requestedVer = atIdx > 0 ? spec.slice(atIdx + 1) : '1.0.0';
    const meta = catalog[pkgName];
    if (meta?.fail) {
      throw new Error(meta.fail);
    }
    const version = (meta?.version ?? requestedVer.replace(/^[~^]/, '')) || '1.0.0';
    installMockPlugin(profileDir, pkgName, {
      version,
      cordisId: meta && 'cordisId' in meta ? meta.cordisId : null,
      addToPackage: true,
      addToBundles: true,
    });
  };
  return { calls, runner };
}

test('detectDshCli prefers env.DSH_CLI, then PATH, then dsh-runtimes, else null', (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const envCliJs = path.join(tmp, 'custom-dsh.js');
  const binDir = path.join(tmp, 'bin');
  const runtimeBin = path.join(dshHome, 'dsh-runtimes', '0.3.0', 'bin', 'dsh.js');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.dirname(runtimeBin), { recursive: true });
  fs.writeFileSync(envCliJs, '// mock cli\n', 'utf8');
  fs.writeFileSync(runtimeBin, '// bundled runtime cli\n', 'utf8');

  const pathCliWin = path.join(binDir, 'dsh.cmd');
  const pathCliPosix = path.join(binDir, 'dsh');
  fs.writeFileSync(pathCliWin, '@echo off\r\n', 'utf8');
  fs.writeFileSync(pathCliPosix, '#!/bin/sh\n', 'utf8');

  // 1. env.DSH_CLI (.js wrapped with process.execPath)
  const fromEnv = detectDshCli({
    dshHome,
    env: { DSH_CLI: envCliJs, PATH: binDir },
    platform: 'win32',
  });
  assert.deepEqual(fromEnv, { command: process.execPath, prefixArgs: [envCliJs] });

  // 2. Missing env.DSH_CLI + unresolvable dsh.cmd shim on win32 falls through to dsh-runtimes JS entrypoint
  const fromUnresolvableCmd = detectDshCli({
    dshHome,
    env: { DSH_CLI: path.join(tmp, 'missing-dsh.exe'), PATH: binDir },
    platform: 'win32',
  });
  assert.deepEqual(fromUnresolvableCmd, { command: process.execPath, prefixArgs: [runtimeBin] });

  // 2b. Resolvable dsh.cmd shim on win32 unwraps to { command: process.execPath, prefixArgs: [jsEntry] }
  const shimJs = path.join(tmp, 'app', 'dsh.js');
  fs.mkdirSync(path.dirname(shimJs), { recursive: true });
  fs.writeFileSync(shimJs, '// shim target\n', 'utf8');
  fs.writeFileSync(pathCliWin, '@echo off\r\nnode "%~dp0\\..\\app\\dsh.js" %*\r\n', 'utf8');
  const fromResolvableCmd = detectDshCli({
    dshHome,
    env: { PATH: binDir },
    platform: 'win32',
  });
  assert.deepEqual(fromResolvableCmd, { command: process.execPath, prefixArgs: [shimJs] });

  // 2c. dsh.exe takes precedence over dsh.cmd on win32
  const pathCliWinExe = path.join(binDir, 'dsh.exe');
  fs.writeFileSync(pathCliWinExe, '', 'utf8');
  const fromPathWinExe = detectDshCli({
    dshHome,
    env: { PATH: binDir },
    platform: 'win32',
  });
  assert.deepEqual(fromPathWinExe, { command: pathCliWinExe, prefixArgs: [] });

  // 3. PATH on POSIX (only run with host temp dir when path contains no ":" delimiter)
  if (!binDir.includes(':')) {
    const fromPathPosix = detectDshCli({
      dshHome,
      env: { PATH: binDir },
      platform: 'linux',
    });
    assert.deepEqual(fromPathPosix, { command: pathCliPosix, prefixArgs: [] });
  }

  // 4. Empty PATH falls through to dsh-runtimes (and does not leak env.Path)
  const fromRuntime = detectDshCli({
    dshHome,
    env: { PATH: '', Path: binDir },
    platform: 'win32',
  });
  assert.deepEqual(fromRuntime, { command: process.execPath, prefixArgs: [runtimeBin] });

  // 5. Nothing available -> null
  const emptyHome = path.join(tmp, 'empty-dsh');
  fs.mkdirSync(emptyHome, { recursive: true });
  const none = detectDshCli({
    dshHome: emptyHome,
    env: { PATH: '' },
    platform: 'linux',
  });
  assert.equal(none, null);
});

test('applyDecklist dryRun previews without creating snapshots, running CLI, or mutating disk', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);
  const patchBefore = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  const pkgBefore = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  const { calls, runner } = makeFakeCliRunner(profileDir, {
    'new-pkg': { version: '1.2.0', cordisId: 'new-pkg-id' },
  });

  const result = await applyDecklist({
    dshHome,
    profile: 'desktop',
    dryRun: true,
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'dry-deck',
      name: 'Dry Deck',
      plugins: [
        { package: 'new-pkg', version: '1.2.0', cordisId: 'new-pkg-id', config: { mode: 'fast' } },
        { package: 'preinstalled-disabled', version: '1.0.0', cordisId: 'predisabled-id' },
      ],
    },
  });

  assert.equal(result.dryRun, true);
  assert.equal(result.changed, true);
  assert.equal(result.snapshotId, null);
  assert.equal(calls.length, 0);
  assert.equal(listSnapshots(dshHome, 'desktop').length, 0);
  assert.equal(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), patchBefore);
  assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), pkgBefore);
  assert.equal(fs.existsSync(path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json')), false);
});

test('applyDecklist falls back to manualCommands when CLI is unavailable or manualCommandsOnly is true', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);
  const prevPath = process.env.PATH;
  const prevDshCli = process.env.DSH_CLI;
  process.env.PATH = '';
  delete process.env.DSH_CLI;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevDshCli !== undefined) process.env.DSH_CLI = prevDshCli;
  });

  const result = await applyDecklist({
    dshHome,
    profile: 'desktop',
    source: {
      schemaVersion: 1,
      id: 'manual-deck',
      name: 'Manual Deck',
      plugins: [
        { package: 'missing-pkg', version: '2.3.4', cordisId: 'missing-id', config: { flag: true } },
        { package: 'preinstalled-disabled', version: '1.0.0', cordisId: 'predisabled-id' },
      ],
    },
  });

  assert.deepEqual(result.installed, []);
  assert.deepEqual(result.failedInstalls, []);
  assert.deepEqual(result.seededConfigs, []);
  assert.deepEqual(result.enabled, ['preinstalled-disabled']);
  assert.deepEqual(result.manualCommands, [
    'dsh plugin --profile desktop add missing-pkg@2.3.4',
  ]);
  assert.ok(result.snapshotId);
  assert.equal(result.restartRequired, false);

  const patchAfter = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  assert.equal(patchAfter.includes('missing-id'), false);
  const state = loadState(dshHome, 'desktop');
  assert.deepEqual(state.appliedDecks['manual-deck'].installedPackages, []);
  assert.deepEqual(state.appliedDecks['manual-deck'].enabledPackages, ['preinstalled-disabled']);

  // Also check explicit manualCommandsOnly with a cliRunner injected
  const { calls, runner } = makeFakeCliRunner(profileDir, {
    'missing-two': { version: '1.0.0', cordisId: 'missing-two-id' },
  });
  const manualOnly = await applyDecklist({
    dshHome,
    profile: 'desktop',
    manualCommandsOnly: true,
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'manual-only-deck',
      name: 'Manual Only',
      plugins: [{ package: 'missing-two', version: '^1.0.0' }],
    },
  });
  assert.equal(calls.length, 0);
  assert.deepEqual(manualOnly.manualCommands, [
    'dsh plugin --profile desktop add missing-two@^1.0.0',
  ]);
});

test('applyDecklist leaves version_diff untouched unless forceVersionPackages, resolves null cordisId after install, and handles partial failure', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);

  // Install a version-mismatched plugin (1.0.0 installed, 2.0.0 requested)
  installMockPlugin(profileDir, 'ver-pkg', {
    version: '1.0.0',
    cordisId: 'ver-id',
    addToPackage: true,
    addToBundles: true,
  });

  const { calls, runner } = makeFakeCliRunner(profileDir, {
    'auto-seed-pkg': { version: '1.0.0', cordisId: 'auto-seed-id' },
    'no-cid-pkg': { version: '1.0.0', cordisId: null },
    'broken-pkg': { fail: 'network timeout' },
    'ver-pkg': { version: '2.0.0', cordisId: 'ver-id' },
  });

  const deck = {
    schemaVersion: 1,
    id: 'mixed-deck',
    name: 'Mixed Deck',
    plugins: [
      { package: 'ver-pkg', version: '2.0.0', cordisId: 'ver-id' },
      { package: 'auto-seed-pkg', version: '1.0.0', config: { theme: 'calm' } },
      { package: 'no-cid-pkg', version: '1.0.0', config: { ignored: true } },
      { package: 'broken-pkg', version: '1.0.0', cordisId: 'broken-id' },
      { package: '@deepseek-ai/evil-official', version: '9.9.9' },
      { package: '@qingfeng155/dsh-decklist', version: '9.9.9' },
    ],
  };

  // First apply: ver-pkg untouched, auto-seed-pkg resolves cordisId from installed package, no-cid-pkg skips config, broken-pkg fails without rolling back auto-seed-pkg
  const res1 = await applyDecklist({
    dshHome,
    profile: 'desktop',
    source: deck,
    cliRunner: runner,
  });

  assert.deepEqual(res1.installed, ['auto-seed-pkg', 'no-cid-pkg']);
  assert.equal(res1.failedInstalls.length, 1);
  assert.equal(res1.failedInstalls[0].package, 'broken-pkg');
  assert.match(res1.failedInstalls[0].error, /network timeout/);
  assert.deepEqual(res1.seededConfigs, ['auto-seed-id']);
  assert.equal(res1.restartRequired, true);
  assert.equal(calls.some((c) => c.args.some((a) => a.startsWith('ver-pkg@'))), false);
  assert.equal(calls.some((c) => c.args.some((a) => a.includes('@deepseek-ai/'))), false);
  assert.equal(calls.some((c) => c.args.some((a) => a.includes('dsh-decklist'))), false);

  const patchAfter1 = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patchAfter1, /- id: auto-seed-id/);
  assert.match(patchAfter1, /theme: calm/);
  assert.equal(patchAfter1.includes('ignored: true'), false);

  const state1 = loadState(dshHome, 'desktop');
  assert.deepEqual(state1.appliedDecks['mixed-deck'].installedPackages, ['auto-seed-pkg', 'no-cid-pkg']);
  assert.deepEqual(state1.appliedDecks['mixed-deck'].seededConfigIds, ['auto-seed-id']);
  assert.equal(state1.appliedDecks['mixed-deck'].packages.includes('broken-pkg'), false);

  // Second apply with forceVersionPackages: upgrades ver-pkg, does NOT add preinstalled ver-pkg to installedPackages ownership
  const res2 = await applyDecklist({
    dshHome,
    profile: 'desktop',
    source: deck,
    selectedPackages: ['ver-pkg'],
    forceVersionPackages: ['ver-pkg'],
    cliRunner: runner,
  });

  assert.deepEqual(res2.installed, ['ver-pkg']);
  const ctx2 = loadProfileContext(dshHome, 'desktop');
  assert.equal(ctx2.plugins.find((p) => p.name === 'ver-pkg').installedVersion, '2.0.0');
  const state2 = loadState(dshHome, 'desktop');
  assert.deepEqual(state2.appliedDecks['mixed-deck'].installedPackages, ['auto-seed-pkg', 'no-cid-pkg']);
});

test('applyDecklist respects switchAfterApply and never overwrites existing patch config', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome, 'desktop', {
    patch: [
      '- insert:',
      '  - id: existing-id',
      '    name: existing-pkg',
      '    config:',
      '      userSetting: keep-me',
      '  - id: pinned-id',
      '    name: pinned-pkg',
      '  - id: predisabled-id',
      '    name: preinstalled-disabled',
      '    disabled: true',
      '  - id: preconf-id',
      '    name: preconf-pkg',
      '    config:',
      '      keep: original',
      '',
    ].join('\n'),
  });
  let state = createEmptyState();
  state = setPinnedPackages(state, ['pinned-pkg']);
  saveState(dshHome, 'desktop', state);

  const { runner } = makeFakeCliRunner(profileDir, {
    'preconf-pkg': { version: '1.0.0', cordisId: 'preconf-id' },
  });

  const res = await applyDecklist({
    dshHome,
    profile: 'desktop',
    switchAfterApply: true,
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'switch-deck',
      name: 'Switch Deck',
      plugins: [
        { package: 'preconf-pkg', version: '1.0.0', cordisId: 'preconf-id', config: { keep: 'overwrite-attempt' } },
      ],
    },
  });

  assert.deepEqual(res.seededConfigs, []);
  assert.ok(res.switched);
  assert.equal(res.switched.deckId, 'switch-deck');
  const ctx = loadProfileContext(dshHome, 'desktop');
  assert.equal(ctx.plugins.find((p) => p.name === 'existing-pkg').effectiveEnabled, false);
  assert.equal(ctx.plugins.find((p) => p.name === 'pinned-pkg').effectiveEnabled, true);
  assert.match(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), /keep: original/);
  assert.equal(loadState(dshHome, 'desktop').activeDeckId, 'switch-deck');
});

test('Review Focus #4: uninstall reference counting across appliedDecks + pinned ignores local all-enabled scene, re-apply preserves ownership, disable & remove rollback cleanly', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);

  // Seed local "all-enabled" scene in state.decks listing ALL plugins + pin pinned-pkg
  let initialState = createEmptyState();
  initialState = setPinnedPackages(initialState, ['pinned-pkg']);
  initialState = upsertLocalDeck(initialState, {
    id: 'all-enabled',
    name: 'All Enabled Local Scene',
    plugins: [
      'existing-pkg',
      'pinned-pkg',
      'preinstalled-disabled',
      'pkg-a-only',
      'pkg-shared',
    ],
  });
  saveState(dshHome, 'desktop', initialState);

  const { runner } = makeFakeCliRunner(profileDir, {
    'pkg-a-only': { version: '1.0.0', cordisId: 'pkg-a-id' },
    'pkg-shared': { version: '1.0.0', cordisId: 'pkg-shared-id' },
  });

  const deckA = {
    schemaVersion: 1,
    id: 'deck-a',
    name: 'Deck A',
    plugins: [
      { package: 'pkg-a-only', version: '1.0.0', cordisId: 'pkg-a-id', config: { alpha: 1 } },
      { package: 'pkg-shared', version: '1.0.0', cordisId: 'pkg-shared-id' },
      { package: 'preinstalled-disabled', version: '1.0.0', cordisId: 'predisabled-id' },
      { package: 'pinned-pkg', version: '1.0.0', cordisId: 'pinned-id' },
    ],
  };
  const deckB = {
    schemaVersion: 1,
    id: 'deck-b',
    name: 'Deck B',
    plugins: [
      { package: 'pkg-shared', version: '1.0.0', cordisId: 'pkg-shared-id' },
    ],
  };

  // Apply Deck A (additive: existing-pkg stays enabled)
  const applyA1 = await applyDecklist({ dshHome, profile: 'desktop', source: deckA, cliRunner: runner });
  assert.deepEqual(applyA1.installed, ['pkg-a-only', 'pkg-shared']);
  assert.deepEqual(applyA1.enabled, ['preinstalled-disabled']);
  assert.deepEqual(applyA1.seededConfigs, ['pkg-a-id']);
  {
    const ctx = loadProfileContext(dshHome, 'desktop');
    assert.equal(ctx.plugins.find((p) => p.name === 'existing-pkg').effectiveEnabled, true);
    assert.equal(ctx.plugins.find((p) => p.name === 'preinstalled-disabled').effectiveEnabled, true);
  }

  // Apply Deck B (references pkg-shared)
  const applyB = await applyDecklist({ dshHome, profile: 'desktop', source: deckB, cliRunner: runner });
  assert.deepEqual(applyB.installed, []);

  // Re-apply Deck A: original ownership must be preserved (not wiped!)
  const applyA2 = await applyDecklist({ dshHome, profile: 'desktop', source: deckA, cliRunner: runner });
  assert.deepEqual(applyA2.installed, []);
  const stateAfterReapply = loadState(dshHome, 'desktop');
  assert.deepEqual(
    stateAfterReapply.appliedDecks['deck-a'].installedPackages.sort(),
    ['pkg-a-only', 'pkg-shared']
  );
  assert.deepEqual(stateAfterReapply.appliedDecks['deck-a'].enabledPackages, ['preinstalled-disabled']);
  assert.deepEqual(stateAfterReapply.appliedDecks['deck-a'].seededConfigIds, ['pkg-a-id']);

  const pkgBeforeUninstallA = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  const patchBeforeUninstallA = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  const stateBeforeUninstallA = fs.readFileSync(
    path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json'),
    'utf8'
  );

  // Uninstall Deck A (mode: 'disable')
  const unA = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'deck-a', mode: 'disable' });
  assert.equal(unA.mode, 'disable');
  assert.ok(unA.snapshotId);
  assert.deepEqual(unA.disabledPackages, ['pkg-a-only']);
  assert.deepEqual(unA.reDisabledPackages, ['preinstalled-disabled']);
  assert.deepEqual(unA.removedSeededConfigs, ['pkg-a-id']);
  assert.ok(unA.protectedRetained.includes('pkg-shared'));
  assert.ok(unA.protectedRetained.includes('pinned-pkg'));
  {
    const ctx = loadProfileContext(dshHome, 'desktop');
    assert.equal(ctx.plugins.find((p) => p.name === 'pkg-a-only').effectiveEnabled, false);
    assert.ok(ctx.pkg.dependencies['pkg-a-only'], 'disable mode must keep pkg-a-only in package.json');
    assert.equal(ctx.plugins.find((p) => p.name === 'preinstalled-disabled').effectiveEnabled, false);
    assert.ok(ctx.pkg.dependencies['preinstalled-disabled'], 'preinstalled-disabled must stay in package.json');
    assert.equal(ctx.plugins.find((p) => p.name === 'pkg-shared').effectiveEnabled, true);
    assert.equal(ctx.plugins.find((p) => p.name === 'pinned-pkg').effectiveEnabled, true);
    assert.equal(ctx.plugins.find((p) => p.name === 'existing-pkg').effectiveEnabled, true);
  }
  assert.equal(
    fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8').includes('alpha: 1'),
    false
  );
  {
    const stateAfterUnA = loadState(dshHome, 'desktop');
    assert.equal(stateAfterUnA.appliedDecks['deck-a'], undefined);
    assert.ok(stateAfterUnA.decks.some((d) => d.id === 'all-enabled'));
  }

  // Verify rollback restores exact pre-uninstall state byte-for-byte
  rollbackSnapshot({ dshHome, profileName: 'desktop', snapshotId: unA.snapshotId });
  assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), pkgBeforeUninstallA);
  assert.equal(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), patchBeforeUninstallA);
  assert.equal(
    fs.readFileSync(path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json'), 'utf8'),
    stateBeforeUninstallA
  );

  // Uninstall Deck A again, then uninstall Deck B (mode: 'remove')
  uninstallDeck({ dshHome, profile: 'desktop', deckId: 'deck-a', mode: 'disable' });
  const pkgBeforeUninstallB = fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8');
  const patchBeforeUninstallB = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  const stateBeforeUninstallB = fs.readFileSync(
    path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json'),
    'utf8'
  );

  const unB = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'deck-b', mode: 'remove' });
  assert.equal(unB.mode, 'remove');
  assert.ok(unB.snapshotId);
  assert.deepEqual(unB.removedDeclarations, ['pkg-shared']);
  assert.ok(unB.manualDiskHint && unB.manualDiskHint.includes('pkg-shared'));

  const pkgAfterB = readJson(path.join(profileDir, 'package.json'));
  assert.equal('pkg-shared' in pkgAfterB.dependencies, false);
  assert.equal(pkgAfterB.dsh.profile.bundles.includes('pkg-shared'), false);
  assert.equal(
    fs.existsSync(path.join(profileDir, 'node_modules', 'pkg-shared', 'package.json')),
    true,
    'remove mode must keep node_modules intact for offline snapshot rollback'
  );

  // Rollback Deck B remove snapshot restores declarations cleanly
  rollbackSnapshot({ dshHome, profileName: 'desktop', snapshotId: unB.snapshotId });
  assert.equal(fs.readFileSync(path.join(profileDir, 'package.json'), 'utf8'), pkgBeforeUninstallB);
  assert.equal(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), patchBeforeUninstallB);
  assert.equal(
    fs.readFileSync(path.join(dshHome, 'decklist', 'profiles', 'desktop', 'state.json'), 'utf8'),
    stateBeforeUninstallB
  );
});

test('uninstallDeck handles bundle-only plugins, non-managed patch preservation, dryRun, invalid deck/mode, and path traversal', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);

  const { runner } = makeFakeCliRunner(profileDir, {
    'bundle-only': { version: '1.0.0', cordisId: null },
    'user-edited': { version: '1.0.0', cordisId: 'user-edited-id' },
  });

  // Add a non-managed entry for user-edited-id in cordis.patch.yml
  fs.appendFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    '  - id: user-edited-id\n    name: user-edited\n    config:\n      custom: yes\n',
    'utf8'
  );

  await applyDecklist({
    dshHome,
    profile: 'desktop',
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'edge-deck',
      name: 'Edge Deck',
      plugins: [
        { package: 'bundle-only', version: '1.0.0' },
        { package: 'user-edited', version: '1.0.0', cordisId: 'user-edited-id' },
      ],
    },
  });

  assert.throws(
    () => uninstallDeck({ dshHome, profile: 'desktop', deckId: 'nonexistent' }),
    /no applied provenance/i
  );
  assert.throws(
    () => uninstallDeck({ dshHome, profile: 'desktop', deckId: 'edge-deck', mode: 'nuke' }),
    /Invalid uninstall mode/i
  );
  assert.throws(
    () => uninstallDeck({ dshHome, profile: '../escape', deckId: 'edge-deck' }),
    /Invalid profile name/i
  );

  // dryRun does not mutate
  const snapsBefore = listSnapshots(dshHome, 'desktop').length;
  const dryRes = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'edge-deck', mode: 'disable', dryRun: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.snapshotId, null);
  assert.equal(listSnapshots(dshHome, 'desktop').length, snapsBefore);

  // disable mode strips bundle-only from bundles (keeps in dependencies)
  const unDisable = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'edge-deck', mode: 'disable' });
  assert.ok(unDisable.disabledPackages.includes('bundle-only'));
  const pkgAfterDisable = readJson(path.join(profileDir, 'package.json'));
  assert.ok(pkgAfterDisable.dependencies['bundle-only']);
  assert.equal(pkgAfterDisable.dsh.profile.bundles.includes('bundle-only'), false);

  // Rollback and test remove mode preserves non-managed user-edited entry
  rollbackSnapshot({ dshHome, profileName: 'desktop', snapshotId: unDisable.snapshotId });
  uninstallDeck({ dshHome, profile: 'desktop', deckId: 'edge-deck', mode: 'remove' });
  const patchAfterRemove = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  assert.match(patchAfterRemove, /custom: yes/);
  assert.match(patchAfterRemove, /id: user-edited-id[\s\S]*disabled: true/);
});

test('src/core/index.js re-exports public functions and constants from every core module', () => {
  const expectedExports = [
    'SELF_PACKAGE_NAMES', 'resolveDshHome', 'readJsonSafe', 'listProfiles', 'selectDefaultProfile',
    'isOfficialPackage', 'isSelfPackage', 'getBarePackageName', 'resolvePluginDir',
    'parseCordisPatchContent', 'parseCordisPatch', 'resolvePluginCordisIds', 'loadProfileContext',
    'MAX_DECKLIST_BYTES', 'MAX_DECKLIST_PLUGINS', 'isValidNpmPackageName', 'isValidVersionSpec', 'validateDecklist',
    'redactConfigObject', 'extractSimpleYamlConfig',
    'DECK_CODE_PREFIX', 'isDeckCode', 'encodeDeckCode', 'decodeDeckCode',
    'MANAGED_START', 'MANAGED_END', 'applyPatchMutations',
    'getDecklistProfileDir', 'getSnapshotsDir', 'createSnapshot', 'listSnapshots', 'rollbackSnapshot',
    'getStatePath', 'createEmptyState', 'loadState', 'saveState', 'upsertLocalDeck', 'deleteLocalDeck', 'setPinnedPackages',
    'getBuiltInPresets',
    'switchDeck',
    'exportDecklist',
    'isPrivateIp', 'fetchRemoteDecklist',
    'resolveDecklistInput', 'planDecklist',
    'detectDshCli', 'applyDecklist', 'uninstallDeck',
  ];
  for (const name of expectedExports) {
    assert.equal(name in core, true, `Expected src/core/index.js to export "${name}"`);
  }
});

test('regression #1: seeded config provenance transfers to retaining deck and cleans up when last deck uninstalls in disable mode', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);
  const { runner } = makeFakeCliRunner(profileDir, {
    'pkg-shared': { version: '1.0.0', cordisId: 'pkg-shared-id' },
  });

  await applyDecklist({
    dshHome,
    profile: 'desktop',
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'deck-a',
      name: 'Deck A',
      plugins: [
        { package: 'pkg-shared', version: '1.0.0', cordisId: 'pkg-shared-id', config: { sharedOpt: 'keep-until-last' } },
      ],
    },
  });
  await applyDecklist({
    dshHome,
    profile: 'desktop',
    cliRunner: runner,
    source: {
      schemaVersion: 1,
      id: 'deck-b',
      name: 'Deck B',
      plugins: [{ package: 'pkg-shared', version: '1.0.0', cordisId: 'pkg-shared-id' }],
    },
  });

  const unA = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'deck-a', mode: 'disable' });
  assert.ok(unA.protectedRetained.includes('pkg-shared'));
  assert.deepEqual(unA.removedSeededConfigs, []);
  assert.match(fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8'), /sharedOpt: keep-until-last/);
  const stateAfterA = loadState(dshHome, 'desktop');
  assert.deepEqual(stateAfterA.appliedDecks['deck-b'].seededConfigIds, ['pkg-shared-id']);
  assert.equal(stateAfterA.appliedDecks['deck-b'].seededConfigOwners['pkg-shared-id'], 'pkg-shared');

  const unB = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'deck-b', mode: 'disable' });
  assert.deepEqual(unB.disabledPackages, ['pkg-shared']);
  assert.deepEqual(unB.removedSeededConfigs, ['pkg-shared-id']);
  const patchAfterB = fs.readFileSync(path.join(profileDir, 'cordis.patch.yml'), 'utf8');
  assert.equal(patchAfterB.includes('sharedOpt: keep-until-last'), false);
  assert.equal(loadProfileContext(dshHome, 'desktop').plugins.find((p) => p.name === 'pkg-shared').effectiveEnabled, false);
});

test('regression #2: re-applying a deck with selectedPackages preserves prior state.decks[deckId].plugins', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);
  const { runner } = makeFakeCliRunner(profileDir, {
    'pkg-one': { version: '1.0.0', cordisId: 'pkg-one-id' },
    'pkg-two': { version: '1.0.0', cordisId: 'pkg-two-id' },
  });

  const deck = {
    schemaVersion: 1,
    id: 'subset-deck',
    name: 'Subset Deck',
    plugins: [
      { package: 'pkg-one', version: '1.0.0', cordisId: 'pkg-one-id' },
      { package: 'pkg-two', version: '1.0.0', cordisId: 'pkg-two-id' },
    ],
  };

  await applyDecklist({ dshHome, profile: 'desktop', source: deck, cliRunner: runner });
  await applyDecklist({
    dshHome,
    profile: 'desktop',
    source: deck,
    selectedPackages: ['pkg-one'],
    cliRunner: runner,
  });

  const state = loadState(dshHome, 'desktop');
  const savedDeck = state.decks.find((d) => d.id === 'subset-deck');
  assert.deepEqual(savedDeck.plugins.sort(), ['pkg-one', 'pkg-two']);
});

test('regression #3: unresolvable Windows dsh.cmd shim is skipped and triggers manualCommands fallback without EINVAL', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  createBaseProfile(dshHome);
  const binDir = path.join(tmp, 'win-bin');
  fs.mkdirSync(binDir, { recursive: true });
  const shimPath = path.join(binDir, 'dsh.cmd');
  fs.writeFileSync(shimPath, '@echo off\r\necho broken shim\r\n', 'utf8');

  assert.equal(detectDshCli({ dshHome, env: { PATH: binDir }, platform: 'win32' }), null);
  assert.equal(detectDshCli({ dshHome, env: { DSH_CLI: shimPath, PATH: '' }, platform: 'win32' }), null);

  if (process.platform === 'win32') {
    const prevPath = process.env.PATH;
    const prevDshCli = process.env.DSH_CLI;
    process.env.PATH = binDir;
    delete process.env.DSH_CLI;
    t.after(() => {
      process.env.PATH = prevPath;
      if (prevDshCli !== undefined) process.env.DSH_CLI = prevDshCli;
    });

    const res = await applyDecklist({
      dshHome,
      profile: 'desktop',
      source: {
        schemaVersion: 1,
        id: 'win-shim-deck',
        name: 'Win Shim Deck',
        plugins: [{ package: 'shim-missing-pkg', version: '1.0.0' }],
      },
    });
    assert.deepEqual(res.failedInstalls, []);
    assert.deepEqual(res.manualCommands, ['dsh plugin --profile desktop add shim-missing-pkg@1.0.0']);
  }
});

test('regression #4: applyDecklist enables preinstalled !inBundles plugins (with and without cordisId) and sets restartRequired', async (t) => {
  const tmp = makeTempDir(t);
  const dshHome = path.join(tmp, '.dsh');
  const profileDir = createBaseProfile(dshHome);

  // Install two plugins in dependencies ONLY (NOT in dsh.profile.bundles).
  installMockPlugin(profileDir, 'unbundled-with-cid', {
    version: '1.0.0',
    cordisId: 'unbundled-cid',
    addToPackage: true,
    addToBundles: false,
  });
  installMockPlugin(profileDir, 'unbundled-bundle-only', {
    version: '1.0.0',
    cordisId: null,
    addToPackage: true,
    addToBundles: false,
  });
  // Also mark unbundled-cid disabled in cordis.patch.yml to verify both bundles + patch get updated.
  fs.appendFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    '  - id: unbundled-cid\n    name: unbundled-with-cid\n    disabled: true\n',
    'utf8'
  );

  const res = await applyDecklist({
    dshHome,
    profile: 'desktop',
    source: {
      schemaVersion: 1,
      id: 'unbundled-deck',
      name: 'Unbundled Deck',
      plugins: [
        { package: 'unbundled-with-cid', version: '1.0.0', cordisId: 'unbundled-cid' },
        { package: 'unbundled-bundle-only', version: '1.0.0' },
      ],
    },
  });

  assert.deepEqual(res.enabled.sort(), ['unbundled-bundle-only', 'unbundled-with-cid']);
  assert.equal(res.restartRequired, true);
  const ctx = loadProfileContext(dshHome, 'desktop');
  assert.equal(ctx.plugins.find((p) => p.name === 'unbundled-with-cid').effectiveEnabled, true);
  assert.equal(ctx.plugins.find((p) => p.name === 'unbundled-bundle-only').effectiveEnabled, true);
  assert.ok(ctx.bundles.includes('unbundled-with-cid'));
  assert.ok(ctx.bundles.includes('unbundled-bundle-only'));

  const state = loadState(dshHome, 'desktop');
  assert.deepEqual(
    state.appliedDecks['unbundled-deck'].enabledPackages.sort(),
    ['unbundled-bundle-only', 'unbundled-with-cid']
  );

  // Uninstalling in disable mode re-disables both without deleting from dependencies
  const un = uninstallDeck({ dshHome, profile: 'desktop', deckId: 'unbundled-deck', mode: 'disable' });
  assert.deepEqual(un.reDisabledPackages.sort(), ['unbundled-bundle-only', 'unbundled-with-cid']);
  const ctxAfter = loadProfileContext(dshHome, 'desktop');
  assert.ok(ctxAfter.pkg.dependencies['unbundled-with-cid']);
  assert.ok(ctxAfter.pkg.dependencies['unbundled-bundle-only']);
  assert.equal(ctxAfter.plugins.find((p) => p.name === 'unbundled-with-cid').effectiveEnabled, false);
  assert.equal(ctxAfter.plugins.find((p) => p.name === 'unbundled-bundle-only').effectiveEnabled, false);
});
