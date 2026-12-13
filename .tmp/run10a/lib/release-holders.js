/**
 * 滑窗事件持有者清理：把 `coldLogMemo` / 观测缓存里的事件引用放掉。
 *
 * ## 状态：**未被任何代码调用，不要接入**
 *
 * 接入前提是「存在一个真正持有全量事件的接手方」。`lib/range-reader.js` 只缓存
 * 帧索引、不缓存事件，因此不满足。在满足之前接入会让宿主反复重解码：线上实测
 * `PROFILE-OPEN` 从 22 次/28 分钟涨到 482 次/7.4 分钟，进程在 heap 3,865 MB 处
 * `semi-space copy Allocation failed` 崩溃。
 *
 * ## 观测事实（仍然成立）
 *
 * 事件对象同时被三处持有，且**是同一批对象**（实测 `log[0] === stored.events[0]`）：
 *
 * | 持有者 | 位置 |
 * |---|---|
 * | `Session.log` | `dsh-session`，滑窗已清 |
 * | `coldLogMemo` | `persistence.coldLogMemo: Map<id, stored>`，`stored.events` |
 * | `entry.events` | `sessionQuery._observations.cache: Map<id, entry>` |
 *
 * 实测（_window-share-proof.mjs）：
 *
 *   清槽（memo 仍持有 93,300 条）= 511.2 MB   ← 一分没降
 *   断掉所有外部引用后           =  11.4 MB   ← 真正释放 500 MB
 *
 * 即：滑窗想省的内存会被这两个额外持有者钉住。这是**收益口径**的事实，
 * 不等于「应该删它们」——删除的代价是宿主重新解码。
 *
 * ## 源码证据链
 *
 *   1. persistence-jsonl:2322  freezeStoredEvents(events)
 *        → Object.freeze(events)，返回 { eventState: 'shared-frozen', events }
 *   2. persistence-jsonl:2790  this.memoizeStoredLog(id, stored)
 *        → coldLogMemo.set(id, stored)
 *   3. session-query:400       const seed = loaded.events
 *   4. session-query:417       events: Object.freeze(seed)
 *   5. session:520              mode === 'snapshot' ? snapshotJsonValue(source) : source
 *   6. session:537              this.log.push(snapshot)
 *
 * ## 满足前提后的接入方式
 *
 *   - `coldLogMemo`：`delete(id)`，宿主 `readStoredLog` 未命中会走磁盘重读。
 *   - `entry.events`：仅当 `refs === 0` 时删整个 cache 条目；`refs > 0` 跳过。
 */

/**
 * 清理一个会话在两个宿主缓存里的事件引用。
 *
 * @param {object} options - 参数。
 * @param {object} options.sessionQuery - `ctx.sessionQuery`（内部 `_observations.cache`）。
 * @param {object} options.persistence - `ctx.sessionPersistence`（内部 `coldLogMemo`）。
 * @param {string} options.sessionId - 会话 id。
 * @param {boolean} options.force - 忽略 refs 检查（仅回盘已就绪时用）。
 * @returns {{ memoCleared: boolean, entryCleared: boolean, refs: number }} 清理结果。
 */
export function releaseEventHolders({ sessionQuery, persistence, sessionId, force = false }) {
  const result = { memoCleared: false, entryCleared: false, refs: -1 }
  const id = String(sessionId)

  // ---- 持有者 ②：persistence.coldLogMemo ----
  const memo = persistence?.coldLogMemo
  if (memo !== null && memo !== undefined && typeof memo.delete === 'function') {
    try {
      if (memo.has(id)) {
        memo.delete(id)
        result.memoCleared = true
      }
    } catch {
      // 字段不可写或结构不符：当作没有这个持有者。
    }
  }

  // ---- 持有者 ③：sessionQuery._observations.cache ----
  const cache = sessionQuery?._observations?.cache
  if (cache !== null && cache !== undefined && typeof cache.get === 'function') {
    try {
      const entry = cache.get(id)
      if (entry !== undefined) {
        const refs = typeof entry.refs === 'number' ? entry.refs : 0
        result.refs = refs
        if (refs === 0 || force === true) {
          // 只清 events 引用，保留 entry 本身（session 字段等仍被宿主使用）。
          // 若宿主后续要 events，会走重新读取路径。
          entry.events = undefined
          result.entryCleared = true
          // refs === 0 时整个条目可直接淘汰，让它按 LRU 重新来过。
          if (refs === 0) cache.delete(id)
        }
      }
    } catch {
      // 结构不符，跳过。
    }
  }

  return result
}

/**
 * 批量清理（用于会话关闭/窗口化时）。
 *
 * @param {object} options - 参数，同 {@link releaseEventHolders}，但 sessionId 换成列表。
 * @param {Iterable<string>} options.sessionIds - 会话 id 列表。
 * @returns {{ memo: number, entry: number, skipped: number }} 统计。
 */
export function releaseManyEventHolders({ sessionQuery, persistence, sessionIds, force = false }) {
  let memo = 0
  let entry = 0
  let skipped = 0
  for (const id of sessionIds) {
    const r = releaseEventHolders({ sessionQuery, persistence, sessionId: id, force })
    if (r.memoCleared) memo += 1
    if (r.entryCleared) entry += 1
    else skipped += 1
  }
  return { memo, entry, skipped }
}
