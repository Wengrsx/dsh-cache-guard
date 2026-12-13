// Checks for the log summariser: which records may contribute to a waste total.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

const script = join(import.meta.dirname, 'tools-replay.mjs')
let fails = 0
function check(label, cond, detail) {
  if (cond) console.log(`  ok   ${label}`)
  else { fails += 1; console.log(`  FAIL ${label} ${detail === undefined ? '' : JSON.stringify(detail)}`) }
}

function run(rows) {
  const dir = mkdtempSync(join(tmpdir(), 'cg-replay-'))
  const file = join(dir, 'log.jsonl')
  writeFileSync(file, rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8')
  return execFileSync(process.execPath, [script, file], { encoding: 'utf8' })
}

const usage = { inputTokens: 100, outputTokens: 20, cacheReadTokens: 900 }

console.log('剔除规则')
{
  // first 行没有任何基线，不该贡献浪费
  const out = run([
    { at: 't1', kind: 'first', estInvalidTokens: 5000, promptChars: 1000, usage },
  ])
  check('first 行的估算被剔除', out.includes('first row cannot estimate waste'), out)
  check('真浪费合计不含它', out.includes('真浪费（prefix 该命中却被打断）: 0 条'), out)
}

{
  // 估算超过计费输入，自相矛盾
  const out = run([
    { at: 't1', kind: 'rewrite', estInvalidTokens: 999999, promptChars: 100, usage, newChars: 0 },
  ])
  check('超量估算被剔除', out.includes('exceeds billed input'), out)
}

{
  // 旧版 append 把新增消息算成浪费
  const out = run([
    { at: 't1', kind: 'append', estInvalidTokens: 800, promptChars: 4000, usage },
  ])
  check('旧版 append 估算被剔除', out.includes('billed new messages as waste'), out)
}

{
  // 新版 append 携带 newChars，估算为 0，应保留在统计里但不计入浪费
  const out = run([
    { at: 't1', kind: 'append', estInvalidTokens: 0, estNewTokens: 300, promptChars: 4000, usage, newChars: 1200 },
  ])
  check('新版 append 不被剔除', !out.includes('估算已剔除') || out.includes('估算已剔除: 0'), out)
  check('新版 append 计入新增开销', out.includes('新增开销'), out)
}

console.log('\n分类不受剔除影响')
{
  const out = run([
    { at: 't1', kind: 'append', estInvalidTokens: 800, promptChars: 4000, usage },
    { at: 't2', kind: 'append', estInvalidTokens: 0, estNewTokens: 300, promptChars: 4000, usage, newChars: 1200 },
  ])
  // 两条 append 都应出现在 kind 分布里
  const appendLine = out.split('\n').find((line) => line.trim().startsWith('append'))
  check('被剔除估算的行仍计入 kind 分布', appendLine !== undefined && appendLine.includes('2'), appendLine)
}

console.log('\n真浪费只统计非零')
{
  const out = run([
    { at: 't1', kind: 'rewrite', estInvalidTokens: 500, promptChars: 4000, usage, newChars: 0 },
    { at: 't2', kind: 'same', estInvalidTokens: 0, promptChars: 4000, usage, newChars: 0 },
  ])
  check('统计为 1 条非零', out.includes(': 1 条有非零估算'), out)
  check('合计为 500', out.includes('约 500 tok'), out)
}

console.log('\n空日志与缺参数')
{
  const dir = mkdtempSync(join(tmpdir(), 'cg-empty-'))
  const file = join(dir, 'empty.jsonl')
  writeFileSync(file, '', 'utf8')
  let err
  try { execFileSync(process.execPath, [script, file], { encoding: 'utf8' }) } catch (e) { err = e }
  check('空日志不崩溃', err === undefined, err?.message)

  let err2
  try { execFileSync(process.execPath, [script], { encoding: 'utf8', stdio: 'pipe' }) } catch (e) { err2 = e }
  check('缺参数返回非零退出码', err2 !== undefined, err2 === undefined)
  check('缺参数给出用法提示', String(err2?.stderr ?? '').includes('usage:'), String(err2?.stderr ?? ''))
}

console.log('\nv1 记录（无 kind）仍能分类')
{
  const out = run([
    { at: 't1', changed: null, chars: { system: 10, tools: 5, history: 100 }, promptChars: 115, usage },
    { at: 't2', changed: 'system', chars: { system: 10, tools: 5, history: 100 }, promptChars: 115, usage },
  ])
  check('v1 same 被识别', out.includes('same(v1)'), out)
  check('v1 system 被识别', out.includes('system(v1)'), out)
}

console.log('\nBOM 开头不崩')
{
  const dir = mkdtempSync(join(tmpdir(), 'cg-bom-'))
  const file = join(dir, 'bom.jsonl')
  writeFileSync(file, '\uFEFF' + JSON.stringify({ at: 't1', kind: 'same', chars: {}, promptChars: 1, usage }) + '\n', 'utf8')
  let err
  let out
  try { out = execFileSync(process.execPath, [script, file], { encoding: 'utf8' }) } catch (e) { err = e }
  check('BOM 文件可解析', err === undefined, err?.message)
  check('BOM 文件分类正确', String(out).includes('same'), out)
}

console.log('\n漂移行混入主日志时不污染统计')
{
  // 配置失误：toolDriftFile 与 logFile 指向同一文件
  const out = run([
    { at: 't1', kind: 'first', divergeAt: null, chars: { system: 10, tools: 5, history: 20 }, promptChars: 35, usage, hitRate: 0.9 },
    { at: 't2', kind: 'tools', toolsChars: 47, drift: [{ tool: 'a', change: 'modified' }] },
  ])
  check('请求计数不含漂移行', out.includes('请求记录: 1'), out.split('\n')[0])
  check('提示跳过漂移行', out.includes('非请求记录已跳过'), out)
  check('不产生虚假 tools 分类', !/^ {2}tools\s/m.test(out), out)
}

console.log('\n纯请求日志不显示跳过提示')
{
  const out = run([
    { at: 't1', kind: 'first', divergeAt: null, chars: { system: 10, tools: 5, history: 20 }, promptChars: 35, usage, hitRate: 0.9 },
  ])
  check('无跳过提示', !out.includes('非请求记录已跳过'), out)
  check('请求计数正确', out.includes('请求记录: 1'), out.split('\n')[0])
}

console.log('\nappend 但历史变短时标为矛盾且不计入浪费')
{
  const out = run([
    { at: 't1', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't2', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage, hitRate: 0.5, newChars: 0, invalidChars: 50000, estInvalidTokens: 4000 },
  ])
  check('检测到矛盾记录', out.includes('自相矛盾的记录: 1'), out)
  check('矛盾记录不计入浪费', !out.includes('4000 tok\n'), out)
  check('说明是旧记录缺 session', out.includes('没有 session 指纹的旧记录'), out)
}

console.log('\n带 session 时，跨会话的历史变化不算矛盾')
{
  const out = run([
    { at: 't1', session: 'aaaa1111', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't2', session: 'bbbb2222', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage, hitRate: 0.9, newChars: 100, invalidChars: 0 },
  ])
  check('跨会话不误报矛盾', !out.includes('自相矛盾的记录'), out)
}

console.log('\n同 session 内历史变短仍是矛盾')
{
  const out = run([
    { at: 't1', session: 'same1234', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't2', session: 'same1234', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage, hitRate: 0.5, newChars: 0, invalidChars: 50000 },
  ])
  check('同会话矛盾被抓到', out.includes('自相矛盾的记录: 1'), out)
  check('标为新版本真实缺陷', out.includes('新版本仍会产生的真实缺陷'), out)
}

console.log('\n并发交错时按会话分组比对')
{
  // A 的两条记录之间夹着 B 的一条；只看相邻行会漏掉这个矛盾
  const out = run([
    { at: 't1', session: 'aaaaaaa1', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't2', session: 'bbbbbbb2', kind: 'append', chars: { system: 100, tools: 50, history: 800000 }, promptChars: 800150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 },
    { at: 't3', session: 'aaaaaaa1', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage, hitRate: 0.5, newChars: 0, invalidChars: 50000 },
  ])
  check('交错时仍检出矛盾', out.includes('自相矛盾的记录: 1'), out)
}

console.log('\n三个会话完全交错时各自独立比对')
{
  const rows = []
  // A 长 -> B 长 -> C 长 -> A 短（矛盾）-> B 短（矛盾）
  rows.push({ at: 't1', session: 'sessAAAA', kind: 'append', chars: { system: 100, tools: 50, history: 900000 }, promptChars: 900150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 })
  rows.push({ at: 't2', session: 'sessBBBB', kind: 'append', chars: { system: 100, tools: 50, history: 880000 }, promptChars: 880150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 })
  rows.push({ at: 't3', session: 'sessCCCC', kind: 'append', chars: { system: 100, tools: 50, history: 860000 }, promptChars: 860150, usage, hitRate: 0.99, newChars: 0, invalidChars: 0 })
  rows.push({ at: 't4', session: 'sessAAAA', kind: 'append', chars: { system: 100, tools: 50, history: 50000 }, promptChars: 50150, usage, hitRate: 0.5, newChars: 0, invalidChars: 50000 })
  rows.push({ at: 't5', session: 'sessBBBB', kind: 'append', chars: { system: 100, tools: 50, history: 60000 }, promptChars: 60150, usage, hitRate: 0.5, newChars: 0, invalidChars: 60000 })
  const out = run(rows)
  check('检出两条矛盾', out.includes('自相矛盾的记录: 2'), out)
}

console.log(fails === 0 ? '\nALL PASS' : `\n${fails} FAILURE(S)`)
process.exit(fails === 0 ? 0 : 1)
