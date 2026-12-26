# Changelog

All notable changes to `@qingfeng155/dsh-decklist` will be documented in this file.

## [0.1.0] - 2026-12-26

### Added
- **HMR Scene Hot-Switching (`switch`)**: Switch named plugin decks in ~1s via comment-preserving line-level `cordis.patch.yml` editing (zero duplicate Cordis IDs, BOM/CRLF preservation, broken comment guard), with mandatory protection for official `@deepseek-ai/*`, self, and user-pinned plugins.
- **Redacted Export & `DSHDECK1:` Share Codes (`export`)**: Lock installed versions, skip local `file:`/`link:` packages with warnings, recursively scrub secrets/tokens/OS home paths/private IPs, and encode tamper-checked compressed `DSHDECK1:<base64url>.<sha256_8>` share codes (256 KiB inflate bomb guard).
- **Additive Plan/Apply & Exclusive Uninstall (`plan`, `apply`, `uninstall`)**: Preview categorized diffs and scope/Cordis-ID conflicts before applying; additive by default with opt-in exclusive switch and opt-in version alignment; provenance ledger tracks per-deck ownership for exclusive uninstall (`disable` / `remove` modes) without deleting `node_modules`.
- **Mandatory Pre-Write Snapshots & Rollback (`snapshots`, `rollback`)**: Atomic backup and restoration of `package.json`, `cordis.patch.yml`, and `state.json` with path-traversal protection.
- **Built-in Safe Starter Presets**: 3 dynamic local templates (`core-only`, `all-installed`, `coding-auto`) + 1 static self-authored demo (`sister-safety-demo`).
- **Dual Interface**: Zero-build host-React Settings UI panel (`settings.section` slot `dsh-decklist`, label `卡组配装`) with loopback/Origin/CSRF protection + offline emergency CLI (`dsh-decklist`).
- **Zero Runtime Dependencies & Zero Agent Tool Token Tax**: Pure Node.js `>= 20.0.0` ESM, 91 automated tests passing across 5 suites.
