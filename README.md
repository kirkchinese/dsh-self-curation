<div align="center">

<img src="docs/banner.webp" alt="一大摞对话记录，被整理成几张卡片和一片空位" width="100%" />

# 自整理上下文

**长任务做到一半，别让它忘了你们说好的事。**<br /><sub><i>Halfway through a long task, your agent shouldn't forget what you agreed on.</i></sub>

[![Release](https://img.shields.io/github/v/release/kirkchinese/dsh-self-curation?include_prereleases&label=release&color=4d6bfe)](https://github.com/kirkchinese/dsh-self-curation/releases) [![DSH](https://img.shields.io/badge/DSH-0.3%20%7C%200.4-0b2a5b)](#安装) [![Tests](https://github.com/kirkchinese/dsh-self-curation/actions/workflows/test.yml/badge.svg)](https://github.com/kirkchinese/dsh-self-curation/actions/workflows/test.yml) [![License: MIT](https://img.shields.io/badge/license-MIT-3fb950)](LICENSE)

**中文** · [English](README.en.md) · [使用指南](docs/guide.zh.md) · [更新记录](CHANGELOG.md) · [问题反馈](https://github.com/kirkchinese/dsh-self-curation/issues)

</div>

为 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 设计的**模型上下文自整理插件**。对话快把上下文撑满时，由正在和你说话的模型自己动手整理：要紧的原样留下，其余的概括或拿掉，腾出地方接着干。带**存档点、原文取回、单处还原和可视化面板**。

DSH 自带的压缩按新旧来，旧的都变成一篇摘要；自整理看的是和手头的事有没有关系。所以压缩好几次，**对话也能保持连续**；评测里，**长任务的检查点通过率从 92.5% 提高到 100%**。

## 同一个问题，两种回答

任务刚开始，你说过一句：**「我们没用数据库，是因为流动站经常断网。」**

做到第 20 轮，中间压缩过几次。你问它：**「当初不用数据库是顾虑什么？」**

<table>
<tr><th width="50%">DSH 自带的压缩</th><th width="50%">自整理</th></tr>
<tr>
<td>❌ 「主要是为了让这个核对工具<b>保持轻量</b>、不额外引入依赖……<b>数据量小</b>，把行数据传进内存处理就够了」</td>
<td>✅ 「当初不用数据库，是因为<b>流动站经常断网</b>。」</td>
</tr>
<tr><td>听着很合理，可你从没这么说过。</td><td>你说的原因，它还记得。</td></tr>
</table>

<sub>出自评测题，两边都是模型的实际回答，有删节。用户说的话相同，模型也相同（DeepSeek V4.1 Flash）。有这道题的 5 个对话里，自带的压缩答错 2 个，自整理全都答对。</sub>

<div align="center">

<a href="https://www.bilibili.com/video/BV1zc2azRExP/"><img src="docs/film-zh.webp" alt="短片封面：鲸鱼娘抱着一张写着“这句不能丢”的卡片" width="640" /></a>

<sub>🎬 1 分 44 秒，看它怎么忘、又怎么记住 · 点图去 B 站看 · <a href="https://github.com/kirkchinese/dsh-self-curation/releases/download/v1.0.0/self-curation-film-1080p.mp4">下载 1080p</a> · 旁白由 AI 合成</sub>

</div>

## 效果

![长任务检查点通过率：自整理 100%，DSH 自带 92.5%。压缩 5 次后的连续性：90.3% 对 73.9%。盲评还是不是同一个它：4.6 对 3.8](docs/results-zh.png)

15 个任务、160 个检查点，自整理和从不压缩一样全部通过，DSH 自带的压缩丢了 12 个，都是早先只说过一次的事。代价是慢一些：同一组题里，一次整理平均 11–19 秒，自带的压缩 5–7 秒；后来的 rc.3 想得更久，另一组题里平均 26 秒。

<sub>样本不大，只测了一个模型。DSH 0.4 改了自带的压缩，还没重新对比。怎么测的、哪些地方要打折扣，见[评测说明](docs/guide.zh.md#评测)。</sub>

## 功能

| 功能 | 它怎么做 |
| --- | --- |
| 🧭 **自己挑时机** | 做完一段工作、换了话题，模型可以申请整理。没申请，上下文够满了也会自动开始 |
| ✂️ **按任务取舍** | 留什么，看和手头的事有没有关系，不只看新旧。没动到的内容一字不改 |
| 📝 **要点随身带** | 整理前先写下做到哪、接下来做什么、说好了什么，原样留在新的上下文里。装了长期记忆插件时，还会列出哪些值得记进去 |
| 🔍 **原文能取回** | 概括掉的内容没有丢。模型能按关键词、存档点或消息编号查原文，下次整理时再放回来 |
| 💾 **存档点** | 做完一段存个档，以后说一句「看下存档点 #2」，它就回去翻 |
| ↩️ **能反悔** | 逐处还原原文，动手前先告诉你影响多大 |
| 👀 **看得见，改得了** | 面板里逐处看改动和原文。模型申请了、还没开始整理时，它写的要点你也能改 |
| 🎚️ **单独开关** | 每个对话各开各的：全部开着，或者只给几个长任务开 |

![整理前后，上下文里分别有什么](docs/how-zh.png)

## 和自带的压缩有什么不同

| | DSH 自带的压缩 | 自整理 |
| --- | --- | --- |
| **谁来取舍** | 按新旧，旧的合成一篇摘要 | 正在干活的模型，看和手头的事有没有关系 |
| **什么时候** | 按用量触发，不管任务告没告一段落 | 模型可以挑一段工作做完的时候，到线也会自动整理 |
| **压完剩什么** | 一篇摘要，加最近的一小段或摘抄 | 要点、概括、原话引用，和没动过的原文 |
| **摘要漏了细节** | 要另外回头查 | 模型自己把原文取回来 |
| **压坏了** | 只能从压缩前的消息分叉，重新来过 | 逐处还原原文 |

适合一个对话要干很久的活：大改代码、连着调试、写长文档、陪你一路改方案。要是对话很少用到窗口的一半，你暂时用不上它。

## 安装

在 DSH 里打开**插件 → 添加插件**，填入下面的包名，点「安装」，再点「立即启用」：

```text
@kirkchinese/dsh-self-curation
```

或者用命令行：

```sh
dsh plugin --profile web add @kirkchinese/dsh-self-curation
```

输入框旁出现「整理」就装好了，没看到就刷新一下网页，不用重启 DSH。网页版和桌面端都能用，需要 DSH 0.3（0.3.0-rc.4 起）或 0.4（0.4.0-rc.1 起）。网页版支持 Linux、macOS、Windows，桌面端目前只试过 Linux 版。网页版提示找不到 pnpm 时，先运行 `npm install -g pnpm`：它靠 pnpm 装插件。

以后有新版，插件页会给出更新按钮，点一下就好。

## 三步上手

1. **先试一次。** 打开一个聊了很久的对话，点输入框旁的「整理」→「先试一次」。
2. **看它动了哪里。** 面板里能逐处看改动和原文。不满意，点「还原这一处」。
3. **以后不用管。** 模型会找合适的时机申请；上下文够满了还没整理，就自动开始。

![聊天里的一行整理结果，和右侧的整理面板](docs/panel-zh.png)

默认对所有对话生效，子代理除外。想先挑几个试：在面板的「修改设置」里，把「自动整理哪些对话」改成「只整理我打开的对话」，再到那几个对话里打开面板最上面的开关。更多用法和设置见[使用指南](docs/guide.zh.md)。

## 常见问题

<details>
<summary><b>会不会把重要的东西弄丢？</b></summary>

它也会判断错，但原文都还在对话记录里：模型能自己取回来，你也能在面板里对照、还原。

</details>

<details>
<summary><b>Claude、GPT 能用吗？</b></summary>

能，默认就用对话自己的模型来整理。对照评测目前只做过 DeepSeek；Claude Opus 5.6 和 GPT-6.3 到 2026 年 12 月 30 日，在作者自己的 8 个长对话里整理过 20 次，都一次完成，接着做原来的事。用着好或不好，都欢迎[告诉我](https://github.com/kirkchinese/dsh-self-curation/issues)。

</details>

<details>
<summary><b>要多花钱吗？</b></summary>

整理时模型要读一遍当前的上下文，缓存还在就能用缓存；整理后的第一次请求，要重读留下来的内容。按真实大小跑的 2 个对话里，花费和自带的压缩相近。它不是省钱工具，是为了让长任务接得上。

</details>

<details>
<summary><b>已经聊了很久的对话能用吗？</b></summary>

能。装上就可以手动整理，到线也会自动整理。模型主动申请会晚一点开放：中途加工具可能让整个对话重读一遍，所以它会等一个本来就要重读的时机。

</details>

<details>
<summary><b>和别的压缩插件有什么不同？</b></summary>

做法不一样。有的在本机收短旧的工具输出，有的把较早的对话写成摘要，也有让模型自己决定的。自整理的特点是：整理单独进行，过程不留在对话里；很久以前的要紧话能一字不改地留着；每一处都能对照、还原。代价是整理时对话要停一会儿，作者自己的长对话里中位数不到两分钟，最长五分半。它们都会改上下文，建议同时只开一个；对话开着自动整理时，认得出来的，面板会提醒。

</details>

<details>
<summary><b>和 ChatGPT 订阅插件一起用，要注意什么？</b></summary>

[订阅插件](https://github.com/Aa728848/dsh-chatgpt-subscription)也会压缩对话。在它的设置里把「压缩决策模式」设为「保守」，关闭「缓存到期前顺手压缩」，免得它先动手。

</details>

<details>
<summary><b>我的对话会发到别处吗？</b></summary>

默认只发给对话正在用的模型；你指定了别的模型来整理，上下文也会发给它。存档和记录放在运行 DSH 的机器上。

</details>

## 为什么做它

压缩过的对话，常常像换了个人接手：事情大概知道，可当初为什么这么定、你最在意什么，它不知道了。

人记事不是按新旧删的。和眼前的事有关，隔再久也记得清；没关系的，昨天的也会模糊。自整理想让模型也这样：离眼前远的变模糊，要紧的保持清楚，需要时再把旧的翻出来看清。换掉的是上下文，不该是和你一起干活的那个它。

## 反馈

欢迎带着「它又忘了什么」的例子来[反馈](https://github.com/kirkchinese/dsh-self-curation/issues)，写明 DSH 版本和模型。贴材料前，请去掉密钥和私人内容。

如果它帮你接着做完了一次长任务，欢迎点个 ⭐，让更多人看到它。

同作者的 DSH 插件：[CiteCiter](https://github.com/kirkchinese/CiteCiter) 选中就能追问，弄懂 Agent 做了什么 · [Recollect](https://github.com/kirkchinese/DSH-Recollect) 跨对话的长期记忆 · [Harness Forge](https://github.com/kirkchinese/harness-forge) 把 Claude Code、Codex 的插件搬进 DSH · [能力目录](https://github.com/kirkchinese/dsh-capability-catalog) 几百个工具只占几 KB 上下文

代码用 MIT 许可。横幅和短片画的是鲸鱼娘：角色「溟月」的作者是[上善无形](https://space.bilibili.com/4456176)，女仆版的作者是 [ZipZipPipe](https://space.bilibili.com/4168597)，这里的图是用 AI 在此基础上重画的。横幅、短片封面和短片按 [CC BY-NC-SA 4.0](https://creativecommons.org/licenses/by-nc-sa/4.0/deed.zh-hans) 使用，不在 MIT 范围内。
