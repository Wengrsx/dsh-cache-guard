import { name, inject, Config, apply } from './index.js'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// Keep the sink inside a temp dir so the suite never touches ~/.dsh.
const LOG_DIR = mkdtempSync(join(tmpdir(), 'cache-guard-test-'))
process.env.DSH_HOME = LOG_DIR
const LOG_FILE = join(LOG_DIR, 'cache-guard.jsonl')

function readLog() {
  if (!existsSync(LOG_FILE)) return []
  return readFileSync(LOG_FILE, 'utf8').split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line))
}

let failures = 0
function check(label, condition, detail) {
  if (condition) {
    console.log(`  ok   ${label}`)
  } else {
    failures += 1
    console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`)
  }
}

const CONFIG = {
  enabled: true,
  logFile: LOG_FILE,
  sessionSalt: 'cache-guard',
}

console.log('exports')
check('name', typeof name === 'string' && name.length > 0, name)
check('inject llm', Array.isArray(inject) && inject.includes('llm'), inject)
check('config is a schema', typeof Config?.validate === 'function' && typeof Config?.parse === 'function', Object.keys(Config ?? {}))
check('config enabled default', Config.parse({}).enabled === true, Config.parse({}))
check('config logFile default', Config.parse({}).logFile === 'cache-guard.jsonl', Config.parse({}).logFile)
check('config maxLanesPerSession default', Config.parse({}).maxLanesPerSession === 32, Config.parse({}).maxLanesPerSession)
check('config laneTtlMinutes default', Config.parse({}).laneTtlMinutes === 120, Config.parse({}).laneTtlMinutes)
check('apply is function', typeof apply === 'function')

function makeCtx() {
  const handlers = {}
  const logs = []
  const ctx = {
    effect(fn) { return fn() },
    on(event, listener) { handlers[event] = listener; return () => { delete handlers[event] } },
    logger: { debug: (message) => logs.push(message) },
  }
  ctx.handlers = handlers
  return { handlers, logs, ctx }
}

function request(overrides) {
  return {
    provider: 'deepseek-official',
    model: 'deepseek-flash',
    reasoningEffort: 'high',
    messages: [
      { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
      { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    ],
    tools: [{ name: 'b', parameters: { b: 1, a: 2 } }, { name: 'a', parameters: {} }],
    sessionId: 's1',
    ...overrides,
  }
}

async function* streamOf(chunks) {
  for (const chunk of chunks) yield chunk
}

async function drive(harness, options, chunks) {
  const listener = harness.ctx.handlers['llm/stream']
  const result = listener(options, () => streamOf(chunks))
  const seen = []
  for await (const chunk of result) seen.push(chunk)
  return seen
}

/** Drive one request and return the record it appended. */
async function record(harness, options, chunks) {
  const before = readLog().length
  await drive(harness, options, chunks)
  const all = readLog()
  return all.length > before ? all.at(-1) : undefined
}

const h = makeCtx()
apply(h.ctx, CONFIG)

console.log('passthrough identity')
const usage = { inputTokens: 100, outputTokens: 20, totalTokens: 1020, cacheReadTokens: 900 }
const chunks = [
  { type: 'text', text: 'hi' },
  { type: 'usage', usage },
  { type: 'finish', reason: { kind: 'stop' } },
]
const echoed = await drive(h, request(), chunks)
check('every chunk forwarded', echoed.length === chunks.length, echoed.length)
check('chunk objects identical', echoed[0] === chunks[0] && echoed[2] === chunks[2])
check('write log emitted', h.logs.some((line) => line.includes('hit=')), h.logs)
check('hit rate 90%', h.logs.some((line) => line.includes('hit=90.0%')), h.logs)

console.log('jsonl sink')
const firstLog = readLog()
check('one line per request', firstLog.length === 1, firstLog.length)
check('record carries usage', firstLog[0]?.hitRate === 0.9, firstLog[0]?.usage)
check('first request is "first"', firstLog[0]?.kind === 'first', firstLog[0]?.kind)
check('first request claims no measurement', firstLog[0]?.invalidChars === null, firstLog[0])
check('no prompt text stored', !JSON.stringify(firstLog[0]).includes('hello'), firstLog[0])

console.log('identical prefix')
h.logs.length = 0
await drive(h, request(), chunks)
const same = readLog().at(-1)
check('identical prefix reports none', h.logs.at(-1).includes('divergeAt=none'), h.logs.at(-1))
check('identical prefix kind=same', same.kind === 'same', same.kind)
check('identical prefix wastes nothing', same.invalidChars === 0, same.invalidChars)

console.log('first observation is not billed as waste')
// A fresh process has no baseline, but the provider's disk cache still holds
// the prefix. Reporting the whole prompt as waste would be a fabrication.
const cold = makeCtx()
apply(cold.ctx, CONFIG)
const coldRecord = await record(cold, request({ sessionId: 'cold' }), chunks)
check('cold start classified first', coldRecord.kind === 'first', coldRecord.kind)
check('cold start claims no divergence', coldRecord.divergeAt === null, coldRecord.divergeAt)
check('cold start reports unknown reuse', coldRecord.reuseChars === null, coldRecord.reuseChars)
check('cold start reports unknown waste', coldRecord.invalidChars === null, coldRecord.invalidChars)
check('cold start emits no token estimate', coldRecord.estInvalidTokens === undefined, coldRecord.estInvalidTokens)
check('cold start still reports real hit rate', coldRecord.hitRate === 0.9, coldRecord.hitRate)

console.log('provider/model switch')
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  const base = request({ sessionId: 'switch' })
  await drive(h, base, chunks)
  // Same session, same system + tools + history; only the route changes. The
  // new route has no cached copy, so this is a cold read, not an append.
  const switched = await record(h, { ...base, provider: 'other-provider', model: 'other-model' }, chunks)
  check('route switch classified as model', switched.kind === 'model', switched.kind)
  check('route switch bills whole prompt as invalid', switched.invalidChars === switched.promptChars && switched.reuseChars === 0, switched)
  check('route switch uses divergeAt -1', switched.divergeAt === -1, switched.divergeAt)
  // Back on the old route, the lane must still compare against its own prompt.
  const back = await record(h, base, chunks)
  check('returning to the old route is same', back.kind === 'same' && back.invalidChars === 0, back)
}

console.log('append vs rewrite')
// Object key order must not count as a cache break. Tool order DOES count: the
// adapter serialises the array in order, so reordering changes the prompt bytes.
const rekeyed = request({ tools: [{ name: 'b', parameters: { a: 2, b: 1 } }, { name: 'a', parameters: {} }] })
await drive(h, rekeyed, chunks)
check('reordered keys still hit', h.logs.at(-1).includes('divergeAt=none'), h.logs.at(-1))

const reordered = request({ tools: [{ name: 'a', parameters: {} }, { name: 'b', parameters: { b: 1, a: 2 } }] })
await drive(h, reordered, chunks)
check('reordered tools breaks the prefix', h.logs.at(-1).includes('divergeAt=1'), h.logs.at(-1))

// Restore the original order so the following append cases compare against it.
await drive(h, request(), chunks)

const appended = request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ],
})
const afterAppend = await record(h, appended, chunks)
check('appended history breaks at 2', afterAppend.divergeAt === 2, afterAppend.divergeAt)
check('appended history classified as append', afterAppend.kind === 'append', afterAppend.kind)
check('append keeps earlier prefix reusable', afterAppend.reuseChars > 0, afterAppend.reuseChars)
check('append keeps the untouched head reusable', afterAppend.reuseChars >= afterAppend.chars.history / 2 || afterAppend.reuseChars >= afterAppend.chars.system + afterAppend.chars.tools, afterAppend)

// Truncating history in the middle is not an append: it breaks reuse.
const rewritten = request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ],
})
const afterRewrite = await record(h, rewritten, chunks)
check('middle edit classified as rewrite', afterRewrite.kind === 'rewrite', afterRewrite.kind)

console.log('prefix segments above history')
// Same history as the previous prompt, edited system: the lane falls back to
// the closest prompt and the rewrite must be reported at segment 0.
const changedSystem = request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS2' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'yo' }] },
    { role: 'user', content: [{ type: 'text', text: 'again' }] },
  ],
})
const afterSystem = await record(h, changedSystem, chunks)
check('system change classified system', afterSystem.kind === 'system', afterSystem.kind)
check('system change breaks at 0', afterSystem.divergeAt === 0, afterSystem.divergeAt)
check('system change wastes whole prompt', afterSystem.invalidChars === afterSystem.promptChars, afterSystem)

const changedTools = request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS2' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ],
  tools: [{ name: 'a', parameters: {} }],
})
const afterTools = await record(h, changedTools, chunks)
check('tools change breaks at 1', afterTools.divergeAt === 1, afterTools.divergeAt)
check('tools change keeps system reusable', afterTools.reuseChars > 0, afterTools.reuseChars)

console.log('side requests do not poison the lane')
// A tiny prompt with a different system is a title/summary call, not the agent.
const side = await record(h, request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 't' }] },
    { role: 'user', content: [{ type: 'text', text: 'name this' }] },
  ],
}), chunks)
check('side request not compared to main prefix', side.kind === 'first' && side.divergeAt === null, side)

// The main lane must still match what it was before the side request ran.
const backToMain = await record(h, request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS2' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ],
  tools: [{ name: 'a', parameters: {} }],
}), chunks)
check('main lane survives a side request', backToMain.divergeAt === null && backToMain.kind === 'same', backToMain)

// A genuinely edited system prompt over the same history is measured, not
// swallowed: it must report the whole prompt as unusable.
const editedSystem = await record(h, request({
  messages: [
    { role: 'system', content: [{ type: 'text', text: 'SYS2 plus one rule' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ],
  tools: [{ name: 'a', parameters: {} }],
}), chunks)
check('edited system over same history measured', editedSystem.kind === 'system', editedSystem.kind)
check('edited system breaks at 0', editedSystem.divergeAt === 0, editedSystem.divergeAt)
check('edited system wastes whole prompt', editedSystem.invalidChars === editedSystem.promptChars, editedSystem)

console.log('wasted tokens')
// The mock bills 900 cached + 100 uncached tokens for a prompt of a few dozen
// characters: an implausible ratio, so no estimate is emitted rather than a
// nonsense one. The real ratio path is exercised further down.
check('implausible ratio suppresses the estimate', editedSystem.estInvalidTokens === undefined, {
  est: editedSystem.estInvalidTokens,
  chars: editedSystem.promptChars,
})
check('hit rate unchanged by diagnosis', editedSystem.hitRate === 0.9, editedSystem.hitRate)

console.log('token estimate on a realistic ratio')
const realistic = makeCtx()
apply(realistic.ctx, CONFIG)
// 4000 prompt chars billed as 1000 tokens is 4 chars/token, a normal ratio.
const realisticUsage = [{ type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } }]
await drive(realistic, request({ messages: [
  { role: 'system', content: [{ type: 'text', text: 'S'.repeat(4000) }] },
  { role: 'user', content: [{ type: 'text', text: 'hi' }] },
] }), realisticUsage)
const realisticRewritten = await record(realistic, request({ messages: [
  { role: 'system', content: [{ type: 'text', text: 'S'.repeat(4000) + 'x' }] },
  { role: 'user', content: [{ type: 'text', text: 'hi' }] },
] }), realisticUsage)
check('realistic ratio yields an estimate', typeof realisticRewritten.estInvalidTokens === 'number', realisticRewritten.estInvalidTokens)
check('estimate stays within the prompt', realisticRewritten.estInvalidTokens <= realisticRewritten.promptChars, {
  est: realisticRewritten.estInvalidTokens,
  prompt: realisticRewritten.promptChars,
})
// The estimate must be invalidChars divided by this request's own ratio, which
// is exactly invalidChars * billedInput / promptChars. Anything else is a
// dimension error and would over- or under-state the damage by a factor of the
// ratio itself.
const billedInput = 1000
const expectedNoWaste = (realisticRewritten.invalidChars * billedInput) / realisticRewritten.promptChars
check('estimate follows chars / (chars per token)', Math.abs(realisticRewritten.estInvalidTokens - expectedNoWaste) <= 1, {
  est: realisticRewritten.estInvalidTokens,
  expected: Math.round(expectedNoWaste),
})
check('estimate never exceeds the billed input', realisticRewritten.estInvalidTokens <= billedInput, {
  est: realisticRewritten.estInvalidTokens,
  billedInput,
})

console.log('usage fallback')
const h2 = makeCtx()
apply(h2.ctx, CONFIG)
await drive(h2, request(), [{ type: 'finish', reason: { kind: 'stop' }, usage: { inputTokens: 50, outputTokens: 5, cacheReadTokens: 50 } }])
check('finish-carried usage counted', h2.logs.at(-1).includes('hit=50.0%'), h2.logs.at(-1))

const h3 = makeCtx()
apply(h3.ctx, CONFIG)
await drive(h3, request(), [{ type: 'text', text: 'x' }])
check('no usage reports n/a', h3.logs.at(-1).includes('hit=n/a'), h3.logs.at(-1))

console.log('disabled')
const h4 = makeCtx()
apply(h4.ctx, { enabled: false, logFile: LOG_FILE })
check('disabled registers nothing', h4.ctx.handlers['llm/stream'] === undefined, Object.keys(h4.ctx.handlers))

console.log('salt isolation')
const h5 = makeCtx()
apply(h5.ctx, { ...CONFIG, sessionSalt: 'other-salt' })
await drive(h5, request(), chunks)
const salted = readLog().at(-1)
check('different salt still diagnoses', salted.kind === 'first' && salted.hitRate === 0.9, salted)
await drive(h5, request(), chunks)
check('different salt still self-consistent', h5.logs.at(-1).includes('divergeAt=none'), h5.logs.at(-1))

console.log('sink survives a broken path')
const h6 = makeCtx()
// A path whose parent is an existing *file* cannot be created on any platform,
// unlike `nul`, which Windows resolves as a device rather than a failure.
apply(h6.ctx, { ...CONFIG, logFile: join(LOG_FILE, 'nested', 'y.jsonl') })
const survived = await drive(h6, request(), chunks)
check('request still streams', survived.length === 3, survived.length)
check('failure reported not thrown', h6.logs.some((line) => line.includes('log write failed')), h6.logs)

console.log('session disposed drops state')
const h7 = makeCtx()
apply(h7.ctx, CONFIG)
const fresh = await record(h7, request({ sessionId: 's9' }), chunks)
check('new session starts at first', fresh.kind === 'first', fresh.kind)
h7.ctx.handlers['session/disposed']({ id: 's9' })
const afterEnd = await record(h7, request({ sessionId: 's9' }), chunks)
check('state cleared on session disposal', afterEnd.kind === 'first', afterEnd.kind)
// The harness event is session/disposed; the old session/end name is kept as a
// compatibility listener so a host that does emit it still clears the state.
h7.ctx.handlers['session/end']({ id: 's9' })
const afterLegacyEnd = await record(h7, request({ sessionId: 's9' }), chunks)
check('legacy session/end still clears state', afterLegacyEnd.kind === 'first', afterLegacyEnd.kind)

console.log('\ncacheWriteTokens counts in the hit-rate denominator')
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  // The three input counters are disjoint parts of one prompt, so a cache
  // write is neither a hit nor an uncached read; dividing by read+uncached
  // alone would report 800/900 instead of 800/1000.
  async function* withWrite() { yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 5, cacheReadTokens: 800, cacheWriteTokens: 100 } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request({ sessionId: 'cw' }), withWrite)) { /* drain */ }
  const r = readLog().at(-1)
  check('cacheWrite in denominator', Math.abs(r.hitRate - 0.8) < 1e-12, r.hitRate)
  check('uncachedInputTokens stays the uncached part', r.uncachedInputTokens === 100, r.uncachedInputTokens)
}

console.log('\nno-cache-data 检测')
{
  // 服务商用了真实 token 却没报 cacheReadTokens：这是路由到了无缓存计费的
  // 实例，不是缓存被打破。必须单独标记，不能混进 0% 平均。
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  async function* noField() { yield { type: 'usage', usage: { inputTokens: 40000, outputTokens: 50 } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), noField)) { /* drain */ }
  const rows = readLog()
  const r = rows.at(-1)
  check('标记 cacheDataMissing', r.cacheDataMissing === true, r.cacheDataMissing)
  check('hitRate 为 0 但有标记', r.hitRate === 0 && r.cacheDataMissing === true, r)
}
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  // cacheReadTokens 字段存在但值为 null：与缺失字段同义，不能当成真实的 0% 命中
  async function* nullField() { yield { type: 'usage', usage: { inputTokens: 40000, outputTokens: 50, cacheReadTokens: null } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), nullField)) { /* drain */ }
  const r = readLog().at(-1)
  check('null 字段标记 cacheDataMissing', r.cacheDataMissing === true, r.cacheDataMissing)
}
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  async function* undefField() { yield { type: 'usage', usage: { inputTokens: 40000, outputTokens: 50, cacheReadTokens: undefined } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), undefField)) { /* drain */ }
  const r = readLog().at(-1)
  check('undefined 字段标记 cacheDataMissing', r.cacheDataMissing === true, r.cacheDataMissing)
}
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  // 真实的 0 命中（字段存在且值为 0）是缓存真没命中，不能误标为 missing
  async function* realZero() { yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 0 } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), realZero)) { /* drain */ }
  const r = readLog().at(-1)
  check('真实 0 命中不标 missing', r.cacheDataMissing === false, r.cacheDataMissing)
}
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  // 报了 cacheReadTokens 的正常流量不带标记
  async function* withField() { yield { type: 'usage', usage: { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), withField)) { /* drain */ }
  const r = readLog().at(-1)
  check('正常流量无标记', r.cacheDataMissing === false, r.cacheDataMissing)
}
{
  const h = makeCtx()
  apply(h.ctx, CONFIG)
  // 零用量（探测请求）不标记
  async function* zero() { yield { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } } }
  for await (const _ of h.ctx.handlers['llm/stream'](request([{ role: 'user', content: 'u' }]), zero)) { /* drain */ }
  const r = readLog().at(-1)
  check('零用量不标记', r.cacheDataMissing === false, r.cacheDataMissing)
}

console.log(failures === 0 ? '\nALL PASS' : `\n${failures} FAILURE(S)`)
process.exit(failures === 0 ? 0 : 1)
