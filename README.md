# cache-guard

一个 DeepSeek Harness（dsh）插件，用来回答一个问题：**这次请求为什么没吃到前缀缓存？**

它只观察，不改写。请求字节、chunk 流转、模型看到的内容全部保持原样。

## 为什么需要它

DeepSeek 的前缀缓存按字节精确匹配，可复用的范围终止于第一个与上次不同的 token。实践中这意味着：

- system prompt 改一个字 → 从该 token 起全部失效
- 工具 schema 增删或改描述 → 从第一个变化的 schema 起全部失效
- 历史消息被改写或裁剪 → 从被改写位置起全部失效

这些都是真金白银。但默认情况下你只能看到一个总命中率，不知道钱花在哪儿、哪一段被打断了。

## 它做什么

每次模型请求写一行 JSON 到 `$DSH_HOME/cache-guard.jsonl`，回答三件事：

**1. 这次请求属于哪一类**

| kind | 含义 | 缓存后果 |
|---|---|---|
| `same` | 与上次逐字节一致 | 全额复用 |
| `append` | 历史只在尾部追加 | 旧前缀全额复用，新消息本来就没缓存 |
| `rewrite` | 历史中途被改写、插入或截断 | 从断点起全部失效 |
| `tools` | 工具 schema 变了 | system 仍可复用，tools 起失效 |
| `system` | system prompt 变了 | 整段前缀失效 |
| `model` | 会话内切换了 provider/model | 新路由没有缓存，整段冷启动 |
| `first` | 本进程首次见到此前缀 | 无法测量 |

**2. 被打掉了多少**

`reuseChars` + `invalidChars` + `newChars` = `promptChars`。三者含义不同：

- `reuseChars`：能命中缓存
- `invalidChars`：**本该命中却被打破**——这才是浪费
- `newChars`：首次进入上下文，本来就不可能命中

把 `append` 算成浪费是常见误判：新增的消息从来没被缓存过，花了钱但不是白花。

**3. 有多少 token**

`estInvalidTokens` 用本次请求自身的字符/token 比换算，所以是「我这次扔掉了大约多少」，不是对另一个分词器的猜测。

## 它还发现了什么

真实使用中，这个插件暴露过两个不显眼但代价高的问题：

**工具 schema 漂移比 system 更贵。** tools 在 prompt 里的位置比 system 靠前，它一变，后面的 schema 和历史全部作废。实测片段：

| tools 变化 | 命中率 |
|---|---|
| 26073 → 26466 | 26.0% |
| 26466 → 27153 | 25.5% |
| 27153 → 26760 | 9.2% |

差值只有几百字符，命中率跌到个位数。为此插件支持可选的工具漂移诊断（`toolDriftFile`），能把变化定位到具体工具和那段文字。

**「本进程没见过」不等于「没有缓存」。** 服务商的前缀缓存在磁盘上，比插件进程活得久。进程重启后的第一条请求常常命中 99% 以上。早期版本把这种情况报成「全量浪费」，会误导优化方向。现在 `first` 记录明确标注无法测量。

## 安装

```bash
dsh plugin add /path/to/cache-guard
```

或在 dsh 的 **插件 → 添加插件** 里选择本地目录。

插件行会自动插入 profile。配置在 `cordis.patch.yml` 里：

```yaml
- insert:
    - id: cache-guard
      name: 'dsh-cache-guard'
      config:
        enabled: true
        logFile: cache-guard.jsonl
        sessionSalt: cache-guard
        maxLanesPerSession: 32
        laneTtlMinutes: 120
        toolDriftFile: ''        # 留空关闭工具漂移诊断
        toolDriftContext: 80
        recordSessionId: true
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `logFile` | `cache-guard.jsonl` | 相对 `$DSH_HOME` 或绝对路径 |
| `sessionSalt` | `cache-guard` | 混入指纹的盐，跨机器不可比对 |
| `maxLanesPerSession` | `32` | 单会话保留的 system lane 上限 |
| `laneTtlMinutes` | `120` | 会话 lane 空闲过期 |
| `toolDriftFile` | `''` | 工具漂移诊断的独立文件，留空关闭 |
| `toolDriftContext` | `80` | diff 窗口半径 |
| `recordSessionId` | `true` | 记录会话指纹，汇总才能区分对话 |

## 查看结果

汇总脚本：

```bash
node tools-replay.mjs "$DSH_HOME/cache-guard.jsonl"
```

它会按 `kind` 分组、给出各类平均命中率，并把不可信的估算单独列出——包括自相矛盾的记录、语义已变的旧版记录、以及混在同一个文件里的工具漂移行。

## 隐私

- 只落盘 SHA-256 截断指纹与字符数，**不写 prompt 原文**
- `session` 字段是加盐指纹，不是会话 ID 本身
- 工具漂移诊断只保留差异位置附近的窗口，不存整份 schema
- `recordSessionId: false` 可完全省略会话字段

## 设计约束

**只观察，不改写。** `llm/stream` 是旁路观察点，不是请求链的参与者：

- 请求对象只读，从不赋值
- chunk 原引用透传，不复制不改写
- 不注册任何工具——工具 schema 属于请求前缀，新增一个就会打断缓存
- 诊断过程抛错时退化为纯透传，一个 chunk 都不改

最后一条是底线：诊断器出错，请求照常。

## 已知边界

- 只在 Host 侧记录到 JSONL，没有客户端面板
- 指纹按段计算，`tools` 与 `history` 段内改动不细分到具体位置
- 非文本块（图片、文件）按序列化后的 JSON 计算字符数，与真实视觉 token 不成比例，方向是高估字符、低估浪费比例
- 从 `[A]` 变成 `[A, B, C]` 与「在 A 后插入 B」在纯前缀视角下不可区分，按追加处理
- usage 字段名与当前 provider 不匹配时，`hitRate` 为 `undefined`。这是有意的静默
- 会话销毁事件：宿主 `dsh-session` 发出的是 `session/disposed`（`dsh-session/lib/index.js` 的 `emitDisposed`），`session/end` 在任何宿主包里都没有 emit。插件监听 `session/disposed`，并保留 `session/end` 作为兼容监听

## 测试

```bash
node test.mjs         # 分类与量纲
node adversarial.mjs  # 边界语义
node regression.mjs   # 请求形态与故障隔离
node replay-test.mjs  # 汇总与剔除规则
node invariants.mjs   # 守恒律与一致性
node drift-test.mjs   # 工具漂移诊断
node session-test.mjs # 会话指纹与并发比对
```

`invariants.mjs` 断言的是不依赖具体用例的恒等式，改动核心逻辑后应当先跑它：

- `reuseChars + invalidChars + newChars === promptChars`，且三者非负
- `chars.system + chars.tools + chars.history === promptChars`
- `estInvalidTokens <= promptChars`
- `kind` 与 `divergeAt` 的固定对应关系
- `hitRate` 落在 `[0, 1]`，负值或 NaN 用量不产出比值

## 许可

MIT
