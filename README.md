# DSH 插件离线免依赖打包流水线

把**已发布**的 DSH 插件自动转换成「离线、免 build、依赖内嵌」的可安装 `.tgz`，并通过 GitHub Actions 定时扫描、打包、上传 Release；同时**版本锁定在 `plugins.json` 内**、**跑完自动 commit&push 更新仓库**，并生成 **`bundles.json`（离线分发包清单）**。

目标：在无法访问 npm registry 的机器上，用一个 `.tgz` 就能把插件装进 DSH profile 并正确加载。

> 关于订阅源：DSH 插件市场 format 1 的 `source` 仅支持 `npm` / `git`，**没有 tarball/URL 源**，无法分发“依赖内嵌的离线 tgz”，因此**不生成 `index.json`**；离线分发以 Release 上的 `.tgz` 为准（见 `bundles.json`）。

## 目录结构

| 路径 | 作用 |
| --- | --- |
| `plugins.json` | 插件清单 + **版本锁**（每个插件含 `source` / `catalog` / `lock`） |
| `scripts/repackage.mjs` | 核心：版本检测 →（必要时构建）→ 内嵌依赖 → 重写清单 → 导入审计 → 产出 tgz，并把新版本写回 `plugins.json` 的 `lock` |
| `scripts/build-bundles.mjs` | 由 `plugins.json` 的 lock 生成 `bundles.json`（离线清单） |
| `.github/workflows/cleanup-releases.yml` | 定期清理不再被当前 `bundles.json` 引用的历史日期 Release（保留最近 N + 48h 宽限；**永不删固定 `bundles-manifest`**） |
| `scripts/verify.mjs` | 校验：**死 registry + 全新 store** 下 pnpm 离线安装，并对安装后副本做导入审计（`--verify` 时由 `repackage.mjs` 内联调用） |
| `scripts/report-failures.mjs` | 把 `--failures-out` 的失败明细转成 CI error 注解 + Job Summary；**永不判红** |
| `scripts/lib/*.mjs` | 子模块（source / vendor / manifest / import-audit / util） |
| `.github/workflows/offline-plugins.yml` | CI：增量检测/打包/校验/生成清单/**提交回仓库**/**仅把变更产物发布到新的日期 Release**（未变插件 URL 指向旧 Release；另将 `bundles.json` 发布到固定 Release `bundles-manifest`） |
| `bundles.json` | 生成物：全量最新离线清单（每插件 `downloadUrl` 指向其当前所在的日期 Release；含 sha256 / 校验文件名 / 安装命令） |
| `dist/` | 产物：`<id>/<name>-<version>.tgz`、每个 tgz 的 `<name>-<version>.tgz.sha256`、`meta.json` |

## 快速开始（本地）

依赖：Node ≥ 24（与 DSH 一致）、`npm`、`pnpm`、`git`、`tar`。

```bash
# 打包：按 plugins.json 的 pin 只重建有变更的插件（首次会锁版本并写入 lock）
node scripts/repackage.mjs
node scripts/repackage.mjs --print-json     # 打印 changed/skipped/built 摘要
node scripts/repackage.mjs --check-only      # 只检测，不改动、不构建
node scripts/repackage.mjs --force           # 忽略 pin，强制重建
node scripts/repackage.mjs --plugin dsh-context
node scripts/repackage.mjs --verify            # 打包后额外做「死 registry 离线安装 + 导入审计」，不过就丢弃该 tgz 并记为失败
node scripts/repackage.mjs --tolerate-failures --failures-out _failed.json
                                               # 个别插件失败不退出非 0，失败明细写入 JSON（CI 用法）

# 由 lock 生成离线清单
node scripts/build-bundles.mjs               # -> bundles.json

# 校验某个产物（死 registry 离线安装 + 导入审计）
node scripts/verify.mjs dist/dsh-context/dsh-context-0.91.1.tgz
```

## plugins.json 结构

```jsonc
{
  "defaults": { "outDir": "dist" },
  "plugins": [
    {
      "id": "dsh-context",
      "source": { "type": "npm", "name": "dsh-context" },     // version 交由 lock 管理
      "build": false,
      "catalog": {                                            // 展示信息
        "title": { "en": "dsh-context", "zh": "dsh-context 上下文管理" },
        "description": { "en": "...", "zh": "..." },
        "category": "tools",
        "keywords": ["dsh", "dsh-plugin"],
        "homepage": "https://github.com/bowenliang123/dsh-context"
      },
      "lock": {                                               // ← 工具自动写入（版本锁定）
        "version": "0.91.1",
        "name": "dsh-context",
        "publishTimestamp": 1796692498,
        "engines": { "dsh": ">=0.2.0-rc.2 || ..." },
        "resolvedAt": "2026-12-08T15:10:00.000Z",
        "artifact": { "tgz": "dsh-context-0.91.1.tgz", "sha256": "...", "size": 1501678, "builtAt": "..." }
      }
    },
    {
      "id": "harnessmm-desktop",
      "source": { "type": "git", "repo": "https://github.com/YuhuaJiang2002/HarnessMM.git", "ref": "main", "subdir": "dsh-plugin/harnessmm-desktop" },
      "build": false,
      "catalog": { "...": "..." },
      "lock": { "version": "0.1.1-dev.20261208.39d9559f", "baseVersion": "0.1.1", "commit": "39d9559f…", "ref": "main", "name": "dsh-harnessmm", "...": "..." }
    }
  ]
}
```

- `source` 只描述**从哪取**；**具体版本由 `lock` 锁定**（npm 记 `version`，git 记 `commit`）。
- `build`：`false` 或 `{ "commands": ["pnpm install", "pnpm run build"] }`（`source.buildCwd` 指定执行目录）；已提交构建产物的插件（如 HarnessMM）保持 `false`。
- **VCS 来源版本滚动**：git 插件上游 `package.json` 版本常不变而提交在前进，故工具以**提交日期**生成确定性预发布版本 `<baseVersion>-dev.<提交日期YYYYMMDD>.<短SHA>`（如 `0.1.1-dev.20261208.39d9559f`），使每次提交产出唯一 tgz；可用 `source.rollVersion: false` 关闭。npm 来源保持上游版本号不变。

## 工作原理

1. **版本检测**：npm → `npm view <name> version`；git → `git ls-remote` 取 ref 当前提交 SHA。与 `lock` 比较，未变且产物存在则跳过。
2. **取源 & 内嵌**：npm → `npm pack`；git → `git clone --depth 1` 子目录（必要时构建）后 `npm pack --ignore-scripts`。把 `dependencies`+`optionalDependencies` 用 `npm install --omit=dev --ignore-scripts --legacy-peer-deps` 装进 `package/node_modules`，随后**清空 `dependencies`**，删除 `optionalDependencies`/`devDependencies`/`scripts`，**保留 `peerDependencies` 与 `engines`**。
3. **审计 & 打包**：静态遍历 server 入口导入图，断言每个 bare import 都是「Node 内置 / 宿主 peer / 已内嵌」，否则失败；`tar` 成 `.tgz`，并写回 `plugins.json` 的 `lock`。
4. **生成清单**：`build-bundles.mjs` 由 lock 生成 `bundles.json`（未变插件沿用旧 Release 的 `downloadUrl`，变更插件指向新日期 Release）。
5. **发布**：仅当有变更时新建日期 Release，只上传本次重建的 tgz + 其 `.tgz.sha256` + `bundles.json`；未变插件不重传。
6. **故障隔离**：每个插件独立成败。任一插件在「版本检测 / 取源构建 / 导入审计 / 离线安装校验」任一步失败，只会被记为失败（**不写 pin、不留 tgz、不进清单**），其余插件照常 pin、打包、发布。CI 以 `--tolerate-failures --failures-out _failed.json` 执行，再由 `scripts/report-failures.mjs` 用 error 注解 + Job Summary 把失败摊开（**不判红，不阻塞整轮**）；`--matrix-out` 只列**真正打包成功**的插件，避免为缺失的 tgz 生成悬空 `downloadUrl`。

## bundles.json：离线分发清单

`bundles.json` 列出每个插件的 `tgz / sha256 / sha256File / size / downloadUrl / checksumUrl / install`（`install` 已含必填的 `--profile`，常用 `web`/`desktop`），并附 `installWeb` / `installDesktop`。采用**两个 Release**：① 一个**固定 Release `bundles-manifest`**，只放 `bundles.json`（始终最新，稳定下载地址）；② **按日期**的产物 Release（tag 形如 `bundles-YYYYMMDD`，**按北京时间 UTC+8**；同一天的自动/手动触发**共用同一个 Release、不会重复建**），只放本次重建的 tgz 及其 `.tgz.sha256`；**未变更插件的 `downloadUrl` 指向此前构建它的旧 Release**。仓库中也提交一份 `bundles.json` 作为增量基线。历史日期 Release 由 [`.github/workflows/cleanup-releases.yml`](.github/workflows/cleanup-releases.yml) 定期清理（删除不再被当前清单引用的 Release，保留最近 N 个 + 48h 宽限，`bundles-manifest` 永不删除）。有网但无 registry 的机器可：

```bash
# 1) 取最新清单（稳定地址，始终最新）
curl -fsSL https://github.com/ZhWn/dsh-plugins/releases/download/bundles-manifest/bundles.json -o bundles.json
# 2) 按该插件的 downloadUrl 安装到指定 profile（web/desktop 必填）：
dsh plugin --profile desktop add <该插件的 downloadUrl>
# 3) 校验完整性（tgz 与其 .tgz.sha256 放同目录）：sha256sum -c <tgz>.sha256
```

## 安装到 DSH（离线）

```bash
# 本地 tgz（file: 前缀）
dsh plugin --profile <profile> add file:/abs/path/<name>-<version>.tgz
# 例（Windows）：
dsh plugin --profile desktop add file:D:/plugins/dsh-context-0.91.1.tgz
```

`--profile` 是 `dsh plugin` 的**必填**项，常用 `web` / `desktop` 两种 profile。profile 默认 `nodeLinker: hoisted` 且 `autoInstallPeers: false`，清空 `dependencies` 后 `pnpm add` 不会访问 registry。

## 为什么内嵌 node_modules，而不是 esbuild 打包

- **字节保真**：不改动插件已发布的构建产物，规避 `new Worker(new URL('./index.js', import.meta.url))`、动态 `import()`、WASM/原生资源等打包器易错写法（`dsh-context` 有 worker 自引用，`dsh-better-edit` 有动态 `import("chardet")`）。
- **通用**：纯 JS、WASM、原生 `.node` 依赖都能原样带上（原生依赖见「限制」）。
- **离线等价于体积**：`.tgz` 变大一些，换取零联网安装。

## 许可

本项目自身源代码（构建脚本、工作流、配置与文档）采用 **MIT License**，见 [LICENSE](LICENSE)。

> 注意：构建产物是可独立安装的第三方插件包，其内嵌依赖与插件代码**仍受各自许可证约束**（vendoring 会原样保留各依赖包内的 `LICENSE`）。MIT 仅覆盖本仓库自身代码，不改变、也不重新授权这些第三方组件。
