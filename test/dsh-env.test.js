import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  SELF_PACKAGE_NAMES,
  resolveDshHome,
  readJsonSafe,
  listProfiles,
  selectDefaultProfile,
  isOfficialPackage,
  isSelfPackage,
  getBarePackageName,
  resolvePluginDir,
  parseCordisPatch,
  resolvePluginCordisIds,
  loadProfileContext,
} from '../src/core/dsh-env.js';

function makeTempDshHome(t, prefix = 'dsh-decklist-env-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  return tmp;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

function writePlugin(profileDir, pkgName, pkgJson, patchRelPath = 'cordis.patch.yml', patchContent = null) {
  const pluginDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
  writeJson(path.join(pluginDir, 'package.json'), pkgJson);
  if (patchContent !== null) {
    const patchPath = path.join(pluginDir, patchRelPath);
    fs.mkdirSync(path.dirname(patchPath), { recursive: true });
    fs.writeFileSync(patchPath, patchContent, 'utf8');
  }
  return pluginDir;
}

test('helper predicates and resolveDshHome / readJsonSafe behave accurately', (t) => {
  const tmp = makeTempDshHome(t);
  assert.equal(SELF_PACKAGE_NAMES.has('@qingfeng155/dsh-decklist'), true);
  assert.equal(SELF_PACKAGE_NAMES.has('dsh-decklist'), true);
  assert.equal(isOfficialPackage('@deepseek-ai/core'), true);
  assert.equal(isOfficialPackage('plugin-a'), false);
  assert.equal(isSelfPackage('@qingfeng155/dsh-decklist'), true);
  assert.equal(isSelfPackage('dsh-decklist'), true);
  assert.equal(isSelfPackage('@qingfeng155/dsh-checkup'), false);
  assert.equal(getBarePackageName('@scope/my-plugin'), 'my-plugin');
  assert.equal(getBarePackageName('plain-plugin'), 'plain-plugin');

  assert.equal(resolveDshHome(tmp), path.resolve(tmp));

  const bomJsonPath = path.join(tmp, 'bom.json');
  fs.writeFileSync(bomJsonPath, '\uFEFF{"ok":true}', 'utf8');
  const good = readJsonSafe(bomJsonPath);
  assert.deepEqual(good.data, { ok: true });
  assert.equal(good.error, null);

  const missing = readJsonSafe(path.join(tmp, 'missing.json'));
  assert.equal(missing.data, null);
  assert.ok(missing.error instanceof Error);
});

test('selectDefaultProfile prefers desktop over web over dep count and honors requestedProfile', (t) => {
  const tmp = makeTempDshHome(t);
  const profilesDir = path.join(tmp, 'profiles');

  assert.deepEqual(listProfiles(tmp), []);
  assert.equal(selectDefaultProfile(tmp), null);

  // Alpha has 3 deps, beta has 1 dep -> picks alpha when neither desktop nor web exists
  writeJson(path.join(profilesDir, 'alpha', 'package.json'), {
    dependencies: { a: '1.0.0', b: '1.0.0', c: '1.0.0' },
  });
  writeJson(path.join(profilesDir, 'beta', 'package.json'), {
    dependencies: { a: '1.0.0' },
  });
  assert.equal(selectDefaultProfile(tmp), 'alpha');

  // Adding web -> prefers web over alpha
  writeJson(path.join(profilesDir, 'web', 'package.json'), {
    dependencies: {},
  });
  assert.equal(selectDefaultProfile(tmp), 'web');

  // Adding desktop -> prefers desktop over web
  writeJson(path.join(profilesDir, 'desktop', 'package.json'), {
    dependencies: {},
  });
  assert.equal(selectDefaultProfile(tmp), 'desktop');

  // Explicit requestedProfile overrides default
  assert.equal(selectDefaultProfile(tmp, 'web'), 'web');
  assert.equal(selectDefaultProfile(tmp, 'beta'), 'beta');
});

test('loadProfileContext resolves cordisIds, patchDisabled, effectiveEnabled, local specs, and .tgz node_modules paths', (t) => {
  const tmp = makeTempDshHome(t);
  const profileDir = path.join(tmp, 'profiles', 'desktop');

  writeJson(path.join(profileDir, 'package.json'), {
    dependencies: {
      '@deepseek-ai/core': '0.3.0',
      '@qingfeng155/dsh-decklist': '0.1.0',
      'plugin-a': '^1.2.0',
      'plugin-b': '^2.0.0',
      'local-dir-pkg': 'file:../local-dir-pkg',
      'local-tgz-pkg': 'file:../packs/local-tgz-pkg-1.0.0.tgz',
      'link-pkg': 'link:../linked-pkg',
    },
    dsh: {
      profile: {
        bundles: [
          '@deepseek-ai/core',
          '@qingfeng155/dsh-decklist',
          'plugin-a',
          'local-dir-pkg',
          'local-tgz-pkg',
        ],
      },
    },
  });

  writePlugin(
    profileDir,
    '@deepseek-ai/core',
    { name: '@deepseek-ai/core', version: '0.3.0' },
    'cordis.patch.yml',
    '- insert:\n  - id: core\n'
  );
  writePlugin(
    profileDir,
    '@qingfeng155/dsh-decklist',
    { name: '@qingfeng155/dsh-decklist', version: '0.1.0', dsh: { bundle: { patch: './cordis.patch.yml' } } },
    'cordis.patch.yml',
    '- insert:\n  - id: dsh-decklist\n    name: "@qingfeng155/dsh-decklist"\n'
  );
  writePlugin(
    profileDir,
    'plugin-a',
    { name: 'plugin-a', version: '1.2.3', dsh: { bundle: { patch: './custom/patch.yml' } } },
    'custom/patch.yml',
    '- insert:\n  - id: plugin-a\n'
  );
  writePlugin(
    profileDir,
    'plugin-b',
    { name: 'plugin-b', version: '2.0.0' },
    'cordis.patch.yml',
    '- insert:\n  - id: plugin-b\n'
  );
  // local-dir-pkg exists only as relative file: directory (not in node_modules)
  const localDir = path.join(tmp, 'profiles', 'local-dir-pkg');
  writeJson(path.join(localDir, 'package.json'), { name: 'local-dir-pkg', version: '0.0.1' });
  fs.writeFileSync(path.join(localDir, 'cordis.patch.yml'), '- id: local-dir\n', 'utf8');

  // local-tgz-pkg has a file:../packs/*.tgz spec, so it must resolve into node_modules
  writePlugin(
    profileDir,
    'local-tgz-pkg',
    { name: 'local-tgz-pkg', version: '1.0.0' },
    'cordis.patch.yml',
    '- id: local-tgz\n'
  );

  // Profile cordis.patch.yml disables plugin-a
  fs.writeFileSync(
    path.join(profileDir, 'cordis.patch.yml'),
    [
      '- insert:',
      '  - id: plugin-a',
      '    disabled: true',
      '  - id: dsh-decklist',
      '    disabled: false',
      '',
    ].join('\n'),
    'utf8'
  );

  const ctx = loadProfileContext(tmp, 'desktop');
  assert.equal(ctx.profileName, 'desktop');
  assert.equal(ctx.pkgError, null);
  assert.equal(ctx.patch.exists, true);

  const byName = new Map(ctx.plugins.map((p) => [p.name, p]));

  const core = byName.get('@deepseek-ai/core');
  assert.equal(core.official, true);
  assert.equal(core.isSelf, false);
  assert.equal(core.inBundles, true);
  assert.equal(core.patchDisabled, false);
  assert.equal(core.effectiveEnabled, true);
  assert.deepEqual(core.cordisIds, ['core']);

  const selfPkg = byName.get('@qingfeng155/dsh-decklist');
  assert.equal(selfPkg.isSelf, true);
  assert.equal(selfPkg.official, false);
  assert.equal(selfPkg.effectiveEnabled, true);
  assert.deepEqual(selfPkg.cordisIds, ['dsh-decklist']);

  const pluginA = byName.get('plugin-a');
  assert.deepEqual(pluginA.cordisIds, ['plugin-a']);
  assert.equal(pluginA.installedVersion, '1.2.3');
  assert.equal(pluginA.inBundles, true);
  assert.equal(pluginA.patchDisabled, true);
  assert.equal(pluginA.effectiveEnabled, false);
  assert.equal(pluginA.isLocalSpec, false);

  const pluginB = byName.get('plugin-b');
  assert.equal(pluginB.inBundles, false);
  assert.equal(pluginB.patchDisabled, false);
  assert.equal(pluginB.effectiveEnabled, false);

  const localDirPkg = byName.get('local-dir-pkg');
  assert.equal(localDirPkg.isLocalSpec, true);
  assert.equal(localDirPkg.exists, true);
  assert.equal(localDirPkg.dir, localDir);
  assert.deepEqual(localDirPkg.cordisIds, ['local-dir']);

  const localTgzPkg = byName.get('local-tgz-pkg');
  assert.equal(localTgzPkg.isLocalSpec, true);
  assert.equal(localTgzPkg.exists, true);
  assert.equal(localTgzPkg.dir, path.join(profileDir, 'node_modules', 'local-tgz-pkg'));
  assert.deepEqual(localTgzPkg.cordisIds, ['local-tgz']);

  const linkPkg = byName.get('link-pkg');
  assert.equal(linkPkg.isLocalSpec, true);
  assert.equal(linkPkg.exists, false);
  assert.deepEqual(linkPkg.cordisIds, []);
  assert.equal(resolvePluginDir(profileDir, 'local-tgz-pkg', 'file:../foo.tgz'), path.join(profileDir, 'node_modules', 'local-tgz-pkg'));
});

test('parseCordisPatch handles CRLF, BOM, managed block markers, entry metadata, and broken comment lines', (t) => {
  const tmp = makeTempDshHome(t);
  const patchPath = path.join(tmp, 'cordis.patch.yml');

  const lines = [
    '# User header comment',
    '- insert:',
    '  - id: alpha',
    '    name: "@scope/alpha"',
    '    disabled: false',
    '    config:',
    '      name: nested-should-not-override',
    '      disabled: true',
    '  # broken comment - id: swallowed',
    '  # >>> dsh-decklist managed start',
    '  - id: beta',
    '    disabled: true',
    '  # <<< dsh-decklist managed end',
  ];
  fs.writeFileSync(patchPath, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');

  const parsed = parseCordisPatch(patchPath);
  assert.equal(parsed.exists, true);
  assert.equal(parsed.eol, '\r\n');
  assert.equal(parsed.brokenCommentLines.length, 1);
  assert.match(parsed.brokenCommentLines[0].text, /swallowed/);

  assert.equal(parsed.entries.length, 2);

  const [alpha, beta] = parsed.entries;
  assert.equal(alpha.id, 'alpha');
  assert.equal(alpha.name, '@scope/alpha');
  assert.equal(alpha.disabled, false);
  assert.equal(alpha.hasConfig, true);
  assert.equal(alpha.inManagedBlock, false);
  assert.equal(alpha.lineNo, 2);
  assert.equal(alpha.endLineNo, 7);

  assert.equal(beta.id, 'beta');
  assert.equal(beta.name, null);
  assert.equal(beta.disabled, true);
  assert.equal(beta.hasConfig, false);
  assert.equal(beta.inManagedBlock, true);
  assert.equal(beta.lineNo, 10);
  assert.equal(beta.endLineNo, 11);

  const missingPatch = parseCordisPatch(path.join(tmp, 'nope.yml'));
  assert.equal(missingPatch.exists, false);
  assert.equal(missingPatch.eol, '\n');
  assert.deepEqual(missingPatch.entries, []);
  assert.deepEqual(missingPatch.brokenCommentLines, []);
});

test('resolvePluginCordisIds supports CJK/space paths and returns [] when no patch exists', (t) => {
  const tmp = makeTempDshHome(t, 'dsh-decklist-中文 space-');
  const pluginDir = path.join(tmp, '插件 目录', 'my-plugin');
  fs.mkdirSync(pluginDir, { recursive: true });
  assert.deepEqual(resolvePluginCordisIds(pluginDir, null), []);

  fs.writeFileSync(
    path.join(pluginDir, 'cordis.patch.yml'),
    '- insert:\n  - id: first-id\n  - id: second-id\n  - id: first-id\n',
    'utf8'
  );
  assert.deepEqual(resolvePluginCordisIds(pluginDir, { name: 'my-plugin' }), ['first-id', 'second-id']);
});
