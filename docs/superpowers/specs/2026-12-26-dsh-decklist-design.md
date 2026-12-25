# `dsh-decklist` 设计文档（Design Spec）

> **仓库**：[`lzk2040/dsh-decklist`](https://github.com/lzk2040/dsh-decklist)（Private）  
> **定位**：DeepSeek Harness（DSH）场景配装热切换 + 脱敏声明式配方管理器（DSH 界的“卡组切换器 + Brewfile”）  
> **日期**：2026-12-26  
> **状态**：待审阅（Draft）

---

## 1. 背景与核心目标（Intent & Why）

DeepSeek Harness（DSH）采用 Cordis「一切皆插件」架构，社区插件已突破 3.5 万个（其中近 9,000 个存在兼容性问题）。重度用户与新手面临两个未被现有生态解决的痛点：

1. **日常高频痛点（装多了拖慢启动 + 狂烧 Token 税）**：用户装了 20~40 个插件覆盖编码、调研、视觉、娱乐等场景，但同时全开会显著膨胀 System Prompt、引发工具/路由冲突。用户需要按当前工作场景**一键热切换整组插件开关**。
2. **社区分享与抄作业痛点（缺乏安全、增量、可回滚的配方分发）**：
   - `dsh-market` 自带的备份/恢复是**私人全量覆盖式备份**，不适合公开发给别人抄作业；
   - 现有 `dsh-recipe`（0★）只是硬编码的静态文字清单，无法导出自身配置、无法真实安装、无法脱敏、无冲突预检与回滚。

**成功标准**：
- 用户每天都会打开它一键切换场景卡组（~1 秒 HMR 热生效、免重启）；
- 博主或开发者能 1 键脱敏导出卡组（JSON 或可复制的 `DSHDECK1:...` 短码），确保零密钥/零本机路径泄露；
- 接收方粘贴短码/URL/JSON 后，能像 `terraform plan` 一样先看 Diff 与冲突预检，写前自动快照，增量安装，并能随时**按卡组整套卸载**或**按快照一键回滚**；
- 开源后具备高 Star 传播力（卡组码天然带拉新）与扎实的作品集工程含金量。

---

## 2. 目标、非目标与反目标（Goals / Non-Goals / Anti-Goals）

### Goals（MVP 必须做到）
1. **场景卡组热切换（Local Decks / Hot Switch）**：
   - 管理本地多套命名卡组（如“极简编码”“深度调研”“全开模式”），每套本地卡组仅记录**插件启用集合**（MVP 不做按场景覆盖不同 `config`），一键切换当前 profile 的激活卡组；
   - 通过安全编辑 `cordis.patch.yml` 的 `disabled: true | false` 触发 DSH HMR 热重载（约 1 秒免重启生效）；
   - **常驻保护（Pinned Core）**：官方 `@deepseek-ai/*` 插件、`dsh-decklist` 自身以及用户手动钉选的基础插件（如 `dsh-market`、`dsh-checkup`）在任何卡组切换中都绝不会被禁用。
2. **脱敏导出与卡组短码（Redacted Export & Deck Code）**：
   - 从当前 profile 勾选插件子集，导出标准 `decklist.v1` JSON；
   - 自动锁定已安装版本，并从 `cordis.patch.yml` 仅提取非敏感插件配置；
   - 自动剥离/拒绝本地私有 `file:`/`link:` 依赖，自动脱敏密钥、Token、本机绝对路径，并在导出前展示**脱敏预览清单**；
   - 支持纯零依赖编码/解码紧凑分享短码 `DSHDECK1:<base64url>.<checksum8>`（Node 内置 `zlib.deflateRawSync` + `sha256` 校验）。
3. **Plan → Snapshot → Apply → Uninstall 完整生命周期**：
   - 支持从 **本地 JSON / 粘贴文本 / `DSHDECK1:` 短码 / HTTPS URL** 导入卡组；
   - **Plan（只读预演）**：对比本地当前 profile，清晰拆解 `already_installed`（已装跳过）、`to_enable`（已装但被禁用）、`to_install`（需新增安装）、`version_diff`（版本差异，默认保留本机版本，支持手动勾选强制对齐）、`config_to_seed` / `config_skipped_existing`（配置写入与跳过明细）、`skipped_unsafe`（跳过非法/本地路径包）及静态冲突预检（不同 scope 同名包、重复 Cordis ID）；
   - **Apply 默认增量模式（Additive）**：默认仅安装缺失的已勾选包并启用该卡组插件，**不禁用**用户当前已启用的其他插件；同时将该卡组保存为本地可选卡组（用户可在弹窗手动勾选“套用后切换为当前独占卡组”，默认不勾选）；
   - **写前强制快照**：每次 `switch` / `apply` / `uninstall` 写入磁盘前，强制备份 `package.json`、`cordis.patch.yml` 及 `state.json`；
   - **按卡组归属账本与整套卸载**：记录每个导入卡组“新安装了哪些包（`installedPackages`）”及“从禁用改为启用了哪些包（`enabledPackages`）”；执行 `uninstall` 时仅对**不被其他已导入卡组（`appliedDecks`）和常驻保护（`pinned`）引用**的独占插件执行回收（不受本地“全开模式”等纯场景卡组阻塞），绝不误删用户原有插件。
4. **双形态与极简工程约束**：
   - **零外部运行时依赖**（纯 Node.js >= 20 ESM + 宿主 React）；
   - **零 Agent Tool Token 税**（默认不向大模型注册任何 Tool）；
   - **Settings UI 面板 + 离线 CLI 双形态**（即便坏插件导致 DSH 崩溃无法启动，仍可在终端用 CLI 一键回滚快照或切回安全卡组）；
   - **内置 4 套零第三方背书风险的动态/示范起步模板**（3 套基于本机已装插件动态生成 + 1 套仅含作者自研 `@qingfeng155/dsh-checkup` 的静态 `decklist.v1` 示范配方）。

### Non-Goals（MVP 明确不做）
- **不做 Skills 目录、MCP Server 配置与模型 API Key 同步**（Schema 预留 `extensions: {}` 字段留待 v2 评估）；
- **不做云端账号系统、WebDAV/Gist 自动同步后台或独立社区插件商店**（不与 `dsh-market` 正面重叠）；
- **不做第三方插件的运行时代码沙箱或全维度安全审计**（由姊妹项目 `dsh-checkup` 专注负责）。

### Anti-Goals（即使技术跑通也算失败的红线）
- **把用户的 `cordis.patch.yml` 写坏或丢失用户手写注释/其他配置**：必须做保注释、保结构的最小增量 YAML 行级编辑，写前校验，严禁粗暴 `JSON -> YAML` 重写整文件；
- **导出卡组时把用户的 API Key、Token 或 `C:\Users\<name>` 本机路径泄露出去**；
- **切换卡组时把 DSH 核心包或 `dsh-decklist` 自己禁用掉，导致用户界面锁死**；
- **无鉴权暴露本地写接口，允许任意网页 CSRF 篡改用户插件配置**。

---

## 3. 备选方案与选型（Approaches）

在立项阶段评估了三种落地路径，最终确定采用 **方案 A（并吸收方案 C 的短码分享与少量起步模板）**：

| 方案 | 核心思路 | 权衡与取舍 | 结论 |
| :--- | :--- | :--- | :---: |
| **方案 A：原生 `cordis.patch.yml` 声明式双模架构** | 以 `package.json` + `cordis.patch.yml` 为唯一底层操作面，双轮驱动“本地场景 1 秒热切换”与“脱敏配方 Plan/Apply/整套卸载” | 零外部依赖、抗 DSH 升级、与 `dsh-checkup` 底层完全同源；新增包安装仍需重启一次，MVP 先不管 Skills/MCP | **✅ 已选定** |
| **方案 B：全量环境同步器（含 Skills / MCP / 模型配置）** | 连同本地 Skills、MCP Server、环境变量占位符一起打包迁移 | Windows/macOS 路径与本地二进制依赖差异极大，MVP 排错成本翻倍，易分散焦点 | 留待 v2 扩展 |
| **方案 C：社区配方广场优先路线** | 重点维护在线精选配方目录和社区投稿审核 | 陷入重运营苦力活，与 `dsh-market` 定位模糊；将其中的“短码分享 + 少量示例模板”抽离并入方案 A | 吸收亮点，不做重运营 |

---

## 4. 技术约束与运行环境（Constraints）

- **运行时**：Node.js `>= 20.0.0`，纯 ESM（`"type": "module"`），零 `dependencies`（仅使用 Node 内置模块 `node:fs`, `node:path`, `node:os`, `node:zlib`, `node:crypto`, `node:child_process`, `node:url`, `node:dns/promises`）。
- **DSH 兼容范围**：`>=0.2.1-rc.2 <0.3.0 || >=0.3.0-rc.1 <0.4.0-0`（参考 `dsh-checkup` 已验证范围，构建者可按当前本机 DSH 版本校验）。
- **跨平台**：必须同时支持 **Windows（主力开发/测试环境，含中文路径与空格路径）**、macOS 与 Linux。
- **DSH 挂载方式**：
  - `cordis.patch.yml` 使用 `- insert:` 挂载插件；
  - 客户端 UI 通过 `dsh.client` 注入 `@deepseek-ai/dsh-client-ui-settings`，使用 `window.__ModuleLoader__.load({ id, factory })` + 宿主 `require('react')`，无打包器构建依赖。
- **命名与包名（设计者建议 / 可确认）**：
  - GitHub 仓库：`lzk2040/dsh-decklist`；
  - npm 包名：`@qingfeng155/dsh-decklist`（与 `@qingfeng155/dsh-checkup` 保持同一发布者 scope；若发布无 scope 名 `dsh-decklist` 当前也空闲）；
  - 路由前缀：`/api/dsh-decklist`，写接口校验头：`X-DSH-Decklist-Intent: write`。

---

## 5. 核心数据模型与协议规范

### 5.1 共享卡组配方格式（`decklist.v1`）

```json
{
  "schemaVersion": 1,
  "id": "minimal-coding",
  "name": "极简编码卡组",
  "description": "低 Token 税日常写代码组合",
  "author": "lzk2040",
  "tags": ["coding", "lightweight"],
  "exportedAt": "2026-12-26T00:00:00.000Z",
  "dshEngine": ">=0.2.1-rc.2",
  "plugins": [
    {
      "package": "@qingfeng155/dsh-checkup",
      "version": "0.4.0",
      "cordisId": "dsh-checkup",
      "optional": false,
      "config": {}
    }
  ],
  "extensions": {}
}
```

**字段校验硬约束**：
- `plugins[].package` 必须符合合法 npm 包名正则（`^(@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$`），**严禁** `file:`、`link:`、shell 元字符、路径穿越（`..`）或任意 Git URL 直接自动执行安装（仅允许 npm 注册表包名 + 合法 semver，降低供应链投毒风险；若原环境包含 Git URL 或本地包，导出时默认跳过并提示）。
- `plugins[].version` 必须为合法 semver（如 `1.2.3`、`^1.2.0`、`latest`），禁止包含参数注入字符（如 `--`、空格、分号）。
- 单份 `decklist` JSON 大小上限 `256 KB`，插件数上限 `100`。

### 5.2 卡组短码格式（`DSHDECK1`）

- 编码流程：
  1. 精简字段（去除空字段/默认 `optional: false` / 空 `config: {}`）→ 确定性序列化 UTF-8 JSON；
  2. `zlib.deflateRawSync(buf, { level: 9 })` 压缩；
  3. 转 Base64URL（无 `=` 填充）；
  4. 计算 `sha256(payloadBytes)` 前 8 位 hex 作为校验码；
  5. 输出：`DSHDECK1:<base64url>.<checksum8>`。
- 解码流程：校验前缀与 `checksum8` → 限制解压后最大体积 `256 KB`（防 Zip Bomb）→ JSON 解析与 Schema 校验。

### 5.3 自动脱敏规则（Redaction Engine）

导出插件配置时，递归扫描 `cordis.patch.yml` 中对应插件的 `config` 块：
1. **敏感键名剔除**（大小写不敏感匹配）：`key`, `apiKey`, `token`, `secret`, `password`, `passwd`, `pwd`, `auth`, `cookie`, `credential`, `private`, `webhook`, `bearer`, `session`, `cert`。命中字段直接移除，并在 `redactions[]` 报告中记录 `{ plugin, keyPath, reason: 'sensitive-key' }`。
2. **敏感值模式剔除**：
   - 常见密钥前缀（`sk-`, `ghp_`, `gho_`, `github_pat_`, `xoxb-`, `AIza`, `AKIA`, `Bearer `）；
   - 本机绝对路径（`/[Uu]sers\/[^/]+/`, `/\/home\/[^/]+/`, `/[A-Za-z]:\\Users\\[^\\]+/`）；
   - URL 中含内嵌认证信息（`https://user:pass@...`）或私有内网地址（`192.168.*`, `10.*`, `172.16-31.*`）。
3. **默认保守策略**：若无法安全解析某插件的复杂嵌套 YAML 配置，宁可默认不导出其 `config`（仅导出包名与版本，并在预览页标明“未导出复杂配置”），也绝不冒险原样带出明文敏感信息。

### 5.4 本地持久化目录与账本

所有本地状态存放于 `~/.dsh/decklist/`（支持 `DSH_HOME` 覆盖）：

```text
~/.dsh/decklist/
├── profiles/<profile>/
│   ├── state.json            # 本地卡组定义(decks)、当前激活卡组(activeDeckId)、常驻保护列表(pinned)、导入账本(appliedDecks)
│   └── snapshots/
│       └── <timestamp>-<id>/
│           ├── meta.json     # action, summary, createdAt, profile, deckId
│           ├── package.json  # 写前原始备份
│           ├── cordis.patch.yml
│           └── state.json
```

**账本（`appliedDecks`）与卸载归属语义**：
- 当执行 `apply` 导入某个外部卡组 `deckId` 时，默认采用 **增量模式（Additive）**（只装/启目标包，不关用户现有插件；可选传 `switchAfterApply: true` 切为独占卡组），并将该卡组同步登记到本地 `decks`（供后续热切）与 `appliedDecks` 账本，记录：
  - `installedPackages`: 本次真正新安装的包列表（原本未在 `package.json` 中的）；
  - `enabledPackages`: 本次原本已装但处于禁用态、被本次套用改为启用的包列表；
  - `seededConfigIds`: 本次在托管区块写入了初始 `config` 的新装插件 `cordisId` 列表；
  - `appliedAt` / `source` / `snapshotId`。
- 执行 `uninstall <deckId>` 时，**归属引用计数仅检查「其他已导入卡组（`appliedDecks`）+ 常驻保护列表（`pinned`）」**（不检查本地纯场景卡组 `decks`，避免“全开模式”卡组阻塞卸载）：
  - 对独占的 `installedPackages`：
    - 默认 `--mode disable`：在 `cordis.patch.yml` 设为 `disabled: true`（若仅由 `bundles` 控制则移出 `dsh.profile.bundles`），**不删除 `node_modules`**，保证任意时刻快照回滚 100% 离线可逆；
    - 可选 `--mode remove`：从 `package.json`（`dependencies` + `dsh.profile.bundles`）及托管区块移除声明（同样不直接物理删除 `node_modules`，保持离线快照回滚可用，并提示如需释放磁盘可运行 `dsh plugin remove`）；
  - 对独占的 `enabledPackages`：恢复为 `disabled: true`，**绝不从 `package.json` 移除**；
  - 对 `seededConfigIds`：移除托管区块内对应由本次套用写入的初始配置段。

---

## 6. 核心运行机制与边界处理

### 6.1 `cordis.patch.yml` 保真编辑机制与配置写入规则（关键设计）

由于 DSH 的 `cordis.patch.yml` 可能包含用户手写注释、`insert:` 块、多个插件配置段，采用**分段行级补丁引擎**（而非全量 YAML 反序列化再重写）：
- 扫描所有第三方已装插件，从每个插件自身的 `package.json`（`dsh.bundle.patch`）及包内 `cordis.patch.yml` 解析其真实 Cordis `id` 映射（`packageName -> cordisId[]`）；
- **无重复 ID 硬约束（原地更新优先）**：
  - 读取 profile 根目录下 `cordis.patch.yml`，定位所有已有 `- id: <cordisId>` 条目的起止行范围；
  - **若目标 `cordisId` 在文件任意位置（含用户手写区域）已存在 `- id:` 条目**：**绝不在托管区块追加第二个重复 `- id:`**（防止触发重复 ID 冲突），而是仅在该条目内部原地更新/插入 `disabled: true | false` 一行，完整保留周边注释、空行与 `config:` 等兄弟字段；
  - **仅当该 `cordisId` 在整份文件中尚无条目时**：才在 `# >>> dsh-decklist managed start` ~ `# <<< dsh-decklist managed end` 托管区块内追加条目；
  - 若文件存在 `dsh-checkup` 定义的“注释吞行”格式异常，拒绝盲写并提示用户先修复（或先快照再按安全换行修复）。
- **`plugins[].config` 写入规则（MVP 保守策略）**：
  - `apply` 时，仅当插件为**本次新安装且 `cordis.patch.yml` 中尚无其 `- id:` 条目**时，才在托管区块写入脱敏后的简单 JSON-safe `config` 块；
  - 若插件本机已存在 `- id:` 条目（可能含用户私有密钥或自定义配置），**一律跳过覆写**，在 Plan 中标为 `config_skipped_existing` 并附带预览，绝不覆盖用户本机配置；
  - 本地 `switch` 场景切换只改 `disabled: true | false`，不改动任何插件的 `config`。
- **切换卡组与 `dsh.profile.bundles` 边界**：
  - 目标卡组包含的插件 + 受保护常驻插件 → 确保处于启用态（移除 `disabled: true` 或设为 `disabled: false`）；
  - 当前 profile 已安装的其他第三方插件 → 设为 `disabled: true`；
  - **`switch` 默认严格只编辑 `cordis.patch.yml`（纯 1 秒 HMR 热切，不静默修改 `package.json`）**；若某插件因未列入 `dsh.profile.bundles` 或无法解析 `cordisId` 而不能热切，Plan 与切换结果明确返回 `requiresRestartBundleEdit[]`，仅当用户显式开启 `allowBundleEdit: true`（CLI 为 `--allow-restart`）时才修改 `package.json` 的 `dsh.profile.bundles` 并提示重启生效。

### 6.2 插件安装执行器（跨平台与离线兜底）

`apply` 遇到 `to_install` 新插件时的执行策略：
1. **自动探测 DSH CLI 可执行路径**：优先查找 `DSH_CLI` 环境变量 → `PATH` 中的 `dsh` → `~/.dsh/dsh-runtimes/` 下桌面端内置运行时脚本；
2. **安全调用**：严格使用 `execFile` / `spawn(..., { shell: false })` 参数数组调用（杜绝命令注入），单包安装设超时保护（如 120s），并将每包成功/失败状态逐条返回；
3. **优雅降级（Manual Command Fallback）**：若当前环境（如部分桌面端打包形态）未找到可执行的 `dsh` CLI，或用户勾选了“仅生成安装命令”，系统不报错卡死，而是输出可直接复制执行的逐条安装命令，待用户安装完成后一键刷新套用开关。
4. **失败原子性**：若批量安装中途某包失败，不强制回滚已成功安装的包（允许用户选择“保留已成功项并记录失败项”或“一键回滚到写前快照”）。

### 6.3 远程 URL 导入安全边界（SSRF 防护）

从 HTTPS URL 导入 `decklist.json` 时：
- 仅允许 `https://` 协议（拒绝 `http://`、`file://`、`data:`）；
- DNS 解析后校验目标 IP，**拒绝所有回环、私有网段与链路本地地址**（`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`）；
- 禁用自动跨主机重定向至内网 IP，限制响应体上限 `256 KB`、超时 `10s`；
- URL 仅获取纯 JSON 文本并做严格 Schema 校验，**永不执行远程代码**。

### 6.4 Host HTTP API 与安全准入

路由前缀 `/api/dsh-decklist`，完全对齐 `dsh-checkup` 的安全模型：
- 仅允许本机回环地址（`127.0.0.1` / `::1` / `::ffff:127.0.0.1`）；
- 拦截 `Sec-Fetch-Site: cross-site` 与非本机 `Origin`（仅放行 `dsh-app:` / `localhost` / `127.0.0.1` / `[::1]`）；
- 所有 `POST` 写接口强制校验 `X-DSH-Decklist-Intent: write`；
- 请求体上限 `256 KB`，所有响应带 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。

**核心端点清单**：
- `GET /api/dsh-decklist/overview?profile=...`：返回 profiles、当前 profile 已装插件清单（含启用态/常驻保护标记/解析到的 `cordisId`）、已保存卡组、当前激活卡组、内置模板。
- `POST /api/dsh-decklist/decks`：创建/更新/删除本地场景卡组，或更新常驻保护（`pinned`）列表。
- `POST /api/dsh-decklist/switch`：按 `deckId` 执行场景热切换（支持 `dryRun: true` 预演）。
- `POST /api/dsh-decklist/export`：根据所选插件列表生成脱敏 `decklist.v1` JSON、`DSHDECK1:` 短码与脱敏报告。
- `POST /api/dsh-decklist/plan`：接收 JSON / 短码 / HTTPS URL，返回完整 Diff Plan 与冲突预检。
- `POST /api/dsh-decklist/apply`：写前快照 + 按用户勾选子集增量安装并记账。
- `POST /api/dsh-decklist/uninstall`：按 `appliedDeckId` 预演（`dryRun`）或执行独占插件整组卸载。
- `GET /api/dsh-decklist/snapshots?profile=...` & `POST /api/dsh-decklist/rollback`：查看快照历史与一键回滚。

### 6.5 内置起步模板（`presets.js`，零第三方背书风险）

为避免硬编码推荐不受控的第三方 npm 包带来供应链信任风险，MVP 内置 4 套安全模板：
1. **`core-only`（动态本地模板 · 极简裸机）**：仅保留官方 `@deepseek-ai/*` + 常驻保护插件，关闭其余第三方插件；
2. **`all-installed`（动态本地模板 · 全量开启）**：启用当前 profile 已安装的全部第三方插件；
3. **`coding-auto`（动态本地模板 · 编码精选）**：按已装插件 `package.json` 的 `keywords`（`git` / `code` / `dev` / `debug` / `doctor` / `test`）自动筛选生成初始编码卡组，保存前可微调；
4. **`sister-safety-demo`（静态 `decklist.v1` 示范配方）**：仅包含作者自研的 `@qingfeng155/dsh-checkup`，用于新手零风险体验 Import / Plan Diff / `DSHDECK1:` 短码完整流程。

---

## 7. 界面与 CLI 交互设计

### 7.1 Settings UI（注入 `@deepseek-ai/dsh-client-ui-settings`）

采用 3 个清晰标签页，保持轻量高颜值，方便开源 README 截屏/录 GIF：

```text
┌──────────────────────────────────────────────────────────────┐
│ 🃏 DSH Decklist · 场景配装与卡组配方        Profile: [desktop▾] │
│ [ 我的卡组 (Decks) ]  [ 导入与抄作业 (Import) ]  [ 快照回滚 (3) ] │
├──────────────────────────────────────────────────────────────┤
│ 当前激活：💻 极简编码 (5/24 已启用 · 免重启热切)  [+ 新建卡组]  │
│ 常驻核心保护 🔒: 官方核心, dsh-decklist, dsh-market, dsh-checkup│
│                                                              │
│ ┌──────────────────────┐  ┌──────────────────────┐          │
│ │ 💻 极简编码  [使用中] │  │ 🔍 深度调研          │          │
│ │ 5 个插件 · 热切 ~1s  │  │ 8 个插件 · 热切 ~1s  │          │
│ │ [编辑] [脱敏导出/分享]│  │ [一键切换] [导出]    │          │
│ └──────────────────────┘  └──────────────────────┘          │
└──────────────────────────────────────────────────────────────┘
```

- **Tab 1「我的卡组」**：卡组卡片网格（含“新建/从当前已启用插件保存为卡组”、一键热切换、常驻保护管理、脱敏导出弹窗——支持一键复制 `DSHDECK1:...` 短码或下载 `.decklist.json`，并展示脱敏明细）；底部附带 3~4 套折叠式「示例起步模板」。
- **Tab 2「导入与抄作业」**：输入框支持粘贴 `DSHDECK1:...` 短码 / JSON / HTTPS URL 或拖入文件 → 点击「预演 Plan」→ 展示分级 Diff（✅ 已装跳过 / 🟢 将启用 / 📦 将新装[可取消勾选] / ⚠️ 冲突或跳过警告）→ 「快照并安全套用」；下方展示「已导入的卡组账本」，支持一键「整组卸载」。
- **Tab 3「快照与回滚」**：每次切换/套用/卸载的时间线快照列表，一键回滚恢复到任意历史状态。

### 7.2 离线 CLI（`dsh-decklist`）

当 DSH 桌面端/Web 端因坏插件无法启动时，可直接从终端急救或脚本化使用：
```bash
dsh-decklist list [--profile desktop]
dsh-decklist switch <deckId> [--profile desktop] [--dry-run]
dsh-decklist export --name "我的编码组" --plugins a,b,c [--out deck.json] [--code]
dsh-decklist plan <file|url|DSHDECK1:...> [--profile desktop] [--json]
dsh-decklist apply <file|url|DSHDECK1:...> [--profile desktop] [--dry-run] [--yes]
dsh-decklist uninstall <deckId> [--profile desktop] [--mode disable|remove] [--dry-run]
dsh-decklist snapshots [--profile desktop]
dsh-decklist rollback <snapshotId> [--profile desktop]
```

---

## 8. 模块划分与测试策略（留给实现阶段细化）

```text
dsh-decklist/
├── package.json                # @qingfeng155/dsh-decklist, 0 runtime deps, bin + dsh bundle/client
├── cordis.patch.yml            # 零工具注册挂载
├── src/
│   ├── core/
│   │   ├── dsh-env.js          # profile 定位、package.json & 插件 cordisId 解析
│   │   ├── patch-editor.js     # cordis.patch.yml 保注释/保结构增量编辑与校验
│   │   ├── schema.js           # decklist.v1 校验、包名/semver 白名单防注入
│   │   ├── redact.js           # 递归脱敏引擎 + 脱敏报告
│   │   ├── deck-code.js        # DSHDECK1 zlib+base64url+sha256 编解码与防炸包
│   │   ├── remote-fetch.js     # HTTPS + 防 SSRF 远程配方拉取
│   │   ├── snapshot.js         # 写前强制快照与回滚
│   │   ├── store.js            # state.json 本地卡组与归属账本管理
│   │   ├── switcher.js         # 场景热切换（含常驻核心保护与 dryRun）
│   │   ├── planner.js          # Plan Diff + 冲突预检
│   │   ├── applier.js          # DSH CLI 探测、增量安装、降级命令输出与整组卸载
│   │   ├── presets.js          # 内置 3~4 套轻量示例起步模板
│   │   └── index.js            # 统一导出
│   ├── host/
│   │   └── index.js            # Cordis apply(ctx) + /api/dsh-decklist/* 安全路由
│   ├── client/
│   │   └── index.js            # Settings UI React 面板（零构建、宿主 React）
│   └── cli/
│       └── index.js            # 离线 CLI 入口
└── test/
    ├── schema-redact-code.test.js
    ├── patch-editor-switcher.test.js
    ├── planner-applier-ledger.test.js
    ├── snapshot-rollback.test.js
    └── host-client-security.test.js
```

**测试要求**：使用 Node 内置 `node --test`，全部核心写操作在临时目录隔离的模拟 `~/.dsh` 环境中测试（不污染真实本机 DSH），覆盖脱敏防泄露、YAML 保注释编辑、核心插件防误关、SSRF 拦截、CSRF 防护、归属账本独占卸载、快照回滚与离线 CLI 端到端流程。

---

## 9. 设计决策记录（已拍板默认值，审阅可覆盖）

以下为按你授权“按推荐来”及架构审阅后落定的明确决策，如有想调整的直接指出即可：
1. **包名与仓库名**：仓库 `lzk2040/dsh-decklist`，npm 包名 `@qingfeng155/dsh-decklist`（与 `@qingfeng155/dsh-checkup` 保持同一发布者 scope）。
2. **MVP 范围**：聚焦「插件清单 + `cordis.patch.yml` 开关与非敏感初始配置」，暂不打包 Skills / MCP（Schema 预留 `extensions` 字段给 v2）。
3. **配置写入保守策略**：`apply` 仅对**新安装且本机无现有条目的插件**写入脱敏初始 `config`，绝不覆盖本机已有插件配置；本地 `switch` 仅切换 `disabled` 开关，不覆写配置。
4. **`apply` 默认增量 + 版本不强覆盖**：导入卡组默认增量安装/启用（不关闭你现有插件），同步保存到本地卡组列表；对版本差异包默认保留本机版本（提供可选勾选框强对齐）。
5. **原地更新杜绝重复 ID & 严格热切换边界**：若 `cordis.patch.yml` 已有 `- id:` 条目则原地更新 `disabled:`（与 `dsh-checkup` 冲突规则 100% 兼容）；`switch` 默认只改 `cordis.patch.yml` 保证免重启热切，需改 `bundles` 时显式提示。
6. **卸载归属与快照可逆**：`uninstall` 仅按 `appliedDecks` + `pinned` 做引用计数（不被本地“全开模式”阻塞），默认 `--mode disable` 且 `--mode remove` 不物理删 `node_modules`，确保离线快照回滚 100% 可逆。
7. **内置模板零供应链背书**：内置 3 套基于本机已装插件的动态起步模板 + 1 套仅含 `@qingfeng155/dsh-checkup` 的静态示范配方。
8. **本地开发目录**：你批准本设计文档后，将在 `e:\project\testproject\dsh-decklist` 初始化本地仓库，提交本设计文档并进入详细实现计划。

---

## 10. 后续路线图（Roadmap / v2+，不阻塞 MVP 上线）

> 原则：MVP 先用最轻、最稳的「插件 + `cordis.patch.yml`」版本快速上线验证市场真实需求；待有真实用户和社区反馈后，再按以下优先级逐步补齐（`decklist.v1` Schema 已预留 `extensions: {}` 字段保证向后兼容）。

1. **v2.0 — Skills 与 MCP 打包同步（`extensions.skills` / `extensions.mcp`）**：
   - 支持把项目或全局 Skills 目录（`SKILL.md` 等）按可选清单纳入卡组导出与增量导入（带同名冲突 Diff 与跳过策略）；
   - 支持声明式导出/套用 MCP Server 配置，并提供跨平台环境变量占位符（如 `${ENV:GITHUB_TOKEN}`）与启动前本机依赖检查（`node`/`uv`/`python`），确保脱敏不泄密。
2. **v2.1 — 生态联动增强**：
   - 可选接入 `dsh-plugin-radar` 公开兼容数据，在 Plan 预演卡片上展示第三方插件的社区实测兼容状态；
   - 与姊妹插件 `dsh-checkup` 联动，在卡组卡片上显示该卡组估算的“常驻 Token 税”与安全提示。
3. **v2.2 — 更多分发与团队协作**：
   - 支持从 GitHub Release / Gist 自动检查已导入卡组的版本更新（`decklist update`）；
   - 一键生成带卡组清单与 `DSHDECK1:` 短码的 Markdown 分享卡，方便博主贴进文章和 README。

