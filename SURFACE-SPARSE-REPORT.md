# probe-surface-sparse（rc3 真实宿主 readSurface 稀疏验证）

## 运行

```
DSH_HOST_MODULES="G:/deepseek harness/.tmp/host-modules-rc3/dsh/node_modules/@deepseek-ai" \
  node tools/probe-surface-sparse.mjs
```

## 结果（2026-12-17，HEAD 4c3a71e 工作树）

- **ALL PASS**（8/8）
- packed data shell 建立：`packedApplied >= 1`
- `data.snapshotEvents(0,total)` 返回惰性壳视图（非全量真数组）
- 真实 rc3 `SessionQueryEngine.readSurface` 接受“壳信封 + surface 真身”数组，返回与无插件 baseline `JSON` 深度一致
- `total=3603`，`surface=1201`，`singleReads=1201`
- `sparseRangeCalls == sparseSeqs == surface 条数`，无全前缀读
- `sparseFailures=0`，单点耗时约 **63 ms**（内存 packed fixture；非真实磁盘 IO 口径）
- 由真实 `readSurfaceSparseStats` 计数，实际路径 `READ-SURFACE-SPARSE`，query-fast 未回退全量

## 口径说明

- 真实 rc3 `@deepseek-ai/dsh-session-query/lib/index.js` 的 `SessionQueryEngine`
- 真实 rc3 `dsh-session-data` 的 `ArraySessionData`
- 真实 packed data shell（`installWindowedLog({packedShell:true})` + tokenMeter 预热）
- 仅把引擎 `_corpus.load` 绑定为该 packed data 的 `snapshotEvents(0,total)` 壳载荷，模拟生产 data-shell corpus；原 `readSurface` 实现未 mock

## diag 干净 checkout 发现（未修 lib/工具）

不带本地 gitignored 的 7 个 lib js 时：

```
node tools/diag-codes.mjs --check
EXIT=1
CHECK FAIL：38 条违规
分类：json-orphan=38
```

前缀包括 `B`（base-seq）、`CH`（checkpoint-scheduler）、`L`（lazy-decode）、`LA`（lazy-session）、`LI`（list-artifacts-cache）、`SC`（scan-index）等。
原因：`diag-codes.json` 在上游生成时包含了本地 ignored 文件的码表条目，干净 checkout 下这些文件不存在 → json-orphan。

## 建议的安全修法（不伪造通过）

1. **工具侧（推荐）**：`tools/diag-codes.mjs` 扫描文件时读取 `.gitignore`，排除未 tracked 的 ignored JS；这样干净 checkout `--check` 与本地 ignored 文件场都一致。
2. 生成侧：由 lead 在带全部 ignored 文件的机器上重跑 `--write`，并决定它们是否应纳入仓库（当前不应 commit ignored 文件）。
3. 不建议手工删 json 条目：下次 `--write` 会重新生成，且本地/CI 文件集合不一致会复发。
