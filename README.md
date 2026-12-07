# dsh-session-firstpaint

DSH 会话读写的加速与省内存补丁。**纯运行时原型补丁**：不改宿主任何包文件，卸载即还原。

当前版本 **0.5.8**（`package.json`）。本文按**当前机制**写；历史版本叙述留在
[CHANGELOG.md](CHANGELOG.md)，决策依据在 [DECISIONS.md](DECISIONS.md)。

> **先读这三个数字**（都来自本仓库实测，出处见各节）：
> 单会话常驻 = **常数 × 事件数**，不是 O(1)（`DECISIONS.md` §3）；
> 10 万事件会话的骨架约 **24–28 MB**（口径见 `DECISIONS.md` §5.2）；
> 一次「不用缓存、整份读一遍」是 **5,816–5,932 ms**，比 `Session.create` 慢 **2.7 倍**。

---

## 先说人话：用起来是什么感觉

不讲机制，只讲变化。每条一句人话 + 一个本仓库实测数字，最后一格给出处，都能自己复核。

| 你会感觉到 | 实测（本仓库） | 出处 |
|---|---|---|
| **打开 10 万条的大会话，首屏几乎立刻出来** | 首屏 **67–131 ms**；对照：同样一份日志从头读一遍要 **5,816–5,932 ms** | `DECISIONS.md` §2（整份冷读）；首屏数字见 2.1 主线 1（历史实测，机制未变）、`tools/probe-frame-io.mjs c6fe563f` |
| **fork（复制）一个 10 万条会话，从等六秒变成眨一下** | `store.fork()` 端到端 **6,798 ms → 157 ms**；被省掉的那一步 `Session.create` **6,818 ms → 91 ms** | `FAST-RESTORE.md` §2.1；`node --expose-gc tools/probe-fast-restore.mjs` |
| **开着一堆大会话不再吃几个 GB** | 10 万条会话常驻 **≈ 26.6 MB / 100,000 条**（真堆 **278.8–278.9 B/条**）；同一份不处理是 **≈ 133 MB** | `DECISIONS.md` §5.2（B/条）与 §5.1（133 MB）；`node --expose-gc test.mjs` |
| **同一个会话反复开，内存不叠加** | 三轮「开 → 用 → 关」的堆增量 **7.75 → 2.01 → 0.08 MB**（`DECISIONS.md` §4.3 记录值；本轮复跑 **7.74 → 2.01 → 0.11 MB**，第三轮同样是噪声级） | `DECISIONS.md` §4.3（口径 (c)，`test.mjs` 第 ① 组）；`node --expose-gc test.mjs` |
| **内存快顶到上限时自己先腾地方，不等着崩** | 兜底阀触发实测 `reclaimed=200MB`（缓存账本口径），真堆 **880 MB → 556 MB（回收 324 MB）** | `CHANGELOG.md` 0.5.8「`memoHeapHighWaterMb` … pressure backstop」节；配置见 4.3 该键 |
| **不放心可以自己验，也可以一键关掉** | `node --expose-gc test.mjs` **92 √ / 0 ×**；停用只在 profile 里加 `disabled: true`，卸载即还原 | `CHANGELOG.md` 0.5.8 同一节；停用方法见 4.1 |
| **追加对话不会变快——长会话里反而明显更慢** | 10 万条窗口化会话里追加 1 条并落盘：**3.56 ms → 29.66 ms（+733%）**；内存 `session.append` 与 `deriveMessages()` 在噪声内持平 | 见 **5.4 活会话追加（live append）**；`tools/probe-live-append.mjs` |

**代价是什么**（这条必须一起读）：省内存靠的是「骨架」——把旧事件的正文字段换成**形状合法的空壳**。所以少数路径会看到空正文或派生历史变少：markdown 导出可能只剩标题与空段落、无参 `snapshotEvents()` 拿到的是骨架（走 `eventAt(seq)` 或真 JSONL/zip 导出才安全）。**逐条列在第六节「已知缺口」**（共 12 条，每条都给了可核对的宿主/插件位置）。装之前请先读那一节。

---

## 支持的宿主版本（已核实，不是「兼容所有版本」）

| 项 | 值 |
|---|---|
| DSH 桌面版 | **0.2.2-rc.5**（`resources\app\package.json` 的 `version`；`resources\app\dsh\package.json` 同为 `0.2.2-rc.5`，其 `@deepseek-ai/dsh-session` 依赖也是该版本） |
| Electron | **44.7.0**（安装根目录的 `version` 文件；`resources\app\package.json` 里**没有** `electronVersion`、也没有 `devDependencies`，只能取这个标记） |
| Node（跑探针的那个） | **v26.7.0**（`node --version` 实跑，`C:\Program Files\nodejs\node.exe`） |
| V8 堆上限 | **4192 MB**（`node -e "console.log(require('v8').getHeapStatistics().heap_size_limit/1048576)"` 实跑） |

**本仓库 `package.json` 里的宿主声明：未声明。** 只有一个 `engines.node = ">=22"`；没有 `peerDependencies`、没有 `dependencies`、没有任何指向 DSH 版本的字段（`dsh` 字段只写了 `bundle.patch`）。「支持哪个宿主」不是靠声明约束出来的，见下面这句。

**适用范围**：本版本在 **DSH 桌面版 0.2.2-rc.5 / Electron 44.7.0 / Node v26.7.0** 上做过离线探针验证（命令见第七节）。插件依赖宿主内部模块与结构——解析到的 `@deepseek-ai/dsh-session`（`<安装目录>\resources\app\dsh\node_modules\@deepseek-ai\dsh-session`）的 `Session` / `SessionStore` / 事件形状——**宿主升级导致内部结构变化时可能失效**，届时需重跑第七节回归。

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

### 2.2 未接入 / 已停用的模块（别照着用）

| 模块 | 状态 |
|---|---|
| `lib/compact-log.js`（列式紧凑日志 + `asView()` 代理视图） | **原型，未接入 `index.js`**：只被 `tools/probe-compact-log.mjs` / `probe-compact-contract.mjs` / `tools/_diag*.mjs` 引用。契约结论两份报告互相矛盾，见第六节 #3 |
| `lib/checkpoint.js`、`lib/checkpoint-scheduler.js`、`lib/lazy-session.js`、`lib/lazy-decode.js`、`lib/scan-index.js`、`lib/release-holders.js`、`lib/base-seq.js` | **当前无任何模块 import**（死代码，保留供追溯） |
| `lib/body-hydrate*.bak-superseded-*`、`index.js.bak-lazy-wiring-*` | 备份文件，非运行代码 |

---

## 三、内存模型：Θ(n)，不是 O(1)

`session.log` 被宿主强制成**稠密、下标 = seq、长度 = 事件数**的完整数组
（`dsh-session/lib/index.js:1553-1555` 的 `get seq() { return SessionLogOffset(this.log.length) }`），
构造函数无条件把整个 seed 逐个 `push` 进去（`:1479-1490`），`SurfaceManager` 的 `baseSeq` 被焊死成 0（`:1477`）。

**所以插件只能替换数组里的元素，不能缩短数组**——常驻内存必然是 `常数 × 事件数`。
骨架做的是把常数从 1,393 B/ev 压到 256 B/ev 量级；列存再压到 71.1 B/ev / 理论下界 ≈10 B/ev。
**任何「O(1)」「零成本」的说法都是错的**：完整推导与磁盘回填被否决的实测数据见 **[DECISIONS.md](DECISIONS.md)**。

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
| `DSH_HOME` | 路径 | 诊断日志与会话根目录的基准（默认 `~/.dsh`） |

### 4.3 配置项（键名与默认值均核对过 `index.js`）

代码默认值取自各模块常量；「当前 profile」列是本机 `C:\Users\cheny\.dsh\profiles\desktop\cordis.patch.yml`（:403-428）的取值。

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
| `windowEnabled` | **false** | **true** | 窗口化开关（`index.js:492`）。默认关：窗口语义影响所有读历史的宿主插件 |
| `windowEvents` | **2000** | 2000 | 尾部窗口事件数（`windowed-log.js:239`）。另有 `MIN_EVENTS=3000` 门槛：会话不足 3,000 条不窗口化 |
| `fastRestore` | **true** | 未配置（= true） | fork/restore 快路径（`index.js:513`）；与窗口化**正交** |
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

### 5.3 内存：常驻不随时间重扩

| 口径 | 判据 | 最近实测 |
|---|---|---|
| (a) 绝对常驻 MB（主指标） | 每个 n 各报一次真 `heapUsed` | n=1 万/5 万/10 万：**2.47 / 13.30 / 26.40 MB** |
| (b) 真 heap B/event 斜率 | 独立子进程，**不设上限阈值**（Θ(n) 只能压不能消） | **278.8–278.9 B/ev**（连跑两次；每 10 万条 ≈ 26.6 MB） |
| (c) 3 轮 GC 收敛 | 第 3 轮增量 ≈ 0 | **7.75 → 2.01 → 0.08 MB**；E2E 另一会话 16.85 / 0.13 / 0.07 MB |

口径定义与「为什么废弃 `B/ev < 30`」见 [DECISIONS.md](DECISIONS.md) §4。

---

### 5.4 活会话追加（live append）：**没有加速**，窗口化长会话反而更慢

插件的优化全在**冷开**（tail-read 首屏 + 窗口化骨架）。**已经打开的活会话**在首帧之后
`startInner()` 就把控制权交回宿主原实现，所以「追加对话」这条路上插件不是快，而是**只剩守卫成本**。
下表就是它值多少（`tools/probe-live-append.mjs`，2026-12-08 实测）。

**口径**：真 `@deepseek-ai/cordis` Context + 真 `SessionStore` + 真 `dsh-session-persistence-jsonl`
（真 zstd 写盘，全部落 `%TEMP%`）+ 真 `Session`。A 组**根本不加载插件**（连 `index.js` 都不 import），
B 组完整 `apply()`（`windowEnabled: true`）。因为插件补丁打在 `SessionStore.prototype` /
`Session.prototype` / persistence 原型的**进程全局原型**上，同进程「先装后卸」拿不到干净基线，
所以**交替放在子进程粒度**做（每轮 A→B、下一轮 B→A）；每个子进程 5~6 个样本、**丢首样本**
（JIT/冷缓存），表中是**每格 10 个保留样本的中位数**（10 万档 8 个），括号内为 min–max，单位 **ms**，
`Δ` 相对 A 组中位数。每档单独一个子进程、`--max-old-space-size=768`。

| 场景 | 不装 A（min–max） | 装 B（min–max） | Δ |
|---|---|---|---|
| 追加 1 条：**内存** `session.append`（n=20,000） | 0.42（0.28–0.44） | 0.41（0.36–0.46） | ≈ 噪声 |
| 追加 1 条：一次落盘（n=1,000，**未**窗口化） | 3.34（2.29–4.92） | 5.56（5.08–11.36） | **+66%** |
| 追加 1 条：一次落盘（n=20,000，18k 骨架） | 3.65（3.19–4.66） | 10.97（8.86–15.54） | **+200%** |
| 追加 1 条：一次落盘（n=100,000，98k 骨架） | 3.56（3.05–4.32） | 29.66（27.19–36.14） | **+733%** |
| 追加 100 条：一次落盘（n=20,000） | 6.25（5.25–8.70） | 13.16（11.72–16.01） | **+111%** |
| 一个完整 turn（8 条）：一次落盘（n=20,000） | 3.99（3.49–5.13） | 10.26（7.90–11.90） | **+157%** |
| `persistBatch` 直写（不经 live 缓冲，n=20,000） | 3.44（2.68–4.12） | 5.09（4.45–6.11） | **+48%** |
| append 后 `deriveMessages()`（n=100,000） | 0.072（0.061–0.110） | 0.057（0.029–0.092） | ≈ 噪声（派生条数相同 21/21） |

**一句话结论**：活会话追加**没有任何加速**。内存 `session.append` 与 `deriveMessages()` 与不装
基本持平（差异在样本极差之内，方向不一致）；**写盘那条路稳定更慢**，而且慢得**随骨架条数线性放大**
——10 万条窗口化会话里追加一条并落盘，**3.56 ms → 29.66 ms（+733%）**。

**为什么更慢（代码级，可核对）**：

1. **主因：每次写盘 O(n) 扫一遍活日志**。`lib/write-guard.js:241` 的 `liveGuardHint()` 在
   `repairBatch()` 第一步被调用，为判断「同 seq 在内存里是不是骨架」，它
   `for (let i = 0; i < log.length; i++) if (isSkeletonEvent(log[i])) seqs.set(i, true)` —— **全量遍历
   `session.log` 并建 Map**，而窗口化会话的 log 里 90%+ 是骨架。实测斜率 **≈0.26 ms / 1000 骨架**
   （18k → +7.3 ms；98k → +26.1 ms）。源码注释里已经写明「列存容器会全量物化所以要短路」，
   但**普通数组 + 骨架**这条路没短路。
2. **常数项 ≈ +2.2~2.8 ms/次**：即使 n=1,000（未窗口化、A/B 的 min–max 不重叠，可判定为真实）
   也存在，来自 `persistBatch` 被包了**两层**（`index.js` 的 `repair()` → `rehydrateForWrite()`
   快路径，再叠 `write-guard.js` 的 `repairBatch()`）。注意 `rehydrateForWrite` 自己走的是
   「批次里没有骨架就原样返回」的快路径（`windowed-log.js:1647`，**零磁盘 IO**），所以这一项
   **不是回盘**；但它高于纯包装应有的微秒级开销，**具体行级归因未拆开**（`DECISIONS.md` D-7 未决项）。
3. **没有触发回盘**：`rehydrateForWrite` / `refuseBatch` 只在**批次里含骨架**时才去读磁盘；正常追加的
   新事件永远不是骨架，所以这两条重路径在 live append 上**一次都没走**（探针全程无
   `WINDOW-WRITE-SKELETON` / `WRITEGUARD-*` 命中）。

**怎么取舍**：这是 0.5.8 的**已知代价**，不是回归——它和窗口化的省内存收益是同一件事的两面
（内存里留骨架 → 写盘判据要认得骨架 → 每次写盘都要知道哪些 seq 是骨架）。**长会话（>3 万条）且以
持续对话为主**时，用 `windowEnabled: false` 换回追加速度（代价是常驻内存回到 Θ(n)）；
**只看首屏、之后不怎么聊**的场景，窗口化仍然划算（10 万条：常驻 85.9 MB → 77.1 MB，见 5.3）。

---

## 六、已知缺口

**这一节是本文档最该被读的部分。** 每条都给出可核对的宿主/插件位置。

| # | 缺口 | 证据 | 影响 / 现状 |
|---|---|---|---|
| 1 | **markdown 导出读实时快照，可能是空白** | `dsh-session-log-export/lib/index.js:922` `sessionMarkdownResponse` → `:930` `sessionQuery.readSession(sessionId)`（live 优先）→ `formatSessionMarkdown` | 会话被窗口化/瘦身后，markdown 导出只剩标题与空段落。**真 JSONL / zip 导出走磁盘，安全**：`:967` `readSessionLogText(deps.sessionPersistence, …)`。→ 需要正文时用 JSONL/zip 导出 |
| 2 | **`deriveEventMessage` 对 `content.length === 0` 返回 `null`** → 派生历史静默变少 | `dsh-session/lib/index.js:218-231`，关键行 `:226 if (event.data.message.content.length === 0) return null` | 骨架把 `content` 清成 `[]` 后，这些事件**不产出消息且不抛异常**。四会话实测少 **14.4%**（`a84d0598` 7,234/50,122）、**12.3%**（`c6fe563f` 12,419/100,975）、**10.6%**（`6e78a916` 11,271/106,736）、**12.5%**（`2f6ffdc8` 7,121/56,995）。**0.5.7 窗口化主线靠「surface 节点进保留集」规避**（模型可见正文保持真身，E2E「正文逐字节」PASS）；但**列式视图（`compact-log`）上该缺口成立且未修** |
| 3 | **列式视图契约结论两份报告互相矛盾** | `COMPACT-CONTRACT.md`：**不通过**（248 项 = OK 216 / THROW 24 / SILENT-WRONG 8，两处缺陷均与 `tool/result` 有关，判「阻塞上线」）；`COMPACT-FIX.md`：**除 `B/ev<30` 外全绿** | 两份都是**旧快照**，撰写期 `lib/compact-log.js` 一直被并发修改。**结论：待终版复核，不要引用任何一方**；`compact-log` 尚未接入 `index.js` |
| 4 | **两条读 API 语义不同** | `snapshotEvents()` 无参 → 直接返回骨架（`windowed-log.js` 的 `wantsFullHistory` 分支）；`eventAt(seq)` → 命中骨架会回盘返回真身 | 外围消费者若走无参快照且不补正文，会看到空正文（`CONSUMERS.md` §2 逐条列了受影响的 14 个消费者）；走 `eventAt` 的路径安全 |
| 5 | 首屏窗口起点不按 `turn/start` 对齐 | `tail-read` 只保证 seq 连续 | 可能从一轮对话中间开始显示，往上滚一屏自动补齐 |
| 6 | 首屏投影值短暂缺失 | `ProjectionValueStore.seed()` 的 `asOfSeq` 语义 | `todos` / `plan` / `inbox` / `goal` 等 key 在完整读取跑完前读 `undefined` |
| 7 | 窗口化会话的 fork 不走快路径 | `FAST-RESTORE.md` §8.4：骨架未冻结 → `SKIP reason=unfrozen-hole` | 有意的保守取舍：把未冻结骨架当共享数据等于空正文落盘级风险。代价是该 fork 要先整段回盘（秒级） |
| 8 | restore 通道的 `firstLifecycleSeq` 语义与 snapshot 通道不同 | `FAST-RESTORE.md` §6 | 影响 `dsh-session-telemetry` 的 handoff 起点，不影响会话内容 |
| 9 | provenance 的 `session/disposed` 在**真实宿主**里未验证 | `PROVENANCE-LEAK.md` 「剩余风险 5」 | 收不到 disposed 时由 `PROVENANCE_MAX=64` 的 LRU 兜底（最坏 64 × 3.47 MB ≈ 222 MB） |
| 10 | ~~`memoHeapHighWaterMb` 是**无效配置**~~ **已修复（接上，不是移除）** | 见 4.3 该键行与 4.4 记录 | 原缺陷是「解析了但 `installMemoBudget` 收不到」：现在参数被接收并生效，触发时打 `MEMOBUDGET-PRESSURE … reclaimed=<MB>`；`test.mjs` 有 near-budget 断言守着（`reclaimed` 必须 > 0）。**不要再按「与 heapGuardMb 重复」把它删掉**——GC 收垃圾，不收缓存持有的活对象 |
| 11 | 文档层面的残留过期结论 | `CONSUMERS.md` §0/§6 说「三处回盘判据只认 `isSlimmedEvent`、对骨架形同虚设」 | **代码已修**：`surface-body.js:255`、`history-cap.js:121`、`write-guard.js:106/187` 均已接 `isSkeletonEvent`（本轮核对）。该报告在这一点上已过期，引用前按符号名复核 |
| 12 | **「按文档装不上」：只写 `cordis.patch.yml` 不装载** | 本包 `package.json` 的 `dsh.bundle.patch`；宿主 `dsh-app-boot` 只把 `dsh.profile.bundles` 里的包当层来组装；`dsh-plugin-manager` 的 `reconcile()` 只对**本次 install 新加的** dependency 自动 `bundles.push` | **必须把 `dsh-session-firstpaint` 登记进 profile `package.json` 的 `dsh.profile.bundles` 再重启 DSH**；profile 的 `cordis.patch.yml` 只做 config 覆盖（及 `disabled: true` 停用），不能替代装载。步骤见 4.1 |

---

## 七、回归命令（本机实测状态，2026-12-08）

| 命令 | 结果 | 备注 |
|---|---|---|
| `node --expose-gc test.mjs` | exit **0**（最终版连续两次运行均通过） | 我首跑那次 exit 1 是**并发改到一半的中间态**：`test.mjs` mtime 01:15:11、`tools/mem-worker.mjs` 01:16:48 才落版，当时跑的还是同进程旧口径，10 万条那行测得 `0.49 MB / 5 B/ev`、斜率 −7.4（**旧版同进程测量被上一轮 `Session.create` 残留污染的特征值**）。最终版（每个 n 独立子进程）连续两次运行斜率 **278.8 / 278.9 B/ev**、全绿，见 `DECISIONS.md` §4.3 |
| `node --expose-gc tools/probe-live-append.mjs` | **exit 0**（3 档 × A/B × 2 轮 = 12 个子进程，每档 `--max-old-space-size=768`） | **活会话追加专项**（第 5.4 节的数据来源）：真 `SessionStore` + 真 jsonl 写盘到 `%TEMP%`，A 组不加载插件、B 组完整 `apply()`，丢首样本、A/B 交替；写盘量 1000/20000/100000 三档 |
| `node --expose-gc tools/probe-persistence.mjs` | **44/44，exit 0** | 写盘侧全路径；全程只读写 `%TEMP%` 临时根 |
| `node tools/probe-validators.mjs` | **PASS，exit 0** | 校验链 × 候选最小骨架；输出约 5,310 行 |
| `node --expose-gc tools/probe-e2e.mjs 2f6ffdc8` | **全部通过，exit 0** | 推荐用它做全绿回归（seeded 会话，本轮条数校验通过） |
| `node --expose-gc tools/probe-e2e.mjs a84d0598` | **14 项验收全 PASS，1 项守卫失败，exit 1** | 失败项是「事件条数符合预期」：实测 **50,616** vs 脚本内约 47,936（**+5.6% > ±5% 容差**）。该会话在 DSH 运行期间**一直在追加**（`E2E.md` §0.2 记录过同类漂移），**不是产品回归** |
| `node --expose-gc tools/probe-fast-restore.mjs` | **61 项全过，exit 0** | 合成 100,001 条 1,770→155 ms；真实 `c6fe563f` 6,933→162 ms |
| `node tools/probe-frame-io.mjs c6fe563f` | exit 0 | 只读会话文件；磁盘回填否决依据（`DECISIONS.md` §2） |
| `node --expose-gc tools/proto-compact-log.mjs c6fe563f` | exit **1** | 原型自身有 2 处 THROW（`foldSurface`、`snapshotSessionEvent`），**它是原型、不是回归项** |
| `node --expose-gc tools/probe-compact-contract.mjs` | **本轮未跑** | 契约结论矛盾，等 `lib/compact-log.js` 定版后再跑；`CONSUMERS.md`/`COMPACT-*.md` 的数字都对应旧快照 |

**注意事项**

- `probe-e2e.mjs` **一次只跑一个会话**。多目标连跑会因
  `service "sessions" has been registered at <root>` 崩掉（任务说明已记录，本轮未复现，故只跑单会话）。
- 所有探针都是**只读**：会话目录 `C:\Users\cheny\.dsh\sessions` 只被 `readFileSync`，
  写盘只发生在 `%TEMP%/firstpaint-e2e-*` 等临时根并自行 `rmSync`。
- `test.mjs` / `lib/**` / `tools/**` 在本次文档更新期间**仍被其它 agent 并发修改**
  （测量窗口内 `test.mjs` 改于 01:15:11、`mem-worker.mjs` 改于 01:16:48、`compact-log.js` 改于 01:18:39），
  项目数与输出细节可能已漂移；上述结果对应 2026-12-08 01:14–01:25 的实际运行，**不代表最新 revision**。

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
| COMPACT-FIX.md / COMPACT-CONTRACT.md（内部文档，不发布） | 列式日志诊断 / 列式视图 × 宿主访问形态（**结论互相矛盾，均为旧快照**） |
| FAST-RESTORE.md（内部文档，不发布） | fork/restore 快路径的判定规则、已知差异与风险 |
| PROVENANCE-LEAK.md（内部文档，不发布） | provenance 累积泄漏的三层修复与实测 |

> **发布范围**：公开仓库只发布 `README.md`、`CHANGELOG.md`、`DECISIONS.md`（`MERGE-POLICY.md` 按仓库惯例在发布集内，本目录当前没有该文件）；上表标注「内部文档，不发布」的文件只在仓库内可读，不随发行版发布，因此本文不给它们做 Markdown 链接。

---

## 十、版本历史

完整变更见 [CHANGELOG.md](CHANGELOG.md)；架构决策见 [DECISIONS.md](DECISIONS.md)。

| 版本 | 内容 |
|---|---|
| **0.5.9（计划）** | 列式紧凑日志（`lib/compact-log.js` **原型、未接入 `index.js`**，宿主契约结论待重跑）+ `deriveEventMessage` 对空 `content` 返回 `null` 的缺口 |
| **0.5.8（2026-12-08）** | fork 快路径、`memoHeapHighWaterMb` 堆压力兜底阀接通、provenance 泄漏修复、常驻指标改为真 heap、磁盘回填实测否决；**列存不在本版**（留到 0.5.9） |
| 0.5.7 | 骨架形状合法化（7 条宿主路径不再崩）、写盘三层拦截、窗口 keep-set 补齐、标记迁出事件对象 |
| 0.5.6 | 旧槽位清 `undefined` 导致宿主崩（已证伪的方案） |
| 0.5.5 | 窗口化首次在线上启用（此前一直 disabled），修 `range-reader` 索引陈旧与区间读两个 bug |
| 0.5.4 及更早 | 见 CHANGELOG |
