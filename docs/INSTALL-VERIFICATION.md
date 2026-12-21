# 安装验证

构建成功、单元测试通过或 pnpm 能解包 tgz 都不等于安装可用。验收必须在临时 DSH profile 中完成。

## 验收清单

1. 空包管理器缓存、不可达 registry，经真实 DSH 本地插件入口安装候选 Release 的市场 tgz；确认 bundle 启用、Host 启动、页面出现，重启后保留。
2. 从市场页安装至少一个纯 JS 插件和一个依赖较复杂或含平台文件的插件；确认确实加载并运行其功能，安装过程没有 registry 请求。
3. 发布更高版本，完成更新、失败回滚和市场自身在线更新；自身更新后旧路由、监听器和标签不重复，无需手工重装。
4. 在可获得且声明支持的 `0.3.0-rc.1`、`0.3.0-rc.4`、0.3 正式/补丁版上完成关键安装路径。
5. 与官方自定义索引同时启用；检查设置和标签互不覆盖，单独安装本市场时不存在官方 `plugin_market` 工具。
6. 草稿 Release 验证通过后再正式发布，并从 `releases/latest/download/market-index.json` 再安装一次。

每项记录版本、环境、实际结果和界面证据；失败或未执行必须明确报告。

## 当前状态（2026-12-20）

环境：Windows x64、DSH 0.3.0-rc.2、临时 `DSH_HOME` 的 `web` profile、Playwright（zh-CN）、本地 HTTP Release 服务器 `127.0.0.1:9917`（release 标签 `rename-1`，以 `/releases/...` 模拟 GitHub Release）。0.92.1 与 0.1.1 是为验证更新路径构造的本地测试版本。

对照验收清单：

1. **部分**：本地 tgz 与临时 profile 的安装已验证；空 pnpm store + 不可达 registry 的完整页面验证未做（只有包级 pnpm 检查）。
2. **部分**：从市场页安装过纯 JS 的 `dsh-context` 与 `Prompt Rewriter`；含平台文件的 `dsh-hashline-edittool` 未从页面安装过，`bin/rg` 可执行性只在 tar 头层面确认。
3. **部分**：本地模拟 Release 下验证了更新（0.92.0 → 0.92.1）、安装失败回滚和市场自身更新（0.1.0 → 0.1.1）；插件重载/更新后旧路由、监听器、标签是否重复未实测。
4. **未验证**：只在 DSH 0.3.0-rc.2 上验证。
5. **已验证**：与官方自定义索引同时启用时「已安装」「发现」「离线市场」三个 tab 共存，设置和标签互不覆盖；单独启用时没有 `plugin_market` 工具。
6. **部分**：GitHub Actions 已实跑成功并发布 `market-3-1`，`releases/latest/download/market-index.json` 可下载并解析；尚未用该 URL 的索引在 DSH profile 中再安装一次。

### 最新一轮复测（2026-12-20）

- `node --test tests/*.test.mjs`：71/71 通过；新增 `tests/package-icon.test.mjs`，`tests/review-fixes.test.mjs` 加入索引源选择器回归。
- `node scripts/build-market.mjs --pack` → `dist/dsh-offline-market-0.1.0.tgz`：2,149,933 字节，sha256 `badc859a7a5e...`；`node scripts/package-targets.mjs` 后 `node scripts/assemble-release.mjs` 产出 `dist/release/`（`market-index.json` 9,376 字节）。
- `market-index.json`：顶层只有 `format`、`title`、`metadata`、`plugins`（`format: 1`），官方 `parseMarketIndex` 解析通过；6 个插件中 3 个带 `icon`（`dsh-context`、`dsh-prompt-rewriter`、`dsh-offline-market`，data URL 分别约 2,934 / 598 / 358 字节），其余 3 个未声明 icon，保留默认图。`icon` 来自包 manifest 的 `icon` 字段，以内联 base64 data URL 写入（≤32 KiB）。
- 新临时 `DSH_HOME` 的 web profile 用绝对路径 `dsh plugin --profile web add .../dist/dsh-offline-market-0.1.0.tgz` 安装，exit 0（相对路径会报 `ERR_PNPM_LINKED_PKG_DIR_NOT_FOUND`）。
- `dsh web`：TABS `["已安装","离线市场"]`，列表 5 个目标 + 市场自身；`MARKET_MENU_BUTTONS 0`，`TOOLBAR_BUTTONS ["排序：默认顺序",""]`，3 个 `<img>` data URL 图标 `naturalWidth>0`，`ERRS []`。截图保存在本地 `work/icon-selector-check.png`（`work/` 不提交）。

### WSL2 Ubuntu 24.04 构建流程复测（2026-12-20）

在 WSL2 的 Ubuntu 24.04.1 LTS（x86_64，内核 6.18.33.2-microsoft-standard-WSL2）独立副本中，以 Node 24.24.0 / npm 11.21.3 / pnpm 12.24.0 按 workflow 的 Linux 步骤重跑：

- `npm ci` exit 0；`npm test`：71/71 通过。
- `npm run package:market` exit 0 → 2,149,820 字节，sha256 `a6976169741a4dfc2d4328fb8a4fbea43ff31b5f46767c1dd9b61fef050809e8`；同环境重跑一致。
- `BUILD_PLATFORMS=linux/x64/glibc,win32/x64 TARGET_IDS=<5 个目标> node scripts/package-targets.mjs` exit 0：4 个 `any-any` + `dsh-hashline-edittool` 的 linux/x64 与 win32/x64，共 6 个归档，全部 success；同环境重跑一致。
- `ASSEMBLE_REMOTE=1` 的 `node scripts/assemble-release.mjs` exit 0：5 个目标 success、shouldPublish true；本地 assemble 后 17 个产物通过 `sha256sum -c SHA256SUMS`，`market-index.json` 通过官方 `parseMarketIndex`（6 个插件、3 个 icon）。`check-release-needed.mjs` 的 push 路径与 `report-summary.mjs` 也正常。
- 已知跨环境差异（非失败）：WSL 产物与此前 Windows 本地产物的 `.tgz` 不是逐字节一致。`dsh-hashline-edittool` 的两个归档各有 38/39 个文件的 mode 不同（Linux 沿用 npm tar 的 mode，Windows 的 magic fallback 给 `.node` 设了 755）；CSS module 的 class hash 也取决于 lightningcss 的绝对 filename。同一环境重复构建一致，且这不影响 Ubuntu runner 的正确性。

### GitHub Actions 实跑（2026-12-20）

创建远程仓库 `ZhWn/dsh-plugins` 并 push 后触发 `Build offline market`：

- run `50620962781` 失败：`targets` 的 setup job 找不到 `pnpm/action-setup` 的 commit（pin 少了一个字符），改为 v4.1.0 的正确 commit `a7487c7e…ddda`（`69d9885`）。
- run `50621178263` 失败：`finalize-draft-release.mjs` 用 `GET /releases/tags/{tag}` 读草稿得到 HTTP 404；改为 `GET /releases?per_page=100` 列表查找草稿（`57feef0`），并加静态回归测试。
- run `50621622259`：`preflight`、`prepare`、`market`、`targets`、`release` 全部 success（`abort` skipped），发布非草稿的 Release `market-3-1`（17 个资产）。
- 该版 `https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json` 下载 9,376 字节，sha256 `f9b6a80e...`，官方 `parseMarketIndex` 通过（6 个插件、3 个 icon）。
- 升级到 Node 24 版 action（`actions/checkout` v7.0.1、`actions/setup-node` v7.2.0、`pnpm/action-setup` v6.1.1，`d65c9ed`）后的 run `50622340003` 全绿，日志中不再出现 `Node.js 20 is deprecated`；该次 `shouldPublish=false`，无新 Release。
- sidecar 格式改名（`offline-market/1`、`offline-market-report/1`、`offline-market-build/1`，`c855e61`）后的 run `50623280197` 全绿，发布 `market-5-1`（6 个资产，增量为市场本体和元数据）。`market-artifacts.json` 的 `format` 为 `offline-market/1`，不兼容旧值。该版 latest `market-index.json` 9,376 字节，sha256 `99aa9d07...`，官方 parser 通过（6 个插件、3 个 icon）。
- 去掉旧格式兼容（`a43ecf5`）后的 run `50623842158` 全绿，发布 `market-6-1`（6 个资产）；`market-artifacts.json` 的 format 仍为 `offline-market/1`，旧 `github-offline-market/1` 被拒绝。该版 latest `market-index.json` 9,376 字节，sha256 `8a682a64...`，官方 parser 通过。
- 新增 `dsh-compaction-weave@0.8.26` 到 catalog（`c4d2849`）后的 run `50729215859` 全绿，发布 `market-8-1`（6 个资产，增量为 `dsh-compaction-weave-0.8.26-any-any-6967533361.tgz` 2,248,328 字节、详情 JSON 与元数据）。`market-index.json` 10,622 字节，sha256 `a4cd2774...`，官方 parser 通过（7 个插件、3 个 icon；新增 `session` 分类，标题 Session/会话）。`market-artifacts.json` 中该目标的 `any/any` 变体 sha256 为 `69675333...`；本地 `TARGET_IDS=dsh-compaction-weave node scripts/package-targets.mjs` success（217 文件）。

### 其他已验证结论

- 详情页可渲染 Release 详情 JSON 的中文 README 与 8 种语言切换；详情只读 Release，不读 npm/Git；分类过滤显示中文「工具」。
- 从市场页安装 `dsh-context 0.92.0`：显示「已安装」，profile `package.json` 增加 dependency URL，`node_modules/dsh-context` 出现并出现在 Installed 页；在 Installed 页启用后状态「运行中」并显示配置项。列表页请求 `REGISTRY_REQUESTS []`。
- 改名后：服务 `offlineMarket`、路由 `/api/offline-market/detail-file`、事件 `offline-market/changed`、错误码前缀 `offline-market/`；bundle 只有一条 `offline-market` 插件行（包名 `dsh-offline-market`），同时注册 Host 路由和 `plugins.tab` 标签。
- 依赖采用 DSH runtime resolution：`@deepseek-ai/*` 在 `peerDependencies`（并列入 `devDependencies`），tgz 不带 `node_modules/@deepseek-ai/*`；重建后 11 个 peer 对 0.3.0-rc.2 全部满足。
- 4 个兼容目标（dsh-context、dsh-better-edit、dsh-prompt-rewriter、dsh-hashline-edittool）的 tgz 可用 `dsh plugin add` 安装；`dsh-plugin-message-edit 1.7.0` 因自身 `engines.dsh` 判为 incompatible。`evaluatePluginCompatibility` 的边界用例已直接验证。
- 跨平台打包：4 个目标为 `any-any`，`dsh-hashline-edittool` 产出 linux/x64 与 win32/x64；同一环境内可复现、tar 权限位正确、可离线安装。`market-artifacts.json` 的 hashline 变体带 `libc: "glibc"`。

## 尚未验证（不得视为通过）

- `0.3.0-rc.1`、`0.3.0-rc.4`、0.3 正式/补丁版：只在 0.3.0-rc.2 上验证。
- 真实 musl 主机未测（WSL 的 Node 报 glibc 2.39，`hostLibc()` 的 glibc 分支）；macOS 归档已禁用；`linux/arm64` 与 `win32/arm64` 不发布。
- 空 pnpm store + 不可达 registry 的完整页面验证（只有包级 pnpm 检查）。
- 从市场页安装含平台文件的目标（`dsh-hashline-edittool`）。
- 安装过程无 registry 请求的抓包确认。
- 插件重载或更新后旧路由、监听器、标签是否释放或重复。
- 用真实 `releases/latest/download/market-index.json` 的索引在 DSH profile 中走一次安装。

## 仓库内测试覆盖

`node --test tests/*.test.mjs` 当前 71/71 通过。`tests/fork.test.mjs` 固定 fork 身份（Host `offlineMarket` 服务、UI `offline-market` id、bundle 行、没有 `defineTool`、`@deepseek-ai/*` 只在 `peerDependencies`）；`tests/review-fixes.test.mjs` 固定审查修复与 UI 回归；`tests/package-icon.test.mjs` 覆盖 manifest `icon` 的 data URL 规则；`tests/release-detail.test.mjs` 覆盖详情语言与链接改写；`tests/assemble-release.test.mjs` 覆盖增量写出与旧 `release` 引用；`tests/variant-key.test.mjs`、`tests/platform-selection.test.mjs`、`tests/platform-variants.test.mjs` 覆盖 libc 变体与平台判定；`tests/build-plan.test.mjs` 覆盖重建计划；`tests/check-release-needed.test.mjs`、`tests/cleanup-releases.test.mjs` 覆盖 change gate 与清理。它们不能代替上面的真实 DSH 验证。
