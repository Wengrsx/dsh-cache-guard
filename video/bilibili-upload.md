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
| 音频编码 | AAC / 44.1kHz / 单声道 / 128kbps |
| 音效峰值 | -13.7 dB |
| 大小 | 1.35 MB |

## 音频说明

**没有人声旁白**，只有转场提示音。

原计划加中文配音，但这台机器上不存在可用的中文男声：

- `System.Speech` 能列出 Kangkang（Male），但合成时静默回退到 Huihui 女声
- 根因是 Kangkang 的注册表项 `VoicePath` 指向了 `M2052Yaoyao`，即 Yaoyao 的语音数据
- 修复需要管理员权限改 HKLM，当前会话没有

实测四个中文声音（Huihui Desktop / Huihui / Kangkang / Yaoyao）用同一文本合成，**输出逐字节完全相同**。

因此改为**屏幕字幕 + 转场音效**。音效由 ffmpeg 合成，无外部素材：

- 场景切换：880Hz + 1320Hz 双音叠加，指数衰减
- 片尾：220Hz 缓慢渐强铺底

## 字幕内容（6 段）

| 场景 | 字幕 |
|---|---|
| 1 标题 | 缓存命中率上不去，钱花在哪了？ |
| 2 问题 | 工具 schema 改几百字符，命中率掉到 9.2% |
| 3 拆解 | 能复用的、被打破的、本来就没缓存的，是三回事 |
| 4 日志 | 每条请求一行日志，浪费多少 token 一目了然 |
| 5 保证 | 它只观察，不改写。出错就退化成透传 |
| 6 片尾 | 别再猜钱花在哪儿了 |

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
# 音效轨
python sfx.py

# 视频（含字幕）
python render.py silent.mp4

# 合成
ffmpeg -i silent.mp4 -i audio/sfx.wav \
  -filter_complex "[1:a]volume=2.2,alimiter=limit=0.85,apad=whole_dur=36[a]" \
  -map 0:v -map "[a]" -c:v copy -c:a aac -b:a 128k -t 36 promo.mp4
```

## 渲染时的坑

`ImageDraw` 在 RGB 画布上**忽略 alpha 通道**，半透明形状会画成实色。字幕底板、进度条空槽都踩过这个坑，解法是先画在独立 RGBA 图层再 `alpha_composite`。

## 关于时长

36 秒对 B 站偏短，可能被判定为「低质量原创」。如果审核不过，可以考虑加实操录屏（跑 `tools-replay.mjs` 的终端输出）或安装演示。

改 `render.py` 的 `SCENES` 列表就能加场景，字幕随列表第三项一起走。
