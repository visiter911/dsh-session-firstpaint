# dsh-session-firstpaint

DSH 会话读写的加速与内存瘦身补丁。**纯运行时原型补丁**：不改宿主任何包文件，卸载即还原。
内存收益的口径与限度见 **3.1**：真实大会话上首屏峰值仍然很高，别按「几十 MB」理解。

当前版本 **0.6.1**（`package.json`）。本文按**当前机制**写；历史版本叙述留在
[CHANGELOG.md](CHANGELOG.md)，决策依据在 [DECISIONS.md](DECISIONS.md)。

> **先读这三个数字**（都来自本仓库实测，出处见各节）：
> 单会话常驻 = **常数 × 事件数**，不是 O(1)（`DECISIONS.md` §3）；
> 真实大会话（`c6fe563f`，100,975 事件 / 259.52 MB JSON）的**生产首屏峰值是 574.82 MB**（含解码缓存 memo）；
> 一次「不用缓存、整份读一遍」是 **5,816–5,932 ms**，比 `Session.create` 慢 **2.7 倍**。
>
> ⚠ **样本失效**：`c6fe563f` **已被 DSH 轮转删除，不可复现**。本文所有以它为分母/分子的数字
> （574.82 MB / 259.52 MB / 100,975 条 / `boundary ≈ 94,765` 等）都是**历史留档**，不是当前基线。
> ⚠ **本文数字≠当前验证状态**：下方「支持的宿主版本与验证状态」按**真机已验证 / 代码已改+静态审查 0 / 未验证**三类分列；
> 旧编号第四节那些离线探针结果**不算真机验收**。

---

## 先说人话：用起来是什么感觉

不讲机制，只讲变化。每条一句人话 + 一个本仓库实测数字，最后一格给出处，都能自己复核。

| 你会感觉到 | 实测（本仓库） | 出处 |
|---|---|---|
| **打开 10 万条的大会话，首屏几乎立刻出来** | 首屏 **67–131 ms**；对照：同样一份日志从头读一遍要 **5,816–5,932 ms** | `DECISIONS.md` §2（整份冷读）；首屏数字见 2.1 主线 1（历史实测，机制未变）、`tools/probe-frame-io.mjs c6fe563f` |
| **fork（复制）一个 10 万条会话，从等六秒变成眨一下** | `store.fork()` 端到端 **6,798 ms → 157 ms**；被省掉的那一步 `Session.create` **6,818 ms → 91 ms** | `FAST-RESTORE.md` §2.1；`node --expose-gc tools/probe-fast-restore.mjs` |
| **开着一堆大会话时，内存到底吃多少（按实测口径）** | 真实会话 `c6fe563f`（100,975 条 / 259.52 MB JSON）的**生产首屏峰值**：骨架 **574.82 MB**、列存 **538.06 MB**——列存只低 **36.72 MB（6.4%）**；扣掉两臂共享的 **~519 MB** `coldLogMemo` 图后 **≈56 MB → ≈19 MB（≈3×）**；表示层隔离臂才是骨架 **65.64 MB** → 列存 **9.19 MB**（**7.14×**） | 见 **3.1** 与 **5.3**；定案见 `DECISIONS.md` D-10 |
| **同一个会话反复开，内存不叠加** | 三轮「开 → 用 → 关」的堆增量 **7.75 → 2.01 → 0.08 MB**（`DECISIONS.md` §4.3 记录值；本轮复跑 **7.74 → 2.01 → 0.11 MB**，第三轮同样是噪声级） | `DECISIONS.md` §4.3（口径 (c)，`test.mjs` 第 ① 组）；`node --expose-gc test.mjs` |
| **内存快顶到上限时自己先腾地方，不等着崩** | 兜底阀触发实测 `reclaimed=200MB`（缓存账本口径），真堆 **880 MB → 556 MB（回收 324 MB）** | `CHANGELOG.md` 0.5.8「`memoHeapHighWaterMb` … pressure backstop」节；配置见 4.3 该键 |
| **不放心可以自己验，也可以一键关掉** | `node --expose-gc test.mjs` **141 √ / 0 ×**；停用只在 profile 里加 `disabled: true`，卸载即还原 | `CHANGELOG.md` 0.5.8 同一节；停用方法见 4.1 |
| **追加对话不会变快，但也不会越聊越慢** | 内存 `session.append` 与 `deriveMessages()` 与不装持平（无加速、无可测劣化）；10 万条窗口化会话里追加 1 条并落盘 **29,660 → 5,367 µs（−81.9%）**，装/不装的**增量不再随会话长度增长**（三档 Δ +1,908 / +1,409 / +1,618 µs） | 见 **5.4 活会话追加（live append）**；`tools/probe-live-append.mjs` |

**代价是什么**（这条必须一起读）：省内存靠的是「骨架」——把旧事件的正文字段换成**形状合法的空壳**。所以少数路径会看到空正文或派生历史变少：markdown 导出可能只剩标题与空段落、无参 `snapshotEvents()` 拿到的是骨架（走 `eventAt(seq)` 或真 JSONL/zip 导出才安全）。**逐条列在第六节「已知缺口」**（共 13 条，每条都给了可核对的宿主/插件位置）。装之前请先读那一节。

---

## 支持的宿主版本与验证状态

**当前实际宿主是 0.3.0-rc.1**（宿主整体打进 `resources\app.asar`，`resources\app\dsh\node_modules` 已不存在）。
下面这张表区分**证据等级**——**「静态审查 0」不等于「真机通过」**，两者不可互相替代。

### A. 真机已验证

在真实 0.3.0 桌面版进程 + 真实会话副本上跑出来的结果。

| 项 | 真机证据 |
|---|---|
| **打开 57 MB 会话** | 冷开 `PROFILE-OPEN open=2079ms decode=2079ms io+verify=0ms` √ |
| 热开第二轮 | `HIT … total=56ms`、`firstpaint=58ms` —— ⚠ **单次观测，未稳定复现**（第三轮未命中，走整份解码 `2079ms`）。**不得当作稳定收益引用** |
| 三条 P0 归零 | 三轮累计：`SFP-PACKED-FAILED-NO-FALLBACK=0`、`RANGE-ERROR=0`、`WRITEGUARD-REJECT empty-content=0` √ |
| 计数器 | `prepareNodeBodyReads=0`（真机）√；`blockReads` **已删除**（说明见 `CHANGELOG.md`：`c2534b8` 删死计数；当时真机读数为 0） |
| 0.3.0 适配 | `asar-require` 取宿主符号走通（`SFP-HOSTSYM-SOURCE=asar-require`）、`readEvents` 已接入、`fromData` 通道已落地（`WINDOW-FAST-RESTORE-ARMED` 可见）√ |

### B. 代码已改 + 五方静态审查 0（**不是**真机通过）

- 块读删除与 20k 次正文读消除（`blockReads` 计数本身**已删除**，说明见 `CHANGELOG.md`）。
- `542d98a`：16 个新增计数补入 WINDOW 周期清零块（统一 delta 口径），修掉 `sparseReqs=8540`
  与 `packedFetchBlocks=0` 同框矛盾。**注意：`sparseReqs=8540` 本身是历史累计口径的读数
  （清零块漏归零所致），不是当前 delta；delta 是否一致真机尚未复测 → 本条按「已改未验」记。**

### C. 未验证

| 项 | 状态 |
|---|---|
| **B 发消息** | **未验证** —— 至今没有一次真机通过 |
| **C fork** | **未验证** —— 至今没有一次真机通过 |
| **D 切模型** | **未验证** —— 至今没有一次真机通过 |
| 内存 / 性能双宿主对比 | **未测**（用户要求不跑 24 次进程启动） |

> 上述 B/C/D 的自动化驱动被宿主鉴权链阻断（HTTP/WS 需配对客户端，`headless` 需真实 provider 凭据），已转人工取证。

### D. 旧基线（0.2.2-rc.5，仅历史留档）

| 项 | 值 |
|---|---|
| DSH 桌面版 | **0.2.2-rc.5**（`resources\app\dsh\package.json`；`@deepseek-ai/dsh-session` 同为该版本） |
| Electron | **44.7.0**（安装根目录 `version` 文件） |
| Node（跑探针的那个） | **v26.7.0** |
| V8 堆上限 | **4192 MB** |

**本仓库 `package.json` 里的宿主声明：未声明**（只有 `engines.node = ">=22"`，无 `peerDependencies`/DSH 版本字段）。
插件依赖宿主内部结构（`Session` / `SessionStore` / 事件形状）——**宿主升级导致内部结构变化时可能失效**；
0.3.0 已去掉 `Session.create` / `Session.fromRestore` 并改为 `app.asar` 打包，本条风险已实际发生。

**运行时口径（重要，别混）**：生产侧实际跑的不是系统 `node`，而探针又没跑在生产那个运行时上。

| 运行时 | 版本 | V8 堆上限 | 路径 |
|---|---|---|---|
| 系统 node（**探针用的**） | **v26.7.0** | 4,192 MB | `C:\Program Files\nodejs\node.exe` |
| 宿主自带 runtime node（**生产实际**） | **v24.21.0** | **4,288 MB** | `<安装目录>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`（同目录 `resources\runtime\versions.json` = `{ "node": "24.21.0", "pnpm": "11.28.5" }`） |

- **探针跑在哪个运行时上**：本文所有 `node …` 命令（`test.mjs`、`tools/probe-*.mjs`）用的都是**系统 node v26.7.0**，不是生产侧的 v24.21.0。所以第七节那些数字是**近似**，不是生产实况；两个运行时（v26.7.0 与宿主自带的 v24.21.0）上的**对等复跑在本版冻结时尚未完成**，仓库里也**没有** `RUNTIME-PARITY.md` 这份文档，因此本文不声称任何「跨运行时零差异」的结论。
- **堆上限口径**：探针口径 **4,192 MB**，生产 **4,288 MB**。4.3 里 `memoHeapHighWaterMb` 默认 2600 MB、`heapGuardMb` 默认 2800 MB 是按 4,192 MB 推的；在 4,288 MB 下余量更大，方向是**更安全，不是更危险**。
- **`engines` 声明**：本仓库只有 `"engines": { "node": ">=22" }`，同时覆盖 24.21.0 与 26.7.0；**没有** DSH 版本声明（见上一段）。

---

## 一、它解决什么

| 症状 | 实测锚点 | 机制 |
|---|---|---|
| **会话打开慢** | 冷开首屏 67–131 ms，而整份读取 4–6 s；四路并发解码时首屏被拖到 **11.4 s** | 尾部优先读取 + 单飞合并 + 解码缓存扩容 |
| **OOM** | 几十秒连开十几个大会话把堆推到 **3.8 GB**（V8 上限 4,192 MB）；两次 OOM 形态相同 | 堆压力护栏（进程内强制 mark-compact）+ 正文瘦身 + 窗口化骨架 |
| **切会话 / 前端重连卡死** | 宿主解码缓存只留 2 条，切第三个就重解 **2.7–3.3 s**；会话列表一次 **1.27–1.38 s**；上翻一页 300–1,188 条 | 字节预算 LRU + 列表推模型缓存 + 翻页收窄 |

---

## 二、当前机制：模块地图

主线有 **5 条**，彼此独立、可单独关（见第四节）。**没有「v4-dual」这个机制名**——那是旧版文档与代码注释里的叫法（`index.js:1466` 仍有残留），机制已演进为「窗口化骨架 + 区间回盘」。

| # | 主线 | 模块 | 一句话职责 |
|---|---|---|---|
| 1 | **首屏尾部优先读取** | `lib/tail-read.js` + `index.js`（`installPatch`） | 替换 `SessionController.follow`：只解压日志尾部的 zstd 帧就交出首屏，完整读取转后台 |
| 2 | **解码缓存与重复工作** | `lib/memo-budget.js` | 把宿主的「只缓存 2 条」换成**字节预算 + 条数上限 64 + 空闲 30 s 释放** |
|  |  | `lib/load-flight.js` | 同一会话的并发整份解码合并成一次（`loadSource` 单飞） |
|  |  | `lib/fast-load.js` | 已冻结事件共享引用，跳过 `snapshotLive` 的全量 `structuredClone` |
|  |  | `lib/query-fast.js` | `readSession` 里被丢弃的 `Session.create`、逐事件克隆、每次全量 list 会话 |
|  |  | `lib/catalog-fast.js` | `listChildren` 只读 catalog，却会整份解码父会话 → 走磁盘投影缓存 |
|  |  | `lib/list-artifacts-cache.js` | 会话列表 header 缓存（首次与原实现逐条对比，不一致就永久退回） |
|  |  | `lib/frame-split.js` | 新写入按 500 条/帧分帧，避免单帧装 5 万条（只影响新写入） |
|  |  | `lib/prefetch.js` | 空闲时预计算未归档会话的尾部窗口 |
| 3 | **正文瘦身（slim）** | `lib/slim-events.js` / `lib/slim-memo.js` / `lib/surface-body.js` / `lib/history-cap.js` | 解码缓存里只留结构、不留正文；surface 节点与翻页页内按 seq 回盘补正文 |
| 4 | **窗口化骨架**（内存侧主力） | `lib/windowed-log.js` + `lib/range-reader.js` + `lib/write-guard.js` | 保留尾部 2,000 条真身，旧槽位换成**形状合法**的骨架；窗口外按区间回盘；写盘前逐条回盘，补不到就**拒绝整批** |
| 5 | **fork / restore 快路径** | `lib/windowed-log.js`（`fastRestore` 分支）+ `index.js`（`resolveFastRestore`） | 种子已冻结时改走宿主 `Session.fromRestore(…, 'shared-frozen')`：校验照做、跳过逐条深拷贝与深冻结 |
| — | **护栏与观测** | `lib/heap-guard.js` / `lib/gc-watch.js` / `lib/profile.js` / `lib/sample.js` / `lib/utils.js` | 堆压力强制 GC、卡顿与 GC 归因、分段计时、一次性采样；`utils.js` 提供与宿主同形状的深冻结工具 |

### 2.1 实测锚点（每主线一条）

| 主线 | 实测 |
|---|---|
| 1 首屏 | 尾部优先读：4 个 27–61 MB 会话首屏 **67–131 ms**，磁盘读 20 MB 而整份是 212.6 MB（历史实测，机制未变） |
| 2 缓存 | 5 个最大会话第二遍打开：宿主 7 ms / 3,329 ms / 2,687 ms，插件 **7–9 ms**；单飞三路并发合成一次 `LOAD-FLIGHT lead done=4678ms waiters=2` |
| 3 瘦身 | 63.6 MB / 73,186 条：memo 存全量 **409.5 MB** → 存瘦身 **27.1 MB**；surface 节点回盘比全量回盘快 **10–41×** |
| 4 骨架 | 50,616 条会话骨架 48,072 条，三轮 open 增量 **15.87 / 0.15 / 0.07 MB**；窗口外 `eventAt` 回盘后正文逐字节一致 |
| 5 fork | 合成 100,001 条：**1,770 ms → 155 ms**（11.4×）；真实 `c6fe563f`（100,975 条）：**6,933 → 162 ms**、复跑 **7,316 → 168 ms**（43× 量级）；`probe-fast-restore.mjs` 61 项全过 |

### 2.2 模块状态：未接入 / 已停用 / 默认关（别照着用）

| 模块 | 状态 |
|---|---|
| `lib/compact-log.js`（列式紧凑日志 + `asView()` 代理视图）/ `lib/compact-container.js`（混合容器） | **已接线、默认开（2026-12-17）**：`index.js` 的 `resolveCompactEnabled`（`compactEnabled`）/ `DSH_FIRSTPAINT_COMPACT=1`；`lib/windowed-log.js:604` **静态** import `compact-container.js`，`lib/compact-view.js:51` 静态 import `compact-log.js`（`windowed-log.js:106` 静态 import `compact-view.js` ⇒ 三者都随模块加载），`windowed-log.js:3148-3149` 另有一层惰性 `import()` 兜底。**源码仓库与 npm 包包含同一份完整实现**：`package.json#files` 的 `lib/*.js` 未排除三者，`npm pack --dry-run` 实测 **39 files** 含 `compact-log.js` / `compact-container.js` / `compact-view.js`。见第六节 #3 |
| `lib/compact-view.js` | **随 npm 包与源码仓库发布**：身份表 + 写盘判据，被 `lib/write-guard.js:39` **静态** import，且 `windowed-log.js:106` 静态 import 它 → 即使列存默认关也必须在包里（`npm pack --dry-run` 39 files 实测包含） |
| `lib/checkpoint.js`、`lib/checkpoint-scheduler.js`、`lib/lazy-session.js`、`lib/lazy-decode.js`、`lib/scan-index.js`、`lib/release-holders.js`、`lib/base-seq.js` | **当前无任何模块 import**（死代码，保留供追溯） |
| `lib/body-hydrate*.bak-superseded-*`、`index.js.bak-lazy-wiring-*` | 备份文件，非运行代码 |

---

## 三、内存模型：Θ(n)，不是 O(1)

`session.log` 被宿主强制成**稠密、下标 = seq、长度 = 事件数**的完整数组
（`dsh-session/lib/index.js:1553-1555` 的 `get seq() { return SessionLogOffset(this.log.length) }`），
构造函数无条件把整个 seed 逐个 `push` 进去（`:1479-1490`），`SurfaceManager` 的 `baseSeq` 被焊死成 0（`:1477`）。

**所以插件只能替换数组里的元素，不能缩短数组**——常驻内存必然是 `常数 × 事件数`。
**任何「O(1)」「零成本」的说法都是错的**：完整推导与磁盘回填被否决的实测数据见 **[DECISIONS.md](DECISIONS.md)**。

### 3.1 各口径分开列，不可混比（真实会话实测）

> ⚠ `c6fe563f` 已被 DSH 轮转删除，本小节全部数字为**历史留档、不可复现**，引用时请连同此注一并引。

会话 `c6fe563f`：**100,975 事件 / 259.52 MB JSON**。**不要跨口径做倍数推理。**

**主表（真 heap）**

| 口径 | 窗口骨架 | 列存 | 差 |
|---|---|---|---|
| ① **生产首屏峰值**（含解码缓存 memo） | **574.82 MB** | **538.06 MB** | **−36.72 MB（−6.4%）** |
| ② **扣掉两臂共享的 ~519 MB memo 图** | **≈56 MB** | **≈19 MB** | **≈3×** |
| ③ **再放掉容器后的残余** | **22.24 MB** | **11.02 MB** | 列存更低 |

**另两个口径（不可与上表混比）**

| 口径 | 窗口骨架 | 列存 | 说明 |
|---|---|---|---|
| ④ **表示层隔离臂**（纯表示真 heap） | **65.64 MB**（695 B/ev） | **9.19 MB**（97 B/ev） | 列存 **7.14×**；只说明「表示」本身 |
| ⑤ **自报口径**（`residentBytes()`） | 未测量 | **8.48 MB（88 B/ev）** | 模块对自己列的自我申报，**不是 heap 读数**；不可与 ①–④ 或真 heap 的 `278.9 B/ev` 混比 |

**那 ~519 MB 是什么**：`coldLogMemo`（宿主解码图，`COLD_LOG_MEMO_MAX_ENTRIES=2`，`persistBatch` 一写就删 → 本质是**交接缓存**）。同口径下 `rangeReader` / `frameIndex` 缓存为 **0.00 MB**（排除）；`Session.seed` 拷贝**不存在**（清它只掉 0.01 MB）。

**释放语义（已核查，无缺口）**：排除测量假象（探针的诊断局部量自己拉着那份 frozen 事件图）之后，**列存路径的释放语义与窗口化路径等价**——`snapshotEvents` 对列存会话短路走 `compactSnapshot()`（`lib/windowed-log.js:805-824` → `:1586`，注释「不写 `eventsSnapshot`」），`tryCompact` 换 `log` 前置 `undefined`（`:1788`）、`decompact()`（`:1855`）、`tryWindow()`（`:1513`）都有；`eventsSnapshot` 一直是 `undefined`，**不需要修**。（这是核查结论，不是修复记录。）

**诚实限定（这一条决定窗口化到底省什么）**：真实会话里 payload 集中在上文窗口/保留集（`keep` 仅占前缀 **1.48%**、最长连续 run **10 条**），所以窗口化在真实大会话上省的主要是**打开速度**（**11 ms vs 80 ms**），**不是内存**。

**列存默认开（2026-12-17 用户定案）**——生产里 `dsh-session-title:288` 每次 open 调 `snapshotEvents()`；现在 title provider 走 `title-minimal` 视图，只收集 `user/message` + `session/title`（087d 实测 1,379 / 22,619 条），不再构造其余前缀惰性对象。关闭方式：`compactEnabled:false` 或 `DSH_FIRSTPAINT_COMPACT=0`。

**限制（如实）**：`title-minimal` 减少 title provider 的全量遍历，但宿主其他 `snapshotEvents()` 消费者仍可能整段遍历；`collectSessionTitleMessages` 在 rc3 未导出，未做真实函数级对拍，只有 `foldSessionTitle` 真函数对拍通过。

**一句话**：√ 表示层 7.14×、扣掉共享 memo 后 ≈3×；√ 默认开启（title-minimal 已减少 title 全量遍历）；瞬时峰值风险被削弱但**未完全消除**。

---

## 四、开关与配置

### 4.1 启用（必须登记 `dsh.profile.bundles`）与停用（不改代码）

**本包是 bundle 型插件，装载只认 profile `package.json` 的 `dsh.profile.bundles`。**
`package.json` 里声明了 `dsh.bundle.patch: ./cordis.patch.yml`，宿主启动时只把 **`dsh.profile.bundles` 数组里的
每个包当成一层**来组装，再读该层自己的 `cordis.patch.yml`（本包是 `- insert: - id: session-firstpaint`）。
**没进这个数组 = 这一层根本不参与组装**，所以下面这些做法实测都装不上（远端干净机器逐条试过）：

| 只做了这一步 | 结果 |
|---|---|
| profile `cordis.patch.yml` 加 `- id: session-firstpaint` + `name:` + `config:` + `disabled: false` | **不装载** |
| 再把 `<profile>\node_modules\dsh-session-firstpaint` 做成指向包目录的 junction | **不装载** |
| 再在 profile `package.json` 的 `dependencies` 写 `"link:…"`，并用宿主自带 pnpm 真 `install`（产出 `.modules.yaml` / `pnpm-lock.yaml`） | **不装载** |
| **把包名写进 `dsh.profile.bundles`** | **立刻装载** |

> 为什么容易踩：`dsh-plugin-manager` 的 `reconcile()` 只对**本次 install 新加的 dependency** 自动
> `bundles.push(name)`（`@deepseek-ai/dsh-plugin-manager/lib/index.js`；函数里有 `if (beforeDeps.has(name)) continue`）。
> 用 `link:` / junction / 手改 `dependencies` 装上时它已是「已有依赖」，**不会**替你登记。

**正确步骤（三步，缺一不可）**

1. 让包在 profile 里可解析：profile `package.json` 的 `dependencies` 加
   `"dsh-session-firstpaint": "link:<本包绝对路径>"`（或 `file:` / npm 版本号），并在 profile 目录用宿主自带 pnpm 真装一次
   （`<安装目录>\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`；同目录 `versions.json` 里有 pnpm 版本）。
2. 把包名登记进 **`dsh.profile.bundles`**：

   ```json
   {
     "dependencies": { "dsh-session-firstpaint": "link:C:/path/to/dsh-session-firstpaint" },
     "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "…", "dsh-session-firstpaint"] } }
   }
   ```

3. **重启 DSH**（`dsh.profile.bundles` 变化不是热重载）。

**profile 的 `cordis.patch.yml` 只负责配置覆盖，不负责装载**——`id` / `name` / `config` 是给已组装条目用的：

```yaml
- id: session-firstpaint
  name: dsh-session-firstpaint
  config:
    maxMessages: 80
    windowEnabled: true
```

#### 停用（不改代码）

在 profile 的 `cordis.patch.yml` 里该条目加 `disabled: true`：

```yaml
- id: session-firstpaint
  disabled: true
```

热重载时 `ctx.effect` 的还原函数把补丁换回原方法（`PATCHED` 存还原函数本身，新装载先摘旧包装，还原时核对原型方法是否仍是自己装的）。

### 4.2 环境变量

| 变量 | 值 | 作用 |
|---|---|---|
| `DSH_FIRSTPAINT_WINDOW` | `1` | 打开窗口化（等价 `windowEnabled: true`） |
| `DSH_FIRSTPAINT_FAST_RESTORE` | `0` | 关闭 fork/restore 快路径 |
| `DSH_FIRSTPAINT_COMPACT` | 未配置（默认开） | `0` 关闭列式紧凑日志（`1` 显式开启；`compactEnabled:false` 优先压掉）。**默认开**；**源码仓库与 npm 包是同一份实现**（`npm pack --dry-run` 39 files 含 `compact-log.js`/`compact-container.js`/`compact-view.js`），从 npm 装的版本也能打开；ON 路径已通过 parity/contract/test（第六节 #3），默认开 |
| `DSH_HOME` | 路径 | 诊断日志与会话根目录的基准（默认 `~/.dsh`） |

### 4.3 配置项（键名与默认值均核对过 `index.js`）

代码默认值取自各模块常量；「当前 profile」列取自 `~/.dsh/profiles/<profile>/cordis.patch.yml`（:403-428）。

| 键 | 代码默认 | 当前 profile | 作用 / 解析位置 |
|---|---|---|---|
| `maxMessages` | **50** | 80 | 冷开与热开共用的消息上限（`index.js:552`，`DEFAULT_MAX_MESSAGES=50`） |
| `turnWindow` | **3** | 3 | 首屏按整轮对齐的轮数，`0` = 按消息数硬截（`index.js:565`） |
| `turnMinMessages` | **20** | 20 | 3 轮太小就再多吃一轮的阈值（`index.js:578`） |
| `turnMaxTurns` | **4** | 4 | 多吃一轮的上限（`index.js:591`） |
| `prefetchMessages` | **2** | 5 | 预缓存消息数（`prefetch.js:33`） |
| `prefetchBudgetKb` | **8192** | 8192 | 预缓存内存上限（`prefetch.js:30`） |
| `prefetchDelayMs` | **30000** | 30000 | 启动后延迟多久开始预取（`prefetch.js:36`） |
| `memoBudgetMb` | **900** | 500 | 解码缓存字节预算（`memo-budget.js:42`；条数上限 `MAX_ENTRIES=64`、空闲 `IDLE_SWEEP_MS=30 s` 为常量） |
| `memoHeapHighWaterMb` | **2600** | 3000 | **兜底阀**：堆超过该水位就把解码缓存砍到半预算（`memo-budget.js` 的 `relievePressure`，默认值 `MEMO_BUDGET_DEFAULTS.heapHighWaterBytes`）。与 `heapGuardMb` 是**两级不同性质**的手段——GC 只能收垃圾，收不掉缓存仍持有引用的解码结果，所以兜底阀水位**高于** `heapGuardMb` 是设计；同栈触发后打 `MEMOBUDGET-PRESSURE … reclaimed=<MB>` |
| `heapGuardMb` | **2800** | 2800 | 超过就强制一次全量 mark-compact（`heap-guard.js:37`） |
| `heapGuardCooldownMs` | **3000** | 3000 | 两次强制 GC 最小间隔（`heap-guard.js:40`） |
| `heapGuardIntervalMs` | **1500** | 1500 | 堆检查周期（`heap-guard.js:43`） |
| `historyPageEvents` | **300** | 300 | 翻页统计阈值（`history-cap.js:171`） |
| `historyTurnMinMessages` | **1** | 1 | 翻页回包里的 `turnWindow.minMessages`（`history-cap.js:202`） |
| `historyTrimStream` | **true** | true | 清空翻页回包里的 assistant stream（`history-cap.js:259`） |
| `historyRewrite` | **false** | false | 改写翻页回包（**会跳页**，默认关；`history-cap.js:273`） |
| `windowEnabled` | **false** | **true** | 窗口化开关（`index.js:553`）。默认关：窗口语义影响所有读历史的宿主插件 |
| `windowEvents` | **2000** | 2000 | 尾部窗口事件数（`windowed-log.js:239`），但**已降级为「下限保护」，不再是主判据**：keep 集现在按 surface 取值 = `surface(±1) ∪ floor 300 ∪ 活跃尾部 50 ∪ 最后 2 条 ∪ FULL 类型`。实测 `keep 2000 → 300`、`keptFull 21,134,983 B → 11,113,957 B（−47%）`（见 5.5）。另有 `MIN_EVENTS=3000` 门槛：会话不足 3,000 条不窗口化 |
| `fastRestore` | **true** | 未配置（= true） | fork/restore 快路径（`index.js:574`）；与窗口化**正交** |
| `compactEnabled` | **true** | 未配置（= true） | 列式紧凑日志开关（`index.js` `resolveCompactEnabled`）。**默认开**；`compactEnabled:false` 或 `DSH_FIRSTPAINT_COMPACT=0` 可关。环境变量 `DSH_FIRSTPAINT_COMPACT=1` 是 fallback；`compactEnabled: false` 显式压掉环境变量。**默认开**；title provider 已走 title-minimal 视图（087d 仅 1,379 条），但其他消费者仍可能整段快照。 |
| `compactMinEvents` | **3000** | 未配置 | 低于该事件数不建列存（`index.js:488-494`，照抄窗口化的 `MIN_EVENTS` 门槛） |
| `compactLru` | **2000** | 未配置 | 列存事件 LRU 容量（`index.js:506-512`；对齐 `compact-log.js` 的 `DEFAULT_LRU_CAPACITY`，宿主 `surface.js:609` 的同 seq 同对象规则需要它） |
| `canarySessionIds` | **不限制**（未配置/空数组） | 未配置（= 不限制） | 单会话灰度名单（`index.js` `resolveCanarySessionIds`）。**非空时只有命中的会话**才允许尝试优化通道（window / packed / compact），其余会话走原始完整读路径、数据不变；缺省/空/非法值 = 所有会话都允许（行为同 0.6.0）。匹配：完整 id 精确相等，项以 `*` 结尾才按前缀匹配（`"session-"` 这类半截前缀仍按精确）。只限制「谁允许尝试」，不改 allowlist 内部优先级：0.3.0 下仍是 window 优先于 compact，单会话测列存仍需 `windowEnabled:false`。拒绝计数 `stats.canaryDenied`、原因码 `canary-not-allowlisted`；`WINDOW-ARMED` 仅在灰度生效时追加 `canary=Nexact+Mprefix` |
| `sessionsRoot` | `<DSH_HOME>/sessions` | 未配置 | 写盘防护与区间读取定位会话文件用；**不传会退化**（`index.js:147`、`:1197`） |
| `profileThresholdMs` | **200** | 未配置 | 冷读分段计时阈值（`profile.js:29`） |
| `stallThresholdMs` | **120** | 未配置 | 卡顿上报阈值（`gc-watch.js:26`） |
| `gcThresholdMs` | **150** | 未配置 | GC 归因阈值（`gc-watch.js:29`） |
| `sample` | **false** | false | 一次性 CPU 采样（默认关，避免自激卡顿） |
| `sampleWindowMs` | **30000** | 60000 | 采样窗口（`sample.js:25`） |
| `sampleIntervalUs` | **10000** | 10000 | 采样间隔（`sample.js:22`） |

### 4.4 不生效 / 已废弃的键

| 键 | 状态 |
|---|---|
| `memoHeapHighWaterMb` | ~~不生效~~ **已接上并生效（2026-12-08 修复）**：原来 `index.js` 解析它并传 `heapHighWaterBytes`，但 `installMemoBudget` 的形参只收 `{ persistence, diag, budgetBytes }`（`lib/memo-budget.js:199-203`），值被静默丢弃、`MEMO_BUDGET_DEFAULTS.heapHighWaterBytes` 是 `undefined`。现在参数被接收、默认值进 `MEMO_BUDGET_DEFAULTS`（2600 MB）、触发时打 `MEMOBUDGET-PRESSURE heap=… used=… after=… reclaimed=…`。**不是重复项**：`heapGuardMb` 的 `collectGarbage` 收不掉缓存持有的活对象，本兜底阀的 `evictTo(budget/2)` 才是唯一能真降堆的动作，两级叠加、水位更高是对的 |
| 旧文档注释里的「日志滑窗（v4-dual）」 | 指的就是 `windowEnabled` / `windowEvents` 这一组键；**名字已废弃**，键名与语义未变 |

---

## 五、已验证的红线

按「会不会毁数据」排序。前三组都在真实会话上跑过（`probe-e2e.mjs` / `probe-persistence.mjs`）。

### 5.1 写盘：骨架绝不允许落盘（不可逆）

| 风险 | 防护 | 验证 |
|---|---|---|
| 空正文/骨架被写进 `session.v4.jsonl.zstd` | `lib/write-guard.js`：`persistBatch` / `materialize` 逐条回盘，**补不到就拒绝整批并抛错**（宁可写失败，不可写坏） | `probe-persistence.mjs` **44/44 全过** |
| `prepare` 路径（create / fork / subagent fork） | `windowed-log` 的 `rehydrateSeed` 整段回盘，补不全直接抛 | E2E 检查 4/4b：骨架 48,072 → 0，重载正文逐字节相同 |
| seq 空洞（丢弃单条导致） | `write-guard.refuseBatch`：三条失败点全部抛错 | 实测：断号会让会话**永久不可读**（`row 1 has seq gap`），故拒绝优于丢弃 |
| 整份重压成单帧 | `frame-split` 只切新写入；历史文件不重写 | — |

### 5.2 内容：正文必须逐字节可还原

| 断言 | 判据 | 结果 |
|---|---|---|
| 正文逐字节 | 强制重算 derived 后 `deriveMessages()` 与「未窗口化全量载入」逐字节相同 | E2E PASS（`a84d0598` 434,732 B / `2f6ffdc8` 662,076 B，空块 0） |
| 窗口外节点回填 | `eventAt` 回盘后单条投影与基线 `isDeepStrictEqual` | PASS |
| 落盘重载 | fork → 写盘 → `fromRestore` 重读，正文与前缀一致 | PASS |
| 导出非空 | 真 JSONL/zip 导出 ≥ 基线（正文块数与字符数） | PASS（`session.md` 7.30–9.89 MB） |

### 5.3 内存：真实大会话的绝对量很大，验收口径照旧

**验收口径（仍按 (a)(b)(c)，但 (a)(b) 那两行是合成数据，不可外推）**：

| 口径 | 判据 | 最近实测 |
|---|---|---|
| (a) 绝对常驻 MB（主指标） | 每个 n 各报一次真 `heapUsed` | n=1 万/5 万/10 万：**2.47 / 13.30 / 26.40 MB** ——**合成数据**口径 |
| (b) 真 heap B/event 斜率 | 独立子进程，**不设上限阈值**（Θ(n) 只能压不能消） | **278.8–278.9 B/ev**（连跑两次）——**合成数据的真 heap**，不代表真实会话 |
| (c) 3 轮 GC 收敛 | 第 3 轮增量 ≈ 0 | **7.75 → 2.01 → 0.08 MB**；E2E 另一会话 16.85 / 0.13 / 0.07 MB |

**真实会话实测（`c6fe563f`，100,975 事件 / 259.52 MB JSON，真 heap）** —— **该会话已被轮转删除，本表不可复现，仅留档**：

| 口径 | 窗口骨架 | 列存 | 差 |
|---|---|---|---|
| ① 生产首屏峰值（含 memo） | **574.82 MB** | **538.06 MB** | **−36.72 MB（−6.4%）** |
| ② 扣掉两臂共享的 ~519 MB memo 图 | **≈56 MB** | **≈19 MB** | **≈3×** |
| ③ 再放掉容器后的残余 | **22.24 MB** | **11.02 MB** | 列存更低 |

- 表示层隔离臂（另一套口径，**不可与上表混比**）：骨架 **65.64 MB / 695 B/ev** → 列存 **9.19 MB / 97 B/ev**，列存 **7.14×**。
- **那 ~519 MB 是 `coldLogMemo`**（宿主解码图，`COLD_LOG_MEMO_MAX_ENTRIES=2`、`persistBatch` 一写就删 → **交接缓存**）。同口径 `rangeReader` / `frameIndex` 缓存 **0.00 MB**（排除）；`Session.seed` 拷贝**不存在**（清它只掉 0.01 MB）。
- **释放语义无缺口**：排除测量假象后，列存路径的释放语义与窗口化路径**等价**，`eventsSnapshot` 一直是 `undefined`，**不需要修**（见 3.1）。
- **列存默认关的理由是瞬态峰值**：`dsh-session-title:288` 每次 open 都整段调 `snapshotEvents()`，列存路径的 `compactSnapshot()` 会瞬时物化 10 万条冻结数组（可回收、非常驻，大会话上是 **GB 级瞬时峰值**来源）。见 3.1 与第六节 #13。
- 自报口径（`residentBytes()` = **8.48 MB / 88 B/ev**）**不是 heap 读数**，不要拿它跟上面任何一格比。
- **8.48 MB 的到达路径是「semantic retention」（DOM/知识图谱/注解）还是「`seq` 数组」（run 状态/向量缓存），是两套不同的内存行为；`seatBytes()` 不是 heap 读数，也不跨会话可比。**
- **基线作用域（2026-12-17 修正）**：8.48 MB 是 **c6fe563f 100,975 条**的采样；`probe-compact-log` 不再把它套到其它会话。
  - 087d8b7f（22,205 条）实测 11.83 MB / 558.7 B/ev，原因是其 `surfaceMessage` 正文本体 7.62 MB；
  - 同会话旧提交对照：`2f06c23^` = 11.83 MB、`1284fa7^` = 11.74 MB，当前 11.83 MB，**无数量级回退**；
  - 非采样会话的绝对常驻检查输出 `SKIP baseline-not-sampled`，不是 PASS 也不是回退；要新增基线必须给出同会话旧版本对照。

口径定义与「为什么废弃 `B/ev < 30`」见 [DECISIONS.md](DECISIONS.md) §4；本轮定案见 D-10。

---

### 5.4 活会话追加（live append）：**没有加速**；0.5.9 去掉了写盘的 O(n)，只剩与长度无关的常数

插件的优化全在**冷开**（tail-read 首屏 + 窗口化骨架）。**已经打开的活会话**在首帧之后
`startInner()` 就把控制权交回宿主原实现，所以「追加对话」这条路上插件不是快，而是**只剩守卫成本**。
0.5.8 首次把这份成本测出来，结论是它**随骨架条数线性放大**（10 万条窗口化会话里追加一条并落盘：
不装 3.56 ms、装 **29.66 ms**，**+733%**）。**0.5.9 把那段 O(n) 去掉了**：同一场景装 **5,367 µs**
（A/B 比值 **5.95× → 1.43×**），装与不装之间的增量从「随 n 涨」变成**三档持平的常数**。

**口径**：真 `@deepseek-ai/cordis` Context + 真 `SessionStore` + 真 `dsh-session-persistence-jsonl`
（真 zstd 写盘，全部落 `%TEMP%`）+ 真 `Session`。A 组**根本不加载插件**（连 `index.js` 都不 import），
B 组完整 `apply()`（`windowEnabled: true`）。因为插件补丁打在 `SessionStore.prototype` /
`Session.prototype` / persistence 原型的**进程全局原型**上，同进程「先装后卸」拿不到干净基线，
所以**交替放在子进程粒度**做（每轮 A→B、下一轮 B→A）；每个子进程 5~6 个样本、**丢首样本**
（JIT/冷缓存），每格 **10 个保留样本**（10 万档 8 个）的中位数，单位 **µs**，`Δ` = 装 B − 不装 A
（**这一列才是本次修复的核心证据**）。每档单独一个子进程、`--max-old-space-size=768`。

**两列改前**：`0.5.8 CHANGELOG` 那次实测（1k/20k 档），以及 `lib/write-guard.js:242-243` 注释里
留下的 0.5.8 复跑（100k 档：不装 **3,770 µs** / 装 **22,432 µs**）。改后列是本次发布复核轮
（同一支探针、同机、串行、exit 0）。

| 场景 | 不装 A | 装 B（0.5.9） | **改后 Δ（装−不装）** | 改前 Δ |
|---|---|---|---|---|
| 追加 1 条：一次落盘（n=1,000，**未**窗口化） | 3,766 | 5,674 | **+1,908（+50.7%）** | +2,220（+66%） |
| 追加 1 条：一次落盘（n=20,000，18k 骨架） | 3,665 | 5,074 | **+1,409（+38.4%）** | +7,320（+200%） |
| 追加 1 条：一次落盘（n=100,000，98k 骨架） | 3,749 | 5,367 | **+1,618（+43.2%）** | **+18,662 → +26,100** |
| 追加 100 条：一次落盘（n=100,000） | 6,453 | 8,221 | **+1,768（+27.4%）** | **+17,906** |
| 一个完整 turn（8 条）：一次落盘（n=100,000） | 4,623 | 5,915 | **+1,292（+27.9%）** | **+16,637** |
| 追加 100 条：一次落盘（n=20,000） | 6,095 | 7,867 | **+1,771（+29.1%）** | +6,910（+111%） |
| 一个完整 turn（8 条）：一次落盘（n=20,000） | 3,955 | 5,463 | **+1,508（+38.1%）** | +6,270（+157%） |
| `persistBatch` 直写（不经 live 缓冲，n=20,000） | 3,580 | 5,068 | **+1,489（+41.6%）** | +1,650（+48%） |
| 追加 1 条：**内存** `session.append`（n=20,000） | 421 | 416 | −5（噪声） | ≈ 0（噪声） |
| append 后 `deriveMessages()`（n=100,000） | 78 | 77 | −1（噪声，派生条数相同） | ≈ 0（噪声） |

> **轮间漂移，如实标注**：20k 档「追加 1 条落盘」另一次复跑是 不装 3,560 / 装 **5,552 µs**
> （−50.3%），本次复核轮是 5,074 µs（−53.7%）——**同一形状，绝对值差 ~0.5 ms**，两个都列出来，
> 不挑好看的那个。100k 档的改前 Δ 同样有两次记录（+18,662 与 +26,100 µs），差在机器状态，
> 但**两次都是「随骨架条数放大」的同一形状**。

**一句话结论**：活会话追加**没有任何加速**——内存 `session.append` 与 `deriveMessages()` 与不装
基本持平（差异在极差之内，方向不一致）。**写盘那条路仍有成本，但成本不再随会话长度恶化**：
装与不装之间只剩一个**常数项**，三档 n=1,000 / 20,000 / 100,000 的 Δ 分别是
**+1,908 / +1,409 / +1,618 µs**（100k 档追加 100 条与整 turn 是 +1,768 / +1,292 µs）——
**与 `log` 长度无关**。修复前同一列是 +2,220 / +7,320 / +18,662 µs，随骨架条数线性放大。

**本次修复（0.5.9）：O(n) 扫描 → 按 seq 点查的闭包**

`lib/write-guard.js` 的 `liveGuardHint()`（docstring `:232-285`，实现 `:286-312`）原来在
`repairBatch()` 第一步**无条件全量遍历 `session.log`** 建 `Map<seq,true>`：

```js
for (let i = 0; i < log.length; i++) if (isSkeletonEvent(log[i])) seqs.set(i, true)
```

窗口化会话 90%+ 是骨架，于是**每一次写盘**都付一次 O(n)（实测斜率 ≈0.26 ms / 1000 骨架；
18k → +7.3 ms、98k → +26.1 ms）。但那张表**唯一的消费者**是成员判据
`liveSkeletons.has(event.seq)`——也就是「活动 log 在该 seq 的槽位是不是骨架」，这本来就是
**一次 O(1) 数组索引**，没有任何调用方需要「整份 log 的骨架全集」。所以改成**点查闭包**，
判据逐字等价：

```js
isLiveSkeleton: (seq) => typeof seq === 'number' && seq >= 0 && seq < log.length
  && isSkeletonEvent(log[seq])          // lib/write-guard.js:305-311
```

**没有**改成「按会话缓存 seq 表」——理由见 `DECISIONS.md` D-7：`session.log` 的槽位会被**就地改写**
且方向有四种（`tryWindow` 真身→骨架、`surface-body.js:166` 骨架→真身、`decompact()` 换数组对象、
`stop()` 填回真身），漏一条失效就会「骨架被判放行 → **不可逆空正文落盘**」。点查没有失效面：
它读的就是**调用当下的** `log`（与旧实现同一同步时刻），闭包只活一次 `repairBatch()`，也不新增
按 id 累积的表。等价性用**逐字复刻的改前逻辑对拍**：400 个随机用例、命中 **79** 例、
**不一致 0**（对拍是一次性脚本，未入库）。列存会话仍优先走 `compactWriteHint`、**从不遍历容器**
（`:287-301`），也是 O(1)。

**残余（未归因，如实写）**：装/不装之间的**常数项 ≈ +1.4~1.9 ms/次**依然存在（0.5.8 记录为
+2.2~2.8 ms），与 log 长度无关。它明显高于「两层包装应有的微秒级开销」：`index.js` 的 `repair()` →
`rehydrateForWrite()` 快路径（批次里没有骨架就原样返回，`windowed-log.js:1647`，**零磁盘 IO**），
再叠 `write-guard.js` 的 `repairBatch()`。这一项**没有拆到具体行**（`DECISIONS.md` D-7 未决项保留）。
**没有触发回盘**：`rehydrateForWrite` / `refuseBatch` 只在批次本身含骨架时才读磁盘，正常追加的新
事件永远不是骨架，探针全程无 `WINDOW-WRITE-SKELETON` / `WRITEGUARD-*` 命中。

**怎么取舍**：写盘延迟敏感的长期对话会话（>3 万条）仍可以用 `windowEnabled: false` 换掉这
~1.5 ms 常数（代价是每个槽位都带真身，常数更大）；但**不再需要为了「越聊越慢」而关窗口化**——
随 n 放大的那一段已经没有了。只看首屏、之后不怎么聊的场景，窗口化仍然划算，但**理由要写对**：
真实大会话上它省的主要是**打开速度**（11 ms vs 80 ms），首屏峰值上的内存收益并不大（见 3.1 与 5.3）。

---

### 5.5 打开一个 100k 会话的 13 s：**94.3% 在宿主**

「插件让大会话打开变快」必须写成可分解的账，否则没法判断还剩多少空间。真机 100k 会话
打开（约 **13 s**）的构成：

| 段 | 耗时 | 归谁 |
|---|---|---|
| `Session.create`（clone + freeze） | **7,337.8 ms** | 宿主 |
| `open`（全量 decode） | **4,938.7 ms** | 宿主 |
| 尾读（首屏） | **497.7 ms** | 插件 |
| 窗口化 | **237.8 ms** | 插件 |

- √ 宿主 **94.3%**，插件 **5.7%**。
- √ `Session.create` 那 **7.3 s 今天已被消除**：`Session.fromRestore(…, 'shared-frozen')` 实测 **6,964.9 ms → 679.0 ms**（create 段 `cost=9ms`；改前打 `WINDOW-FAST-RESTORE-SKIP reason=no-session-class`；`probe-fast-restore` 61 项全过）。
- **口径提醒**：本次 679.0 ms 与旧轮的 91 / 162 ms **不同口径**——679.0 含**窗口化准备（`tryWindow`）开销**，create 段本身 `cost=9 ms`（见 `WINDOW-FAST-RESTORE` 日志），**不可与旧值直接比较**。
- × 剩下 **~5 s 是宿主的全量 decode**，插件够不到——**七条想绕开 decode 的路线已全部实测证否**，见 `DECISIONS.md` **D-11**（逐条结论搬自 `CHANGELOG.md`「Verified and rejected」表）。注意：这**七条**与 §5.6「六条被证否的路线」是**两份不同的清单**（后者是存储/判据类路线，前者专指想绕开宿主 decode 的尝试），不要互相套用。

**窗口缩小不影响首屏**：keep 集改为按 `surface` 取值（`surface(±1) ∪ floor 300 ∪ 活跃尾部 50 ∪ 最后 2 条 ∪ FULL 类型`），`keep 2000 → 300`，`keptFull 21,134,983 B → 11,113,957 B（−47%）`（**surface-based window 那一轮的 keep 规则**；packed/壳路线那一轮另记 **16,209,532 B**，见 5.6，两轮不可混比）；surface **1,368** 个 seq 全部覆盖、`nodeMissing=0`。首屏走的是**尾部范围读**，与窗口大小无关：`a84d0598` **154 ms**、`c6fe563f` **306 ms**。

---

### 5.6 2026-12-08 晚间：两个系统性根因，与六条被证否的路线

**今天落地的改动**：写路径改按 `seq` 记账（不再依赖对象身份）、边界改取 `min(surfaceManager.nodes 的 seq)`、壳（只放占位）+ 旁路（载荷）分层接线。**被证否的路线**见本节末尾。

**根因 1：写盘钩子拿到的是深拷贝。** 宿主在调用写盘钩子前会深拷贝整个批次
（`dsh-session-persistence/lib/index.js:219` `snapshotJsonValue`），所以一切基于**对象身份**的标记
（`WeakSet` / `Symbol` / 数组属性）在写路径上**全部失效**。今天因此栽了 **5 次**：骨架标记
**73,239 → 0**、`shellMinimal`、`shellSourceId`、`isSkeletonEvent`、`surfaceInvariantOf`。
**结论**：写路径只能按 `seq` 记账，不能依赖对象身份。

**根因 2：用「字节数 / 条数」做语义决定。** 阈值一上就破坏宿主契约，而且是**静默**的（不抛错、不报警）：
**64 B** 让 `turn/end.reason` 变 `{}`（**失败被报成 completed**）、`goal/change.goal` 变 `{}`（goal 投影 failure）；
**128 字符**让长 `cwd` 变空串、`objective` 变空。

**今晚定下的分层**（详见 `DECISIONS.md` D-12 / D-13）：

| 层 | 放什么 | 规则 |
|---|---|---|
| **骨架** | 占位（`type` / `time` / 结构位），**不许含载荷** | 目标 **≤10 B/ev** |
| **旁路** | `content` / `arguments` / `summary` / `id` 表等载荷 | 列存 |
| **访问** | 谁读 `data.xxx` 就物化谁 | surface 闭包 + 尾部窗口 |
| **边界** | `boundary = min(surfaceManager.nodes 的 seq)` | `c6fe563f` 实测 **≈94,765**；`seq >= boundary` 必须随时可取真身，`seq < boundary` 载荷可丢 |

**实测**：

| 项 | 数值 |
|---|---|
| 骨架（旧实现） | **130,903,116 B / 1,296.4 B/ev**（独立复核，两条路径逐字节一致） |
| `keptFull` —— **packed / 壳路线这一轮** | **16,209,532 B**（**5,907** 条真身） |
| 旁路缓存 | **11,777,189 B**，上限 **32 MiB**（`DSH_FIRSTPAINT_SHELL_CACHE_MAX_MB` 可覆盖） |
| 首开 / 缓存命中 | **5.75 s / 2.14 s**（其中 **inflate 1.44 s** 解压 **130.9 MB** JSON） |
| 堆 —— **事件表示层** | 完整事件全驻留 **574.39 MB** → packed **42.54 MB（−92.6%）** |
| packed 骨架 | **0.94 MB / 10.8 B/ev**（前缀 `[0, 94,765)`） |
| 首写耗时 —— 真机 | **8.24 s**（`COMPACT-SNAPSHOT` ×10 **3,027 ms** + 首次 append **260 ms**） |
| 首写耗时 —— 优化后本机隔离夹具 | **1,018 ms**（物化 **1,042,415 → 94,765** 次，**−91%**）；**真机待复测** |

**−92.6% 的口径**：它是**「事件表示层」的堆**（完整事件全驻留 **574.39 MB** → packed **42.54 MB**），
**不是进程峰值**。`surface-boundary` 实测进程峰值几乎不变：`MODE=full` **553.2 → 551.4 MB**、
`MODE=shell` **516.9 → 514.3 MB**——峰值由宿主 `coldLogMemo` 的全量解码主导，**不在 `log` 这一侧**。
把 −92.6% 当成「进程峰值也降了 92.6%」是错的。

**`keptFull` 三个值的轮次**：**21,134,983 B → 11,113,957 B（−47%）** 是 **surface-based window 那一轮**的
keep 规则（见 5.5）；**16,209,532 B（5,907 条真身）** 是 **packed / 壳路线这一轮**。数值都在，但**不可混比**。

**窗口化门槛**：`MIN_EVENTS = 3000`（`windowed-log.js:251`）——小于 **3,000** 条的会话**不窗口化**，
所以最小实测夹具是 **4,989** 条。

**六条被证否的路线**（防重复踩坑，逐条都是实测）：

| 路线 | 结论 |
|---|---|
| 壳事件落盘后靠形状判据识别 | × **不可行**：深拷贝后标记全丢，形状判据又被「保结构」破坏 |
| 靠 `isSurfaceEvent()` 推边界 | × **错**：压缩日志必须保留 `surfaceOp`，有 `surfaceOp` ≠ 在最终 surface 里 |
| 用长度 / 条数阈值做语义决定 | × **错**：**64 B / 96 / 128** 全部破坏宿主契约 |
| 整份 `rangeRead(0, 0x7fffffff)` | × **禁止**：10 万条要 **3~5 s**，且在 **`.107`** 上导致 **17 s** 卡死 |
| 出口断言检查全量 `[0,total)` | × **错**：`seq < boundary` 允许是壳，全量检查会**误伤并触发整段重读** |
| 回退到宿主原实现 | × **不允许**：掩盖问题，且会**双份解码**（峰值翻倍） |

---

## 六、已知缺口

**这一节是本文档最该被读的部分。** 每条都给出可核对的宿主/插件位置。

| # | 缺口 | 证据 | 影响 / 现状 |
|---|---|---|---|
| 1 | **markdown 导出读实时快照，可能是空白** | `dsh-session-log-export/lib/index.js:922` `sessionMarkdownResponse` → `:930` `sessionQuery.readSession(sessionId)`（live 优先）→ `formatSessionMarkdown` | 会话被窗口化/瘦身后，markdown 导出只剩标题与空段落。**真 JSONL / zip 导出走磁盘，安全**：`:967` `readSessionLogText(deps.sessionPersistence, …)`。→ 需要正文时用 JSONL/zip 导出 |
| 2 | **`deriveEventMessage` 对 `content.length === 0` 返回 `null`** → 派生历史静默变少 | `dsh-session/lib/index.js:218-231`，关键行 `:226 if (event.data.message.content.length === 0) return null` | 骨架把 `content` 清成 `[]` 后，这些事件**不产出消息且不抛异常**。四会话实测少 **14.4%**（`a84d0598` 7,234/50,122）、**12.3%**（`c6fe563f` 12,419/100,975）、**10.6%**（`6e78a916` 11,271/106,736）、**12.5%**（`2f6ffdc8` 7,121/56,995）。**0.5.7 窗口化主线靠「surface 节点进保留集」规避**；列存侧已用 1 bit `contentFilled` + `FILLED_TEXT_BLOCK` 修复（`compact-log.js`），`probe-compact-log` 087d 逐条深等与 `foldSessionTitle` 真函数对拍通过 |
| 3 | **列式视图：ON 路径门禁已转绿（2026-12-17）** | `COMPACT-CONTRACT.md` **§Z**（文件里**唯一可引用的运行记录**，钉版 `92B32466` / 109,313 B / 2026-12-08）：`probe-compact-contract` 73 项 = 核心 68 + 诊断 5，**§A 宿主核心 68 项全绿、exit 0**；**`tokenUsage.totals` 残差已解决** —— `6e78a916` / `2f6ffdc8` 六桶**逐值相等**、逐事件增量不一致 **3/2 → 0**，§B 现为 **5/5 全绿**（见 **§Z.6.1 / §Z.9**） | 早期两份互相矛盾的结论（248 项 THROW/SILENT；`B/ev<30`）都是**旧快照，不要引用**。开关默认开，但 **npm 包并未排除列存本体**：`package.json#files` 的 `lib/*.js` 包含 `compact-log.js` / `compact-container.js` / `compact-view.js`，`npm pack --dry-run` 实测 **39 files** 含三者；`windowed-log.js:604` 静态 import `compact-container.js`、`compact-view.js:51` 静态 import `compact-log.js` ⇒ 不存在“从 npm 装开 `DSH_FIRSTPAINT_COMPACT=1` 只会打 `COMPACT-SKIP lazy-import … ERR_MODULE_NOT_FOUND`”的路径（缺文件会先在模块加载期失败），旧结论作废。**实测门禁**：`probe-compact-parity` 46/46、`probe-compact-contract 0241cfa5` 71 OK / 2 SKIP / 0 core red、`test.mjs` 180 PASS / skip1、`probe-compact-log 087d` PASS；故默认开。title 视图的剩余限制见 #13。 |
| 4 | **两条读 API 语义不同** | `snapshotEvents()` 无参 → 直接返回骨架（`windowed-log.js` 的 `wantsFullHistory` 分支）；`eventAt(seq)` → 命中骨架会回盘返回真身 | 外围消费者若走无参快照且不补正文，会看到空正文（`CONSUMERS.md` §2 逐条列了受影响的 14 个消费者）；走 `eventAt` 的路径安全 |
| 5 | 首屏窗口起点不按 `turn/start` 对齐 | `tail-read` 只保证 seq 连续 | 可能从一轮对话中间开始显示，往上滚一屏自动补齐 |
| 6 | 首屏投影值短暂缺失 | `ProjectionValueStore.seed()` 的 `asOfSeq` 语义 | `todos` / `plan` / `inbox` / `goal` 等 key 在完整读取跑完前读 `undefined` |
| 7 | 窗口化会话的 fork 不走快路径 | `FAST-RESTORE.md` §8.4：骨架未冻结 → `SKIP reason=unfrozen-hole` | 有意的保守取舍：把未冻结骨架当共享数据等于空正文落盘级风险。代价是该 fork 要先整段回盘（秒级） |
| 8 | restore 通道的 `firstLifecycleSeq` 语义与 snapshot 通道不同 | `FAST-RESTORE.md` §6 | 影响 `dsh-session-telemetry` 的 handoff 起点，不影响会话内容 |
| 9 | provenance 的 `session/disposed` 在**真实宿主**里未验证 | `PROVENANCE-LEAK.md` 「剩余风险 5」 | 收不到 disposed 时由 `PROVENANCE_MAX=64` 的 LRU 兜底（最坏 64 × 3.47 MB ≈ 222 MB） |
| 10 | ~~`memoHeapHighWaterMb` 是**无效配置**~~ **已修复（接上，不是移除）** | 见 4.3 该键行与 4.4 记录 | 原缺陷是「解析了但 `installMemoBudget` 收不到」：现在参数被接收并生效，触发时打 `MEMOBUDGET-PRESSURE … reclaimed=<MB>`；`test.mjs` 有 near-budget 断言守着（`reclaimed` 必须 > 0）。**不要再按「与 heapGuardMb 重复」把它删掉**——GC 收垃圾，不收缓存持有的活对象 |
| 11 | 文档层面的残留过期结论 | `CONSUMERS.md` §0/§6 说「三处回盘判据只认 `isSlimmedEvent`、对骨架形同虚设」 | **代码已修**：`surface-body.js:255`、`history-cap.js:121`、`write-guard.js:106/187` 均已接 `isSkeletonEvent`（本轮核对）。该报告在这一点上已过期，引用前按符号名复核 |
| 12 | **「按文档装不上」：只写 `cordis.patch.yml` 不装载** | 本包 `package.json` 的 `dsh.bundle.patch`；宿主 `dsh-app-boot` 只把 `dsh.profile.bundles` 里的包当层来组装；`dsh-plugin-manager` 的 `reconcile()` 只对**本次 install 新加的** dependency 自动 `bundles.push` | **必须把 `dsh-session-firstpaint` 登记进 profile `package.json` 的 `dsh.profile.bundles` 再重启 DSH**；profile 的 `cordis.patch.yml` 只做 config 覆盖（及 `disabled: true` 停用），不能替代装载。步骤见 4.1 |
| 13 | **列存路径的瞬态峰值风险（不是缺陷，也尚未消除）** | `dsh-session-title:288` **每次 open 都整段调 `snapshotEvents()`**；列存会话走 `compactSnapshot()`（`lib/windowed-log.js:805-824` / `:1586`）会**瞬时物化一份 10 万条冻结数组** | 可回收、**非常驻**；title provider 现在走 title-minimal（087d 1,379 / 22,619 条），显著减少全量惰性对象，但其他 `snapshotEvents()` 消费者仍可能整段遍历，峰值风险**削弱但未完全消除**。默认仍开（用户定案），可用 `compactEnabled:false`/`DSH_FIRSTPAINT_COMPACT=0` 关闭。`eventsSnapshot` 一直是 `undefined`，释放语义与窗口化等价。 |

---

## 七、回归命令（**离线探针，不算真机验收**；2026-12-08 记录）

> ⚠ 本节全部是 `test.mjs` / 自写探针的离线结果，**按上方 A/B/C 分级一律不构成真机证据**。
> 带 `c6fe563f` 的命令**已无法复现**（会话被轮转删除）。`141 √` 是 2026-12-08 那棵树的数字，非当前树。

| 命令 | 结果 | 备注 |
|---|---|---|
| `node --expose-gc --max-old-space-size=2048 test.mjs` | exit **0**，**141 √ / 0 ×**（本批 2026-12-08 复核；0.5.9 发布复核时为 92） | 最终版每个 n 一个独立子进程，真 heap 斜率 **278.8 B/ev**（**合成数据**口径，不可外推到真实会话；真实会话首屏峰值见 3.1），全绿 |
| `node --expose-gc --max-old-space-size=2048 tools/probe-live-append.mjs` | **exit 0**（3 档 × A/B × 2 轮 = 12 个子进程，子进程内 `--max-old-space-size=768`） | **活会话追加专项**（第 5.4 节数据来源）：真 `SessionStore` + 真 jsonl 写盘到 `%TEMP%`，A 组不加载插件、B 组完整 `apply()`，丢首样本、A/B 交替。0.5.9 复核轮：100k 追加 1 条 A 3,749 / B 5,367（**Δ +1,618**），20k A 3,665 / B 5,074（**Δ +1,409**），1k A 3,766 / B 5,674（**Δ +1,908**） |
| `node --expose-gc --max-old-space-size=2048 tools/probe-persistence.mjs` | **44 条路径全一致，exit 0** | 写盘侧全路径；全程只读写 `%TEMP%` 临时根 |
| `node tools/probe-validators.mjs` | **PASS，exit 0** | 校验链 × 候选最小骨架；输出约 5,310 行 |
| `node --expose-gc tools/probe-e2e.mjs 2f6ffdc8` | **全部通过，exit 0** | 推荐用它做全绿回归（seeded 会话，本轮条数校验通过） |
| `node --expose-gc tools/probe-e2e.mjs a84d0598` | **14 项验收全 PASS，1 项守卫失败，exit 1** | 失败项是「事件条数符合预期」：实测 **50,616** vs 脚本内约 47,936（**+5.6% > ±5% 容差**）。该会话在 DSH 运行期间**一直在追加**（`E2E.md` §0.2 记录过同类漂移），**不是产品回归** |
| `node --expose-gc --max-old-space-size=2048 tools/probe-fast-restore.mjs` | **61 项全过，exit 0**（0.5.9 发布复核） | 合成 100,001 条 1,770→155 ms；真实 `c6fe563f` 6,933→162 ms |
| `node tools/probe-frame-io.mjs c6fe563f` | exit 0 | 只读会话文件；磁盘回填否决依据（`DECISIONS.md` §2） |
| `node --expose-gc tools/proto-compact-log.mjs c6fe563f` | exit **1** | 原型自身有 2 处 THROW（`foldSurface`、`snapshotSessionEvent`），**它是原型、不是回归项** |
| `node --expose-gc --max-old-space-size=2048 tools/probe-compact-contract.mjs` | **73/73，§A 68 项全绿，§B 5 项全绿，exit 0**（本批复跑 `c6fe563f`；被测指纹 `lib/compact-log.js` = **109,313 B / `92B32466`**） | §B 已 **5/5 全绿**，`token-meter` **已适配**（原先的 `tokenUsage.totals` 残差已修，六桶逐值相等，见 `COMPACT-CONTRACT.md` §Z.6.1 / §Z.9）。引用时仍须标注上表指纹，否则无效 |

**注意事项**

- `probe-e2e.mjs` **一次只跑一个会话**。多目标连跑会因
  `service "sessions" has been registered at <root>` 崩掉（任务说明已记录，本轮未复现，故只跑单会话）。
- 所有探针都是**只读**：会话目录 `<DSH_HOME>/sessions` 只被 `readFileSync`，
  写盘只发生在 `%TEMP%/firstpaint-e2e-*` 等临时根并自行 `rmSync`。
- **两轮口径分开写，不要混用**：
  - **0.5.9 发布轮**：2026-12-08 **03:50–03:56** 的一次串行运行（`--expose-gc --max-old-space-size=2048`，
    无并发、不用 6144），跑的是**当时那棵发布树**——`lib/compact-log.js` 指纹 `d3089863`、
    `lib/write-guard.js` 指纹 `2F03BD4D`；表里标「0.5.9 发布复核」的行属于这一轮。
  - **2026-12-08 本批复核轮**：本批改动**之后**的树——`lib/compact-log.js` 指纹
    **`92B32466` / 109,313 B**、`lib/write-guard.js` 指纹 **`456DF740` / 32,828 B**、
    `test.mjs` 指纹 **`8277A12A` / 75,117 B**；表里标「本批 … 复核」的行属于这一轮。
  - 更早 01:14–01:25 那批数字是**并发修改中的中间态**，项目数与输出细节都可能已漂移，**不要混用**。

---

## 八、诊断日志

只读埋点写入 `$DSH_HOME/session-firstpaint.log`（内存缓冲 + 250 ms 批量落盘）。
常用前缀：`BEGIN/HIT/EMIT/OPENING`（首屏）、`WARM`（热开）、`LOAD-FLIGHT`（单飞）、
`MEMO-MISS` / `MEMOBUDGET-*`（解码缓存）、`WINDOW-*` / `WINDOW-FAST-RESTORE*`（窗口化与 fork 快路径）、
`WRITEGUARD-*`（写盘防护）、`SURFACEBODY` / `HISTORYCAP`（正文回盘）、
`HEAPGUARD-*`（强制 GC）、`PROVENANCE-*`（provenance 生命周期）。
完整埋点表与含义见 E2E.md、PERSISTENCE.md、PROVENANCE-LEAK.md（均为仓库内部文档，不随发行版发布）。

---

## 九、文档地图（一手材料）

| 文档 | 回答什么问题 |
|---|---|
| [DECISIONS.md](DECISIONS.md) | **为什么不是 O(1)**、磁盘回填为什么被否决、验收口径、分层对照表 |
| HOST-CONTRACT.md（内部文档，不发布） | 骨架事件 × 宿主全部消费点的契约矩阵（THROW / SILENT / CONTENT 三分类） |
| VALIDATORS.md（内部文档，不发布） | 宿主校验链（冷 seed / live / 持久化恢复）要求保留哪些字段 |
| SERVICES.md（内部文档，不发布） | `sessionQuery` → `sessionController` 每个方法的表现 |
| CONSUMERS.md（内部文档，不发布） | 非核心包消费者逐条审计（14 条按危险度排序的静默损坏清单；该文件 §6 的汇总口径写作 20 条） |
| PERSISTENCE.md（内部文档，不发布） | 写盘 / fork / 导出 / 恢复；「标记不跨拷贝边界」的方法论 |
| MEMORY.md（内部文档，不发布） | 骨架常驻内存实测（B 组红线、C 组区间回收） |
| E2E.md（内部文档，不发布） | 真实会话端到端回归的 14 项验收与判据 |
| COMPACT-FIX.md / COMPACT-CONTRACT.md（内部文档，不发布） | 列式日志诊断 / 列式视图 × 宿主访问形态（**当前结论只看 `COMPACT-CONTRACT.md` §Z**；其余节与 COMPACT-FIX.md 都是旧快照） |
| FAST-RESTORE.md（内部文档，不发布） | fork/restore 快路径的判定规则、已知差异与风险 |
| PROVENANCE-LEAK.md（内部文档，不发布） | provenance 累积泄漏的三层修复与实测 |

> **发布范围**：公开仓库只发布 `README.md`、`CHANGELOG.md`、`DECISIONS.md`（`MERGE-POLICY.md` 按仓库惯例在发布集内，本目录当前没有该文件）；上表标注「内部文档，不发布」的文件只在仓库内可读，不随发行版发布，因此本文不给它们做 Markdown 链接。

---

## 十、版本历史

完整变更见 [CHANGELOG.md](CHANGELOG.md)；架构决策见 [DECISIONS.md](DECISIONS.md)。

| 版本 | 内容 |
|---|---|
| **0.5.9（2026-12-08）** | 列式紧凑日志完整实现（`compact-log.js` / `compact-container.js` / `compact-view.js`）**随 npm 包发布**（`npm pack --dry-run` 实测 39 files）、**默认关**；写盘守卫的 **O(n) 扫描消除**（`liveGuardHint` 改按 seq 点查闭包）：100k 窗口化会话追加 1 条并落盘 **29,660 → 5,367 µs**，**装/不装的增量与长度脱钩**（+18.7 ms → +1.6~1.8 ms） |
| **0.5.8（2026-12-08）** | fork 快路径、`memoHeapHighWaterMb` 堆压力兜底阀接通、provenance 泄漏修复、常驻指标改为真 heap、磁盘回填实测否决；**列存不在本版**（留到 0.5.9） |
| 0.5.7 | 骨架形状合法化（7 条宿主路径不再崩）、写盘三层拦截、窗口 keep-set 补齐、标记迁出事件对象 |
| 0.5.6 | 旧槽位清 `undefined` 导致宿主崩（已证伪的方案） |
| 0.5.5 | 窗口化首次在线上启用（此前一直 disabled），修 `range-reader` 索引陈旧与区间读两个 bug |
| 0.5.4 及更早 | 见 CHANGELOG |
