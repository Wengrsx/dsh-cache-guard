# 缓存守卫

诊断 DeepSeek 前缀缓存（KV Cache）命中情况，回答两个问题：**这次请求为什么没能吃到缓存**，以及**被打掉的前缀值多少 token**。

## 为什么“不改请求”才是省钱

DeepSeek 的缓存按**前缀精确匹配**，以 64 token 为落盘粒度。服务商侧可复用的范围终止于第一个与上次不同的 token。也就是说：

- system prompt 改一个字 → 从该 token 起全部失效
- 工具 schema 增删一个工具或改一处描述 → 从第一个变化的 schema 起全部失效
- 历史消息中间被替换或裁剪 → 从被裁剪位置起全部失效

真实记录里最典型的一次：system 从 55187 字符变成 55348 字符（**只加了 161 字符**），同一请求的命中率从 99% 掉到 **25.5%**。加了 161 个字符，整个 55k 前缀重新计费。这就是本插件要暴露的东西。

本插件**只观察、不改写**：

- 监听 `llm/stream`，把请求原样交给 `next()`，不修改 provider / model / effort / messages / tools
- 返回的流逐块原样转发，发给服务商的字节与未安装时完全一致
- 不注册任何 tool，不注入任何 prompt。**这是硬约束**：工具 schema 属于请求前缀的一部分，新增一个工具会让整段前缀变化，直接破坏缓存

## 分类：append 与 rewrite 的区别

旧版本只会说“history 段变了”，但**追加历史是免费的**（前面的前缀继续复用），**中途改写才是昂贵的**。两者都落在 history 段，性质完全相反。本版本逐条消息做指纹，算出共享前缀：

| `kind` | 含义 | 缓存后果 |
|---|---|---|
| `first` | 本进程首次见到此前缀，无可比基线 | 未知（不估算） |
| `same` | 与上次逐字节一致 | 全额复用 |
| `append` | 历史只在尾部追加 | 旧前缀全额复用，新消息本来就没缓存 |
| `rewrite` | 历史中途被改写/插入/截断 | 从断点起全部失效 |
| `tools` | 工具 schema 变了 | system 仍可复用，tools 起失效 |
| `system` | system prompt 变了 | 整段前缀失效 |
| `model` | provider/model 变了（会话内切换路由） | 新路由没有该前缀的缓存，整段冷启动 |

`reuseChars` 是可复用字符数，`invalidChars` 是**本该命中却被打破**的字符数，`newChars` 是首次进入上下文、本来就不可能命中的字符数。

三者满足 `reuseChars + invalidChars + newChars = promptChars`。

**这个区分很重要**：纯追加时 `invalidChars = 0`、`newChars > 0`。新增的消息从来没被缓存过，花钱但不是浪费。把 append 算成浪费，会让报告里充满“损失”，实际一分钱都没白花。

## 记录字段

每次模型请求写一行 JSON 到 `$DSH_HOME/cache-guard.jsonl`：

| 字段 | 含义 |
|---|---|
| `kind` | 上表的分类 |
| `divergeAt` | 分叉段位：`-1`=provider/model（整段冷启动），`0`=system，`1`=tools，`2`=history，`null`=无基线或完全一致 |
| `reuseChars` | 可命中缓存的字符数 |
| `invalidChars` | 本该命中却被打破的字符数 |
| `newChars` | 首次进入上下文、本来就无法命中的字符数 |
| `chars` | 各段字符数 |
| `promptChars` | 本次请求总字符量 |
| `usage` | 服务商上报的原始用量 |
| `hitRate` | `cacheReadTokens / (cacheReadTokens + inputTokens + cacheWriteTokens)` |
| `estInvalidTokens` | 真浪费折算成 token |
| `estNewTokens` | 新增开销折算成 token |

`hitRate` 的语义依据 `TokenUsage`：三个输入计数互斥，`inputTokens` 只含未缓存输入，`cacheWriteTokens` 是本次新写入缓存的输入，所以分母是三者之和。实测 `totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`，可用于校验。

`estInvalidTokens` 的计算是**除法**：`invalidChars ÷ (promptChars ÷ billedInput)`。字符换 token 必须除以比率，乘上去会放大约 `比率²` 倍——曾经实测到 37 万字符的请求被报成 147 万 token，正是这个量纲错误。

字符/token 比只在 **1~10** 区间内才用于估算。超出说明计数和 prompt 描述的不是同一件事（流被截断、代理改写），此时报 `null` 而不是编一个数。

## `append` 的判定是严格的

`append` 要求**上一条历史被完整保留**，只在尾部增长。少一条消息就算 `rewrite`，因为前缀匹配是全有或全无：第 3 条变了，第 4 条内容相同也不能复用。

因此没有按比例放宽的余地。曾用 `appendRatio=0.95` 做宽松判定，结果 `[A,B,C]` 变成 `[A,X,B,C]` 被判成追加，把插入点之后的 `B`、`C` 也算成可复用，**低报了浪费**。该配置项已删除。

## 内存有界

每个不同的 system prompt 占一条 lane。会话数 × system 变体数会累积，所以：

- `maxLanesPerSession`（默认 32）：单个会话最多保留 32 条 lane，超出时淘汰最久未用的
- `laneTtlMinutes`（默认 120）：整个会话的 lane 空闲超过此时长就丢弃，且清理最多每 TTL 执行一次，不会每请求扫全表

`apply` 入口会用 `Config.parse` 规范化配置。少了这一步，调用方漏填一个字段时 `maxLanesPerSession` 是 `undefined`，`size <= undefined` 恒假，导致**每次请求都淘汰刚写入的 lane**，主前缀基线当场丢失。

## `first` 不等于浪费

进程刚启动时内存里没有基线，但这**不代表服务商丢了缓存**——DeepSeek 的前缀缓存存在服务端磁盘上，比本进程的内存活得久。所以 `first` 的记录：

- `divergeAt` = `null`，不声称分叉
- `reuseChars` / `invalidChars` = `null`，无法测量
- `estInvalidTokens` 不输出
- `hitRate` 照常输出（这个来自真实用量，永远可信）

典型实例：重启后首条请求 `hitRate=99.75%`，旧逻辑却报 `invalidChars=369925`、`estInvalidTokens=1468840`。命中 99.75% 和浪费 147 万 token 不可能同时成立。

## 旁路请求不会误报

同一 session 里会穿插完全不同 system prompt 的小请求（起标题、生成摘要）。旧版本用一条 session 状态去比，把这些算成 `system` 变化——日志里那 42 条 `divergeAt=0` 全是这个误报，主请求回来后命中率仍是 96~99%。

本版本按 **system 指纹分道**：不同 system 各走各的对照基准，互不污染。同时保留一条“同 session 内历史重叠最多”的回退基准，因此 system 真的被改写时（历史还在），仍然会被测出来并报成 `system`。

## 配置

```yaml
- id: cache-guard
  name: '@local/cache-guard'
  config:
    enabled: true
    logFile: cache-guard.jsonl       # 相对 $DSH_HOME，或绝对路径
    sessionSalt: cache-guard
    maxLanesPerSession: 32           # 单会话保留的 system lane 上限
    laneTtlMinutes: 120              # 会话 lane 空闲过期
    toolDriftFile: ''                # 留空=关闭工具漂移诊断
    toolDriftContext: 80             # diff 窗口半径
    recordSessionId: true            # 记录会话指纹，汇总才能区分对话
```

## 怎么用它省预算

1. 先看 `kind`。`append`/`same` 属于健康，`rewrite`/`system`/`tools` 才是浪费。
2. 再看 `estInvalidTokens` 排序。一次 `system` 变化打掉 55k 字符 ≈ 1.5k~3k token，比几十次 `append` 加起来都贵。
3. `divergeAt` 长期为 `0` 或 `1`，说明每次请求都在重建前缀，缓存基本没生效。
4. `hitRate` 已在高位且 `kind` 为 `same` 时，**不要**为了“省 token”去动它。
5. `estNewTokens` 高是正常的——上下文在增长，那部分钱本来就该花。别把两列加起来看。

## 真实数据回放

对已有日志做交叉验证。v1 记录只保存段级指纹，无法区分追加与改写，因此按“history 字符数是否增长”做保守推断；v2 记录可直接读 `kind`：

| 分类 | 请求数 | 平均命中 | 低于 80% 的占比 |
|---|---|---|---|
| append（v2 实测） | 71 | 99.5% | 0.0% |
| first（v2 实测） | 2 | 99.5% | 0.0% |
| history-grew（v1 推断） | 1373 | 98.2% | 0.8% |
| same | 41 | 80.0% | 22.0% |
| history-not-grew（v1 改写嫌疑） | 49 | 96.0% | 4.1% |
| system | 38 | 47.0% | 52.6% |
| tools | 3 | 74.2% | 33.3% |

三个结论：

- `append` 平均命中 99.5%、零条低于 80%，分类可信。
- `system` 平均命中 47%，与“前缀整段失效”完全吻合。
- `first` 平均命中 99.5%，证明“本进程没见过”与“服务商没缓存”完全是两件事。

## 指纹必须认得出「同一内容的不同写法」

调用方传同一个 prompt 有几种写法，指纹必须归一化，否则会把「没变」判成「变了」：

| 写法 | 状态 |
|---|---|
| `content: 'hi'` | 等价 |
| `content: [{ type: 'text', text: 'hi' }]` | 等价 |
| `{ role: 'system', content: '...' }` | 等价 |
| `options.system = '...'` | 等价 |

当两个 system 来源同时存在时，适配器把它们用空行拼起来发给服务商——所以指纹算的是拼接后的文本。改其中任何一个都会被发现。

**工具顺序是字节的一部分，不能归一化。** 适配器按数组顺序序列化 schema，harness 自己的 `headerEquals` 也逐位比较。早期版本按名字排序后再算指纹，于是「工具换个顺序」被判成 `same`——实际 prompt 已经变了。对象**键**的排序是安全的（`canonicalJson` 做这件事），数组**顺序**不是。

同样会进 fingerprint 的还有 `isError`（线上序列化为 `is_error`）和 assistant 的 `source.replayState`（reasoning block 的签名从那里来）。漏掉任何一个都会把真实的 wire 变化报成 `same`。

反过来，**非 text 块的内容也必须进指纹**。早期版本只记录块类型，于是 `[{type:'image', url:'a.png'}]` 换成 `b.png` 被判成 `same`——图换了，缓存当然全灭，报告却说没事。现在整块参与指纹。

工具同理：schema 字段名在不同 provider 下叫 `parameters` / `inputSchema` / `input_schema`。只读其中一个字段，换 provider 后所有 schema 变化都会漏检。现在整个工具对象（除 name 外）都进指纹。

## 诊断绝不能弄坏请求

`llm/stream` 是旁路观察点，不是请求链的参与者。这条线的纪律：

- `observe()` 整体包在 `try` 里，任何异常都退化为 `return next()`，一个 chunk 都不改
- 收尾的记账单独包 `try`，写日志失败只报 debug，不影响已完成的流
- 上游流自己的异常**必须原样抛出**，不能被吞掉
- 逐块 `yield`，不预取、不缓存整个流

序列化路径曾有三个能把请求打崩的输入：循环引用（栈溢出）、`BigInt`（`JSON.stringify` 抛错）、以及会拒绝序列化的标量。现在分别降级为 `"[circular]"`、字符串形式、和 `"[unserializable]"`。

## 并发基线归属

lane 在**流结束时**更新，不在请求发起时。否则两个背靠背的请求里，第二个会拿第一个的未完成状态当基线，把正常的追加判成改写。

## 汇总时如何剔除不可信的估算

日志跨了三个版本的语义，直接相加会把「没浪费的钱」算成浪费：

| 世代 | 特征 | 隐患 |
|---|---|---|
| v1 | 只有段级指纹，无 `kind` | 无浪费估算 |
| v2 早期 | 有 `kind`，无 `newChars` | **把新增消息算成浪费** |
| v2 现行 | 有 `newChars` | 只有被打断的前缀才算浪费 |

`tools-replay.mjs` 因此只把**自洽的估算**计入合计，剔除规则有四条：

1. `kind=first` 的行没有基线，不估算浪费
2. 估算超过本次计费输入（`cacheReadTokens + inputTokens`），自相矛盾
3. 估算超过 prompt 字符数的十倍，量纲不可能
4. `append` 但缺 `newChars` 字段，说明是新旧语义混用

**剔除只作用于合计，不影响分类统计**。`kind` 标签和浪费数值是两回事，一条记录的估算不可信不代表它的分类错了。

输出会分别列出被剔除的条数、原因和涉及的总量，便于判断是历史遗留还是当前仍在产生。

### 漂移行混进主日志时要能分辨

一个容易犯的配置错误：把 `toolDriftFile` 和 `logFile` 指向同一个文件。此时两种结构完全不同的行混在一起，按 `kind` 分组会凭空造出一个 `tools` 分类——那些行根本不是请求。

汇总器用结构区分：带 `drift` 或缺少 `promptChars` 的行不是请求记录，单独计数并跳过，不参与分类与合计。输出会明确写出跳过了多少条。

## 工具 schema 漂移诊断

真实数据里最贵的问题不是 system，是 **tools**。工具 schema 在 prompt 里比 system 更靠前，它一变，后面的 schema 与全部历史一起作废。实测片段：

| 时刻 | tools 变化 | 命中率 |
|---|---|---|
| 06:53:39 | 26073 → 26466 | 26.0% |
| 10:11:34 | 26466 → 27153 | 25.5% |
| 10:34:07 | 27153 → 26760 | 9.2% |
| 12:09:43 | 26760 → 27153 | 24.6% |

差值只有几百字符，命中率却跌到个位数。

主日志只存 tools 段的 hash 与总长度，够判断「变没变」，不够回答「哪个工具变了」。要定位就得看内容，但那会破坏隐私设计。

折中方案：`toolDriftFile` 指向一个**独立文件**，默认关闭。开启后每次检测到漂移写一行，内容是：

```json
{
  "tool": "read_file",
  "change": "modified",
  "chars": 412,
  "at": 120,
  "beforeLen": 412,
  "afterLen": 438,
  "delta": 26,
  "before": "<变化点前 80 字符>",
  "after": "<变化点后 80 字符>"
}
```

只保留**首个与末个差异位置附近**的窗口，不是整份 schema。`toolDriftContext` 控制窗口大小。主日志的隐私约束不变。

判断依据：工具名、变化类型（`added` / `removed` / `modified`）、长度变化、以及那段可读的 diff 窗口。工具**顺序**会改变 wire 字节，因此不再是「不会误报」的归一化对象；对象键序仍然归一化。

### 空工具列表不算基线

起标题、生成摘要、健康探测这类旁路请求不带工具。如果把 `tools: []` 当成基线，会同时造成两个问题：

1. 记录里出现 50 多条虚假的 `removed`，紧接着又是同样多的 `added`
2. 基线被清空，之后第一个真实请求看起来像「全部新加」

真实日志曾出现过一次：`13:43:45` 记录 58 个工具全部 `removed`、`toolsChars=0`，3 秒后全部 `added`。那不是抖动，是一次旁路请求。

现在规则是：**进程已经见过非空工具集后，遇到空列表只记一条 `side-request-without-tools`，不更新基线**。而进程从未见过工具时（首次请求就是空的），空列表是真实状态，照常记录，这样之后真实工具到达仍会被识别为 `added`。

这个判定只影响诊断，不改变任何请求内容。

## 记录必须能区分会话

早期版本的日志**不记录会话身份**，只有一个全局的时间序列。后果很具体：

- 插件内部按会话分 `lane` 比对，日志却把多个会话揉成一串
- 事后汇总时把 A 会话的 114 万字符历史与 B 会话的 8.9 万字符历史相邻比较
- 于是一条记录被判为 `append`，历史却「变小了」——这在定义上不可能

真实日志里这样的矛盾记录有 **71 条**，而且因为被判成 `append`，它们的 `invalidChars` 全是 0，**掩盖了真实浪费**。

现在每条记录带一个 `session` 字段：`digest('session:' + sessionKey)` 取前 8 位。是加盐指纹，不是会话 ID 本身，仍不可反查。`recordSessionId: false` 可关闭。

`tools-replay.mjs` 据此做两件事：

1. 同一会话内 `append` 却历史变短 → 标为自相矛盾，排除出浪费合计
2. 跨会话的历史变化不再误报，因为基线本来就不同

## 已知边界

- 只在 Host 侧记录到 JSONL，**没有客户端面板**。查看请读文件，或跑 `tools-replay.mjs` 做汇总。
- 指纹按段计算。`tools` 与 `history` 段内改动不细分到具体哪个工具或哪条消息。
- `estInvalidTokens` 是估算：字符/token 比取自同一次请求，短请求上偏差较大。
- 一次性非会话调用归入 `anonymous` 会话。
- v1 日志没有 `kind` 字段，`tools-replay.mjs` 会按旧字段回退成 `xxx(v1)`。
- 从 `[A]` 变成 `[A, B, C]` 与「在 A 后插入 B」在纯前缀视角下不可区分，按追加处理。
- 非文本块（图片、文件）按序列化后的 JSON 计算字符数，与真实视觉 token 不成比例。方向是**高估字符**，因此会低估浪费比例。系统提示以纯文本为主的场景影响很小。
- 指纹计算与历史长度近似线性：2,000 条消息约 5ms，不随历史增长出现平方级退化。
- 500 次请求、100 个会话约 0.6 秒，内存受 `maxLanesPerSession` 与 `laneTtlMinutes` 约束。
- 回退基线只接受**历史逐字相同**的情形。历史只是相似时说明该 system 的前一条已被淘汰，此时报 `first` 而不是猜一个 `system` 改写。
- provider/model 变化只在**同一 session 的同一 system lane**内被识别为 `model`。跨 session 不比较；路由与 system 同时变化时按 `model` 记（两者都使整段前缀失效）。
- usage 字段名与当前 provider 不匹配时（例如只有 `prompt_cache_hit_tokens`），`hitRate` 为 `undefined`。这是有意的静默，不是漏记。

## 自检与回放

七套测试共 238 项，用 DSH 自带的 Electron 作为 Node 运行时执行：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE test.mjs         # 72 项：分类与量纲
& $env:DSH_NODE_EXECUTABLE adversarial.mjs  # 21 项：边界语义
& $env:DSH_NODE_EXECUTABLE regression.mjs   # 35 项：请求形态与故障隔离
& $env:DSH_NODE_EXECUTABLE replay-test.mjs  # 29 项：汇总与剔除规则
& $env:DSH_NODE_EXECUTABLE invariants.mjs   # 50 项：守恒律与一致性
& $env:DSH_NODE_EXECUTABLE drift-test.mjs   # 22 项：工具漂移诊断
& $env:DSH_NODE_EXECUTABLE session-test.mjs # 9 项：会话指纹与并发比对
```

`invariants.mjs` 断言的是不依赖具体用例的恒等式，改动核心逻辑后应当先跑它：

- `reuseChars + invalidChars + newChars === promptChars`，且三者非负
- `chars.system + chars.tools + chars.history === promptChars`
- `estInvalidTokens <= promptChars`
- `kind` 与 `divergeAt` 的对应关系（`same`→`null`，`system`→`0`，`tools`→`1`，`append`→`2`，`model`→`-1`）
- `hitRate` 落在 `[0, 1]`，负值或 `NaN` 用量不产出比值

汇总已有日志：

```powershell
& $env:DSH_NODE_EXECUTABLE tools-replay.mjs "$env:USERPROFILE\.dsh\cache-guard.jsonl"
```

汇总已有日志：

```powershell
$env:ELECTRON_RUN_AS_NODE = '1'
& $env:DSH_NODE_EXECUTABLE tools-replay.mjs "$env:USERPROFILE\.dsh\cache-guard.jsonl"
```

兼容 v1 记录（无 `kind` 字段时回退为 `xxx(v1)` 并处理 BOM）。
