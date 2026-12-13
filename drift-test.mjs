// Tool-schema drift detection: the code path that answers "which tool changed".
import { apply } from './index.js'
import { mkdtempSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function harness(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-drift-'))
  process.env.DSH_HOME = dir
  const handlers = {}
  const ctx = {
    effect(fn) { return fn() },
    on(e, l) { handlers[e] = l; return () => { delete handlers[e] } },
    logger: { debug() {} },
  }
  ctx.handlers = handlers
  apply(ctx, { enabled: true, logFile: join(dir, 'log.jsonl'), sessionSalt: 's', ...extra })
  const read = (name) => {
    const f = join(dir, name)
    return existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l)) : []
  }
  return { ctx, handlers, read }
}

const USAGE = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }
async function* one() { yield { type: 'usage', usage: USAGE } }
const req = (tools, extra) => ({
  provider: 'p', model: 'm', reasoningEffort: 'high',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'u' }] }],
  tools, sessionId: 's', ...extra,
})
async function send(h, options) {
  for await (const _ of h.ctx.handlers['llm/stream'](options, one)) { /* drain */ }
}

console.log('=== 默认关闭：不写漂移文件 ===')
{
  const h = harness()
  await send(h, req([{ name: 't', description: 'v1', parameters: {} }]))
  await send(h, req([{ name: 't', description: 'v2', parameters: {} }]))
  check('默认不产生漂移文件', h.read('cache-guard-drift.jsonl').length === 0, h.read('cache-guard-drift.jsonl').length)
}

console.log('\n=== 开启后：检测描述变化并给出窗口 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 'read_file', description: 'Read a file from disk', parameters: { path: { type: 'string' } } }]))
  await send(h, req([{ name: 'read_file', description: 'Read a file from disk or stdin', parameters: { path: { type: 'string' } } }]))
  const rows = h.read('drift.jsonl')
  check('写出一条漂移记录', rows.length === 1, rows.length)
  const drift = rows[0]?.drift?.[0]
  check('识别为 modified', drift?.change === 'modified', drift?.change)
  check('指向具体工具名', drift?.tool === 'read_file', drift?.tool)
  check('带出 before 窗口', typeof drift?.before === 'string' && drift.before.length > 0, drift?.before?.slice(0, 40))
  check('带出 after 窗口', typeof drift?.after === 'string' && drift.after.includes('stdin'), drift?.after?.slice(0, 60))
  check('记录了长度变化', typeof drift?.delta === 'number', drift?.delta)
}

console.log('\n=== 工具新增与删除 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 'a', parameters: {} }]))
  await send(h, req([{ name: 'a', parameters: {} }, { name: 'b', parameters: {} }]))
  await send(h, req([{ name: 'b', parameters: {} }]))
  const rows = h.read('drift.jsonl')
  const added = rows.flatMap((r) => r.drift).filter((d) => d.change === 'added')
  const removed = rows.flatMap((r) => r.drift).filter((d) => d.change === 'removed')
  check('检测到新增 b', added.some((d) => d.tool === 'b'), added)
  check('检测到删除 a', removed.some((d) => d.tool === 'a'), removed)
}

console.log('\n=== 无变化时不写漂移 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  const tools = [{ name: 't', parameters: { a: 1 } }]
  await send(h, req(tools))
  await send(h, req(tools))
  await send(h, req([{ name: 't', parameters: { a: 1 } }]))
  check('相同 tools 不产生漂移记录', h.read('drift.jsonl').length === 0, h.read('drift.jsonl').length)
}

console.log('\n=== 键序变化不算漂移（canonical 化后相同）===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 't', parameters: { a: 1, b: 2 } }]))
  await send(h, req([{ name: 't', parameters: { b: 2, a: 1 } }]))
  check('键序无关', h.read('drift.jsonl').length === 0, h.read('drift.jsonl').length)
}

console.log('\n=== 顺序变化不算漂移（排序后相同）===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 'a', parameters: {} }, { name: 'b', parameters: {} }]))
  await send(h, req([{ name: 'b', parameters: {} }, { name: 'a', parameters: {} }]))
  check('工具顺序无关', h.read('drift.jsonl').length === 0, h.read('drift.jsonl').length)
}

console.log('\n=== 无工具的旁路请求不清空基线 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  const tools = [{ name: 'a', parameters: {} }, { name: 'b', parameters: {} }]
  await send(h, req(tools))
  // 起标题一类的旁路请求：没有工具
  await send(h, req([]))
  // 真实请求回归，工具集没变
  await send(h, req(tools))

  const rows = h.read('drift.jsonl')
  const changes = rows.flatMap((r) => r.drift)
  const removals = changes.filter((d) => d.change === 'removed')
  const additions = changes.filter((d) => d.change === 'added')
  check('不产生虚假的 removed', removals.length === 0, removals.map((d) => d.tool))
  check('不产生虚假的 added', additions.length === 0, additions.map((d) => d.tool))
  check('旁路请求被单独标记', changes.some((d) => d.change === 'side-request-without-tools'), changes.map((d) => d.change))
}

console.log('\n=== 旁路请求之后，真实变化仍能被抓到 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 'a', description: 'v1', parameters: {} }]))
  await send(h, req([]))
  await send(h, req([{ name: 'a', description: 'v2', parameters: {} }]))
  const changes = h.read('drift.jsonl').flatMap((r) => r.drift)
  const modified = changes.filter((d) => d.change === 'modified')
  check('仍能识别真实修改', modified.length === 1 && modified[0].tool === 'a', modified)
}

console.log('\n=== 进程从未见过工具时，空列表是真实状态 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([]))
  const rows = h.read('drift.jsonl')
  check('首次空工具不报旁路', rows.length === 0 || !JSON.stringify(rows).includes('side-request'), rows)
}

console.log('\n=== 先无工具、后有工具，应识别为新增 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([]))
  await send(h, req([{ name: 'a', parameters: {} }]))
  const changes = h.read('drift.jsonl').flatMap((r) => r.drift)
  check('识别为 added', changes.some((d) => d.change === 'added' && d.tool === 'a'), changes)
}

console.log('\n=== 不泄漏完整 schema ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl', toolDriftContext: 10 })
  const secret = 'SECRET_PARAM_NAME_XYZ'
  await send(h, req([{ name: 't', description: 'aaaaaaaaaa', parameters: { [secret]: { type: 'string' } } }]))
  await send(h, req([{ name: 't', description: 'bbbbbbbbbb', parameters: { [secret]: { type: 'string' } } }]))
  const raw = JSON.stringify(h.read('drift.jsonl'))
  // 变化点在 description，上下文只有 10 字符，不应触及参数字段
  check('窗口受限，未包含远处内容', !raw.includes(secret), { leaked: raw.includes(secret) })
  console.log('    漂移记录大小:', raw.length, '字节')
}

console.log('\n=== 主日志不受影响 ===')
{
  const h = harness({ toolDriftFile: 'drift.jsonl' })
  await send(h, req([{ name: 't', description: 'v1', parameters: {} }]))
  await send(h, req([{ name: 't', description: 'v2', parameters: {} }]))
  const rows = h.read('log.jsonl')
  check('主日志仍每条一行', rows.length === 2, rows.length)
  check('主日志不含 schema 原文', !JSON.stringify(rows).includes('v1') && !JSON.stringify(rows).includes('v2'), true)
  check('主日志记录 tools 字符数', typeof rows[0].chars.tools === 'number', rows[0].chars)
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
