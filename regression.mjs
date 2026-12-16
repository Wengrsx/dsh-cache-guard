// Regression suite: request shapes, stream lifecycle, and failure containment.
// Every case here exists because a real defect was found in that area.
import { apply } from './index.js'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function harness(config = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-reg-'))
  process.env.DSH_HOME = dir
  const handlers = {}
  const logs = []
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug: (m) => logs.push(String(m)) },
  }
  ctx.handlers = handlers
  apply(ctx, { enabled: true, logFile: join(dir, 'p.jsonl'), sessionSalt: 's', ...config })
  const file = join(dir, 'p.jsonl')
  const read = () => existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []
  return { ctx, handlers, logs, read }
}

const USAGE = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }
async function* one() { yield { type: 'usage', usage: USAGE } }
const req = (m, extra) => ({ provider: 'p', model: 'm', reasoningEffort: 'high', messages: m, tools: [], sessionId: 's', ...extra })
const S = (t) => ({ role: 'system', content: [{ type: 'text', text: t }] })
const U = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })

function send(h, options, gen = one) {
  const before = h.read().length
  return (async () => {
    for await (const _ of h.ctx.handlers['llm/stream'](options, gen)) { /* drain */ }
    const all = h.read()
    return all.length > before ? all.slice(before) : []
  })()
}

console.log('content 表示等价性')
{
  const h = harness()
  await send(h, req([{ role: 'system', content: 'SYS-TEXT' }, U('u')]))
  const [r] = await send(h, req([{ role: 'system', content: [{ type: 'text', text: 'SYS-TEXT' }] }, U('u')]))
  check('system 字符串与数组等价', r.kind === 'same', r.kind)
}
{
  const h = harness()
  await send(h, req([S('S'), { role: 'user', content: 'hello' }]))
  const [r] = await send(h, req([S('S'), { role: 'user', content: [{ type: 'text', text: 'hello' }] }]))
  check('user 字符串与数组等价', r.kind === 'same', r.kind)
}
{
  const h = harness()
  await send(h, req([{ role: 'system', content: [{ type: 'image', url: 'a.png' }] }, U('u')]))
  const [r] = await send(h, req([{ role: 'system', content: [{ type: 'image', url: 'b.png' }] }, U('u')]))
  check('非 text 块内容变化被识别', r.kind === 'system', r.kind)
}

console.log('tools 指纹')
{
  const h = harness()
  await send(h, req([S('S')], { tools: [{ name: 't', inputSchema: { a: 1 } }] }))
  const [r] = await send(h, req([S('S')], { tools: [{ name: 't', inputSchema: { a: 2 } }] }))
  check('inputSchema 变化被识别', r.kind === 'tools', r.kind)
}
{
  const h = harness()
  await send(h, req([S('S')], { tools: [{ name: 't', description: 'old', parameters: {} }] }))
  const [r] = await send(h, req([S('S')], { tools: [{ name: 't', description: 'new', parameters: {} }] }))
  check('工具描述变化被识别', r.kind === 'tools', r.kind)
}
{
  const h = harness()
  await send(h, req([S('S')], { tools: [{ name: 'b', parameters: { x: 1, y: 2 } }, { name: 'a', parameters: {} }] }))
  const [r] = await send(h, req([S('S')], { tools: [{ name: 'b', parameters: { y: 2, x: 1 } }, { name: 'a', parameters: {} }] }))
  check('对象键序无关', r.kind === 'same', r.kind)
}
{
  const h = harness()
  await send(h, req([S('S')], { tools: [{ name: 'b', parameters: {} }, { name: 'a', parameters: {} }] }))
  const [r] = await send(h, req([S('S')], { tools: [{ name: 'a', parameters: {} }, { name: 'b', parameters: {} }] }))
  check('工具顺序变化被识别', r.kind === 'tools', r.kind)
}

console.log('序列化健壮性')
{
  const h = harness()
  const cyc = { name: 'c' }; cyc.self = cyc
  let err
  try { await send(h, req([S('S')], { tools: [cyc] })) } catch (e) { err = e }
  check('循环引用不抛错', err === undefined, err?.message)
  check('循环引用仍记账', h.read().length === 1, h.read().length)
}
{
  const h = harness()
  const mk = () => { const o = { name: 'c' }; o.self = o; return o }
  await send(h, req([S('S')], { tools: [mk()] }))
  const [r] = await send(h, req([S('S')], { tools: [mk()] }))
  check('相同循环结构指纹一致', r.kind === 'same', r.kind)
}
{
  const h = harness()
  let err
  try { await send(h, req([S('S')], { tools: [{ name: 't', parameters: { b: 1n } }] })) } catch (e) { err = e }
  check('BigInt 不抛错', err === undefined, err?.message)
}
{
  const h = harness()
  let err
  try { await send(h, req([S('S')], { tools: [{ name: 't', parameters: { d: new Date(0), m: new Map(), s: new Set([1]) } }] })) } catch (e) { err = e }
  check('Date/Map/Set 不抛错', err === undefined, err?.message)
}
{
  const h = harness()
  const shared = { x: 1 }
  let err
  try { await send(h, req([S('S')], { tools: [{ name: 't', parameters: { a: shared, b: shared } }] })) } catch (e) { err = e }
  check('共享引用（非循环）不抛错', err === undefined, err?.message)
}

console.log('并发与基线归属')
{
  const h = harness()
  await send(h, req([S('MAIN'), U('q1')]))
  const listener = h.ctx.handlers['llm/stream']
  // 两个请求都在同一旧基线上追加，第二个不得看到第一个的未完成状态
  const g1 = listener(req([S('MAIN'), U('q1'), U('q2')]), () => one())
  const g2 = listener(req([S('MAIN'), U('q1'), U('q3')]), () => one())
  for await (const _ of g1) { /* drain */ }
  for await (const _ of g2) { /* drain */ }
  const rows = h.read().slice(1)
  check('并发请求都基于同一旧基线', rows.every((r) => r.kind === 'append'), rows.map((r) => r.kind))
}

console.log('生命周期')
{
  const h = harness()
  async function* endDuring() {
    yield { type: 'text', text: 'a' }
    h.ctx.handlers['session/disposed']({ id: 's' })
    yield { type: 'usage', usage: USAGE }
  }
  let err
  try { await send(h, req([U('u')]), () => endDuring()) } catch (e) { err = e }
  check('流进行中销毁会话不抛错', err === undefined, err?.message)
  check('记录仍落盘', h.read().length === 1, h.read().length)
  check('用量仍被捕获', h.read()[0]?.hitRate === 0.9, h.read()[0]?.hitRate)
}
{
  const h = harness()
  async function* boom() { yield { type: 'text', text: 'a' }; throw new Error('upstream boom') }
  let err
  try { await send(h, req([U('u')]), () => boom()) } catch (e) { err = e }
  check('上游异常向外传播', err?.message === 'upstream boom', err?.message)
  check('上游抛错时仍写记录', h.read().length === 1, h.read().length)
}
{
  const h = harness()
  const gen = h.ctx.handlers['llm/stream'](req([U('u')]), async function* () {
    yield { type: 'text', text: 'x' }
    yield { type: 'usage', usage: USAGE }
  })
  for await (const _ of gen) break
  check('消费者提前 break 仍写记录', h.read().length === 1, h.read().length)
  check('提前 break 时无用量', h.read()[0]?.hitRate === undefined, h.read()[0]?.hitRate)
}

console.log('故障隔离')
{
  // messages 读取即抛错，模拟诊断阶段异常
  const h = harness()
  const poisoned = new Proxy({}, {
    get(_, prop) {
      if (prop === 'messages') throw new Error('poisoned')
      if (prop === 'sessionId') return 's'
      return undefined
    },
  })
  const chunks = [{ type: 'text', text: 'a' }, { type: 'usage', usage: USAGE }, { type: 'finish' }]
  const seen = []
  let err
  try {
    for await (const c of h.ctx.handlers['llm/stream'](poisoned, async function* () { for (const x of chunks) yield x })) seen.push(c)
  } catch (e) { err = e }
  check('诊断失败不抛给调用方', err === undefined, err?.message)
  check('诊断失败时 chunk 全部透传', seen.length === 3, seen.length)
  check('诊断失败时 chunk 同一引用', seen[1] === chunks[1], true)
  check('诊断失败时不留脏记录', h.read().length === 0, h.read().length)
}
{
  const badDir = mkdtempSync(join(tmpdir(), 'cg-bad-'))
  const handlers = {}
  const logs = []
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug: (m) => logs.push(String(m)) },
  }
  apply(ctx, { enabled: true, logFile: badDir, sessionSalt: 's' })
  const chunks = [{ type: 'text', text: 'a' }, { type: 'usage', usage: USAGE }]
  const seen = []
  let err
  try {
    for await (const c of handlers['llm/stream'](req([U('u')]), async function* () { for (const x of chunks) yield x })) seen.push(c)
  } catch (e) { err = e }
  check('写日志失败不抛错', err === undefined, err?.message)
  check('写日志失败时 chunk 仍透传', seen.length === 2, seen.length)
  check('报告了写失败', logs.some((m) => m.includes('log write failed')), logs)
}

console.log('流式语义')
{
  const h = harness()
  const order = []
  const chunks = [{ type: 'text', text: '1' }, { type: 'text', text: '2' }]
  for await (const c of h.ctx.handlers['llm/stream'](req([U('u')]), async function* () {
    for (const x of chunks) { order.push(`gen:${x.text}`); yield x }
  })) order.push(`out:${c.text}`)
  check('逐块 yield 无预取', order.join(',') === 'gen:1,out:1,gen:2,out:2', order)
}

console.log('隐私')
{
  const h = harness()
  await send(h, req(
    [S('SECRET-SYSTEM'), { role: 'user', content: 'SECRET-USER' }],
    { tools: [{ name: 't', description: 'SECRET-TOOL', parameters: {} }] },
  ))
  const raw = JSON.stringify(h.read())
  check('不含 system 原文', !raw.includes('SECRET-SYSTEM'), false)
  check('不含 user 原文', !raw.includes('SECRET-USER'), false)
  check('不含工具描述原文', !raw.includes('SECRET-TOOL'), false)
}

console.log('指纹覆盖 wire 字节（本轮修复的三个漏检）')
{
  const h = harness()
  // options.system 与 messages[0] 同时给出时，适配器用 \n\n 拼接，改后者必须被发现
  await send(h, req([S('MSG-A'), { role: 'user', content: 'hi' }], { system: 'OUTER' }))
  const [r] = await send(h, req([S('MSG-B'), { role: 'user', content: 'hi' }], { system: 'OUTER' }))
  check('双 system 源改 messages[0] 被识别', r.kind === 'system', r.kind)
}
{
  const h = harness()
  // tool 消息的 isError 线上序列化为 is_error，翻转它改变 wire 字节
  await send(h, req([S('S'), { role: 'tool', content: 'out', toolCallId: 'c1' }]))
  const [r] = await send(h, req([S('S'), { role: 'tool', content: 'out', toolCallId: 'c1', isError: true }]))
  check('isError 翻转被识别', r.kind === 'rewrite', r.kind)
}
{
  const h = harness()
  // assistant reasonings 的签名来自 source.replayState，会进入 thinking block
  const msg = (sig) => ({
    role: 'assistant',
    content: [{ type: 'text', text: 'ok' }, { type: 'reasoning', text: 'R' }],
    source: {
      kind: 'model', model: 'm',
      replayState: {
        response: { kind: 'deepseek-messages', version: 1, model: 'm' },
        blocks: [{ type: 'text' }, { type: 'reasoning', signature: sig }],
      },
    },
  })
  await send(h, req([S('S'), msg('SIG1')]))
  const [r] = await send(h, req([S('S'), msg('SIG2')]))
  check('replayState 签名变化被识别', r.kind === 'rewrite', r.kind)
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
