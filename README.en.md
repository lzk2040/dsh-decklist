<p align="center">
  <img src="./docs/assets/icon-180.png" width="96" height="96" alt="dsh-decklist icon" />
</p>

# `@qingfeng155/dsh-decklist` — Scene Loadout Switcher & Redacted Decklist Manager for DeepSeek Harness

[简体中文](README.md) | **English**

> **Community Disclaimer:** `@qingfeng155/dsh-decklist` is an independent, community-built third-party plugin for DeepSeek Harness (DSH). It is **not** an official DeepSeek product.

**Stop burning Token tax on 30 always-on plugins, and share your DSH setup safely in one line.**

`dsh-decklist` brings two high-frequency capabilities to DeepSeek Harness with **zero external runtime dependencies** and **zero Agent Tool Token tax**:

1. **1-Second HMR Scene Hot-Switching (Loadouts)** — Group installed plugins into named scenes (e.g. *Minimal Coding*, *Deep Research*, *Vision*) and toggle whole sets via `cordis.patch.yml` without restarting DSH. Official `@deepseek-ai/*`, `dsh-decklist` itself, and user-pinned core plugins are always protected.
2. **Redacted Shareable Decklists (`decklist.v1` + `DSHDECK1:` Share Codes)** — Export a chosen subset of plugins with locked versions and automatically redacted non-sensitive config (stripping API keys, tokens, OS home paths, private IPs, and local `file:`/`link:` specs). Recipients paste a `DSHDECK1:` code, JSON, or HTTPS URL to preview a `terraform plan`-style Diff + conflict check, snapshot automatically before write, apply incrementally, and cleanly uninstall a deck exclusively or roll back to any snapshot.

---

## Core Highlights

- **Zero Runtime Dependencies**: Pure Node.js `>= 20.0.0` ESM + host React (no build step, no supply-chain bloat).
- **Zero Agent Tool Token Tax**: Registers `0` tools to the LLM — zero per-turn prompt overhead.
- **Comment-Preserving `cordis.patch.yml` Editor**: Line-level in-place updates preserve BOM, CRLF/LF, comments, and custom `config:` blocks, guarantee zero duplicate Cordis IDs, and refuse blind writes on malformed comment lines.
- **Strict Security Boundaries**:
  - Loopback-only HTTP host (`/api/dsh-decklist/*`), `Sec-Fetch-Site: cross-site` blocking, strict `Origin` allowlist (`dsh-app:` / local `http:`/`https:`), and mandatory `X-DSH-Decklist-Intent: write` CSRF header on all `POST` endpoints.
  - `allowLocalFile: false` enforced on HTTP `/plan` and `/apply` (UI reads local `.json` files via browser `FileReader`).
  - HTTPS-only remote fetch with fail-closed SSRF IP checks (IPv4/IPv6 private, loopback, link-local, CGNAT, IPv4-mapped IPv6) across every redirect hop, `256 KiB` cap, and `10s` timeout.
  - `DSHDECK1:` codec verifies SHA-256 checksum before inflating and caps inflated output at `256 KiB` against zip bombs.
  - All CLI installs execute with `shell: false` (never shell string interpolation) and fall back to copyable manual commands when CLI is unavailable.
- **Dual UI + Offline Emergency CLI**: Manage visually inside **Settings → 卡组配装**, or recover from a broken plugin straight from the terminal via `dsh-decklist rollback <snapshotId>`.

---

## Screenshots

### 1. Local Decks & Redacted Export (`Settings → 卡组配装`)
![Settings Decks and Redacted Export](./docs/assets/settings-decks.png)

### 2. Import & Plan Preflight (Diff + Conflict Detection)
![Import Plan Diff and Conflict Preflight](./docs/assets/settings-import-plan.png)

### 3. Offline Emergency CLI
![Offline CLI Demo](./docs/assets/cli-decklist.png)

---

## Installation

### 1. As a DeepSeek Harness Plugin

```bash
dsh plugin --profile desktop add @qingfeng155/dsh-decklist
```

Restart DSH and open **Settings → 卡组配装**.

### 2. Offline Emergency CLI

```bash
# List saved decks, presets, and imported deck ledger
npx @qingfeng155/dsh-decklist list --profile desktop

# Hot-switch to minimal core-only mode (or preview with --dry-run)
npx @qingfeng155/dsh-decklist switch core-only --profile desktop

# Export selected plugins with automatic redaction + DSHDECK1 share code
npx @qingfeng155/dsh-decklist export --name "Minimal Coding" --plugins pkg-a,pkg-b --code

# Plan / Apply a shared decklist (supports DSHDECK1: code, local .json, or HTTPS URL)
npx @qingfeng155/dsh-decklist plan "DSHDECK1:..." --profile desktop
npx @qingfeng155/dsh-decklist apply "DSHDECK1:..." --profile desktop

# Exclusively uninstall an imported deck (disable or remove declaration; keeps offline rollback reversible)
npx @qingfeng155/dsh-decklist uninstall <deckId> --profile desktop --mode disable

# Inspect snapshots and roll back in one command
npx @qingfeng155/dsh-decklist snapshots --profile desktop
npx @qingfeng155/dsh-decklist rollback <snapshotId> --profile desktop
```

---

## Roadmap (v2+)

`decklist.v1` reserves `extensions: {}` for seamless forward compatibility once MVP demand is validated:

- **v2.0 — Skills & MCP Sync (`extensions.skills` / `extensions.mcp`)**: Optional packaging of `SKILL.md` directories and declarative MCP Server configs with cross-platform `${ENV:VAR}` placeholders and local binary preflight checks.
- **v2.1 — Ecosystem Integrations**: Optional compatibility badges from `dsh-plugin-radar` in Plan views and estimated Token-tax summaries with sister plugin `@qingfeng155/dsh-checkup`.
- **v2.2 — Distribution & Updates**: `decklist update` version-drift checks and one-click Markdown share cards for blogs/READMEs.

---

## Development & Tests

```bash
npm test
```

## License

MIT © [lzk2040](https://github.com/lzk2040)
