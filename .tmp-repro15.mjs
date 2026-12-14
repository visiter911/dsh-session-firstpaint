import { installWindowedLog } from './lib/windowed-log.js'
class Store { prepare() {} get() {} }
let reads = 0
const rangeRead = () => { reads++; return [] }
rangeRead.lastReadMeta = () => ({availableEnd: 61, truncated: false, clamped: true, tailCorrupt: false})
const h = installWindowedLog({sessions: new Store(), enabled: true, fastRestore: false, rangeRead, diag() {}})
try {
  for (const extra of ['world', '', '  ']) {
    reads = 0
    const event = {type: 'assistant/message', seq: 61, time: 100, data: {message: {
      id: 'm61', role: 'assistant', source: {kind: 'model', provider: 'test', model: 'test'},
      content: [{type: 'text', text: 'hello'}, {type: 'text', text: extra}]
    }}}
    const r = h.rehydrateForWrite('session-test', [event], {isMaterialized: true, inheritedEventCount: 0})
    console.log(JSON.stringify({extra, ok: r.ok, reason: r.reason, reads, repaired: r.repaired}))
  }
} finally { h.stop() }