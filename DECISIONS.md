# DECISIONS — 架构定案记录

> 记录 **2026-12-08** 定下的架构决定，重点是回答一年后一定会被重新问起的那句话：
> **「为什么不干脆把正文留在磁盘上、用的时候再读（O(1) 常驻）？」**
>
> 本文所有数字都标注了「实测 / 推算」与出处。**口径分歧处并列陈述，不裁决**。
> 只读审计报告（`HOST-CONTRACT.md`、`MEMORY.md`、`COMPACT-*.md` 等）是一手材料，本文是它们的索引与结论固化，不替代它们。

- **定案日期**：2026-12-08（Asia/Shanghai）
- **落盘**：2026-12-08
- **被测代码**：本仓库 `package.json` = `0.5.7`；`lib/windowed-log.js`（mtime `2026-12-08T01:01:28`）、`lib/compact-log.js`（当日仍在被另一 agent 并发修改，见 §6）
- **环境**：Windows / Node **v26.7.0** / 真实会话 `c6fe563f`（100,975 条事件 / 72.37 MB zstd，只读）

---

## 0. 一页结论

| # | 定案 | 一句话理由 |
|---|---|---|
| **D-1** | 代理视图（`lib/compact-log.js` 的 `asView()`）的 backing 用**内存列存**，**不建磁盘按需回填** | 磁盘回填在宿主真实的 zstd 帧粒度下比直接全量解码还慢，且没有可用的缓存粒度 |
| **D-2** | **Θ(n) 不可消除**，只能压常数；任何「O(1) 常驻」的说法都是错的 | 宿主把 `seq` 定义成 `log.length`，并要求 `session.log` 是稠密、下标=seq 的完整数组 |
| **D-3** | 验收口径改为 **(a) 绝对常驻 MB + (b) 真 heap B/event 斜率（只记录不设阈值）+ (c) 3 轮 GC 收敛 ≈ 0**，**废弃 `B/ev < 30`** | `B/ev` 是一个任意数，不适合当验收线；但它是 Θ(n) 下唯一可控的量，所以必须留作度量 |
| **D-4** | fork 的 seed 若「前缀全冻结 + 未冻结段只是 ≤64 条后缀」，就把 `Session.create` 换成 `Session.fromRestore(seed, 'shared-frozen')`：**校验一项不减，深拷贝与深冻结全免** | 真实会话 `Session.create` 单步 **6,818 ms → 91 ms**、端到端 `fork()` **6,798 → 157 ms**（`FAST-RESTORE.md`） |
| **D-5** | `memoHeapHighWaterMb` 保留并接成 `evictTo(budget / 2)` 的**堆压力兜底阀**，且**水位允许高于 `heapGuardMb`** | `heapGuardMb` 触发的 GC 只收垃圾，收不掉被 `coldLogMemo` 引用的活对象；只有主动弃引用才真正降堆 |
| **D-6** | provenance 表的生命周期由**三层强制兜住**：`session/disposed` → `PROVENANCE_MAX = 64` LRU → 装好时 `sweepProvenance` | `releaseProvenance` 原先**零调用**，每次 fork **+3.50 MB 无界**；修后 **+0.022 MB/fork** |

---

## 1. D-1：代理视图的 backing 用内存列存

**定案**：`lib/compact-log.js` 的 `asView()` 返回的只读代理视图，其数据来源是**进程内的列式存储**（typed array 标量列 + 字符串 arena + 稀有类型索引），事件对象在访问时**临时构造、用完即弃**。

**明确不做**：不建立「磁盘文件 → 按需回填」的 backing。也就是说：

- × 不做「视图元素未命中时同步读盘解压帧」
- × 不做「按帧 LRU 缓存解压结果」
- × 不做「把代理视图当成稀疏句柄、指向磁盘偏移」

**影响面**：`lib/compact-log.js` 的存储层与 `asView()`；对 `lib/windowed-log.js` 的骨架方案没有影响（那是另一条主线，见 §3）。

---

## 2. 否决「磁盘按需回填」的实测依据

### 2.1 测量方法

- **探针**：`tools/probe-frame-io.mjs`（**本次新增**，只读：仅 `readFileSync` 会话文件 + `zstdDecompressSync`，不写任何文件）
- **对象**：`c6fe563f` / `session.v4.jsonl.zstd`，100,975 条事件，**72.37 MB**
- **四组测量**：
  1. 线性扫描 zstd 帧边界（与宿主 `scanZstdFrames` 同算法），统计帧数、每帧事件数、压缩/解压尺寸；
  2. **顺序解压全部帧**（只解压、不 parse）；
  3. **一次完整冷全量遍历** = 逐帧 `zstdDecompress` + `JSON.parse` 全部行（模拟「不用缓存、老老实实读一遍」）；
  4. 随机点读未命中（随机帧解压）的耗时分布 + 「宿主最大回读跨度跨多少帧」。
- **复跑**：`node tools/probe-frame-io.mjs c6fe563f`（十几秒，exit 0）

### 2.2 帧结构：帧很多，每帧只有 2 条事件

| 指标 | 实测值 |
|---|---|
| 帧数 | **48,544** |
| 每帧事件数 | **p50 = 2，p90 = 4，max = 15**（首帧 1 条 = header 行） |
| 每帧压缩字节 | p50 = 643 B，p90 = 3,577 B，max = 98,008 B |
| 解压后总字节 | 259.62 MB |
| 单帧解压后最大 | 620.96 KB（**巨帧**：历史文件里存在单帧装数万条事件的形态，`lib/frame-split.js` 只影响新写入） |

> 这张表是整个否决的依据：**帧不是「一批事件」，基本是「一两行日志」**。
> 任何以帧为单位的缓存/回填，粒度都粗到没有意义（想取 1 条也要解 2 条，命中率被帧边界割碎）。

### 2.3 一次冷全量遍历 5,816–5,932 ms，比 `Session.create` 慢 2.7 倍

| 测量 | 首次实测（记录值） | 本次复跑 |
|---|---|---|
| 顺序解压全部 48,544 帧 | **5,988 ms**（0.12 ms/帧） | **6,177 ms**（0.13 ms/帧） |
| **完整冷全量遍历**（解压 + `JSON.parse` 全部 100,976 行，失败 0 行） | **5,816 ms** | **5,932 ms** |
| 单帧解压 | p50 = **0.06 ms** / p90 = **0.12 ms** / max = 16.16 ms | 同左（p50/p90 一致） |
| 对照：宿主的 `Session.create`（同样 10 万条） | **2,192 ms** | 未复跑（见下注） |

**比值**：5,816 / 2,192 = **2.65×**；本次复跑的 5,932 → **2.71×**。即「不用缓存、每次要用就读一遍盘」**比现在最慢的那条路还慢 2.7 倍**。
「实测」列的两个数都来自真实运行的探针；差异是机器负载抖动，量级一致。

> **2,192 ms 的出处要说清**：它是 2026-12-08 定案时使用的 `Session.create` 对照值（本任务说明给出）。
> 仓库里没有单独记录这一次 `Session.create` 测量；交叉核对只有一条：`test.mjs:728` 写「一次全量遍历要
> 5,816 ms，比 `Session.create` 还慢 2.7 倍」→ 反推 `Session.create ≈ 2,154 ms`，与 2,192 在 2% 内一致。
> 若要把它变成完全可核对的一手数字，需要补一条「只测 `Session.create`」的探针（**未做**）。

> 为什么它比 `Session.create` 还慢：`Session.create` 是一次「读 + 解 + parse + 建对象」，而
> 全量遍历是「48,544 次解压调用 + 100,976 次 JSON.parse」——**调用次数被帧数放大**。
> 帧越多、单帧越小，按帧回填的固定开销越是主导项。

### 2.4 宿主一次回读跨度 13,468 条 → 跨 6,961–7,461 帧，按帧 LRU 覆盖不了

宿主真实存在**远距离回读**：`developer/message.data.headerSeq` 与 `surface.sourceEventSeqs` 会回读很久之前的事件，**实测最大回读跨度 13,468 条**（`COMPACT-CONTRACT.md` §4.3）。

| 指标 | 实测值 |
|---|---|
| 回读跨度 | 13,468 条事件 |
| 该跨度跨多少帧 | **p50 = 7,082，p90 = 7,389，max = 7,461**（首次记录 6,961–7,469，区间一致） |
| 覆盖它所需的帧 LRU 容量 | **≈ 7,400 帧** |

反向算：若把帧 LRU 定为 **512 帧**（≈ 1,065 条事件，解压后约 2.74 MB，不含 JS 对象）：

- 一次跨度回读 **miss ≈ 7,082 − 512 ≈ 6,570 帧**（p50）到 **≈ 6,900 帧**（取记录值 7,400 − 512）
- 按单帧 p90 **0.12 ms** 计，**≈ 790–830 ms**（**推算**，不是实测：实测只给了单帧分布，没跑「512 帧 LRU 下的整次跨度回读」）

### 2.5 结论：三条独立的否决理由

1. **延迟否决**：一次完整冷全量遍历 **5,816–5,932 ms**，比 `Session.create` 的 2,192 ms **慢 2.7 倍**。回填方案的下界就是「把这一遍再走一次」，不可能比它更快。
2. **粒度否决**：48,544 帧装 100,975 条，**中位数 2 条/帧**。帧级缓存的命中率被帧边界割碎，做任何「按帧」的优化都等于「按 2 条」。
3. **容量否决**：宿主真实回读跨度 13,468 条 → 跨 **≈7,400 帧**。想覆盖就要 7,400 帧的 LRU（内存账另算），给 512 帧则一次跨度回读 miss ≈6,900 帧 **≈830 ms**（推算）。

---

## 3. 为什么 Θ(n) 不可消除（宿主契约，三条源码）

> 结论先行：**`session.log` 必须是「稠密、长度=事件数、下标=seq」的完整数组**。
> 插件只能替换数组里的元素（骨架/列存视图），不能缩短数组，也不能把数组变成稀疏容器。
> 因此常驻内存必然是 `常数 × n`，只能压常数。

### 3.1 `seq = log.length` 契约

`@deepseek-ai/dsh-session/lib/index.js:1553-1555`：

```js
/** The next event's sequence number — always the log length (the `seq = log.length` contiguity contract). */
get seq() {
    return SessionLogOffset(this.log.length);
}
```

`seq` 不是「下一个可用编号」，而是**数组长度本身**。宿主全链（`snapshotEvents` / `foldSurface` / `deriveMessages` / 各种 `seq === index` 断言）都建立在这个等式上。
→ 稀疏容器、分页窗口、「只放尾部」都不成立：长度一旦不等于事件总数，宿主立刻错位。

### 3.2 baseSeq 焊死 0，而 `SurfaceManager` 本来支持滑窗

`@deepseek-ai/dsh-session/lib/index.js:1477`：

```js
this.surfaceManager = new SurfaceManager(this.log, SessionLogOffset(0), projections);
```

对照 `@deepseek-ai/dsh-session/lib/types/surface.js:496`：

```js
/** @param log - Contiguous complete log or loaded event window. @param baseSeq - Absolute sequence of the window's first event. */
constructor(log, baseSeq = SessionLogOffset(0), projections = []) {
```

`SurfaceManager` **本身是支持「加载事件窗口」的**（`baseSeq` 就是窗口首事件的绝对 seq，`types/surface.js:492-500` 的 docstring 明确写了 "loaded event window"）。
但 `Session` 构造函数**把 baseSeq 焊死成 0**，即：只要走 `new Session(...)`，窗口化就必须提供从 0 开始的完整稠密数组。
→ 想利用滑窗能力，只能改宿主构造函数。**这是宿主契约，不是插件能绕的**（本仓库的硬约束：只动插件、不动宿主）。

### 3.3 构造函数无条件把整个 seed 推进 `log`

`@deepseek-ai/dsh-session/lib/index.js:1479-1490`：

```js
if (seed !== void 0) for (const [index, source] of seed.entries()) {
    const snapshot = mode === "snapshot" ? snapshotJsonValue(source) : source;
    if (snapshot === void 0) throw new Error(`seed event at index ${index} is not losslessly JSON-serializable`);
    assertSessionEventEnvelope(snapshot, index);
    if (snapshot.seq !== index) throw new Error(...);   // 「seed must be contiguous from 0」
    ...
    this.log.push(mode === "snapshot" ? deepFreeze(snapshot) : snapshot);
}
```

- **无条件**：没有「只收尾部」的分支；
- **从 0 连续**：`snapshot.seq !== index` 直接抛；
- **逐个 push**：`log.length` 随 seed 长度增长，于是 `seq` 也随之增长。

### 3.4 推论

| 想要 | 现实 |
|---|---|
| O(1) 常驻（不随事件数增长） | × 不可能：`log.length ≡ 事件数`，每个槽位至少 8 B 指针 + 一个对象 |
| 稀疏数组 / `undefined` 占位 | × 已证伪：0.5.6 试过，宿主 `foldSurface` 立刻崩（`Cannot read properties of undefined (reading 'seq')`） |
| 只驻留尾部窗口 + 按需回盘 | × 被 §2 实测否决（比全量解码慢 2.7 倍） |
| **Θ(n) + 更小的常数** | √ 唯一可行路径，也是「窗口化骨架 → 列存」的全部工作方向 |

> **一句话给一年后的自己**：不要为了「O(1)」去改存储形态；要改就改宿主
> `Session` 的构造契约（`baseSeq` 解封 + `seq` 语义）——那是另一个项目，且会破坏所有外围消费者。

---

## 4. 验收口径（2026-12-08 定案）

### 4.1 三条口径

| 口径 | 内容 | 为什么 |
|---|---|---|
| **(a) 绝对常驻 MB** | 每个会话规模 n 各报一次真实 `heapUsed` 增量 | **主验收数**。用户直接感受到的是「几个 GB」，不是 B/ev |
| **(b) 真 heap B/event 斜率** | 用**独立子进程**量 n = 1 万 / 5 万 / 10 万，报斜率；**诚实记录，不设上限阈值** | Θ(n) 下斜率只能压不能消；设一个绝对阈值等于自欺 |
| **(c) 3 轮 GC 收敛 ≈ 0** | 三轮 `open → 用 → 丢弃`，第 3 轮增量 ≈ 0 | 用户红线：**不随时间重扩**。这是唯一能证伪「泄漏」的指标 |

**关于 (b) 的方法论硬要求**：每个 n 必须在**全新子进程**里量（`tools/mem-worker.mjs`）。
同进程连测会把上一轮 `Session.create` 还没回收的深拷贝算进 `base`，实测 10 万条那行只报 `0.49 MB`、斜率算成 `−7.3 B/ev`（负数）——这就是「旧口径失效」的直接证据（记录于 `test.mjs:730-736` 的注释），也是改成子进程测量的原因。

### 4.2 明确废弃 `B/ev < 30`

`tools/probe-compact-log.mjs` 曾有一条检查项 `B/事件 < 30`（`COMPACT-FIX.md` §4 把它列为「唯一红项」，当时自报 42.4 B/ev）。**该阈值已废弃**，理由：

1. **30 是任意数**。它既不是宿主限制，也不是用户能感知的量；降 `B/ev` 的可行手段（砍骨架保留标量、改字典编码）**都要拿宿主语义正确性去换**——`COMPACT-FIX.md` §5 结论三把这三条路的风险逐条列过。
2. **同一个 `B/ev` 在不同口径下差 8 倍**（70 / 162.8 / 256 / 288 / 551，见 §5.2）。拿一个随口径漂移的数当验收线，等于把验收线交给测量方法。
3. **它挡不住真正的回归**。真正要挡的是「常驻随会话规模重扩」（(a) 与 (c)），不是常数偏大。
4. 依据在代码里早就写了：`lib/windowed-log.js:1087-1088`「用户已明确压缩率不再是验收线，真正的验收线是「常驻不随会话规模重扩」」。

**但 `B/ev` 必须留作度量**：Θ(n) 已经不可消除，那么「每事件多少字节」就是唯一可控量，也是比较两种实现（骨架 vs 列存）的唯一同尺度指标。**留度量、去阈值**。

### 4.3 执行点（可核对的落点）

| 口径 | 落点 |
|---|---|
| (a)(b)(c) 的定案注释 | `test.mjs:720-728`（「验收口径（2026-12-08 定案）」+「为什么不是 O(1)」） |
| (b) 不设阈值 | `test.mjs:780`：`斜率是有限正数（Θ(n) 诚实线性，不设上限阈值）` |
| (a) 主验收数 | `test.mjs:778`：`常驻随 n 严格递增（绝对常驻 MB 是主验收数）` |
| (c) 3 轮收敛 | `test.mjs` 第 ① 组；最近一次实测 3 轮增量 `7.75 → 2.01 → 0.08 MB` |

> **关于 `test.mjs:780` 的一次 exit 1（必须说清，否则会被误读成「指标不稳」）**：
> 我首次运行时 `test.mjs` 正被并发重写到一半（`test.mjs` mtime `01:15:11`，`tools/mem-worker.mjs` `01:16:48` 才落版），
> 跑的是**同进程测量旧口径的中间态**：10 万条那行测得 `0.49 MB / 5 B/ev`、斜率 `−7.4`。
> `0.49 MB` 正是 §4.1 所说「上一轮 `Session.create` 的深拷贝/冻结产物在量 `base` 时还没回收」的**污染特征值**，
> 不是测量抖动。**最终版（每个 n 独立子进程）连续两次运行均 exit 0，斜率 278.8 / 278.9 B/ev。**
> 因此 (b) 是可以当红线用的指标；要防的是「在改到一半的中间态上读指标」，不是指标本身。

---

## 5. 分层对照表（100,000 事件）

### 5.1 主表

| 层级 | 每条常数 | 10 万条常驻 | 实测 / 推算 | 出处与口径 |
|---|---|---|---|---|
| 全量事件（不处理） | **1,393 B/ev** | ≈ **133 MB**（132.9 MiB） | **实测** | `HOST-CONTRACT.md` §4.2/4.3：合成「真实量级 `assistant/message` 等价体」的**堆**占用。真会话实测更高（`MEMORY.md`：5,161–5,438 B/ev） |
| 0.5.7 骨架（每槽一个 JS 对象） | **256 B/ev** | ≈ **24.4 MB** | **实测** | `tools/proto-compact-log.mjs:6`；`HOST-CONTRACT.md` §4.2 `v057-user` = 256、`v057-mixed` = 288。真会话实测 551–559（见 §5.2） |
| 内存列存 + 惰性事件构造（`compact-log` 自报口径） | **71.1 B/ev** | ≈ **6.9 MB** | **实测（旧快照，待终版复核）** | `COMPACT-FIX.md:310` 记录的前一快照；同文件 00:53 快照为 **42.4 B/ev**（见 §5.2、§6） |
| 理论列存下界（纯 typed array） | **≈10 B/ev** | ≈ **1.0 MB** | **推算** | `tools/proto-compact-log.mjs:15`；本次 `proto-compact-log.mjs` 实测 typed array 本体 **0.96 MB / 100,976 条 = 9.5 B/ev**（**仅数组本体**，不含字典、`materialize` 临时对象与稀有索引） |

**读法**：这一列是「单会话 `session.log` 的驻留量」，**不含** `range-reader` 的帧索引与文件 Buffer（external 内存）。任何条数下的常驻量 = 常数 × n，**没有拐点**。

### 5.2 口径分歧（并列，不裁决）

同一个「骨架」在仓库里有五个数字，**都真、口径不同**。引用时必须带口径，否则会互相打架：

| B/ev | 出处 | 口径 |
|---|---|---|
| **70** | `CHANGELOG.md` 0.5.7「Memory is bounded, honestly」 | **合成会话**、`MAX_EVENTS` 配比偏低（10 万条 → 6.70 MB） |
| **162.8** | `MEMORY.md` §2.1 | **0.5.6 形态**（`data:{}`）在**真实会话**上的堆差（`a84d0598` 与 `c6fe563f` 两个会话完全相同） |
| **256 / 288** | `HOST-CONTRACT.md` §4.2 | **0.5.7 真实 `skeletonizeEvent`**，独立子进程，合成（`v057-user` / `v057-mixed`） |
| **551–559** | `lib/windowed-log.js:1088`、`CHANGELOG.md` 0.5.7 | **真实会话**（含 keep-set 里的真身事件）：`53.8 MB / 559 B per event`、`50.6 MB / 497 B per event` |
| **278.8–278.9** | `test.mjs` 最终版连续两次运行（2026-12-08） | 窗口化骨架 + 真 heap，每个 n 独立子进程，n=1 万/5 万/10 万 |

**结论**：`B/ev` 只能用于**同口径**比较。跨口径的「省了 N 倍」是无效推理——这也是 §4.2 废弃绝对阈值的直接原因之一。

### 5.3 这张表怎么用

- 判断「某个方案值不值得做」：看它相对**同口径上一行**的倍数，而不是看绝对值。
- 判断「线上会占多少」：用 §5.2 里**真实会话**那一档（497–559 B/ev 骨架、42.4 B/ev 列存），不要用合成口径。
- 判断「还能不能更省」：下界就是 **≈10 B/ev**——到了这一档，继续压只能动「宿主语义必需字段」，风险/收益比会迅速恶化（`COMPACT-FIX.md` §5）。

---

## 6. 未决 / 待终版复核（**不要在复核前引用为结论**）

| # | 事项 | 现状 | 谁在推 |
|---|---|---|---|
| 1 | **列式视图能否通过宿主全部访问形态** | **两份报告结论互相矛盾**：`COMPACT-CONTRACT.md` 判**不通过**（248 项：OK 216 / THROW 24 / SILENT-WRONG 8，两处缺陷都在 `tool/result`，判「阻塞上线」）；`COMPACT-FIX.md` 判**除 `B/ev<30` 外全绿**。两份都是**旧快照**，测量期间 `lib/compact-log.js` 一直在被并发修改 | 另一 agent 正在改 `lib/compact-log.js`；**重跑 `tools/probe-compact-contract.mjs` 后才有定论** |
| 2 | 列存的 `B/ev` 到底是 71.1 还是 42.4 | 同一文件两个快照（`COMPACT-FIX.md:310`）：71.1 →（冷消息改骨架）→ 42.4；建议的 `header.tools` 池化再 **−4.8** → 37.6（**未实施**） | 同上 |
| 3 | `deriveEventMessage` 静默少 10~14% 派生历史 | `COMPACT-CONTRACT.md` §4.2 在四个真实会话上实测（14.4% / 12.3% / 10.6% / 12.5%），是**列式骨架 vs 宿主语义**的契约冲突；0.5.7 窗口化主线靠「surface 节点进保留集」规避（E2E「正文逐字节」PASS） | 需要随 #1 一起定 |
| 4 | 列式日志是否上线 | ~~**尚未接入** `index.js`（旧记录，已作废）~~ → **已接线、默认关**：`index.js:473-477` 的 `resolveCompactEnabled()`、`lib/windowed-log.js:488-489` 的动态 import、`index.js:1557-1574` 传 `compact` 选项 | **已定案，不再未决**：默认关的理由见 D-10（表示层 7.14×，但生产首屏峰值只省 6.4%，且叠加 `dsh-session-title` 每次 open 的瞬态物化峰值） |

> 硬约束提醒：本文件不裁决 #1。**「契约不通过」与「已转绿」同时写在仓库里，就是当前的真实状态。**

---

## 7. D-4 / D-5 / D-6：0.5.8 三项定案（补记于 0.5.8 冻结时）

> 这三项都已在 0.5.8 实现并合入。§0 上方「被测代码」一行写的是 D-1/D-2/D-3 定案当时的状态
> （`package.json` = `0.5.7`），**不改写**；本节定案时 `package.json` = `0.5.8`。

### 7.1 D-4：fork 快路径改用宿主 restore 通道

**定案**：`SessionStore.fork` 的 seed 形状是「`[0, n)` 父会话 log 的**已冻结**事件引用 + 尾部
≤64 条现场合成的 closer」。对这种 seed，插件拦截 `Session.create`，换成
`Session.fromRestore(…, 'shared-frozen')`：宿主的校验**一项不减**（`assertSessionEventEnvelope`、
`seq === index` 连续性、`surfaceManager.validateNext`、`validateRestoredSessionHeader`），
只跳过 `snapshotJsonValue` 深拷贝与 `deepFreeze` 深冻结。

理由：这两步占 fork 总耗时 **~97%**，而 seed 里 99.999% 的事件**本来就是父会话已深冻结的对象**，
拷贝与冻结是纯浪费。

实测（**数字以 `FAST-RESTORE.md` 为准**，出处见下表）：

| 测量 | 现状 `Session.create` | 快路径 `fromRestore('shared-frozen')` | 出处 |
|---|---|---|---|
| 真实会话 `c6fe563f`（100,975 条）`Session.create` **单步** | **6,818 ms** | **91 ms**（75×） | `FAST-RESTORE.md` §2.1 阶段拆解表 |
| 真实会话 `store.fork()` **端到端** | **6,798 ms** | **157 ms**（43×） | `FAST-RESTORE.md` §2.1 阶段拆解表 |
| 合成 100,001 条 fork（`probe-fast-restore`） | 1,659 ms | 103 ms（16×） | `FAST-RESTORE.md` §8 |

> 口径提醒：`CHANGELOG.md` 0.5.8「fork/restore fast path」节记的 `6,933 → 162 ms` /
> `7,316 → 168 ms` 是**同一个 probe 的另两次运行**，与上表 `6,798 → 157 ms` 属不同次运行，
> 不是互相矛盾的数字。

安全边界（判据 `seedFastPlan`，任一不满足一律 **SKIP** 回宿主拷贝通道并打诊断）：未冻结段必须
是**恰好一段后缀**（中间再出现冻结事件 = `unfrozen-hole`）、后缀长度 ≤ `FAST_RESTORE_TAIL_LIMIT = 64`
（`unfrozen-prefix-N`）、后缀 JSON 往返无损（`tail-not-json`）。**窗口化会话的 fork 有意不接管**：
回盘出来的事件是未冻结新对象 → `unfrozen-hole` → SKIP，行为与改动前逐字节相同（`FAST-RESTORE.md` §2.2）。

### 7.2 D-5：memo 堆高水位兜底阀（接上被静默丢弃的键）

**缺陷（已核实）**：`index.js` 解析 `memoHeapHighWaterMb` 后把 `heapHighWaterBytes` 传进
`installMemoBudget`，而该函数**不接受这个参数**，`MEMO_BUDGET_DEFAULTS` 里也没有这个字段 →
值被静默丢弃，配置键等于不存在。

**定案：接上它，不删掉它。** `lib/memo-budget.js` 现在有
`DEFAULT_HEAP_HIGH_WATER_BYTES = 2600 MB`（`:60`）、`PRESSURE_COOLDOWN_MS = 10000 ms`（`:73`）、
`relievePressure()`（`:388`，超水位时 `evictTo(budget / 2)`）。

**关键论点（为什么水位高于 GC 水位是设计，不是死代码）**：`heapGuardMb` 触发的是
`HeapProfiler.collectGarbage`，它只能收**垃圾**；解码结果仍被 `coldLogMemo` 引用、**完全可达**，
GC 一个字节也收不回来。本阀触发的是 `evictTo(budget / 2)`，即**主动放弃引用**，之后那些对象才
可能变成垃圾并真的降低堆。所以两级性质不同：GC 水位压的是「空闲内存」，兜底阀砍的是「缓存本身」。
本机配置 `memoHeapHighWaterMb = 3000` > `heapGuardMb = 2800`，`index.js:535-538` 已把这一点写成
硬约束——**水位更高是设计，不是死代码**。

实测（近预算场景，**不是**空缓存退化场景）：500 MB 预算填满后再插入 20 MB →
日志 `MEMOBUDGET-PRESSURE heap=903MB used=420MB after=220MB reclaimed=200MB`（账本口径
`reclaimed = 200 MB`），真堆 **880 MB → 556 MB（回收 324 MB）**；全程有 300 MB ballast 保持可达。
出处：`CHANGELOG.md` 0.5.8「`memoHeapHighWaterMb` … pressure backstop」节、`README.md`「先说人话」表「内存快顶到上限时自己先腾地方」一行。

**反例的正确读法**：早先那条 `MEMOBUDGET-PRESSURE heap=… used=10MB …` 是**缓存几乎空着**的退化
场景（`lib/memo-budget.js:379-380`、`test.mjs:849`/`:895` 有注释），且 `evictTo` 有「至少留 1 条」
守卫，回收 0 MB 是必然结果。它**不能**用来判「机制无效」；判机制有效必须用近预算场景。

### 7.3 D-6：provenance 泄漏修复（有界 + 兜底）

**缺陷（已核实）**：`MARKERS.provenance` 是挂在 `globalThis`、以 sessionId 为键的 `Map`，窗口化时
为**每个骨架**登记一条；清理函数 `releaseProvenance()` 定义存在但**零调用**，`index.js` 也没接
`session/disposed`。单条目实测 **3.47 MB**（98,000 项）。只在 fork 路径累积 →
**每次 fork +3.50 MB、无界**（20 次 fork +70 MB 且不回落）。

**定案：三层，缺一不可。**

1. `session/disposed` → `releaseProvenance(id)`（`index.js`，包在 `ctx.effect` 里，随插件卸载一起撤）；
2. `PROVENANCE_MAX = 64` 的 LRU 硬上限（`lib/slim-events.js`，命中**上浮**，正在写盘的会话不被淘汰）；
3. 装好时 `sweepProvenance` 扫一次 + **30 s 年龄闸**（`prepare` → `enter` 间隙里
   `ctx.sessions.get(id)` 是 `undefined`，纯按存在性判活会删掉正在用的条目）。

实测（`tools/probe-provenance-leak.mjs`，真宿主模块 + 真 `apply()` 接的监听器，`node --expose-gc`，
连续 3 次 exit 0）：

| 口径 | 修前 | 修后 | 出处 |
|---|---|---|---|
| 每 fork heap 增量 | **+3.50 MB** | **+0.022 MB ≈ 0**（4 轮：+0.12 / +0.01 / −0.02 / −0.03） | `PROVENANCE-LEAK.md`「摘要」「验证」节 |
| 20 次 fork 累计 | +70 MB | +0.44 MB | 同上 |
| 无 disposed（热重载）跑 100 次 fork | 无界 | 峰值 `size` = **64**（= 上限），淘汰 36 次；达上限后堆平台 62.41 → 62.43 MB | `PROVENANCE-LEAK.md`「验证」第 4 行 |

取舍（是风险，不是 bug）：上限 64 是「有界内存」换「极深 fork 链」——超出上限后
`provenanceSourceBySeq` 会丢来源，`write-guard` 选择**拒绝写盘**而不是写坏。依据与剩余风险见
`PROVENANCE-LEAK.md`「剩余风险」。

---

### 7.4 D-7：活会话追加的实测口径与结论（2026-12-08）

**问题**：插件的收益全在冷开（首屏 + 骨架常驻）。活会话首帧之后 `startInner()` 把控制权交回宿主
原实现，所以「追加对话」这条路到底被收多少成本，此前**没有实测**，只有「源码看起来只有一层守卫」
的推断。用户点名要实测，本条目定口径 + 定结论。

**口径（定案，后续引用按这个来）**：`tools/probe-live-append.mjs`

- **真宿主**：真 cordis `Context` + 真 `SessionStore` + 真 `dsh-session-persistence-jsonl`
  （真 zstd 写盘）+ 真 `Session`；写盘 root 全在 `%TEMP%/fp-live-*`，**不碰 `~/.dsh/sessions`**。
- **A 组不 import 插件**（连 `index.js` 都不加载），B 组完整 `apply()`（`windowEnabled: true`）。
- **A/B 交替在子进程粒度**（每轮 A→B、下一轮 B→A）。理由：插件补丁打在
  `SessionStore.prototype.prepare` / `Session.prototype.snapshotEvents|eventAt` / persistence 原型的
  `persistBatch` 上，全是**进程全局原型**，同进程「先装后卸」拿不到干净基线 —— 这条本身是口径的
  一部分，**不要改成同进程 ABAB**。
- 每档**一个 n、一个子进程**、`--max-old-space-size=768`；每子进程 5~6 样本、**丢首样本**；
  每格 10 个保留样本（10 万档 8 个）；报**中位数 + min–max**，不报均值。
- 事件用合成器造（`makeSeed`）。live 追加必须走宿主真实通路：`session.append` → 宿主的
  `ctx.on('session/event')` 路由**自动** `enqueueLive` → `handle.drainLive()`。
  **不要手写 `enqueueLive`**：路由已经入队，再写一次会把同一 seq 写两遍（`assertContiguous` 直接报
  `append seq mismatch`，已踩）。
- 首屏落盘要在 `store.enter()` **之前**做：写盘守卫用 `ctx.sessions.get(id)` 取活动 Session 判骨架，
  会话进 store 后窗口化会话的 0..windowStart 全是骨架 seq，首屏整份 seed 里那些**本来就没有正文的**
  log-only 事件（`step/start` 等）会被误判成克隆骨架 → 去磁盘回盘 → 文件还不存在 → 整批拒绝
  （`WRITEGUARD-REFUSE reason=read-empty`，已踩）。

**结论（0.5.8 实测，作为历史记录保留）**：

| 指标 | 0.5.8 实测 |
|---|---|
| 内存 `session.append`（单条 / 100 条 / 整 turn） | **无差异**（噪声内，方向不一致） |
| append 后 `deriveMessages()` | **无差异**（派生条数相同 25/25、21/21；µs 级差异落在极差内） |
| 落盘（live 路由 + `drainLive`），n=1,000 未窗口化 | **+66%**（3.34 → 5.56 ms） |
| 落盘，n=20,000（18k 骨架） | **+200%**（3.65 → 10.97 ms） |
| 落盘，n=100,000（98k 骨架） | **+733%**（3.56 → 29.66 ms） |
| `persistBatch` 直写（隔离 live 缓冲） | **+48%**（3.44 → 5.09 ms，n=20,000） |

**机制（0.5.8 的代码状态，已核实到行）**：`liveGuardHint()` 在 `repairBatch()` 第一步被调用，
每次 `persistBatch` **全量遍历 `session.log`** 建 `Map<seq,true>`（`for (let i = 0; i < log.length; i++)`）；
窗口化会话 90%+ 是骨架 → **O(n)/次写盘**，实测斜率 ≈**0.26 ms / 1000 骨架**。
`rehydrateForWrite`（`lib/windowed-log.js:1647`）与 `refuseBatch` **不参与** live append：批次里没有骨架
就走快路径原样返回，**零磁盘 IO**（探针全程无 `WINDOW-WRITE-SKELETON` / `WRITEGUARD-*`）。

**0.5.9 修复（已合入）：O(n) 扫描移除，改按 seq 点查的闭包**

原「候选修法」是**增量维护骨架 seq 表**（窗口化时登记、append 时不加）。**实际否决了缓存，改成点查**：
`liveGuardHint()` 现在返回 `{ isLiveSkeleton: (seq) => isSkeletonEvent(log[seq]) }`
（`lib/write-guard.js:286-312`，判据在 `:305-311`），只查批次里被问到的 seq，与 `log.length` 无关。

**为什么否决缓存（硬理由，不是偏好）**：缓存必须有精确的失效条件，而本仓库里 `session.log` 的
**槽位会被就地改写**，方向不止一种：

| 改写方向 | 位置 | 缓存漏失效的后果 |
|---|---|---|
| **真身 → 骨架**（窗口化） | `lib/windowed-log.js` 的 `tryWindow`（`prepare` 内部 `log[i] = skeleton`） | **骨架被判放行 → 不可逆空正文落盘** |
| 骨架 → 真身 | `lib/surface-body.js:166`（`session.log[seq] = 真身`） | 真身被误判 → 多一次回盘，甚至误拒整批 |
| **换数组对象** | `decompact()`（`session.log = out`） | 旧表指向旧数组 → 判据与当前 log 无关，两个方向都可能 |
| 骨架 → 真身（收尾） | `windowed-log.stop()`（窗口化空洞尽量填回真身） | 同第二条 |

**最坏方向是「骨架被判放行 → 不可逆空正文落盘」**——写盘守卫存在的唯一理由。任何一条路径漏失效
都会走到那里，而「判定结果与改动前逐字一致」是硬约束。点查没有失效面：它读的是**调用当下的**
`log`，与旧实现同一同步时刻；闭包只活一次 `repairBatch()`，不跨会话留存，也不新增按 id 累积的表
（本文件刚修过 provenance 泄漏，不新增第二张）。

**等价性证据**：用**逐字复刻的改前逻辑**（全量建 `Map` + `has(seq)`）与闭包对拍，**400 个随机用例、
命中 79 例、不一致 0**（覆盖 `undefined` 空洞、越界、非数字/非整数 key 的边界；对拍是一次性脚本，
未入库）。列存会话仍优先走 `compactWriteHint`、**从不遍历容器**（`:287-301`）——遍历容器等于
全量物化，宁可判据缺席。

**修复后实测（2026-12-08 发布复核轮，同一支探针、串行，单位 µs，中位数）**：

| 场景 | 不装 A | 装 B | Δ（装−不装） | 0.5.8 的 Δ |
|---|---|---|---|---|
| 追加 1 条落盘，n=1,000 | 3,766 | 5,674 | **+1,908** | +2,220 |
| 追加 1 条落盘，n=20,000 | 3,665 | 5,074 | **+1,409** | +7,320 |
| 追加 1 条落盘，n=100,000 | 3,749 | 5,367 | **+1,618** | +18,662 / +26,100 |
| 追加 100 条落盘，n=100,000 | 6,453 | 8,221 | **+1,768** | +17,906 |
| 整 turn（8 条）落盘，n=100,000 | 4,623 | 5,915 | **+1,292** | +16,637 |

**结论**：Δ 在三档上基本持平（+1,292~1,908 µs）→ **与 `log` 长度脱钩**；100k 档 B/A 比值从
**5.95×**（22,432/3,770，0.5.8 复跑）降到 **1.43×**（5,367/3,749）。
内存 `session.append` 与 `deriveMessages()` 仍与不装持平（无加速、无可测劣化）。

**Open（复核前不要当结论引用）**：

1. **常数项 ≈ +1.4~1.9 ms/次（0.5.8 记录 +2.2~2.8 ms）没拆到行**，0.5.9 之后仍然存在。未窗口化的
   n=1,000 也有，机制上只应有 `index.js` 的 `repair()` + `write-guard` 的 `repairBatch()` 两层包装
   （预期 µs 级），实测高一个数量级。要分开就得做三组对照：只装 `installWriteGuard` /
   只装 `index.js` 的 `persistBatch` 包装 / 都装。**它与 log 长度无关**，所以不推翻上面「O(n) 已消除」。
2. ~~**O(n) 扫描**~~ **已消除（0.5.9）**：改成按 seq 点查的闭包（见上）；
   ~~「增量维护骨架 seq 表」这个候选修法~~ **已否决**（缓存失效面不可控，见上表）。
3. 产品化建议（更新）：**不再需要为了追加延迟关闭窗口化**——随 n 放大的那一段没了。若连这
   ~1.5 ms 常数也要省，长会话 + 持续对话仍可 `windowEnabled: false`（代价是常驻内存回到 Θ(n)）；
   只看首屏 → 窗口化仍然划算。

---

### 7.5 D-8：真机验证（第二台 Windows 机器，2026-12-08）

> **口径先行**：本节验证的是 **0.5.8 候选树**（`package.json` = `0.5.8`），**不是**已冻结的 0.5.9——
> 0.5.9 在这轮验证**之后**才定版，§7.4 的 O(n) 修复不在被验证的树里。所以本节任何结论都**不能**被
> 引用成「0.5.9 已在真机验证通过」。全部数字来自对端机器的实跑日志与探针 stdout，测法随数字标注；
> 只观测一次、没有复跑的数字在下文注明「单次」。规模不足的地方按原样写进第四节与第八节，不修成「全绿」。

**一、验证环境**

| 项 | 实测值 | 怎么测出来的 |
|---|---|---|
| 对端机器 | `<remote-host>` / Windows 11 专业版 / AMD64 | `$env:COMPUTERNAME` + 系统属性 |
| C 盘容量 | **413 GB** | `Get-Volume` 的 `Size` |
| DSH 版本 | **0.2.2-rc.5** | 装在 `%LOCALAPPDATA%\Programs\DeepSeek Harness` |
| 装机体积 | **29,614 文件 / 1,527.2 MB** | 递归 `Get-ChildItem -File`：条目数 + `Length` 求和 |
| 与本机安装对照 | **双向 diff = 0** | 两侧安装树相对路径清单互做 `Compare-Object`，两个方向差集均为空 |
| 宿主自带 runtime node | **v24.21.0** | `resources\runtime\primary-runtime\dependencies\node\bin\node.exe --version` |
| `versions.json` | `{node: 24.21.0, pnpm: 11.28.5}` | 直接读宿主的 `versions.json` |

**读法**：真机宿主镜像与本机**逐条一致**，所以后面第三节的离线回归不需要再考虑「两边装的不是同一份东西」
这个混淆因素——差异只可能来自 OS 与本机没装的东西。

**二、插件装载：成功，但装载规则必须记住**

装载结果（真机插件日志 `~\.dsh\session-firstpaint.log`）：

| 指标 | 实测值 | 怎么测出来的 |
|---|---|---|
| 不同模块的 `ARMED` | **20 个** | 原始日志按模块名去重后计数 |
| `ARMED` 出现次数 | **31 次** | 原始日志计数（同一模块的多个 host/视图各记一次） |
| `-READY` | **2 条** | 原始日志计数 |

**装载规则（可复用，本次最大的踩坑产出）**：bundle 型插件**必须**把包名登记进 profile `package.json` 的
**`dsh.profile.bundles`**。实测四种「看起来该生效」的做法**全部不装载**：

| 只做的事情 | 是否装载 | 为什么 |
|---|---|---|
| 只在 `cordis.patch.yml` 写插件行（哪怕带 `name`） | **×** | patch 只改**已有层**的选择/配置，不产生新层 |
| 只把包 junction 到 `node_modules` | **×** | 只让模块解析得到，不进层组装 |
| 只在依赖里加 `link:` 并真跑 `pnpm install` | **×** | 见下：`reconcile()` 只认「本次 install 新加的 dependency」 |
| 在 `dsh.profile.bundles` 登记包名 | **√** | `dsh-app-boot` **只**把该数组里的包当层组装 |

机制（源码依据）：`@deepseek-ai/dsh-plugin-manager` 的 `reconcile()` 只对**本次 install 新加的 dependency**
执行 `bundles.push(name)`——已装过一次的包再跑 `install` 不会被「重新发现」；`dsh-app-boot` 侧只把
`dsh.profile.bundles` 里的包当层组装。两处叠加的结果就是：**手写依赖 ≠ 注册层**。

**一个日志坑（会让计数虚高）**：`~\.dsh\session-firstpaint.log` 的行尾是 **CR-only**（只有 `\r`、没有 `\n`）。
`Get-Content` / `Select-String` 按行读会把多行粘成一行，早前据此数出的「30 条 ARMED」是**虚高值**。
正确做法：取原始文本（`[IO.File]::ReadAllText`），再从**最后一条** `PREFETCH-ARMED` 之后切片计数，
才得到上表的 31 次 / 20 个模块。

**三、离线回归：四套串行，在真机上用宿主 runtime node v24.21.0 跑**

| 套件 | 结果 | 怎么看 |
|---|---|---|
| `test.mjs` | **92 √ / 0 ×，exit 0** | 再把发布树的 `tools\` **整个删掉**重跑，仍 **92/92** → 证实 `test.mjs` 自包含，`7b6cc07` 的修复成立 |
| `probe-validators` | **PASS，exit 0**，候选最小 THROW=0 | 探针 stdout 自报 |
| `probe-fast-restore` | **53/53 全过**，`623 ms → 41 ms`（**15.3×**） | 探针 stdout 自报；有一个真实会话段**按规则跳过**（探针不允许拿本机真实会话当输入） |
| `probe-persistence` | **43/44 通过 + 1 项 n/a** | n/a 那项要求 `profiles\desktop\node_modules\dsh-mnemon`；对端是**全新 profile**、该包未装 → **环境缺件，不是缺陷** |

> 口径提醒：`probe-fast-restore` 的 623 → 41 ms 是**该探针自己的口径**，与 §7.1 表里
> `FAST-RESTORE.md` 的真实会话 `c6fe563f`（6,818 → 91 ms）不是同一次测量，**不能互相替换**，
> 也不能把两个比值合并成一个「加速比」。

**四、冷开 A/B：本节最核心的产出，也是最需要打折的一节**

先保证被测的东西是真的：

- 会话是**造出来并真落盘**的：走 `ctx.sessionController.create(...)`（客户端同款路径），落盘
  **23,692 条 / 139,157 B**（`session.v4.jsonl.zstd`）；catalog 认这棵树（`workspace.json` 的 `sessionIds` 含该会话 id）。
- **尺子是同一把**：探针自报的 `firstFrameMs` 与插件自身 `BEGIN cold=true` → `EMIT firstpaint=` 的日志值
  **逐次完全相等**（不相等就说明量的不是同一段）。

| 组 | 插件 | 首帧 `firstFrameMs` | 首帧记录数 | 备注 |
|---|---|---|---|---|
| **A** | 开 | A1 **12 ms** / A2 **10 ms**，中位 **11 ms** | `records=24` | `cap=50` 收窄窗口 |
| **B** | 关 | B1 **80 ms** / B2 **80 ms**，中位 **80 ms** | `records=150` | 原生全量 |

- 「关」是**真的关**：从 `dsh.profile.bundles` 摘掉并重启，**本 boot 0 条 `ARMED`**（日志计数）。
- 比值：80 / 11 = **7.3×**。

**必须同时写明的打折项（三条，缺一条这个 7.3× 就会被误读）**：

1. **两组首帧的记录数不同**：插件组 `records=24`、原生组 `records=150`。所以量的是「**各自路径下首帧
   交给客户端的时延**」，**不是等量工作量的比较**。原生路径要交 150 条、插件路径只交 24 条，这个差
   本身就是路径差异的一部分，不能当成纯加速。
2. **规模远小于真实大会话**：23,692 条 / 139 KB，是本机真实会话（`c6fe563f`，100,975 条 / 36–45 MB 级文件）的
   **1/4 条数、约 1/300 体积**。
3. **绝对值不可外推**：因此 7.3× 只在这一档规模、这一把尺子、这两组记录数下成立；真实大会话的冷开
   没有在本轮跑成（原因见第八节）。

**五、`session/disposed` 确实抵达插件 fiber（此前「未验到」的根因是没发生过 dispose）**

用一份**只比纯净发布版多 1 行 diag** 的插件副本（`+52 B`，`sha256` 前 8 位 `912401CF`），走**正常卸载路径**
销毁会话，在插件 fiber 里打点：

| 观测 | 结果 |
|---|---|
| `liveBefore` → `liveAfter` | `true` → `false`（会话确实被销毁，不是空跑） |
| 日志行 | `VERIFY-DISPOSED id=session-<redacted>-0001-4000-8000-00000000d15c` |
| 该行出现次数 | **1 条**（全日志唯一，id 完整无截断） |

**结论**：`session/disposed` **确实抵达插件 fiber**。此前「未验到」的原因是**测试里根本没有发生过 dispose**，
**不是事件丢失**。再推一步：D-6 的 provenance 释放路径（§7.3 第 1 层）在生产里**是会被真正走到的**，
不是一条写了没人触发的死路径。

**六、宿主 live 增量 append 的约 780× 驻留放大——已排除插件**

背景：真机灌活会话时堆在 2 万条出头就顶到上限，需要判定是插件还是宿主。先排除「数据造得太肥」：

| 指标 | 实测值 | 怎么看 |
|---|---|---|
| 单事件 payload | **183 B/事件**（mean 180.2 B，`data` mean 122.4 B） | 序列化后逐事件统计 |
| 灌入时 `heapUsed` | **≈139 KB/事件** | 每事件堆增量 |
| 放大比 | **≈780×** | 139 KB（按 KiB 计）÷ 183 B ≈ 778 |
| 线性度 | **超线性**：前 2,000 条约 **18.5 KB/事件**，尾部约 **226 KB/事件** | 分段斜率 |

**同参数、只差插件开关的对照（「排除插件」的关键证据）**：

| 组 | 停点（条） | 停点 `heapUsed` |
|---|---|---|
| 插件开 | **22,681** | **3,085.3 MB** |
| 插件关 | **22,681** | **3,086.7 MB** |

两条曲线**逐点重合**，停点条数一致、堆值差 1.4 MB（≈0.05%）→ **放大来自宿主，不是插件**。

**表述必须精确**（差一个字就从「宿主的一条路径有上限」变成「宿主扛不住大会话」，而后者是错的）：

- **√ 能说的**：「**宿主 live 增量 append 路径在约 2.3 万条时吃满 3 GB**」。
- **× 不能说的**：「宿主扛不住 3 万条大会话」——真实 10 万条会话**从磁盘加载**约 **133 MB**（§5.1 同口径），
  本次冷开（第四节）也只用了约 **116 MB** heap。**灌入/追加路径的驻留与加载路径的驻留是两个量级上的两件事**，
  不能互相推断。

**七、两条可复用的宿主机制（带源码依据，下次别再重踩）**

1. **裸建会话不落盘**：用 `ctx.sessions.prepare/enter/announce` 建出来的会话**没有写句柄**。
   `dsh-session-persistence-jsonl` 里 `ctx.on('session/event') → writers.get(id)?.enqueueLive(...)`
   （取不到 writer 就**静默丢弃事件**），`ctx.on('session/flush') → writer == null 直接 return void`；
   句柄只在 `openHandles.add(handle)` / `writers.set(id, handle)` 时建立。
   **特别注意**：`sessions.flush()` 返回的 `participated = true` **只表示有监听器**，**不代表写入成功**——
   拿它当「已落盘」的证据会得到假阳性。要真落盘就走 `ctx.sessionController.create(...)`
   （客户端同款路径，第四节那 23,692 条会话正是这样造出来的）。
2. **CDP 拿不到宿主 `ctx`**：Electron main（`--inspect=9229` 挂在它身上）与 cordis 宿主是**两层进程**
   （宿主是 `--expose-internals ...\dsh-desktop-host\lib\index.js` 的子进程）。`globalThis` 里**没有**
   `ctx` / `root` / `dsh` / `cordis` / `app`；`DSH_DESKTOP_HOST_INSPECT_PORT` **只在未打包（development）时生效**。
   所以「连上 CDP 就能在宿主里执行代码」不成立；要在宿主内执行代码，正解是**写一个探针插件放进
   `dsh.profile.bundles`**（第二节的装载规则正是这条路的前置条件）。

**八、未验证（如实列出，不许当成已关闭）**

| # | 未验证项 | 为什么没做成 |
|---|---|---|
| 1 | **10 万条级别的冷开** | 受宿主 live 增量 append 上限所限（第六节），造不出 10 万条活会话并保持可测 |
| 2 | **严格等量工作量的 A/B** | 两组首帧记录数不同（24 vs 150），见第四节打折项 1 |
| 3 | **0.5.9 的真机验证** | 本轮跑的是 **0.5.8 候选树**，0.5.9 在其之后才冻结；§7.4 的 O(n) 修复**未经过真机验证** |

**九、一次操作事故与永久规则（写进来是为了防止复发）**

**事故**：把只该经 `ssh` 下发到远端（`<remote-host>`）的重启脚本**在本机直接执行**。脚本里有一句**不带目标机限定**的
`Get-Process -Name 'DeepSeek Harness' | Stop-Process -Force`，于是**把本机 DSH 杀了两次**（是脚本自己杀自己，不是崩溃）。

**规则（三条，永久生效）**：

1. 远端脚本**只能**经 `ssh <remote-host> "powershell -NoProfile -EncodedCommand <b64>"` 下发，**禁止本机直跑**。
2. 任何含进程终止/重启的脚本，**第一行**必须是目标机守卫：
   `if ($env:COMPUTERNAME -ne '<remote-host>') { Write-Error "refusing to run on $env:COMPUTERNAME"; exit 9 }`。
3. **本机永久禁止** `Stop-Process -Name 'DeepSeek Harness'`（含任何等价写法）。

**总结论**：这轮真机验证**关闭了四个未知**，**仍开着三个未知**。

**已关闭**：

- **√** 插件在**干净的真机**上能装起来，且装载规则已定位到 `dsh.profile.bundles` 这一条硬要求
  （第二节，四种反例实测 ×）。
- **√** 四套离线回归在**宿主自带 runtime node v24.21.0** 下全绿；`test.mjs` 确实自包含（删 `tools\` 仍 92/92）。
- **√** 冷开的收益在真机上**复现**（中位 11 ms vs 80 ms，7.3×），并已写清三条打折项。
- **√** `session/disposed` 抵达插件 fiber（第五节）→ D-6 的释放路径在生产里可达；live 增量 append 的放大
  **已从插件侧排除**（第六节，开关两组曲线逐点重合）。

**仍开着**：

- **×** **10 万条级冷开**没跑成（宿主 live append 上限挡住）。
- **×** **等量工作量的 A/B** 没做，7.3× 是「各自路径的时延比」，不是纯加速比。
- **×** **0.5.9 未在真机验证**：本轮是 0.5.8 候选树；§7.4 的 O(n) 修复与 0.5.9 其余改动，真机结论**待补**。

> **承接 §7.4 的 Open 1**：那次遗留的「常数项 ≈ +1.4~1.9 ms/次未拆到行」在真机上**也没有被拆开**——
> 本轮没有为它设计实验，它仍然是 Open，不因为这次真机验证而关闭。

---

### 7.6 D-9：本批社区 PR 的合并口径 —— 取缺陷清单，不取代码

**定案**：PR #4 / #5 / #6 / #7 **一条都不 cherry-pick**，全部按缺陷清单在本仓库重做。四个 PR
的提交头分别是 `389b8bb` / `5a9f183` / `1ad96fa` / `8781afa`，**base 全是 `82405ec`（0.5.4）**，
而 `main` 已领先 8 个提交；其中至少两处会回退 **0.5.5 的线上事故修复**与 **0.5.9 的判据重写**，
按 hunk 合入就是回退。三个「为什么」逐条记在下面，以后再遇到同批 PR 不必重新论证。

**一、为什么只部分合入 PR #4（8 条里 7 条迁移、1 条丢弃）**

PR #4 的价值在**缺陷清单**，不在代码。

| # | PR #4 的写法 | 本批处置 | 理由 |
|---|---|---|---|
| ① | 往事件对象挂自有 Symbol 键 `SLIMMED_EVENT` | **丢弃** | 0.5.7 起已改 `globalThis` 上的 WeakSet（`lib/slim-events.js:160` `REGISTRY_KEY = Symbol.for('dsh.sessionFirstpaint.markers')`、`:168` `skeletons`、`:172` `slimmed`）；主树现在用统一的 `MARKERS` 表 |
| ②a | `history-cap.stripStreams(page.records)` | **迁移** | 即本批 BUG-1 那一处 |
| ②b | 冷会话 / 子代理翻页不再依赖活动 `Session` | **迁移** | — |
| ③④⑤⑥⑦ | `seedLooksSlim` 单块启发式、回盘失败仍 `markLoaded`、`write-guard` 两处、`slim-memo` 重复瘦身、`index.js` 补正文分支 | **迁移** | ⑤ 的两个 hunk 必须重做，见下条 |

- **`slim-events` 结构落后两代**：PR #4 的 ① 直接合入会把标记方式退回「往事件对象挂自有 Symbol
  键」，而宿主 lossless JSON 正是被这个写法破坏的（0.5.7 缺陷 A/C）。**保留**主树的 `globalThis`
  WeakSet 标记 —— 主树**没有任何自有 Symbol 键写法**。
- **注册表方案丢弃**：PR #4 自带的注册表结构弱于主树 `MARKERS` 统一表，不引入。
- **`write-guard` 会抹掉 0.5.9 两处判据**：PR #4 的 ⑤ 基于 0.5.4 的 `write-guard`；0.5.9 已在同一
  文件重写 `liveGuardHint()`（O(n) 扫描 → `isLiveSkeleton(seq)` **点查闭包**）并新增**列存前缀判据**
  （`compactWriteHint` 优先，且「即使没命中也不许遍历容器」的双保险）。按 hunk 合入会**同时删掉
  这两处** → 回到 O(n) 写盘、列存会话被遍历。

**二、为什么偏离 PR #4 修改 `PATCHED`（有意偏离）**

| 项 | 内容 |
|---|---|
| PR #4 的写法 | `proto[PATCHED] = true`（布尔） |
| 为什么不行 | `persistBatch` 是**类方法、被所有 persistence 实例共享**（宿主 `dsh-session-persistence-jsonl/lib/index.js:2921`，属 `class JsonlSessionPersistence`，`:2403`），而标记存在**原型**上。布尔值让 `installWriteGuard` 变成「原型全局只装一次」 |
| 后果 | 同进程里**第二个及之后**的实例走早退分支，拿到**空卸载函数** → 护栏实际未装 → 空正文静默落盘。`probe-persistence` 的 R7 从 `throws` 变成 `empty-body`，**复现两次** |
| 本批写法 | 去重键 `{ persistence, sessionsRoot }`（`lib/write-guard.js:653`）：只有「同实例 + 同 root」才跳过（`:161-163`），卸载只归还自己那份标记（`:675-677`） |
| 实测 | 同实例二次安装不叠包 √；换实例真的重装 √；外层卸载后内层仍在 √；最终完全还原 √；`probe-persistence` 回到 **44/44** |
| **范围声明** | 生产是**单挂载单实例**（宿主 `:3634 apply(ctx, config)` → `:3642 new JsonlSessionPersistence(...)`，`config.root` 单个，profile 只挂一次），**布尔写法在正常运行下没有咬到**。这是**探针环境暴露的设计脆弱点 + 防御性正确性修复**，**不是生产回归**，不要写成「线上事故」 |

**三、为什么拒绝删除 `refreshIfGrown()`**

PR #6 的分叉（`1ad96fa`，base 0.5.4）里没有这个调用。它是在 **0.5.5** 为一次**线上事故**加的修复
（`lib/range-reader.js:197` 定义、`:334` 在 `readRange()` 顶部调用）：活会话持续 append 时
`readRange()` 走的是构建期的陈旧帧索引，`RANGE-EMPTY` 出现 **51 次**、**空数组静默返回**，上翻
窗口填不满、空洞回退被计为失败重载，堆在两分钟内从 **1,135 MB** 涨到 **2,090 MB**
（`CHANGELOG.md` 0.5.5「`lib/range-reader.js` — index went stale on a growing file」节）。

本批只取 PR #6 的三处 I/O 边界修复（只写正缓存 / `frame-split` 传 `limit` / torn tail），
**帧索引增长刷新这条不删**：它是 0.5.9 已落地的修复，删掉等于回退。

---

### 7.7 D-10：内存收益按实测口径定案 —— 列存维持默认关闭

**定案**：`compactEnabled` **维持 `false`**。不因为「表示层 7.14×」就打开列存。

**证据（真实会话 `c6fe563f`，100,975 事件 / 259.52 MB JSON，全部真 heap）**：

| 口径 | 窗口骨架 | 列存 | 差 |
|---|---|---|---|
| 生产首屏峰值（含 memo） | **574.82 MB** | **538.06 MB** | **−36.72 MB（−6.4%）** |
| 扣掉两臂共享的 ~519 MB memo 图 | **≈56 MB** | **≈19 MB** | **≈3×** |
| 再放掉容器后的残余 | **22.24 MB** | **11.02 MB** | 列存更低 |

- √ **表示层隔离臂**（另一套口径，不可与上表混比）：骨架 **65.64 MB / 695 B/ev** → 列存 **9.19 MB / 97 B/ev**，**7.14×**。
- √ 扣掉共享 memo 图后 **≈3×**：列存的表示侧收益是真的，但**不能直接换算成首屏峰值收益**。
- × 生产首屏峰值只省 **6.4%**。
- **那 ~519 MB 是什么**：`coldLogMemo`（宿主解码图，`COLD_LOG_MEMO_MAX_ENTRIES=2`，`persistBatch` 一写就删 → 本质是**交接缓存**），不是「表示」。同口径下 `rangeReader` / `frameIndex` 缓存 **0.00 MB**（排除）；`Session.seed` 拷贝**不存在**（清它只掉 0.01 MB）。
- **列存默认关的理由是瞬态峰值，不是常驻收益**：生产里 `dsh-session-title:288` **每次 open 都整段调 `snapshotEvents()`**；列存会话走 `compactSnapshot()`（`lib/windowed-log.js:805-824` → `:1586`）会**瞬时物化一份 10 万条冻结数组**——**可回收、非常驻**，所以不计入任何常驻收益，但在大会话上是 **GB 级瞬时峰值**来源。DSH 本来就在 4.2 GB 堆上限附近挣扎，这一条足以定案。
- √ **释放语义无缺口（核查结论，不是修复记录）**：排除测量假象（探针自身的诊断局部量拉着那份 frozen 事件图，`tools/probe-memo-residency.mjs:184-185`）之后，列存路径与窗口化路径的释放语义**等价**：`snapshotEvents` 对列存会话短路走 `compactSnapshot()`、`tryCompact` 换 `log` 前置 `undefined`（`:1788`）、`decompact()`（`:1855`）、`tryWindow()`（`:1513`）都有，`eventsSnapshot` 一直是 `undefined`，**不需要修**。

**方法论教训（这一条比结论更值钱）**：早先 `564.09 MB / 527.43 MB` 那轮读数**都还挂着解码图**（`coldLogMemo` 仍然可达），两臂的差值被同一块共享持有者淹掉，于是误判为「列存被稀释」。**做 A/B 必须先剥离共享持有者**（先清 memo、清容器、再放掉探针自己的诊断局部量），否则量到的是持有者，不是被比较的实现。同理，「清 memo 只掉一点点」这种读数在剥离前**不能**当作「还有一块未释放内存」的证据。

**口径纪律**：
- × 自报口径（`residentBytes()` 的 **8.48 MB / 88 B/ev**）与真 heap **不可混比**；`278.9 B/ev` 是**合成数据**的真 heap，也不能外推到真实会话。
- × 合成数据结论不可外推：旧文档「窗口化省内存 **26.4 MB / 100k**」来自 payload 均匀且小的合成数据；真实会话首屏峰值是 **574.82 MB**。
- √ 引用任何内存数字必须带口径（生产首屏峰值 / 扣 memo 后 / 容器残余 / 表示层隔离臂 / 自报口径）。
- √ **诚实限定**：真实会话里 payload 集中在上文窗口/保留集（`keep` 仅占前缀 **1.48%**、最长连续 run **10 条**），所以窗口化在真实大会话上省的主要是**打开速度**（**11 ms vs 80 ms**），**不是内存**。

### 7.8 D-11：剩下那 ~5 s 的全量 decode —— 七条想绕开它的路线已全部证否

**定案**：宿主 `Session.create`（clone+freeze）/ `persistence.open()`（全量 decode）这段成本，
**插件够不到**。不再为「绕开 decode」投入；只做「把已付的成本在内存里摊薄」（= D-12/D-13 的分层）。

**背景**：打开一个 100k 会话约 **13 s**，其中宿主 **94.3%**（`Session.create` 7,337.8 ms + `open` 4,938.7 ms）、
插件 **5.7%**（尾读 497.7 ms + 窗口化 237.8 ms）。`Session.create` 段已由 `fromRestore(shared-frozen)`
压到 create 段 `cost=9 ms`；**剩下的 ~5 s 是 `open` 的全量 decode**（见 `README.md` §5.5）。

**七条被证否的路线**（逐条都是实测，记录于 `CHANGELOG.md` 的「Verified and rejected」表，原文 141–152 行的七行；
这里只搬运结论，**不重测、不改数字**）：

| # | 路线 | 否决理由（实测） |
|---|---|---|
| 1 | 靠写守卫「静默拒批」解释发不出消息 | **生产不可达**：`persistBatch` 是 `isMaterialized ? appendLines : materialize`，`materialize` 带 `rejectExistingLog` → 整份写只在**全新会话首次落盘**发生，那时还没有骨架 |
| 2 | 在 memo 里裁非 surface 事件的 `data` 省内存 | **反而 +5.6 MB**（580.1 → 585.7，两个独立进程）。可裁的 45,786 条 `data` 本来很小；空间在 `message`（24k × 2–5 KB）与 FULL 类型（header 76–83 KB/条），**裁不动**。默认关 |
| 3 | sidecar：存骨架 + 只解尾部，目标 1.27 s | **单趟做不到**：`surface.nodes` 要 fold 完才知道 → 消息正文必须整份留 → sidecar **31.1 MB/session**、反序列化 **2.5 s**。不可行 |
| 4 | 插件自带流式解码器更快 | **慢 1.5–2×**（**7.7 s vs 宿主 5.3 s**）。宿主用私有解码器复用同一 stream handle，公开 API 每帧更贵 |
| 5 | 加大帧以减少 decode 成本 | 帧边界 == 调用频度、读侧也吃得下大帧；但要**写侧批量或离线重写** = **格式决定**，不在插件权限内 |
| 6 | 劫持 load 路径以绕开 decode | **架构上不可能**：`persistence.open()` 自己解完全部（**5,023 ms**），插件只能替换 `handle.read` 的返回值，成本已付 → 接上后 `open` 变 **8,846 ms（慢 63%）**；更糟的是导出走同一 open+read，**11,433 条 `tool/call.arguments` 正文全空（红线破）**。**接线已回退** |
| 7 | 在 compaction 边界把前缀平切 | 不行：`surfaceOp.replace.startSeq` 是**向前穿透的引用链**，切在 94,770 需 84,577，又需 82,418… → 要**引用闭包不动点** |

**共同点**：贵的活都在宿主的 `Session.create` / `persistence.open()` 里，插件的每个入口都在**它之后**；
凡是试图「搬动」而非「消除」工作量的（流式解码、sidecar、加大帧），多出来的那趟 + 公开的逐帧 API
都比宿主的私有快路径更贵。第 6 条不只是慢——它静默清空了 11,433 条工具参数，所以是**回退**而非调参。

**口径提醒**：本节数字来自 `CHANGELOG.md` 上述表与 `README.md` §5.5 的两次实机读数，**不可与
§3 的合成数据、§7.7 D-10 的 heap 数字混比**。

### 7.9 D-12：骨架 / 旁路 / 访问 三层分离

**定案**：事件表示拆成**三层**，任何一层都不许越界做另一层的事。

| 层 | 放什么 | 规则 |
|---|---|---|
| **骨架** | 占位（`type` / `time` / 结构位），**不许含载荷** | 目标 **≤10 B/ev** |
| **旁路** | `content` / `arguments` / `summary` / `id` 表等载荷 | 列存 |
| **访问** | 谁读 `data.xxx` 就物化谁 | surface 闭包 + 尾部窗口 |

**代码落点（以当前树为准）**：`lib/packed-shell.js` 的 `ShellSidecar` 负责骨架与列；
`assertNoPayload`（同文件）是「骨架不许含载荷」的**执行机制**（红线 1）；访问侧由
`materialize` / `materializeFrom` / `shellAt` 按 seq 点查。旁路 LRU 上限 `DEFAULT_SHELL_LRU = 2000`
（`packed-shell.js:830`），尾部真实预算 `WINDOW_SUFFIX_REAL_BUDGET_BYTES = 32 * 1024 * 1024`
（`windowed-log.js:306`）。

**实测（`README.md` §5.6 同轮，不可跨轮混比）**：骨架（旧实现）**130,903,116 B / 1,296.4 B/ev** →
packed 骨架 **0.94 MB / 10.8 B/ev**；`keptFull` **16,209,532 B（5,907 条真身）**；
旁路缓存 **11,777,189 B**（上限 32 MiB）。**10.8 B/ev 是实测值，不是 10 B 目标的达成证明**
（目标是 ≤10 B/ev，实测略超）。

### 7.10 D-13：边界 = min(surfaceManager.nodes)，且前缀/读面两侧口径不对称

**定案**：`boundary = min(session.surfaceManager.nodes 的 seq)`。**`seq >= boundary` 必须随时可取真身；
`seq < boundary` 载荷可丢**。判据**只能**来自 `surfaceManager.nodes`，不许用 `isSurfaceEvent()` 之类形状推断。

**为什么不能用形状推**（实测踩过）：压缩日志**必须**保留 `surfaceOp`（否则 `planSurfaceEvent` 重放直接抛），
所以「有 `surfaceOp`」≠「在最终 surface 里」；用错判据实测把 boundary 算成 **9**，真值 **94,765**。

**代码落点（以当前树为准）**：`lib/shell-contract.js` 的 `shellRegionOf(seq, boundary)` 是唯一口径
（`seq < boundary ? 'prefix' : 'surface'`）；`lib/windowed-log.js` 的 `boundaryOf(session)` 按上述来源取节点，
取不到 surface 时**抛** `SHELL-BOUNDARY-UNKNOWN reason=surface-fold-failed`（不猜）。

**两侧口径不对称（这是本决策的核心约束）**：`prefix` 侧**只许出壳**（`freezeShellData` 遇到
`surface` 区直接抛 `refusing to synthesize shell data`）；`surface` 侧**只许真身**
（`shellAtUncounted` 对 `seq >= boundary` 一律返回 `undefined`）。

**实测**：`c6fe563f` 收敛到 **≈94,765**（该会话**已被 DSH 轮转删除，此数不可复现**，仅作留档）。

---

## 8. 变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-08 | 首次落盘：D-1/D-2/D-3 定案、磁盘回填实测否决、Θ(n) 契约三条源码依据、验收口径（废弃 `B/ev<30`）、分层对照表、未决项 |
| 2026-12-08 | 补记 D-4（fork 快路径）/ D-5（memo 堆高水位兜底阀）/ D-6（provenance 泄漏修复）三项 0.5.8 定案；原 §7「变更记录」顺延为 §8 |
| 2026-12-08 | D-7 补记 0.5.9 修复：`liveGuardHint` 改按 seq 点查闭包，O(n) 扫描消除；记录否决「缓存骨架 seq 表」的四条就地改写方向、等价性对拍（400 例 / 命中 79 / 不一致 0）与修复后实测；Open 里划掉 O(n) 扫描、保留「常数项未拆行」 |
| 2026-12-08 | 补记 D-8（真机验证，第二台 Windows 机器）：宿主镜像逐条 diff=0；插件装载规则（`dsh.profile.bundles` 是硬要求，四种反例全不装载，附 CR-only 日志计数坑）；四套离线回归（92 √ / PASS / 53-53 / 43-44+1 n/a）；冷开 A/B 中位 11 ms vs 80 ms = 7.3×（附三条打折项）；`session/disposed` 抵达插件 fiber；宿主 live append ≈780× 放大已排除插件；两条可复用宿主机制（裸建会话不落盘 / CDP 拿不到宿主 `ctx`）；三项未验证；一次操作事故与三条永久规则。**明确本轮验证对象是 0.5.8 候选树，不是 0.5.9** |
| 2026-12-08 | 新增 D-9：本批社区 PR 的合并口径 —— **取缺陷清单，不取代码**。#4/#5/#6/#7 全部按缺陷重做、不 cherry-pick（四个 PR 的 base 都是 `82405ec`/0.5.4，`main` 领先 8 个提交）；PR #4 **部分合入**（8 条 7 迁移 1 丢弃：丢弃自有 Symbol 键方案与自带注册表结构，保留主树 `MARKERS` 统一表 + `globalThis` WeakSet 标记）；**有意偏离** PR #4，把 `PATCHED` 从布尔改为 `{ persistence, sessionsRoot }`（探针 R7 复现 `throws → empty-body`；`probe-persistence` 回到 44/44；单挂载生产未咬到，属防御性正确性修复，不是生产回归）；**拒绝**删除 `refreshIfGrown()`（0.5.5 线上事故修复，删掉等于回退） |
| 2026-12-14 | 补记 **D-11**（剩下 ~5 s 全量 decode 的七条绕开路线全部证否，逐条结论搬自 `CHANGELOG.md`「Verified and rejected」表，未重测）/ **D-12**（骨架·旁路·访问三层分离，骨架目标 ≤10 B/ev，实测 packed 10.8 B/ev 为略超而非达标）/ **D-13**（边界 = `min(surfaceManager.nodes)`，唯一口径 `shellRegionOf`，前缀侧只许壳、surface 侧只许真身，两侧不对称）。**补记原因**：`README.md` §5.5（:413）与 §5.6（:433）已引用 D-11/D-12/D-13，而本文件此前 0 命中（S-12 文档缺口） |
| 2026-12-08 | 新增 D-10：内存收益按实测口径定案 —— **列存维持默认关闭**（真实会话 `c6fe563f`：生产首屏峰值 574.82 → 538.06 MB，只省 **6.4%**；扣掉两臂共享的 ~519 MB `coldLogMemo` 图后 ≈56 → ≈19 MB（**≈3×**）；放掉容器后残余 22.24 → 11.02 MB；表示层隔离臂 65.64 → 9.19 MB 为 **7.14×**）；确定性理由改为**瞬态峰值**（`dsh-session-title:288` 每次 open 调 `snapshotEvents()`，列存走 `compactSnapshot()` 瞬时物化 10 万条冻结数组，GB 级但可回收、非常驻）；记录 `564.09 / 527.43` 那轮读数因未剥离解码图而误判「列存被稀释」的方法论教训，以及「自报口径与真 heap 不可混比、合成数据不可外推」的口径纪律。**列存释放语义经核查与窗口化路径等价、`eventsSnapshot` 一直是 `undefined`、无需修（核查结论，非修复；此前「还有内存未释放」的读数系探针自身诊断局部量造成的测量假象，已排除）** |
