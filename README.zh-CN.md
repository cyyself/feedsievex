# Feed Sieve X

[English](README.md) | 简体中文

适用于 **x.com / twitter.com** 的基于规则的内容屏蔽扩展（Chrome MV3）。

开源地址：https://github.com/cyyself/feedsievex

![Feed Sieve X 规则与设置](docs/screenshot.png)

通过推文内容和作者关系定义规则，隐藏或折叠匹配的推文。支持可选的、在你的 Mac 本地运行的 Apple Foundation Models 分类器，也支持配置自己的 OpenAI、DeepSeek、OpenRouter、Claude 或自定义 OpenAI 兼容 API。无 Feed Sieve X 服务器、不收集遥测。

## 功能

- **规则引擎** — 组合文本、引用文本、语言、字符数、媒体/链接标记、回复/转推/推广、作者用户名、关注/自己/认证状态及 AI 分类条件，支持 `all`（与）或 `any`（或）及 **隐藏** / **折叠** 动作。
- **关键词与正则** — 支持精确、标准化（忽略标点、空格、符号和 Emoji）和正则匹配。
- **关注状态** — 被动读取 X 的 GraphQL 响应；可选的未知作者限速查询默认关闭。
- **AI 分类** — 在你的 Mac 本地运行的 Apple FM，或内置 OpenAI / DeepSeek / OpenRouter / Claude，以及自定义 OpenAI 兼容接口；在线分类和规则生成/学习可分别选择提供方和模型。
- **AI 写规则与学习** — 描述需求或屏蔽示例推文，可附加额外指令，在通过测试的规则选项中勾选添加；指定关键词会作为快速前置条件，在 AI 模型前生效。
- **屏蔽按钮** — 通过推文操作栏的屏蔽按钮收集示例；总开关关闭时隐藏。
- **弹窗与设置页** — 实时统计、带原因浮层标签的显示模式、规则编辑、导入导出、中英文界面。

## 安装

1. 打开 `chrome://extensions`，开启 **开发者模式**。
2. 点击 **加载已解压的扩展程序**，选择本目录。
3. 打开 [x.com](https://x.com)，在 **规则与设置** 中配置规则。

内置规则：两条垃圾短语屏蔽规则，以及 **AI 摘要机器人回复** 分类规则。

### 可选：Apple FM 分类器

需要 macOS 26+、Apple Intelligence、Xcode Command Line Tools，并安装原生桥接：

```bash
sudo fm license   # 首次运行输入 YES
bash native/install.sh
```

重新加载扩展后，在 **规则与设置 → AI 分类器** 中检查状态。桥接源码见 `native/AppleFMHost.swift`；卸载主机清单可运行 `bash native/install.sh --uninstall`。

### 可选：API 提供方

在 **规则与设置 → AI 分类器** 中配置 OpenAI、DeepSeek、OpenRouter、Claude（Anthropic）或自定义 OpenAI 兼容 API 的 Base URL、API 密钥和模型。点击 **保存 API 设置** 并授予对应端点的主机访问权限。密钥仅保存在本地扩展存储中。

## 规则基础

每条规则包含名称、`all`/`any` 匹配模式、条件和动作。

- **内容字段**：`text`、`quotedText`、`fullText`、`parentText`、`threadText`、`textLanguage`、`charCount`、`hasMedia`、`hasLink`、`isQuote`、`isReply`、`isRepost`、`isPromoted`、`socialContext`
- **作者字段**：`authorHandle`、`authorFollowed`、`authorIsSelf`、`authorVerified`
- **运算符**：字符串包含/等于/前缀/后缀/正则（含标准化变体）、枚举等于、数值比较、布尔 true/false
- **AI 条件**：选择提供方、文本目标（`text`、`quotedText`、`fullText`、`parentText`、`threadText`）、指令，以及期望的 YES/NO

可在设置页使用可视化规则编辑器、**用 AI 写规则**，或在屏蔽推文后用 **从屏蔽推文学习** 生成选项；设置页支持 JSON 导入/导出规则。

## 测试

```bash
node --test test/shared.test.js
CHROME_PATH="/path/to/Google Chrome for Testing" node test/e2e.mjs
```

最近一次本地运行：**15 个单元测试**、**40 项 E2E 检查** 全部通过（Chrome for Testing 159 / macOS 27，Apple FM 可用）。

## 隐私与限制

- X 的 DOM 和 GraphQL 接口经常变化；关注查询可能受速率限制或会话状态影响。
- 仅评估已渲染的推文节点；语言检测基于文字脚本。
- Apple FM 需要 macOS 26+，且可能因安全护栏拒绝部分请求。
- 设置、密钥、规则和缓存只保存在 `chrome.storage.local`；API 请求只会发往你配置的端点。详见 [PRIVACY.md](PRIVACY.md)。

## 许可证

MIT — 详见 [LICENSE](LICENSE)。
