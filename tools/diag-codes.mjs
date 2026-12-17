#!/usr/bin/env node
/**
 * tools/diag-codes.mjs —— **位移码**（displacement code）工具
 * ============================================================================
 *
 * 用户硬要求：「抛的错误不能是泛指，必须有唯一诊断码」「要有位移码比如 000af 这样，
 * 能直接定位到代码位置」。这个工具就是那条要求的落地件：**输入一个码，一步跳到源码行**。
 *
 * ## 一、码的格式
 *
 *     <文件标识><5 位大写十六进制位移>
 *
 *   - 文件标识：见下表（`--list` 也会打印实际推导出的整张表）；
 *   - 位移：**该抛错/诊断点在源码里的字节偏移**（不是行号、不是序号）。
 *     5 位十六进制 = 0..0xFFFFF = 1,048,575 字节，当前最大文件约 174 KB，够用且短。
 *     超过 0xFFFFF 的文件会被 `--check` 判为 `overflow` 并拒绝写入（绝不截断，
 *     截断必然产生同码重复）。
 *
 *   | 标识 | 文件                | 标识 | 文件                |
 *   |------|---------------------|------|---------------------|
 *   | W    | windowed-log.js     | A    | shell-shape.js      |
 *   | S    | slim-events.js      | D    | shell-sidecar.js    |
 *   | I    | index.js            | V    | compact-view.js     |
 *   | G    | write-guard.js      | H    | history-cap.js      |
 *   | P    | packed-shell.js     | T    | tail-read.js        |
 *   | C    | compact-container.js| 其余 | 由文件名推导：首字母 →（冲突时）
 *   | R    | range-reader.js     |      | 首字母+第二字母 →（再冲突）加序号
 *   | F    | profile.js          |      |                     |
 *
 *   **两个码并存**：
 *   - 位移码（本工具生成、写回源码槽位、进 diag-codes.json）= 定位用，随代码变动；
 *   - 可读原因码（如 `SFP-MODEL-SELECTION-EMPTY`）= 人写的，写在错误消息/诊断文案里，
 *     跨版本可检索。工具会把锚点行里出现的 `SFP-...` 抽出来存进 json 的 `reason` 字段，
 *     所以两者自动配对，不需要人工维护第二张表。
 *
 * ## 二、分配规则（为什么必须机器生成）
 *
 *   1. 位移 = **槽位规范化之后**的字节偏移。规范化文本 = 每个锚点行尾都带一个
 *      **定宽**槽位 ` //#FSP:XXXXX`（13 字节，ASCII）。
 *      定宽的后果：改写槽位内容不改变任何后续字节的偏移 → 重复运行 `--write`
 *      不会产生“写一次全变一次”的churn，工具是幂等的。
 *   2. 槽位写在哪：**锚点语句所在行的行尾**（`throw ...` 那一行 / `diag(...)` 那一行）；
 *      若锚点行的行尾**落在多行模板/字符串/块注释内部**（在那里续注释会污染字符串内容），
 *      则把槽位**下推到该语句的结束行**（见下面第 5 条）。`slotLine` 就是这个落点：
 *      默认 = 锚点行，下推时 > 锚点行。
 *      `--write` 只做两件事：① 删除该行已有的旧槽位；② 在行尾续上定宽槽位。
 *      句法上是行注释，**不改变任何运行语义**（除了 diag 行的行长）。
 *   3. 为什么手写一定会失效：码 = 字节偏移。你在锚点**上面**加一行注释、删一行空行、
 *      或把某个变量名改长 1 字节，后面所有锚点的偏移就全变。手写第一次编辑就错，
 *      而且错得“看起来像对”（码格式合法、能查到某个行，但不是那一行）。所以：
 *      **码只能由本工具按当前源码重新生成，人只写原因码。**
 *   4. 一个码 = 一个锚点。同一行出现两个锚点（`if (x) throw ...; diag(...)`）时无法
 *      共用一个行尾槽位 → `--write` **整体拒绝**并列出这些行（fail-closed），
 *      `--check` 记为 `multi-anchor-line` 违规。请先把它们拆成两行。
 *      同理，两个锚点被下推到**同一行**（`slot-collision`）也整体拒绝。
 *   5. 行尾落在字符串/模板字符串/块注释里的行（例如多行模板）**不**在该行写槽位
 *      （写进去会**污染字符串内容**）——改为**向下推语句结束行**：从锚点行往下，
 *      取第一行满足「行尾在代码态 + 不是续行反斜杠 + 以 `;` `)` `}` `]` `` ` `` 收尾」
 *      的行作为 `slotLine`。找不到这样的行 → `unsafe-line` → 整次 **REFUSE**
 *      （fail-closed 不放宽：宁可不写，也不猜一个会写坏源码的落点）。
 *   6. 同命名空间但**不合定宽规范**的旧标记（如手写的 ` //#FSP:0FS01`，5 位但不是十六进制）
 *      视为「旧槽位」在写入前回收：它们会让词法扫描器把该行行尾判成「在行注释里」
 *      （于是整行被误判 unsafe），回收后该行恢复成普通代码行，槽位可以正常落在行尾。
 *   7. 消息里的**成品码**（形如 `[W18F6F]`）是 `--fill-placeholders` 一次性写进字符串的，
 *      `--write` **不会**刷它 —— 源码一变偏移，它就变成"死码"（运行时打印出来 `--lookup`
 *      查不到）。因此：`--refresh-codes` 按所属锚点当前码**等长**刷新它们（幂等）；
 *      `--check` 把查不到（`message-code-dead`）或与所属锚点不一致（`message-code-stale`）
 *      判为**硬违规**。多锚点**共用同一模板**时（如 `windowed-log.js` 的
 *      `modelSelectionLine`）填任何单码都是错归因 → 工具**拒绝刷新**；
 *      正确做法是从模板里删掉 token（位移定位靠各调用点自己的行尾槽位）。
 *
 * ## 三、工具会改源码的哪一处（精确说明）
 *
 *   只改**槽位行**（默认就是锚点行；锚点行行尾不安全时下推到语句结束行），且只改行尾：
 *       - <原行内容>                       →  <原行内容> //#FSP:W00B2D
 *       - <原行内容> //#FSP:W00B2D（旧）    →  <原行内容> //#FSP:W00C11（新，按新偏移）
 *       - <原行内容> //#FSP:0FS01（手写不合规）→  <原行内容> //#FSP:P00A1F（回收后重写）
 *   除此之外不动一个字节：不改缩进、不改引号、不改 EOL（保留 CRLF/LF）、不动文件其余部分。
 *   `lib/vendor/persistence-jsonl.js` 是宿主代码拷贝，**永远不扫、不写**。
 *
 * ## 四、子命令
 *
 *   node tools/diag-codes.mjs --write        生成/刷新槽位与 diag-codes.json（幂等）
 *   node tools/diag-codes.mjs --check        校验（①每抛错点有码 ②无同码重复
 *                                            ③偏移与 json 一致 ④json 无孤儿码）
 *   node tools/diag-codes.mjs --lookup W001AF 输入码 → 文件:行号（line 与 slotLine）+ 函数 + 源码原文
 *   node tools/diag-codes.mjs --refresh-codes [--dry-run]
 *                                            刷新**消息内已填**的位移码：token 与所属锚点当前码
 *                                            不一致时**等长替换**（9 字节，不动偏移，幂等）；
 *                                            落在共享模板里的 token 拒绝刷新（fail-closed，见 §二 7）
 *   node tools/diag-codes.mjs --list         按文件列出已分配码 + 文件标识表
 *   node tools/diag-codes.mjs --selftest     纯内存自测（不写盘）：验证 --write 幂等 + 结束行回退
 *
 *   退出码：0 = 通过；1 = 有违规；2 = 用法/内部错误。
 *
 * ## 五、已知限制（诚实清单，别当成“没有”）
 *
 *   - 词法扫描器不解析正则字面量：`/.../ ` 里若含 `'` `"`  `` ` `` 会被误判为字符串
 *     → 该行记为 `unsafe-line` 而不是写坏源码（保守方向）。当前仓库未见此形态（未逐条确认）。
 *   - 函数名是**启发式**（向上找 `function NAME` / `NAME = (` / `NAME(...) {`），
 *     找不到记 `(anonymous)`；`--lookup` 输出里带该标记即表示“未确认”。
 *   - 只认四类诊断函数：`diag` / `diagReject` / `vendorWarn` / `shellWarn`。
 *     新增别的诊断函数必须改 `DIAG_CALLEES`，否则 `--check` 看不见它。
 *   - 槽位只是**行注释**：它让“码→位置”可查，但**不会**把码放进 throw 的 message。
 *     要让运行时错误带上码，还需要第二步（见文件末尾 `## 六`）。
 *
 * ## 六、这个工具**还不能**让“唯一报错”达标
 *
 *   要做到「任何抛错都带唯一码」，还缺：
 *   (1) 批量 `--write`（本轮按 lead 要求未执行，避免与在跑的两个修复 agent 冲突）；
 *   (2) **码进 message**：把 `//#FSP:XXXXX` 升级为 `throw new Error('FSP-XXXXX ...')`
 *       或统一走 `fail(code, reason, detail)` 工厂（需要改 throw 表达式，属语义外改动，
 *       要单独一轮 + 全量测试）；
 *   (3) **接入关卡**：CI/提交钩子里跑 `--check`，且 `--check` 必须把
 *       “改了代码没重建码”当成硬失败（本工具已实现 ③）；
 *   (4) **原因码必填**：以 `SFP-` 前缀为唯一可读原因码规范，`--check --require-reason`
 *       把缺失原因码判为失败（本工具已支持该开关，默认不启用）。
 * ============================================================================
 */

import { readFileSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const CODES_PATH = join(ROOT, 'diag-codes.json')
const JSON_VERSION = 1

/** 槽位：**定宽**行尾注释。` //#FSP:` (8) + 5 hex = 13 字节，纯 ASCII。 */
const SLOT_HEAD = ' //#FSP:'
const SLOT_HEX_LEN = 5
const SLOT_PLACEHOLDER = '0'.repeat(SLOT_HEX_LEN)
const MAX_OFFSET = 0xFFFFF
const SLOT_END_RE = /[ \t]*\/\/#FSP:([0-9A-F]{5})[ \t]*$/u
/** 同命名空间但**不合定宽规范**的旧/手写标记（例如 `//#FSP:0FS01`）。**只用于写入前回收**，不参与校验。 */
const SLOT_STALE_RE = /[ \t]*\/\/#FSP:[0-9A-Za-z]{5}[ \t]*$/u
/** 可读原因码：SFP- + 大写段。 */
const REASON_RE = /SFP-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*/u
/** 全仓扫描用（带 `g`，逐行 reset 后使用）：把源码里出现的每个 `SFP-…` 原因码都收进 json 的 `reasonCodes`。 */
const REASON_SCAN_RE = /SFP-[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*/gu

/**
 * **显式登记的原因码**：源码里可能扫不到（动态拼接 / 只出现在不扫描的 vendor / 尚未落到任何行），
 * 但它们是"对外承诺过的唯一原因码"，必须能在 `diag-codes.json` 里查到。
 * `--write` 会把这些并入 `reasonCodes`（`declared: true`），因此"码 → json 可查"不再依赖
 * 它恰好出现在某条锚点行上。
 */
const DECLARED_REASON_CODES = [
  'SFP-PARALLEL-POOL-TRIPPED',
  'SFP-LOAD-DEDUPE-MISSING',
  'SFP-OPEN-SLOW',
  'SFP-CATCH-SUPPRESSED',
  'SFP-CATCH-SUPPRESSED-STATS',
  'SFP-SHELL-ROUTE-OVERRIDE',
  'SFP-SEED-MARK-NO-SOURCE',
  'SFP-LAZY-BATCH-READ-FAIL',
  'SFP-PROJ-HYDRATE-MATERIALIZE-FAIL',
  'SFP-WRITE-WEAK-SHELL-GUARD',
  'SFP-WRITE-LEGIT-EMPTY-INDEX',
  'SFP-WRITE-SHELL-REFUSED',
  'SFP-SLIM-MSGID-SYNTHETIC',
  'SFP-SLIM-SYNTHETIC-STATS',
  'SFP-PROMPT-RECEIPT-MATERIALIZE-THROW',
  'SFP-PROVENANCE-FP-MISMATCH',
]

/**
 * **消息内已填的位移码 token**（`[<文件标识 1-3><5 位十六进制>]`）。
 * 它是 `--fill-placeholders` / `--refresh-codes` 一次性写进消息字符串的成品码：
 * 定宽 9 字节（`[<SHIFT>]` 同宽），所以刷新可以**等长替换**、不动任何字节偏移。
 * 注意：`--write` 只刷行尾槽位，**不刷**这些 token —— 源码一改偏移它们就过期（死码），
 * 这就是 `--refresh-codes` 与 `--check` 的 `message-code-*` 判据存在的理由。
 */
const MESSAGE_CODE_RE = /\[([A-Z]{1,3}[0-9A-F]{5})\]/gu

/**
 * **成品码 token**（任意大写前缀 + 5 hex）：与 {@link MESSAGE_CODE_RE} 的区别是**前缀不限长度**。
 *
 * 码表里存在「字母对 + 5 hex」的非十六进制前缀（`CA02672` / `GC01685` / `PR0485B` / `SH…`），
 * 它们的渲染值 = 去掉**整个**前缀后的 5 位码（见 {@link codeHexOf}）。旧正则只认
 * `[A-Z]{1,3}[0-9A-F]{5}`，于是 `[I03DD4]` 的前缀 `I0` 被吃成「2 个字母」，hex 只剩四位
 * `3DD4` → 根本匹配不上（47 枚 message-code-dead 全部由此而来：0 枚被识别、0 枚被刷新）。
 * 前缀仍排除数字与下划线，避免把 `frames[index]`、`SKELETONS[seq]` 这类下标表达式误当 token。
 */
const TOKEN_RE = /\[([A-Z][A-Z_]*[0-9A-F]{5})\]/gu

/**
 * **单行字符串字面量**（`'…'` / `"…"` / 反引号无插值）：用来判断 token 是不是「吐出去的值」。
 *
 * 为什么需要它：某些 token 同时出现在 ①锚点语句里的 diag 模板 ②**函数返回值**
 * （`return { ok: false, reason: '… [PR02F22]' }`）。②不是消息模板，而是这个函数的**返回值**，
 * 调用方（`warm()` 的调用处 / PREFETCH-SKIP 之外的统计）会把它原样带出去 —— 抹掉 token
 * 会让运行期少一个可查码。所以刷新时**返回语句里的 token 一起刷**，不能只认「落在
 * 锚点语句内」的那一枚。
 */
const RAW_STR_RE = /'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/gu


/**
 * token → 成品位移码（去掉**整个**前缀，只留末尾 5 位 hex）。
 *
 * 例：`[I03DD4]` → `03DD4`；`[PR0485B]` → `0485B`；`[F06C7F]` → `06C7F`。
 *
 * 旧实现是 `token.startsWith(letter)` + `slice(letter.length)`，而 `letter` 是码表里的**文件前缀**
 * （`I` / `PR` / `GC`），header 里的 token 前缀却可能与它不同（历史遗留）。**渲染值只由 5 位 hex
 * 定义**，所以这里只取末尾 5 位——同一 token 在任何调用次序/任何文件里都得到同一个值。
 *
 * @param {string} token - 例如 `I0E48C`。
 * @returns {string} 5 位大写 hex。
 */
function codeHexOf(token) {
  return String(token).slice(-SLOT_HEX_LEN)
}

/** token 的前缀（渲染值之外的部分）；只用于报错文案。 */
function tokenPrefixOf(token) {
  return String(token).slice(0, Math.max(0, String(token).length - SLOT_HEX_LEN))
}

/** 语句收尾字符：只有行尾落在这些字符上（且行尾状态=code）的行才是安全的槽位落点。 */
const STATEMENT_TAIL_CHARS = new Set([';', ')', '}', ']', '`'])
/** 续行反斜杠：行尾 `\` 会把下一行并进当前语句/字符串，不能在那里续注释。 */
const CONTINUATION_RE = /\\[ \t]*$/u
/** 向下找「语句结束行」的最大搜索距离（病态文件不无限下探）。 */
const SLOT_SEARCH_LIMIT = 400

/** **消息内位移占位**：等待 --write 填码（与行尾 //#FSP:XXXXX 同一套编号体系）。 */
const MESSAGE_SLOT = '[<SHIFT>]'
const MESSAGE_SLOT_LEGACY = '[SHIFT]'

/** 诊断函数（只认这些；新增必须改这里）。 */
const DIAG_CALLEES = new Set(['diag', 'diagReject', 'vendorWarn', 'shellWarn'])

/** 固定文件标识（用户确认过的口径）。 */
const FIXED_LETTERS = new Map([
  ['windowed-log.js', 'W'],
  ['slim-events.js', 'S'],
  ['index.js', 'I'],
  ['write-guard.js', 'G'],
  ['packed-shell.js', 'P'],
  ['compact-container.js', 'C'],
  ['range-reader.js', 'R'],
  ['profile.js', 'F'],
  ['shell-shape.js', 'A'],
  ['shell-sidecar.js', 'D'],
  ['compact-view.js', 'V'],
  ['history-cap.js', 'H'],
  ['tail-read.js', 'T'],
])

/** 只扫这些：index.js + lib/*.js，**排除 lib/vendor/**（宿主拷贝）与 *.bak。 */
/**
 * 本工具的扫描范围：index.js + lib/*.js。
 *
 * 0.3.0 的本地工作树里可能有被 .gitignore 忽略的旧 lib JS（不在任何 clone 里）。
 * 它们若进入 diag-codes.json，干净 checkout 的 --check 会报 json-orphan。
 * 规则：只排除 **git 忽略的文件**；git check-ignore 默认不报告 tracked 文件
 * （即使 path 匹配 ignore pattern），所以已 tracked 文件会保留。
 */
function listSources() {
  const candidates = [join(ROOT, 'index.js')]
  const libDir = join(ROOT, 'lib')
  if (existsSync(libDir)) {
    for (const name of readdirSync(libDir).sort()) {
      if (!name.endsWith('.js')) continue
      if (name.includes('.bak')) continue
      candidates.push(join(libDir, name))
    }
  }
  return candidates.filter((p) => existsSync(p) && !isGitIgnored(relPath(p)))
}

/** 退出 0=git 忽略；1=未忽略；其它（非 git 环境/错误）按“不排除”保守处理。 */
function isGitIgnored(rel) {
  try {
    execFileSync('git', ['-C', ROOT, 'check-ignore', '-q', '--', rel], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

/** 按固定表 + 推导算法给每个文件一个标识（冲突时加长/加序号，确定性强）。 */
function buildLetterTable(files) {
  const table = new Map()
  const used = new Set()
  const basenames = files.map((f) => f.slice(f.lastIndexOf('\\') + 1).split('/').pop())
  // ① 先放固定表（顺序固定 → 结果可复现）
  for (const [name, letter] of FIXED_LETTERS) {
    if (!basenames.includes(name)) continue
    table.set(name, letter)
    used.add(letter)
  }
  // ② 其余按首字母 / 首字母+第二字母 / 加序号
  for (const name of basenames) {
    if (table.has(name)) continue
    const letters = name.replace(/[^A-Za-z0-9]/gu, '').toUpperCase()
    const candidates = []
    if (letters.length >= 1) candidates.push(letters[0])
    if (letters.length >= 2) candidates.push(letters.slice(0, 2))
    if (letters.length >= 3) candidates.push(letters.slice(0, 3))
    let picked
    for (const candidate of candidates) {
      if (!used.has(candidate)) { picked = candidate; break }
    }
    if (picked === undefined) {
      let n = 2
      while (used.has(`${candidates[0]}${n}`)) n += 1
      picked = `${candidates[0]}${n}`
    }
    table.set(name, picked)
    used.add(picked)
  }
  return table
}

/** 相对路径（统一用 /，便于 json 跨平台比对）。 */
function relPath(abs) {
  return abs.slice(ROOT.length).replace(/^[\\/]+/u, '').replace(/\\/gu, '/')
}

/**
 * 词法状态扫描 + 锚点提取（单遍）。
 *
 * @param {string} text 已去掉旧槽位的「基准文本」。
 * @returns {{anchors:Array, lineStarts:number[], lineEndState:string[], eol:string}}
 */
function scan(text) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const anchors = []
  const lineStarts = [0]
  const lineEndState = []
  const stack = [] // 'tpl' | 'brace'
  let state = 'code'
  let i = 0
  let lineNo = 0
  const pushAnchor = (offset, kind, extra) => {
    anchors.push({ offset, kind, line: lineNo, col: offset - lineStarts[lineNo], ...extra })
  }
  while (i < text.length) {
    const ch = text[i]
    const nx = i + 1 < text.length ? text[i + 1] : ''
    if (ch === '\n') {
      lineEndState[lineNo] = state
      // 行注释在行尾结束：不重置会让扫描器永久停在 'line' 态（已踩过一次：
      // 第一个 `//` 之后整份文件都不再产生锚点，表现为“抛错点莫名只有 6 个”）。
      if (state === 'line') state = 'code'
      lineNo += 1
      lineStarts[lineNo] = i + 1
      i += 1
      continue
    }
    if (state === 'code') {
      if (ch === '/' && nx === '/') { state = 'line'; i += 2; continue }
      if (ch === '/' && nx === '*') { state = 'block'; i += 2; continue }
      if (ch === '\'') { state = 'single'; i += 1; continue }
      if (ch === '"') { state = 'double'; i += 1; continue }
      if (ch === '`') { state = 'template'; i += 1; continue }
      if (ch === '{') { stack.push('brace'); i += 1; continue }
      if (ch === '}') {
        if (stack[stack.length - 1] === 'brace') stack.pop()
        else if (stack[stack.length - 1] === 'tpl') { stack.pop(); state = 'template' }
        i += 1
        continue
      }
      // throw 锚点（关键字，只能出现在代码态）。必须两端都不是标识符字符：
      // 否则 `throw thrown` 会在 `thrown` 里再命中一次 → 同一行两个锚点（已踩过一次：
      // range-reader.js 的 `throw thrown` 被算成两个锚点）。
      if (ch === 't' && text.startsWith('throw', i)
        && !/[\w$]/u.test(text[i - 1] ?? '')
        && !/[\w$]/u.test(text[i + 5] ?? '')) {
        pushAnchor(i, 'throw')
        i += 5
        continue
      }
      // 诊断函数锚点：ident 后可选空白再 '('
      if (/[A-Za-z_$]/.test(ch) && !/[\w$]/.test(text[i - 1] ?? '')) {
        let j = i
        while (j < text.length && /[\w$]/.test(text[j])) j += 1
        const ident = text.slice(i, j)
        if (DIAG_CALLEES.has(ident)) {
          let k = j
          while (k < text.length && (text[k] === ' ' || text[k] === '\t')) k += 1
          if (text[k] === '(') pushAnchor(i, 'diag', { callee: ident })
        }
        i = j
        continue
      }
      i += 1
      continue
    }
    if (state === 'line') { i += 1; continue }
    if (state === 'block') {
      if (ch === '*' && nx === '/') { state = 'code'; i += 2; continue }
      i += 1
      continue
    }
    if (state === 'single' || state === 'double') {
      if (ch === '\\') { i += 2; continue }
      if ((state === 'single' && ch === '\'') || (state === 'double' && ch === '"')) state = 'code'
      i += 1
      continue
    }
    // template
    if (ch === '\\') { i += 2; continue }
    if (ch === '`') { state = 'code'; i += 1; continue }
    if (ch === '$' && nx === '{') { stack.push('tpl'); state = 'code'; i += 2; continue }
    i += 1
  }
  lineEndState[lineNo] = state
  return { anchors, lineStarts, lineEndState, eol }
}

/** 去旧槽位 + 保留 EOL（**含 CRLF 的 `\r`**：行模型是「`\n` 切分、`\r` 留在行内」）。 */
function stripSlots(lines) {
  let removed = 0
  let stale = 0
  const out = lines.map((line) => {
    const hadCr = line.endsWith('\r')
    const bare = hadCr ? line.slice(0, -1) : line
    if (SLOT_STALE_RE.test(bare)) {
      if (SLOT_END_RE.test(bare)) removed += 1
      else stale += 1
      const stripped = bare.replace(SLOT_STALE_RE, '')
      return hadCr ? `${stripped}\r` : stripped
    }
    return line
  })
  return { lines: out, removed, stale }
}

/** 去掉行尾 CR（`split(eol)` 后本不该有，防御混合 EOL）。 */
function bareLine(line) {
  const text = line ?? ''
  return text.endsWith('\r') ? text.slice(0, -1) : text
}

/**
 * 在行尾追加文本；若该行是 CRLF 行，则追加在 `\r` **之前**（保持该行 EOL 不变）。
 * 行模型统一为「`\n` 切分、`\r` 留在行内容里」，因此追加必须走这里而不是裸字符串拼接。
 *
 * @param {string} line 原文行（可能以 `\r` 结尾）。
 * @param {string} tail 要追加的文本（如行尾槽位）。
 * @returns {string} 追加后的行。
 */
function appendAtLineEnd(line, tail) {
  const text = line ?? ''
  return text.endsWith('\r') ? `${text.slice(0, -1)}${tail}\r` : `${text}${tail}`
}

/**
 * 找槽位落点（0-based 行号）：**该锚点语句的结束行**。
 *
 * - 锚点行行尾已在代码态（绝大多数情况）→ 就是锚点行自己；
 * - 否则（行尾在多行模板/字符串/块注释里，在那里续注释会**污染字符串内容**）
 *   → 从下一行起向下找第一行：`lineEndState === 'code'`（行尾不在字符串/注释里）
 *     + 不是续行反斜杠 + 行尾是语句收尾字符（`;` `)` `}` `]` `` ` ``）。
 * - 找不到 → 返回 `undefined`：调用方据此判 `unsafe` → 整次 **REFUSE**（fail-closed）。
 *
 * @param {string[]} baseLines 基准行（已去槽位；0-based）。
 * @param {string[]} lineEndState 每行行尾词法状态（来自 {@link scan}）。
 * @param {number} anchorLine 锚点行（0-based）。
 * @returns {number | undefined} 槽位行（0-based）。
 */
function findSlotLine(baseLines, lineEndState, anchorLine) {
  if (lineEndState[anchorLine] === 'code' && !CONTINUATION_RE.test(bareLine(baseLines[anchorLine]))) {
    return anchorLine
  }
  const limit = Math.min(baseLines.length, anchorLine + SLOT_SEARCH_LIMIT)
  for (let index = anchorLine + 1; index < limit; index += 1) {
    if (lineEndState[index] !== 'code') continue
    const line = bareLine(baseLines[index])
    if (CONTINUATION_RE.test(line)) continue
    const trimmed = line.replace(/[ \t]+$/u, '')
    if (trimmed.length === 0) continue
    if (!STATEMENT_TAIL_CHARS.has(trimmed[trimmed.length - 1])) continue
    return index
  }
  return undefined
}

/**
 * 从 `startIdx` 行开始的**语句结束行**（0-based）：行尾在代码态、且以语句收尾字符结束的第一行。
 * 与 {@link findSlotLine} 的区别：这里**不接受起始行本身**（除非它已经收尾），
 * 用来判断某个 token 是否还落在「所属锚点的那条语句」里。
 *
 * @param {string[]} baseLines 基准行（0-based）。
 * @param {string[]} lineEndState 每行行尾词法状态。
 * @param {number} startIdx 起始行（0-based）。
 * @returns {number | undefined} 语句结束行；找不到 `undefined`。
 */
function statementTailLine(baseLines, lineEndState, startIdx) {
  const limit = Math.min(baseLines.length, startIdx + SLOT_SEARCH_LIMIT)
  for (let index = startIdx; index < limit; index += 1) {
    if (lineEndState[index] !== 'code') continue
    const line = bareLine(baseLines[index])
    if (CONTINUATION_RE.test(line)) continue
    const trimmed = line.replace(/[ \t]+$/u, '')
    if (trimmed.length === 0) continue
    if (!STATEMENT_TAIL_CHARS.has(trimmed[trimmed.length - 1])) continue
    return index
  }
  return undefined
}

/**
 * 收集**代码态**里「消息内已填位移码」的 token 位置。
 *
 * 行首形态是 JSDoc/行注释/块注释的行整行跳过（文档里举的例子不算运行期消息）；
 * 这是启发式，与 `placeholderSitesOf` 同一套判据。
 *
 * @param {string[]} lines 基准行（已去行尾槽位）。
 * @returns {Array<{line:number, token:string}>} `line` 是 0-based。
 */
/**
 * **渲染值表**：码 → 去掉整个前缀后的 5 位码（见 {@link codeHexOf}）。
 *
 * O-06 的根因是「生成侧用前缀制、消费侧按 5 位渲染」两套口径各写一遍：同一个渲染值
 * 会来自两个不同前缀（`I0E48C` 与 `Q0E48C` → 都是 `0E48C`）。渲染值唯一性必须由
 * **同一张表**在一次扫描里判定（`--check` 与渲染相关判据共用它），不能每条判据各算各的。
 *
 * @param {Array<{code: string, file: string, line: number}>} anchors - 全部锚点。
 * @returns {Map<string, Array<{code: string, file: string, line: number}>>} 渲染值 → 使用它的锚点。
 */
function buildRenderTable(anchors) {
  const table = new Map()
  for (const anchor of anchors) {
    const rendered = codeHexOf(anchor.code)
    const list = table.get(rendered) ?? []
    list.push(anchor)
    table.set(rendered, list)
  }
  return table
}
function messageCodeSitesOf(lines) {
  const sites = []
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.includes('[')) continue
    const trimmed = line.trimStart()
    if (trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')) continue
    TOKEN_RE.lastIndex = 0
    let match
    while ((match = TOKEN_RE.exec(line)) !== null) {
      const token = match[1]
      sites.push({ line: index, token, code: codeHexOf(token), prefix: tokenPrefixOf(token) })
    }
  }
  return sites
}

/**
 * 收集一份源码里出现的**所有** `SFP-…` 原因码（含注释、消息、常量定义；不限于锚点行）。
 * 结果进 `diag-codes.json.reasonCodes`，让"码 → json 里可查"不依赖它恰好落在某条锚点行上。
 *
 * @param {string[]} lines 原文行（1-based 行号即 `index + 1`）。
 * @returns {Array<{code:string, line:number}>} 命中（按行序）。
 */
function reasonHitsOf(lines) {
  const hits = []
  for (let index = 0; index < lines.length; index += 1) {
    REASON_SCAN_RE.lastIndex = 0
    let match
    while ((match = REASON_SCAN_RE.exec(lines[index])) !== null) hits.push({ code: match[0], line: index + 1 })
  }
  return hits
}

/** 启发式取所在函数名。 */
function enclosingFunction(lines, lineIdx) {
  for (let i = lineIdx; i >= 0 && i > lineIdx - 4000; i -= 1) {
    const l = lines[i]
    let m = /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/u.exec(l)
    if (m !== null) return m[1]
    m = /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(/u.exec(l)
    if (m !== null) return m[1]
    m = /^\s{2,}([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*\{\s*$/u.exec(l)
    if (m !== null && !['if', 'for', 'while', 'switch', 'catch', 'return', 'function'].includes(m[1])) return m[1]
    m = /^\s*([A-Za-z_$][\w$]*)\s*:\s*(?:async\s*)?\(/u.exec(l)
    if (m !== null) return m[1]
  }
  return '(anonymous)'
}

/** 收集符号位（行首字节偏移）。 */
function lineStartBytes(lines, eol) {
  const starts = new Array(lines.length)
  let acc = 0
  for (let i = 0; i < lines.length; i += 1) {
    starts[i] = acc
    acc += Buffer.byteLength(lines[i], 'utf8') + Buffer.byteLength(eol, 'utf8')
  }
  return starts
}

/**
 * 分析一个文件：返回基准文本、锚点（含规范化后的字节偏移与码）、是否安全写槽位。
 *
 * @param {string} abs 绝对路径。
 * @param {string} letter 文件标识。
 */
/**
 * 收集**消息内占位**（` [<SHIFT>] `）的行号与归属。
 *
 * 分类仅靠行首形态（JSDoc/行注释/块注释 → comment，其余 → code）。这是**启发式**：
 * 若某行把占位写进 // 行注释之后再出现，会被误判为 code —— 当前仓库无此形态（未逐条确认）。
 *
 * @param {string[]} lines 基准行（已去行尾槽位）。
 * @returns {Array<{line:number, kind:'code'|'comment'}>} 占位点（line 为 1-based）。
 */
function placeholderSitesOf(lines) {
  const sites = []
  const forms = [
    { form: 'angle', token: MESSAGE_SLOT },
    { form: 'legacy', token: MESSAGE_SLOT_LEGACY },
  ]
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (!line.includes(MESSAGE_SLOT) && !line.includes(MESSAGE_SLOT_LEGACY)) continue
    const trimmed = line.trimStart()
    const isComment = trimmed.startsWith('*') || trimmed.startsWith('//') || trimmed.startsWith('/*')
    if (!isComment && /^const\s+SHIFT_TAG\s*=\s*'\[(<SHIFT>|SHIFT)\]'\s*$/u.test(trimmed)) continue
    for (const item of forms) {
      let at = line.indexOf(item.token)
      while (at >= 0) {
        sites.push({ line: index + 1, kind: isComment ? 'comment' : 'code', form: item.form })
        at = line.indexOf(item.token, at + item.token.length)
      }
    }
  }
  return sites
}

function analyzeFile(abs, letter) {
  const raw = readFileSync(abs, 'utf8')
  // **行模型必须与 scan() 一致**：scan 只按 `\n` 数行。若按「检测到的 EOL」切分，
  // 混合 EOL 的文件（实测 lib/profile.js：1 个 CRLF + 2420 个裸 LF）会只切出 2 行，
  // 而 scan 数出 2421 行 → anchors 行号越界 → `normLines[a.line]` 为 undefined →
  // `TypeError: Cannot read properties of undefined (reading 'slice')`（曾在这里崩）。
  // 统一：**按 `\n` 切分，`\r` 保留为行内容**（CRLF 行以 `\r` 结尾），join('\n') 与原文逐字节一致。
  const eol = '\n'
  const rawLines = raw.split('\n')
  const { lines: baseLines, removed, stale } = stripSlots(rawLines)
  const base = baseLines.join(eol)
  const { anchors, lineEndState } = scan(base)
  const placeholders = placeholderSitesOf(baseLines)

  // 每行锚点数（>1 无法共用行尾槽位 → fail-closed）
  const perLine = new Map()
  for (const a of anchors) perLine.set(a.line, (perLine.get(a.line) ?? 0) + 1)

  // 槽位落点：默认锚点行；锚点行行尾在多行模板/字符串/块注释里时，下推到语句结束行。
  for (const a of anchors) {
    a.slotIndex = findSlotLine(baseLines, lineEndState, a.line)
    a.lineUnsafe = lineEndState[a.line] !== 'code' || CONTINUATION_RE.test(bareLine(baseLines[a.line]))
  }

  // 一行只放一个槽位：两个锚点落到同一行 → 无法共存（fail-closed）
  const anchorsBySlot = new Map()
  for (const a of anchors) {
    if (a.slotIndex === undefined) continue
    const list = anchorsBySlot.get(a.slotIndex) ?? []
    list.push(a)
    anchorsBySlot.set(a.slotIndex, list)
  }

  // 规范化文本：每个**槽位行**行尾续一个**定宽**占位槽位（不是锚点行 —— 下推时两者不同）
  const normLines = baseLines.slice()
  for (const [lineIdx] of anchorsBySlot) {
    normLines[lineIdx] = appendAtLineEnd(normLines[lineIdx], `${SLOT_HEAD}${SLOT_PLACEHOLDER}`)
  }
  const byteStarts = lineStartBytes(normLines, eol)

  const result = []
  for (const a of anchors) {
    const slotLine = a.slotIndex === undefined ? undefined : a.slotIndex + 1
    const normLine = normLines[a.line]
    const prefix = normLine.slice(0, a.col)
    const byteOffset = byteStarts[a.line] + Buffer.byteLength(prefix, 'utf8')
    const code = letter + byteOffset.toString(16).toUpperCase().padStart(SLOT_HEX_LEN, '0')
    const rawLine = rawLines[a.line] ?? ''
    const bareRaw = bareLine(rawLine)
    const reasonMatch = REASON_RE.exec(bareRaw)
    result.push({
      file: relPath(abs),
      letter,
      code,
      byteOffset,
      line: a.line + 1,
      slotLine,
      col: a.col + 1,
      kind: a.kind,
      callee: a.callee,
      fn: enclosingFunction(baseLines, a.line),
      reason: reasonMatch === null ? undefined : reasonMatch[0],
      source: bareRaw.trim().slice(0, 240),
      unsafe: a.slotIndex === undefined,
      lineUnsafe: a.lineUnsafe,
      multi: (perLine.get(a.line) ?? 0) > 1,
      slotShared: (anchorsBySlot.get(a.slotIndex)?.length ?? 0) > 1,
    })
  }
  return {
    file: relPath(abs),
    abs,
    eol,
    raw,
    rawLines,
    baseLines,
    lineEndState,
    anchors: result,
    removedSlots: removed,
    staleMarkers: stale,
    placeholders,
    messageCodes: messageCodeSitesOf(baseLines),
    reasons: reasonHitsOf(rawLines),
    overflow: result.filter((a) => a.byteOffset > MAX_OFFSET).length,
  }
}

function analyzeAll() {
  const files = listSources()
  const letters = buildLetterTable(files)
  const out = []
  for (const abs of files) {
    const base = abs.slice(abs.lastIndexOf('\\') + 1).split('/').pop()
    out.push(analyzeFile(abs, letters.get(base) ?? 'X'))
  }
  return { analyses: out, letters }
}

function sha256(text) {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** 组 diag-codes.json 的内容。 */
/**
 * 原因码索引：`SFP-…` → { declared, count, sites }。
 * 来源 = 源码全量扫描（`analyses[].reasons`，含注释/消息/常量）+ `DECLARED_REASON_CODES` 显式登记。
 * 目的：让"一个可读原因码是否存在于本仓"可机检，且不依赖它是否恰好落在锚点行上。
 *
 * @param {Array} analyses {@link analyzeAll} 的结果。
 * @returns {Record<string, {declared:boolean, count:number, sites:string[]}>} 排序后的索引。
 */
function buildReasonIndex(analyses) {
  const index = new Map()
  for (const a of analyses) {
    for (const hit of a.reasons ?? []) {
      const entry = index.get(hit.code) ?? { declared: false, count: 0, sites: [] }
      entry.count += 1
      const site = `${a.file}:${hit.line}`
      if (entry.sites.length < 20 && !entry.sites.includes(site)) entry.sites.push(site)
      index.set(hit.code, entry)
    }
  }
  for (const code of DECLARED_REASON_CODES) {
    const entry = index.get(code) ?? { declared: false, count: 0, sites: [] }
    entry.declared = true
    index.set(code, entry)
  }
  const sorted = [...index.keys()].sort()
  return Object.fromEntries(sorted.map((key) => [key, index.get(key)]))
}

function buildJson(analyses) {
  const codes = {}
  const sorted = analyses.flatMap((a) => a.anchors).sort((x, y) => (x.code < y.code ? -1 : 1))
  for (const a of sorted) {
    codes[a.code] = {
      file: a.file,
      byteOffset: a.byteOffset,
      line: a.line,
      slotLine: a.slotLine ?? a.line,
      column: a.col,
      function: a.fn,
      kind: a.kind,
      ...(a.callee === undefined ? {} : { callee: a.callee }),
      ...(a.reason === undefined ? {} : { reason: a.reason }),
      source: a.source,
    }
  }
  return {
    version: JSON_VERSION,
    tool: 'tools/diag-codes.mjs',
    slotFormat: `${SLOT_HEAD.replace(/^ /u, '')}XXXXX`,
    files: Object.fromEntries(analyses.map((a) => [a.file, { bytes: Buffer.byteLength(a.raw, 'utf8'), sha256: sha256(a.raw) }])),
    codes,
    reasonCodes: buildReasonIndex(analyses),
  }
}

// ---------------------------------------------------------------------------
// 子命令
// ---------------------------------------------------------------------------

function cmdWrite(options) {
  const { analyses } = analyzeAll()
  const problems = []
  let shifted = 0
  let reclaimed = 0
  for (const a of analyses) {
    const bySlot = new Map()
    for (const anchor of a.anchors) {
      if (anchor.multi) problems.push({ kind: 'multi-anchor-line', text: `${a.file}:${anchor.line} multi-anchor-line` })
      if (anchor.unsafe) {
        problems.push({
          kind: 'unsafe-line',
          text: `${a.file}:${anchor.line} unsafe-line（锚点行及后 ${SLOT_SEARCH_LIMIT} 行内找不到可安全续注释的语句结束行）`,
        })
      }
      if (anchor.slotLine !== undefined) {
        if (anchor.slotLine !== anchor.line) shifted += 1
        bySlot.set(anchor.slotLine, (bySlot.get(anchor.slotLine) ?? 0) + 1)
      }
    }
    for (const [slotLine, count] of bySlot) {
      if (count > 1) problems.push({ kind: 'slot-collision', text: `${a.file}:${slotLine} slot-collision(${count})（多个锚点落到同一槽位行，无法共存）` })
    }
    if (a.overflow > 0) problems.push({ kind: 'overflow', text: `${a.file} overflow(${a.overflow})` })
    reclaimed += a.staleMarkers ?? 0
  }
  const totalAnchors = analyses.reduce((n, a) => n + a.anchors.length, 0)
  if (options.dryRun) {
    // 干跑：**只报告不拒绝**，让 lead 能看到会写多少、哪些行写不了。
    const byKind = new Map()
    for (const p of problems) byKind.set(p.kind, (byKind.get(p.kind) ?? 0) + 1)
    console.log(`DRY-RUN --write：文件 ${analyses.length} 个、锚点 ${totalAnchors} 个（throw=${analyses.reduce((n, a) => n + a.anchors.filter((x) => x.kind === 'throw').length, 0)}）`)
    console.log(`         将写入 diag-codes.json 条目 ${totalAnchors} 条`)
    console.log(`         槽位下推（slotLine > line）${shifted} 个；回收不合规旧标记 ${reclaimed} 个`)
    console.log(`         无法写槽位 ${problems.length} 条：${[...byKind.entries()].map(([k, n]) => `${k}=${n}`).join(' ') || '0'}`)
    for (const p of problems.slice(0, 30)) console.log('  - ' + p.text)
    if (problems.length > 30) console.log(`  ... 其余 ${problems.length - 30} 条`)
    return problems.length === 0 ? 0 : 1
  }
  if (problems.length > 0) {
    console.error('REFUSE --write（fail-closed）：以下锚点无法安全写槽位')
    for (const p of problems.slice(0, 60)) console.error('  - ' + p.text)
    if (problems.length > 60) console.error(`  ... 其余 ${problems.length - 60} 条`)
    console.error('说明：multi-anchor-line 请拆行；unsafe-line 请把该抛错点改成单行（或让语句有可识别的结束行）；')
    console.error('      slot-collision 请把两个锚点拆到不同语句；overflow 请拆分文件。')
    return 2
  }
  let written = 0
  for (const a of analyses) {
    // 槽位写在 **slotLine**（默认锚点行；锚点行行尾不安全时是语句结束行）
    const bySlot = new Map()
    for (const anchor of a.anchors) bySlot.set(anchor.slotLine ?? anchor.line, anchor)
    const lines = a.baseLines.slice()
    for (const [line1, anchor] of bySlot) {
      const idx = line1 - 1
      lines[idx] = appendAtLineEnd(lines[idx], `${SLOT_HEAD}${anchor.code.slice(anchor.letter.length)}`)
      written += 1
    }
    const next = lines.join(a.eol)
    if (next !== a.raw) writeFileSync(a.abs, next, 'utf8')
  }
  // json 必须按**写后**的磁盘状态生成（含 sha256），否则 `files` 指纹一出生就是旧的。
  const after = analyzeAll()
  // ---- O-06 写入侧闸门：跨文件/跨前缀的**渲染值撞码**一律拒绝 ----
  // `--check` 已报 render-collision；这里把同一条判据前移到写入，避免「先写脏再报」。
  // 判据与 `--check` 共用 buildRenderTable，口径只有一份。
  const renderTable = buildRenderTable(after.analyses.flatMap((x) => x.anchors))
  const renderCollisions = [...renderTable.entries()].filter(([, list]) => list.length > 1)
  if (renderCollisions.length > 0) {
    console.error('REFUSE --write（fail-closed）：渲染值撞码（同一 5 位码来自不同前缀 → 日志无法区分来源）')
    for (const [rendered, list] of renderCollisions.slice(0, 30)) {
      console.error('  - ' + rendered + ' ← ' + list.map((x) => x.code + '@' + x.file + ':' + x.line).join(' | '))
    }
    console.error('说明：请统一前缀制（或改渲染规则），不要在撞码状态下写入。')
    return 1
  }
  const codesBefore = analyses.flatMap((a) => a.anchors.map((x) => `${x.code}@${x.file}@${x.slotLine ?? ''}`)).sort().join('\n')
  const codesAfter = after.analyses.flatMap((a) => a.anchors.map((x) => `${x.code}@${x.file}@${x.slotLine ?? ''}`)).sort().join('\n')
  writeFileSync(CODES_PATH, JSON.stringify(buildJson(after.analyses), null, 2) + '\n', 'utf8')
  console.log(`WRITE ok：槽位 ${written} 个（下推 ${shifted} 个，回收不合规旧标记 ${reclaimed} 个），文件 ${after.analyses.length} 个，diag-codes.json 已更新`)
  if (codesBefore !== codesAfter) {
    console.error('WRITE FAIL：写后重算的码/槽位行与写前不一致（--write 非幂等，请把这两次输出一起上报）')
    return 1
  }
  const codeCount = codesAfter.split('\n').filter(Boolean).length
  console.log(`IDEMPOTENT ok（写后重算 ${codeCount} 个码与写前逐字一致，slotLine 也一致）`)
  return 0
}

function cmdCheck(options) {
  const { analyses, letters } = analyzeAll()
  const violations = []
  const warnings = []
  const multiLines = []
  let throwTotal = 0
  let throwMissing = 0
  let throwStale = 0
  let diagTotal = 0
  let diagMissing = 0
  let slotShifted = 0
  let slotUnsafe = 0
  const seen = new Map()

  for (const a of analyses) {
    for (const anchor of a.anchors) {
      const isThrow = anchor.kind === 'throw'
      if (isThrow) throwTotal += 1
      else diagTotal += 1
      // 槽位在 **slotLine**（默认锚点行；锚点行行尾不安全时是语句结束行），不再要求同行
      const slotLine = anchor.slotLine ?? anchor.line
      if (slotLine !== anchor.line) slotShifted += 1
      if (anchor.unsafe) slotUnsafe += 1
      const line = a.rawLines[slotLine - 1] ?? ''
      const bare = line.endsWith('\r') ? line.slice(0, -1) : line
      const m = SLOT_END_RE.exec(bare)
      const where = `${anchor.file}:${anchor.line}`
      const whereSlot = slotLine === anchor.line ? where : `${where}→${slotLine}`
      if (m === null) {
        if (isThrow) { throwMissing += 1; violations.push(`missing-code ${whereSlot} kind=throw`) }
        else { diagMissing += 1; warnings.push(`missing-code ${whereSlot} kind=diag`) }
      } else if (m[1] !== anchor.code.slice(anchor.letter.length)) {
        if (isThrow) throwStale += 1
        violations.push(`stale-code ${whereSlot} slot=${m[1]} expect=${anchor.code.slice(anchor.letter.length)}`)
      }
      if (anchor.unsafe) warnings.push(`unsafe-line ${where}（找不到安全结束行 → --write 会拒绝）`)
      if (anchor.multi) { violations.push(`multi-anchor-line ${where}`); multiLines.push(where) }
      const list = seen.get(anchor.code)
      if (list === undefined) seen.set(anchor.code, [where])
      else list.push(where)
    }
    if (a.overflow > 0) violations.push(`overflow ${a.file} n=${a.overflow}`)
  }
  // ---- 写法未统一：[SHIFT] 也算违规（独立分类 placeholder-legacy-form）----
  let slotLegacyCode = 0
  let slotLegacyComment = 0
  for (const a of analyses) {
    for (const site of a.placeholders ?? []) {
      if (site.form !== 'legacy') continue
      if (site.kind === 'comment') slotLegacyComment += 1
      else slotLegacyCode += 1
      violations.push('placeholder-legacy-form ' + a.file + ':' + site.line + '（写法 [SHIFT] 未统一为 [<SHIFT>]）')
    }
  }
  const slotLegacyTotal = slotLegacyCode + slotLegacyComment
  const duplicates = [...seen.entries()].filter(([, list]) => list.length > 1)
  // ---- O-06：**渲染值撞码** ----
  // 码表里两族前缀并存（「字母 + 5 hex」的 `I0E48C` 与「字母对 + 5 hex」的 `Q0E48C`），
  // 消费侧（日志/排障）只看末尾 5 位 → 两个不同文件的码渲染成同一个 `0E48C`，
  // 日志里再也分不出来源。这里按**渲染值**做唯一性判定（与 codeHexOf 同一口径）。
  const renderTable = buildRenderTable(analyses.flatMap((a) => a.anchors))
  const renderCollisions = [...renderTable.entries()].filter(([, list]) => list.length > 1)
  for (const [rendered, list] of renderCollisions) {
    violations.push('render-collision ' + rendered + ' ← ' + list.map((x) => x.code + '@' + x.file + ':' + x.line).join(' | ')
      + '（同一渲染值来自不同前缀：日志/排障无法区分来源 → 统一前缀制或改渲染规则）')
  }
  // ---- O-07：同一行出现两个 //#FSP 槽位 ----
  // 一个逻辑锚点只能有一个行尾槽位。多出来的那个（例如锚点行已带槽位、又在下一行/同行
  // 再挂一个）会让「码 → 源码行」出现两套互相打架的指向。--write 侧已有 multi-anchor-line，
  // 但那条只覆盖「两个锚点在同一行」；这里补上「一行两个槽位注释」。
  const dualSlotLines = []
  for (const a of analyses) {
    for (let index = 0; index < a.rawLines.length; index += 1) {
      const bare = bareLine(a.rawLines[index])
      const hits = (bare.match(/\/\/#FSP:/gu) ?? []).length
      if (hits > 1) dualSlotLines.push(a.file + ':' + (index + 1) + '（' + hits + ' 个槽位注释）')
    }
  }
  for (const where of dualSlotLines) {
    violations.push('dual-slot-line ' + where + '（同一行挂了不止一个 //#FSP 槽位 → 一个锚点只许一个）')
  }
  // ---- 消息内占位 [<SHIFT>]：未填 => 失败（除非同行有 //#FSP 槽位，或所属锚点已填码）----
  let slotSitesCode = 0
  let slotSitesComment = 0
  let slotSitesCovered = 0
  const slotUnfilled = []
  for (const a of analyses) {
    for (const site of a.placeholders ?? []) {
      if (site.form === 'legacy') continue
      if (site.kind === 'comment') { slotSitesComment += 1; continue }
      slotSitesCode += 1
      let owner
      for (const anchor of a.anchors) {
        if (anchor.line <= site.line) owner = anchor
        else break
      }
      const bareOf = (line1) => {
        const line = a.rawLines[line1 - 1] ?? ''
        return line.endsWith('\r') ? line.slice(0, -1) : line
      }
      const ownFilled = SLOT_END_RE.test(bareOf(site.line))
      // 占位与码按**锚点对象**配对：占位在锚点行里，码取该锚点 slotLine 上的槽位
      const ownerFilled = owner !== undefined && SLOT_END_RE.test(bareOf(owner.slotLine ?? owner.line))
      if (ownFilled || ownerFilled) { slotSitesCovered += 1; continue }
      slotUnfilled.push(`${a.file}:${site.line}`)
      violations.push(`placeholder-unfilled ${a.file}:${site.line}（消息内 [<SHIFT>] 未填且所属锚点无 //#FSP 码）`)
    }
  }

  // ---- 消息内**已填**位移码：必须①在 json 里查得到 ②等于所属锚点的当前码 ----
  // `--write` 只刷行尾槽位，不刷消息里的 token；源码一改偏移它们就变成"死码"
  // （运行时打印出来查不到 / 指到别处）——这里把它变成硬违规。
  // 渲染值集合：token 只认末尾 5 位 hex（见 codeHexOf），所以查表也必须按渲染值查。
  const RENDERED_CODES = new Set(analyses.flatMap((a) => a.anchors.map((x) => codeHexOf(x.code))))
  let messageCodeTotal = 0
  let messageCodeDead = 0
  let messageCodeStale = 0
  for (const a of analyses) {
    for (const site of a.messageCodes ?? []) {
      messageCodeTotal += 1
      const line1 = site.line + 1
      let owner
      for (const anchor of a.anchors) { if (anchor.line <= line1) owner = anchor; else break }
      const rendered = RENDERED_CODES.has(codeHexOf(site.token))
      if (!rendered) {
        messageCodeDead += 1
        violations.push(`message-code-dead ${a.file}:${line1} [${site.token}] → 渲染值 ${codeHexOf(site.token)}（运行期会打印，但 diag-codes.json 查不到 → 跑 --refresh-codes）`)
      } else if (owner !== undefined && codeHexOf(site.token) !== codeHexOf(owner.code)) {
        messageCodeStale += 1
        violations.push(`message-code-stale ${a.file}:${line1} [${site.token}] expect=${codeHexOf(owner.code)}（锚点 L${owner.line} → 跑 --refresh-codes）`)
      }
    }
  }

  // diag-codes.json 一致性（③ 偏移一致；④ 无孤儿码）
  let jsonStatus = 'absent'
  let jsonOrphan = 0
  let jsonDrift = 0
  let jsonMissing = 0
  if (existsSync(CODES_PATH)) {
    jsonStatus = 'present'
    let parsed
    try {
      parsed = JSON.parse(readFileSync(CODES_PATH, 'utf8'))
    } catch (error) {
      violations.push(`json-unparsable ${String(error?.message ?? error)}`)
      parsed = undefined
    }
    if (parsed !== undefined) {
      const codes = parsed.codes ?? {}
      const sourceCodes = new Set(analyses.flatMap((a) => a.anchors.map((x) => x.code)))
      for (const code of Object.keys(codes)) {
        if (!sourceCodes.has(code)) { jsonOrphan += 1; violations.push(`json-orphan ${code}`) }
      }
      for (const a of analyses) {
        for (const anchor of a.anchors) {
          const entry = codes[anchor.code]
          if (entry === undefined) { jsonMissing += 1; continue }
          const jsonSlotLine = entry.slotLine ?? entry.line
          if (entry.byteOffset !== anchor.byteOffset || entry.line !== anchor.line || jsonSlotLine !== (anchor.slotLine ?? anchor.line)) {
            jsonDrift += 1
            violations.push(`json-drift ${anchor.code} json=${entry.byteOffset}/${entry.line}/${jsonSlotLine} live=${anchor.byteOffset}/${anchor.line}/${anchor.slotLine ?? anchor.line}`)
          }
        }
      }
    }
  }

  const requireReason = options.requireReason === true
  if (requireReason) {
    for (const a of analyses) {
      for (const anchor of a.anchors) {
        if (anchor.kind !== 'throw') continue
        if (anchor.reason === undefined) violations.push(`no-reason ${anchor.file}:${anchor.line}`)
      }
    }
  }
  const requireDiag = options.requireDiag === true
  if (requireDiag) {
    for (const w of warnings.filter((x) => x.startsWith('missing-code'))) violations.push('require-diag ' + w)
  }

  const totalAnchors = throwTotal + diagTotal
  console.log('diag-codes --check（干跑，不写盘）')
  console.log(`  sources          : ${analyses.length} 个（index.js + lib/*.js，排除 lib/vendor/、*.bak）`)
  console.log(`  anchors          : ${totalAnchors}（throw=${throwTotal} diag=${diagTotal}）`)
  console.log(`  槽位下推         : ${slotShifted} 个（锚点行行尾不安全 → 槽位落在语句结束行 slotLine）；unsafe 待拒=${slotUnsafe}`)
  console.log(`  throw 无码       : ${throwMissing}`)
  console.log(`  throw 码过期     : ${throwStale}`)
  console.log(`  diag 无码        : ${diagMissing}（默认仅告警；--require-diag 升级为失败）`)
  console.log(`  渲染值撞码       : ${renderCollisions.length}${renderCollisions.length === 0 ? '' : ' → ' + renderCollisions.slice(0, 5).map(([r, list]) => r + '=' + list.map((x) => x.code).join('/')).join(' | ')}`)
  console.log(`  同行双槽位       : ${dualSlotLines.length}`)
  console.log(`  同码重复         : ${duplicates.length}${duplicates.length === 0 ? '' : ' → ' + duplicates.slice(0, 5).map(([c, l]) => `${c}@${l.join(',')}`).join(' | ')}`)
  console.log(`  消息内占位       : [<SHIFT>] code=${slotSitesCode} comment=${slotSitesComment}（注释不计）covered=${slotSitesCovered} unfilled=${slotUnfilled.length}`)
  console.log('  占位写法统一     : legacy[SHIFT]=' + slotLegacyTotal + '（code=' + slotLegacyCode + ' comment=' + slotLegacyComment + '）→ placeholder-legacy-form 违规')
  const reasonIndex = buildReasonIndex(analyses)
  const reasonTotal = Object.keys(reasonIndex).length
  const reasonDeclaredOnly = Object.values(reasonIndex).filter((e) => e.declared && e.count === 0).length
  console.log(`  原因码登记       : json 里 ${reasonTotal} 个（源码可追溯 ${reasonTotal - reasonDeclaredOnly} / 仅显式登记 ${reasonDeclaredOnly}）`)
  console.log(`  消息内已填码     : ${messageCodeTotal} 枚（dead=${messageCodeDead} stale=${messageCodeStale}）→ 必须全部可在 diag-codes.json 查到`)
  if (slotUnfilled.length > 0) console.log(`    未填行          : ${slotUnfilled.slice(0, 12).join(', ')}${slotUnfilled.length > 12 ? ' …' : ''}`)
  console.log(`  diag-codes.json  : ${jsonStatus}（orphan=${jsonOrphan} drift=${jsonDrift} missing=${jsonMissing}）`)
  console.log(`  warnings         : ${warnings.length}（unsafe-line=${warnings.filter((w) => w.startsWith('unsafe-line')).length}，diag 无码=${warnings.filter((w) => w.startsWith('missing-code')).length}）`)
  if (multiLines.length > 0) {
    console.log(`  multi-anchor-line: ${multiLines.length} 行（一行两个锚点，无法共用行尾槽位，需先拆行）`)
    for (const where of multiLines.slice(0, 20)) console.log(`    - ${where}`)
  }
  console.log(`  文件标识         : ${[...letters.entries()].map(([f, l]) => `${l}=${f.replace(/^lib\//u, '')}`).join(' ')}`)
  if (violations.length === 0) {
    console.log('CHECK PASS')
    return 0
  }
  console.log(`CHECK FAIL：${violations.length} 条违规`)
  const byKind = new Map()
  for (const v of violations) {
    const kind = v.split(' ')[0]
    byKind.set(kind, (byKind.get(kind) ?? 0) + 1)
  }
  console.log('  分类：' + [...byKind.entries()].map(([k, n]) => `${k}=${n}`).join(' '))
  for (const v of violations.slice(0, 40)) console.log('  - ' + v)
  if (violations.length > 40) console.log(`  ... 其余 ${violations.length - 40} 条`)
  return 1
}

function cmdFillPlaceholders(options) {
  const analyses = analyzeAll().analyses
  const problems = []
  const planned = []
  for (const a of analyses) {
    const sites = (a.placeholders ?? []).filter((site) => site.kind === 'code')
    if (sites.length === 0) continue
    const lines = a.rawLines.slice()
    let touched = 0
    for (const site of sites) {
      if (site.form !== 'angle') { problems.push(a.file + ':' + site.line + ' 仍是 [SHIFT]，先统一为 [<SHIFT>] 再填充'); continue }
      let owner
      for (const anchor of a.anchors) { if (anchor.line <= site.line) owner = anchor; else break }
      const bareOf = (line1) => { const line = lines[line1 - 1] ?? ''; return line.endsWith('\r') ? line.slice(0, -1) : line }
      // 占位按**锚点对象**配对：占位在锚点行，码取该锚点 slotLine 上的槽位（不按行号硬绑）
      const slotLine = owner === undefined ? undefined : (owner.slotLine ?? owner.line)
      if (owner !== undefined && owner.slotLine === undefined) { problems.push(a.file + ':' + site.line + ' 所属锚点无法定位安全槽位行（unsafe，--write 会拒绝）'); continue }
      const m = slotLine === undefined ? null : SLOT_END_RE.exec(bareOf(slotLine))
      if (m === null) { problems.push(a.file + ':' + site.line + ' 所属锚点无 //#FSP 码（先跑 --write）'); continue }
      const expectHex = owner.code.slice(owner.letter.length)
      if (m[1] !== expectHex) { problems.push(a.file + ':' + site.line + ' 槽位码过期 slot=' + m[1] + ' expect=' + expectHex + '（先重跑 --write）'); continue }
      const token = '[' + owner.letter + m[1] + ']'
      const pad = MESSAGE_SLOT.length - token.length
      if (pad < 0) { problems.push(a.file + ':' + site.line + ' 码宽度超过占位，无法定宽替换'); continue }
      const replacement = token + ' '.repeat(pad)
      const index = site.line - 1
      if (!lines[index].includes(MESSAGE_SLOT)) continue
      lines[index] = lines[index].split(MESSAGE_SLOT).join(replacement)
      touched += 1
    }
    if (touched > 0) planned.push({ analysis: a, lines, touched })
  }
  const total = planned.reduce((n, item) => n + item.touched, 0)
  if (problems.length > 0) {
    console.log('FILL-PLACEHOLDERS 拒绝：' + problems.length + ' 个占位无法安全填充（不写任何文件）')
    for (const p of problems.slice(0, 30)) console.log('  - ' + p)
    return 1
  }
  if (options.dryRun) {
    console.log('DRY-RUN --fill-placeholders：文件 ' + planned.length + ' 个、占位 ' + total + ' 处（定宽替换，字节偏移不变）')
    return 0
  }
  for (const item of planned) {
    const next = item.lines.join(item.analysis.eol)
    if (next !== item.analysis.raw) writeFileSync(item.analysis.abs, next, 'utf8')
  }
  console.log('FILL-PLACEHOLDERS ok：文件 ' + planned.length + ' 个、占位 ' + total + ' 处已替换为 [码]（定宽，偏移不变；请重跑 --check）')
  return 0
}

function cmdRefreshCodes(options) {
  const { analyses } = analyzeAll()
  const plans = []
  const shared = []
  const noOwner = []
  let already = 0
  for (const a of analyses) {
    const sites = a.messageCodes ?? messageCodeSitesOf(a.baseLines)
    if (sites.length === 0) continue
    const tailCache = new Map()
    const tailOf = (startIdx) => {
      if (!tailCache.has(startIdx)) tailCache.set(startIdx, statementTailLine(a.baseLines, a.lineEndState, startIdx))
      return tailCache.get(startIdx)
    }
    for (const site of sites) {
      const line1 = site.line + 1
      let owner
      for (const anchor of a.anchors) { if (anchor.line <= line1) owner = anchor; else break }
      if (owner === undefined) { noOwner.push(`${a.file}:${line1} [${site.token}]（该行上方没有任何锚点）`); continue }
      // 用**渲染值**比对（token 的前缀可以是历史遗留，只有 5 位 hex 是权威）：
      // 旧实现 `site.token === owner.code` 会永远为假——dead 的 token 恰恰因为前缀/码不同，
      // 于是「已一致」永远数不到，而真正属于本锚点的 token 又被下面那条语句收尾判定误伤。
      if (site.code === codeHexOf(owner.code)) { already += 1; continue }
      const endIdx = tailOf(owner.line - 1)
      // 只刷新「仍落在所属锚点那条语句里」的 token。落在 helper/共享模板里的不猜：
      // 多锚点共用同一模板时，填任何单码都是错归因（与 packed-shell 的 packedNote 同一个坑）。
      // ---- 返回语句里的 token：同锚点、同一函数、单行字符串字面量、且是 `return`/`outcome = …` ----
      // 这一枚不是消息模板，而是**返回值**：调用方会原样带出去（`reason` 字段），抹掉它
      // 运行期就少一个可查码。所以只要①同锚点②在同一段代码里③落在单行字符串字面量④该行是
      // return/赋值，就允许一起刷新（仍是等长替换，不动任何字节偏移）。
      const lineRaw = a.baseLines[site.line] ?? ''
      let sameOwnerReturnToken = false
      if (endIdx !== undefined && site.line > endIdx && owner !== undefined) {
        const codeBetween = owner.line - 1
        if (site.line >= codeBetween) {
          // 「返回值里的 token」：return {...} / xxx = {...} / throw new Error(...) 行。
          // 旧写法 `(?:reason|outcome|error)\b` 只匹配**行首**就出现的键名，
          // `return { ok: false, reason: '…' }` 行首是 `return {`，于是全被误判 → 只能刷 1 枚。
          const isReturnish = /^\s*(?:return|throw)\b/u.test(lineRaw)
            || /\breason:/u.test(lineRaw)
            || /\s=\s*\{/u.test(lineRaw)
            || /^\s*(?:const\s+)?\w+\s*=\s*\{/u.test(lineRaw)
            || /^\s*(?:throw\s+)?new\s+(?:Error|TypeError)\s*\(/u.test(lineRaw)
          RAW_STR_RE.lastIndex = 0
          let raw
          while ((raw = RAW_STR_RE.exec(lineRaw)) !== null) {
            if (raw[0].includes(`[${site.token}]`)) { sameOwnerReturnToken = true; break }
          }
          if (!isReturnish) sameOwnerReturnToken = false
        }
      }
      const refreshable = endIdx !== undefined && site.line <= endIdx
      if (!refreshable && !sameOwnerReturnToken) {
        shared.push(`${a.file}:${line1} [${site.token}] ← 所属锚点 ${owner.code}@L${owner.line} 的语句在第 ${endIdx === undefined ? '?' : endIdx + 1} 行收尾（token 不在该锚点的语句里；请删掉这段重复文案，或把 token 挪进锚点语句）`)
        continue
      }
      const replacement = `[${site.prefix}${codeHexOf(owner.code)}]`
      if (replacement.length !== site.token.length + 2) {
        shared.push(`${a.file}:${line1} [${site.token}] → [${owner.code}] 宽度不同，无法等长替换`)
        continue
      }
      plans.push({ abs: a.abs, file: a.file, eol: a.eol, raw: a.raw, rawLines: a.rawLines, lineIdx: site.line, from: site.token, to: owner.code, line1, ownerLine: owner.line })
    }
  }
  const summary = `refreshed=${plans.length} already-correct=${already} shared-template-rejected=${shared.length} no-owner=${noOwner.length}`
  if (noOwner.length > 0 || shared.length > 0) {
    console.log('REFRESH-CODES 拒绝：以下消息内位移码无法安全刷新（**不写任何文件**；fail-closed）')
    for (const item of [...shared, ...noOwner].slice(0, 30)) console.log('  - ' + item)
    console.log(`  统计：${summary}`)
    return 1
  }
  if (options.dryRun) {
    console.log(`DRY-RUN --refresh-codes：${summary}`)
    for (const plan of plans.slice(0, 20)) console.log(`  - ${plan.file}:${plan.line1} [${plan.from}] → [${plan.to}]（锚点 L${plan.ownerLine}）`)
    if (plans.length > 20) console.log(`  ... 其余 ${plans.length - 20} 条`)
    return 0
  }
  const byFile = new Map()
  for (const plan of plans) {
    const list = byFile.get(plan.abs) ?? []
    list.push(plan)
    byFile.set(plan.abs, list)
  }
  let written = 0
  for (const [abs, list] of byFile) {
    const first = list[0]
    // **必须在 rawLines 上改**：baseLines 是"已去槽位"的文本，拿它写盘会抹掉所有 //#FSP 槽位
    // （第一版就踩了这个坑，--check 立刻报 missing-code=39）。
    const lines = first.rawLines.slice()
    const slotsBefore = lines.filter((line) => SLOT_END_RE.test(bareLine(line))).length
    const writtenBefore = written
    for (const plan of list) {
      const line = lines[plan.lineIdx]
      // 等长替换用**完整 token**（含前缀）：旧实现拿 `owner.code`（不含前缀）去 split，
      // 在带前缀的 token（`[PR0485B]` → `[PR049E2]`）上宽度不同 → 一条都没替换，
      // 于是 `refreshed=44` 全部是「计划数」，磁盘 0 字节写入（这就是「写入路径」缺陷）。
      const replaced = line.split(`[${plan.from}]`).join(`[${plan.to}]`)
      if (replaced === line) throw new Error(`内部错误：${plan.file}:${plan.line1} 计划刷新 [${plan.from}] → [${plan.to}]，但该行不含该 token`)
      if (replaced.length !== line.length) throw new Error(`内部错误：${plan.file}:${plan.line1} 等长替换失败（${line.length} → ${replaced.length}）`)
      if (!replaced.includes(`[${plan.to}]`)) throw new Error(`内部错误：${plan.file}:${plan.line1} 替换后找不到 [${plan.to}]`)
      lines[plan.lineIdx] = replaced
      written += 1
    }
    // 计划数必须等于实际写入数：旧实现在这里会把「计划 44、写入 0」报成 ok。
    if (written - writtenBefore !== list.length) throw new Error(`内部错误：${first.file} 计划 ${list.length} 条、实际写 ${written - writtenBefore} 条`)
    const slotsAfter = lines.filter((line) => SLOT_END_RE.test(bareLine(line))).length
    if (slotsBefore !== slotsAfter) throw new Error(`内部错误：${first.file} 槽位数变化 ${slotsBefore} → ${slotsAfter}（拒绝写盘）`)
    const next = lines.join(first.eol)
    if (next !== first.raw) writeFileSync(abs, next, 'utf8')
  }
  console.log(`REFRESH-CODES ok：refreshed=${written} already-correct=${already} shared-template-rejected=0 no-owner=0（等长替换，字节偏移不变；请重跑 --check）`)
  return 0
}

function cmdLookup(code) {
  const normalized = String(code ?? '').toUpperCase()
  let entry
  let from = 'json'
  if (existsSync(CODES_PATH)) {
    try {
      const parsed = JSON.parse(readFileSync(CODES_PATH, 'utf8'))
      entry = parsed?.codes?.[normalized]
    } catch { entry = undefined }
    if (entry === undefined) from = 'source(自愈)'
  }
  if (entry === undefined) {
    const { analyses } = analyzeAll()
    const hit = analyses.flatMap((a) => a.anchors).find((a) => a.code === normalized)
    if (hit === undefined) {
      console.error(`未找到码 ${normalized}（json 与源码槽位都没有）`)
      return 2
    }
    entry = hit
    from = 'source(自愈)'
  }
  const abs = join(ROOT, entry.file)
  let live = entry.source
  try {
    const lines = readFileSync(abs, 'utf8').split(/\r?\n/u)
    live = (lines[entry.line - 1] ?? '').trim()
  } catch { /* 保留 json 里的快照 */ }
  const slotLine = entry.slotLine ?? entry.line
  console.log(normalized)
  console.log(`  file   : ${entry.file}`)
  console.log(`  line   : ${entry.line}  (byte 0x${(entry.byteOffset >>> 0).toString(16).toUpperCase().padStart(SLOT_HEX_LEN, '0')} = ${entry.byteOffset})`)
  console.log(`  slotLine: ${slotLine}${slotLine === entry.line ? '（与锚点行相同：槽位就在锚点行行尾）' : '（锚点行行尾不安全 → 槽位下推到该语句结束行）'}`)
  if (slotLine !== entry.line) {
    let slotText = ''
    try { slotText = (readFileSync(abs, 'utf8').split(/\r?\n/u)[slotLine - 1] ?? '').trim() } catch { /* 文件不在就留空 */ }
    console.log(`  slotText: ${slotText.slice(0, 240)}`)
  }
  console.log(`  function: ${entry.function ?? entry.fn ?? '(anonymous)'}`)
  console.log(`  kind   : ${entry.kind}${entry.callee === undefined ? '' : ` callee=${entry.callee}`}`)
  console.log(`  reason : ${entry.reason ?? '（无原因码；建议写 SFP-…）'}`)
  console.log(`  source : ${String(live).slice(0, 240)}`)
  console.log(`  from   : ${from}`)
  // ---- 消息内占位定位（[<SHIFT>]）：把码 → 「用了该占位的源码行」一步给出 ----
  {
    const { analyses } = analyzeAll()
    const hits = []
    for (const analysis of analyses) {
      for (const site of analysis.placeholders ?? []) {
        if (site.kind === 'comment') continue
        let owner
        for (const anchor of analysis.anchors) {
          if (anchor.line <= site.line) owner = anchor
          else break
        }
        if (owner !== undefined && owner.code === normalized) hits.push(`${analysis.file}:${site.line}`)
      }
    }
    console.log(hits.length === 0
      ? '  messageSlot: （该码所属语句没有消息内 [<SHIFT>]）'
      : `  messageSlot: [<SHIFT>] 在 ${hits.join(', ')}（未填；该行/所属锚点有 //#FSP 码才算已覆盖）`)
  }
  return 0
}

function cmdList() {
  const { analyses, letters } = analyzeAll()
  console.log('文件标识表（固定表优先，其余按首字母推导，冲突加长/加序号）：')
  for (const [name, letter] of [...letters.entries()].sort((a, b) => (a[1] < b[1] ? -1 : 1))) {
    console.log(`  ${letter.padEnd(4)} ${name}`)
  }
  console.log('')
  let total = 0
  for (const a of analyses) {
    if (a.anchors.length === 0) continue
    console.log(`${a.file}  (${a.anchors.length} 锚点，槽位=${a.removedSlots}${(a.staleMarkers ?? 0) > 0 ? `，不合规旧标记=${a.staleMarkers}` : ''})`)
    for (const anchor of a.anchors.sort((x, y) => x.byteOffset - y.byteOffset)) {
      total += 1
      const slot = anchor.slotLine !== undefined && anchor.slotLine !== anchor.line ? `  →slot L${anchor.slotLine}` : ''
      console.log(`  ${anchor.code}  L${String(anchor.line).padStart(5)}${slot}  ${anchor.kind === 'throw' ? 'throw' : `diag(${anchor.callee})`}  ${anchor.function ?? anchor.fn}${anchor.reason === undefined ? '' : '  ' + anchor.reason}`)
    }
  }
  console.log(`\n共 ${total} 个码`)
  return 0
}

/**
 * 纯内存自测：**不写盘**。断言行尾槽位机制的六条不变量：
 *   A. 槽位定宽：任何槽位行的长度增量 === SLOT_HEAD.length + 5（保证幂等）；
 *   B. 往返稳定：模拟写回（写到 `slotLine`）→ 去槽位 → 再分析，码与行号完全一致；
 *   C. 手写必然失效：在锚点上方插入一行空行后，其后锚点的码**必须**变化
 *      （证明“码不能手写”，也证明 --check 的 ③ 真的能抓到“改了代码没重建”）；
 *   D. **写后回读**：每个锚点写完后都能在自己的 `slotLine` 上找回自己的码（幂等、定宽 13 字节不变）；
 *   E. **结束行回退**：合成一段「锚点行行尾落在多行模板里」的源码，`findSlotLine` 必须给出
 *      语句结束行；而模板永不闭合时必须返回 undefined（fail-closed 未被放宽）。
 */
function cmdSelftest() {
  const { analyses } = analyzeAll()
  const failures = []
  let anchors = 0
  let slotLines = 0
  let shifted = 0
  const SLOT_WIDTH = SLOT_HEAD.length + SLOT_HEX_LEN
  for (const a of analyses) {
    if (a.anchors.length === 0) continue
    anchors += a.anchors.length
    const bySlot = new Map()
    for (const anchor of a.anchors) {
      if (anchor.slotLine === undefined) {
        failures.push(`${a.file}:${anchor.line} 找不到安全槽位行（unsafe 必须被 --write 拦下，不该进 selftest 主体）`)
        continue
      }
      if (anchor.slotShared) failures.push(`${a.file}:${anchor.slotLine} 两个锚点落到同一槽位行（slot-collision）`)
      bySlot.set(anchor.slotLine, anchor)
    }
    // 模拟写回（内存）：槽位写到 **slotLine**
    const simLines = a.baseLines.slice()
    for (const [line1, anchor] of bySlot) {
      const idx = line1 - 1
      const before = a.baseLines[idx]
      simLines[idx] = appendAtLineEnd(before, `${SLOT_HEAD}${anchor.code.slice(anchor.letter.length)}`)
      slotLines += 1
      if (anchor.slotLine !== anchor.line) shifted += 1
      // A. 定宽
      if (simLines[idx].length - before.length !== SLOT_WIDTH) {
        failures.push(`${a.file}:${line1} 槽位非定宽 ${simLines[idx].length - before.length} != ${SLOT_WIDTH}`)
      }
      if (!SLOT_END_RE.test(simLines[idx])) failures.push(`${a.file}:${line1} 槽位不可解析`)
      // D. 写后在 slotLine 能找回自己的码
      const found = SLOT_END_RE.exec(simLines[idx])
      const expect = anchor.code.slice(anchor.letter.length)
      if (found === null || found[1] !== expect) {
        failures.push(`${a.file}:${anchor.line} 写后在 slotLine ${line1} 找不回自己的码（found=${found === null ? 'none' : found[1]} expect=${expect}）`)
      }
    }
    // B. 往返稳定：去槽位后重新规范化（占位写在 slotLine），码必须一致
    const simText = simLines.join(a.eol)
    const { lines: back } = stripSlots(simText.split(a.eol))
    if (back.join(a.eol) !== a.baseLines.join(a.eol)) {
      failures.push(`${a.file} strip 不可逆（去槽位后与基准文本不等）`)
      continue
    }
    const rebuilt = back.slice()
    for (const [line1] of bySlot) {
      const idx = line1 - 1
      rebuilt[idx] = `${rebuilt[idx]}${SLOT_HEAD}${SLOT_PLACEHOLDER}`
    }
    const startBytes = lineStartBytes(rebuilt, a.eol)
    for (const anchor of a.anchors) {
      if (anchor.slotLine === undefined) continue
      const line = rebuilt[anchor.line - 1]
      const byteOffset = startBytes[anchor.line - 1] + Buffer.byteLength(line.slice(0, Math.max(0, anchor.col - 1)), 'utf8')
      const code = anchor.letter + byteOffset.toString(16).toUpperCase().padStart(SLOT_HEX_LEN, '0')
      if (code !== anchor.code) failures.push(`${a.file}:${anchor.line} 往返码不等 ${anchor.code} -> ${code}`)
    }
    // C. 插入一行后：该行之后的锚点码必须变化
    const probe = a.anchors[a.anchors.length - 1]
    if (probe.slotLine !== undefined) {
      const insertAt = Math.max(0, probe.line - 2)
      const shiftedLines = a.baseLines.slice()
      shiftedLines.splice(insertAt, 0, '// shift probe')
      for (const [line1] of bySlot) {
        const idx = line1 - 1 + (line1 - 1 >= insertAt ? 1 : 0)
        if (shiftedLines[idx] !== undefined) shiftedLines[idx] = `${shiftedLines[idx]}${SLOT_HEAD}${SLOT_PLACEHOLDER}`
      }
      const probeIdx = probe.line - 1 >= insertAt ? probe.line : probe.line - 1
      const shiftedStarts = lineStartBytes(shiftedLines, a.eol)
      const newOffset = shiftedStarts[probeIdx] + Buffer.byteLength((shiftedLines[probeIdx] ?? '').slice(0, Math.max(0, probe.col - 1)), 'utf8')
      const newCode = probe.letter + newOffset.toString(16).toUpperCase().padStart(SLOT_HEX_LEN, '0')
      if (newCode === probe.code) {
        failures.push(`${a.file}:${probe.line} 插入一行后码未变（③ 的“改代码没重建”将抓不到）`)
      }
    }
  }

  // E. 结束行回退单测（合成源码，不碰磁盘、不进真实文件）
  {
    const multi = ['function f() {', '  throw new Error(`boom', '    still in template`)', '}'].join('\n')
    const multiStyled = scan(multi)
    const multiLines = multi.split('\n')
    const end = findSlotLine(multiLines, multiStyled.lineEndState, 1)
    if (multiStyled.lineEndState[1] !== 'template') failures.push('E1 合成用例构造失败：锚点行行尾不在模板内')
    if (end !== 2) failures.push(`E2 多行模板锚点未下推到语句结束行（got=${String(end)} want=2）`)
    const never = ['function f() {', '  throw new Error(`boom', '   never closed'].join('\n')
    const neverStyled = scan(never)
    const neverEnd = findSlotLine(never.split('\n'), neverStyled.lineEndState, 1)
    if (neverEnd !== undefined) failures.push(`E3 找不到结束行时未判 unsafe（fail-closed 被放宽，got=${String(neverEnd)}）`)
  }

  console.log(`SELFTEST anchors=${anchors} slotLines=${slotLines} shifted=${shifted} files=${analyses.filter((a) => a.anchors.length > 0).length}`)
  if (failures.length === 0) {
    console.log('SELFTEST PASS（不写盘：定宽 A / 往返稳定 B / 改码可检测 C / 写后回读 D / 结束行回退 E 五条不变量成立）')
    return 0
  }
  console.log(`SELFTEST FAIL ${failures.length}`)
  for (const f of failures.slice(0, 20)) console.log('  - ' + f)
  return 1
}

function usage() {
  console.log(`用法：
  node tools/diag-codes.mjs --write            写回槽位 + diag-codes.json（幂等）
  node tools/diag-codes.mjs --write --dry-run  只统计将写多少槽位
  node tools/diag-codes.mjs --check            校验（含 json 一致性）
  node tools/diag-codes.mjs --check --require-reason --require-diag
  node tools/diag-codes.mjs --lookup <码>      码 → 文件:行号 + 函数 + 源码行
  node tools/diag-codes.mjs --list             按文件列出已分配码 + 标识表
  node tools/diag-codes.mjs --list-sources     打印实际扫描文件（已排除 untracked+ignored）
  node tools/diag-codes.mjs --fill-placeholders [--dry-run]  把占位替换成锚点槽位码（定宽）
  node tools/diag-codes.mjs --refresh-codes [--dry-run]       刷新**消息内已填**的位移码（等长替换，幂等）
  node tools/diag-codes.mjs --selftest         纯内存自测（不写盘）`)
}

function main(argv) {
  const args = argv.slice(2)
  const has = (flag) => args.includes(flag)
  const valueAfter = (flag) => {
    const idx = args.indexOf(flag)
    return idx >= 0 ? args[idx + 1] : undefined
  }
  try {
    if (has('--write')) return cmdWrite({ dryRun: has('--dry-run') })
    if (has('--check')) return cmdCheck({
      requireReason: has('--require-reason'),
      requireDiag: has('--require-diag'),
    })
    if (has('--fill-placeholders')) return cmdFillPlaceholders({ dryRun: has('--dry-run') })
    if (has('--refresh-codes')) return cmdRefreshCodes({ dryRun: has('--dry-run') })
    if (has('--lookup')) {
      const code = valueAfter('--lookup')
      if (code === undefined) { usage(); return 2 }
      return cmdLookup(code)
    }
    if (has('--list-sources')) { for (const file of listSources()) console.log(relPath(file)); return 0 }
    if (has('--list')) return cmdList()
    if (has('--selftest')) return cmdSelftest()
    usage()
    return 2
  } catch (error) {
    console.error(`内部错误：${String(error?.stack ?? error)}`)
    return 2
  }
}

process.exitCode = main(process.argv)

