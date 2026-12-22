# dsh-offline-market

独立于 DSH 官方自定义插件索引的插件市场。它直接 fork 官方 `deepseek-ai/deepseek-harness`（`dsh-v0.3.0-rc.4`）的 `dsh-plugin-market`、`dsh-client-ui-plugin-market`、实验 bundle 和官方 format 1 解析器，只做最小修改；插件列表只从一个固定的 GitHub Release 来源读取。

仓库同时提供 GitHub Actions 自动化流程：把 `catalog/plugins.json` 里的目标插件和市场本体打包为不依赖 npm registry 的 tgz，并把索引、详情与校验和全部通过 GitHub Release 暴露。

兼容范围：DSH `>=0.3.0-rc.1 <0.4.0`。

## 使用

1. 从目标 Release 下载 `dsh-offline-market-<version>.tgz`，在 DSH 的 Plugins 页通过本地插件入口安装，或执行 `dsh plugin --profile <profile> add <tgz 的绝对路径>`（相对路径会被 pnpm 拒绝）。
2. 打开 Plugins → **离线市场**。列表来自 `market-index.json`。
3. 选择目标插件“安装”。安装地址来自 `market-artifacts.json` 中当前平台和架构对应变体自带的 `release` / `file`（可能指向旧 Release）。

默认 `releaseSource` 为 `https://github.com/ZhWn/dsh-plugins/releases/latest/download/market-index.json`。部署到别的仓库时，在构建时设置 `MARKET_SOURCE_URL`，或修改 `packages/plugin-market/src/release-source.ts` 的 `DEFAULT_RELEASE_SOURCE`。

市场只读取这一个 `releaseSource`，不读写官方自定义索引设置，不注册 `plugin_market` 工具，也不声明 `pluginMarket` 服务。

## 数据流

- `market-index.json`：官方 format 1 索引，字段与官方解析器一致，不添加私有字段。插件的可选 `icon` 取自包 manifest 的 `icon` 字段，以内联 base64 data URL 写入（≤32 KiB）；未声明则不带 `icon`。
- `market-artifacts.json`：独立附属文件，`format: "offline-market/1"`。逐包逐版本列出各 `os`/`cpu`/`libc` 变体的 `release`、`file`、`size`、`sha256`，以及详情资产的位置。
- 详情 JSON：`<name>-<version>.json`，由 Host 从 `detail.release` 对应的 Release 读取，不抓取 npm 或 Git。
- `market-report.json`：每个目标的本次结果、失败原因、保留版本和是否发布。
- `SHA256SUMS`：本次 Release 新增资产的校验和清单。
- `*.tgz`：各目标插件和 `dsh-offline-market` 本体的离线安装包。

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| `packages/plugin-market/` | fork 的官方 Host 服务，服务标识 `offlineMarket`，包名 `dsh-offline-market-host` |
| `packages/ui-plugin-market/` | fork 的官方 Plugins 页市场组件，标签 id `offline-market`，包名 `dsh-offline-market-ui` |
| 依赖方式 | DSH 宿主包（`@deepseek-ai/*`）声明为 `peerDependencies`，由 DSH 的 runtime resolution 提供安装副本；tgz 只携带第三方依赖。共享包的版本范围取目标 DSH 实际安装的版本下限（如 `@deepseek-ai/schemastery ~3.20.0`），不能高于它 |
| `scripts/lib/readme-detail.mjs` | 目标详情 JSON 的生成规则：README 语言识别与相对图片/链接绝对化 |
| `scripts/lib/package-icon.mjs` | 把包 manifest 的 `icon` 读成内联 data URL（≤32 KiB） |
| `market/` | 官方实验 bundle 的 `cordis.patch.yml` 与图标（一条 `offline-market` 插件行，包名 `dsh-offline-market`） |
| `packages/plugin-market-index/` | 官方 format 1 解析器，保持原样 |
| `catalog/plugins.json` | 待打包的目标插件目录 |
| `scripts/build-market.mjs` | 编译 fork 的 Host/UI，产出 `dist/market/` 和 `dist/dsh-offline-market-<version>.tgz` |
| `scripts/package-targets.mjs` | 按 `BUILD_PLATFORMS` 在一个 runner 上交叉构建各平台的目标插件包，产出 `dist/targets/fragment.json`；单个目标失败只记 warning，全部选中目标都失败才非零退出 |
| `scripts/assemble-release.mjs` | 合并平台 fragment 与上一个已发布索引，产出 `dist/release/` |
| `scripts/check-release-needed.mjs` | 每日 `schedule` 的 change gate：catalog 与最新已发布索引一致时跳过整个构建矩阵；同时查询 npm 的 `latest`，发现比 catalog 固定版本更新的版本时输出 `updates` 并触发构建 |
| `scripts/apply-catalog-updates.mjs` | 把 `updates` 中的精确版本应用到当前 checkout 的 `catalog/plugins.json` |
| `scripts/stage-market-release.mjs` | 把市场本体 tgz 与 `market-fragment.json` 直接上传到草稿 Release |
| `scripts/stage-targets-release.mjs` | 把本次构建的 tgz、详情与 `targets-fragment-*.json` 直接上传到草稿 Release |
| `scripts/finalize-draft-release.mjs` | 按 `SHA256SUMS` 删除草稿里的多余候选、上传元数据并用 API digest 校验 |
| `scripts/fetch-previous-release.mjs` | 通过 GitHub API 取上一版索引与 sidecar；只有 API 404 才视作首次发布，其它错误中止 |
| `scripts/cleanup-releases.mjs` | 清理未被当前 `market-artifacts.json` 引用、过期且超出保留窗口的 `market-*` Release |
| `scripts/report-summary.mjs` | 写 GitHub Actions annotation 和 job summary |
| `.github/workflows/market-release.yml` | GitHub Actions 发布流程 |

## 发布流程

`market-release.yml` 运行 `preflight`（只对 `schedule`：catalog 与最新已发布索引一致时跳过整个构建矩阵）→ `prepare`（算出哪些目标需要重建并创建空草稿 Release）→ `market`（构建市场 tgz）→ `targets`（在单个 ubuntu runner 上交叉构建 `linux/x64` 与 `win32/x64`；macOS 暂时禁用）→ `release`（合并 fragment 元数据并把草稿转为正式 Release，然后清理过期 Release），失败时由 `abort` 删除遗留草稿。单个目标打包失败不会让 workflow 变红（其余目标照常发布，失败者保留上一版）；只有全部选中目标都失败才非零退出。构建 job 直接把产物上传到同一个草稿 Release，整个 workflow 没有 actions artifact 的 upload/download，也没有把 tgz 下载回来。

每次发布是增量的：没有变化的目标继续引用旧 Release 里的资产（`market-artifacts.json` 的每个 variant 和 detail 自带 `release` 字段），不会出现在新 Release 的资产清单中。`release` job 只读几 KB 的 fragment 元数据并用 API 的 `digest` 验证，不下载构建产物；草稿里不属于本次 `SHA256SUMS` 的候选会被删掉。未被当前索引引用、超出保留窗口的旧 Release 会被清理，默认保留最近 5 个未引用 Release 和 30 天宽限期。

单个目标失败不影响其它目标：失败目标不更新版本（有旧版本则保留），成功目标照常发布，并输出 `::warning` annotation 与 job summary。完整约定（触发条件、每个 job 的输入输出、资产字段）见 [docs/RELEASE.md](docs/RELEASE.md)。

定时 `preflight` 还会查询 npm registry 的 `latest`：发现比 `catalog/plugins.json` 固定版本更新的版本时，把这些升级写进 `updates`，后续 job 在各自 checkout 上应用它并按新的精确版本构建。发布成功且 `shouldPublish=true` 后，`release` job 把提升后的 `catalog/plugins.json` 提交回 `main`（`GITHUB_TOKEN` 的 push 不会再触发 workflow）；失败则不提交，下次定时重试。旧版本仍保留在索引的 `versions[]` 与 `market-artifacts.json` 中，作为回退与兼容版本。

## 开发与本地检查

```sh
npm ci
npm test
npm run build            # 编译 fork 的 Host + UI
npm run package:market   # build 并产出 dist/dsh-offline-market-<version>.tgz
npm run package:targets  # 按 BUILD_PLATFORMS 交叉构建（默认 linux/x64 + win32/x64）
node scripts/assemble-release.mjs
```

## 文档

- [docs/RELEASE.md](docs/RELEASE.md)：GitHub Actions 发布流程、Release 资产格式与本地复现。
- [docs/INSTALL-VERIFICATION.md](docs/INSTALL-VERIFICATION.md)：安装验收清单、当前验证状态与未验证项。

## 许可

[MIT](LICENSE)
