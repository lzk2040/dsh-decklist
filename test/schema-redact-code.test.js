import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {
  MAX_DECKLIST_BYTES,
  MAX_DECKLIST_PLUGINS,
  isValidNpmPackageName,
  isValidVersionSpec,
  validateDecklist,
} from '../src/core/schema.js';
import {
  redactConfigObject,
  extractSimpleYamlConfig,
} from '../src/core/redact.js';
import {
  DECK_CODE_PREFIX,
  isDeckCode,
  encodeDeckCode,
  decodeDeckCode,
} from '../src/core/deck-code.js';

function makeValidDecklist(overrides = {}) {
  return {
    schemaVersion: 1,
    id: 'minimal-coding',
    name: 'Minimal Coding Deck',
    description: 'Lightweight coding plugins',
    author: 'lzk2040',
    tags: ['coding', 'lightweight'],
    exportedAt: '2026-12-26T00:00:00.000Z',
    dshEngine: '>=0.2.1-rc.2',
    plugins: [
      {
        package: '@qingfeng155/dsh-checkup',
        version: '0.4.0',
        cordisId: 'dsh-checkup',
        optional: false,
        config: { mode: 'fast', retries: 2 },
      },
      {
        package: 'my-helper-plugin',
        version: '^1.2.3',
      },
    ],
    extensions: {},
    ...overrides,
  };
}

test('schema helpers validate npm package names and semver specs strictly', () => {
  assert.equal(MAX_DECKLIST_BYTES, 256 * 1024);
  assert.equal(MAX_DECKLIST_PLUGINS, 100);

  // Valid npm package names
  assert.equal(isValidNpmPackageName('@qingfeng155/dsh-checkup'), true);
  assert.equal(isValidNpmPackageName('@deepseek-ai/core'), true);
  assert.equal(isValidNpmPackageName('lodash.debounce'), true);
  assert.equal(isValidNpmPackageName('my-plugin_1~beta'), true);

  // Invalid / dangerous package names
  assert.equal(isValidNpmPackageName(''), false);
  assert.equal(isValidNpmPackageName('file:../local-plugin'), false);
  assert.equal(isValidNpmPackageName('link:/tmp/plugin'), false);
  assert.equal(isValidNpmPackageName('../evil-pkg'), false);
  assert.equal(isValidNpmPackageName('@scope/../evil'), false);
  assert.equal(isValidNpmPackageName('pkg; rm -rf /'), false);
  assert.equal(isValidNpmPackageName('UpperCasePkg'), false);
  assert.equal(isValidNpmPackageName('.leading-dot'), false);
  assert.equal(isValidNpmPackageName('a'.repeat(215)), false);

  // Valid semver specs
  assert.equal(isValidVersionSpec('1.2.3'), true);
  assert.equal(isValidVersionSpec('^1.2.0'), true);
  assert.equal(isValidVersionSpec('~0.4.1-rc.2+build.9'), true);
  assert.equal(isValidVersionSpec('latest'), true);
  assert.equal(isValidVersionSpec('*'), true);

  // Invalid / injection version specs
  assert.equal(isValidVersionSpec(''), false);
  assert.equal(isValidVersionSpec('--registry=http://evil.example'), false);
  assert.equal(isValidVersionSpec('1.0.0; rm -rf'), false);
  assert.equal(isValidVersionSpec('file:../foo.tgz'), false);
  assert.equal(isValidVersionSpec('>=1.0.0'), false);
  assert.equal(isValidVersionSpec('1.0.0 --tag evil'), false);
});

test('validateDecklist accepts valid decklist.v1 and rejects file:/link:/injection/duplicates/>100 plugins/oversized', () => {
  const valid = makeValidDecklist();
  const res = validateDecklist(valid);
  assert.equal(res.ok, true);
  assert.equal(res.decklist.id, 'minimal-coding');
  assert.equal(res.decklist.plugins.length, 2);

  // Empty plugins array is valid
  const emptyRes = validateDecklist(makeValidDecklist({ plugins: [] }));
  assert.equal(emptyRes.ok, true);

  // Reject wrong schemaVersion
  assert.equal(validateDecklist(makeValidDecklist({ schemaVersion: 2 })).ok, false);

  // Reject invalid id
  assert.equal(validateDecklist(makeValidDecklist({ id: '../bad id' })).ok, false);
  assert.equal(validateDecklist(makeValidDecklist({ id: '' })).ok, false);

  // Reject empty name
  assert.equal(validateDecklist(makeValidDecklist({ name: '   ' })).ok, false);

  // Reject file:, link:, shell injection, and dangerous version flags
  for (const badPlugin of [
    { package: 'file:../local', version: '1.0.0' },
    { package: 'link:/tmp/a', version: '1.0.0' },
    { package: 'pkg; rm -rf', version: '1.0.0' },
    { package: 'valid-pkg', version: '--registry=http://evil' },
    { package: 'valid-pkg', version: '1.0.0', cordisId: 'bad id: with spaces' },
    { package: 'valid-pkg', version: '1.0.0', optional: 'yes' },
    { package: 'valid-pkg', version: '1.0.0', config: ['not-an-object'] },
    { package: 'valid-pkg', version: '1.0.0', config: { fn: () => {} } },
  ]) {
    const bad = validateDecklist(makeValidDecklist({ plugins: [badPlugin] }));
    assert.equal(bad.ok, false, `Expected rejection for ${JSON.stringify(badPlugin)}`);
  }

  // Reject duplicate package entries
  const dup = validateDecklist(makeValidDecklist({
    plugins: [
      { package: 'same-pkg', version: '1.0.0' },
      { package: 'same-pkg', version: '2.0.0' },
    ],
  }));
  assert.equal(dup.ok, false);

  // Reject > 100 plugins
  const tooMany = Array.from({ length: 101 }, (_, idx) => ({
    package: `plugin-${idx}`,
    version: '1.0.0',
  }));
  const tooManyRes = validateDecklist(makeValidDecklist({ plugins: tooMany }));
  assert.equal(tooManyRes.ok, false);

  // Reject > 256 KB serialized payload
  const oversized = validateDecklist(makeValidDecklist({
    plugins: [
      {
        package: 'big-plugin',
        version: '1.0.0',
        config: { blob: 'x'.repeat(MAX_DECKLIST_BYTES) },
      },
    ],
  }));
  assert.equal(oversized.ok, false);
});

test('redactConfigObject strips sensitive keys, secret prefixes, Windows/Unix home paths, embedded creds, and private IPs', () => {
  const input = {
    theme: 'dark',
    retries: 3,
    enabled: true,
    note: null,
    publicEndpoint: 'https://api.example.com/v1/chat',
    publicFcDomain: 'https://fc.example.com/api',
    publicFdDomain: 'https://fdic.gov/',
    safeDiskWord: 'disk-space-available',
    safeLocalhostPrefixDomain: 'https://localhost.example.com/status',
    apiKey: 'plain-key-value',
    nested: {
      webhookToken: 'whsec_abc',
      password: 'hunter2',
      safeCount: 42,
      bearerHeader: 'Bearer super-secret-jwt',
      openAiKeyAlias: 'sk-1234567890abcdef',
      parenSecret: '(sk-123456)',
      commaSecret: 'a,ghp_123456',
      ghTokenAlias: 'ghp_1234567890abcdef',
      ghFineAlias: 'github_pat_123456',
      slackAlias: 'xoxb-1234-5678',
      googleAlias: 'AIzaSyD123456789',
      awsAlias: 'AKIAIOSFODNN7EXAMPLE',
      winPath: 'C:\\Users\\Alice\\secrets\\config.json',
      macPath: '/Users/alice/Documents/notes.md',
      linuxPath: '/home/bob/workspace/data',
      credUrl: 'https://user:pass@service.example.com/hook',
      lanUrl: 'http://192.168.1.5:8080/api',
      loopbackUrl: 'http://127.0.0.1:3000/callback',
      mappedIpv6LoopbackUrl: 'http://[::ffff:127.0.0.1]:8080/hook',
      ipv6UlaFcUrl: 'http://[fc00::1]:8080/internal',
      ipv6UlaFdUrl: 'http://[fd12::1]/internal',
      embeddedZeroUrl: 'listen on (http://0.0.0.0:3000)',
      embeddedSubLocalhostUrl: 'proxy="http://api.localhost:8080",',
      embeddedMappedIpv6Url: 'target=[http://[::ffff:127.0.0.1]:8080];',
      localhostUrl: 'http://localhost:9000/mcp',
      tenNetUrl: 'https://10.0.0.8/internal',
      rfc172Url: 'http://172.16.4.2:8000',
      safePublic172Url: 'https://172.32.0.1/public',
    },
    safeArray: ['alpha', 'http://127.0.0.1:11434', { secret: 'nope', label: 'ok' }],
  };

  const { config, redactions } = redactConfigObject('test-plugin', input);

  assert.deepEqual(config, {
    theme: 'dark',
    retries: 3,
    enabled: true,
    note: null,
    publicEndpoint: 'https://api.example.com/v1/chat',
    publicFcDomain: 'https://fc.example.com/api',
    publicFdDomain: 'https://fdic.gov/',
    safeDiskWord: 'disk-space-available',
    safeLocalhostPrefixDomain: 'https://localhost.example.com/status',
    nested: {
      safeCount: 42,
      safePublic172Url: 'https://172.32.0.1/public',
    },
    safeArray: ['alpha', { label: 'ok' }],
  });

  const redactedPaths = new Set(redactions.map((r) => r.keyPath));
  assert.ok(redactions.every((r) => r.plugin === 'test-plugin' && typeof r.reason === 'string' && r.reason.length > 0));
  for (const expectedPath of [
    'apiKey',
    'nested.webhookToken',
    'nested.password',
    'nested.bearerHeader',
    'nested.openAiKeyAlias',
    'nested.parenSecret',
    'nested.commaSecret',
    'nested.ghTokenAlias',
    'nested.ghFineAlias',
    'nested.slackAlias',
    'nested.googleAlias',
    'nested.awsAlias',
    'nested.winPath',
    'nested.macPath',
    'nested.linuxPath',
    'nested.credUrl',
    'nested.lanUrl',
    'nested.loopbackUrl',
    'nested.mappedIpv6LoopbackUrl',
    'nested.ipv6UlaFcUrl',
    'nested.ipv6UlaFdUrl',
    'nested.embeddedZeroUrl',
    'nested.embeddedSubLocalhostUrl',
    'nested.embeddedMappedIpv6Url',
    'nested.localhostUrl',
    'nested.tenNetUrl',
    'nested.rfc172Url',
    'safeArray[1]',
    'safeArray[2].secret',
  ]) {
    assert.ok(redactedPaths.has(expectedPath), `Expected redaction for ${expectedPath}`);
  }
});

test('extractSimpleYamlConfig extracts flat/shallow scalar configs and conservatively rejects complex YAML', () => {
  const simpleLines = [
    '- insert:',
    '  - id: alpha',
    '    disabled: false',
    '    config:',
    '      theme: "dark"',
    '      retries: 2',
    '      ratio: 0.75',
    '      strict: true',
    '      nothing: null',
    '      nested:',
    '        endpoint: https://example.com # inline comment',
    '        apiKey: sk-secret',
    '  - id: beta',
  ];
  const simple = extractSimpleYamlConfig(simpleLines, { lineNo: 1, endLineNo: 11, indent: 2 });
  assert.equal(simple.ok, true);
  assert.deepEqual(simple.config, {
    theme: 'dark',
    retries: 2,
    ratio: 0.75,
    strict: true,
    nothing: null,
    nested: {
      endpoint: 'https://example.com',
      apiKey: 'sk-secret',
    },
  });

  // Entry with no config -> ok: true, config: {}
  const noCfgLines = ['- insert:', '  - id: plain', '    disabled: true'];
  const noCfg = extractSimpleYamlConfig(noCfgLines, { lineNo: 1, endLineNo: 2, indent: 2 });
  assert.equal(noCfg.ok, true);
  assert.deepEqual(noCfg.config, {});

  // Entry with config: {} -> ok: true, config: {}
  const emptyObjLines = ['- insert:', '  - id: empty', '    config: {}'];
  const emptyObj = extractSimpleYamlConfig(emptyObjLines, { lineNo: 1, endLineNo: 2, indent: 2 });
  assert.equal(emptyObj.ok, true);
  assert.deepEqual(emptyObj.config, {});

  // Complex YAML cases must be rejected with reason: 'complex-yaml'
  const complexCases = [
    ['multiline |', ['  - id: c1', '    config:', '      prompt: |', '        line 1']],
    ['multiline >', ['  - id: c2', '    config:', '      desc: >-', '        folded']],
    ['anchor &', ['  - id: c3', '    config:', '      base: &ref val']],
    ['alias *', ['  - id: c4', '    config:', '      copy: *ref']],
    ['custom tag !!', ['  - id: c5', '    config:', '      fn: !!js/function "() => {}"']],
    ['nested array -', ['  - id: c6', '    config:', '      items:', '        - one', '        - two']],
    ['inline array []', ['  - id: c7', '    config:', '      items: [1, 2]']],
    ['deeply nested', ['  - id: c8', '    config:', '      a:', '        b:', '          c:', '            d: 1']],
  ];

  for (const [label, lines] of complexCases) {
    const res = extractSimpleYamlConfig(lines, { lineNo: 0, endLineNo: lines.length - 1, indent: 2 });
    assert.equal(res.ok, false, `Expected complex-yaml rejection for ${label}`);
    assert.equal(res.config, null);
    assert.equal(res.reason, 'complex-yaml');
  }
});

test('encodeDeckCode / decodeDeckCode round-trips, strips empty defaults, rejects tampered checksum and 300KB zip bomb', () => {
  const input = makeValidDecklist({
    plugins: [
      {
        package: '@qingfeng155/dsh-checkup',
        version: '0.4.0',
        cordisId: 'dsh-checkup',
        optional: false,
        config: {},
      },
      {
        package: 'opt-plugin',
        version: '^1.0.0',
        optional: true,
        config: { retries: 1 },
      },
    ],
    extensions: {},
  });

  const code = encodeDeckCode(input);
  assert.equal(isDeckCode(code), true);
  assert.equal(isDeckCode('{"schemaVersion":1}'), false);
  assert.equal(code.startsWith(DECK_CODE_PREFIX), true);
  assert.equal(code.includes('='), false);

  const decoded = decodeDeckCode(code);
  assert.equal(decoded.id, 'minimal-coding');
  assert.equal(decoded.extensions, undefined);
  assert.equal(decoded.plugins[0].optional, undefined);
  assert.equal(decoded.plugins[0].config, undefined);
  assert.equal(decoded.plugins[1].optional, true);
  assert.deepEqual(decoded.plugins[1].config, { retries: 1 });

  // Round-tripping the normalized decklist yields identical structure
  const reEncoded = encodeDeckCode(decoded);
  assert.equal(reEncoded, code);
  assert.deepEqual(decodeDeckCode(reEncoded), decoded);

  // Different input key orderings produce identical deterministic DSHDECK1 code
  const deckOrderA = makeValidDecklist({
    plugins: [
      { package: 'opt-plugin', version: '^1.0.0', config: { b: 2, a: 1, z_a: true, A_z: false } },
    ],
    extensions: { y: 2, x: 1 },
  });
  const deckOrderB = makeValidDecklist({
    plugins: [
      { package: 'opt-plugin', version: '^1.0.0', config: { A_z: false, z_a: true, a: 1, b: 2 } },
    ],
    extensions: { x: 1, y: 2 },
  });
  assert.equal(encodeDeckCode(deckOrderA), encodeDeckCode(deckOrderB));

  // Tamper 1 char in checksum -> must throw checksum error
  const lastChar = code.at(-1);
  const flippedChar = lastChar === '0' ? '1' : '0';
  const tamperedCode = code.slice(0, -1) + flippedChar;
  assert.throws(() => decodeDeckCode(tamperedCode), /checksum/i);

  // Review Focus #2: 300 KB repeated payload with valid sha256 checksum suffix
  // Using non-JSON repeated bytes ensures any attempt to reach JSON.parse would throw SyntaxError instead of size limit
  const zipBombRaw = Buffer.alloc(300 * 1024, 0x41); // 300 KB of 'A'
  const zipBombCompressed = zlib.deflateRawSync(zipBombRaw, { level: 9 });
  const zipBombChecksum = crypto.createHash('sha256').update(zipBombCompressed).digest('hex').slice(0, 8);
  const zipBombCode = `${DECK_CODE_PREFIX}${zipBombCompressed.toString('base64url')}.${zipBombChecksum}`;

  assert.throws(
    () => decodeDeckCode(zipBombCode),
    (err) => {
      assert.ok(err instanceof Error);
      assert.equal(err instanceof SyntaxError, false, 'Must reject on inflation size limit before JSON.parse');
      assert.match(err.message, /size|limit|256|262144|large/i);
      return true;
    }
  );

  // Also test a 300 KB valid JSON payload compressed with valid checksum
  const jsonBombRaw = Buffer.from(JSON.stringify(makeValidDecklist({ description: 'x'.repeat(300 * 1024) })), 'utf8');
  const jsonBombCompressed = zlib.deflateRawSync(jsonBombRaw, { level: 9 });
  const jsonBombChecksum = crypto.createHash('sha256').update(jsonBombCompressed).digest('hex').slice(0, 8);
  const jsonBombCode = `${DECK_CODE_PREFIX}${jsonBombCompressed.toString('base64url')}.${jsonBombChecksum}`;
  assert.throws(() => decodeDeckCode(jsonBombCode), /size|limit|256|262144|large/i);
});
