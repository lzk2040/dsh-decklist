import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { encodeDeckCode, decodeDeckCode } from '../src/core/deck-code.js';
import { MAX_DECKLIST_BYTES } from '../src/core/schema.js';
import { exportDecklist } from '../src/core/exporter.js';
import { isPrivateIp, fetchRemoteDecklist } from '../src/core/remote-fetch.js';
import { resolveDecklistInput, planDecklist } from '../src/core/planner.js';

const tempDirs = [];

function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-decklist-t5-'));
  tempDirs.push(dir);
  return dir;
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2) + '\n', 'utf8');
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createFixtureHome({
  profile = 'desktop',
  dependencies = {},
  bundles = [],
  patchContent = '',
  pluginMeta = {},
} = {}) {
  const dshHome = makeTempDir();
  const profileDir = path.join(dshHome, 'profiles', profile);
  writeJson(path.join(profileDir, 'package.json'), {
    name: `dsh-profile-${profile}`,
    dependencies,
    dsh: {
      profile: {
        bundles,
      },
    },
  });

  if (patchContent) {
    writeFile(path.join(profileDir, 'cordis.patch.yml'), patchContent);
  }

  for (const [pkgName, meta] of Object.entries(pluginMeta)) {
    const nmDir = path.join(profileDir, 'node_modules', ...pkgName.split('/'));
    writeJson(path.join(nmDir, 'package.json'), {
      name: pkgName,
      version: meta.version ?? '1.0.0',
      ...(meta.dsh ? { dsh: meta.dsh } : {}),
    });
    if (meta.patch) {
      writeFile(path.join(nmDir, meta.patchFile ?? 'cordis.patch.yml'), meta.patch);
    }
  }

  return { dshHome, profileDir };
}

function publicLookup(address = '93.184.216.34', family = 4) {
  return async () => [{ address, family }];
}

function makeStreamingResponse(chunks, { status = 200, headers = {} } = {}) {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
      }
      controller.close();
    },
  });
  return new Response(body, { status, headers });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('exportDecklist', () => {
  it('exports selected plugins with locked versions, redacted simple config, and valid deckCode', () => {
    const { dshHome } = createFixtureHome({
      dependencies: {
        '@deepseek-ai/dsh-core': '0.2.1',
        '@qingfeng155/dsh-decklist': '0.1.0',
        'dsh-plugin-alpha': '^1.2.0',
        'dsh-plugin-beta': '^2.0.0',
        'dsh-local-dev': 'file:../local-dev',
      },
      bundles: [
        '@deepseek-ai/dsh-core',
        '@qingfeng155/dsh-decklist',
        'dsh-plugin-alpha',
        'dsh-plugin-beta',
        'dsh-local-dev',
      ],
      pluginMeta: {
        'dsh-plugin-alpha': {
          version: '1.2.3',
          patch: '- id: alpha-id\n  name: dsh-plugin-alpha\n',
        },
        'dsh-plugin-beta': {
          version: '2.0.5',
          patch: '- id: beta-id\n  name: dsh-plugin-beta\n',
        },
      },
      patchContent: [
        '- id: alpha-id',
        '  name: dsh-plugin-alpha',
        '  config:',
        '    mode: compact',
        '    retries: 3',
        '    apiKey: sk-secret-1234567890',
        '    token: ghp_abc123def456',
        '    dataDir: C:\\Users\\alice\\notes',
        '    linuxDir: /home/alice/work',
        '    macDir: /Users/alice/docs',
        '    webhookUrl: http://127.0.0.1:8080/hook',
        '    endpoint: https://api.example.com/v1',
        '- id: beta-id',
        '  name: dsh-plugin-beta',
        '  disabled: true',
        '  config:',
        '    theme: dark',
        '',
      ].join('\n'),
    });

    const result = exportDecklist({
      dshHome,
      profile: 'desktop',
      id: 'my-deck',
      name: 'My Deck',
      description: 'Test export',
      author: 'tester',
      tags: ['demo', 'safe'],
      plugins: ['dsh-plugin-alpha', 'dsh-plugin-beta', 'dsh-local-dev', '@deepseek-ai/dsh-core'],
    });

    assert.equal(result.profile, 'desktop');
    assert.equal(result.decklist.schemaVersion, 1);
    assert.equal(result.decklist.id, 'my-deck');
    assert.equal(result.decklist.name, 'My Deck');
    assert.deepEqual(result.decklist.tags, ['demo', 'safe']);
    assert.equal(result.decklist.plugins.length, 2);

    const alpha = result.decklist.plugins.find((p) => p.package === 'dsh-plugin-alpha');
    assert.ok(alpha);
    assert.equal(alpha.version, '1.2.3');
    assert.equal(alpha.cordisId, 'alpha-id');
    assert.deepEqual(alpha.config, {
      mode: 'compact',
      retries: 3,
      endpoint: 'https://api.example.com/v1',
    });

    const serialized = JSON.stringify(result.decklist);
    assert.ok(!serialized.includes('sk-secret-'));
    assert.ok(!serialized.includes('ghp_abc123'));
    assert.ok(!serialized.includes('Users\\alice'));
    assert.ok(!serialized.includes('/home/alice'));
    assert.ok(!serialized.includes('/Users/alice'));
    assert.ok(!serialized.includes('127.0.0.1'));
    assert.ok(!serialized.includes('file:'));

    assert.ok(result.redactions.length >= 6);
    assert.equal(result.skippedLocal.length, 2);
    assert.ok(result.skippedLocal.some((s) => s.package === 'dsh-local-dev'));
    assert.ok(result.skippedLocal.some((s) => s.package === '@deepseek-ai/dsh-core'));
    assert.ok(result.warnings.length >= 2);

    const decoded = decodeDeckCode(result.deckCode);
    assert.deepEqual(decoded, result.decklist);
  });

  it('defaults to enabled non-official/non-self plugins when plugins is omitted', () => {
    const { dshHome } = createFixtureHome({
      dependencies: {
        '@deepseek-ai/dsh-core': '0.2.1',
        '@qingfeng155/dsh-decklist': '0.1.0',
        'dsh-enabled-plugin': '1.0.0',
        'dsh-disabled-plugin': '1.0.0',
        'dsh-unbundled-plugin': '1.0.0',
      },
      bundles: [
        '@deepseek-ai/dsh-core',
        '@qingfeng155/dsh-decklist',
        'dsh-enabled-plugin',
        'dsh-disabled-plugin',
      ],
      pluginMeta: {
        'dsh-enabled-plugin': { version: '1.0.0', patch: '- id: enabled-id\n' },
        'dsh-disabled-plugin': { version: '1.0.0', patch: '- id: disabled-id\n' },
        'dsh-unbundled-plugin': { version: '1.0.0', patch: '- id: unbundled-id\n' },
      },
      patchContent: '- id: disabled-id\n  disabled: true\n',
    });

    const result = exportDecklist({
      dshHome,
      id: 'default-enabled',
      name: 'Default Enabled',
    });

    assert.deepEqual(
      result.decklist.plugins.map((p) => p.package),
      ['dsh-enabled-plugin']
    );
  });

  it('skips complex YAML config with warning and respects includeConfig: false', () => {
    const { dshHome } = createFixtureHome({
      dependencies: {
        'dsh-complex': '1.0.0',
      },
      bundles: ['dsh-complex'],
      pluginMeta: {
        'dsh-complex': { version: '1.0.0', patch: '- id: complex-id\n' },
      },
      patchContent: [
        '- id: complex-id',
        '  name: dsh-complex',
        '  config:',
        '    items:',
        '      - one',
        '      - two',
        '',
      ].join('\n'),
    });

    const complexResult = exportDecklist({
      dshHome,
      id: 'complex-deck',
      name: 'Complex Deck',
      plugins: ['dsh-complex'],
    });
    assert.equal(complexResult.decklist.plugins[0].config, undefined);
    assert.ok(complexResult.warnings.some((w) => w.includes('未导出复杂配置')));

    const noCfgResult = exportDecklist({
      dshHome,
      id: 'no-cfg-deck',
      name: 'No Config Deck',
      plugins: ['dsh-complex'],
      includeConfig: false,
    });
    assert.equal(noCfgResult.decklist.plugins[0].config, undefined);
    assert.equal(noCfgResult.warnings.some((w) => w.includes('未导出复杂配置')), false);
  });

  it('skips link specs and invalid semver specs and falls back to entry.name match', () => {
    const { dshHome } = createFixtureHome({
      dependencies: {
        'dsh-link-pkg': 'link:../linked',
        'dsh-bad-ver': 'git+https://example.com/repo.git',
        'dsh-by-name': '1.4.0',
      },
      bundles: ['dsh-link-pkg', 'dsh-bad-ver', 'dsh-by-name'],
      patchContent: [
        '- id: named-entry',
        '  name: dsh-by-name',
        '  config:',
        '    enabledFlag: true',
        '',
      ].join('\n'),
    });

    const result = exportDecklist({
      dshHome,
      id: 'edge-deck',
      name: 'Edge Deck',
      plugins: ['dsh-link-pkg', 'dsh-bad-ver', 'dsh-by-name'],
    });

    assert.equal(result.decklist.plugins.length, 1);
    assert.equal(result.decklist.plugins[0].package, 'dsh-by-name');
    assert.equal(result.decklist.plugins[0].cordisId, 'named-entry');
    assert.deepEqual(result.decklist.plugins[0].config, { enabledFlag: true });
    assert.ok(result.skippedLocal.some((s) => s.package === 'dsh-link-pkg'));
    assert.ok(result.skippedLocal.some((s) => s.package === 'dsh-bad-ver'));
  });

  it('rejects path-traversal profile names before reading disk and rejects explicit empty plugins', () => {
    const { dshHome } = createFixtureHome();
    assert.throws(
      () =>
        exportDecklist({
          dshHome,
          profile: '../evil',
          id: 'bad-profile',
          name: 'Bad Profile',
        }),
      /Invalid profile name/
    );
    assert.throws(
      () =>
        exportDecklist({
          dshHome,
          profile: 'desktop',
          id: 'empty-explicit',
          name: 'Empty Explicit',
          plugins: [],
        }),
      /non-empty/i
    );
  });
});

describe('isPrivateIp (Review Focus #3)', () => {
  const privateIps = [
    '127.0.0.1',
    '10.0.0.1',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:169.254.169.254',
    'fc00::1',
    'fd12::1',
    'fe80::1',
    '[::1]',
    'fe80::1%eth0',
    '0:0:0:0:0:ffff:7f00:1',
    '0:0:0:0:0:ffff:127.0.0.1',
    '100.64.0.1',
    'not-an-ip',
  ];

  const publicIps = [
    '93.184.216.34',
    '172.15.0.1',
    '172.32.0.1',
    '2606:4700:4700::1111',
    '::ffff:93.184.216.34',
  ];

  for (const ip of privateIps) {
    it(`returns true for ${ip}`, () => {
      assert.equal(isPrivateIp(ip), true);
    });
  }

  for (const ip of publicIps) {
    it(`returns false for ${ip}`, () => {
      assert.equal(isPrivateIp(ip), false);
    });
  }
});

describe('fetchRemoteDecklist (Review Focus #3)', () => {
  it('fetches HTTPS public URL with manual redirects and Accept header', async () => {
    let seenUrl;
    let seenInit;
    const text = await fetchRemoteDecklist('https://decks.example.com/starter.json', {
      lookup: publicLookup('93.184.216.34', 4),
      fetchImpl: async (url, init) => {
        seenUrl = url;
        seenInit = init;
        return new Response('{"ok":true}', {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    });

    assert.equal(text, '{"ok":true}');
    assert.equal(seenUrl, 'https://decks.example.com/starter.json');
    assert.equal(seenInit.redirect, 'manual');
    assert.ok(seenInit.signal);
    assert.equal(seenInit.headers.Accept, 'application/json, text/plain');
  });

  it('rejects http:// URLs and embedded credentials', async () => {
    await assert.rejects(
      () => fetchRemoteDecklist('http://example.com/a.json', { lookup: publicLookup() }),
      /https/i
    );
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://user:pass@example.com/a.json', { lookup: publicLookup() }),
      /credential/i
    );
  });

  it('rejects DNS resolving to ::ffff:127.0.0.1 or mixed public+private records', async () => {
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://evil.example.com/a.json', {
          lookup: async () => [{ address: '::ffff:127.0.0.1', family: 6 }],
          fetchImpl: async () => {
            throw new Error('fetch should not be called');
          },
        }),
      /private|disallowed|loopback/i
    );

    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://mixed.example.com/a.json', {
          lookup: async () => [
            { address: '93.184.216.34', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ],
          fetchImpl: async () => {
            throw new Error('fetch should not be called');
          },
        }),
      /private|disallowed|loopback/i
    );
  });

  it('rejects literal private IP URLs and empty DNS responses', async () => {
    await assert.rejects(
      () => fetchRemoteDecklist('https://[::ffff:127.0.0.1]/a.json'),
      /private|disallowed|loopback/i
    );
    await assert.rejects(
      () => fetchRemoteDecklist('https://127.0.0.1/a.json'),
      /private|disallowed|loopback/i
    );
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://empty.example.com/a.json', {
          lookup: async () => [],
        }),
      /resolve|empty/i
    );
  });

  it('re-validates every redirect hop and blocks redirect to 169.254.169.254', async () => {
    let fetchCalls = 0;
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://public.example.com/start.json', {
          lookup: async (hostname) => {
            if (hostname === 'public.example.com') {
              return [{ address: '93.184.216.34', family: 4 }];
            }
            if (hostname === 'metadata.example.com') {
              return [{ address: '169.254.169.254', family: 4 }];
            }
            throw new Error(`Unexpected hostname: ${hostname}`);
          },
          fetchImpl: async (url) => {
            fetchCalls++;
            if (url === 'https://public.example.com/start.json') {
              return new Response(null, {
                status: 302,
                headers: { location: 'https://metadata.example.com/latest/meta-data/' },
              });
            }
            throw new Error(`Should not have fetched ${url}`);
          },
        }),
      /private|disallowed|loopback/i
    );
    assert.equal(fetchCalls, 1);
  });

  it('allows up to 3 valid HTTPS redirects and rejects the 4th hop', async () => {
    const validText = await fetchRemoteDecklist('https://cdn.example.com/0', {
      lookup: publicLookup(),
      fetchImpl: async (url) => {
        const n = Number(url.slice(url.lastIndexOf('/') + 1));
        if (n < 3) {
          return new Response(null, {
            status: 302,
            headers: { location: `/${n + 1}` },
          });
        }
        return new Response('final', { status: 200 });
      },
    });
    assert.equal(validText, 'final');

    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://cdn.example.com/0', {
          lookup: publicLookup(),
          fetchImpl: async (url) => {
            const n = Number(url.slice(url.lastIndexOf('/') + 1));
            return new Response(null, {
              status: 302,
              headers: { location: `/${n + 1}` },
            });
          },
        }),
      /redirect/i
    );
  });

  it('rejects responses exceeding 256 KB via Content-Length and via streaming bytes', async () => {
    const overLimit = MAX_DECKLIST_BYTES + 1;
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://decks.example.com/big-header.json', {
          lookup: publicLookup(),
          fetchImpl: async () =>
            new Response('tiny', {
              status: 200,
              headers: { 'content-length': String(overLimit) },
            }),
        }),
      /262144|size|exceed/i
    );

    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://decks.example.com/big-stream.json', {
          lookup: publicLookup(),
          fetchImpl: async () =>
            makeStreamingResponse([
              Buffer.alloc(150 * 1024, 0x61),
              Buffer.alloc(150 * 1024, 0x62),
            ]),
        }),
      /262144|size|exceed/i
    );
  });

  it('rejects redirect to http:// and non-2xx responses', async () => {
    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://public.example.com/downgrade', {
          lookup: publicLookup(),
          fetchImpl: async () =>
            new Response(null, {
              status: 302,
              headers: { location: 'http://public.example.com/plain' },
            }),
        }),
      /https/i
    );

    await assert.rejects(
      () =>
        fetchRemoteDecklist('https://public.example.com/missing', {
          lookup: publicLookup(),
          fetchImpl: async () => new Response('not found', { status: 404 }),
        }),
      /404/
    );
  });
});

describe('resolveDecklistInput', () => {
  const sampleDeck = {
    schemaVersion: 1,
    id: 'starter',
    name: 'Starter Deck',
    plugins: [{ package: 'dsh-plugin-a', version: '1.0.0' }],
  };

  it('resolves object, json string, deck code, file, and url (JSON and deck code)', async () => {
    const objRes = await resolveDecklistInput(sampleDeck);
    assert.equal(objRes.sourceType, 'object');
    assert.deepEqual(objRes.decklist, sampleDeck);

    const jsonRes = await resolveDecklistInput(JSON.stringify(sampleDeck));
    assert.equal(jsonRes.sourceType, 'json');
    assert.deepEqual(jsonRes.decklist, sampleDeck);

    const code = encodeDeckCode(sampleDeck);
    const codeRes = await resolveDecklistInput(code);
    assert.equal(codeRes.sourceType, 'code');
    assert.deepEqual(codeRes.decklist, sampleDeck);

    const dir = makeTempDir();
    const filePath = path.join(dir, 'deck.json');
    writeJson(filePath, sampleDeck);
    const fileRes = await resolveDecklistInput(filePath);
    assert.equal(fileRes.sourceType, 'file');
    assert.deepEqual(fileRes.decklist, sampleDeck);

    const urlJsonRes = await resolveDecklistInput('https://decks.example.com/deck.json', {
      lookup: publicLookup(),
      fetchImpl: async () => new Response(JSON.stringify(sampleDeck), { status: 200 }),
    });
    assert.equal(urlJsonRes.sourceType, 'url');
    assert.deepEqual(urlJsonRes.decklist, sampleDeck);

    const urlCodeRes = await resolveDecklistInput('https://decks.example.com/deck.txt', {
      lookup: publicLookup(),
      fetchImpl: async () => new Response(code, { status: 200 }),
    });
    assert.equal(urlCodeRes.sourceType, 'url');
    assert.deepEqual(urlCodeRes.decklist, sampleDeck);
  });

  it('blocks local file reads when allowLocalFile is false and rejects oversized local files', async () => {
    const dir = makeTempDir();
    const filePath = path.join(dir, 'secret.json');
    writeJson(filePath, sampleDeck);

    await assert.rejects(
      () => resolveDecklistInput(filePath, { allowLocalFile: false }),
      /local file/i
    );

    const hugePath = path.join(dir, 'huge.json');
    writeFile(hugePath, 'a'.repeat(MAX_DECKLIST_BYTES + 10));
    await assert.rejects(() => resolveDecklistInput(hugePath), /262144|size|exceed/i);
  });
});

describe('planDecklist', () => {
  it('classifies all buckets and detects scope-collision and duplicate-cordis-id conflicts', async () => {
    const { dshHome } = createFixtureHome({
      dependencies: {
        'dsh-ok': '^1.0.0',
        'dsh-off': '1.0.0',
        'dsh-diff': '1.0.0',
        'dsh-off-diff': '1.0.0',
        '@other/shared-name': '1.0.0',
        'dsh-owner': '1.0.0',
      },
      bundles: ['dsh-ok', 'dsh-diff', '@other/shared-name', 'dsh-owner'],
      pluginMeta: {
        'dsh-ok': { version: '1.0.0', patch: '- id: ok-id\n' },
        'dsh-off': { version: '1.0.0', patch: '- id: off-id\n' },
        'dsh-diff': { version: '1.0.0', patch: '- id: diff-id\n' },
        'dsh-off-diff': { version: '1.0.0', patch: '- id: off-diff-id\n' },
        '@other/shared-name': { version: '1.0.0', patch: '- id: shared-id\n' },
        'dsh-owner': { version: '1.0.0', patch: '- id: taken-id\n' },
      },
      patchContent: [
        '- id: pre-existing-new-id',
        '  config:',
        '    keep: true',
        '- id: patch-only-owner',
        '  name: dsh-patch-owner',
        '',
      ].join('\n'),
    });

    const deck = {
      schemaVersion: 1,
      id: 'plan-test',
      name: 'Plan Test',
      plugins: [
        { package: '@deepseek-ai/dsh-official', version: '1.0.0' },
        { package: '@qingfeng155/dsh-decklist', version: '0.1.0' },
        { package: 'dsh-ok', version: '1.0.0', config: { a: 1 } },
        { package: 'dsh-off', version: '^1.0.0' },
        { package: 'dsh-diff', version: '2.0.0' },
        { package: 'dsh-off-diff', version: '2.0.0' },
        { package: 'dsh-new-seed', version: '1.2.3', cordisId: 'new-seed-id', config: { x: 1 } },
        {
          package: 'dsh-new-existing-patch',
          version: '1.0.0',
          cordisId: 'pre-existing-new-id',
          config: { y: 2 },
        },
        { package: '@alice/shared-name', version: '1.0.0', cordisId: 'taken-id' },
        { package: 'dsh-cordis-clash', version: '1.0.0', cordisId: 'patch-only-owner' },
      ],
    };

    const plan = await planDecklist({
      dshHome,
      profile: 'desktop',
      source: deck,
    });

    assert.equal(plan.profile, 'desktop');
    assert.equal(plan.sourceType, 'object');

    assert.deepEqual(
      plan.items.skipped_unsafe.map((i) => ({ pkg: i.package, reason: i.reason })),
      [
        { pkg: '@deepseek-ai/dsh-official', reason: 'protected-package' },
        { pkg: '@qingfeng155/dsh-decklist', reason: 'protected-package' },
      ]
    );
    assert.deepEqual(
      plan.items.already_installed.map((i) => i.package),
      ['dsh-ok']
    );
    assert.deepEqual(
      plan.items.to_enable.map((i) => i.package),
      ['dsh-off', 'dsh-off-diff']
    );
    assert.deepEqual(
      plan.items.version_diff.map((i) => i.package),
      ['dsh-diff', 'dsh-off-diff']
    );
    assert.deepEqual(
      plan.items.to_install.map((i) => i.package),
      ['dsh-new-seed', 'dsh-new-existing-patch', '@alice/shared-name', 'dsh-cordis-clash']
    );
    assert.deepEqual(
      plan.items.config_to_seed.map((i) => i.package),
      ['dsh-new-seed']
    );
    assert.deepEqual(
      plan.items.config_skipped_existing.map((i) => i.package),
      ['dsh-ok', 'dsh-new-existing-patch']
    );

    assert.ok(
      plan.conflicts.some(
        (c) =>
          c.kind === 'scope-collision' &&
          c.package === '@alice/shared-name' &&
          c.existingPackage === '@other/shared-name'
      )
    );
    assert.ok(
      plan.conflicts.some(
        (c) =>
          c.kind === 'duplicate-cordis-id' &&
          c.package === '@alice/shared-name' &&
          c.existingPackage === 'dsh-owner' &&
          c.cordisId === 'taken-id'
      )
    );
    assert.ok(
      plan.conflicts.some(
        (c) =>
          c.kind === 'duplicate-cordis-id' &&
          c.package === 'dsh-cordis-clash' &&
          c.existingPackage === 'dsh-patch-owner' &&
          c.cordisId === 'patch-only-owner'
      )
    );

    assert.deepEqual(plan.summary, {
      total: 10,
      alreadyInstalled: 1,
      toEnable: 2,
      toInstall: 4,
      versionDiff: 2,
      configToSeed: 1,
      configSkippedExisting: 2,
      skippedUnsafe: 2,
      conflictCount: 3,
    });
  });

  it('rejects path-traversal profile names in planDecklist', async () => {
    const { dshHome } = createFixtureHome();
    await assert.rejects(
      () =>
        planDecklist({
          dshHome,
          profile: '../evil',
          source: {
            schemaVersion: 1,
            id: 'x',
            name: 'X',
            plugins: [],
          },
        }),
      /Invalid profile name/
    );
  });
});
