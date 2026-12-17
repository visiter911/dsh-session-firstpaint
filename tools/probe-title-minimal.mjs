#!/usr/bin/env node
/** probe-title-minimal.mjs — title provider 最小视图静态契约（离线） */
import { readFileSync } from 'node:fs'
const w = readFileSync(new URL('../lib/windowed-log.js', import.meta.url), 'utf8')
let failures = 0
const check = (name, actual, expected) => { const ok = JSON.stringify(actual) === JSON.stringify(expected); if (!ok) failures += 1; console.log((ok ? 'PASS ' : 'FAIL ') + name + (ok ? '' : ' expected=' + JSON.stringify(expected) + ' actual=' + JSON.stringify(actual))) }
check('title caller detected', w.includes('snapshotCameFromTitle()'), true)
check('title view label', w.includes("label: 'title-minimal'"), true)
check('title view uses typeAt scan', /titleSeqs[\s\S]{0,400}typeAt\(seq\)/.test(w), true)
check('title view only user/message + session/title', w.includes("'user/message'") && w.includes("'session/title'"), true)
check('title view no full array allocation', /titleSeqs[\s\S]{0,600}new Array\(totalTitle\)/.test(w), false)
check('title view no range/materialize', /title-minimal[\s\S]{0,400}materializeDataShellRange/.test(w), false)
console.log(failures === 0 ? 'ALL PASS' : failures + ' FAIL')
process.exitCode = failures === 0 ? 0 : 1
