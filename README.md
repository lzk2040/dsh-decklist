<p align="center">
  <img src="./docs/assets/icon-180.png" width="96" height="96" alt="dsh-decklist icon" />
</p>

# `@qingfeng155/dsh-decklist` — DSH 卡组配装与脱敏配方管理器

**简体中文** | [English](README.en.md)

> **社区第三方插件声明**：`@qingfeng155/dsh-decklist` 是由社区独立开发维护的 DeepSeek Harness (DSH) 第三方插件，**并非 DeepSeek 官方产品**，亦无官方背书或隶属关系。

**告别“装了 30 个插件全开狂烧 Token 税”，让 DSH 配装像换卡组一样 1 秒热切，像抄卡组码一样安全分享。**

---

## 核心特性

- **零外部运行时依赖 & 零构建步骤**：纯 Node.js（`>= 20.0.0`）ESM 核心/宿主/CLI + 宿主 React 设置面板（`settings.section`，`order: 56`，入口名「卡组配装」），无任何第三方 npm 供应链包。
- **零 Agent 工具 Token 税**：默认向大模型注册 **0** 个工具，不占用一丁点对话上下文。
- **1 秒 HMR 场景热切换（我的卡组）**：把已装插件编成多套场景卡组（如「极简编码」「深度调研」「视觉多模态」），通过行级保注释编辑 `cordis.patch.yml` 的 `disabled: true | false` 触发热重载，**免重启秒切**；官方 `@deepseek-ai/*`、`dsh-decklist` 自身与用户钉选的核心插件（如 `dsh-market`、`dsh-checkup`）受到永久保护，绝不会被误关。
- **自动脱敏导出 & `DSHDECK1:` 分享短码**：挑选插件子集导出为 `decklist.v1` JSON 或紧凑短码 `DSHDECK1:<base64url>.<sha256_8>`；自动跳过本地 `file:`/`link:` 私有包，递归抹除 API Key、Token、Bearer、本机用户路径（`C:\Users\...` / `/Users/...` / `/home/...`）、URL 认证信息及内网地址，导出前清晰展示脱敏清单。
- **`terraform plan` 式增量套用与冲突预检（导入与抄作业）**：支持粘贴 `DSHDECK1:` 短码、JSON、本地 `.json` 文件（UI 通过浏览器 `FileReader` 读取）或公开 HTTPS URL，先预演 `already_installed` / `to_enable` / `to_install` / `version_diff` / `config_to_seed` / `config_skipped_existing` / `skipped_unsafe` 及作用域/Cordis ID 冲突；默认**增量模式**（不关闭你现有插件、不覆写本机已有配置、不强行降级已有版本）。
- **归属账本 & 独占整组卸载**：精确记录每个导入卡组新装/启用的包与写入的初始配置；整组卸载时仅按「其他已导入卡组 + 常驻保护列表」做引用计数（不会被本地“全开模式”卡组阻塞），支持 `disable`（默认）与 `remove`（仅移除声明、不物理删 `node_modules`），确保离线快照回滚随时 100% 可逆。
- **写前强制快照 & 离线 CLI 急救**：每次 `switch` / `apply` / `uninstall` 写入前均自动快照 `package.json`、`cordis.patch.yml` 与 `state.json`；即使某个坏插件导致 DSH 界面打不开，也能在终端一键回滚。

---

## 界面预览

### 1. 我的卡组 & 自动脱敏导出（Settings → 卡组配装）
![Settings Decks and Redacted Export](./docs/assets/settings-decks.png)

### 2. 导入与抄作业（Plan 分级 Diff + 冲突预检）
![Import Plan Diff and Conflict Preflight](./docs/assets/settings-import-plan.png)

### 3. 离线应急 CLI（热切换 · 导出短码 · 预演 · 快照回滚）
![Offline CLI Demo](./docs/assets/cli-decklist.png)

---

## 安装与使用

环境要求：Node.js `>= 20.0.0`，DSH `>=0.2.1-rc.2 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0`。

### 1. 作为 DSH 插件安装（推荐）

```bash
dsh plugin --profile desktop add @qingfeng155/dsh-decklist
```

重启 DSH 后，打开 **设置（Settings）→ 卡组配装** 即可可视化操作（含「我的卡组」「导入与抄作业」「快照回滚」三标签页及 4 套零第三方背书风险的内置起步模板）。

### 2. 离线应急 CLI

```bash
# 查看已保存卡组、内置起步模板与已导入账本
npx @qingfeng155/dsh-decklist list --profile desktop

# 1 秒切换到极简裸机模式（加 --dry-run 仅预演不写盘）
npx @qingfeng155/dsh-decklist switch core-only --profile desktop --dry-run
npx @qingfeng155/dsh-decklist switch core-only --profile desktop

# 导出脱敏卡组 JSON 并生成 DSHDECK1 分享短码
npx @qingfeng155/dsh-decklist export --profile desktop --name "极简编码" --plugins pkg-a,pkg-b --code

# 预演与安全增量套用（支持 DSHDECK1: 短码、本地 JSON 或 HTTPS URL）
npx @qingfeng155/dsh-decklist plan "DSHDECK1:..." --profile desktop
npx @qingfeng155/dsh-decklist apply "DSHDECK1:..." --profile desktop

# 独占整组卸载已导入卡组（disable 仅禁用 / remove 移除声明，均保留离线回滚能力）
npx @qingfeng155/dsh-decklist uninstall <deckId> --profile desktop --mode disable

# 查看写前快照并一键回滚急救
npx @qingfeng155/dsh-decklist snapshots --profile desktop
npx @qingfeng155/dsh-decklist rollback <snapshotId> --profile desktop
```

---

## 安全边界设计

- **严格本机 HTTP 准入**：`/api/dsh-decklist/*` 仅放行回环地址（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`，缺失 `remoteAddress` 默认拒绝）、拦截 `Sec-Fetch-Site: cross-site` 与非本机/空 `Origin`（拒绝 `Origin: null`），所有 `POST` 写操作强制校验 `X-DSH-Decklist-Intent: write` 防 CSRF 头，响应强制 `Cache-Control: no-store` 与 `X-Content-Type-Options: nosniff`。
- **禁止 HTTP 读本地文件**：HTTP `/plan` 与 `/apply` 强制锁定 `allowLocalFile: false`；前端导入本地 JSON 全程在浏览器端通过 `FileReader` 解析。
- **防 SSRF 远程拉取**：仅允许 `https://`，拒绝内嵌账号密码与 `localhost`/`*.localhost`，对每一跳重定向（最多 3 跳）重新做 DNS 解析并拦截所有私有/回环/链路本地/CGNAT/IPv4-mapped IPv6 网段，限制 `256 KiB` 体积与 `10s` 超时。
- **防炸包 & 防命令注入**：`DSHDECK1:` 解码前校验 SHA-256 摘要并限制解压上限 `256 KiB`；仅接受合法 npm 包名与 semver；调用 DSH CLI 一律使用 `execFile(..., { shell: false })` 参数数组（Windows 下自动解包 `.cmd` shim 或优雅降级为可复制手动命令）。
- **防路径穿越 & 保注释编辑**：`profile` 与 `snapshotId` 在任何读盘前严格校验并做目录逃逸检查；`cordis.patch.yml` 原地更新已有 `- id:`（零重复 ID），完整保留 BOM、CRLF/LF、注释与已有 `config:`，遇到注释吞行异常直接拒绝盲写。

---

## 后续路线图（Roadmap / v2+）

`decklist.v1` Schema 已预留 `extensions: {}` 字段，MVP 上线验证真实需求后将按社区反馈逐步推进：

- **v2.0 — Skills 与 MCP 打包同步（`extensions.skills` / `extensions.mcp`）**：支持可选打包 `SKILL.md` 目录与声明式 MCP Server 配置，提供跨平台环境变量占位符（`${ENV:VAR}`）与本机依赖预检。
- **v2.1 — 生态联动增强**：可选接入 `dsh-plugin-radar` 公开兼容状态徽章，并与姊妹插件 `@qingfeng155/dsh-checkup` 联动展示卡组估算 Token 税。
- **v2.2 — 分发与更新**：支持已导入卡组的版本漂移检查（`update`）与一键生成适合博客/README 的 Markdown 分享卡片。

---

## 开发与测试

```bash
npm test
```

## License

MIT © [lzk2040](https://github.com/lzk2040)
