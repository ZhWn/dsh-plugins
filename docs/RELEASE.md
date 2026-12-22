# 发布流程与 Release 资产

发布由 [.github/workflows/market-release.yml](../.github/workflows/market-release.yml) 完成。目标是把 `catalog/plugins.json` 里的目标插件与 `dsh-offline-market` 本体重打成不需要 npm registry 的 tgz，并把索引、附属文件、详情和校验和全部从 GitHub Release 暴露。

## 触发与权限

- `workflow_dispatch`：手动触发。
- `push`：修改 `packages/**`、`market/**`、`catalog/**`、`scripts/**`、`vendor/**`、`package.json`、`package-lock.json` 或 workflow 本身时触发。
- `schedule`：每天 `17 20 * * *` UTC（北京时间次日 04:17）。避开整点和 UTC 零点（GitHub Actions 调度高负载时段，可能延迟或丢弃），并让结果在北京时间上班前就绪；计划任务可能因 GitHub 队列延迟，需要即时发布时用 `workflow_dispatch` 或 `push`。
- 顶层 `permissions: contents: read`；需要写 Release 的 job（`prepare`、`market`、`targets`、`release`、`abort`）单独声明 `contents: write`。
- `concurrency.group: offline-market-publish`，`cancel-in-progress: false`。

## Job

1. `preflight`（ubuntu-latest）— 仅 `schedule` 事件：把 `catalog/plugins.json`、`package.json` 的版本与元数据和最新已发布 `market-index.json` 比较；同时把每个 npm 目标的 npm `latest` 与 catalog 固定版本比较，有更新时把 `updates` 输出并令 `needed=true`（`workflow_dispatch` 手动触发也做同一 npm 更新扫描；`push` / `workflow_dispatch` 的 `needed` 始终 `true`）。一致则跳过整个构建矩阵；没有已发布索引、fetch 失败或非 npm source 等无法确认的情况也 `needed=true`（保守地照常构建）。
2. `prepare`（ubuntu-latest，`needs: preflight`，`if: needs.preflight.outputs.needed == 'true'`）— `node scripts/fetch-previous-release.mjs` 取上一版索引/附属文件/报告，`node scripts/lib/build-plan.mjs` 逐个目标判断是否需要重建，outputs 提供 `tag` 与 `build`（逗号分隔的目标 id）；随后用 `market-<run_number>-<run_attempt>` 创建空草稿 Release。
3. `market`（ubuntu-latest，`needs: prepare`）— `npm ci`、`npm test`、`npm run package:market`；`node scripts/stage-market-release.mjs` 把 `dsh-offline-market-<version>-sha-<sha10>.tgz` 和 `market-fragment.json` 直接上传到草稿 Release。
4. `targets`（ubuntu-latest，`needs: prepare`）— pnpm 12.24.0、Node 24；`node scripts/package-targets.mjs` 在**一个 runner 上构建所有平台**（`BUILD_PLATFORMS=linux/x64/glibc,win32/x64`，见下文「跨平台构建」），判定每个目标是平台无关还是平台相关；`node scripts/stage-targets-release.mjs` 把成功变体 tgz、详情 JSON 和 `targets-fragment-<os>-<cpu>.json` 直接上传到草稿 Release。
5. `release`（ubuntu-latest，`needs: [prepare, market, targets]`，`if: always() && needs.prepare.result == 'success' && needs.market.result == 'success' && needs.targets.result == 'success'`）— **不下载任何 tgz**。只用 `gh release download` 取几 KB 的 `targets-fragment-*.json` / `market-fragment.json` 元数据；`node scripts/fetch-previous-release.mjs` 通过 GitHub API 取上一版 `market-index.json`、`market-artifacts.json`（只有 API 返回 404 才当作首次发布，其它错误中止）；以 `RELEASE_TAG=market-<run_number>-<run_attempt>`、`VERIFY_HISTORICAL=1`、`ASSEMBLE_REMOTE=1` 运行 `node scripts/assemble-release.mjs`；`report-summary.mjs` 写出 `should-publish` / `tag`；`node scripts/finalize-draft-release.mjs "$TAG" dist/release` 在 `shouldPublish=false` 时删除整份草稿，在 `true` 时删除 `SHA256SUMS` 之外的候选资产、上传 `market-index.json`/`market-artifacts.json`/`market-report.json`/`SHA256SUMS` 并用 API 的 `digest` 校验；随后 `gh release edit --draft=false --latest`，最后执行清理。
6. `abort`（`needs: [prepare, market, targets, release]`，`if: always() && needs.prepare.result == 'success' && needs.release.result != 'success'`）— 仅当 Release 仍为 draft 时删除因构建/发布失败遗留的草稿。

整个 workflow 没有 `actions/upload-artifact` 或 `actions/download-artifact` 步骤。构建产物由构建 job 直接上传到同一个草稿 Release，后续 job 只读 Release API 返回的 `digest` 元数据（以及上条所述的小 fragment JSON），**不需要把构建产物下载回来**。被 `release` job 丢弃的草稿候选资产在 `finalize` 中通过 API 删除，因此最终公开 Release 只包含本次变化的资产。

`preflight` 的 change gate 只在 `schedule` 事件生效：它通过 GitHub API 读取最新 Release 的 `market-index.json` 与 `market-report.json`，逐个比较 `catalog/plugins.json` 的 npm 固定版本、标题/描述/元数据和 `package.json` 的版本，并确认上一次报告没有 `failed` / `partialFailures` 目标；全部一致才输出 `needed=false`，`prepare` 及后续 job 全部跳过（`prepare` 的 `if` 控制）。`push` / `workflow_dispatch` 永远 `needed=true`；索引或报告取不到、JSON 不合法、git source 无法仅凭 catalog 比较时也输出 `needed=true`，所以 gate 只会少跑确定无变化的每日空跑，不会漏掉发布或重试。

定时检查（以及 `workflow_dispatch` 手动触发）还覆盖 npm 的上游更新：对每个 `source.type === 'npm'` 的目标请求 `https://registry.npmjs.org/<name>/latest`（`NPM_REGISTRY_URL` 可改基址），仅当 `semver.gt(latest, catalog.version)` 时为该目标生成 `{ id, name, from, to }` 写入 `updates`，并令 `needed=true`。catalog 仍保存**精确固定版本**：`latest` 只是候选，检测到后通过 `CATALOG_UPDATES` 在 `prepare`、`targets`、`release` 的 checkout 上运行 `scripts/apply-catalog-updates.mjs` 把 `catalog/plugins.json` 的版本推进到该精确版本，之后走原有构建与不可变校验。发布成功且 `shouldPublish=true` 后，`release` 的最后一步把更新后的 `catalog/plugins.json` 提交回 `main`（`GITHUB_TOKEN` push 不触发新的 workflow）；失败或未发布则不提交，下次 `schedule` 重试。npm 请求失败走原有的 cannot verify 路径（`needed=true`）。

**多版本保留**：`assemble-release.mjs` 在升级时把新版本放在 `plugin.versions` 最前并保留 `priorPlugin.versions` 的全部旧版本，同时保留它们在 `market-artifacts.json` 的 artifact 记录（`cleanup-releases.mjs` 因仍被引用而保护其 Release）。Host 按 SemVer 排序取第一个兼容的稳定版为默认版本，旧版本仍可安装；自动升级沿用这套行为，不覆盖旧版本。

## 增量发布

**是否需要重建某个插件，只看它自己声明的源版本和目录元数据，不看依赖。** 已发布归档就是那个版本的含义，依赖后来发布了新的补丁版不构成重建理由——否则重新安装会产出不同字节，而同一版本必须保持不变（immutability），构建会被拒绝，change gate 又会因为看到失败而反复重试。

`scripts/lib/build-plan.mjs` 对每个目标决定构建或跳过：

- 索引里没有这个目标（首次发布、或刚加入目录）→ 构建。
- `source.version` 与已发布版本不同 → 构建。
- 目录里的标题/描述/作者/主页/分类/关键词/标签/排序键与已发布索引不同 → 构建。
- 上一次报告里该目标 `failed` 或有 `partialFailures` → 构建（重试）。
- 其余情况 → 跳过，沿用已发布归档。

被跳过的目标会写进 fragment 的 `skipped`，`assemble-release.mjs` 把它们记为 `unchanged`（而不是 `failed`），因此既不会被 gate 当成失败反复重建，也不会误删已发布的索引条目。

`platformSpecific` 不参与这个判断：它决定怎么打包，不影响发布出来的内容，索引也无法记录它。要让一个已发布的目标改按平台打包，需要递增它的 `source.version`。

`assemble-release.mjs` 把本次各平台 fragment 与上一个已发布索引 / `market-artifacts.json` 比较：

- 某目标本次结果与上一版相同：不写任何资产，索引与 sidecar 仍用上一版对象，`variants[].release` / `detail.release` 保留旧 Release 标签，报告 `unchanged`。新 Release 不包含这些文件。
- 某目标发生变化：只把本次产生的变体 tgz 与详情 JSON 保留在最终 Release（`SHA256SUMS` 只列这些），报告 `success`。

## 跨平台构建与平台相关性判定

**一个 runner 构建所有平台。** npm 的 `--os`、`--cpu`、`--libc` 决定它选择哪些按平台分发的可选依赖，所以在 `ubuntu-latest` 上就能产出 Windows 归档，不需要为每个平台准备 runner。当前发布 `linux/x64`（glibc）与 `win32/x64`；**macOS 暂时禁用**，等市场要提供时再加回。

这有一个用户可见的后果需要明说：市场的 `variantOf()` 只匹配 `os === process.platform` 或 `any`，没有匹配变体的版本会被**静默跳过**（不显示、不报错）。因此对于平台相关的插件（当前是 `dsh-hashline-edittool`）：

| 平台 | 看到的平台相关插件 |
| --- | --- |
| `linux/x64`、`win32/x64` | 全部 |
| macOS、`linux/arm64`、`win32/arm64` | 少一个（无任何提示） |

纯 JS 插件是 `any/any`，不受影响。若要支持更多平台，加进 `BUILD_PLATFORMS` 即可——交叉构建不需要对应 runner。

Linux 固定 `glibc`，不产出 musl 归档——`--libc=glibc` 让 npm 只选 `-gnu` 变体（如 `@tailwindcss/oxide-linux-x64-gnu`），musl 变体不会进入产物。

**变体带上 `libc`，并参与身份判定。** `variant` 记录构建所用的 C 库（`{ os, cpu, libc }`），`market-artifacts.json` 的变体也带该字段，客户端据此只选与本机 C 库一致的归档。两个变体若仅 C 库不同（`linux/x64` 的 glibc 与 musl 各一套原生二进制），按 `os/cpu` 作键会互相覆盖，所以身份键是 `os/cpu`，有 `libc` 时是 `os/cpu/libc`（`scripts/lib/variant-key.mjs`）。三条相关规则：

- **`glibc` 不加文件名后缀**。此前所有归档都在 glibc 环境构建，文件名保持 `<name>-<version>-<os>-<cpu>-<sha10>.tgz` 不变；只有非默认 C 库才加 `-musl` 之类后缀，避免同一个文件改名后被 immutability 判成新字节。
- **旧归档仍按 glibc 比对**。加字段前发布的变体没有 `libc`，但它就是 glibc 那份；`legacyVariantKey()` 让新 glibc 变体仍与它比对，否则升级后第一次发布会以「同版本字节不同」被拒。musl 不继承该回退键——它从来不是那个文件。
- **声明的 C 库必须与构建声明一致**。fragment 的 `platforms` 写 `linux-x64-glibc` 时，标了 `libc: "musl"` 的变体会被 `validateResult()` 拒绝，防止 musl 归档顶着 glibc 构建的名义发布。

**判定某个目标是否平台相关，只看 npm 会不会因平台而改变安装内容。** 依据是 `npm install` 写出的 `package-lock.json` 里每个包的 `os`/`cpu`/`libc` 字段——这正是 npm 自己（`npm-install-checks`）用来决定能否安装的字段：

- 依赖声明了 `os`/`cpu`/`libc`（如 `@vscode/ripgrep-win32-x64` 声明 `os: ["win32"]`）→ npm 只在该平台安装，各平台产物不同 → **平台相关**，按平台分别构建。
- 依赖不声明这些字段（如 `tree-sitter-*` 把一个 tarball 里塞了 6 个平台的 `prebuilds/`）→ 任何平台都装同一份 → **平台无关**，一份 `any/any` 通用。

这条判据取代了早期按 `prebuilds/` 目录、`.node` 扩展名或文件头 magic 猜测的做法。那些启发式会把「单包带多平台产物」误判为平台相关：这类包体积大，但各平台安装结果完全相同，不需要分别构建。

两个必须注意的细节：

- **排除 `dev` 依赖**。`--omit=dev` 不安装它们，但 npm 仍会把它们连同 `os`/`cpu` 一起写进 lockfile。不排除会让一个只依赖 `zod` 的插件因为开发用的 `@tailwindcss/oxide-linux-x64-*` 被误判为平台相关。
- **`libc` 也要比对**。只比 `os`/`cpu` 会漏掉仅靠 C 库区分的依赖；反过来，选定 `glibc` 后 musl 变体不参与判定，否则永远会判为平台相关。

判定是**包的属性，与正在构建哪个平台无关**。曾经写成「本平台能否安装这个依赖」，方向是错的：一个只声明 `os: ["win32"]` 的依赖在 Linux 上会被判为「装不上」→ 证据为空 → 误判为 `any/any`，于是发布一份在 Linux 上构建、缺少 Windows 二进制的归档，并把它发给所有平台。现在只要存在任何非 dev 的平台受限依赖就按平台构建，与构建平台无关。

**没有 lockfile 时该目标直接失败**，不会默认判为平台无关。上游包可能自带 `.npmrc` 里的 `package-lock=false`，npm 因此不写 lockfile；把它当成「没有平台限制」正是上一条的破窗。失败会进入 change gate 的重试路径，而不是静默发出坏归档。

`.git` 与 `.npmrc` 不会进入归档：前者含会变的索引与 reflog（同一 commit 两次构建字节不同，触发 immutability 拒绝后该版本永久发不出去），后者可能含 registry token。git 源在 `cp` 阶段就过滤，`walk` 再兜一层。

gzip 头的 OS 字节固定为 3（Unix）。默认值取自构建机的 `process.platform`。同一环境重复构建字节一致；跨 OS 仍不保证逐字节一致：tar 的 mode 在 Linux 取自 npm 文件、Windows 用 magic fallback，CSS module 的 class hash 取自绝对 filename（2026-12-20 WSL 实测）。实际发布只由 ubuntu-latest 构建，哈希以该环境为准。

`catalog.plugins[].catalog.platformSpecific: true` 仍是兜底：用于不声明平台字段、但运行时自己读 `process.platform` 的包。注意它不参与「是否需要重建」的判断（见上文），改了它要让已发布目标重新打包得递增 `source.version`。

## 发布资产

| 文件 | 说明 |
| --- | --- |
| `market-index.json` | 官方 format 1 索引，不含私有字段。插件的 `icon` 取自包 manifest 的 `icon` 字段（包内相对路径），以内联 base64 data URL 写入（≤32 KiB）；未声明则不带 `icon`。 |
| `market-artifacts.json` | 独立附属文件（格式见下） |
| `<name>-<version>.json` | 详情 JSON 资产：`{ "versions": { "<version>": { "<language>": "<Markdown>" } } }`。语言来自 README 文件名（`README.zh.md`、`README_ja.md`）；没有语言的文件名按文本脚本判断（中文 → `zh`，日文 → `ja`，其余 → `en`）。相对图片/链接被改写成 `<repository>/raw/HEAD/...`、`/blob/HEAD/...`；指向仓库外或绝对地址保持原样。DSH 的详情渲染器只渲染 Markdown 语法，README 里的 HTML `<img>` 会被丢弃，需要显示的图片应使用 `![]()`。 |
| `<name>-<version>-<os>-<cpu>-<sha10>.tgz` | 目标插件离线 tgz。没有任何依赖被 npm 按平台筛选的包只构建一次，标为 `any-any` 并在所有平台通用；依赖声明了 `os`/`cpu`/`libc` 的包按平台分别构建（如 `linux-x64` 与 `win32-x64`），全部平台由同一个 runner 产出（见「跨平台构建与平台相关性判定」）。非 glibc 的 C 库在文件名里加一段（`-musl`）；glibc 是既有默认，不加后缀。catalog 里可用 `"platformSpecific": true` 强制按平台构建。 |
| `dsh-offline-market-<version>-sha-<sha10>.tgz` | 市场本体 tgz（variant 为 `os: any`、`cpu: any`） |
| `market-report.json` | 每个目标的结果报告 |
| `SHA256SUMS` | 本次 Release 新增资产与三个 JSON 的校验和清单 |

归档内容与依赖发布的 tarball 一致，**不裁剪**。有些库把多个平台的预编译二进制放进同一个包（例如 `tree-sitter-*` 在一个 tarball 里带 6 个平台的 `prebuilds/<os>-<cpu>/*.node`，且不声明 `os`/`cpu`，npm 无从按平台筛选），因此平台相关的归档里会出现本平台用不到的文件。这是上游的发布方式，不是我们的打包错误。曾评估过按平台裁剪，结论是不做：判断某个库运行时能否不要某些文件，需要对那个库的实现做出假设，猜错时不会报错、只会在用户机器上失败；多出的体积是可接受的代价。需要按平台分包时，正确做法是像 `@vscode/ripgrep` 那样声明 `os`/`cpu` 并由上游拆包。

构建 job 上传的候选还包含 `targets-fragment-<os>-<cpu>.json` 与 `market-fragment.json` 两类小元数据；`finalize` 会删除它们和一切不在 `SHA256SUMS` 里的候选，它们不会留在最终 Release 中。

### 为什么不用固定 rolling Release

每次有实质变化才发布新的 `market-<run_number>-<run_attempt>` Release，而不是把资产放在一个固定 Release 里滚动覆盖：GitHub 的 release asset 不能原子替换（`gh release upload --clobber` 是先删后传），`market-index.json` 与 `market-artifacts.json` 会出现短暂缺失或新旧混读；`market-artifacts.json` 的每个变体依赖自己的 `release` 指向旧 Release 作为回退，原地滚动会覆盖或删掉这些旧引用；单个 Release 还有 1000 个资产的上限。草稿整体转正（`gh release edit --draft=false --latest`）才是原子的切换点，过期 Release 则由清理脚本按引用和保留窗口处理。

### market-artifacts.json

```json
{
  "format": "offline-market/1",
  "release": "market-123-1",
  "artifacts": [
    {
      "name": "dsh-context",
      "version": "0.92.0",
      "variants": [
        { "os": "win32", "cpu": "x64", "release": "market-123-1",
          "file": "dsh-context-0.92.0-win32-x64-25809224de.tgz",
          "sha256": "<64 hex>", "size": 1547258 },
        { "os": "linux", "cpu": "x64", "libc": "glibc", "release": "market-123-1",
          "file": "dsh-context-0.92.0-linux-x64-1a2b3c4d5e.tgz",
          "sha256": "<64 hex>", "size": 1500835 }
      ],
      "detail": { "release": "market-123-1", "file": "dsh-context-0.92.0.json", "size": 28565, "sha256": "<64 hex>" }
    }
  ]
}
```

`os`/`cpu` 支持精确匹配或 `any`。Host 只读取与当前 `process.platform` / `process.arch` 匹配的变体，并用该变体自己的 `release`/`file` 拼出对应 Release 的下载地址；未更新的插件会指向旧 Release。

`libc` 可选，只在 C 库能区分两个同 `os`/`cpu` 的归档时出现。Linux 上 Host 按自身运行库（Node 报告了 glibc 版本即为 `glibc`，否则为 `musl`）过滤：标了 `libc` 但与本机不符的变体不会被选中，因为它含本机无法加载的原生二进制；非 Linux 平台不做该区分，没有 `libc` 的旧变体在任何平台都仍然可用。

### market-report.json

`format: "offline-market-report/1"`；字段为 `release`、`generatedAt`、`selfPublished`、`targets[]`、`removed[]`、`shouldPublish`。每个 target 的 `status` 为 `success` / `unchanged` / `failed`；失败时带 `failures` 和 `retainedVersion`，部分平台失败带 `partialFailures`。

## 清理与保留

`release` job 末尾的 `node scripts/cleanup-releases.mjs` 会在每次成功跑完 assemble 后执行（包括 `shouldPublish=false` 的轮次），用 GitHub API 列出 release：

- **永不删除**：当前 `market-artifacts.json` 中任何 `variants[].release` 或 `detail.release` 指向的 Release、运行前 `releases/latest` 的标签、`CURRENT_RELEASE_TAG`。
- 只考虑非草稿的 `market-*` tag；其它 tag 不触碰。
- 未受保护的 Release 中，最新 `CLEANUP_KEEP_RECENT` 个（默认 5）保留作回退窗口；发布时间距今不足 `CLEANUP_MIN_AGE_DAYS` 天（默认 30）的也保留；其余才通过 API 删除 Release 及其 tag。
- manual: `node scripts/cleanup-releases.mjs --dry-run` 只输出计划，不删除。输出包含 `protected`、`keptRecent`、`keptYoung`、`deleted`，并写 `GITHUB_STEP_SUMMARY`。

## 合并与保留规则

- 从 `catalog/plugins.json` 删除的插件会从索引移除（记入 `removed`）。
- 某目标本次没有成功变体时，保留上一个已发布版本及其旧资产（`retainedVersion`），只记失败。
- 同版本同平台的字节不能变化；变化会被拒绝并要求递增版本。
- 同版本部分平台失败时，沿用上一版对应平台的旧变体；版本升级时保留上一整版作为回退。
- 没有任何实质变化时 `shouldPublish=false`：`finalize` 删除草稿 Release，不设为 latest，但仍执行清理。
- `VERIFY_HISTORICAL=1` 时会对沿用旧 Release 的资产发 `GET` + `Range: bytes=0-0`（不用 `HEAD`，因为 GitHub 的对象存储对 `HEAD` 的响应头不稳定）确认仍可下载，缺失则中止。
- 打包失败输出 `::warning title=Packaging failed <id>::<message>`；未更新的目标在 job summary 中输出 `::warning title=Target not updated: <id>::...`，并写 `GITHUB_STEP_SUMMARY`。
- **单个目标失败不使 workflow 变红**：它自己的平台记为 failed，其他目标照常发布，`assemble-release.mjs` 保留该目标上一个已发布版本。这是有意的，否则一次上游抖动会让整轮发布停摆。
- **所有选中目标在所有平台都失败时才非零退出**（`package-targets.mjs` 设 `exitCode=1`，输出 `::error title=Every target failed::...`）。此时没有任何东西可发布，草稿会被 `finalize`/`abort` 删除；若仍报成功，故障只会以日志里的 warning 形式留在一次绿色的运行中。选中集为空不算失败——那是计划无事可做，不是做失败了。

## 本地复现

```sh
npm ci
npm test
npm run package:market
npm run package:targets
node scripts/assemble-release.mjs
node scripts/cleanup-releases.mjs --dry-run
```

可用环境变量：

- `MARKET_SOURCE_URL` — 编译进市场的默认 `releaseSource`（`build-market.mjs`）。
- `GITHUB_REPOSITORY` — owner/repo；默认 `ZhWn/dsh-plugins`，也用于索引里的 homepage。
- `RELEASE_TAG` — assemble 产出的 release 标签，默认 `market-<YYYYMMDDhhmmss>`。
- `MARKET_ROOT` — assemble 的根目录，默认仓库根。
- `CATALOG_FILE` — package-targets 的目录文件，默认 `catalog/plugins.json`。
- `VERIFY_HISTORICAL=1` — 用 `GET` + `Range: bytes=0-0` 检查沿用的旧资产仍可从 GitHub 下载。
- `ASSEMBLE_REMOTE=1` — assemble 只读 fragment 元数据，不读本地 tgz；配合 `MARKET_META_FILE`。
- `MARKET_META_FILE` — 市场本体元数据 JSON 路径，默认 `dist/fragments/market-fragment.json`。
- `CURRENT_RELEASE_TAG` — cleanup 额外保护的本次标签。
- `CLEANUP_KEEP_RECENT` — 未引用 Release 的最近保留个数（默认 5）。
- `CLEANUP_MIN_AGE_DAYS` — 未引用 Release 的年龄宽限天数（默认 30）。
- `CLEANUP_DRY_RUN=1` — cleanup 只列计划。
- `CLEANUP_ARTIFACTS` — cleanup 读取的 sidecar 路径，默认 `dist/release/market-artifacts.json`。
- `TARGET_IDS` — package-targets 只处理逗号分隔的这些目标 id（`prepare` 用它只重建源版本或目录有变化的目标）；省略时处理整个 catalog，命名未知 id 会报错。定义为空字符串表示本次一个都不构建。
- `BUILD_PLATFORMS` — 逗号分隔的 `os/cpu[/libc]` 列表，默认 `linux/x64/glibc,win32/x64`；每个平台都由当前 runner 交叉构建。
- `PREVIOUS_INDEX_FILE` / `PREVIOUS_REPORT_FILE` — build-plan 读取的上一版索引与报告路径；省略表示没有可比较的已发布版本，全部构建。
- `GH_TOKEN` / `GITHUB_TOKEN` — stage / finalize / cleanup / fetch-previous / change gate 调用 GitHub API 的令牌（workflow 中为 `github.token`）。
- `GITHUB_EVENT_NAME` — `check-release-needed.mjs` 用来判断是否只对 `schedule` 做 change gate；`push` / `workflow_dispatch` 始终完整构建。
- `CHANGE_GATE_INDEX_FILE` — `check-release-needed.mjs` 的本地索引文件（测试 / 本地复现）；默认通过 GitHub API 读最新 Release 的 `market-index.json`。
- `CHANGE_GATE_REPORT_FILE` — `check-release-needed.mjs` 的本地 `market-report.json`（测试 / 本地复现）。
- `NPM_REGISTRY_URL` — `check-release-needed.mjs` 查询 npm `latest` 的 registry 基址（默认 `https://registry.npmjs.org`）。
- `CHECK_RELEASE_NPM_LATEST_FILE` — 本地 `{ "<name>": "<version>" }` 映射，取代 npm 请求用于测试 / 本地复现。
