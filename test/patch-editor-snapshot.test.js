import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MANAGED_START,
  MANAGED_END,
  applyPatchMutations,
} from '../src/core/patch-editor.js';
import { parseCordisPatchContent } from '../src/core/dsh-env.js';
import {
  getDecklistProfileDir,
  getSnapshotsDir,
  createSnapshot,
  listSnapshots,
  rollbackSnapshot,
} from '../src/core/snapshot.js';

function makeTempDir(t, prefix = 'dsh-decklist-patch-snap-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

function countInsertLevelId(content, targetId) {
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

test('Review Focus #1.1: preserves BOM, CRLF, comments, nested config, updates alpha in-place, and writes beta/gamma in managed block', () => {
  const originalLines = [
    '# User top comment',
    '- insert:',
    '  # Comment above alpha',
    '  - id: alpha',
    '    name: "@scope/alpha"',
    '    disabled: false # user toggle',
    '    config:',
    '      apiKey: secret',
    '      disabled: true',
    '      items:',
    '        - id: beta',
    '          note: nested-item-not-an-entry',
    '# Trailing user comment',
  ];
  const raw = '\uFEFF' + originalLines.join('\r\n') + '\r\n';

  const res = applyPatchMutations(raw, [
    { cordisId: 'alpha', disabled: true, seedConfig: { foo: 'bar' } },
    { cordisId: 'beta', disabled: true },
    {
      cordisId: 'gamma',
      disabled: false,
      seedConfig: {
        theme: 'dark',
        retries: 2,
        nested: { skipMe: true },
        list: ['a', 'b'],
        note: 'a: b',
      },
    },
  ]);

  assert.equal(res.changed, true);
  assert.ok(res.content.startsWith('\uFEFF'), 'must preserve UTF-8 BOM');
  const withoutBom = res.content.slice(1);
  assert.ok(withoutBom.includes('\r\n'), 'must preserve CRLF');
  assert.equal(withoutBom.replace(/\r\n/g, '').includes('\n'), false, 'must not mix bare LF');
  assert.equal(withoutBom.replace(/\r\n/g, '').includes('\r'), false, 'must not leave lone CR');

  assert.ok(res.content.includes('# User top comment'));
  assert.ok(res.content.includes('# Comment above alpha'));
  assert.ok(res.content.includes('# Trailing user comment'));
  assert.ok(res.content.includes('apiKey: secret'));
  assert.ok(res.content.includes('disabled: true # user toggle'), 'must update alpha disabled in-place keeping inline comment');
  assert.ok(res.content.includes('      disabled: true\r\n'), 'must preserve nested disabled inside alpha config');
  assert.ok(res.content.includes('        - id: beta\r\n          note: nested-item-not-an-entry'));
  assert.equal(res.content.includes('foo: bar'), false, 'must never overwrite alpha config');

  assert.equal(countInsertLevelId(res.content, 'alpha'), 1, 'must have ONLY ONE insert-level alpha');
  assert.equal(countInsertLevelId(res.content, 'beta'), 1, 'nested - id: beta must not prevent creating managed beta');
  assert.equal(countInsertLevelId(res.content, 'gamma'), 1);

  const startIdx = res.content.indexOf(MANAGED_START);
  const endIdx = res.content.indexOf(MANAGED_END);
  assert.ok(startIdx !== -1 && endIdx > startIdx, 'must create managed block');
  const managedSlice = res.content.slice(startIdx, endIdx);
  assert.ok(managedSlice.includes('- id: beta'));
  assert.ok(managedSlice.includes('disabled: true'));
  assert.ok(managedSlice.includes('- id: gamma'));
  assert.ok(managedSlice.includes('theme: dark'));
  assert.ok(managedSlice.includes('retries: 2'));
  assert.ok(managedSlice.includes('note: "a: b"'));
  assert.equal(managedSlice.includes('skipMe'), false, 'must only seed flat scalar values');
  assert.equal(managedSlice.includes('list:'), false, 'must skip arrays when seeding config');
  assert.equal(managedSlice.includes('- id: alpha'), false, 'alpha must stay outside managed block');

  assert.deepEqual(res.updatedInPlace, ['alpha']);
  assert.deepEqual(res.skippedExistingConfig, ['alpha']);
  assert.deepEqual(res.managedWritten, ['beta', 'gamma']);
  assert.deepEqual(res.seededConfigs, ['gamma']);

  // Idempotency check
  const second = applyPatchMutations(res.content, [
    { cordisId: 'alpha', disabled: true, seedConfig: { foo: 'bar' } },
    { cordisId: 'beta', disabled: true },
    { cordisId: 'gamma', disabled: false, seedConfig: { theme: 'dark', retries: 2 } },
  ]);
  assert.equal(second.changed, false);
  assert.equal(second.content, res.content);
  assert.deepEqual(second.updatedInPlace, []);
  assert.deepEqual(second.managedWritten, []);
  assert.deepEqual(second.seededConfigs, []);
  assert.deepEqual(second.skippedExistingConfig, ['alpha', 'gamma']);
});

test('Review Focus #1.2: refuses blind writes when broken comment lines containing "- id:" exist', () => {
  const broken = [
    '- insert:',
    '  # comment - id: broken',
    '  - id: alpha',
    '    disabled: false',
  ].join('\n');

  assert.throws(
    () => applyPatchMutations(broken, [{ cordisId: 'alpha', disabled: true }]),
    /comment.*- id:/i
  );

  const indentedBroken = [
    '- insert:',
    '  - id: alpha',
    '    # - id: swallowed',
  ].join('\n');

  assert.throws(
    () => applyPatchMutations(indentedBroken, [{ cordisId: 'beta', disabled: true }]),
    /comment.*- id:/i
  );
});

test('Review Focus #1.3: removeSeeded cleans up managed entries and empty markers without touching user content', () => {
  const userBase = [
    '# Keep header',
    '- insert:',
    '  - id: alpha',
    '    disabled: false',
    '    config:',
    '      apiKey: keep-me',
  ].join('\n') + '\n';

  const added = applyPatchMutations(userBase, [
    { cordisId: 'beta', disabled: true },
    { cordisId: 'gamma', disabled: false, seedConfig: { mode: 'fast' } },
  ]);
  assert.ok(added.content.includes(MANAGED_START));

  // Removing missing entry or non-managed entry does not delete user content
  const noopRemove = applyPatchMutations(added.content, [
    { cordisId: 'does-not-exist', removeSeeded: true },
    { cordisId: 'alpha', removeSeeded: true },
  ]);
  assert.equal(noopRemove.changed, false);
  assert.equal(noopRemove.content, added.content);

  // Removing beta keeps gamma and managed markers
  const partialRemove = applyPatchMutations(added.content, [
    { cordisId: 'beta', removeSeeded: true },
  ]);
  assert.equal(partialRemove.changed, true);
  assert.equal(partialRemove.content.includes('- id: beta'), false);
  assert.ok(partialRemove.content.includes('- id: gamma'));
  assert.ok(partialRemove.content.includes(MANAGED_START));
  assert.ok(partialRemove.content.includes(MANAGED_END));
  assert.ok(partialRemove.content.includes('apiKey: keep-me'));

  // Removing gamma cleans up managed markers completely
  const emptyManaged = applyPatchMutations(partialRemove.content, [
    { cordisId: 'gamma', removeSeeded: true },
  ]);
  assert.equal(emptyManaged.changed, true);
  assert.equal(emptyManaged.content.includes(MANAGED_START), false);
  assert.equal(emptyManaged.content.includes(MANAGED_END), false);
  assert.equal(emptyManaged.content, userBase);

  // Embedded managed block inside user - insert: also cleans up cleanly
  const embedded = [
    '- insert:',
    '  - id: alpha',
    '    disabled: false',
    `  ${MANAGED_START}`,
    '  - id: beta',
    '    disabled: true',
    `  ${MANAGED_END}`,
    '',
  ].join('\n');
  const embeddedRemoved = applyPatchMutations(embedded, [
    { cordisId: 'beta', removeSeeded: true },
  ]);
  assert.equal(embeddedRemoved.changed, true);
  assert.equal(embeddedRemoved.content.includes(MANAGED_START), false);
  assert.equal(embeddedRemoved.content.includes(MANAGED_END), false);
  assert.equal(embeddedRemoved.content, '- insert:\n  - id: alpha\n    disabled: false\n');
});

test('inserts disabled beneath - id: matching indent, handles 4-space insert, empty file, LF preservation, and deduplicates mutations', () => {
  // 4-space indent entry without disabled line
  const fourSpace = [
    '- insert:',
    '    - id: dsh-decklist',
    '      name: "@qingfeng155/dsh-decklist"',
    '      config:',
    '        disabled: true',
    '',
  ].join('\n');
  const res4 = applyPatchMutations(fourSpace, [
    { cordisId: 'dsh-decklist', disabled: false },
  ]);
  assert.equal(res4.changed, true);
  assert.equal(res4.content.includes('\r\n'), false);
  assert.equal(res4.content.charCodeAt(0) === 0xfeff, false);
  assert.ok(res4.content.includes('    - id: dsh-decklist\n      disabled: false\n      name: "@qingfeng155/dsh-decklist"'));
  assert.ok(res4.content.includes('        disabled: true\n'), 'nested config disabled must stay untouched');

  // Empty file creates valid managed block + duplicate mutation IDs collapse to one entry
  const fromEmpty = applyPatchMutations('', [
    { cordisId: 'plugin-x', disabled: false, seedConfig: { flag: true } },
    { cordisId: 'plugin-x', disabled: true },
  ]);
  assert.equal(fromEmpty.changed, true);
  assert.ok(fromEmpty.content.includes(MANAGED_START));
  assert.ok(fromEmpty.content.includes('- insert:'));
  assert.equal(countInsertLevelId(fromEmpty.content, 'plugin-x'), 1);
  assert.ok(fromEmpty.content.includes('disabled: true'));
  assert.ok(fromEmpty.content.includes('flag: true'));

  // Quoted existing id is updated in-place without duplicating
  const quoted = '- insert:\n  - id: "my-plugin"\n    disabled: true\n';
  const quotedRes = applyPatchMutations(quoted, [{ cordisId: 'my-plugin', disabled: false }]);
  assert.equal(quotedRes.changed, true);
  assert.equal(countInsertLevelId(quotedRes.content, 'my-plugin'), 1);
  assert.ok(quotedRes.content.includes('disabled: false'));
});

test('Review Focus #1.4: snapshot create/list/rollback restores exact bytes, removes post-snapshot files, and rejects path traversal', async (t) => {
  const dshHome = makeTempDir(t);
  const profileName = 'desktop';
  const profileDir = path.join(dshHome, 'profiles', profileName);
  const deckProfileDir = getDecklistProfileDir(dshHome, profileName);
  const snapshotsDir = getSnapshotsDir(dshHome, profileName);

  assert.equal(deckProfileDir, path.join(dshHome, 'decklist', 'profiles', profileName));
  assert.equal(snapshotsDir, path.join(deckProfileDir, 'snapshots'));
  assert.deepEqual(listSnapshots(dshHome, profileName), []);

  fs.mkdirSync(profileDir, { recursive: true });
  const pkgPath = path.join(profileDir, 'package.json');
  const patchPath = path.join(profileDir, 'cordis.patch.yml');
  const statePath = path.join(deckProfileDir, 'state.json');

  const pkgOriginal = '{\r\n  "name": "dsh-profile",\r\n  "dependencies": { "a": "1.0.0" }\r\n}\r\n';
  const patchOriginal = '\uFEFF# keep me\r\n- insert:\r\n  - id: a\r\n    disabled: false\r\n';
  fs.writeFileSync(pkgPath, pkgOriginal, 'utf8');
  fs.writeFileSync(patchPath, patchOriginal, 'utf8');
  // Deliberately omit state.json for snap1

  const snap1 = createSnapshot({
    dshHome,
    profileName,
    action: 'switch',
    summary: 'Before first switch',
    deckId: 'coding',
  });
  assert.ok(snap1.id);
  assert.ok(fs.existsSync(path.join(snap1.snapDir, 'meta.json')));
  assert.equal(snap1.meta.profile, profileName);
  assert.equal(snap1.meta.action, 'switch');
  assert.equal(snap1.meta.summary, 'Before first switch');
  assert.equal(snap1.meta.deckId, 'coding');
  assert.deepEqual(snap1.meta.files, {
    'package.json': true,
    'cordis.patch.yml': true,
    'state.json': false,
  });

  // Mutate all three files (including creating state.json)
  fs.writeFileSync(pkgPath, '{"dependencies":{"a":"2.0.0","b":"1.0.0"}}\n', 'utf8');
  fs.writeFileSync(patchPath, '- insert:\n  - id: a\n    disabled: true\n', 'utf8');
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  const stateV2 = JSON.stringify({ activeDeckId: 'research', decks: [] }, null, 2);
  fs.writeFileSync(statePath, stateV2, 'utf8');

  // Ensure second snapshot has a strictly later timestamp
  await new Promise((resolve) => setTimeout(resolve, 15));

  const snap2 = createSnapshot({
    dshHome,
    profileName,
    action: 'apply',
    summary: 'Before apply',
  });
  assert.equal(snap2.meta.deckId, null);
  assert.deepEqual(snap2.meta.files, {
    'package.json': true,
    'cordis.patch.yml': true,
    'state.json': true,
  });

  const listed = listSnapshots(dshHome, profileName);
  assert.equal(listed.length, 2);
  assert.equal(listed[0].id, snap2.id, 'newest snapshot must come first');
  assert.equal(listed[1].id, snap1.id);

  // Path traversal checks
  for (const badId of ['../evil', '..\\evil', 'a/b', 'a\\b', '.', '..', '', 'snap\0evil']) {
    assert.throws(
      () => rollbackSnapshot({ dshHome, profileName, snapshotId: badId }),
      /invalid snapshot/i
    );
  }

  // Non-existent snapshotId rejects
  assert.throws(
    () => rollbackSnapshot({ dshHome, profileName, snapshotId: 'missing-snap-id' }),
    /not found/i
  );

  // Rollback to snap1 restores exact bytes and removes state.json (did not exist in snap1)
  const rolled = rollbackSnapshot({ dshHome, profileName, snapshotId: snap1.id });
  assert.equal(rolled.snapshotId, snap1.id);
  assert.deepEqual(rolled.restoredFiles.sort(), ['cordis.patch.yml', 'package.json']);
  assert.deepEqual(rolled.removedFiles, ['state.json']);
  assert.equal(rolled.summary, 'Before first switch');

  assert.equal(fs.readFileSync(pkgPath, 'utf8'), pkgOriginal);
  assert.equal(fs.readFileSync(patchPath, 'utf8'), patchOriginal);
  assert.equal(fs.existsSync(statePath), false, 'state.json must be removed when absent at snapshot time');

  // Rollback to snap2 brings state.json back with exact bytes
  const rolled2 = rollbackSnapshot({ dshHome, profileName, snapshotId: snap2.id });
  assert.deepEqual(rolled2.restoredFiles.sort(), ['cordis.patch.yml', 'package.json', 'state.json']);
  assert.deepEqual(rolled2.removedFiles, []);
  assert.equal(fs.readFileSync(statePath, 'utf8'), stateV2);
});

test('snapshot rejects path traversal in profileName and missing backup file before clobbering', (t) => {
  const dshHome = makeTempDir(t);
  assert.throws(() => getDecklistProfileDir(dshHome, '../escape'), /invalid profile/i);
  assert.throws(() => getSnapshotsDir(dshHome, 'a/b'), /invalid profile/i);

  const profileDir = path.join(dshHome, 'profiles', 'desktop');
  fs.mkdirSync(profileDir, { recursive: true });
  const pkgPath = path.join(profileDir, 'package.json');
  fs.writeFileSync(pkgPath, '{"keep":"me"}', 'utf8');

  const snap = createSnapshot({
    dshHome,
    profileName: 'desktop',
    action: 'test',
    summary: 'Corrupt test',
  });
  fs.rmSync(path.join(snap.snapDir, 'package.json'));
  fs.writeFileSync(pkgPath, '{"mutated":true}', 'utf8');

  assert.throws(
    () => rollbackSnapshot({ dshHome, profileName: 'desktop', snapshotId: snap.id }),
    /backup.*missing/i
  );
  assert.equal(fs.readFileSync(pkgPath, 'utf8'), '{"mutated":true}');
});

test('formatYamlId quotes scoped and YAML-indicator IDs cleanly and matches them on idempotent re-runs', () => {
  const specialIds = [
    '@scope/plugin',
    '-dash-prefix',
    ':colon-prefix',
    'trailing-colon:',
    '`backtick-prefix',
    'mid:colon',
  ];
  const mutations = [
    ...specialIds.map((cordisId) => ({ cordisId, disabled: true })),
    { cordisId: 'my-plugin_1', disabled: false },
  ];

  const first = applyPatchMutations('', mutations);
  assert.equal(first.changed, true);

  for (const id of specialIds) {
    assert.ok(
      first.content.includes(`- id: ${JSON.stringify(id)}\n`),
      `expected quoted entry for ${id}`
    );
    assert.equal(
      first.content.includes(`- id: ${id}\n`),
      false,
      `must not emit unquoted plain scalar for ${id}`
    );
    assert.equal(countInsertLevelId(first.content, id), 1);
  }
  assert.ok(first.content.includes('- id: my-plugin_1\n'), 'normal ID remains unquoted');

  const parsedByDshEnv = parseCordisPatchContent(first.content);
  assert.deepEqual(
    parsedByDshEnv.entries.map((entry) => entry.id),
    [...specialIds, 'my-plugin_1']
  );

  // Idempotent re-run matches every quoted entry without creating duplicates
  const idempotent = applyPatchMutations(first.content, mutations);
  assert.equal(idempotent.changed, false);
  assert.equal(idempotent.content, first.content);
  assert.deepEqual(idempotent.managedWritten, []);
  assert.deepEqual(idempotent.updatedInPlace, []);

  // Subsequent toggle updates quoted @scope/plugin in-place
  const toggled = applyPatchMutations(first.content, [
    { cordisId: '@scope/plugin', disabled: false },
  ]);
  assert.equal(toggled.changed, true);
  assert.deepEqual(toggled.updatedInPlace, ['@scope/plugin']);
  assert.deepEqual(toggled.managedWritten, []);
  assert.equal(countInsertLevelId(toggled.content, '@scope/plugin'), 1);
  assert.ok(toggled.content.includes('- id: "@scope/plugin"\n    disabled: false\n'));
});

test('skips empty untracked managed stub when disabled is undefined and seedConfig has only non-scalar values', () => {
  const existing = '- insert:\n  - id: alpha\n    disabled: false\n';

  for (const input of ['', existing]) {
    const res = applyPatchMutations(input, [
      { cordisId: 'nested-only', seedConfig: { ui: { theme: 'dark' } } },
      { cordisId: 'array-only', seedConfig: { items: ['a', 'b'] } },
    ]);

    assert.equal(res.changed, false);
    assert.equal(res.content, input);
    assert.equal(res.managedWritten.length, 0);
    assert.equal(res.seededConfigs.length, 0);
    assert.equal(res.updatedInPlace.length, 0);
    assert.equal(res.content.includes('- id: nested-only'), false);
    assert.equal(res.content.includes('- id: array-only'), false);
    assert.equal(res.content.includes(MANAGED_START), false);
    assert.equal(res.content.includes(MANAGED_END), false);
  }
});
