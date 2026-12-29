# dsh-session-firstpaint

> 给 DeepSeek Harness 的冷会话加速插件：**首屏尾部优先**（只解压日志尾部若干 zstd 帧就交出首屏快照，完整读取转后台）+ **列式紧凑日志**（旧事件槽位换成列存）+ 写盘守卫与来源证明。卸载/热重载即还原，不改宿主的读写语义。

当前版本 **0.6.1**（`package.json`）。历史与论证留在 [CHANGELOG.md](CHANGELOG.md)、[DECISIONS.md](DECISIONS.md)。

## 它解决什么

- 打开大会话时不用从头解压整份日志：先读尾部帧交出首屏，其余转后台。
- 常驻内存不为「几乎不读的旧事件」付全价：旧槽位可由窗口化或列存接管。
- 写盘永不变形：任何优化容器在落盘前都会被写守卫换回真身，拿不到真身就拒写该批。

本插件只做**读路径与内存**的优化，**不改写盘格式、不改变宿主 API 语义**。

## 安装 / 启停

本包是 **bundle 型插件**，装载只认 profile `package.json` 的 `dsh.profile.bundles`（`package.json` 里声明了 `dsh.bundle.patch: ./cordis.patch.yml`）。

1. 让包在 profile 里可解析：profile `package.json` 的 `dependencies` 加 `"dsh-session-firstpaint": "link:<本包路径>"`（或 `file:` / npm 版本号），并在 profile 目录用宿主自带 pnpm 装一次。
2. 把包名登记进 **`dsh.profile.bundles`**：

   ```json
   {
     "dependencies": { "dsh-session-firstpaint": "link:<本包路径>" },
     "dsh": { "profile": { "bundles": ["@deepseek-ai/dsh-base", "…", "dsh-session-firstpaint"] } }
   }
   ```

3. **重启 DSH**（`dsh.profile.bundles` 的变化不是热重载）。

> 只改 profile 的 `cordis.patch.yml`（加 `- id: session-firstpaint` 等）、只做 junction、只在 `dependencies` 里写 `link:` 都**不会**装载 —— 必须进 `dsh.profile.bundles`。`plugin-manager` 只对「本次 install 新加的依赖」自动登记，用 `link:`/手改依赖时不会替你登记。

**配置覆盖**放在 profile 的 `cordis.patch.yml`（这里只管 config，不管装载）：

```yaml
- id: session-firstpaint
  name: dsh-session-firstpaint
  config:
    maxMessages: 80
    windowEnabled: true
```

**停用**（不改代码）：同一条目加 `disabled: true`。热重载会把宿主原型方法换回原实现。

```yaml
- id: session-firstpaint
  disabled: true
```

## 关键配置

| 键 | 默认 | 说明 |
|---|---|---|
| `windowEnabled` | **false** | 窗口化开关：旧事件槽位清空、只驻留尾部窗口。默认关（窗口语义影响所有读历史的宿主插件）；`DSH_FIRSTPAINT_WINDOW=1` 可开。 |
| `windowEvents` | 2000 | 尾部窗口事件数，已降级为**下限保护**；实际保留集按 surface 节点 ∪ 下限 ∪ 活跃尾部。 |
| `sessionDataView` | 随优化通道开启 | `false` 跳过宿主 `SessionData` 原型的惰性视图补丁，供依赖原生数组的插件使用。窗口化、`compactEnabled` 和 `packedShell` 全关时自动跳过。仅影响数据类的全量快照和委托给它的 `readEvents()`，不改变已窗口化或已装壳实例的专用读口。 |
| `compactEnabled` | **true** | 列式紧凑日志：旧槽位换成列存。`false` 或 `DSH_FIRSTPAINT_COMPACT=0` 关闭。 |
| `compactMinEvents` | 3000 | 低于该事件数不建列存（与窗口化的 `MIN_EVENTS` 同门槛）。 |
| `compactLru` | 2000 | 列存事件 LRU 容量（宿主按 seq 同一性判定需要它）。 |
| `canarySessionIds` | **不限制**（未配置/空数组） | 单会话灰度名单。非空时**只有命中的会话**才允许尝试 window / packed / compact，其余走原始完整读路径、数据不变。完整 id 精确匹配，项以 `*` 结尾才按前缀。只限制「谁允许尝试」，不改优先级：0.3.0 下仍是 window 优先于 compact，单会话测列存仍需 `windowEnabled:false`。 |
| `fastRestore` | true | fork/restore 快路径（共享已冻结 seed，跳过逐条深拷贝），与窗口化正交。 |
| `maxMessages` / `turnWindow` / `turnMinMessages` / `turnMaxTurns` | 50 / 3 / 20 / 4 | 首屏消息上限与按整轮对齐的轮数/阈值。 |
| `memoBudgetMb` / `memoHeapHighWaterMb` / `heapGuardMb` | 900 / 2600 / 2800 | 解码缓存字节预算；堆高水位兜底阀（把缓存砍半）；超过阈值强制一次全量 GC 的水位。 |
| `prefetchMessages` / `prefetchBudgetKb` / `prefetchDelayMs` | 2 / 8192 / 30000 | 启动后预缓存的消息数与内存上限、延迟。 |
| `keepFloorEvents` | 300 | 尾部真身下限（防 surface 过少时退化）。 |
| `sessionsRoot` | `$DSH_HOME/sessions` | 写盘守卫与区间读取定位会话文件用；不传会退化。 |

常用环境变量：`DSH_FIRSTPAINT_WINDOW=1`（开窗口化）、`DSH_FIRSTPAINT_COMPACT=0`（关列存）、`DSH_FIRSTPAINT_PACKED=0`（关 packed 骨架）、`DSH_HOME`（诊断日志与会话根目录基准，默认 `~/.dsh`）。

## 核心机制

- **首屏 tail-first**：冷会话只解压尾部若干 zstd 帧即可交出首屏快照，完整读取转后台，不阻塞首屏。
- **列式紧凑日志（compact）**：只对**只读会话**接管 `log`，旧槽位换成列存 + 保留集真身 + 真尾数组；`seq` 与下标契约仍成立，被任意消费者的直接读由保留集兜住。
- **窗口化（windowed）+ packed**：把旧事件槽位换成骨架/壳（无载荷但有 seq/type/time），真身留在磁盘按需回盘。同一会话只命中一条通道。
- **写守卫**：骨架/壳**绝不允许落盘**；`persistBatch`/`materialize`（不经 `prepare` 的写路径）与 seed 回补两道都守；补不到真身就拒写该批（`SFP-WRITEGUARD-CHAIN-INVALIDATED` 类码可定位）。写链带 5 s 看门狗，**I/O 已完成但结果投递被推迟**时不再误判超时（先让出事件循环再重查，已结算只记宽恕）。
- **来源证明（provenance）**：fork/create 的继承前缀必须能被证明属于哪个父会话 —— boundary（seq/type/time + 内容）加**完整继承前缀逐 seq 比较**（磁盘真身优先，缺失/骨架时用活会话可比真身补充）；等价多候选确定性取一，证明不了就 fail-closed 拒绝建会话，绝不把继承段当自有段。
- **内存预算**：解码缓存字节预算 + 堆高水位兜底阀（缓存砍半）+ 强制 GC 水位，多级不同性质的手段叠加；常驻是 Θ(n)（宿主 `seq = log.length` 稠密数组契约强制），插件只能压斜率、不能消除。

## 验证状态与证据边界

证据分四级（逐版本见 [CHANGELOG.md](CHANGELOG.md) 对应版本节）：

- **真机已验证**：真实 DSH 桌面进程 + 真实会话副本；
- **宿主模块离线验证**：Node 进程加载拆包宿主模块 + 真实 Session/SessionData/真实后端，但不是桌面进程；
- **离线 probe 通过**：本仓库探针全绿，**不构成真机验收**；
- **未验证**：没有对应证据。

**0.6.1 当前状态**：本树**没有做过完整真机回归**。可用证据是本仓库的离线 `test.mjs`（全通过、跳过 2 项）与各探针（含部分在宿主模块离线进程里的 e2e）。历史真机结论只覆盖更早的适配段，不能外推到 0.6.1。

## 已知残余（不要当成已修）

- **真实 DSH 崩溃 / 强杀后的重复尾部场景未隔离复现**，因此不能作为「已修复」的证明；当前是 fail-closed 加宽恕计数兜住，不是根因消除。
- **列存的单会话灰度未默认配置**：`canarySessionIds` 是提供的开关而非默认策略，默认仍是所有会话都参与优化；想在单会话上观察列存需自行配置并同时关掉 `windowEnabled`。
- **0.6.0 遗留缺口未闭合**：表外类型空正文只能由写守卫 fail-closed 兜底；`compact-container` 的索引描述符是 accessor（直接读 `.value` 的复制工具拿不到事件）；容器拒绝稀疏写/扩长且 delete 为安全 no-op，属于无洞/`seq=下标` 契约的有意取舍。
- **未做单帧耗时自适应**：readSession 回填的分帧粒度是常量，超大单条事件或极慢宿主回调下仍可能超帧预算。

## 诊断与回归

- 诊断线：插件把 `SFP-*` / `WINDOW-*` / `PACKED-*` / `WRITEGUARD-*` / `COMPACT-*` 等埋点写进 `$DSH_HOME/session-firstpaint.log`（内存缓冲 + 批量落盘）；排障先按码检索。
- 单测：`node test.mjs`（宿主模块缺失时会跳过宿主契约段）。
- 探针：`tools/` 下按主题分文件（写链/写守卫/列存/窗口化/来源证明/灰度等），每个探针自带 PASS/FAIL 汇总行；例如 `node tools/probe-canary-sessions.mjs`。
- 包内容自检：`npm pack --dry-run`（`tools/` 不进包）。
- 代码级回归：`node tools/diag-codes.mjs --check`（诊断码唯一性与登记一致性）。

## 文档

- [CHANGELOG.md](CHANGELOG.md)：逐版本变化、证据等级、验证边界与已知残余。
- [DECISIONS.md](DECISIONS.md)：设计取舍与已证否路线（为什么不做某条路）。
- [MERGE-POLICY.md](MERGE-POLICY.md)：合并与发布纪律。

## 许可

MIT（见 `package.json`）。
