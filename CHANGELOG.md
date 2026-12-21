# Changelog

## 0.6.1 (2026-12-21)

**发布树**：main `08d8342`（区间 `v0.6.0`（`1474274`）→ `08d8342`）。本节只记 0.6.1 的发布级变化与证据边界；旧版本叙述不改。

**证据等级（严格区分，本版沿用 0.6.0 的定义）**：
- **真机已验证** = 真实 DSH 桌面进程 + 真实会话副本上的结果；
- **宿主模块离线验证** = 在 Node 进程里加载拆包后的宿主模块 + 真实 Session/SessionData/数据结构，但不是 DSH 桌面进程；
- **离线 probe 通过** = 本仓库探针全绿，**不构成真机验收**；
- **未验证** = 没有对应证据。

### 主要变化

| # | 变化 | 证据等级 |
|---|---|---|
| 1 | **写链看门狗误杀修复**：写盘 I/O 已完成、但结果投递被同轮的长同步工作推迟时，5 s 看门狗会在定时器回调里直接 invalidate 并拒绝后续写。现在在 `work` 上挂 `workSettlement`（then 同步记录 fulfilled/rejected），看门狗到点后先经 `setImmediate` 让出一轮再判，并给 `WRITE_CHAIN_SETTLE_TURNS`（16）轮预算；**已结算 ⇒ 不 invalidate、不 reject**，只记 `writeChainStaleSettleForgiven` + 一条 diag。5 s 阈值未改，真挂死仍 fail-closed。 | 离线 probe 通过（`probe-writechain-syncblock` 旧码红/新码绿；`probe-readsession-syncblock` 佐证根因）；0.6.1 当前树**未**做完整真机回归 |
| 2 | **宽恕计数接线与边界竞态**：`writeChainStaleSettleForgiven` 的初始 stats / 周期汇总行 / 窗口 reset / 汇总触发条件四处补全（原先只在触发点懒初始化 → 外部读到 `undefined`、汇总行不输出、跨窗口累积、只发生宽恕的窗口整窗静默）。另修 `raceClosed` 判据：只在 `Promise.race` 收口处（try/finally）置位，`decide` 入口先判它让路，避免写恰在 5 s 边界结算时多计宽恕、多打码；**不**挂在 `settledWork.then` 上（那会误拦 race 尚未返回时本该计数的真 stale-settle）。 | 离线 probe 通过（`probe-writechain-syncblock` C 组、`probe-stale-settle-race` A/B/C/D） |
| 3 | **`readSession` body repair 分帧让出事件循环**：shell 回填原先在一次调用里同步跑完所有区间读与逐事件装配，实测单次 `readSession` 被拉到约 5.6 s，期间事件循环完全停摆（这是上条误杀的直接成因）。现在每一次全长遍历都分帧、帧间 `setImmediate` 让出（分块 2000 条/块、逐事件阶段 256 条/帧），实测最差定时器延迟从「整段无 tick」降到约 15 ms 量级。契约不变：读顺序 / 读面 / 区间规划 / 候选集合 / 装配结果均不变，未新增全前缀读或顺序扫；`readSession` 本来就是 async。 | 离线 probe 通过（`probe-readsession-yield` 旧码 ticks=0 红 → 新码全绿，含与真实写重叠的端到端组） |
| 4 | **`canarySessionIds` 单会话灰度**：新增配置键。**缺省 / 空数组 / 非法值 = 不限制**（所有会话都允许尝试优化通道，行为与 0.6.0 一致；`WINDOW-ARMED` 行在未配时逐字节不变）。非空时**只有命中的会话**才允许尝试 window / packed / compact，其余会话在三个入口都被拒、走原始完整读路径，`session.log` 原样、读面数据逐条不变。匹配：完整 id 精确相等，仅以 `*` 结尾的项按前缀（半截前缀仍按精确）。拒绝一次性记账（`stats.canaryDenied`、`SFP-CANARY-DENY`、原因码 `canary-not-allowlisted`）。 | 离线 probe 通过（`probe-canary-sessions`：legacy 形状 + **真 `ArraySessionData` + 真 `SessionStore.prepare` 的 0.3.0 形状**，window/packed/compact 单开与全开 × allowed/denied） |
| 5 | **灰度在 0.3.0 SessionData 路径上的闸门修复（P0）**：窗口化预检 `windowPrecheck030` 原先没有查灰度，`tryWindow` 自身也不判灰度——被拒会话在 `__sfpShape==='sessionData'`、`enabled:true` 时照样窗口化。现在预检条件显式并入灰度判定，并在 `tryWindow` 入口再加一道兜底（放在 `windowChecked` 计数之前，未来任何调用点都绕不过）。同时修预检的**重复拒绝记账**（P2）：预检改用无副作用纯匹配（不接受临时对象参与去重），计数/日志只在针对真实 session 的正式判定里做 —— 一次 prepare 恰一次拒绝、一行码、一条原因码。 | 离线 probe 通过（先红 10 条 → 修后全绿 110；denied：`applied=none`、骨架 0、无窗口状态、数据逐条一致、`canaryDenied=1`、码 1 行） |
| 6 | **issue #19：合法空载荷 ptc 新事件不再被写守卫误杀**：`emptyPtcContent` 保持**严格 `trim()` 口径**——空串 / `\r\n` / 纯空白的 text 块仍算「被清空」，落在**旧 seq 复制件**上时照样进强档回盘、拿不到真身就拒整批（已入盘的无标记空白壳**绝不会**被当成真身放过）。放行只针对**新事件**：当强档命中的唯一证据是「形状」（进程内标记 / 合成 id / 活骨架 / 列存前缀占位都不存在，即 `isShapeOnlyRepair`）时，该事件与**尾部弱档**事件一样交给 beyond-tail 判定——宿主 ptc 的合法空输出（`''` / 空白 / 空数组）本来就不在盘上，可证明「盘上没有更早的真身」才 `SFP-WRITE-NEW-EVENT-ALLOWED` 放行；hole / 索引截断 / 读失败一律仍 fail-closed 拒整批。**已入盘的空白 ptc 壳仍然按键强判**。 | 离线 probe 通过（`probe-writeguard-issue19`） |
| 7 | **issue #20 / provenance：父会话身份用「boundary + 多点继承前缀证明」确定，不再靠采样/长度猜**：候选必须先过 boundary（seq/type/time，结构事件按 `data` 深比而非 `hasRealPayload`，且必须是非骨架/非瘦身/非最小化真身），**再逐个与 seed 的完整继承前缀逐 seq 比较**（磁盘真身优先，磁盘该 seq 缺失/骨架/壳时才用 live 的可比真身补充；索引不对齐的够长数组不能当前缀）。**单候选与多候选走同一套完整前缀证明**：`matching` 唯一 ⇒ 直接采用；多个候选**逐条前缀全同** ⇒ 视为等价，确定性取「最长活日志」并计 `inheritedSourceAmbiguous`（不因歧义让整条 fork 失败）；只有「无 matching 且存在不可比」或「前缀不一致」才 fail-closed 拒建。冷开的**自包含**子会话（自身文件已有完整前缀）不再要求活父来源；**self-complete 冷子**允许合法自来源、`ledger-self` 只在非 self-complete 时拒绝。新增计数 `inheritedSourceByParentFile / inheritedSourceAmbiguous / inheritedSourceUnknown`。 | 离线/宿主模块离线 e2e 通过（`probe-issue20-e2e` A/B 先红后绿含活诱饵场景、`probe-ledger-self-e2e`、`probe-provenance2-e2e`、`probe-byseq-session`）；**不是**真机进程 |
| 8 | **写守卫跨会话 by-seq 来源回退移除**：按 seq 指向其它会话的兜底来源不再被采用（会跨会话误判真身），改为 fail-closed。 | 离线 probe 通过（`probe-byseq-session`） |

### 0.6.1 验证边界（必须一起读）

- 本发布树**没有在真实 DSH 桌面进程内运行过**，也没有做过整体真机回归。可用证据只有：离线 `test.mjs`（全通过、跳过 2 项）与各 probe；以及部分用例在**宿主模块离线进程**（拆包宿主模块 + 真实 Session/SessionData/真实数据结构）里的 e2e，两者都**不等于**真机验收。
- **真实 DSH 崩溃 / 强杀后的重复尾部场景，未隔离复现，也就未据此证明修复有效**。写链看门狗的修复证据是「合成的同步阻塞 + 真实写链」探针，不能外推成「线上那次事故已确认归零」。
- 写链看门狗 / 宽恕计数 / `readSession` 分帧三处的阈值与时序行为只在 Node 进程里量过；真实桌面进程的 GC、宿主调度与 I/O 时序可能不同。
- `canarySessionIds` 的默认值（不配置 = 不限制）在真实进程里未回归；它**没有**被写入任何随包发布的配置，用户当前运行环境也**未**启用灰度（单会话测列存仍需自行把 `windowEnabled` 置 false）。
- 0.3.0 `SessionData` 形状的灰度闸门有探针覆盖（真 `ArraySessionData` + 真 `SessionStore.prepare`），但仍是 Node 进程内的构造，不是桌面进程的真实会话打开路径。

### 已知残余（不要当成已修）

- **重复尾部/崩溃场景**：无隔离复现证据；处理仍是「写链 fail-closed + 宽恕计数约占位」，不是根因消除。
- **列存单会话灰度未配置**：`canarySessionIds` 是提供的开关而非默认策略；默认仍是所有会话都参与优化。0.3.0 下 window 优先于 compact，想在**单个会话**上观察列存，仍需 `windowEnabled:false` 并自行维护名单。
- **等价候选判定**：「多个等价父候选」现在确定性取最长活日志，这是可解释的折中，不是唯一真父证明；跨进程/轮转后的历史样本仍可能不可比。
- **`readSession` 分帧的粒度是常量**（每帧 256/2000 条），超大单条事件或极慢宿主回调下仍可能超过帧预算；未做单帧耗时上限自适应。
- **0.6.0 遗留缺口未在 0.6.1 内闭合**：表外类型空正文经由写守卫 fail-closed 兜底、`compact-container` accessor 描述符读取、容器无洞/no-op 取舍等，与 0.6.0 已知残余一致，本版未改。

### 回归

- `node --check`（`index.js` / `lib/*.js` 相关改动文件）通过；`test.mjs` 全部通过（跳过 2 项）。
- 探针：`probe-writechain-syncblock`、`probe-stale-settle-race`、`probe-readsession-yield`、`probe-canary-sessions`、`probe-writeguard-issue19`、`probe-issue20(-e2e)`、`probe-ledger-self-e2e`、`probe-provenance2-e2e`、`probe-byseq-session` 全 PASS（细节见各探针自身输出）。
## 0.6.0 (2026-12-18)

**发布树**：main `2668e5b`。本节只记 v0.5.9 以来的发布级变化与证据边界；旧版本历史不改。

**证据等级（严格区分）**：
- **真机已验证** = 真实 DSH 桌面进程 + 真实会话副本上的结果；
- **宿主模块离线验证** = 在 Node 进程里加载拆包后的 rc3 宿主模块 + 真实 jsonl 后端/真实 Session 数据，但不是 DSH 桌面进程；
- **离线 probe 通过** = 本仓库探针全绿，不构成真机验收；
- **未验证** = 没有对应证据。

### 主要变化

| # | 变化 | 证据等级 |
|---|---|---|
| 1 | **0.3.0-rc.1 适配**：Session 入口三探、`fromData` 适配、`prepare` 形状、宿主符号 `asar-require`、`readEvents`(async) 接入、`hostSymbols` 注入。 | 历史真机已验证（0.3.0 适配段：`865267e` … `2090738`）；0.6.0 当前树未重新真机验证 |
| 2 | **columnar compact 默认开**（2026-12-17 用户定案）：`compactEnabled:true` 默认；`compactEnabled:false` 或 `DSH_FIRSTPAINT_COMPACT=0` 可关闭（env 只有精确 `'1'` 才显式开，false 优先）。 | 离线 probe 通过；0.6.0 未在真实 DSH 进程验证 |
| 3 | **读路径最小交付/红线**：删除块读、20k 次正文读消除、P0 `scanDetail` TDZ / `readEventsV030` / empty-content 三态、`PAYLOAD_SURFACE_UNKNOWN` fail-closed 方向、history-cap / surface-body 按需回盘。 | 部分历史真机已验证（三条 P0 归零、`prepareNodeBodyReads=0`）；0.6.0 当前树未重新真机验证 |
| 4 | **容器/就地切换/seq/状态机**：`compact-container` canonical 索引、length/隐藏区间、`push/setLength`、原子 `shift/unshift/splice/fill/copyWithin/sort/reverse` 与 `seq=下标` 重绑、P0 in-place 真身来源 `INPLACE_ORIGINAL_SEQ`/`INPLACE_NEEDS_REAL`、`refreshBoundary`/`rebasePrefix` 与截断拒绝/补满后 settle。 | 宿主模块离线验证 + 离线 probe 通过；不是 DSH 桌面进程 |
| 5 | **P0 写盘真身解析**：in-place target 的裸列存有损事件按 originalSeq 解析；真实 rc3 `SessionData`/`SessionStore.prepare` fixture；真实 jsonl backend + 真 `installWriteGuard` 往返；补不到真身整批拒绝。 | 宿主模块离线验证（真实后端，仅 Node 进程）；0.6.0 未在真实 DSH 进程验证 |
| 6 | **标题 provider**：title-minimal 只收集 `user/message` + `session/title`；ALS 作用域过滤 provider 视图，避免并发/await 串扰；title-fast 生命周期修复。 | 离线 probe 通过；`collectSessionTitleMessages` 在 rc3 未导出，未做真实函数级对拍 |
| 7 | **token guard / HMR / 缓存**：tokenUsage 列共享编码；HMR 双装/原型补丁恢复；memo 字节预算、真 LRU、超大会话跳过；query-fast repair memo 生命周期与 stop 释放。 | 离线 probe 通过；0.6.0 未重新真机验证 |
| 8 | **write guard / torn-tail / cache**：写守卫分层与 O(1) 前缀判据、torn-tail 边界处理、cache 失效/上限/回退、range-reader 负缓存修正。 | 离线 probe 通过；部分历史真机已验证（empty-content 拒写归零）；0.6.0 当前树未重新真机验证 |

### 0.6.0 验证边界（必须一起读）

- 本发布树**没有在真实 DSH 桌面进程内运行过**。目前可用的证据是：离线 `test.mjs` / probe、以及“宿主模块离线进程”（rc3 拆包模块 + 真实 jsonl 后端/真实 SessionData），两者都不等于真机验收。
- **`.107` 真机验证只覆盖到历史 0.3.0-rc.1 适配段**（README A 表；对应早期 `865267e` … `2090738` 与 0.5.8 候选树），**不覆盖** `0.6.0` 当前树 `2668e5b`。
- 真实 DSH 进程内未验证的项包括：columnar compact 默认开的生产路径、in-place 切换后的真实 session.log/surfaceManager 联动、真实 write guard 全链路、title provider 并发、token guard/HMR 双装。
- 真实会话 contract 探针使用本机会话 `0241cfa5`：核心 `73` 项中 **71 OK / 2 SKIP**；SKIP 是 rc3 缺少 `foldRequestHeader` 与 `SessionProjectionRegistry.restore` 对照，不是通过。
- 107/.107 的历史真机数字仍按 README A 表与 `DECISIONS.md` 留档；本发布不把旧数字扩写成 0.6.0 结论。

### 已知残余（不要当成已修）

- **`PAYLOAD_SURFACE_UNKNOWN` 表外类型空正文缺口**：surface 判定表外的类型仍可能在列存物化后交出空正文；当前策略是已知类型 fail-closed，表外类型尚未闭合。真实写盘前必须依赖写守卫/真身解析，不能把空正文当真身。
- **descriptor/value 语义**：`compact-container` 索引描述符使用 accessor（`get()` 惰性取值），`Object.getOwnPropertyDescriptor(c,0).value` 仍是 `undefined`；直接读 `.value` 的复制工具会拿不到事件，需走 `get()`/spread/显式读取。
- **readonly / no-op / no-hole 取舍**：容器拒绝稀疏写、长度扩长、canonical 索引 delete 为安全 no-op（数据保留），`shift/splice` 等就地方法会重绑 `seq` 或整体切 target；这些与原生数组语义有差异，属于无洞/seq=下标契约的有意取舍。
- **未在真实 DSH 进程内验证**：本发布不能被引用为“0.6.0 真机通过”；真实加载后仍需按 README 的 A/B/C 分级重新取证。
- **历史样本失效**：`c6fe563f` 已被 DSH 轮转删除，旧首屏/内存数字仅作留档，不是 0.6.0 基线。

## 2026-12-14（0.3.0-rc.1 适配与性能处理，本地主线，未发布）

**Not released.** `package.json` 仍是 `0.5.9`。本节只记「改了什么 + 证据等级」。

**证据等级（严格区分，不可互换）**：
- **真机已验证** = 真实 0.3.0 桌面版进程 + 真实会话副本上跑出来的结果；
- **已改未验** = 代码改了、五方静态审查 0，但**没有**真机证据；
- **未验证** = 至今没有一次真机通过。

本节覆盖 `7dd024f` … `542d98a`（约 80 个提交）。只列关键项，**不逐条穷举**。

| # | commit(s) | 改了什么 | 证据等级 |
|---|---|---|---|
| 1 | `7dd024f` | 十路并行修复合并：窗口边界、信封标记 `__sfpShell` 全量撤销、写守卫分层、`tail-read`、`prefetch` 键、`history-cap`、`title-fast`、`fast-load` 栅栏、`query-fast` 归账、`slim` 指纹 | **已改未验** |
| 2 | `3576a0d` `202e69d` | 码表 `diag-codes` 重生成（730 → **791 槽位**，`--check PASS`（2026-12-14 重建）） | **已改未验**（`--check` 是静态校验，非真机） |
| 3 | `8deac74` `a29db7b` | `headerOnly` 两段式/三条件闸门（signature/栈帧/白名单），无已证调用方时恒 `full`；冷路径 `stat → coldLogMemo` 复用（零解码） | **已改未验** |
| 4 | `9374242` | 读面无载荷事件（`command/run.args=""`）取不到时按原样放行；**有载荷仍 fail-closed** | **已改未验**（注释引 `session-<redacted>`，本轮未复测） |
| 5 | `e10bafe` | 写盘/fork：父文件探测兜底 + `degrade` 逐 seq 判 | **已改未验**（提交标题自述未真机验证） |
| 6 | `db97127` `aafa0b7` `be4757b` | **性能回滚**：EXTEND 前段复用恢复、slim 指纹表删除、title-fast O(prefix) 扫描删除、W6 尾区间回盘删除；`fast-load` 删抓栈归因与 headerOnly 死闸门、`refreshWindowState` 挪到写钩子、删全量 freeze/slice 拷贝 | **已改未验** |
| 7 | `79dede1` `2536f89` `15cbbbc` `d393a6d` `e0a8730` `4f51e8a` `c324589` `90a0192` `32125c8` `0c7b47f` | **视图化**：惰性事件视图原语（类数组视图/壳视图/区间物化/非枚举 `toJSON`）、tail 视图化、写穿覆盖层、`packed-shell` 接受类数组 tail、`snapshotEvents` 全范围惰性视图 | **已改未验** |
| 8 | `fc1759d` `2d1f186` `c892526` `563a91f` `5ef1995` `7fecbc2` `5ce3aab` `53449ad` `4c82fa4` | **分配清理**：历史页只读缺失 run、`frame-split` 生成器化、`compact-container` 分窗、`memo-budget`/`tail-read` 删整表数组、`fast-load`/`query-fast` 去整份复制、`profile` 不再全量 copy | **已改未验** |
| 9 | `0d4cac1` | **删除块读**：`PACKED_FETCH_BLOCK` 整块读去掉，`fetchOne` 只 `rangeRead(seq, seq+1)` + 单点 LRU64；`blockReads` 无自增点 | **真机已验证**：`blockReads=0` √ |
| 10 | `4b61195` | **20k 次正文读消除**：节点断言与 need 扫描改用元数据（不取事件体）；`surface-body` 按严格连续 run(gap=0) 只读被请求 seq | **真机已验证**：`prepareNodeBodyReads=0` √ |
| 11 | `79ce3ef` `05a5b32` `4118473` | **三条 P0**：`scanDetail` TDZ（`RANGE-ERROR` 根因）、`readEventsV030` 提升为外层 `let`、empty-content 去以偏概全（改 `payloadSurfaceOf` 三态，仅合法空放行） | **真机已验证**（三轮累计）：`SFP-PACKED-FAILED-NO-FALLBACK=0`、`RANGE-ERROR=0`、`WRITEGUARD-REJECT empty-content=0` √ |
| 12 | `542d98a` | **计数口径**：16 个新增计数补入 WINDOW 周期清零块（统一 delta），修 `sparseReqs=8540` 与 `packedFetchBlocks=0` 同框矛盾。**`sparseReqs=8540` 本身是历史累计口径读数（清零块漏归零所致），不是当前 delta** | **已改未验**（真机尚未复测 delta 是否一致） |
| 13 | `865267e` `1677196` `78c6b5f` `0ce42bc` `7b06138` `e907934` `83907d9` `2090738` | **0.3.0 适配**：应用适配层补丁 01-06（Session 入口三探、`fromData` 适配、prepare 形状、宿主符号 `asar-require`）、`readEvents`(async) 包进同一出口、`hostSymbols` 发布 + `resolveFoldSurface` 注入 | **真机已验证**：`SFP-HOSTSYM-SOURCE=asar-require` √、`readEvents` 已接入 √、`fromData` 通道已落地（`WINDOW-FAST-RESTORE-ARMED` 可见）√ |
| 14 | `9d9e737` `c324589` `90a0192` `01f2c00` `444b9e5` `0c7b47f` `1fab636` | 三态判据收口（`unknown` 不冒充空载荷）、出口按消费者分级、`boundary` 只在长度变化时重算、`A1-A8` 批量修复 | **已改未验** |
| 15 | `ed8ead7` `3d5751c` `dd3c138` | `S-06` `time-zero` 收口：契约确认 `time:0` 合法，新增 `isValidEventTime` 单一判据；`R-3` 完整类型归类（64=空24+载荷35+unknown6，unaccounted=0） | **已改未验** |
| 16 | `a9db884` `da1d484` `0cc9014` `0806128` `2630cc4` `1284fa7` `4ea2960` `a917c04` `984ba53` `2f06c23` `dcc6532` `40f9cdd` `216113a` `f374274` `584c162` `76087af` `579dd20` `c4378e5` `774e8ba` `423c725` `44827de` `3d5751c` `2090738` | 写守卫 W6/W12/W10/W15 + 契约 C-01/C-02/C-06/R-3；其余分配/缓存/诊断细化（`list-artifacts-cache` 改 12 标量 digest、`vendor` 冷日志双上限、`compact-log` 分块测量、`seq-view` 增补等） | **已改未验** |

### 本轮仍未验证的功能（**不得**当作已通过）

| 项 | 状态 |
|---|---|
| **B 发消息** | **未验证** —— 至今没有一次真机通过 |
| **C fork** | **未验证** —— 至今没有一次真机通过 |
| **D 切模型** | **未验证** —— 至今没有一次真机通过 |
| 内存 / 性能双宿主对比 | **未测**（用户要求不跑 24 次进程启动） |

B/C/D 的自动化驱动被宿主鉴权链阻断（HTTP/WS 需配对客户端，`headless` 需真实 provider 凭据），已转人工取证。

### 真机读数（原样记录，不扩写）

- 冷开 57 MB 会话：`PROFILE-OPEN open=2079ms decode=2079ms io+verify=0ms` √
- 热开第二轮：`HIT … total=56ms`、`firstpaint=58ms` —— ⚠ **单次观测，未稳定复现**（第三轮未命中，走整份解码 `2079ms`）。**不得当作稳定收益**。

### 关于旧样本

`c6fe563f`（100,975 事件 / 259.52 MB JSON）**已被 DSH 轮转删除，不可复现**；
所有以它为分母/分子的历史数字（574.82 MB、`boundary ≈ 94,765` 等）仅作留档，**不是当前基线**。

## 2026-12-14（第二轮审计修复，未发布）

**Not released.** 承接上一节（覆盖到 `542d98a`），本节补记其后的审计修复。
证据等级沿用上一节定义（**真机已验证 / 已改未验 / 未验证**）。

| # | commit | 改了什么 | 证据等级 |
|---|---|---|---|
| 1 | `c2534b8` | 补回 `readEventsV030` 外层 `let`（0.2.2 形态不再 `ReferenceError`）；**删除死计数** `blockReads` / `sparseRunsCoalesced` | **已改未验** |
| 2 | `0816f60` | `surface-body` 补回 `lo`/`hi`/`slices` 与 `hit === undefined` 判空（issue #13 第 1 条） | **已改未验** |
| 3 | `4118473` `19eb41b` | empty-content 三态判定；`repair` skipped 死分支；空 `user/message` 拒写 | **已改未验** |
| 4 | `5af7eb1` | `profile` 默认配置下 read 也采样调用方（8 帧上限）+ `route=`/`reason=` 标注 | **已改未验** |
| 5 | `ee71823` | `test.mjs` memo 夹具同步视图 API（`远端测试机` 上 105 通过 / 0 失败 / 跳过 1） | **已改未验**（探针结果，非真机） |
| 6 | `9a4ad7a` | #14 第 1 条：`source-self-shelled` 八条件放行 | **已改未验** |
| 7 | `94f8e1c` | 甲：0.3.0 packed 接管前窗口 precheck（fail-open + `windowSkippedBy`） | **已改未验** |
| 8 | `9f114ad` | #14 第 2 条：失败收据终态拒写并透传 `reason`/`seqs` | **已改未验** |
| 9 | `02ea161` | #15 第 3 条：`inheritedEventCount` 透传 | **已改未验** |
| 10 | `615928f` | #15 第 1/2 条：放行判据只看**显式骨架标记**；元数据空读精确相等；复现三条 `ok:true`、空块 `reads=1` | **已改未验** |
| 11 | `363691f` | 审计 #3/#5：共享 `normalizeSliceBounds`、`resize` 夹紧 `baseLen`、**删除** `allowShellViolations` | **已改未验** |
| 12 | `a5a33b5` | 审计 #2/#4：`title-fast` 类数组判定；memo tail 入账 + 失配先淘汰 | **已改未验** |
| 13 | `9906869` | 审计 #1/#7：`worthEvicting` R2 语义、拆日志闩锁、`emptyMessage` 口径 | **已改未验** |
| 14 | `459d571` | 码表 `--write` 重建 **791 槽位**（audit 后码表归零）+ `--refresh-codes` 27 枚；`--check PASS` | **已改未验**（`--check` 是静态校验，非真机） |

**注**：
- 本节 14 条**全部**是「已改未验」——审计修复尚无真机复测；上一节 A 段的真机结论（三条 P0 归零、
  `prepareNodeBodyReads=0` 等）**保持不变**，不被本节取代。
- `blockReads` 与 `allowShellViolations` 两个计数/开关已在 `c2534b8` / `363691f` **删除**；
  早前文档里对它们的表述一律按「已删除」读。

## Unreleased (2026-12-08)

**Not released, and deliberately not versioned yet.** `package.json` still says `0.5.9`;
whether this batch becomes `0.5.10` is undecided, so the heading above intentionally
carries no version number. Every number below was measured on this tree.

**In this batch:** the four open community PRs **#4 #5 #6 #7** landed as **re-derived
fixes, not as cherry-picks** (all four are based on `82405ec`/0.5.4 while `main` is eight
commits ahead), the history-page body overwrite (**BUG-1**) was fixed, and the
`tokenUsage.totals` residual closed to **zero**.

### In this batch — one line per change

| Item | What landed | Key measurement |
|---|---|---|
| **#5** | `fast-load` **throws** `closers-unavailable` and falls back to the original implementation instead of silently using `tail = []`; `stats.coldHit` joins the 60 s reset; `query-fast` actually assigns `PATCHED`, so HMR can now remove the `sessionTimer`; the list-cache expiry test is `seenGeneration >= cachedGeneration` (it used to compare strictly against itself, so `cachedAt` never refreshed and every `list()` fell through) | not re-measured in this batch |
| **#6** | `range-reader` writes **positive entries only** (a miss is no longer cached permanently), clears `pathCache` on migration, resolves `DSH_HOME` lazily; `tail-read` accepts a tail window when the file carries a torn tail; `frame-split` passes the resolved `limit` instead of the hard-coded `500`; `index.js`'s two `createRangeReader` call sites collapse into the one reused `bodyRangeReader` | the two call sites each built their own instance, contradicting the "same `rangeReader` … (shared frame-index cache)" claim made in the 0.5.4 `lib/history-cap.js` + `index.js` section; not re-measured in this batch |
| **#7** | `catalog-fast` stops short-circuiting live sessions and resets its 60 s counters; `profile`'s uninstall restores **only its own layer** (`installed` records `timed`, the predicate is `!== timed`); `memo-budget` gains a read-only `reconcile()` | `reconcile()` exists because the host's `persistBatch` / `persistHeader` / `truncateTornTail` delete `coldLogMemo` entries directly, bypassing memoize, so the ledger drifted high; not re-measured in this batch |
| **#4** | **7 of its 8 items migrated, 1 discarded** — `slim-memo` closes the body-refill loop, `history-cap` no longer needs an active `Session` for cold sessions and subagents, plus the `surface-body` / `surface-body-patch` / `slim-memo` items. Its own registry scheme was **discarded**: `main`'s unified `MARKERS` table is strictly stronger, and the `globalThis` WeakSet marking stays as it is (no own Symbol key anywhere) | not re-measured in this batch; rationale in `DECISIONS.md` D-9 |
| **BUG-1** | `lib/history-cap.js`: `stripStreams(page.records)` → `stripStreams(result.records)`, `{ ...page }` → `{ ...result }`, and the `result = page` in the catch is gone — an upward-scroll page that crossed a window boundary had its refilled bodies overwritten with the empty ones | real fixture, 16,402 events, 14,247 skeletons after windowing, 664 events on the boundary page: **skeletons 618 → 0**, **blank assistant bodies 1 → 0**, **body characters 130 → 260** (= the disk), **byte-identical to disk 657/664 → 664/664**, **97 → 62 ms** |
| **tokenUsage** | `lib/compact-log.js` gains `attemptUsageColumns`, sharing one `encodeUsageColumns(rows)` pure function with `assistant/message`; `withUsage(data, usage, type)` takes the event type, and both `_build` and `expectedMaterializedData` call **only** that function, so the probe oracle follows automatically | **all six buckets equal**: `6e78a916` uncachedInput **56,326,732** / output **6,609,273** / cacheRead **4,959,487,104**; `2f6ffdc8` **111,884,971** / **6,480,772** / **2,377,247,648**; per-event increment mismatches **3/2 → 0**; cost **+0.040 B/ev** against a 0.2 B/ev budget (five times under); residency unchanged at **8.48 MB / 88.0 B/ev** |

### Regression guards

`test.mjs` goes from **92** to **141** assertions (1,559 lines / 75,117 B) by merging the
three suites that came with the PRs — #6 (+7), #7 (+10), #4 (+32) — and renumbering them
1–20: **141 √ / 0 ×**. The new cases cover the `range-reader` negative cache,
`frame-split`'s `limit`, `tail-read`'s torn tail, `catalog-fast` on a live session,
`profile`'s uninstall, marker inheritance, `write-guard` not double-wrapping, the
history-page body refill, and the `follow` first screen.

### One deviation from PR #4, on purpose

PR #4 assigned `proto[PATCHED] = true`. `persistBatch` is a class method shared by every
persistence instance, while that flag was stored on the prototype. With a boolean, **any
additional instance in the same process** (several session roots, or a fresh instance
after a profile hot reload) would take the "already patched" early return and never get a
working guard — reproduced as `probe-persistence` R7 going from `throws` to `empty-body`,
i.e. an empty body silently persisted, twice. The flag now stores
`{ persistence, sessionsRoot }`, so only a repeat install of the *same* instance plus the
*same* root is treated as the hot-reload duplicate, while a different instance really
installs. Measured: a second install on the same instance does not double-wrap, a
different instance really re-installs, uninstalling the outer layer leaves the inner one
in place, the final state is fully restored, and `probe-persistence` is back to
**44/44**. **Note: a single-mount production profile creates one instance, so the boolean
did not bite in normal operation — this is a defensive correctness fix for a design
fragility the probe environment exposed, not a production regression.**

### Verification status

| Check | Result |
|---|---|
| `node --expose-gc --max-old-space-size=2048 test.mjs` | **141 √ / 0 ×** |
| `probe-persistence` | **44/44** paths consistent, exit 0 |
| `probe-compact-contract c6fe563f` | **73/73**, §A host core **68** green, §B diagnostics **5** green, **exit 0** |
| `probe-compact-log` | **PASS 46** |
| compact-log residency ratchet (`probe-compact-log`) | **8.48 MB / 88.0 B/ev**, ceiling 9.75 MB √ |

**Not re-run in this batch:** `probe-validators`, `probe-fast-restore`,
`probe-live-append`, `probe-e2e` — the 0.5.9 rows below stand for the tree they were run
on, not for this one.

**Real-machine status, stated as it is:** the full columnar run on a real machine is in
progress; this file does not presume its conclusion.

### Memory, measured honestly

Every **memory gain** this project published before this batch came from **synthetic sessions**.
On the real session `c6fe563f` (100,975 events / 259.52 MB JSON), read off the **real heap**:

| Basis | Window skeleton | Columnar | Difference |
|---|---|---|---|
| **Production first-paint peak** (decode memo included) | **574.82 MB** | **538.06 MB** | **−36.72 MB (−6.4%)** |
| Minus the ~519 MB memo graph both arms share | **≈56 MB** | **≈19 MB** | **≈3×** |
| After the container is released too | **22.24 MB** | **11.02 MB** | columnar lower |

- **The ~519 MB is `coldLogMemo`** — the host's decode graph (`COLD_LOG_MEMO_MAX_ENTRIES=2`,
  deleted by `persistBatch` on every write, i.e. a **hand-off cache**), not the representation.
  On the same basis `rangeReader` / `frameIndex` is **0.00 MB** (ruled out), and the
  `Session.seed` copy **does not exist** (releasing it recovers 0.01 MB).
- **Isolated representation arm** — a separate basis, not comparable to the table above:
  skeleton **65.64 MB / 695 B/ev** → columnar **9.19 MB / 97 B/ev**, i.e. **7.14×**.
- √ **Release semantics are equivalent between the two paths** once the probe's own diagnostic
  locals — which pinned the frozen event graph and made the memo look "unreleased" — are
  dropped: `snapshotEvents` short-circuits to `compactSnapshot()` for a columnar session, so
  `eventsSnapshot` stays `undefined`. **Nothing to fix there; this is a check result, not a
  repair.**
- × **"Windowing saves memory" is mostly wrong on real sessions**: the payload sits inside the
  window / keep set (`keep` covers only **1.48%** of the prefix, longest contiguous run
  **10 events**), so what windowing buys on a large real session is **open speed**
  (**11 ms vs 80 ms**), not memory.
- **The columnar log stays off by default, and the reason is a transient peak, not residency.**
  `dsh-session-title:288` calls `snapshotEvents()` on **every open**; for a columnar session that
  goes through `compactSnapshot()`, which **materialises a frozen 100k-event array** for the
  moment. It is collectable and never resident, so it earns no residency credit — but on large
  sessions it is a **GB-scale transient peak**, and DSH already lives near its 4.2 GB heap limit.
  Recorded as `DECISIONS.md` D-10.

**In plain words: the memory gains previously written into this file came from synthetic data
and do not represent real sessions.**

### Opening a large session — what actually got faster

Two real wins landed and were verified on 2026-12-08 (second half).

**1. `Session.create` no longer deep-freezes the seed.** `Session.create` went
**6,964.9 ms → 679.0 ms**, and the win is **not limited to forks — the first session hits it
too**. Mechanism: `Session.fromRestore(…, 'shared-frozen')`, with the create segment logged as
`cost=9ms`:

```
WINDOW-FAST-RESTORE id=c6fe563f events=100975 cost=9ms
```

Before the change the same path logged `WINDOW-FAST-RESTORE-SKIP reason=no-session-class`.
Regression: `probe-fast-restore` **61/61**.

**Basis note — do not compare it with the older figures.** Today's **679.0 ms** is a *different
basis* from the older **91 ms / 162 ms**: 679.0 ms **includes windowing preparation
(`tryWindow`)**, while the create segment itself is `cost=9 ms` (see the
`WINDOW-FAST-RESTORE` log above). The older values stay as they are; none of the three may be
substituted for another.

**2. The window is chosen by surface, not by a fixed 2,000.** The keep set is now
`surface(±1) ∪ floor 300 ∪ active tail 50 ∪ last 2 events ∪ FULL types`. Measured
`keptFull 21,134,983 B → 11,113,957 B` (**−47%**) with `keep 2000 → 300`; all **1,368** surface
seqs are covered and `nodeMissing=0`.

**Round label — `keptFull` has three values in this file, they must not be mixed.** The pair
above (**21,134,983 B → 11,113,957 B**) belongs to the **surface-based window round** and its keep
rule. The packed/shell round below reports a different value (**16,209,532 B / 5,907** real
events). Each number is only valid with its round and its keep rule.

The first screen is unaffected, because it is a **tail range read**, not a window read:
`a84d0598` **154 ms**, `c6fe563f` **306 ms**.

### Verified and rejected

Seven routes were tested today and **do not work**. Each row is the measurement that killed it,
kept so the same idea is not re-funded next month.

| Hypothesis | Verdict (measured) |
|---|---|
| The write guard silently refuses batches, which is why a message cannot be sent | **Unreachable in production.** The host's `persistBatch` is `isMaterialized ? appendLines(incremental) : materialize(whole)`, and `materialize` carries `rejectExistingLog` (reject when the file already exists on disk) → the whole-log write only happens **on the first durable write of a brand-new session**, when there are no skeletons yet |
| Trimming `data` on non-surface events in the memo saves memory | **It costs +5.6 MB** instead (580.1 → 585.7, two independent processes). The 45,786 trimmable `data` entries are already small; the space is in `message` events (24k × 2–5 KB) and FULL types (`header` 76–83 KB per event), which **cannot** be trimmed. Off by default |
| A sidecar (store skeletons + decode only the tail) can reach 1.27 s | **Not in a single pass**: `surface.nodes` is only known after the fold, so message bodies must be kept in full → sidecar **31.1 MB per session**, deserialisation **2.5 s**. Not viable |
| The plugin's own streaming decoder is faster | **1.5–2× slower** (**7.7 s vs the host's 5.3 s**). The host uses a private decoder that reuses one stream handle; the public API is more expensive per frame |
| Larger frames reduce decode cost | Frame boundaries == call frequency, and the read side tolerates big frames; but it needs **write-side batching or an offline rewrite** = a **format decision**, outside the plugin's reach |
| Hijacking the load path avoids decoding | **Architecturally impossible**: the host's `persistence.open()` decodes everything itself (**5,023 ms**); the plugin can only replace the return value of `handle.read`, by which time the cost is already paid → wired up, `open` became **8,846 ms (63% slower)**. Worse, export goes through the same open+read and **all 11,433 `tool/call.arguments` bodies came back empty (red line broken)**. **Wiring reverted** |
| Cut the prefix flat at a compaction boundary | No: `surfaceOp.replace.startSeq` is a **forward-penetrating reference chain** — cutting at 94,770 requires 84,577, which requires 82,418, … so it needs the **reference-closure fixed point** |

The common thread: the expensive work sits inside the host's `Session.create` /
`persistence.open()`, and every plugin-side entry point runs **after** it. Where the plugin tried
to *move* work instead of removing it (streaming decoder, sidecar, larger frames), the extra pass
and the public per-frame API cost more than the host's private fast path. Row 6 is worse than
slow — it silently emptied 11,433 `tool/call.arguments` bodies, so it was reverted, not tuned.

### Two systemic root causes

These two are not bugs in a single file; they are properties of the host contract. Everything
below them was re-derived from them.

**1. The host deep-copies a batch before it calls the write hook**
(`dsh-session-persistence/lib/index.js:219` `snapshotJsonValue`). Every marker based on
**object identity** — `WeakSet`, `Symbol`, an extra array property — **is gone** by the time the
write path sees the object. This cost us **five separate failures in one day**:

| Marker (all identity-based) | Result |
|---|---|
| skeleton marker on the event object | **73,239 → 0** after the copy |
| `shellMinimal` | lost with the copy |
| `shellSourceId` | lost with the copy |
| `isSkeletonEvent` | lost with the copy |
| `surfaceInvariantOf` | lost with the copy |

The conclusion is **not** "find a better marker". It is that **the write path must not depend on
identity at all** — it has to key by `seq`, the only field that survives the copy.

**2. Semantic decisions made from byte counts or event counts break host contracts.** Two
thresholds were tried, and both damaged state **silently** — no throw, no validation error, just a
wrong value reaching the host:

| Threshold tried | What it broke |
|---|---|
| **64 B** | `turn/end.reason` became `{}` → **a failed turn is reported as completed**; `goal/change.goal` became `{}` → the **goal projection reports failure** |
| **128 characters** | a long `cwd` became an empty string; `objective` became empty |

A field's **layer membership** is the only safe criterion: payload may move to a sidecar, but its
*shape* may never be inferred from its size.

### Skeleton/sidecar architecture

The layering finally agreed on tonight:

| Layer | Contents | Rule |
|---|---|---|
| **Skeleton** | placeholder only — `type` / `time` / structural slots, **no payload** | target **≤10 B/ev** |
| **Sidecar** | payload: `content` / `arguments` / `summary` / `id` tables | stored column-wise |
| **Access** | materialise whichever `data.xxx` a reader actually touches | surface closure + tail window |
| **Boundary** | `boundary = min(seq of surfaceManager.nodes)`, measured **≈94,765** on `c6fe563f` | `seq >= boundary` must always return the real event; `seq < boundary` payload may be dropped |

**`surfaceOp` presence is not a boundary.** A compacted log **must** keep its `surfaceOp`, so
"has a `surfaceOp`" ≠ "is in the final surface"; the same applies to `isSurfaceEvent()` as a
boundary predictor.

Measured:

| Item | Value |
|---|---|
| Skeleton (old implementation) | **130,903,116 B / 1,296.4 B/ev** (independent re-check, two paths byte-identical) |
| `keptFull` — **packed/shell round** | **16,209,532 B** (**5,907** real events) |
| Sidecar cache | **11,777,189 B**, ceiling **32 MiB** (`DSH_FIRSTPAINT_SHELL_CACHE_MAX_MB` overrides) |
| First open / cache hit | **5.75 s / 2.14 s** (**1.44 s** of the hit is `inflate` decompressing **130.9 MB** of JSON) |
| Heap — **event representation layer** | full resident events **574.39 MB → packed 42.54 MB (−92.6%)** |
| Packed skeleton | **0.94 MB / 10.8 B/ev** (prefix `[0, 94,765)`) |
| First durable write — real machine | **8.24 s** (`COMPACT-SNAPSHOT` ×10 **3,027 ms** + first append **260 ms**) |
| First durable write — after optimisation, isolated local fixture | **1,018 ms** (materialise **1,042,415 → 94,765** times, **−91%**); **real machine not re-measured yet** |

**What −92.6% does and does not mean.** It is the **event representation layer**: full resident
events **574.39 MB → packed 42.54 MB**. It is **not the process peak**. `surface-boundary` measures
the process peak as almost unchanged — `MODE=full` **553.2 → 551.4 MB**, `MODE=shell`
**516.9 → 514.3 MB** — because the peak is dominated by the host's `coldLogMemo` full decode, not
by the `log` side. Quoting −92.6% as a process-peak reduction is wrong.

**Round label for `keptFull`:** **16,209,532 B / 5,907** real events is the **packed/shell** round;
**21,134,983 → 11,113,957 B** (in *Opening a large session* above) is the **surface-based window**
round. Both stay; they are not comparable.

### Fingerprint of this tree

**This table is updated per round — citing a size/hash without its round label is meaningless.**

Round **A — this batch's original landing** (the tree the earlier rows of this batch were bound
to):

| File | Size | sha256 (first 8) |
|---|---|---|
| `index.js` | 76,950 B | `B102670F` |
| `lib/history-cap.js` | 25,552 B | `B8815F74` |
| `lib/write-guard.js` | 32,828 B | `456DF740` |
| `lib/compact-log.js` | 109,313 B | `92B32466` |
| `test.mjs` | 75,117 B / 1,559 lines | `8277A12A` |

Round **B — 2026-12-08, second half** (the tree *Opening a large session* and *Verified and
rejected* above were measured on):

| File | Size | sha256 (first 8) |
|---|---|---|
| `index.js` | 79,001 B | `4A0064C0` |
| `lib/windowed-log.js` | 148,671 B | `CA60E44A` |
| `test.mjs` | 78,016 B | `C0A38814` |

Unchanged between rounds and re-checked with `Get-FileHash` in round B: `lib/history-cap.js`
**25,552 B / `B8815F74`**, `lib/write-guard.js` **32,828 B / `456DF740`**, `lib/compact-log.js`
**109,313 B / `92B32466`**.

Read with `Get-FileHash` in each round; every number above is valid **only inside its own
round**.

## 0.5.9 (2026-12-08)

Released. `package.json` is bumped to `0.5.9` by this entry. Two changes, both measured: the
columnar compact log **ships as source and is off by default**, and the write guard's **O(n) scan
on every durable write is gone**. Nothing in the default configuration changes behaviour.

**In this version:** the columnar compact log (`lib/compact-log.js`, `lib/compact-container.js`,
`lib/compact-view.js`) is complete in the **source repository** and wired behind a default-off
switch, and `lib/write-guard.js`'s `liveGuardHint()` no longer walks the whole live `session.log`
on every `persistBatch`.

**Not in this version:** the columnar bodies are **not in the npm tarball**. `package.json#files`
still negates `lib/compact-log.js` and `lib/compact-container.js`; the only columnar file that ships
is `lib/compact-view.js`, because `lib/write-guard.js:39` imports it **statically** and the package
would not load without it. Consequently, on an npm-installed copy the switch cannot engage (see
*Known limitations*). This is deliberate: **the git repo is the full source, the tarball is the
shipping surface**, and they are not the same statement.

**Verification status (stated honestly):** offline probes only, all green on the release tree, run
**serially** with `--expose-gc --max-old-space-size=2048` and no concurrency: `test.mjs`
**92 √ / 0 ×**, `probe-persistence` **44 paths consistent**, `probe-validators` **PASS**,
`probe-fast-restore` **61 checks**, `probe-live-append` **exit 0**, and the pinned contract run
cited below **73/73 (host core 68/68), exit 0**. **No on-line validation and no real-machine check
was done for 0.5.9** — the only real-machine check this project ever did was on a **0.5.8 candidate
tree**, not this one — and every number here was produced on the system `node` v26.7.0, not on the
host's own v24.21.0 runtime.

### The columnar compact log — complete in the repo, excluded from the tarball, off by default

| Module | Role | In git | In npm tarball |
|---|---|---|---|
| `lib/compact-log.js` (103,491 B / `sha256:d3089863`) | in-memory columnar store: typed-array scalar columns, `StringArena`, sparse indexes for rare types; `asView()` exposes a read-only Proxy that materialises events on demand | √ | × |
| `lib/compact-container.js` (16,998 B) | hybrid container: columnar prefix + "keep set" + real tail array, installed in place of `session.log` on read-only sessions | √ | × |
| `lib/compact-view.js` (11,110 B) | registration/identification surface shared with `lib/write-guard.js`, which imports it **statically** (`:39`) | √ | √ |

Both columnar bodies **left `.gitignore` in this release**: they are no longer unreachable dead
code — with the switch on, `lib/windowed-log.js:488-489` imports them dynamically, and a source
checkout is expected to be functionally complete. Wiring: `resolveCompactEnabled()`
(`index.js:473-477`) is resolved once at install (`index.js:1557`, passed as `compact` at `:1571`),
`loadCompactModules()` is called from `if (compactEnabled)` (`lib/windowed-log.js:2675`), and
`stop()` restores every `log` it replaced.

Two switches, environment is a fallback: `{"compactEnabled": true}` in plugin config, or
`DSH_FIRSTPAINT_COMPACT=1` (exactly `'1'`). `compactEnabled: false` explicitly pins it off even
with the environment variable set. Companion knobs, inert while off: `compactMinEvents` (default
`3000`) and `compactLru` (default `2000`).

### Write guard — the per-write O(n) scan is removed

`liveGuardHint()` used to build a skeleton-seq `Map` by walking the entire live `session.log` on
**every** `persistBatch` — O(n) per write, ≈0.26 ms per 1,000 skeletons, which is why a windowed
100k-event session paid **+26 ms per durable write** (3.56 → 29.66 ms, 0.5.8's measurement). The
function's only consumer is the membership test `liveSkeletons.has(event.seq)` — "is the slot at
this seq a skeleton in the live log" — which is already an O(1) array index. It now returns a
**point-lookup closure**, `isSkeletonEvent(log[seq])` (`lib/write-guard.js:286-312`, predicate at
`:305-311`), so a durable write costs O(batch) and is independent of `log.length`.

An **incrementally maintained seq table** was the planned fix and was **rejected**: `session.log`
slots are rewritten **in place**, in more than one direction — `tryWindow` real→skeleton,
`lib/surface-body.js:166` skeleton→real, `decompact()` replaces the array object, and `stop()`
fills real bodies back — so a cache needs four exact invalidations, and missing one means **a
skeleton is judged clean and an irreversible empty body reaches disk**. A point lookup has no
invalidation surface: it reads **the log as of the call**, i.e. the same instant the old code read
it, and the closure lives for one `repairBatch()` call, so nothing accumulates per session.
Equivalence versus a **verbatim copy of the old logic**: **400 random cases, 79 hits,
0 mismatches** (boundary cases included: `undefined` holes, out-of-range, non-numeric keys;
`DECISIONS.md` D-7). Columnar sessions still go through `compactWriteHint` first and **never
traverse the container** (`:287-301`).

### Measured — three bases, kept apart

> **These three groups are not interchangeable.** Each is tagged with its measurement basis (口径).
> Do not compare across groups or substitute one for another.

**1. Host-projection unit — `contextPressure.surfaceTokens` (token counts; neither MB nor B/ev).**
On four real sessions the view reports **equal to the truth body**:

| Session | view | truth body |
|---|---|---|
| `a84d0598` | 508,265 | 508,265 |
| `c6fe563f` | 614,862 | 614,862 |
| `6e78a916` | 629,237 | 629,237 |
| `2f6ffdc8` | 492,679 | 492,679 |

Source: `COMPACT-CONTRACT.md` **§Z** — the **only citable run record** — pinned to
`lib/compact-log.js` **103,491 B / 2026-12-08 03:09:37 / `sha256:d3089863`** (fingerprint re-checked
before and after the run). The older snapshot in the same document (`521,159 / 434,593 / 410,260`,
15%–43% low) is **not** the current verdict.

**2. Self-report — `residentBytes()`, B/event.** Columnar store on `c6fe563f` (100,975 events):
**8.48 MB / 88.0 B/ev**, ratchet ceiling **9.75 MB** (`8.48 × 1.15`; constants and their history at
`tools/probe-compact-log.mjs:593-622`). This is the module reporting on its own columns and
dictionary — a **self-report, not a heap reading**.

**3. Real heap — fresh child process per n, `--expose-gc`.** Windowed skeleton slope
**277–279 B/ev** (latest **278.8 B/ev**; ≈26.6 MB per 100k events) — the representation the
columnar log replaces. **88 vs 279 is not a like-for-like comparison**; the only recorded
cross-basis statement is that the self-report claims ~3.2× less than the real heap of the
skeleton it replaces (`tools/probe-compact-log.mjs:608`). A same-basis comparison has not been
produced.

**Write-path fix — µs, medians, `tools/probe-live-append.mjs`, one machine, serial, A/B alternated
at child-process granularity, first sample discarded, 10 kept samples per cell (8 at 100k):**

| scenario | A without plugin | B with plugin (0.5.9) | **Δ (B−A)** | 0.5.8's Δ |
|---|---|---|---|---|
| append 1 event — durable, n=1,000 (not windowed) | 3,766 | 5,674 | **+1,908** | +2,220 |
| append 1 event — durable, n=20,000 (18k skeletons) | 3,665 | 5,074 | **+1,409** | +7,320 |
| append 1 event — durable, n=100,000 (98k skeletons) | 3,749 | **5,367** | **+1,618** | **+18,662 / +26,100** |
| append 100 events — durable, n=100,000 | 6,453 | 8,221 | **+1,768** | +17,906 |
| one full turn (8 events) — durable, n=100,000 | 4,623 | 5,915 | **+1,292** | +16,637 |

The **Δ column is the evidence**: flat at **+1.3–1.9 ms** across n = 1k / 20k / 100k — **decoupled
from session length**. At n=100,000 the B/A ratio went from **5.95×** (22,432/3,770, the 0.5.8
re-run kept in the `lib/write-guard.js:242-243` comment) to **1.43×** (5,367/3,749). In-memory
`session.append` and `deriveMessages()` stay at parity with no plugin (no speedup, no measurable
regression; differences sit inside the min–max range with inconsistent sign).

### Known limitations

- **The ON path is not fully gated, therefore off by default.** `installWindowedLog({ compact:
  true }) → tryCompact()` has **zero coverage** in the existing regression: `test.mjs` and all
  `tools/*.mjs` call sites pass no `compact` and none sets `DSH_FIRSTPAINT_COMPACT`, so a wiring
  defect there could not be caught by the current gate. `probe-compact-parity` — the ON-vs-OFF
  byte-for-byte comparison of `deriveMessages()` — **has not been built**.
- **`tokenUsage.totals` still carries a residual on 2 of the 4 sessions.** `6e78a916` and
  `2f6ffdc8` differ from the truth body (e.g. `uncachedInputTokens` 56,326,732 vs 56,324,562;
  `outputTokens` 6,609,273 vs 6,607,701). It lives downstream in `@deepseek-ai/dsh-token-meter`'s
  `addReplacing` (turn, step) pairing predicate, is recorded as **§B diagnostics**, and **does not
  participate in the exit code** (`COMPACT-CONTRACT.md` §Z.6).
- **Enabling the feature on the published package does not engage it.** With the npm tarball,
  `DSH_FIRSTPAINT_COMPACT=1` produces one diagnostic and nothing else:

  ```
  COMPACT-SKIP lazy-import Error [ERR_MODULE_NOT_FOUND]: Cannot find module
  '<pkg>\lib\compact-log.js' imported from '<pkg>\lib\windowed-log.js'
  ```

  **It is a skip, not a crash**: `loadCompactModules()` catches the rejection
  (`lib/windowed-log.js:496-500`), `compactModules.ready` stays `false`, `tryCompact()` gives up,
  and the session falls back to ordinary windowing (`WINDOW-ARMED … fastRestore=true` still emits).
  Measured on a packed-and-extracted tree. **To actually run the ON path, use a source checkout.**
- **A constant +1.4–1.9 ms per durable write remains**, independent of session length (0.5.8
  recorded +2.2–2.8 ms). It sits in the plugin's remaining `persistBatch` wrapper layers
  (`index.js` `repair()` → `rehydrateForWrite()` fast path, then `write-guard.js`
  `repairBatch()`) and has **not** been attributed line by line (`DECISIONS.md` D-7, Open item 1).
- No `probe-*` run in this release writes to `~/.dsh/sessions`; the session directory was read-only
  and all durable-write probes used `%TEMP%` roots.

## 0.5.8 (2026-12-08)

Released. `package.json` says `0.5.8` (unchanged by this entry — the version was already
bumped before the docs were brought in line). Each included change carries the measurement
that justifies it.

**In this version:** fork/restore fast path (`Session.fromRestore(…, 'shared-frozen')`), the
`memoHeapHighWaterMb` pressure backstop actually wired in, the provenance leak fix
(`releaseProvenance` now called), the acceptance metric switched to real heap, and the docs
that record the disk-backfill ruling.

**Not in this version:** the columnar compact log (`lib/compact-log.js`) — still a prototype,
not wired into `index.js`, contract verdict unresolved. Deferred to 0.5.9; its notes are moved
to the "Not in this version" section below rather than dropped.

**Verification status (stated honestly):** the offline probes are green, per the records kept in
this repo — `test.mjs` **92 √ / 0 ×**, `probe-persistence` **44/44**, `probe-validators` **PASS**,
`probe-fast-restore` **61 checks**, `probe-provenance-leak` **exit 0**, `probe-e2e` on `2f6ffdc8`
**exit 0** with **17 checks** all PASS (`E2E.md` §1.0; the older `19 × 4 = 76/76` figure came from
a now-retired `record()` counting convention, `E2E.md` §0.3 note). The **real-machine check — an
independent DSH install on a second Windows machine — was NOT completed when this version was
frozen.** So this entry claims **no** on-line validation and **no** real-host pass; the offline
probes run on the system `node` v26.7.0 (see the「运行时口径」paragraph in `README.md`), not on the host's own
v24.21.0 runtime.

### fork/restore fast path — `Session.fromRestore(…, 'shared-frozen')`

`SessionStore.fork` spent ~97% of its time in `snapshotJsonValue` + `deepFreeze` on a seed
that is already the parent session's deeply frozen log. `Session.create` is intercepted for
seeds the plugin has just registered (a `WeakSet`), and those are switched to the host's
restore channel: every validation still runs, nothing is copied or frozen.

Measured (`tools/probe-fast-restore.mjs`, 61 checks, exit 0): synthetic 100,001-event fork
**1,770 ms → 155 ms** (11.4×); real `c6fe563f` (100,975 events) **6,933 → 162 ms**, rerun
**7,316 → 168 ms** (~43×). Body and surface nodes stay `isDeepStrictEqual` with the baseline,
and the fast path shares the parent's event objects (`log[i] === parent.log[i]`). Unfrozen,
partially frozen or non-JSON seeds **SKIP** back to the host copy path with a diagnostic.

### provenance leak fixed — bounded, with an LRU backstop

`MARKERS.provenance` is a `globalThis` map keyed by sessionId; windowing registered one
`Map` entry per skeleton and nothing ever released it. Only the fork path accumulated:
one 100k-event skeletonisation is 3.47 MB, i.e. **+3.50 MB per fork, unbounded** — 20 forks
cost +70 MB and never came back.

Now three layers: `session/disposed` → `releaseProvenance`, `PROVENANCE_MAX = 64` LRU
(with hit-promotion so a session that is writing is not evicted), and a one-shot
`sweepProvenance` with a 30 s age gate at install time (a `prepare` → `enter` gap makes a
plain liveness check delete live entries).

Measured: **+3.50 MB/fork → +0.022 MB/fork**; 20 forks **+70 MB → +0.44 MB**; with no
`disposed` events at all the map plateaus at 64 entries (≈222 MB worst case).

### Acceptance metric switched to real heap

The old "skeleton resident MB" was `Buffer.byteLength(JSON.stringify(event))` — JSON text,
which is 1.8–2.1× smaller than the real heap, so every reported `B/event` was about half the
truth. The metric is now: **(a)** absolute resident MB per n, the primary number; **(b)**
real-heap `B/event` slope, measured in **one fresh child process per n** and recorded
honestly with **no upper threshold** (Θ(n) is forced by `seq = log.length`, so the slope can
only be reduced, never removed); **(c)** 3-round GC convergence.

Measured this run: n = 10k / 50k / 100k → **2.47 / 13.30 / 26.40 MB** (slope **278.8–278.9
B/event**, two consecutive runs, both green); 3-round increments **7.75 → 2.01 → 0.08 MB**.
`B/ev < 30` is retired: 30 is an arbitrary
number, and the only ways to reach it trade host semantics for it. Definition, including why
the metric must still be kept: `DECISIONS.md` §4.

### Disk backfill ruled out by measurement

New probe `tools/probe-frame-io.mjs` (read-only). On `c6fe563f`: 100,975 events live in
**48,544 zstd frames**, p50 **2 events/frame** (p90 4). One full cold traversal (decompress +
`JSON.parse` every line) costs **5,816–5,932 ms**, which is **2.7× slower** than
`Session.create` (2,192 ms) — so "keep the prose on disk and read it back on demand" has a
floor above the slowest path it was supposed to replace. The host's largest single read-back
span is 13,468 events → **~7,400 frames**, so a frame LRU cannot cover it either (512 frames
→ a single span misses ≈6,900 frames ≈830 ms, derived). The proxy view therefore keeps an
in-memory columnar backing and the answer to "why not O(1)" is recorded once, with sources:
`DECISIONS.md` §2–§3.

### `memoHeapHighWaterMb` was silently dropped — now wired as the pressure backstop

The defect was real: `index.js` parsed `memoHeapHighWaterMb` and passed `heapHighWaterBytes` into
`installMemoBudget`, which did not accept that parameter, and `MEMO_BUDGET_DEFAULTS` had no such
field — so the value was silently discarded and the key did nothing.

Fixed by **wiring it in, not deleting it**: `lib/memo-budget.js` now has
`DEFAULT_HEAP_HIGH_WATER_BYTES = 2600 MB` and `PRESSURE_COOLDOWN_MS = 10000 ms`, plus
`relievePressure()`, which evicts the decode cache to `budget / 2` when `heapUsed` is above the
water mark. Diagnostics: `MEMOBUDGET-PRESSURE heap=… used=… after=… reclaimed=… highWater=…
entries=… hits=…`, `MEMOBUDGET-ARMED … pressureHighWater=…`, and `stats()` now reports
`heapHighWaterBytes` / `pressureHits` / `pressureReclaimedBytes`.

**Why it must stay, even though its water mark is above `heapGuardMb`**: `heapGuardMb` triggers
`HeapProfiler.collectGarbage`, which can only reclaim *garbage*. Decode results still referenced
by `coldLogMemo` are fully reachable, so GC reclaims none of them. This backstop instead calls
`evictTo(budget / 2)` — it actively drops those references — and is therefore the only action
that actually lowers the heap. A backstop water mark above the GC water mark is the design, not
dead code.

Measured near budget (not the degenerate case that once logged `used=10MB`): with the 500 MB
budget filled, inserting 20 MB produced
`MEMOBUDGET-PRESSURE heap=903MB used=420MB after=220MB reclaimed=200MB` and the real heap went
**880 MB → 556 MB** (**324 MB reclaimed**) while a 300 MB ballast stayed reachable throughout.
Regression: `node --expose-gc test.mjs` **92 √ / 0 ×** (including the near-budget assertions that
require `reclaimed > 0`), `probe-persistence` **44/44**, `probe-validators` **PASS**.

### Live append measured: **no speedup**, and slower once the session is windowed

Every optimization in this version is on the **cold open** path (tail-read first paint, windowed
skeleton log). An already-open session hands control back to the host after the first frame
(`startInner()`), so on the append path the plugin can only add cost — this entry records how
much, measured rather than assumed (`tools/probe-live-append.mjs`, 2026-12-08).

Method: real `@deepseek-ai/cordis` Context + real `SessionStore` + real
`dsh-session-persistence-jsonl` (real zstd disk writes, all under `%TEMP%`) + real `Session`.
Group A does **not import the plugin at all**; group B runs the full `apply()`
(`windowEnabled: true`). Because the patches land on the process-global prototypes
(`SessionStore.prototype.prepare`, `Session.prototype.snapshotEvent`/`eventAt`, the persistence
prototype's `persistBatch`), an install/uninstall cycle in one process cannot produce a clean
baseline — so A/B alternation happens at **child-process granularity** (A→B, next round B→A),
one `n` per child, `--max-old-space-size=768`, 5–6 samples per child with the **first sample
discarded**, 10 kept samples per cell (8 at n=100,000), median with min–max.

| scenario (median, ms) | A without plugin | B with plugin | Δ |
|---|---|---|---|
| append 1 event — in-memory `session.append` (n=20,000) | 0.42 | 0.41 | noise |
| append 1 event — durable write (n=1,000, not windowed) | 3.34 | 5.56 | **+66%** |
| append 1 event — durable write (n=20,000, 18k skeletons) | 3.65 | 10.97 | **+200%** |
| append 1 event — durable write (n=100,000, 98k skeletons) | 3.56 | 29.66 | **+733%** |
| append 100 events — durable write (n=20,000) | 6.25 | 13.16 | **+111%** |
| one full turn (8 events) — durable write (n=20,000) | 3.99 | 10.26 | **+157%** |
| `persistBatch` direct (no live buffering, n=20,000) | 3.44 | 5.09 | **+48%** |
| `deriveMessages()` after append (n=100,000) | 0.072 | 0.057 | noise (same counts 21/21) |

Cause, at code level: `liveGuardHint()` (`lib/write-guard.js:241`) runs on the first step of
`repairBatch()` and walks the **entire live `session.log`** building a skeleton-seq `Map` on
**every** `persistBatch` — O(n) per write, measured ~0.26 ms per 1,000 skeletons. Nothing is
rehydrated from disk: `rehydrateForWrite` (`lib/windowed-log.js:1647`) and `refuseBatch` only
engage when the batch itself contains skeletons, and freshly appended events never do. A
constant +2.2–2.8 ms per write also appears on non-windowed sessions (two stacked `persistBatch`
wrappers); its line-level attribution is an open item (D-7).

This is a **configuration trade-off, not a regression to fix here**: `windowEnabled: false`
restores append speed for long, actively-chatted sessions (at Θ(n) resident memory); windowing
still wins when the session is opened mostly to read the first screen.

### Not in this version — columnar compact log (`lib/compact-log.js`), deferred to 0.5.9

`lib/compact-log.js` is **not part of 0.5.8**: still a prototype, still not wired into
`index.js`, host-contract verdict still unresolved. The notes below are moved out of the
release body verbatim so 0.5.9 does not have to rediscover them.

`asView()` returns a read-only Proxy over an in-memory columnar store: typed-array scalar
columns, a `StringArena` for strings, sparse indexes for rare types, and event objects
materialized on demand and discarded. The older "slim event" representation was one JS
object per slot; the information actually needed is `type` (1-byte enum), `time`,
`surfaceOp` and rarely `sourceEventSeqs`, so the object is not needed at rest.

Measured `residentBytes()` on `c6fe563f` (100,975 events): **71.1 B/event** (≈6.9 MB) at
the snapshot `COMPACT-FIX.md` was written against, **42.4 B/event** after cold message
types moved to skeletons (`COMPACT-FIX.md:310`). The typed-array floor of the same
representation is **≈10 B/event** (`tools/proto-compact-log.mjs`: 0.96 MB of arrays for
100,976 events = 9.5 B/event, arrays only). For scale: a 0.5.7 skeleton measures
**256–288 B/event** and a real-sized event **1,393 B/event** (synthetic equivalents; mixes
and sources in `DECISIONS.md` §5.2).

**It is not wired into `index.js`**, and its host-contract verdict is unresolved:
`COMPACT-CONTRACT.md` fails it (248 checks = 216 OK / 24 THROW / 8 SILENT-WRONG, two defects
around `tool/result`), while `COMPACT-FIX.md` reports everything green apart from the
`B/ev < 30` check that has since been retired. Both are old snapshots taken while
`lib/compact-log.js` was being edited. **Do not cite either as the current verdict.**

### Open

- **Live append cost** (measured in this version, see the section above): `liveGuardHint` walks the
  whole live `session.log` on every durable write, so a windowed 100k-event session pays **+26 ms
  per write** (3.56 → 29.66 ms). An incrementally maintained skeleton index would remove it; **not
  done in 0.5.8**. Until then `windowEnabled: false` is the escape hatch (at Θ(n) memory).
- Columnar view: host-contract verdict unresolved and the module is not wired.
- `deriveEventMessage` returns `null` when `content.length === 0`; on a columnar view that
  silently drops **10–14%** of derived history (14.4 / 12.3 / 10.6 / 12.5% on four real
  sessions). The 0.5.7 windowing line avoids this by keeping surface nodes as real events.

## 0.5.7

0.5.6's skeleton was `{type, seq, time, data: {}}`. Legal JSON, dense array,
every traversal works — and **it crashed the host on at least seven paths**.
Compression was never the constraint: the plugin was unusable.

| Consumer | 0.5.6 error (reproduced on real host modules, real sessions) |
|---|---|
| `foldSessionTitle` | `TypeError: state.messageSeqs is not iterable` |
| `snapshotSessionEvent` (user/message) | `lacks an identified message` |
| `snapshotSessionEvent` (assistant/message) | `invalid settlement fields` |
| `snapshotSessionEvent` (request/header) | `header must be an object` |
| `Session.create(seed)` | `seed event at index N has an invalid event envelope` |
| `ToolHistoryProjection.apply` | `Cannot read properties of undefined` |
| `token-meter` | `has no matching step/start event` |

`foldSessionTitle` is on the session-list title path, so the user-visible symptom
was simply **"session unavailable"**.

### Skeletons now pass every host validator

Two changes:

**1. Some types are never shrunk** (`FULL_EVENT_TYPES`): `session/title`,
`request/header`, `request/context`, `compaction/summary`, `compaction/prune`,
`image/offload`, plus `session/end-seed`. Their `data` is read *directly* by host
folds, and they are rare — on a 100,975-event session: title 1, header 225,
context 25, compaction 282. Under 1% of the bytes.

**2. Everything else becomes a shape-legal skeleton**: message events keep
`id / role / source(kind[,callId,toolCallId]) / content: []`, `assistant/message`
adds `turn / step / stream: []`; non-message events keep **every scalar** and only
collapse arrays to `[]` and objects to `{}`.

Scalars must survive because host folds use them as join keys:
`token-meter:556` matches `assistant/message.turn/step` against `step/start`,
`dsh-time-context` reads `user/message.source.kind`, `api-session-controller:971`
reads `source.rpcId`, `sessionTitleUserMessageOf` needs `source.kind === "user"`.

### Window keep-set now covers every seq the host reads back

`computeWindow` keeps, in addition to the tail window:

| Added | Why |
|---|---|
| `FULL_EVENT_TYPES` + `session/end-seed` | host folds read their `data` directly; `Session` reads `log[inherited].data.inherited` |
| `developer/message.data.headerSeq` | `assertDeveloperHeader:335` reads the header back |
| `surface.nodes` | `deriveMessages` reads `this.log[seq]` |
| `tool/result` replace events **and** their shadowed seqs | `assertToolResultRewrite:395` deep-compares old vs new; a skeleton has a different field set so the compare always fails (`tool/result surface replacement may change only content`) |
| `image/offload.data.targets[].seq` | `imageOffloadProjection.project()` reads those messages' image blocks; error otherwise: `image/offload: image index 0 does not exist` |
| `command/done.data.sourceEventSeq` | format migration reads the source |

The `image/offload` gap was found on session `6e78a916` (106,736 events, 43
offsets pointing at seqs that were **earlier than the tail window and shadowed**
by a later replace, so they were never final surface nodes).

### Markers moved off the event object (defect A / C)

0.5.6 hung a **non-enumerable own Symbol** on each skeleton. Host
`snapshotJsonValue` requires `Reflect.ownKeys(value)` to be all enumerable string
keys, so any own Symbol returns `undefined`:

    snapshotJsonValue(sk)                        -> undefined
    Session.create('x',[sk],header,0,[])
      -> seed event at index 0 is not losslessly JSON-serializable

That killed `Session.create(snapshotEvents())` **and `fork()`**. `SLIMMED_EVENT`
had the same defect with a *larger* blast radius: `slim-memo` keeps slimmed events
in `coldLogMemo` and hands them to `Session.create` on cold read, so it broke
**without windowing even being enabled**.

Both markers are now a `WeakSet`/`WeakMap` in a **global singleton registry**
(`Symbol.for('dsh.sessionFirstpaint.markers')` on `globalThis`), so hot reload
does not lose track of already-skeletonised slots — a module-local WeakSet would
make `eventAt` stop refilling after a reload and silently return empty prose.

Because a marker never survives a copy boundary, **write safety no longer relies
on it**. See below.

### Disk safety: explicit entry interception, not "serialization fails"

Using "serializer rejects it" as the corruption guard was fragile — any path that
strips the marker (`structuredClone`, spread, JSON round-trip, a host refactor)
becomes **silent permanent empty-body corruption**, and persistence confirmed
such a file **re-reads with zero errors**, so it is undetectable afterwards.

Three layers, all inside the plugin:

| Layer | Entry | Behaviour |
|---|---|---|
| `rehydrateSeed` | `prepare(id, {seed})` — covers `create`, `fork`, subagent fork | refills every skeleton from disk by seq; **throws** if any cannot be refilled |
| `rehydrateForWrite` | `persistBatch` / `materialize` — the live append path that does **not** go through `prepare` | refills, or **rejects the whole batch** if any skeleton cannot be refilled |
| `write-guard` | same two methods | also recognises inherited segments by seq against the live log, and synthetic `skeleton-<seq>` ids that survive cloning |

`appendUnstoredSuffix` (`agent-loop:1676`) slices `session.log` straight into a
write batch, so layer 2 is required: `prepare` never sees it.

**Dropping is never allowed either.** 0.5.7 initially dropped the odd skeleton it
could not refill. The host requires an append batch to be `seq`-contiguous from
`observedLength`; a missing entry does **not** make `append()` throw — it resolves,
and the session becomes **permanently unreadable**:

    row 1 has seq gap (expected 1, got 2)

That is strictly worse than the empty-body corruption this whole layer defends
against: an empty body still parses and can be refilled; a seq gap destroys the
log. So `write-guard.repairBatch` now calls `refuseBatch` at all three failure
points (read threw / read empty / a specific seq unrepaired) and **throws**, which
fails `append()` and leaves the disk untouched. Verified: new session → nothing
written at all; materialized session → `0,1,2` stays contiguous; a refillable
skeleton is still repaired (`WRITEGUARD-REPAIRED`), so this is not a blanket
refusal.

`index.js` also now passes `sessionsRoot` to `installWriteGuard`. It previously
omitted it, so the internal `rangeReader` fell back to its own default and — with
`DSH_HOME` overridden — every repair became `RANGE-MISS`, every skeleton
unrepaired, and therefore every such batch corrupted. Repair now actually works.

### The write hook sees clones, so provenance must be stored, not inferred

Fixing the above exposed a deeper problem: **`persistBatch` / `materialize` are
invoked with a deep copy of the batch, never the original events.**

    dsh-session-persistence-jsonl:119  const batch = materializeAppendBatch(events)   // snapshotJsonValue
    dsh-session-persistence-jsonl:236  await storage.persistBatch(header, batch, …)   // ← hook here

The clone happens at 119/214; the hook runs at 236. Consequences:

- `isSkeletonEvent(clone)` → **always false** (a `WeakSet` does not know the copy)
- `skeletonSourceOf(clone)` → **always undefined** (`WeakMap` likewise)
- only the synthetic `id: "skeleton-<seq>"` survives, because it is a plain string

So **any guard installed on `persistBatch` structurally cannot recognise a
skeleton by marker or by source lookup.** An earlier attempt to group repairs by
`skeletonSourceOf` inside the write guard was therefore dead on arrival — it
silently degraded to "everything belongs to this session" and kept failing with
`RANGE-MISS`.

The fix stores provenance where it is still knowable. `prepare` and `tryWindow`
are the only places that hold the original events, so windowing records
`sessionId → Map<seq, sourceId>` into a process-global registry
(`MARKERS.provenance`), and the write guard looks it up **by id**, which is
immune to cloning. Two fallbacks cover the id-mismatch case (a caller that
prepares `s-child` but persists `s-child-disk`): a reverse lookup by `seq`
(`provenanceSourceBySeq`), then the in-event marker for callers that still hold
originals.

Impact of the bug this fixes: a windowed session of ≥3000 events could be forked
in memory correctly, but **the child could never be persisted** — every write was
rejected as `read-empty`, i.e. "forking a large session does not work". Verified
repaired: the child now reads back with the real body (`SECRET-SHADOWED-BODY`
restored from the parent file), no synthetic `skeleton-<n>` id leaks to disk, and
the diag shows `WG:RANGE id=<parent>` where it used to show `RANGE-MISS` on the
child.

`rehydrateSeed`/`rehydrateForWrite` group skeletons **by source session** and read
only each group's own range. A single "first skeleton's source" was wrong for
`fork`-of-`fork`: a grandchild's seed mixes parent-owned and self-owned seqs, and
one range cannot cover both. A skeleton carrying **no** source marker is counted
separately (`WINDOW-SEED-NO-SOURCE`) and rejected, so "marker lost in a copy" is
never confused with "file does not have it".

**A cloned seed is rejected by `prepare`, not just by the write guard.**
`isSkeletonEvent` is a `WeakSet`, so it does not survive `structuredClone` /
spread / JSON round-trip. `rehydrateSeed` used to classify on that alone, meaning a
cloned skeleton seed looked like ordinary events and was accepted — disk stayed
safe *only* because `write-guard` caught it later. That is one backstop too few for
an irreversible failure, so `rehydrateSeed` also recognises the synthetic
`id: "skeleton-<seq>"`, which is the one skeleton trait that survives every copy
(`hasSyntheticId` is now shared from `slim-events.js` by both call sites). A clone
has lost its `WeakMap` source too, so it cannot be refilled: `prepare` now fails
early with `WINDOW-SEED-CLONED` instead of silently proceeding.

### fork no longer fails (defect D)

`fork()` builds the child's `meta` as `{cwd?, isSeeded:true}` — **it does not
carry `parentSession`** (`B.header.parentSession === undefined`). Since
`encodeMaterialization` writes every event handed to it (`eventLines(events)`),
the child's own file *does* contain the inherited prefix, so inherited seqs are
correctly attributed to the child file itself.

The real bug was different: `prepare` rehydrated the seed from the parent — and
therefore *knew* each seq's true source — then threw that knowledge away before
re-windowing the fresh child. `prepare` now passes that `seq → source` map into
`tryWindow`.

An earlier attempt also skipped windowing a freshly-rehydrated session. That
looked safe but broke the chain: the child stayed fully resident, so its
`snapshotEvents()` returned no skeletons and the provenance for *its* children
disappeared. Windowing is now skipped **only** when no provenance exists at all.

Inherited-segment events that have no provenance (they were real events in the
parent's keep set, so they never carried a marker) are **kept intact rather than
speculatively attributed**. Guessing "parent or grandparent" would write to the
wrong file. They are rare — `WINDOW-NO-PROVENANCE` reports the count, and
`skeletonNoProvenance` is kept in the periodic summary so degradation is visible
in production rather than only during a one-off investigation.

Verified: `A→B→C→D` four levels deep, all windowed, every skeleton refillable from
its recorded source, `dropped=0`, body byte-identical after reload, plus
reopen-window-refork.

### Memory is bounded, honestly

Compression is no longer the acceptance criterion; **resident memory not growing
with session size** is. The skeleton is still O(n) — `session.log` is a dense
array the host requires — just with a small constant.

Measured on synthetic sessions shaped like real ones (mostly log-only events,
~10% surface messages):

| Events | Skeletons | Skeleton resident | B/event |
|---|---|---|---|
| 10,000 | 8,000 | 0.65 MB | 68 |
| 50,000 | 48,000 | 3.34 MB | 70 |
| 100,000 | 98,000 | 6.70 MB | 70 |

Slope **≈ 70 B/event** → ~6.7 MB per 100k-event session, ~67 MB per million. On
real sessions the full skeleton (including keep-set originals) is **53.8 MB /
559 B per event / 20.7%** of a 259.5 MB / 100,975-event log, and **50.6 MB /
497 B per event / 23.4%** of a 216.3 MB / 106,736-event log. 0.5.6 reached 3.2%
but crashed the host on seven paths, so the comparison is not meaningful.

Three open caches are now hard-capped:

| Cap | Value | Why |
|---|---|---|
| `MAX_RANGES` | 2 | normal history browsing |
| `WIDE_MAX_RANGES` | **8** (was 32) | 32 × 4,000 × 2.7 KB ≈ 345 MB, and they were *never released* |
| `MAX_RANGES_BYTES` | 64 MB | stops "few segments but each huge" |

Wide fill (fork / title generation) marks its segments and releases them in a
`finally` — previously one fork left the entire history resident forever. Measured
3-round open: `4.97 → 0.09 → -0.05 MB`, converging.

`test.mjs` covers all three numbers and is re-runnable:
`node --expose-gc test.mjs`.

### Also fixed

`surface-body.mayNeedBody`, `history-cap.refillPageBodies` and
`write-guard.isPlaceholderBody` only recognised `SLIMMED_EVENT`. Skeletons on
those paths were therefore invisible: surface nodes would never get their prose
back (`deriveMessages` → empty → `400 empty_message_content`), and history pages
older than the tail window would render permanently blank.

The window state symbol is now `Symbol.for(...)` so a hot reload sees the same
state and probes/tests can read `ranges` / `rangesBudget`.

## 0.5.6

Windowing cleared old slots to `undefined`. That broke the host's assumption that
`session.log` is a dense array, and no amount of补全 in the plugin could fix it
from the outside:

    foldSurface([ev, undefined, ev])
    → TypeError: Cannot read properties of undefined (reading 'seq')

`planSurfaceEvent` reads `event.seq` on the first line, and everything that folds
or analyses a log goes through it: `readSurface`, `readSession`, `traceEvent`,
`listEvents`, `foldSessionTitle`, `fork`. Three attempts to paper over it all
failed for the same reason:

| Attempt | Failure |
|---|---|
| full-history request unwinds the session | every session stopped being windowed seconds after opening |
| fill a copy, cache by `total` | 8.57 s synchronous decode; cache died on every append |
| Proxy, read on index access | `findLast` scans to seq=16, so it reads everything anyway |

The fault was the representation, not the compensation.

### Slots now hold a skeleton, not `undefined`

`log[i] = shrinkEvent(log[i])` keeps `type / seq / time / surfaceOp /
sourceEventSeqs / ignorable` and `data.headerSeq`, and drops prose, content,
tool arguments and `stream`. The array stays dense, so every host path traverses
it normally.

| Form | JSON total | Per event |
|---|---|---|
| original | 234.1 MB | 2,431 B |
| skeleton | 7.5 MB | 78 B |

Two non-enumerable Symbols ride along: `SKELETON` (so `eventAt` knows the slot
needs a disk read) and the existing `SLIMMED_EVENT`, moved across from the
original so `surface-body` still recognises nodes whose prose was flattened.
Losing that one silently broke refill: `deriveMessages` produced 1,249 empty
text blocks out of 1,249.

### Measured on three sessions

| Session | messages | empty text blocks | log holes |
|---|---|---|---|
| a84d0598 | 1,914 | 0 | 0 |
| 6e78a916 | 1,412 | 0 | 0 |
| 2f6ffdc8 | 666 | 0 | 0 |
| c6fe563f | 1,357 | 0 | 0 |

And on c6fe563f specifically, comparing against the previous release:

| | before | after |
|---|---|---|
| `foldSurface` | crashes | nodes=1368 replacements=228 |
| `findLast` (title) | 9,044 ms | **9 ms** |
| `snapshotEvents()` full | 8.57 s / holes | **1 ms / 0 holes** |
| `log` holes | 98,019 | **0** |

The `snapshotEvents` full-history branch now just returns the dense array; the
lazy-read machinery from 0.5.5 is deleted.

## 0.5.5

Two more windowing bugs, both found by enabling it for the first time and watching
the log. The feature had been shipped disabled since it was written, so neither
had ever run on a live session.

### `lib/range-reader.js` — index went stale on a growing file

`FrameIndex` recorded `sizeAt` when it built the index, but only `indexOf()`
(the range reader's entry point) checked it. `readRange()` called directly did
not, so on an actively-appending session the index stayed pinned at the file
length from build time:

    WINDOW apply total=46236
    RANGE-EMPTY id=a84d0598 [46250,46252) 请求 2 条却读到 0 条

`readRange` walked from the anchor to the end of the stale frame list, found
nothing, and **returned an empty array silently**. The hole fallback counted it
as a failed reload, the upper-scroll window never filled, and the heap climbed
from 1,135 MB to 2,090 MB in two minutes. 51 occurrences.

`FrameIndex` now has `refreshIfGrown()`, called at the top of `readRange`: if the
file grew, rebuild frames and checkpoints. Growth only — a shrunk file is not an
append and is left alone.

### `lib/windowed-log.js` — `snapshotEvents()` returned undefined placeholders

Windowing clears `log[0..start)` to `undefined`. `snapshotEvents()` without
arguments returns the whole length, so callers got an array of the right length
with 98,015 holes in it. Three host callers read every element without a null
check:

| Site | Call | Failure |
|---|---|---|
| `dsh-session-title:288` | `foldSessionTitle(session.snapshotEvents())` | `events.findLast(e => e.type === …)` → TypeError |
| `dsh-session-title:482` | `collectSessionTitleMessages(events, …)` | `event.seq > throughSeq` → TypeError |
| `dsh-session:2100` | `fork()` → `buildForkSeed(events, …)` | forks a child with missing history |

Reproduced directly: `Cannot read properties of undefined (reading 'type')`.

**First attempt was wrong.** I made a full-history request permanently unwind
the session: fill `log`, drop the window state. The log showed `unwindow=1`
immediately — title generation runs after the first turn of every session, so
each session stopped being windowed seconds after opening, and the feature
never paid off.

**Correct approach: fill the copy, not the log.** `snapshotEvents` already
returns a fresh array (the host does `Object.freeze([...this.log])`), so the
holes are filled in that array and `session.log` stays windowed. Verified on
c6fe563f (100,970 events): returned array has zero holes, `log` still has its
98,015 cleared slots, and all three host paths run without crashing.

Cost is one sequential decode of the cleared span, 9.4 s for a 65 MB session.
Title generation calls this after every turn, so a single-entry cache keyed on
`(from, to, total)` makes the second call free: 9,369 ms → 0 ms. The cache holds
only the most recent snapshot and is invalidated when the session appends, so it
cannot degrade into "the session is no longer windowed".

### Live verification

After restart, from a clean process:

    WINDOW checked=2 windowed=2 droppedEvents=87440 rollback=0
           reloads=0/0ms fail=0 holeReads=0 wideHoleReads=0
           window=2000 enabled=true

    RANGE-EMPTY: 0    (was 51)
    heap: 494-890 MB  (was 1,135-2,128 MB on the same workload)

The `unwindow=1` in that run is the old code path; it is what the third fix above
replaces.

## 0.5.4

Fixes the blank-history regression reported as issue #3: after 0.5.3, opening a
large session and scrolling back, or switching away and back, showed every user
message and assistant reply as empty text, with only the timing rows, images and
empty bubbles left.

### `lib/slim-events.js` + `lib/surface-body.js` — mixed-block messages were never refilled

`mayNeedBody` returned false as soon as it saw any `image`/`tool-call` block:

```js
if (block.type !== 'text' && block.type !== 'reasoning') return false
```

So a message shaped `[reasoning, text(""), tool-call]` -- which is what an
assistant turn that calls a tool looks like after per-block clearing -- counted
as "has body" and was never refilled. Measured on c6fe563f:

| | before | after |
|---|---|---|
| mixed-block messages detected | 0 | 10,544 |
| empty text blocks in `deriveMessages` | 1,194 / 1,194 (100%) | 0 / 1,198 |

The obvious fix -- "refill when every text block is empty" -- is also wrong, and
that is why this took three attempts. I scanned all 2,236 sessions, 678,948
message events: the disk already contains **1,908** legitimately empty-text
messages, all shaped `[reasoning(""), tool-call]` because the model produced no
reasoning content. They are byte-identical to slim output. No content-based
predicate can separate them: it either misses real slimmed events or refills
host-original empty ones.

So the clearing side now marks what it cleared:

```js
const SLIMMED_EVENT = Symbol.for('dsh.sessionFirstpaint.slimmedEvent')
```

Non-enumerable and globally registered, so it survives HMR, stays out of
`JSON.stringify`/`Object.keys`/`structuredClone`, and never reaches disk.
`slimEvent` sets it only when it actually blanked a non-empty text block;
`surface-body.mayNeedBody` and `write-guard.isPlaceholderBody` now read only
the marker.

The write guard mattered separately: its old single-block test
(`content.length === 1 && content[0].text === ''`) missed multi-block and mixed
cases, so slimmed empty bodies could be written back to disk irreversibly.

### `lib/history-cap.js` + `index.js` — display paths never refilled at all

`surface-body` only refills `session.surface.nodes`, which is the tail context
sent to the model. The two paths the user actually looks at are different
entries and were untouched:

- `HistoryController.events()` -- scrolling back and jump-to-seq. Returns any
  interval, not the tail.
- `SessionController.follow()` snapshot -- the first screen when switching back
  to a session that is already in `coldLogMemo`.

Both now refill before returning, using the same `rangeReader` the windowed log
uses (shared frame-index cache). Only events carrying the marker are replaced;
everything else keeps its reference. Measured:

| path | records | empty text blocks |
|---|---|---|
| history page | 200 | 221 -> 0 |
| follow snapshot | 80 | 68 -> 0 |

Cost is one range read per page: 200 events across a 719-seq span took 476 ms,
80 events took 409 ms. Both are skipped entirely when the page holds no marked
event, so a session that has not been through slim pays nothing.

### Not fixed: the `prepare` signature claim in issue #3

The report says `SessionStore.prepare(data, options)` has no `options.seed`, so
`seedLooksSlim` is always false. That does not hold on this host: `0.2.2-rc.5`
wires `prepare(id, options)` with `options.seed` present, and the live log shows
the refill working (`SLIMMEMO stored=1` then
`SURFACEBODY prepared=2 slimSeeds=2 loaded=2 | nodes=2032 replaced=1212`). The
report is against `0.2.3-alpha.4`, which may have changed the signature. Not
changing anything until that version's actual signature is known.

### Diagnostic

`fast-load` now logs which event types were cloned:
`FASTLOAD-CLONE id=… cloned=N by step/start:… assistant/message:…`. Only emitted
when `cloned > 0`.

This is how both freeze bugs in 0.5.2/0.5.3 were found: `cloned` refused to reach
zero and the aggregate line said nothing about why. The breakdown showed whole
sessions un-frozen in one shot (43,189 and 99,430 events, every type), which
pointed at "decoded before the fix landed" rather than "one event type missed".

Verified clean: five sessions decoded after 0.5.3 load (759b2019, 2a077d04,
67aa8cad, 86cab85f, 7cfcd6b0) never appear in `FASTLOAD-CLONE`. The only two ids
that still do are sessions decoded during the first 68 seconds of the process,
before the fix was loaded; their counts are byte-identical on every occurrence
(43,189 and 99,430), so they are the same stale objects being re-cloned, not an
ongoing leak.

## 0.5.3

`lib/surface-body.js` had its own `freezeEvent` that stopped at the block level.
It froze `event`, `data`, `message`, the `content` array and each block, but not
objects nested inside a block -- a `tool-call`'s `arguments`, an `image`'s
`source`. `fast-load` decides per event with `Object.isFrozen`, so every event
refilled from disk still took the `structuredClone` branch, and refilled events
are most of a slimmed session's surface nodes.

Measured after 0.5.2 was loaded: `cloned=198860`, `215945`, `414805` on
successive minutes while `shared` stayed in the thousands, i.e. the earlier fix
had not reached this path at all.

Now uses `freezeStoredEvent` from `lib/utils.js`, the same iterative
host-equivalent helper that `slim-memo` uses. Verified on c6fe563f:
`snapshotEvents()` returns 100,269 events, all 100,269 frozen, zero unfrozen.
`deriveMessages` still yields 1,209 messages with zero empty bodies.

## 0.5.2

`slimEvents` builds new objects, so its result is never frozen. `slim-memo`
froze only the outer array, but that is not what the consumer checks:

```js
if (Object.isFrozen(event)) { shared += 1; mapped.push(event) }
else { cloned += 1; mapped.push(structuredClone(event)) }
```

The check is per event, so every slimmed event took the clone branch. Measured
on the live profile (c6fe563f): `shared=7756 cloned=766844`. Those 766,844
`structuredClone` copies drove the heap from 2,085 MB to 2,375 MB in five seconds
and GC dropped it back to 763 MB -- the spike was garbage, not residency, but it
more than ate the 302 MB of residency the slimming had just saved.

`lib/utils.js` gains `freezeStoredEvent` / `freezeStoredEvents`, copied in shape
from the host's own `freezeStoredEvent` (iterative pending stack, not recursion,
so deep tool arguments cannot blow the stack). `slim-memo` deep-freezes before
handing the events to `coldLogMemo`.

Measured on c6fe563f with 100,191 events:

| | shared | cloned |
|---|---|---|
| array frozen only | 0 | 100,191 |
| deep frozen | 100,191 | 0 |

## 0.5.1

Two crashes that both took down history loading for a whole session, both mine,
both on the same code path, and the second one was my own "fix" for the first.

Symptom, identical both times: open the session, it works; send a message and it
returns 400; switch away and back and the history fails to load.

### `lib/surface-body.js` — refill multi-block emptied messages (400)

`slim-events.js` clears prose per block: it empties `text`/`reasoning` in place
and keeps `image`/`tool-call` blocks untouched. A message with three text blocks
therefore becomes `[{text:''},{text:''},{text:''}]` -- three empty blocks, not
one.

`mayNeedBody` still tested the single-block shape from before that change:

```js
return content.length === 1 && content[0].text === ''
```

Multi-block emptied messages were judged "has body", never refilled, and reached
the request body with empty text:

```
400: [code=empty_message_content] param=messages[1].content
```

On c6fe563f (99,709 events) 592 surface nodes were emptied; the old predicate
caught 587 and missed 5, and `messages[1]` was one of the 5.

The test is now inverted: a message needs a body only when **every** block is
`text`/`reasoning` with empty text. Any `image`/`tool-call`/unknown block, or any
non-empty text, means nothing was cleared. `content.length === 0` still returns
false so `dsh-mnemon` `memory-snapshot-retired` events keep being dropped by
`deriveEventMessage` instead of being revived into empty messages.

### `lib/slim-events.js` — clear fields to `[]`, do not delete the key

This is the "switch away and back and loading fails" half:

```
failed to project session "session-<redacted>-…":
Cannot read properties of undefined (reading 'find')
```

The 0.5.0 tree had `keep[field] = undefined`. I changed it to
`delete keep[field]` and argued in the comment that "attribute absent is
equivalent to never having had the attribute". That argument is wrong.
Consumers need the array itself and never check key existence:

```js
function isPendingResult(content) {
  const text = content.find((block) => block.type === 'text')
}
```

Both forms leave `content` as `undefined`. Both crash on this line. Switching one
to the other did not fix anything; it only made the code look fixed.

An array field is now cleared to `[]`, keeping its type: `.find()` returns
undefined and `.length` is 0, which is what these consumers already handle.

`tool/ptc-dispatch.content` is not cleared wholesale either. `dsh-user-questions:240`
parses `{pending:true}` out of `ask_user_question`'s content to decide whether a
question is still open; clearing it drops the question from `active`. So
`ask_user_question` keeps its content -- 109 events across all 2231 sessions,
1.8 KB in the largest one -- while every other dispatch still clears (13.49 MB in
that same session).

`web/deepseek-search-llm-request.body` is no longer slimmed at all: nothing in
memory reads it, and one 99,709-event session has 12 such events totalling
0.01 MB of body. It was the only place touching nested structure for no gain.

### Verification

| Check | Result |
|---|---|
| `isPendingResult` on c6fe563f, old `delete` form | crashes **5/5** |
| `isPendingResult` on c6fe563f, new `[]` form | crashes **0/5** |
| `tool/ptc-dispatch` content not an array, all 2231 sessions | **0 / 224,754** |
| `mayNeedBody` unit cases | **8/8** |
| Host `deriveMessages` empty-body messages after refill | **0** on 5 large sessions |
| Host `userQuestionProjectionDefinition` view, raw vs slim | identical |
| `test.mjs` | passes |

Both releases exist because I changed one side of a contract and did not check
the side that reads it. The 0.5.0 comment claiming `delete` was safe was written
without running the consumer; the number in it ("实测 dsh-user-questions:124")
described the symptom, not the fix.

## 0.5.0

Slims what `coldLogMemo` holds so a large session stops costing 400 MB, then puts the message bodies back where the host actually reads them. Peak-heap on the same workload went from **409.5 MB to 27.1 MB** (measured isolated, 63.6 MB / 73,186-event session). Four bugs found on the live machine along the way, two of them mine.

### `lib/slim-events.js` + `lib/slim-memo.js` — the cache holds structure, not prose

The host keeps decoded sessions in `coldLogMemo` with two entries. `lib/memo-budget.js` widened that to a byte budget in 0.3.0, but the entries are the full decoded logs: 105.5 MB of JSON for one 39,000-event session, and **99% of it is `data`** while `foldSurface` needs only `type` / `seq` / `surfaceOp` / `sourceEventSeqs`.

`slim-memo` wraps `memoizeStoredLog` (the host's own insert point) and swaps `stored.events` for a slimmed copy before it lands in the cache:

| | events | JSON | heap |
|---|---|---|---|
| full | 73,186 | 195.6 MB | **409.5 MB** |
| slim | 73,186 | 67.0 MB | **27.1 MB** |

The slimmed set is byte-identical to the full one from `foldSurface`'s point of view — `nodes` and `replacements` compare equal on all three sessions tested.

### The slim rule is a denylist, and that is the whole lesson

The first version was an allowlist: keep the fields `foldSurface` was observed to need, drop the rest. Offline that passed every check — `nodes`, `replacements`, `derived`, `toolHistory`, `append`, all identical. On the live machine the first sent message returned:

```
{"code":"empty_message_content","param":"messages[1].content"}
```

and before that, `messages is not iterable`.

`hasPromptRequest` (`dsh-api-session-controller:965`) does this:

```js
const messages = event.type === "agent/inbox/spliced" ? event.data.inserted : [event.data]
for (const message of messages) { ... }
```

`agent/inbox/spliced.inserted` is a message array. The allowlist did not name it, so it was dropped and the loop got `undefined`.

That session has **48 distinct event types**. An allowlist covering a dozen of them cannot be right, and when it is wrong the failure is a runtime crash, not a degradation. Every subsequent version copies `data` whole (`{ ...data }`) and only replaces things it can name:

| dropped / replaced | why it is safe |
|---|---|
| `message.content` body blocks | `assertToolResultRewrite:403` nulls `content` before comparing; bodies come back through `surface-body` |
| `assistant/message.stream`, `assistant/attempt.stream` | only feeds `firstTokenTime`; `assertAssistantSettlementShape:214` requires an array, not content |
| `tool/ptc-dispatch.content` | rendered content, re-read on demand |
| `web/deepseek-search-llm-request.body` | trace-panel only |

Everything else survives untouched, including `agent/inbox/spliced.inserted`, `todos`, `shadowedSeqs`, `files`, `targets`.

The cost of the correction is size: 6.9% of the original with the allowlist, **34–41% with the denylist**. That is the price of not crashing when the host adds a 49th event type.

### Empty `content` has two contradictory meanings

`deriveEventMessage` (`surface.js:94`) returns `null` for `content.length === 0` on `system` / `developer` / `assistant`, so those nodes produce no message. That cuts both ways:

- Blanking an originally non-empty body makes the message vanish — measured **1,502 → 776** derived messages.
- Padding an originally-empty body makes one appear — measured **1,508 → 1,516**.

Both were hit in sequence. The rule that satisfies both: keep tool blocks if present, else pad if the body was non-empty, else leave it empty.

### `lib/surface-body.js` + `lib/surface-body-patch.js` — bodies are read from `log`, not from `snapshotEvents`

The first attempt at restoring bodies wrapped `Session.prototype.snapshotEvents`. That was wrong, and the 400 above is what it produced.

`Session.deriveMessages()` (`types/index.js:858`) reads **`this.log[seq]` directly**:

```js
const msg = this.deriveEventMessage(this.log[seq]);
```

It never calls `snapshotEvents`. Anything wrapped there is invisible to the send path. The only safe moment is `SessionStore.prepare`, before anyone has read `derived`.

Which seqs need bodies is not guessable, so `surface-body` runs the fold and reads `surface.nodes`. The measurement that made this affordable:

| session | events | surface nodes | % | seq position |
|---|---|---|---|---|
| c6fe563f | 99,529 | 1,068 | 1.07% | **100% in the last 10–30%** |
| 8a18bdc6 | 73,186 | 623 | 0.84% | 100% |
| 67aa8cad | 72,247 | 1,626 | 2.24% | 100% |
| a84d0598 | 39,846 | 680 | 1.71% | 100% |

8 of 8 sessions: every surface node sits in the tail. So the read is a narrow span, not the whole file:

| session | full read-back | span read-back | speed-up |
|---|---|---|---|
| c6fe563f | 6,673 ms | **541 ms** | 12× |
| 8a18bdc6 | 5,874 ms | **142 ms** | 41× |
| 67aa8cad | 4,406 ms | **326 ms** | 14× |
| a84d0598 | 2,649 ms | **140 ms** | 19× |

Measured live after the fix:

```
SURFACEBODY id=session-<redacted> nodes=791 need=787 replaced=787 span=[37672,40223) cost=272ms
```

`replaced` equals `need`, and the span is 6.3% of the file.

Replacing `log[seq]` is not enough by itself: `deriveMessages` short-circuits when `derivedNodes` already equals `nodes.length`, so it keeps serving the placeholder result. `derived`, `derivedNodes` and `derivedGeneration` all have to be reset together. Measured before and after: first message body 27 characters (placeholder) versus 13,198 (real).

### Predicted surface instead of folding — 15/18, and rejected

The fold is not free, so predicting `surface` from the log alone was tried: a message-type event is a surface node unless some `shadowedSeqs` or a `surfaceOp.replace` range covers it.

| result | sessions |
|---|---|
| exact | 15 / 18 |
| one node short | 3 / 18 |

The three misses are all the same shape: a `replace` event that is itself later covered by another `replace` range but survives anyway, because it is the replacement rather than the replaced. `sourceEventSeqs` on the covering event enumerates direct sources and does not include it.

The errors are in the safe direction (one extra node keeps one extra body), but a heuristic that is "usually right" against a fold that is "always right" is not worth the risk on a path that decides whether the user's messages are readable. The fold runs.

### `lib/write-guard.js` — nothing with a blanked body may reach the session file

This is the part that matters most: `session.v4.jsonl.zstd` is not reproducible.

`persistence-jsonl:2921 persistBatch` receives whatever batch the caller hands it. `agent-loop:1676` hands it this:

```js
const suffix = session.snapshotEvents(SessionLogOffset(stored.storedCount));
if (suffix.length > 0) await stored.handle.append(suffix);
```

That slices `session.log`. If the slice contains slimmed events, the bodies are written to disk permanently.

The guard wraps `persistBatch` and `materialize`. Any event whose body is a placeholder is replaced by its real version read back from disk; anything that cannot be read back is **dropped from the batch and logged** — losing one event is recoverable, writing a blank body over a real one is not.

Cost is zero on the normal path: a sent message is one or two fresh events with real bodies, so the batch is returned untouched. Measured:

| case | result |
|---|---|
| 50 placeholder events | 0 remain, 50/50 bodies match disk |
| clean batch | 0 ms, passed through |
| unreadable session | 0 events written, `WRITEGUARD-DROP` logged |
| `materialize` | same protection |

One false positive, and it is inert: a real `assistant/message` at seq 17,490 has `[{type:"text",text:""}]` as its actual content. It is indistinguishable from a placeholder by shape, so the guard reads it back, finds the same empty content, and keeps it.

### `lib/range-reader.js` — the frame index was never invalidated

`RANGE id=6e78a916 [104434,105148) events=0 cost=0ms frames=43055` while the file held 43,396 frames.

The index was built once and reused forever. Sessions grow while open, so a cached index describes a shorter file, the frame lookup misses, and the reader returns an empty array — reported as success. It now records the file size it was built against and rebuilds on a mismatch (`RANGE-REINDEX`), and warns when a non-empty request yields no events (`RANGE-EMPTY`).

### `lib/memo-budget.js` — two corrections

**Slim entries were billed at full size.** `estimateBytes` used a flat 4,600 B/event. A slimmed entry measures ~200 B/event, so a 13.6 MB entry was accounted as 321 MB, the budget filled early, and usable small sessions were evicted. Slim entries (`stored.slim`) now bill at 200 B/event.

**The idle sweep deleted everything.** After 31 s with no new write it ran `memo.clear()`, regardless of how expensive an entry was to rebuild. With slim entries that meant a 13.6 MB session costing 5.4 s to decode was dropped 31 s after being opened:

```
MEMOBUDGET-IDLE-SWEEP idle=31s entries=1 used=11MB after=0MB
PROFILE-OPEN ... open=5449ms decode=5448ms
```

Entries at or above 8 MB are now kept through the sweep and left to the byte budget, which still evicts them under pressure.

### `lib/windowed-log.js` — `stop()` restored nothing

`stop()` deliberately left the `Session.prototype` patches in place. After a hot reload the old patch — and the old `rangeRead` closure it captured — kept serving already-windowed sessions. That closure held a stale frame index, which is the `events=0` above, and it is why the `range-reader` fix appeared to do nothing for a whole session: the fixed module was loaded but never called.

`stop()` now records the original `eventAt` / `snapshotEvents` descriptors and restores them, reporting `protoRestored=`.

### Smaller corrections

- `body-hydrate` and `body-hydrate-patch` are removed. Both were built on the `snapshotEvents` mistake described above; their comments record why the approach fails so it is not retried.
- `lib/write-guard.js` and `lib/surface-body*.js` are new; `lib/range-reader.js`, `lib/windowed-log.js`, `lib/frame-split.js`, `lib/loads-probe.js`, `lib/list-artifacts-cache.js` and `lib/load-activity.js` were never published before this release.
- Unreferenced modules (`base-seq`, `checkpoint`, `checkpoint-scheduler`, `lazy-decode`, `lazy-session`, `release-holders`, `scan-index`) are gitignored rather than shipped.

### Verification

| check | result |
|---|---|
| `foldSurface` nodes/replacements, full vs slim | identical, 3 sessions |
| `derived` count and role/id sequence | identical, 3 sessions |
| `toolHistory` | identical, 3 sessions |
| `Session.append` seq | correct |
| `hasPromptRequest` replay over all 48 event types | 0 failures, 1,132 unique messages, 536 receipts |
| field-level diff, all 48 event types | 0 fields lost outside the denylist |
| array-typed fields still arrays | pass |
| `agent/inbox/spliced.inserted` intact | 1,108 / 1,358 / 3,346 events |
| derived bodies vs full | 613/613, 708/708, 1,062/1,062 |
| write guard | 50 placeholders → 0 written; clean batch 0 ms |
| live `SURFACEBODY` | `need=787 replaced=787 cost=272ms` |
| live write-guard warnings | 0 |

Peak heap on the same 63.6 MB session: **409.5 MB → 27.1 MB**.

## 0.4.4

### `lib/catalog-fast.js` — subagent catalogue reads stop decoding the parent log

`dsh-subagent`'s `listChildren` does exactly one thing:

    const parent = await query.observeSession(parentSessionId, { signal })
    const entries = parent.projections?.values.subagentCatalog

It reads `projections` and never touches `events`. But `observeSession` goes through
`acquire()` → `loadSource()` (full decode) → `sessions.prepare(seed)` → fold the
projections. And `listDescendants` calls `readChildren(entry.id)` for **every**
descendant, so a 254-child tree costs 254 full decodes.

Measured on `6e78a916` (43.5 MB compressed, 82,444 lines, 156 MB decompressed):

| | per call |
|---|---|
| zstd decompress | 3.6 s |
| JSON.parse all lines | 1.6 s |
| peak heap | **+342 MB** |
| events actually needed (`subagent/catalog`) | **240 of 82,444 lines = 0.291%** |

The projection cache already holds the folded result
(`session_projcache/sessions/<id>.json`, `record.rows.subagentCatalog.val`, a
`chunkedList` of 64-entry chunks). Verified by replaying the folder independently:
240 entries computed, 240 in cache, **240/240 identical**.

The patch wraps `SessionQueryEngine.prototype.observeSession` and returns a
projection-only observation when the caller is `listChildren`. Everything else goes
straight to the original.

### Why this injection point, after two failures

| attempt | injection point | why it failed |
|---|---|---|
| 1 | `SessionObservationReader.read()` | 13 shared call sites, shipped without verifying them |
| 2 | exported `listChildren` function | ESM namespace is read-only, and same-file callers use lexical binding |
| **3** | **`prototype.observeSession`** | all 10 host call sites use `ctx.sessionQuery.observeSession(...)` — property access, so a prototype swap takes effect |

Caller detection uses the stack, and the stack is not the obvious one: cordis wraps
service methods in a `Proxy` whose `apply` trap runs `Reflect.apply`, so the caller
frame sits below `at Object.apply (cordis/lib/index.js:122)`. Capturing only the
first few frames shows just the proxy; the real caller appears around frame 3.

The allowlist matches either of the host's two equivalent `listChildren`
implementations (`dsh-subagent/lib/index.js` is the one that actually runs) and
rejects the 23 unrelated calls seen during a session, including
`HistoryController.usingObservation` → `WebController.follow`.

### Two bugs found by the failure data

- **Filename assumption.** The cache file is named after the session id verbatim
  (`<table>/<key>.json` from storage-domain). DSH session ids come in two forms —
  `0048592f-…` (1,888 files) and `session-<redacted>-…` (184 files) — so hardcoding
  `session-${id}` missed 93% of them. Both forms are tried now.
- **Allowlist matched the wrong module.** The first version only matched
  `list-children.js`, but the runtime uses the copy inlined in `index.js`, so the
  path never matched. Matching now keys on `at listChildren` plus the package.

### Live result

`CATFAST hits=337 pass=23 noFile=0 shape=0 err=0` after expanding a subagent list —
337 cache hits, zero errors, zero unreadable files. The 23 passes are the
non-`listChildren` calls, which behave exactly as before.

### Safety

- `row.ver !== 6` (the host's `stateVersion`) is rejected, as is a missing row, an
  empty `head`, and any read/parse error — each falls back to the original.
- The returned observation carries `projections` only; reading `.events` throws
  rather than pretending to be empty. Callers outside the allowlist never receive
  it.
- `retain()` and `[Symbol.dispose]` are present with host-compatible names.
## 0.4.3

Partial merge of PR #1 (`dbb452a`). Only the bug fixes and behaviour-preserving
cleanups; every optimization that changed semantics or cost a diagnostic was
rejected.

### Bug fixes

- **`markClean` could move the generation backwards.** A late stale computation
  acknowledging an older generation wiped a newer dirty state, so the cache
  returned a stale list. Guarded with `seen <= cleanGeneration`.
- **A watcher error did not stop the cache.** The handler set
  `cleanGeneration = -1` but `isDirty()` read `generation !== cleanGeneration`,
  so a later `markClean` could still flatten it. The handler now sets
  `closed = true` (which `isDirty()` already treats as permanently dirty) and
  closes the watcher.
- **Cache hits returned the cached array by reference.** `listSessions` clones
  and sorts its input, so a caller mutating in place corrupted the cache. Hits
  now return `cached.slice()`.
- **`memo-budget` had no hot-reload guard.** A reload stacked
  `new wrapper → old wrapper → original`, freezing the previous instance's
  ledger so `usedBytes` stayed low and the budget stopped working. Added the
  `PATCHED` symbol and the detach-before-install step the other modules have.
- **A short tail window returned an incomplete page.** When the tail slice held
  fewer turns or messages than requested, `collectWindow` used to return what it
  had, so the outer 4× expansion never ran and first paint could show a single
  turn. It now returns `undefined` to request a wider window.
- **Cache replacement could be overwritten by a stale computation.** Added
  `cachedGeneration` so only a forward generation replaces the cached list.

### Refactor (verified as behaviour-preserving)

`lib/utils.js` collects `prototypeWith`, `isDeeplyFrozen`, `isEventFrozen` and
`resolveDshSession`, which had drifted into four separate copies.

`isEventFrozen` is *not* a pure move: it additionally requires `event.data` to be
frozen. That is a tightening, not a behaviour change — the host's
`freezeStoredEvent` walks the whole graph with an explicit stack, so `data` is
always frozen on this path. Verified against the host source before merging.

### Accepted optimizations

- `collectWindow` builds `chunks.push(events)` then one `reverse().flat()`
  instead of `[...events, ...collected]`, which rebuilt the whole array per
  frame (O(frames × events)). Same resulting order.
- `scanZstdFrames` skips RFC 8878 skippable frames (`0x184D2A50..0x184D2A5F`)
  instead of throwing "frame header corrupt". Not observed in this host's logs,
  but the format allows them.
- `prefetch` default budget 4 MB → 8 MB (the profile already sets 8192 KB).
- `prefetch` gains `clear()` for heap-pressure release; no caller yet.

### Rejected

- **`sample.js` adding `unref()` to the sampling timer.** The existing comment
  records why it must stay a strong timer: without it the sample never ends and
  the profiler is never stopped, which was a root cause of a previous hang. The
  PR reintroduces it, so it was not taken.
- **Dropping the payload byte measurement** in favour of a
  `DSH_FIRSTPAINT_DEBUG` opt-in. `rawKB`/`trimmedKB` is the only metric for how
  much first-paint trimming actually saves, and it has been the evidence behind
  several sizing decisions. Two `JSON.stringify` passes over a few hundred
  events costs far less than losing it. Reverted to always measuring.
- **`query-fast` in-flight coalescing of `list()`.** It changes cancellation
  semantics (a shared computation cannot honour any one caller's signal) and
  needs the new `cachedGeneration` machinery. The generation guard was kept; the
  coalescing was not.
- **Wrapping the host's `coldLogMemo.get`** to turn the idle sweep into a sliding
  expiry. That installs an own property on a host-owned Map and depends on
  `delete` to restore it; a failed unload leaves the host object modified.
- `test-modules.mjs` — its cases assert the unmerged behaviour above, so it was
  dropped rather than leaving permanently red checks.

### Verification

| check | result |
|---|---|
| 12 modules load | pass |
| `test.mjs` | pass |
| memo regression (incl. double-install HMR) | 11/11 |
| list membership regression (incl. cache pollution) | 5/5 |
| list generation/race regression | 6/6 |
## 0.4.2

### `persistence.list` — replace the TTL with a push-model membership cache

The cache added in 0.3.0 never hit: a 15-second TTL against callers that list
every 15 minutes. Measured over a full day, `cacheHits=0` in every single
window, and each call paid 1.27-1.38 s to walk 1,899 sessions and decompress
every header frame.

The first attempt was a pull model: recompute a content fingerprint (readdir
plus stat, ~200 ms) and reuse the cached result when it matched. It worked, but
it still touched the filesystem on every call. A watcher is strictly better —
a hit costs nothing at all.

`fs.watch(root, { recursive: true })` measured at 0.6 ms to set up, one handle,
and it delivers events for the session files that are being written.

### The invalidation predicate is the whole problem

The first version marked the cache dirty on **any** event. On the live machine
that produced 114 events in 90 seconds — all of them `change` on the files of
the three sessions actively streaming — so the cache was permanently dirty and
never hit.

Going back to first principles: the member set of `persistence.list()` is
decided by the directory tree alone. Appending to a session file does change
`revision` and `sizeBytes` in the returned snapshots, but the only consumer of
that snapshot (`summarizeCold` in `dsh-api-session-controller`) destructures
just `header` and `formatStatus`:

```js
summarizeCold({ header, formatStatus }) { ... }
```

Nothing reads `revision` or `sizeBytes`. Content writes cannot affect the list,
and invalidating on them is pure waste.

The event shapes were measured rather than assumed:

| action | events |
|---|---|
| append to a session file | `change` depth 2 (`project\session`), `change` depth 3 (`...\log`) |
| create a session directory | `change` depth 1 (`project`), `rename` depth 2 (`...\new-session`), `rename` depth 3 |

So the predicate is: **`rename` always counts, plus `change` at depth <= 1**.
A depth-2 `change` is only the session directory's mtime moving, which is
content, not membership.

### Two bugs found while testing

- **A boolean dirty flag loses events.** Marking clean after an `await` wipes any
  event that arrived during the computation, returning a stale list. Replaced
  with a generation counter: the value is sampled before the await and only that
  value is acknowledged afterwards, so later events keep it dirty.
- **Depth <= 2 was too coarse.** The append path emits a depth-2 `change` for the
  session directory itself, which the first predicate treated as a membership
  change. The tests caught it (`会话文件 append → 必须仍命中` failed); the event
  shapes above are what fixed it.

### Safety

- The watcher erroring out marks the cache permanently dirty (and logs once).
- No `root` on the instance means no caching at all — identical to the old path.
- Cancelled calls still throw before the cache is consulted.
- A fallback maximum age of 15 minutes covers `tracker.pendingEntries()` sessions
  that have not reached the filesystem yet, so the worst case is a list that lags
  by one refresh cycle — never a permanently wrong list.

### Verification

Isolated-process tests, all passing:

| case | result |
|---|---|
| first call goes to the real implementation | pass |
| five appends to a session file do not invalidate | pass |
| a new session directory invalidates | pass |
| deleting a log file invalidates | pass |
| a membership change *during* computation is not lost | pass |
| an unchanged repeat hits the cache | pass |
| a cancelled call never returns the cache | pass |

Live effect is not yet measurable to the same standard: the log shows `LIST-SLOW`
once at 21:57 (the mandatory first computation after the reload) and then no
further entries before activity stopped for the night. The predicate is verified;
the hit rate on a working day is not.
## 0.4.1

### Reverts the event-count cutoff from 0.4.0 — it made things worse

0.4.0 refused to cache any session above 20,000 events, on the theory that the
sessions being switched between are small. Measured on the live profile, the
opposite happened.

The open path requests the same session from several callers in sequence rather
than once. `ea31eafb` (36,040 events) was decoded **three times in 11 seconds**:

```
17:41:27  PROFILE-OPEN open=1855ms decode=1854ms heap=+133MB   MEMO-SKIP-OVERSIZE
17:41:29                                                      MEMO-SKIP-OVERSIZE
17:41:33  PROFILE-OPEN open=6137ms decode=6136ms heap=+103MB   MEMO-SKIP-OVERSIZE
17:41:38  PROFILE-OPEN open=8263ms decode=6136ms heap=+142MB   MEMO-SKIP-OVERSIZE
```

`load-flight` only merges callers that are concurrent; requests a few seconds
apart still each decode. With the cache refusing the entry, all three decoded.
Peak heap went **up** (3042 MB versus 2616 MB before the cutoff) and the heap
guard fired eight full collections at roughly 1.5 s each. The cache is what
absorbs exactly this kind of short-window repetition, so refusing it was
self-defeating.

### Replaced by three cooperating limits

`lib/memo-budget.js` now caches oversized sessions again and bounds residency
three ways:

| limit | value | what it bounds |
|---|---|---|
| byte budget | 500 MB | which entries stay |
| entry count | 3 | bursts — several large sessions opened back to back |
| idle sweep | 30 s | stale residency — released once nothing has been written |

The idle sweep is the part that addresses the original complaint. Before, an
entry was only ever removed when the byte budget overflowed, and two large
sessions sat at `used=1755MB` for hours. Now 30 seconds after the last
`memoizeStoredLog` the whole cache is released:

```
MEMOBUDGET-IDLE-SWEEP idle=35s entries=1 used=158MB after=0MB
```

The sweep keys off time-since-last-write rather than a per-entry timestamp,
because the host maintains recency itself on a hit — it does
`coldLogMemo.delete(id); set(id, value)` without calling `memoizeStoredLog`, so a
per-entry timestamp would not see the hit. "Has anyone written recently" is the
reliable signal, and 30 s covers the measured burst window (11 s for three
decodes of one session).

`MEMO-MISS` also records `events=` now, and `MEMOBUDGET-ARMED` reports
`maxEntries=` and `idleSweep=` so the active policy is visible in the log.

Verified in an isolated process before reload: oversized sessions are cached
again, the count limit holds at 3, the byte budget still evicts, a hit produces
no new `MEMO-MISS`, and a real 35-second wait produced the sweep above.
## 0.4.0

Two new modules and four corrections, all of them removing work rather than
caching more.

### `lib/load-flight.js` — one decode per session, not four

`SessionObservationReader.acquire()` checks `cachedEntry()` and, on a miss, calls
`loadSource()` directly. There is no in-flight merge, so concurrent callers all see
an empty cache and each decode the whole log. Opening one 20 MB / 19,347-event
session produced four decodes:

```
WebController.follow -> HistoryController.usingObservation   open=4614ms
ApiSessionAgentController.resume                             open=6198ms
Proxy.list (gateway RPC)                                     open=9976ms
dsh-agent-loop (raceAbort)                                   open=15331ms
```

Those decodes are synchronous slices. The tail read that serves first-paint queued
behind them: `EMIT firstpaint=11391ms` where the same session normally paints in
139 ms; the whole open took 38.3 s.

The patch wraps `SessionObservationReader.prototype.loadSource` with single-flight
keyed by session id. The shared decode runs **without** any caller's signal — a
cancelled caller must not discard the result for the others — while each caller
still races its own signal against the shared promise. Measured after:
`LOAD-FLIGHT lead done=4678ms waiters=2`, three callers, one decode.

### `lib/heap-guard.js` — force a collection near the ceiling

Both OOM crashes were the same shape: a dozen large sessions opened within tens of
seconds pushed the heap to 3.8 GB of the 4192 MB limit.

`node:inspector`'s `HeapProfiler.collectGarbage` can force a full mark-compact
in-process, with no `--expose-gc` and no startup flags. Measured standalone:
dropping references and forcing once took 230 MB to 4 MB in 52 ms; later passes
8 ms. The guard polls `heapUsed` every 1.5 s and collects only above 2800 MB with a
3 s cooldown, and backs off tenfold per unproductive pass (under 32 MB reclaimed,
3 s → 30 s → 300 s) because at saturation the objects are reachable and each full
collection cost 2.2–2.5 s to recover 5–26 MB.

### `lib/memo-budget.js` — oversized sessions are not cached

The byte budget had a `memo.size > 1` guard, so a single oversized entry always
survived. Two large sessions held `used=1755MB` against a 500 MB budget.

Standalone cold-decode cost (read + frame scan + zstd + `JSON.parse`, without
freeze or clone):

| session | size | events | total |
|---|---|---|---|
| 759b2019 | 50.9 MB | 57,880 | 5421 ms |
| 34a25a9c | 24.8 MB | 52,587 | 2528 ms |
| ea31eafb | 25.1 MB | 36,040 | 2594 ms |
| 310865a9 | 25.5 MB | 45,129 | 1952 ms |
| a84d0598 | 21.3 MB | 22,139 | 1823 ms |

Sessions above `MAX_CACHED_EVENTS = 20000` events are now refused outright, and a
stale entry of the same id is dropped so it stops occupying quota. The threshold is
safe because the observed `MEMO-MISS` size median is 2.9 MB.

Re-installing also adopts entries the host already holds (`MEMOBUDGET-ADOPT`),
because a hot reload otherwise leaves them permanently unaccounted:
`entries=6 used=980MB evicted=4 after=359MB`.

### `lib/fast-load.js` — cold path shares frozen events

The cold pass-through was justified by racing the host into a double decode;
`load-flight` merges those now, and the pass-through left the host's own
`structuredClone` of already-deep-frozen events in place — about 240 MB for 52,583
events. The cold path shares every frozen event and clones only synthetic closers,
guarded by `eventState === 'shared-frozen'` and header identity.
Measured: `FASTLOAD live=0 cold=6 shared=199979 cloned=0`.

### `lib/prefetch.js` — warm the sessions that get opened

`ENTRY_MAX_BYTES` 256 KB → 3 MB (turn-aligned windows are 384 KB–1.33 MB, so 35 of
42 targets were rejected); targets sorted by file `mtime` newest first
(`persistence.list()` is ascending session id, so building in that order kept
whichever ids sorted last); and a full budget stops the pass instead of building all
42 and evicting — `built=9/42 skippedBudget=32` in 2.2 s.

### Caller attribution

`PROFILE-OPEN` now records who triggered the decode, stripping plugin, Node
internals and the Cordis service-proxy frame, keeping up to eight frames with async
continuations and shortening paths to `package/lib/file:line`. This is what named
the four concurrent decodes.
## 0.3.0

Decoded-session cache is no longer capped at two entries, and the first-paint
snapshot drops the fields nothing renders.

The host memoises decoded sessions in `coldLogMemo` with a hard-coded capacity of
`COLD_LOG_MEMO_MAX_ENTRIES = 2`. Two slots are not enough when a user moves between
three or four long sessions: every hop evicts the one before it, so coming back
costs a full decode again. Measured on this profile:

- A 61.4 MB / B 57.8 MB / C 43.5 MB opened in order: 4374 / 3555 / 2687 ms
- A again: 7 ms (hit). B again: **3329 ms** — B had been evicted by C

`lib/memo-budget.js` replaces only the eviction policy: a byte budget with LRU
(default 1500 MB) instead of two entries. The cached values are still the host's
own frozen objects; eviction drops a reference, it never mutates anything, and the
`revision` comparison that guards reuse is untouched. A heap-pressure sweep after
each insert trims back to half the budget if `heapUsed` passes a high-water mark
(default 3000 MB).

Measured with five of the largest sessions, second pass in order:

| | A 61.4 MB | B 57.8 MB | C 43.5 MB | D 41.0 MB | E 28.8 MB |
|---|---|---|---|---|---|
| host (2 entries) | 7 ms | **3329 ms** | **2687 ms** | — | — |
| 1500 MB budget | 9 ms | 7 ms | 8 ms | 7 ms | 7 ms |

Hit rate goes from 2/5 to 5/5; `heapUsed` peaks at 1380 MB of a 4192 MB limit.
Residency is about 4.6 KB per event (61.4 MB / 78557 events grows the heap by 357 MB).

A CPU profile of four large opens (19219 ms sampled) shows what a hit avoids:

```
consumeEventLine  7726 ms  40.2%     decodeFrame   2957 ms  15.4%
GC                1464 ms   7.6%     freeze        1144 ms   6.0%
utf8Slice         1049 ms   5.5%     row checks     243 ms   1.3%
```

First-paint trimming now also drops `job/registered` and `job/settled` `label` —
the tool command text, which the `tool/call` of the same turn already carries
verbatim — and their `owner`, which is always the session's own id. Neither type has
any renderer in the client: of the 19 files that mention them, only the API
controller's known-type allowlist includes them. Across eight large sessions the
tail window goes from 2221 KB to 1105 KB (50.2%); `job.label` alone accounts for
75 KB of a 950 KB sample.

Collapsed tool details are deliberately left intact. `tool/call.arguments` and
`tool/result.content` are what the collapsed row itself renders — `deriveSummary()`
in the tool UI parses `argsRaw` and falls back to `firstLine(argsRaw)`. And because
this plugin discards the host's full opening to avoid a duplicate decode, the tail
window is the only copy the client ever gets: truncating those fields would leave
an expanded tool card permanently empty.

History paging no longer rewrites the returned page. The client's `native`
consumption branch performs no anchor compensation and relies on the browser's
`overflow-anchor`, which the same file sets to `none` while scroll motion is
active; the two together made upstream scrolling jump. `historyRewrite` defaults
to `false` and only the timing probes remain.

Also fixed: `memo-budget` located the host object by a static prototype walk, which
produced a `MEMOBUDGET-SKIP` after a hot reload. It now anchors on the prototype
that owns `open` (the path `profile.js` uses) and falls back through three more
strategies, logging the whole prototype chain when none match.