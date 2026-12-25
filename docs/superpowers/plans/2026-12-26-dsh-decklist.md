# `dsh-decklist` Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build `@qingfeng155/dsh-decklist`, a zero-dependency DeepSeek Harness plugin providing 1-second HMR scene hot-switching (`cordis.patch.yml`), redacted shareable decklist recipes (`decklist.v1` + `DSHDECK1:` codes), safe additive Plan/Apply with conflict preflight, snapshot rollback, Settings UI, and offline CLI.

**Architecture:** Pure Node.js ESM core engine (`src/core/`) operating strictly on `~/.dsh/profiles/<profile>/` (`package.json`, `cordis.patch.yml`) and `~/.dsh/decklist/profiles/<profile>/` (`state.json`, `snapshots/`), exposed through a loopback/CSRF-guarded Cordis HTTP host (`src/host/index.js`), a zero-build host-React Settings UI (`src/client/index.js`), and an offline emergency CLI (`src/cli/index.js`). All write operations take a mandatory pre-write snapshot and preserve user comments and existing `cordis.patch.yml` entries without introducing duplicate Cordis IDs.

**Tech Stack:** Node.js `>= 20.0.0` (ESM, built-in `node:test`, `node:assert/strict`, `node:fs`, `node:path`, `node:os`, `node:zlib`, `node:crypto`, `node:child_process`, `node:dns/promises`), host React (`window.__ModuleLoader__.load` + `require('react')`), zero runtime npm dependencies.

**Spec:** `docs/superpowers/specs/2026-12-26-dsh-decklist-design.md`

## Global Constraints

- Node.js `>= 20.0.0`, `"type": "module"`, zero runtime `dependencies` (only Node built-in modules + host React in client).
- Package name `@qingfeng155/dsh-decklist`, GitHub repo `lzk2040/dsh-decklist`, DSH engines `>=0.2.1-rc.2 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0`.
- Zero Agent Tool Token tax: registers 0 tools to the LLM.
- Cross-platform support: Windows (CRLF, spaces & CJK paths), macOS, Linux; all CLI subprocess calls use `execFile`/`spawn(..., { shell: false })`.
- Strict package allowlist in `decklist.v1`: valid npm package names + valid semver only; max JSON/inflated payload `256 KB`; max `100` plugins.
- Host HTTP API prefix `/api/dsh-decklist`; loopback-only (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`), `Sec-Fetch-Site: cross-site` blocked, local `Origin` check, `POST` requires `X-DSH-Decklist-Intent: write`, body cap `256 KB`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`.
- All tests run with `node --test` against isolated temp `DSH_HOME` directories, never touching real user `~/.dsh`.

## Review Focus

1. **Windows CRLF (`\r\n`) + BOM + comment-swallowed `- id:` line in `cordis.patch.yml`**: Line-level editing must preserve CRLF endings and refuse blind writes when a `# ... - id:` swallowed line is detected (tested in Task 3).
2. **Zip-bomb / oversized or tampered `DSHDECK1:` payload**: Decoding a valid-checksum payload that inflates past `256 KB` must fail cleanly before JSON parsing, never OOM (tested in Task 2).
3. **SSRF via IPv4-mapped IPv6 (`::ffff:127.0.0.1`), link-local (`169.254.169.254`), private ranges, or cross-host redirect to private IP**: `fetchRemoteDecklist` must block all private/loopback IPs before request and across every redirect hop (tested in Task 5).
4. **Uninstall reference counting across `appliedDecks` + `pinned` vs local "All Enabled" scene**: Uninstalling an imported deck must NOT be blocked by local scene decks in `decks`, MUST protect plugins shared with another `appliedDeck` or `pinned`, and re-applying the same deck must preserve original ownership (tested in Task 6).
5. **User-authored `- id:` entry outside managed block + bundles-only plugin with no `cordisId`**: `switchDeck` must update existing `- id:` in-place (0 duplicate IDs), leave `package.json` untouched by default, and report `requiresRestartBundleEdit` unless `allowBundleEdit: true` (tested in Task 4).

---

### Task 1: Project Scaffolding & DSH Environment Reader

**Files:**
- Create: `package.json`
- Create: `cordis.patch.yml`
- Create: `.gitignore`
- Create: `LICENSE`
- Create: `src/core/dsh-env.js`
- Test: `test/dsh-env.test.js`

**Interfaces:**
- Consumes: Node built-ins (`node:fs`, `node:path`, `node:os`).
- Produces (`src/core/dsh-env.js`):
  - `SELF_PACKAGE_NAMES`: `Set<string>` (`@qingfeng155/dsh-decklist`, `dsh-decklist`)
  - `resolveDshHome(customHome?: string): string`
  - `readJsonSafe(filePath: string): { data: any | null, error: Error | null }`
  - `listProfiles(dshHome: string): string[]`
  - `selectDefaultProfile(dshHome: string, requestedProfile?: string): string | null`
  - `isOfficialPackage(pkgName: string): boolean`
  - `isSelfPackage(pkgName: string): boolean`
  - `getBarePackageName(pkgName: string): string`
  - `resolvePluginDir(profileDir: string, pkgName: string, versionSpec: string): string`
  - `parseCordisPatch(patchPath: string): { exists: boolean, raw: string, eol: '\r\n' | '\n', lines: string[], entries: Array<{ id: string, name: string | null, lineNo: number, endLineNo: number, indent: number, disabled: boolean | null, hasConfig: boolean, inManagedBlock: boolean }>, brokenCommentLines: Array<{ lineNo: number, text: string }> }`
  - `resolvePluginCordisIds(pluginDir: string, pluginPkg: object | null): string[]`
  - `loadProfileContext(dshHome: string, profileName: string): ProfileContext` (each plugin includes `name`, `bareName`, `versionSpec`, `installedVersion`, `official`, `isSelf`, `inBundles`, `cordisIds`, `patchDisabled`, `effectiveEnabled`, `isLocalSpec`, `dir`, `exists`, `pkg`)

- [ ] **Step 1: Create package metadata files (`package.json`, `cordis.patch.yml`, `.gitignore`, `LICENSE`)**

  Configure `package.json` with name `@qingfeng155/dsh-decklist`, version `0.1.0`, `"type": "module"`, zero `dependencies`, `main: "./src/host/index.js"`, `bin: { "dsh-decklist": "src/cli/index.js" }`, `exports` (`.`, `./core`, `./client`, `./cli`, `./cordis.patch.yml`, `./package.json`), `dsh.bundle.patch: "./cordis.patch.yml"`, `dsh.client: { platform: "web", immediately: true, inject: ["@deepseek-ai/dsh-client-ui-settings"] }`, `engines.node: ">=20.0.0"`, `engines.dsh: ">=0.2.1-rc.2 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0"`, `scripts.test: "node --test"`. Configure `cordis.patch.yml` with `- insert: [{ id: dsh-decklist, name: '@qingfeng155/dsh-decklist', config: { enabled: true } }]`. Add MIT `LICENSE` (`lzk2040`) and `.gitignore` (`node_modules/`, `*.tgz`, `.DS_Store`, `coverage/`).

- [ ] **Step 2: Write failing tests in `test/dsh-env.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadProfileContext,
  parseCordisPatch,
  selectDefaultProfile,
  resolvePluginCordisIds,
} from '../src/core/dsh-env.js';

test('selectDefaultProfile prefers desktop over web and parses cordisIds + patchDisabled', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-decklist-env-'));
  // Setup profiles/web & profiles/desktop with package.json, plugin cordis.patch.yml, and profile cordis.patch.yml disabling plugin-a
  // Assert selectDefaultProfile(tmp) === 'desktop'
  // Assert plugin-a has cordisIds: ['plugin-a'], inBundles: true, patchDisabled: true, effectiveEnabled: false
  // Assert @deepseek-ai/core has official: true, @qingfeng155/dsh-decklist has isSelf: true
});

test('parseCordisPatch detects broken comment-swallowed - id: lines and CRLF eol', () => {
  // Write CRLF cordis.patch.yml containing "# comment - id: broken"
  // Assert eol === '\r\n' and brokenCommentLines.length === 1
});
```

- [ ] **Step 3: Run test to verify it fails**

  Run: `node --test test/dsh-env.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND` for `../src/core/dsh-env.js`)

- [ ] **Step 4: Implement `src/core/dsh-env.js`**

  Implement all exported functions in `Interfaces.Produces`. For `resolvePluginCordisIds`, check `pluginPkg?.dsh?.bundle?.patch` (default `cordis.patch.yml`) inside `pluginDir` and collect all `- id:` values found. For `parseCordisPatch`, detect `\r\n` vs `\n`, track managed block markers (`# >>> dsh-decklist managed start` / `# <<< dsh-decklist managed end`), parse each `- id:` block's `endLineNo`, `name`, `disabled`, and `hasConfig`. Compute `effectiveEnabled = inBundles && !patchDisabled` (and `isLocalSpec = versionSpec.startsWith('file:') || versionSpec.startsWith('link:')`).

- [ ] **Step 5: Run test to verify it passes**

  Run: `node --test test/dsh-env.test.js`
  Expected: PASS (all tests green)

- [ ] **Step 6: Commit**

```bash
git add package.json cordis.patch.yml .gitignore LICENSE src/core/dsh-env.js test/dsh-env.test.js
git commit -m "feat: scaffold dsh-decklist package and DSH environment reader"
```

---

### Task 2: Decklist Schema, Redaction Engine & `DSHDECK1` Codec

**Files:**
- Create: `src/core/schema.js`
- Create: `src/core/redact.js`
- Create: `src/core/deck-code.js`
- Test: `test/schema-redact-code.test.js`

**Interfaces:**
- Consumes: Node built-ins (`node:zlib`, `node:crypto`).
- Produces:
  - `src/core/schema.js`:
    - `MAX_DECKLIST_BYTES = 256 * 1024`, `MAX_DECKLIST_PLUGINS = 100`
    - `isValidNpmPackageName(name: string): boolean`
    - `isValidVersionSpec(ver: string): boolean`
    - `validateDecklist(input: unknown): { ok: true, decklist: DecklistV1 } | { ok: false, errors: string[] }`
  - `src/core/redact.js`:
    - `redactConfigObject(pluginName: string, config: unknown): { config: Record<string, any>, redactions: Array<{ plugin: string, keyPath: string, reason: string }> }`
    - `extractSimpleYamlConfig(patchLines: string[], entry: PatchEntry): { ok: boolean, config: Record<string, any> | null, reason?: string }`
  - `src/core/deck-code.js`:
    - `DECK_CODE_PREFIX = 'DSHDECK1:'`
    - `isDeckCode(text: string): boolean`
    - `encodeDeckCode(decklist: DecklistV1): string`
    - `decodeDeckCode(code: string): DecklistV1`

- [ ] **Step 1: Write failing tests in `test/schema-redact-code.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { validateDecklist, isValidNpmPackageName, isValidVersionSpec } from '../src/core/schema.js';
import { redactConfigObject, extractSimpleYamlConfig } from '../src/core/redact.js';
import { encodeDeckCode, decodeDeckCode } from '../src/core/deck-code.js';

test('validateDecklist accepts valid decklist.v1 and rejects file:/link:/injection/oversized', () => {
  // Valid npm scoped & unscoped packages pass
  // Rejects file:../x, link:/tmp/a, "pkg; rm -rf", version "--registry=http://evil", >100 plugins
});

test('redactConfigObject strips sensitive keys, sk-/ghp_ secrets, Windows/Unix user paths, and private IPs', () => {
  // Input includes apiKey, nested webhookToken, "sk-1234567890abcdef", "C:\\Users\\Alice\\secret", "/home/bob/data", "http://192.168.1.5:8080", and safe boolean/number/string fields
  // Assert only safe fields remain and redactions[] lists each stripped keyPath with reason
});

test('encodeDeckCode / decodeDeckCode round-trips and rejects tampered checksum or >256KB zip bomb', () => {
  // Round-trip a valid decklist -> startsWith('DSHDECK1:') -> decodes identically
  // Tamper 1 char -> throws checksum error
  // Review Focus #2: compress a 300KB repeated buffer with valid sha256 suffix -> decodeDeckCode throws size limit error before JSON.parse
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/schema-redact-code.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/core/schema.js`, `src/core/redact.js`, and `src/core/deck-code.js`**

  - `schema.js`: enforce `schemaVersion === 1`, `id` slug, `name` string, npm regex `^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$`, strict semver/range regex (`^(?:latest|\*|[~^]?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$`), size `<= 256 * 1024` bytes, plugins `<= 100`, deduplicate check, optional `extensions` object preserved.
  - `redact.js`: recursive walker matching sensitive key regex `/(?:key|token|secret|pass|passwd|pwd|auth|cookie|credential|private|webhook|bearer|session|cert)/i` and value patterns (`sk-`, `ghp_`, `gho_`, `github_pat_`, `xoxb-`, `AIza`, `AKIA`, `Bearer `, OS user home paths, URLs with embedded credentials or RFC1918/loopback IPs). `extractSimpleYamlConfig` conservatively parses only simple flat/shallow scalar key-value pairs under `config:`; returns `{ ok: false, config: null, reason: 'complex-yaml' }` on multiline/anchor/tag YAML so nothing unsafe is guessed.
  - `deck-code.js`: compact JSON → `zlib.deflateRawSync(buf, { level: 9 })` → base64url → `DSHDECK1:<b64>.<sha256_8>`. On decode, verify prefix + 8-hex sha256 against raw compressed bytes, then use `zlib.inflateRawSync(raw, { maxOutputLength: MAX_DECKLIST_BYTES })`, then `JSON.parse` + `validateDecklist`.

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/schema-redact-code.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/schema.js src/core/redact.js src/core/deck-code.js test/schema-redact-code.test.js
git commit -m "feat: add decklist.v1 schema validator, redaction engine, and DSHDECK1 codec"
```

---

### Task 3: Comment-Preserving `cordis.patch.yml` Editor & Snapshot Rollback

**Files:**
- Create: `src/core/patch-editor.js`
- Create: `src/core/snapshot.js`
- Test: `test/patch-editor-snapshot.test.js`

**Interfaces:**
- Consumes: `src/core/dsh-env.js` (`parseCordisPatch`, `resolveDshHome`).
- Produces:
  - `src/core/patch-editor.js`:
    - `MANAGED_START = '# >>> dsh-decklist managed start'`
    - `MANAGED_END = '# <<< dsh-decklist managed end'`
    - `applyPatchMutations(rawContent: string, mutations: Array<{ cordisId: string, disabled?: boolean, seedConfig?: Record<string, any> | null, removeSeeded?: boolean }>): { content: string, changed: boolean, updatedInPlace: string[], managedWritten: string[], seededConfigs: string[] }`
  - `src/core/snapshot.js`:
    - `getDecklistProfileDir(dshHome: string, profileName: string): string`
    - `createSnapshot({ dshHome, profileName, action, summary, deckId? }): { id, snapDir, meta }`
    - `listSnapshots(dshHome: string, profileName: string): SnapshotMeta[]`
    - `rollbackSnapshot({ dshHome, profileName, snapshotId }): { snapshotId, restoredFiles: string[], summary: string }`

- [ ] **Step 1: Write failing tests in `test/patch-editor-snapshot.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyPatchMutations, MANAGED_START, MANAGED_END } from '../src/core/patch-editor.js';
import { createSnapshot, listSnapshots, rollbackSnapshot } from '../src/core/snapshot.js';

test('applyPatchMutations updates existing user - id: in-place without duplicating IDs and preserves comments + CRLF', () => {
  // Review Focus #1: input uses \r\n, has user comments, custom config: block under `- id: alpha`, no managed block
  // Mutate alpha -> disabled: true, beta (new) -> disabled: true, gamma (new) -> disabled: false + seedConfig: { theme: 'dark', retries: 2 }
  // Assert output preserves \r\n, preserves user comments & alpha's config:, has ONLY ONE `- id: alpha` (zero duplicate IDs), puts beta & gamma inside MANAGED_START..MANAGED_END
});

test('applyPatchMutations refuses blind write when comment swallows - id: line', () => {
  // Review Focus #1: input contains "# broken - id: foo"
  // Assert applyPatchMutations throws clear error mentioning broken comment line
});

test('applyPatchMutations never overwrites existing user config even when seedConfig is passed', () => {
  // User already has `- id: alpha` with `config:\n  apiKey: secret`
  // Mutate alpha with seedConfig: { foo: 'bar' } -> assert user apiKey untouched and alpha not in seededConfigs
});

test('createSnapshot / listSnapshots / rollbackSnapshot restores package.json, cordis.patch.yml, and state.json', () => {
  // Create snapshot, modify all three files, rollback -> assert exact byte-for-byte restoration
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/patch-editor-snapshot.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/core/patch-editor.js` and `src/core/snapshot.js`**

  - `patch-editor.js`: preserve original BOM & EOL (`\r\n` vs `\n`); reject if `brokenCommentLines.length > 0`. For each mutation: if `- id: <cordisId>` exists anywhere in the file, update its `disabled:` line in-place (or insert `  disabled: <bool>` directly beneath `- id:` matching sibling indent) and NEVER emit a second `- id:` or overwrite its `config:`; if absent, insert/update inside `# >>> dsh-decklist managed start` .. `# <<< dsh-decklist managed end` (creating the block at EOF if needed), optionally emitting a simple flat JSON-safe `config:` block for `seedConfig`. When `removeSeeded: true`, remove that entry from the managed block only.
  - `snapshot.js`: store snapshots under `~/.dsh/decklist/profiles/<profile>/snapshots/<timestamp>-<rand6>/`, backing up `package.json`, `cordis.patch.yml`, and `state.json` (plus `meta.json` recording which files existed so rollback removes newly created files if they did not exist pre-snapshot).

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/patch-editor-snapshot.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/patch-editor.js src/core/snapshot.js test/patch-editor-snapshot.test.js
git commit -m "feat: add comment-preserving cordis.patch.yml editor and snapshot rollback"
```

---

### Task 4: State Store, Starter Presets & Scene Hot-Switcher

**Files:**
- Create: `src/core/store.js`
- Create: `src/core/presets.js`
- Create: `src/core/switcher.js`
- Test: `test/switcher-store-presets.test.js`

**Interfaces:**
- Consumes: `src/core/dsh-env.js`, `src/core/patch-editor.js`, `src/core/snapshot.js`.
- Produces:
  - `src/core/store.js`:
    - `loadState(dshHome: string, profileName: string): DecklistState` (`{ version: 1, activeDeckId: string | null, pinned: string[], decks: LocalDeck[], appliedDecks: Record<string, AppliedDeckRecord> }`)
    - `saveState(dshHome: string, profileName: string, state: DecklistState): void`
    - `upsertLocalDeck(state, deck): DecklistState`
    - `deleteLocalDeck(state, deckId): DecklistState`
    - `setPinnedPackages(state, pinned: string[]): DecklistState`
  - `src/core/presets.js`:
    - `getBuiltInPresets(profileCtx): Array<PresetDescriptor>` (returns 3 dynamic local templates: `core-only`, `all-installed`, `coding-auto` + 1 static `decklist.v1` demo: `sister-safety-demo` referencing only `@qingfeng155/dsh-checkup`)
  - `src/core/switcher.js`:
    - `switchDeck({ dshHome, profile, deckId, plugins?, dryRun?, allowBundleEdit? }): SwitchResult` (`{ profile, deckId, dryRun, changed, snapshotId, enabled: string[], disabled: string[], protectedSkipped: string[], requiresRestartBundleEdit: string[], hmrHotApplied: boolean }`)

- [ ] **Step 1: Write failing tests in `test/switcher-store-presets.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { loadState, saveState, upsertLocalDeck, setPinnedPackages } from '../src/core/store.js';
import { getBuiltInPresets } from '../src/core/presets.js';
import { switchDeck } from '../src/core/switcher.js';

test('switchDeck protects official, self, and pinned plugins; updates existing - id: in-place; flags bundles-only plugins without mutating package.json', () => {
  // Review Focus #5:
  // Profile has: @deepseek-ai/core, @qingfeng155/dsh-decklist, pinned-pkg (in state.pinned),
  // existing-user-pkg (already in cordis.patch.yml outside managed block),
  // target-pkg (in deck), unresolvable-bundle-pkg (no cordisId, not in dsh.profile.bundles)
  // Run switchDeck({ deckId: 'coding' }) with default allowBundleEdit: false
  // Assert snapshot created, official/self/pinned remain enabled, existing-user-pkg disabled IN-PLACE (zero duplicate IDs),
  // package.json unchanged, requiresRestartBundleEdit includes unresolvable-bundle-pkg
  // Run again with allowBundleEdit: true -> package.json dsh.profile.bundles updated
});

test('getBuiltInPresets returns 3 dynamic templates + 1 static sister-safety-demo with zero third-party packages', () => {
  // Assert 4 presets returned; static preset contains only '@qingfeng155/dsh-checkup'; coding-auto selects local dev-keyword plugins
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/switcher-store-presets.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/core/store.js`, `src/core/presets.js`, and `src/core/switcher.js`**

  - `store.js`: atomic write (`write temp + rename`) for `~/.dsh/decklist/profiles/<profile>/state.json`, default pinned includes `[]` (official + self are always implicitly protected).
  - `presets.js`: generate `core-only` (0 extra third-party plugins), `all-installed` (all non-official installed plugins), `coding-auto` (installed non-official plugins whose `pkg.keywords` or `name` matches `/git|code|dev|debug|doctor|checkup|test|lint|diff/i`), and static `sister-safety-demo` (`decklist.v1` containing only `@qingfeng155/dsh-checkup`).
  - `switcher.js`: resolve deck from `state.decks`, built-in dynamic presets (`core-only`, `all-installed`, `coding-auto`), or explicit `plugins[]`; compute desired enable/disable sets; guard official/self/pinned; separate HMR-switchable plugins (resolvable `cordisId` & in `bundles`) from `requiresRestartBundleEdit`; take pre-write snapshot unless `dryRun`; mutate `cordis.patch.yml` via `applyPatchMutations` and update `state.activeDeckId`.

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/switcher-store-presets.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/store.js src/core/presets.js src/core/switcher.js test/switcher-store-presets.test.js
git commit -m "feat: add deck state store, safe built-in presets, and HMR scene hot-switcher"
```

---

### Task 5: Redacted Exporter, SSRF-Safe Remote Fetch & Plan/Conflict Preflight

**Files:**
- Create: `src/core/exporter.js`
- Create: `src/core/remote-fetch.js`
- Create: `src/core/planner.js`
- Test: `test/exporter-fetch-planner.test.js`

**Interfaces:**
- Consumes: `src/core/dsh-env.js`, `src/core/schema.js`, `src/core/redact.js`, `src/core/deck-code.js`.
- Produces:
  - `src/core/exporter.js`:
    - `exportDecklist({ dshHome, profile, id, name, description?, author?, tags?, plugins, includeConfig? }): { decklist: DecklistV1, deckCode: string, redactions: RedactionItem[], skippedLocal: Array<{ package: string, versionSpec: string, reason: string }>, warnings: string[] }`
  - `src/core/remote-fetch.js`:
    - `isPrivateIp(ip: string): boolean`
    - `fetchRemoteDecklist(urlString: string, { lookup?, fetchImpl?, timeoutMs?, maxBytes? }?): Promise<string>`
  - `src/core/planner.js`:
    - `resolveDecklistInput(source: string | object, opts?): Promise<{ decklist: DecklistV1, sourceType: 'object' | 'json' | 'code' | 'file' | 'url' }>`
    - `planDecklist({ dshHome, profile, source, lookup?, fetchImpl? }): Promise<DeckPlan>` (`{ profile, sourceType, decklist, summary, items: { already_installed, to_enable, to_install, version_diff, config_to_seed, config_skipped_existing, skipped_unsafe }, conflicts: ConflictItem[] }`)

- [ ] **Step 1: Write failing tests in `test/exporter-fetch-planner.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { exportDecklist } from '../src/core/exporter.js';
import { isPrivateIp, fetchRemoteDecklist } from '../src/core/remote-fetch.js';
import { planDecklist } from '../src/core/planner.js';

test('exportDecklist locks versions, skips file:/link: packages, redacts secrets, and emits valid DSHDECK1 code', () => {
  // Profile has npm plugin with safe + secret config in cordis.patch.yml, plus a local file:../dev-plugin
  // Assert exported decklist omits file: package into skippedLocal, redacts apiKey into redactions[], and deckCode decodes cleanly
});

test('fetchRemoteDecklist blocks non-HTTPS, IPv4/IPv6 loopback, IPv4-mapped IPv6, private ranges, and redirects to private IPs', async () => {
  // Review Focus #3:
  // Assert isPrivateIp true for 127.0.0.1, 10.0.0.1, 172.16.0.1, 192.168.1.1, 169.254.169.254, ::1, ::ffff:127.0.0.1, fc00::1, fe80::1
  // Assert fetchRemoteDecklist rejects http://, rejects DNS resolving to ::ffff:127.0.0.1, rejects 302 redirect to host resolving to 169.254.169.254, and rejects >256KB body
});

test('planDecklist classifies already_installed, to_enable, to_install, version_diff, config_to_seed, config_skipped_existing, and scope conflicts', async () => {
  // Plan a decklist containing: an already-enabled matching pkg, a disabled pkg, a different-version pkg, a brand-new pkg with config,
  // and a pkg sharing bareName with a different-scope local pkg -> assert every bucket & conflict warning is populated accurately
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/exporter-fetch-planner.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/core/exporter.js`, `src/core/remote-fetch.js`, and `src/core/planner.js`**

  - `exporter.js`: validate requested plugins against `loadProfileContext`, skip `isLocalSpec` / `official` with clear warnings, lock to `installedVersion || versionSpec`, extract simple YAML config via `extractSimpleYamlConfig` + `redactConfigObject`, validate via `validateDecklist`, encode `DSHDECK1:`.
  - `remote-fetch.js`: enforce `https:` protocol, resolve all A/AAAA addresses via injectable `lookup` (default `dns.lookup(..., { all: true })`), reject if any IP matches `isPrivateIp`, disable auto-redirect (`redirect: 'manual'`) and manually follow up to 3 redirects re-validating protocol + DNS at every hop, stream-read with strict `256 KB` cap and `AbortSignal.timeout(10000)`.
  - `planner.js`: auto-detect object / `DSHDECK1:` / inline JSON / `https://` URL / local file path; compare against `loadProfileContext`; check bare-name different-scope collisions and duplicate `cordisId` collisions; classify config seeding (`config_to_seed` only for brand-new packages with no existing `- id:` entry, else `config_skipped_existing`).

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/exporter-fetch-planner.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/exporter.js src/core/remote-fetch.js src/core/planner.js test/exporter-fetch-planner.test.js
git commit -m "feat: add redacted exporter, SSRF-safe remote fetcher, and plan/conflict engine"
```

---

### Task 6: Safe Applier, Provenance Ledger & Exclusive Uninstaller

**Files:**
- Create: `src/core/applier.js`
- Create: `src/core/index.js`
- Test: `test/applier-uninstall.test.js`

**Interfaces:**
- Consumes: `src/core/dsh-env.js`, `src/core/patch-editor.js`, `src/core/snapshot.js`, `src/core/store.js`, `src/core/planner.js`, `src/core/switcher.js`.
- Produces (`src/core/applier.js` & re-exported via `src/core/index.js`):
  - `detectDshCli({ dshHome, env? }): { command: string, prefixArgs: string[] } | null`
  - `applyDecklist({ dshHome, profile, source, selectedPackages?, forceVersionPackages?, switchAfterApply?, dryRun?, manualCommandsOnly?, cliRunner?, lookup?, fetchImpl? }): Promise<ApplyResult>`
  - `uninstallDeck({ dshHome, profile, deckId, mode?: 'disable' | 'remove', dryRun? }): UninstallResult`

- [ ] **Step 1: Write failing tests in `test/applier-uninstall.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyDecklist, uninstallDeck, detectDshCli } from '../src/core/applier.js';

test('applyDecklist is additive by default, uses injected cliRunner without shell, seeds config only for new entries, and falls back to manualCommands when CLI missing', async () => {
  // Existing enabled plugin remains enabled; new plugin installed via mock cliRunner (verify args array, no shell)
  // Missing CLI -> returns manualCommands: ['dsh plugin --profile desktop add pkg@1.0.0'] without throwing
});

test('uninstallDeck checks ref-counts ONLY across other appliedDecks + pinned (ignoring local All-Enabled scene), re-disables enabledPackages, and stays 100% snapshot-reversible in both disable and remove modes', async () => {
  // Review Focus #4:
  // Local state has saved scene "all-enabled" containing every plugin, pinned: ['pinned-pkg']
  // Apply deck A (installs pkg-a-only + pkg-shared, enables preinstalled-disabled)
  // Apply deck B (references pkg-shared)
  // Re-apply deck A (verify original ownership preserved, not wiped)
  // Uninstall deck A (mode: 'disable'):
  //   - pkg-a-only disabled, preinstalled-disabled re-disabled
  //   - pkg-shared untouched (owned by deck B), pinned-pkg untouched
  //   - NOT blocked by local scene "all-enabled"
  //   - node_modules/pkg-a-only still exists -> rollbackSnapshot restores exact pre-uninstall state
  // Uninstall deck B (mode: 'remove'): removes pkg-shared from package.json dependencies & bundles, keeps node_modules intact for rollback
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/applier-uninstall.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/core/applier.js` and `src/core/index.js`**

  - `detectDshCli`: check `env.DSH_CLI`, then `PATH` (`dsh.cmd`/`dsh.exe` on Windows, `dsh` on POSIX), then `~/.dsh/dsh-runtimes/` bundled CLI; return `null` if unavailable.
  - `applyDecklist`: run `planDecklist`; filter by `selectedPackages` (default all valid items); if `dryRun`, return plan preview. Otherwise create snapshot; install `to_install` (plus opted-in `forceVersionPackages`) via `execFile(command, [...prefixArgs, 'plugin', '--profile', profileName, 'add', `${pkg}@${ver}`], { shell: false, timeout: 120000 })` or return `manualCommands` fallback; apply `cordis.patch.yml` enables + `config_to_seed` via `applyPatchMutations`; upsert deck into `state.decks` and merge ownership into `state.appliedDecks[deckId]` (preserving prior `installedPackages` on re-apply); if `switchAfterApply: true`, call `switchDeck`.
  - `uninstallDeck`: compute protected set = `official` ∪ `self` ∪ `state.pinned` ∪ union of packages referenced by all OTHER `state.appliedDecks` (explicitly NOT `state.decks`). Re-disable exclusive `enabledPackages`; disable (or in `mode === 'remove'`, also strip from `package.json` `dependencies` + `dsh.profile.bundles` without deleting `node_modules`) exclusive `installedPackages`; remove `seededConfigIds` from managed block; delete `state.appliedDecks[deckId]`.
  - `src/core/index.js`: export all core public APIs cleanly.

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/applier-uninstall.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/applier.js src/core/index.js test/applier-uninstall.test.js
git commit -m "feat: add additive decklist applier, provenance ledger, and exclusive uninstaller"
```

---

### Task 7: Secure Host HTTP Plugin & Offline CLI

**Files:**
- Create: `src/host/index.js`
- Create: `src/cli/index.js`
- Test: `test/host-cli.test.js`

**Interfaces:**
- Consumes: `src/core/index.js`.
- Produces:
  - `src/host/index.js`:
    - `name = 'dsh-decklist'`, `ROUTE_PREFIX = '/api/dsh-decklist'`, `WRITE_INTENT_HEADER = 'x-dsh-decklist-intent'`, `WRITE_INTENT_VALUE = 'write'`
    - `isAuthorizedRequest(req, { requireWriteIntent? }): { ok: boolean, status?: number, reason?: string }`
    - `handleDecklistRequest(ctx, req, res): Promise<void>` (routes: `GET /overview`, `GET /snapshots`, `POST /decks`, `POST /switch`, `POST /export`, `POST /plan`, `POST /apply`, `POST /uninstall`, `POST /rollback`)
    - `apply(ctx): void` (injects `webServer`, registers prefix route `/api/dsh-decklist`, registers 0 Agent tools)
  - `src/cli/index.js`:
    - `runCli(argv: string[], io?): Promise<number>` supporting `list`, `switch`, `export`, `plan`, `apply`, `uninstall`, `snapshots`, `rollback` with `--profile`, `--dry-run`, `--json`, `--code`, `--out`, `--mode`, `--allow-restart`, `--dsh-home`.

- [ ] **Step 1: Write failing tests in `test/host-cli.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import { isAuthorizedRequest, handleDecklistRequest, apply } from '../src/host/index.js';
import { runCli } from '../src/cli/index.js';

test('host security blocks non-loopback, cross-site, untrusted Origin, and POST without X-DSH-Decklist-Intent: write', async () => {
  // Verify 403 for remoteAddress 192.168.1.9, sec-fetch-site: cross-site, origin: https://evil.com, and POST missing intent header
  // Verify 200 on loopback GET /api/dsh-decklist/overview and POST /api/dsh-decklist/decks with valid intent header
  // Verify apply(ctx) registers /api/dsh-decklist prefix and zero agent tools
});

test('offline CLI runs export -> plan -> switch -> snapshots -> rollback end-to-end in temp DSH_HOME', async () => {
  // Run runCli(['export', ...]), runCli(['plan', code, '--json']), runCli(['switch', 'core-only']), runCli(['snapshots']), runCli(['rollback', snapId])
  // Assert exit code 0 and expected stdout/state restoration
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/host-cli.test.js`
  Expected: FAIL (`ERR_MODULE_NOT_FOUND`)

- [ ] **Step 3: Implement `src/host/index.js` and `src/cli/index.js`**

  - `src/host/index.js`: mirror `dsh-checkup`'s proven loopback + `Sec-Fetch-Site` + local `Origin` + `X-DSH-Decklist-Intent: write` security gate, `MAX_BODY_BYTES = 256 * 1024`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and wire all 9 endpoints to `src/core/index.js`.
  - `src/cli/index.js`: add `#!/usr/bin/env node`, zero-dependency arg parser, clean human-readable output + `--json` mode, exit code `0` on success / `1` on error; invoke `runCli(process.argv.slice(2))` only when executed as main entry.

- [ ] **Step 4: Run test to verify it passes**

  Run: `node --test test/host-cli.test.js`
  Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/host/index.js src/cli/index.js test/host-cli.test.js
git commit -m "feat: add secure Cordis HTTP host API and offline CLI"
```

---

### Task 8: Settings UI Panel, README & End-to-End Verification

**Files:**
- Create: `src/client/index.js`
- Create: `README.md`
- Test: `test/client-contract.test.js`

**Interfaces:**
- Consumes: `/api/dsh-decklist/*` endpoints (with `X-DSH-Decklist-Intent: write` on POST) and DSH host `window.__ModuleLoader__.load` + `require('react')` + `ctx.slots.inject('settings.section', ...)`.
- Produces (`src/client/index.js`):
  - Cordis client plugin `{ name: 'dsh-decklist-client', inject: ['slots'], apply(ctx) }` registering `settings.section` with `id: 'dsh-decklist'`, `order: 56`, `label: () => '卡组配装'`.

- [ ] **Step 1: Write failing contract test in `test/client-contract.test.js`**

```js
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

test('client module registers settings.section slot id dsh-decklist via window.__ModuleLoader__.load', () => {
  // Evaluate src/client/index.js in a minimal vm sandbox mocking window.__ModuleLoader__, require('react'), and ctx.slots
  // Assert loaded id === '@qingfeng155/dsh-decklist', slot id === 'dsh-decklist', label() === '卡组配装', and DecklistSettingsPage is a function
});
```

- [ ] **Step 2: Run test to verify it fails**

  Run: `node --test test/client-contract.test.js`
  Expected: FAIL (`ENOENT` for `src/client/index.js`)

- [ ] **Step 3: Implement `src/client/index.js` and `README.md`**

  - `src/client/index.js`: zero-build ES script using `React.createElement` with 3 clean tabs:
    1. **我的卡组（Decks）**: profile selector, pinned-core lock bar, deck cards grid (active badge, plugin count, 1-click Hot Switch, Edit, Export modal showing `DSHDECK1:` copy button + JSON download + redaction details), "+ 从当前启用插件新建卡组", and collapsible built-in starter templates.
    2. **导入与抄作业（Import & Plan）**: textarea/URL input for `DSHDECK1:` / JSON / HTTPS URL, "预演 Plan" button, categorized Diff preview with checkboxes (plus opt-in "套用后切为独占卡组" & "强制对齐版本"), "快照并安全套用" button, manual command fallback box, and Imported Decks ledger with 1-click "整组卸载" (dry-run preview + confirm).
    3. **快照回滚（Snapshots）**: chronological snapshot list with 1-click Rollback + offline CLI emergency tip.
  - `README.md`: crisp value prop, community third-party disclaimer (not official DeepSeek), feature overview, install & CLI examples, `decklist.v1` + `DSHDECK1:` format spec, security boundaries, and v2 Roadmap (Skills/MCP).

- [ ] **Step 4: Run full test suite & verify everything passes**

  Run: `node --test`
  Expected: PASS (0 failures across all 6 test files)

- [ ] **Step 5: Commit**

```bash
git add src/client/index.js README.md test/client-contract.test.js
git commit -m "feat: add Settings UI panel, client contract test, and README"
```
