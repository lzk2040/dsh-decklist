# @qingfeng155/dsh-decklist

Scene deck hot-switcher and redacted declarative decklist manager for **DeepSeek Harness (DSH)**.

> **Community Third-Party Plugin Disclaimer**  
> `@qingfeng155/dsh-decklist` is an independent, community-maintained third-party plugin. It is **not** an official DeepSeek product and is not affiliated with or endorsed by DeepSeek.

## Features

- **Zero Runtime Dependencies & Zero Build Step** — Pure Node.js (`>= 20.0.0`) ESM core/host/CLI plus a direct `window.__ModuleLoader__` React Settings UI (`settings.section`, `order: 56`, label `卡组配装`).
- **Zero Agent Token Tax** — Registers **0** Agent tools; everything runs through a hardened loopback HTTP API and an offline CLI.
- **HMR-Friendly Scene Hot-Switching** — Switches between saved decks and dynamic built-in presets (`core-only`, `all-installed`, `coding-auto`) by editing only `cordis.patch.yml` (comment-preserving managed block) without modifying `package.json` unless you opt into `--allow-restart` / bundle editing.
- **Redacted Export & `DSHDECK1:` Share Codes** — Exports clean `decklist.v1` JSON or compressed, checksummed `DSHDECK1:` strings while automatically stripping secrets, API keys, Bearer tokens, local user paths, URL credentials, private/loopback URLs, and `file:`/`link:` local specs.
- **Safe Additive Import & Conflict Preview (`plan` -> `apply`)** — Inspect `already_installed`, `to_enable`, `to_install`, `version_diff`, `config_to_seed`, `config_skipped_existing`, `skipped_unsafe`, and `conflicts[]` before touching disk. Existing user configs and installed versions are preserved by default.
- **Exclusive Provenance Uninstall** — Tracks what each imported deck installed, enabled, and seeded, reference-counting against `official` ∪ `self` ∪ `pinned` ∪ other `appliedDecks` (ignoring local scene shortcuts). Never deletes `node_modules` so rollbacks remain reversible.
- **Pre-Write Snapshots & One-Click Rollback** — Every mutating operation (`switch`, `apply`, `uninstall`) snapshots `package.json`, `cordis.patch.yml`, and `state.json` under `<dshHome>/decklist/profiles/<profile>/snapshots/`.

## Install

Requirements: Node.js `>= 20.0.0` and DSH `>=0.2.1-rc.2 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0`.

Install into a DSH profile:

```bash
dsh plugin --profile desktop add @qingfeng155/dsh-decklist
```

After restarting DSH, open **Settings → 卡组配装** (`DSH Decklist`).

You can also run the offline CLI without opening DSH:

```bash
npx @qingfeng155/dsh-decklist help
```

## Offline CLI Reference

```bash
# List saved decks, built-in presets, active deck, and applied provenance records
npx @qingfeng155/dsh-decklist list --profile desktop

# Preview or hot-switch to a saved deck or dynamic preset
npx @qingfeng155/dsh-decklist switch coding-auto --profile desktop --dry-run
npx @qingfeng155/dsh-decklist switch coding-auto --profile desktop
npx @qingfeng155/dsh-decklist switch my-deck --profile desktop --allow-restart

# Export redacted decklist.v1 JSON or DSHDECK1: share code
npx @qingfeng155/dsh-decklist export --profile desktop --id my-deck --name "My Deck" --out my-deck.decklist.json
npx @qingfeng155/dsh-decklist export --profile desktop --id my-deck --name "My Deck" --code
npx @qingfeng155/dsh-decklist export --profile desktop --id my-deck --name "My Deck" --plugins pkg-a,pkg-b --no-config

# Read-only preflight plan from file, HTTPS URL, or DSHDECK1: share code
npx @qingfeng155/dsh-decklist plan ./my-deck.decklist.json --profile desktop
npx @qingfeng155/dsh-decklist plan "DSHDECK1:..." --profile desktop --json

# Additively apply a decklist (creates pre-write snapshot first)
npx @qingfeng155/dsh-decklist apply ./my-deck.decklist.json --profile desktop --dry-run
npx @qingfeng155/dsh-decklist apply "DSHDECK1:..." --profile desktop --yes
npx @qingfeng155/dsh-decklist apply ./my-deck.decklist.json --profile desktop --manual-only --switch-after

# Uninstall an applied deck using exclusive provenance
npx @qingfeng155/dsh-decklist uninstall my-deck --profile desktop --mode disable
npx @qingfeng155/dsh-decklist uninstall my-deck --profile desktop --mode remove

# Emergency snapshot inspection and rollback
npx @qingfeng155/dsh-decklist snapshots --profile desktop
npx @qingfeng155/dsh-decklist rollback <snapshotId> --profile desktop
```

Key flags: `-p, --profile <name>`, `--dsh-home <path>`, `--dry-run`, `--json`, `--code`, `-o, --out <file>`, `--id <slug>`, `--name <title>`, `--description <text>`, `--author <name>`, `--tags <a,b>`, `--plugins <a,b>`, `--no-config`, `--mode <disable|remove>`, `--allow-restart`, `-y, --yes`, `--manual-only`, `--switch-after`.

## `decklist.v1` & `DSHDECK1:` Format

A `decklist.v1` document is a strict, validated JSON object (max `256 KiB`, max `100` plugins):

```json
{
  "schemaVersion": 1,
  "id": "sister-safety-demo",
  "name": "Sister Safety Demo",
  "description": "Sample safety decklist containing only @qingfeng155/dsh-checkup.",
  "tags": ["safety", "diagnostics", "demo"],
  "plugins": [
    {
      "package": "@qingfeng155/dsh-checkup",
      "version": "^0.4.0",
      "cordisId": "dsh-checkup"
    }
  ]
}
```

- **`DSHDECK1:` Share Code** — Encodes the canonicalized, key-sorted `decklist.v1` JSON with raw Deflate (level 9), `base64url`, and an 8-hex-char SHA-256 checksum: `DSHDECK1:<base64url>.<sha256_8>`. Decoding verifies the checksum and caps inflated size at `256 KiB` to block zip bombs.
- **Conservative Redaction** — Config extraction handles shallow simple YAML scalars (depth ≤ 3) and omits complex YAML blocks, sensitive keys (`key`, `token`, `secret`, `pass`, `auth`, `cookie`, `credential`, `private`, `webhook`, `bearer`, `session`, `cert`), secret prefixes (`sk-`, `ghp_`, `github_pat_`, `xoxb-`, `AIza`, `AKIA`, `Bearer `), OS home directory paths, URL credentials, and loopback/private network URLs. Every omission is returned in `redactions[]`.

## Security Boundaries

- **Zero Agent Tools** — Host plugin registers only the `/api/dsh-decklist` prefix route.
- **Loopback & CSRF Protection** — Requests are restricted to loopback addresses (`127.0.0.1`, `::1`, `::ffff:127.0.0.1`); missing `remoteAddress` fails closed. `Sec-Fetch-Site: cross-site` and untrusted `Origin` headers (including `Origin: null`) are rejected. Every `POST` requires `X-DSH-Decklist-Intent: write`.
- **No Local File Input Over HTTP** — `/plan` and `/apply` enforce `allowLocalFile: false` over HTTP (browser file imports read file contents client-side via `FileReader`).
- **SSRF-Safe Remote Fetch** — Remote decklist imports require `https://` URLs with DNS resolution checks blocking loopback, RFC 1918, link-local, CGNAT/private IPv4 & IPv6 ULA ranges, redirect limits, and payload size caps.
- **Strict Validation & Safe Execution** — Package names must match strict npm syntax (`<= 214` chars, no `..`, no `file:`/`link:`/`git:`/shell specs); versions allow only semver or `latest`/`*`. CLI invocations run with `shell: false` (Windows `.cmd`/`.bat` shims are unwrapped to Node + JS entrypoints).
- **Protected Core & Atomic Writes** — Official `@deepseek-ai/*` packages, `@qingfeng155/dsh-decklist` itself, and user-pinned packages are never disabled or uninstalled. Writes use atomic temp-file renames after creating a snapshot, and `uninstall` retains `node_modules` so rollback stays reversible.
- **Path Traversal Guards** — Profile names and snapshot IDs are strictly validated against directory traversal before any filesystem access.

## v2+ Roadmap

- **Skills & MCP Packaging** — Optional declarative slots `extensions.skills` and `extensions.mcp` (schema already reserves `extensions` as a validated JSON object in `decklist.v1`) so complete workspace setups can be shared alongside plugins.
- **Ecosystem Integration** — Deeper integration with sibling community tools **`dsh-plugin-radar`** (discovery & curation feeds) and **`dsh-checkup`** (pre-switch health/conflict scores and post-apply verification).

## Development

```bash
node --test
```

## License

MIT © [lzk2040](https://github.com/lzk2040/dsh-decklist)
