import { name, inject, Config, apply } from './index.js'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LOG_DIR = mkdtempSync(join(tmpdir(), 'cg-adversarial-'))
process.env.DSH_HOME = LOG_DIR
const LOG_FILE = join(LOG_DIR, 'a.jsonl')

function readLog() {
  if (!existsSync(LOG_FILE)) return []
  return readFileSync(LOG_FILE, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
}

let failures = 0
function check(label, condition, detail) {
  if (condition) console.log(`  ok   ${label}`)
  else { failures += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

const CONFIG = { enabled: true, logFile: LOG_FILE, sessionSalt: 's', maxLanesPerSession: 32, laneTtlMinutes: 120 }

function makeCtx() {
  const handlers = {}
  const logs = []
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug: (m) => logs.push(m) },
  }
  ctx.handlers = handlers
  return { handlers, logs, ctx }
}

const chunks = [{ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } }]
async function* streamOf(c) { for (const x of c) yield x }

async function drive(h, options) {
  const listener = h.ctx.handlers['llm/stream']
  for await (const _ of listener(options, () => streamOf(chunks))) { /* drain */ }
}

async function record(h, options) {
  const before = readLog().length
  await drive(h, options)
  const all = readLog()
  return all.length > before ? all.at(-1) : undefined
}

const S = (t) => ({ role: 'system', content: [{ type: 'text', text: t }] })
const U = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const A = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] })

function req(messages, overrides) {
  return { provider: 'p', model: 'm', reasoningEffort: 'high', messages, tools: [], sessionId: 's1', ...overrides }
}

const h = makeCtx()
apply(h.ctx, CONFIG)

console.log('A. 空历史 -> 有历史，应算 append 而不是 rewrite')
// 首次请求只有 system，没有 history
await record(h, req([S('SYS')]))
const emptyToUser = await record(h, req([S('SYS'), U('hello')]))
check('空历史到有历史是 append', emptyToUser.kind === 'append', {
  kind: emptyToUser.kind, prevLen: 0, nowLen: 1,
})
check('空历史 append 不算浪费', emptyToUser.invalidChars === 0, {
  invalid: emptyToUser.invalidChars,
})
check('空历史 append 只产生新增开销', emptyToUser.newChars === emptyToUser.chars.history, {
  newChars: emptyToUser.newChars, histChars: emptyToUser.chars.history,
})

console.log('B. 历史中间插入，不应算 append')
// 先建立 3 条历史，再在中间插一条：共享前缀只有 1 条，旧长度 3。
const hB = makeCtx()
apply(hB.ctx, CONFIG)
await drive(hB, req([S('SYS'), U('m1'), U('m2'), U('m3')], { sessionId: 'b' }))
const midInsert = await record(hB, req([S('SYS'), U('m1'), U('INSERTED'), U('m2'), U('m3')], { sessionId: 'b' }))
check('中间插入是 rewrite', midInsert.kind === 'rewrite', {
  kind: midInsert.kind, reuse: midInsert.reuseChars, histChars: midInsert.chars.history,
})
// 共享前缀只有 m1，插入点之后的 m2、m3 全部不能复用。
const bReusableHistory = midInsert.reuseChars - midInsert.chars.system - midInsert.chars.tools
check('插入点之后的历史不计入复用', bReusableHistory > 0 && bReusableHistory < midInsert.chars.history, {
  reusableHistory: bReusableHistory,
  histChars: midInsert.chars.history,
})

console.log('C. 历史被压缩（第一条就变），不应误判 first')
// 真实场景：上下文压缩后保留部分尾部
const compressed = await record(h, req([S('SYS'), U('summary of earlier'), U('more')]))
check('压缩后仍有基线可比', compressed.kind !== 'first', { kind: compressed.kind, divergeAt: compressed.divergeAt })

console.log('D. 同一 session 大量不同 system，内存是否会失控')
const hD = makeCtx()
apply(hD.ctx, CONFIG)
for (let i = 0; i < 200; i += 1) {
  await drive(hD, req([S(`SYS-${i}`), U('shared-history')], { sessionId: 'flood' }))
}
const dRecord = await record(hD, req([S('SYS-final'), U('shared-history')], { sessionId: 'flood' }))
check('200 个不同 system 后仍能正常工作', dRecord !== undefined, dRecord?.kind)

console.log('E. history 完全相同但 tools 不同，reuseChars 应只含 system')
const hE = makeCtx()
apply(hE.ctx, CONFIG)
await drive(hE, req([S('SYS'), U('a')], { tools: [{ name: 't1', parameters: {} }] }))
const eRecord = await record(hE, req([S('SYS'), U('a')], { tools: [{ name: 't2', parameters: {} }] }))
check('tools 变化后只复用 system', eRecord.reuseChars === eRecord.chars.system, {
  reuse: eRecord.reuseChars, sys: eRecord.chars.system,
})

console.log('F. 真实用量为 0 时应优雅降级')
const hF = makeCtx()
apply(hF.ctx, CONFIG)
const listenerF = hF.ctx.handlers['llm/stream']
async function* zeroStream() { yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0 } } }
for await (const _ of listenerF(req([S('S'), U('u')]), () => zeroStream())) { /* drain */ }
const fRecord = readLog().at(-1)
check('全零用量不产生 NaN', !Number.isNaN(fRecord.hitRate) || fRecord.hitRate === undefined, fRecord.hitRate)
check('全零用量 hitRate 为 undefined', fRecord.hitRate === undefined, fRecord.hitRate)

console.log('G. 流抛错时仍写日志且异常继续抛出')
const hG = makeCtx()
apply(hG.ctx, CONFIG)
const listenerG = hG.ctx.handlers['llm/stream']
async function* throwingStream() { yield { type: 'text', text: 'x' }; throw new Error('boom') }
let threw = false
try {
  for await (const _ of listenerG(req([S('S'), U('u')]), () => throwingStream())) { /* drain */ }
} catch { threw = true }
check('上游异常向外传播', threw === true, threw)
check('异常时仍落盘记录', readLog().some((r) => r.kind !== undefined), readLog().length)

console.log('H. options.messages 缺失/异常结构')
const hH = makeCtx()
apply(hH.ctx, CONFIG)
let hOk = true
try {
  await drive(hH, { provider: 'p', model: 'm', sessionId: 'h' })
  await drive(hH, { provider: 'p', model: 'm', sessionId: 'h', messages: null })
  await drive(hH, { provider: 'p', model: 'm', sessionId: 'h', messages: [null, undefined] })
} catch (e) { hOk = false; console.log('    threw:', e.message) }
check('畸形 messages 不抛错', hOk, hOk)

console.log('I. system 在 messages[0] 与 options.system 之间的一致性')
const hI = makeCtx()
apply(hI.ctx, CONFIG)
// 第一次用 messages[0] 传 system
await drive(hI, req([S('FROM-MSG'), U('hi')]))
// 第二次用 options.system 传同样的内容，应被视为相同前缀
const iRecord = await record(hI, { provider: 'p', model: 'm', reasoningEffort: 'high', system: 'FROM-MSG', messages: [U('hi')], tools: [], sessionId: 's1' })
check('两种 system 传递方式等价', iRecord.kind === 'same', { kind: iRecord.kind, divergeAt: iRecord.divergeAt })

console.log('J. 纯追加的严格语义')
const hJ = makeCtx()
apply(hJ.ctx, CONFIG)
await drive(hJ, req([S('S'), U('1'), U('2')]))
const jRecord = await record(hJ, req([S('S'), U('1'), U('2'), U('3')]))
check('纯追加是 append', jRecord.kind === 'append', {
  kind: jRecord.kind, prevLen: 2,
})
check('纯追加的新增消息记为 newChars', jRecord.newChars > 0, jRecord.newChars)
check('纯追加不产生浪费', jRecord.invalidChars === 0, jRecord.invalidChars)

console.log('K. 历史长度不变但内容改了，必须是 rewrite 不是 same/append')
const hK = makeCtx()
apply(hK.ctx, CONFIG)
await drive(hK, req([S('S'), U('a'), U('b')]))
const kRecord = await record(hK, req([S('S'), U('a'), U('CHANGED')]))
check('尾部内容改动是 rewrite', kRecord.kind === 'rewrite', kRecord.kind)
check('尾部改动使该消息失效', kRecord.invalidChars > 0, kRecord.invalidChars)

console.log('L. 历史被截断（删尾部）不是 append')
const lRecord = await record(hK, req([S('S'), U('a')]))
check('截断历史是 rewrite', lRecord.kind === 'rewrite', lRecord.kind)

console.log('M. lane 上限生效')
const hM = makeCtx()
apply(hM.ctx, { ...CONFIG, maxLanesPerSession: 3 })
for (let i = 0; i < 20; i += 1) {
  await drive(hM, req([S(`S-${i}`), U('x')], { sessionId: 'cap' }))
}
const mRecord = await record(hM, req([S('S-last'), U('x')], { sessionId: 'cap' }))
check('超出上限后仍能工作', mRecord !== undefined && mRecord.kind !== undefined, mRecord?.kind)

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
