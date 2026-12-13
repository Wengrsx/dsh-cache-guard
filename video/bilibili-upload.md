# B 站投稿信息

## 标题（不超过 80 字，推荐 30 字内）

```
缓存命中率上不去？我写了个工具查出来原因
```

备选：

- `工具 schema 改了几百字符，缓存命中率从 99% 掉到 9.2%`
- `别再猜钱花在哪了：一次讲清 DeepSeek 前缀缓存`
- `你的 LLM 账单里，有多少钱是白花的`

## 封面

`cover.png`（1920×1080）

## 简介

```
DeepSeek 的前缀缓存按字节精确匹配，改一个字就让后面全部作废。
但默认情况下你只看得到一个总命中率，不知道钱花在哪儿。

这个视频用真实数据讲三件事：
1. 工具 schema 只改几百字符，命中率从 99% 掉到 9.2%
2. append 和 rewrite 的区别——前者不浪费钱，后者才是
3. 怎么把「浪费」和「必然开销」分开算

开源地址：https://github.com/Wengrsx/dsh-cache-guard

插件是纯观察的，不改请求、不注册工具、不碰 prompt，
开启和关闭时 next() 收到的字节完全相同。

中文配音由系统 TTS 合成，渲染脚本也在仓库里。
```

## 标签

```
DeepSeek AI 大模型 缓存 性能优化 开源 编程 开发 技术分享
```

## 分区

- 主分区：科技 → 计算机技术
- 次分区：科技 → 野生技术协会

---

## 视频文件

`promo.mp4`

| 项目 | 值 |
|---|---|
| 时长 | 36.0 秒 |
| 分辨率 | 1920×1080 |
| 视频编码 | H.264 / yuv420p / 30fps |
| 音频编码 | AAC / 44.1kHz / 单声道 / 192kbps |
| 响度 | 平均 -18.4 dB，峰值 -1.5 dB |
| 大小 | 1.66 MB |

## 旁白（6 段，逐场景）

| 场景 | 旁白 |
|---|---|
| 1 标题 | 缓存命中率上不去，钱花在哪了？ |
| 2 问题 | 工具 schema 改几百字符，命中率掉到百分之九。 |
| 3 拆解 | 能复用的、被打破的、本来就没缓存的，是三回事。 |
| 4 日志 | 每条请求一行日志，浪费多少 token 一目了然。 |
| 5 保证 | 它只观察，不改写。出错就退化成透传。 |
| 6 片尾 | 开源地址在简介。别再猜钱花在哪儿了。 |

配音使用 Windows 内置中文男声（Microsoft Kangkang），语速按场景时长调整。

## 上传步骤

1. 打开 https://member.bilibili.com/platform/upload/video/frame
2. 拖入 `promo.mp4`
3. 填入标题
4. 上传封面 `cover.png`
5. 粘贴简介，填标签
6. 选择分区
7. 提交审核

---

## 重新生成

```bash
# 配音轨（需要 Windows 中文语音包）
python voice.py

# 无声视频
python render.py silent.mp4

# 合成（提响度）
ffmpeg -i silent.mp4 -i audio/voice.wav \
  -filter_complex "[1:a]acompressor=threshold=-20dB:ratio=3.5,volume=2.0,loudnorm=I=-16:TP=-1.5:LRA=11,apad=whole_dur=36[a]" \
  -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 192k -t 36 promo.mp4
```

注意 `render.py` 和 `voice.py` 里的场景时长列表必须一致，否则配音会与画面错位。

## 关于时长

36 秒仍偏短，可能被判定为「低质量原创」。如果审核不过，可以考虑：

- 加实操录屏（跑 `tools-replay.mjs` 的终端输出）
- 加安装演示
- 每段配更详细的解说

`render.py` 改 `SCENES` 列表就能加场景。
