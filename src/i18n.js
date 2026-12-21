/*
 * Feed Sieve X — lightweight English / Simplified Chinese UI strings.
 *
 * Translation keys are the English source strings. `t(source, params)` returns
 * the active language's text (falling back to English) and replaces `{name}`
 * placeholders. `translateDom()` localizes static text nodes and
 * placeholder/title/aria-label attributes without needing per-node wiring.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.FeedSieveI18N = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ZH = {
    // ---------------------------------------------------------- general/options
    'Feed Sieve X — Rules & Settings': 'Feed Sieve X — 规则与设置',
    'Rule-based content blocking for X / Twitter ·': '适用于 X / Twitter 的规则化内容屏蔽 ·',
    'Open source': '开源',
    'Turn all blocking on or off': '开启或关闭全部屏蔽',
    'Blocking on': '屏蔽已开启',
    'Blocking off': '屏蔽已关闭',
    'Export rules': '导出规则',
    'Import rules': '导入规则',
    'Rules': '规则',
    'Rules run from top to bottom; the first matching enabled rule decides how a tweet is blocked. All conditions in a rule use the same AND / OR mode.':
      '规则从上到下依次匹配；第一条命中的已启用规则决定如何屏蔽推文。同一规则内的所有条件共用 AND / OR 组合方式。',
    '+ New rule': '+ 新建规则',
    '+ Keyword rule': '+ 关键词规则',
    '+ AI classifier': '+ AI 分类器',
    'Describe what to block': '描述你想屏蔽的内容',
    'Apple FM writes the rule for you, on-device': '由 Apple FM 在设备端为你编写规则',
    'e.g. Block replies that just summarize the post like an AI bot, or hide posts promoting crypto':
      '例如：屏蔽像 AI 机器人那样只总结原帖的回复，或隐藏推广加密货币的帖子',
    'Write rule with Apple FM': '用 Apple FM 编写规则',
    'Checking Apple FM bridge…': '正在检查 Apple FM 桥接…',
    'Uses on-device Apple Foundation Models; the result is an editable AI classifier rule.':
      '使用设备端 Apple Foundation Models；生成结果是一条可编辑的 AI 分类器规则。',
    'Apple FM is writing your rule…': 'Apple FM 正在编写规则…',
    'Apple FM bridge unavailable — set it up under AI classifiers first.':
      'Apple FM 桥接不可用 — 请先在“AI 分类器”中完成设置。',
    'Describe what you want to block first.': '请先描述你想屏蔽的内容。',
    'Describe what you want to block first': '请先描述你想屏蔽的内容',
    'Could not write rule: ': '无法编写规则：',
    'Added rule: ': '已添加规则：',
    'Apple FM added rule: ': 'Apple FM 已添加规则：',
    'Learn from blocked posts': '从已屏蔽的推文学习',
    'Suggested rules': '建议的规则',
    'Additional instructions (optional)': '补充说明（可选）',
    'e.g. Focus on crypto promotion or replies containing a specific phrase':
      '例如：重点识别推广加密货币或包含特定短语的回复',
    'Add selected': '添加所选',
    'Add {n} selected': '添加 {n} 条所选规则',
    'Select rule {name}': '选择规则 {name}',
    'Matched {matched}/{examples} blocked · rejected {negatives}/{total} neutral':
      '匹配 {matched}/{examples} 条已屏蔽 · 通过 {negatives}/{total} 条中性测试',
    'Keyword prefilter: {keywords}': '关键词预筛选：{keywords}',
    'Apple FM suggested {n} rule option(s). Choose which rule(s) to add.':
      'Apple FM 给出了 {n} 个规则选项，请选择要添加的规则。',
    'Added {count} rule(s): {names}': '已添加 {count} 条规则：{names}',
    'Click the block button on tweets you want to block. Apple FM finds what they have in common, writes one or more classifier rule options, tests each against your blocked posts and three neutral examples, and shows passing options for you to choose from.':
      '点击推文上的屏蔽按钮。Apple FM 会找出这些推文的共同点，生成一个或多个分类器规则选项，并用你屏蔽的推文和三条中性示例逐项自测，然后展示通过自测的选项供你选择。',
    '0 blocked': '已屏蔽 0 条',
    '{n} blocked': '已屏蔽 {n} 条',
    'Click the block button on tweets you want to block. Apple FM finds what they have in common, writes one or more classifier rules, tests each against your blocked posts and three neutral examples, and only adds rules that pass.':
      '点击推文上的屏蔽按钮。Apple FM 会找出这些推文的共同点，编写一条或多条分类器规则，并用你屏蔽的推文和三条中性示例逐条自测，只有通过自测的规则才会被添加。',
    'Find common pattern & write rule': '找出共同点并编写规则',
    'Clear blocked': '清空屏蔽记录',
    'No blocked posts yet.': '还没有屏蔽的推文。',
    'Blocked posts cleared': '已清空屏蔽记录',
    'Clear all blocked posts collected for Apple FM rule learning?': '清空为 Apple FM 规则学习收集的所有已屏蔽推文？',
    '{n} blocked post collected. Apple FM will test any rule it writes.':
      '已收集 {n} 条屏蔽示例。Apple FM 会先自测它编写的规则。',
    '{n} blocked posts collected. Apple FM will test any rule it writes.':
      '已收集 {n} 条屏蔽示例。Apple FM 会先自测它编写的规则。',
    'No blocked posts yet — click the block button on tweets you want to block.':
      '还没有屏蔽的推文 — 点击推文上的屏蔽按钮即可收集。',
    'No blocked posts yet': '还没有屏蔽的推文',
    'Block some posts first (click the block button on tweets).': '请先屏蔽一些推文（点击推文上的屏蔽按钮）。',
    'Apple FM is finding what the blocked posts have in common and testing rules…':
      'Apple FM 正在分析已屏蔽推文的共同点并逐条测试规则…',
    'Could not learn a rule: ': '无法学习规则：',
    'Apple FM learned rule: ': 'Apple FM 已学习规则：',
    'Apple FM learned rules: {names}': 'Apple FM 已学习规则：{names}',
    'Added {count} rule(s): {names} — matched {matched}/{examples} blocked, rejected {negatives}/{totalNegatives} neutral tests.':
      '已添加 {count} 条规则：{names} — 匹配 {matched}/{examples} 条已屏蔽示例，通过 {negatives}/{totalNegatives} 条中性示例测试。',
    'Remove this blocked post': '移除这条已屏蔽推文',
    'No rules yet. Add one above to start blocking.': '还没有规则。请在上方添加一条规则开始屏蔽。',
    'Restore built-in rules': '恢复内置规则',
    'Replace all current rules with the built-in rules?': '用内置规则替换当前所有规则？',
    'Built-in rules restored': '已恢复内置规则',
    'Follow checks': '关注检查',
    'Rules that mention “You follow the author” need to know your follow status. Feed Sieve X reads follow flags from X’s own GraphQL responses, and can make a paced on-demand lookup for a tweet’s author when that information hasn’t arrived yet.':
      '提到“你关注了作者”的规则需要知道你的关注状态。Feed Sieve X 会读取 X 自己的 GraphQL 响应中的关注标记；如果还没有拿到相关信息，会以限速方式按需查询推文作者。',
    'Check unknown authors automatically': '自动检查未知作者',
    'Off by default. When enabled, paced at most 20 lookups per minute, cached for 6 hours. Uses your existing X session; no extra login or API key.':
      '默认关闭。开启后每分钟最多查询 20 次，缓存 6 小时。使用你现有的 X 登录会话，无需额外登录或 API 密钥。',
    'If follow status still can’t be determined': '如果仍无法确定关注状态',
    '“Keep visible” avoids wrongly hiding tweets from people you follow. “Treat as not followed” blocks candidates sooner, but can hide a followed author’s tweet until X’s data arrives.':
      '“保持可见”可避免错误隐藏你关注的人发的推文。“视为未关注”会更快屏蔽候选推文，但在 X 的数据到达前可能隐藏已关注作者的推文。',
    'Keep the tweet visible (safer)': '保持推文可见（更安全）',
    'Treat as not followed (blocks more)': '视为未关注（屏蔽更多）',
    'Clear cached follow status': '清除关注状态缓存',
    'Clear all cached follow statuses? Open X tabs will re-check authors as needed.':
      '清除所有缓存的关注状态？已打开的 X 标签页会按需重新检查作者。',
    'Cached follow status cleared': '已清除关注状态缓存',
    'AI classifiers': 'AI 分类器',
    'AI conditions run entirely on this Mac using Apple Foundation Models. Nothing is sent to a server. Requires macOS 26+, Apple Intelligence turned on, and the small native bridge.':
      'AI 条件完全在这台 Mac 上通过 Apple Foundation Models 运行，不会发送到服务器。需要 macOS 26+、开启 Apple Intelligence，并安装小型原生桥接。',
    'Check again': '重新检查',
    'Available — Apple Foundation Models on this Mac': '可用 — 本机 Apple Foundation Models',
    'Classification runs on-device; results are cached locally.': '分类在设备端运行；结果缓存在本地。',
    'Apple Foundation Models': 'Apple Foundation Models',
    'Unavailable': '不可用',
    'The on-device classifier is not available.': '设备端分类器不可用。',
    'Run “bash native/install.sh” in the extension folder, reload Feed Sieve X in chrome://extensions, then click Check again.':
      '请在扩展目录运行 “bash native/install.sh”，在 chrome://extensions 重新加载 Feed Sieve X，然后点击“重新检查”。',
    'Enable Apple Intelligence in System Settings, then click Check again.': '请在系统设置中开启 Apple Intelligence，然后点击“重新检查”。',
    'Wait for the model to finish downloading, or accept the Foundation Models license with “sudo fm license” (type YES), then click Check again.':
      '等待模型下载完成，或用 “sudo fm license” 接受 Foundation Models 许可（输入 YES），然后点击“重新检查”。',
    'This feature requires macOS 26 or later.': '此功能需要 macOS 26 或更高版本。',
    'Check Apple Intelligence in System Settings and accept the Foundation Models license with “sudo fm license” (type YES), then click Check again.':
      '请在系统设置中检查 Apple Intelligence，并用 “sudo fm license”（输入 YES）接受 Foundation Models 许可，然后点击“重新检查”。',
    'Note: your current system language is not in the model’s supported list, so results may be less reliable.':
      '注意：当前系统语言不在模型支持列表中，分类结果可能不够可靠。',
    '1. Accept the Apple Foundation Models license once per Mac': '1. 每台 Mac 需接受一次 Apple Foundation Models 许可',
    '(type': '（输入',
    'at the prompt):': '并确认）：',
    'Check the status with': '查看状态：',
    'If': '如果',
    '. If': '。如果',
    'is not available, install Xcode Command Line Tools on macOS 26+.':
      '不可用，请安装 Xcode Command Line Tools（macOS 26+）。',
    '2. Install the bridge once from the extension folder, then reload the extension:':
      '2. 在扩展目录安装一次桥接，然后重新加载扩展：',
    'The bridge is a native messaging host built from': '该桥接是轻量原生消息宿主，由',
    '. It only classifies text on request and returns YES / NO; it has no network access.':
      ' 构建，仅按请求对文本分类并返回 YES / NO，不访问网络。',
    'Clear AI result cache': '清除 AI 结果缓存',
    'Clear all cached AI classification results?': '清除所有缓存的 AI 分类结果？',
    'AI result cache cleared': '已清除 AI 结果缓存',
    'Feed Sieve X is open source:': 'Feed Sieve X 已开源：',
    'Edit rule': '编辑规则',
    'New rule': '新建规则',
    'Close editor': '关闭编辑器',
    'Name': '名称',
    'e.g. Mute crypto shills': '例如：屏蔽加密货币推广号',
    'Description': '描述',
    'optional': '可选',
    'A short note for yourself': '给自己看的简短备注',
    'Match': '匹配方式',
    'all conditions (AND)': '所有条件（AND）',
    'any condition (OR)': '任一条件（OR）',
    'Conditions': '条件',
    'Only enabled rules block tweets; place specific rules first.': '只有启用的规则会生效；更具体的规则请放在前面。',
    '+ Fact condition': '+ 事实条件',
    '+ AI classifier': '+ AI 分类器',
    'Action': '动作',
    'Hide completely': '完全隐藏',
    'Collapse to a placeholder': '折叠为占位提示',
    'Placeholder text': '占位文字',
    'Auto-generated from the rule name': '留空则根据规则名称自动生成',
    'Enabled': '启用',
    'Cancel': '取消',
    'Save rule': '保存规则',
    'Please fix the following:': '请修正以下问题：',
    'Built-in': '内置',
    'Hide': '隐藏',
    'Collapse': '折叠',
    'Follow check': '关注检查',
    'AI · on-device': 'AI · 设备端',
    'AI bridge unavailable': 'AI 桥接不可用',
    'AI · checking bridge': 'AI · 检查桥接中',
    'Edit': '编辑',
    'Duplicate': '复制',
    'Delete': '删除',
    'Move rule up': '上移规则',
    'Move rule down': '下移规则',
    'Remove condition': '删除条件',
    'Rule saved': '规则已保存',
    'Rule added': '规则已添加',
    'Rule duplicated': '规则已复制',
    'Rule deleted': '规则已删除',
    'Delete rule “{name}”?': '删除规则“{name}”？',
    'Enable rule {name}': '启用规则 {name}',
    'Could not save: ': '保存失败：',
    'Rules exported': '规则已导出',
    'Rules imported': '规则已导入',
    'Import failed: the file is not valid JSON.': '导入失败：文件不是有效的 JSON。',
    'Import failed: no “rules” array found.': '导入失败：未找到 “rules” 数组。',
    'Import failed: too many rules (maximum 100).': '导入失败：规则过多（最多 100 条）。',
    'Could not save settings': '无法保存设置',
    'Could not restore: ': '恢复失败：',
    'Default': '默认',
    'AI rule': 'AI 规则',
    'Edit': '编辑',
    'Condition': '条件',
    'Fact': '事实',
    'AI classifier': 'AI 分类器',
    'Field': '字段',
    'Operator': '运算符',
    'Value': '值',
    'Number': '数字',
    'Numeric value': '数值',
    'Condition type': '条件类型',
    'Classifier provider': '分类器提供方',
    'Text to classify': '要分类的文本',
    'Expected classifier answer': '期望的分类结果',
    'Classifier instruction': '分类器指令',
    'matches (YES)': '匹配（YES）',
    'does not match (NO)': '不匹配（NO）',
    'Describe what to detect, e.g. “Does this post promote cryptocurrency or ask people to buy an asset?”':
      '描述要检测的内容，例如：“这篇帖子是否在推广加密货币或劝人购买资产？”',
    'The active Online tweet classification AI selected above answers YES or NO; pick “does not match (NO)” to block when the answer is NO. Make sure that provider is configured and available above.':
      '上方选择的“在线推文分类 AI”会回答 YES 或 NO；选择“不匹配（NO）”可在回答 NO 时屏蔽。请确保该提供方已配置并可用。',
    'Choose which AI runs online tweet classification and which writes or learns rules. Apple Foundation Models runs on-device; an OpenAI-compatible API sends the relevant text and instructions to the endpoint you configure.':
      '选择用于在线推文分类的 AI，以及用于编写或学习规则的 AI。Apple Foundation Models 在设备端运行；OpenAI 兼容 API 会把相关文本和指令发送到你配置的端点。',
    'Online tweet classification': '在线推文分类',
    'Used for classifier rules while browsing X.': '浏览 X 时用于 AI 分类器规则。',
    'Rule writing & learning': '规则编写与学习',
    'Used by “Write rule with Apple FM” and “Learn from blocked posts”.': '用于“用 Apple FM 编写规则”和“从已屏蔽的推文学习”。',
    'OpenAI-compatible API': 'OpenAI 兼容 API',
    'Optional for online classification or rule generation. The API key is stored locally in chrome.storage.local and requests go directly to the configured endpoint.':
      '可选，用于在线分类或规则生成。API 密钥保存在本地 chrome.storage.local，请求会直接发送到配置的端点。',
    'Base URL': 'Base URL',
    'API key': 'API 密钥',
    'Online classification model': '在线分类模型',
    'Rule generation model': '规则生成模型',
    'Optional; defaults to classification model': '可选；留空则使用分类模型',
    'Choose a suggested model…': '选择建议的模型…',
    'choose a suggested model': '选择建议的模型',
    'e.g. gpt-6.3-astra': '例如 gpt-6.3-astra',
    'Save API settings': '保存 API 设置',
    'Not configured': '未配置',
    'Not ready: ': '未就绪：',
    'Configured — {model}': '已配置 — {model}',
    'Updated classifier provider for {n} condition(s).': '已将 {n} 个分类器条件切换到所选提供方。',
    'AI writes the rule for you': '由 AI 为你编写规则',
    'Write rule with AI': '用 AI 编写规则',
    'AI is writing your rule…': 'AI 正在编写规则…',
    'Checking AI provider…': '正在检查 AI 提供方…',
    'Uses the selected rule-generation AI; the result is an editable AI classifier rule.':
      '使用所选的规则生成 AI；生成结果是一条可编辑的 AI 分类器规则。',
    'AI added rule: {name}': 'AI 已添加规则：{name}',
    'AI is finding what the blocked posts have in common and testing rules…':
      'AI 正在分析已屏蔽推文的共同点并测试规则…',
    'AI suggested {n} rule option(s). Choose which rule(s) to add.':
      'AI 给出了 {n} 个规则选项，请选择要添加的规则。',
    '{n} blocked post collected. AI will test any rule it writes.':
      '已收集 {n} 条屏蔽示例。AI 会先自测它编写的规则。',
    '{n} blocked posts collected. AI will test any rule it writes.':
      '已收集 {n} 条屏蔽示例。AI 会先自测它编写的规则。',
    'AI added rules: {names}': 'AI 已添加规则：{names}',
    'Click the block button on tweets you want to block. The selected rule-generation AI finds what they have in common, writes one or more classifier rule options, tests each against your blocked posts and three neutral examples, and shows passing options for you to choose from.':
      '点击推文上的屏蔽按钮。所选的规则生成 AI 会找出这些推文的共同点，生成一个或多个分类器规则选项，并用你屏蔽的推文和三条中性示例逐项自测，然后展示通过自测的选项供你选择。',
    'AI · OpenAI API': 'AI · OpenAI API',
    'AI API unavailable': 'AI API 不可用',
    'AI · checking API': 'AI · 检查 API 中',
    'OpenAI API': 'OpenAI API',
    'DeepSeek API': 'DeepSeek API',
    'OpenRouter': 'OpenRouter',
    'Claude API (Anthropic)': 'Claude API（Anthropic）',
    'Custom OpenAI-compatible API': '自定义 OpenAI 兼容 API',
    'Custom API': '自定义 API',
    'OpenAI': 'OpenAI',
    'DeepSeek': 'DeepSeek',
    'Claude API': 'Claude API',
    'e.g. model-name': '例如 model-name',
    'Load OpenRouter models': '加载 OpenRouter 模型',
    'Loaded {n} models': '已加载 {n} 个模型',
    'Host permission was not granted for {origin}.': '未授予 {origin} 的主机访问权限。',
    'Could not load models: ': '无法加载模型：',
    ' Check the {provider} API URL, model, and API access in settings.':
      ' 请在设置中检查 {provider} API 的 URL、模型和访问权限。',
    'Apple FM (on-device)': 'Apple FM（设备端）',
    'Enter a valid http(s) base URL.': '请输入有效的 http(s) Base URL。',
    'API settings saved': 'API 设置已保存',
    'API settings saved, but host permission was not granted for {origin}.':
      'API 设置已保存，但未授予 {origin} 的主机访问权限。',
    'OpenAI API': 'OpenAI API',
    'Check the OpenAI-compatible API URL, model, and API access in settings.':
      '请在设置中检查 OpenAI 兼容 API 的 URL、模型和访问权限。',
    'Configure the selected AI provider in settings.': '请在设置中配置所选的 AI 提供方。',
    'JavaScript regular expression. Case-insensitive unless “Aa” is checked.': 'JavaScript 正则表达式。除非勾选 “Aa”，否则不区分大小写。',
    'Case sensitive': '区分大小写',
    'Phrase to match (punctuation & spacing ignored)': '要匹配的短语（忽略标点和空格）',
    'Regular expression, e.g. ^crypto|airdrop$': '正则表达式，例如 ^crypto|airdrop$',
    'Value to match': '要匹配的值',
    'Remove condition': '删除条件',
    'A rule needs at least one condition.': '规则至少需要一个条件。',
    'A maximum of 100 rules is supported.': '最多支持 100 条规则。',
    'The rule could not be saved. Please check its conditions.': '无法保存规则，请检查条件。',
    'Could not save the rule: ': '无法保存规则：',
    'A rule can have at most {n} conditions.': '一条规则最多只能有 {n} 个条件。',

    // ---------------------------------------------------------------- popup
    'Content blocker for X': 'X 内容屏蔽器',
    'Feed Sieve X — Off': 'Feed Sieve X — 已关闭',
    'Feed Sieve X — {blocked} blocked, {pending} pending': 'Feed Sieve X — 已屏蔽 {blocked} 条，待处理 {pending} 条',
    'On': '开',
    'Off': '关',
    'Checking this page…': '正在检查此页面…',
    'Looking for tweets on the active tab.': '正在当前标签页中查找推文。',
    'Open x.com to check this page': '打开 x.com 以检查此页面',
    'Feed Sieve X runs on X / Twitter timelines. Open x.com or twitter.com, then open this popup again.':
      'Feed Sieve X 在 X / Twitter 时间线上运行。请打开 x.com 或 twitter.com，然后再次打开此弹窗。',
    'blocking is paused': '屏蔽已暂停',
    '{n} tweet on this page. Your rules are saved and will apply when you turn blocking back on.':
      '此页面有 {n} 条推文。你的规则已保存，重新开启屏蔽后会生效。',
    '{n} tweets on this page. Your rules are saved and will apply when you turn blocking back on.':
      '此页面有 {n} 条推文。你的规则已保存，重新开启屏蔽后会生效。',
    'blocked tweet revealed for now': '条被屏蔽推文已临时显示',
    'blocked tweets revealed for now': '条被屏蔽推文已临时显示',
    'All matches on this page are temporarily visible. Turn off reveal mode or reload to block them again.':
      '此页面上所有命中的推文暂时可见。关闭临时显示或重新加载即可再次屏蔽。',
    'No tweets matched your rules on this page.': '此页面上没有推文命中你的规则。',
    'tweet blocked on this page': '条推文已被屏蔽',
    'tweets blocked on this page': '条推文已被屏蔽',
    '{n} hidden or collapsed now': '当前隐藏或折叠 {n} 条',
    '{n} shown individually': '单独显示 {n} 条',
    '{n} tweet checked; nothing matched your rules': '已检查 {n} 条推文；没有命中规则',
    '{n} tweets checked; nothing matched your rules': '已检查 {n} 条推文；没有命中规则',
    'Reveal mode on': '临时显示已开启',
    'Waiting on follow data: {n}': '等待关注数据：{n}',
    'Classifying: {n}': '分类中：{n}',
    'Follow check issue': '关注检查异常',
    'Reveal blocked tweets for now': '临时显示被屏蔽的推文',
    'Only this page, until it is reloaded.': '仅在当前页面有效，重新加载后恢复。',
    'No rules. Open settings to add one.': '没有规则。打开设置添加规则。',
    'Rules & settings': '规则与设置',
    'X rate-limited follow checks; Feed Sieve X is pausing them.': 'X 对关注检查进行了限流；Feed Sieve X 正在暂停检查。',
    'X refused the follow check ({code}). Follow checks are paused for this author.':
      'X 拒绝了关注检查（{code}）。已暂停对该作者的关注检查。',
    'Could not read X’s CSRF cookie, so follow checks are unavailable in this tab.':
      '无法读取 X 的 CSRF Cookie，因此此标签页无法进行检查关注。',
    'A follow check timed out.': '关注检查超时。',
    'Could not parse an author handle for a follow check.': '无法解析作者用户名，不能执行关注检查。',
    'Follow check issue: {code}.': '关注检查异常：{code}。',
    'AI classifier unavailable': 'AI 分类器不可用',
    'AI classifier issue: ': 'AI 分类器异常：',
    ' In settings, accept the license with “sudo fm license” (type YES) and install the bridge.':
      ' 请在设置中运行 “sudo fm license”（输入 YES）接受许可，并安装桥接。',
    'Could not load Feed Sieve X': '无法加载 Feed Sieve X',

    // ---------------------------------------------------------------- fields/operators
    'Tweet text': '推文文本',
    'Quoted tweet text': '引用推文文本',
    'Tweet + quoted text': '推文 + 引用文本',
    'Parent post text': '父帖文本',
    'Parent post text (if a reply)': '父帖文本（如果是回复）',
    'Parent post + reply': '父帖 + 回复',
    'Text language': '文本语言',
    'Character count': '字符数',
    'Has media': '包含媒体',
    'Has link': '包含链接',
    'Is a quote tweet': '是引用推文',
    'Is a reply': '是回复',
    'Is a repost': '是转帖',
    'Is promoted': '是推广内容',
    'Social context line': '社交上下文行',
    'Author handle': '作者用户名',
    'You follow the author': '你关注了作者',
    'Author is you': '作者是你自己',
    'Author is verified': '作者已认证',
    'Content': '内容',
    'Author': '作者',
    'Pure Chinese': '纯中文',
    'Pure Japanese': '纯日文',
    'Pure Korean': '纯韩文',
    'Pure English (Latin script)': '纯英文（拉丁字母）',
    'Pure Russian (Cyrillic script)': '纯俄文（西里尔字母）',
    'Pure Arabic': '纯阿拉伯文',
    'Mixed Chinese': '中英/多文字混用',
    'Other language / mixed scripts': '其他语言 / 多文字混用',
    'No letters (emoji / numbers / links only)': '无字母（仅表情 / 数字 / 链接）',
    'contains': '包含',
    'does not contain': '不包含',
    'contains (ignoring punctuation/spacing)': '包含（忽略标点/空格）',
    'does not contain (ignoring punctuation/spacing)': '不包含（忽略标点/空格）',
    'is': '等于',
    'is not': '不等于',
    'starts with': '开头是',
    'ends with': '结尾是',
    'matches regex': '匹配正则',
    'does not match regex': '不匹配正则',
    'is true': '为真',
    'is false': '为假',
    'Apple Foundation Model (on-device)': 'Apple Foundation Model（设备端）',
    'Apple FM (on-device)': 'Apple FM（设备端）',
    'You do not follow the author': '你没有关注作者',
    'matches': '匹配',
    'does not match': '不匹配',
    'AI ({provider}) on “{target}” {verdict}: {instruction}': 'AI（{provider}）对“{target}”{verdict}：{instruction}',
    '{field} {op} “{value}”': '{field} {op} “{value}”',
    '{field} {op} /{value}/': '{field} {op} /{value}/',
    '{field} {op} {value}': '{field} {op} {value}',
    'Blocked by Feed Sieve X — “{rule}” — click to show': '已被 Feed Sieve X 屏蔽 — “{rule}” — 点击显示',
    'Blocked by Feed Sieve X · {rule}': '已被 Feed Sieve X 屏蔽 · {rule}',

    // ------------------------------------------------------------- content UI
    'Block this post': '屏蔽这条推文',
    'Unblock this post': '取消屏蔽这条推文',
    'Block this post (Apple FM can learn a rule from blocked posts)': '屏蔽这条推文（Apple FM 可从屏蔽的推文学习规则）',
    'Blocked — click to unblock (Apple FM uses blocked posts to learn rules)':
      '已屏蔽 — 点击取消（Apple FM 会用屏蔽的推文学习规则）',
    'Blocked by you': '手动屏蔽',
    'Blocked by you — click to show': '已被你屏蔽 — 点击显示',

    // -------------------------------------------------------------- language selector
    'Auto': '自动',
    'Language': '语言',
    ' AND ': ' 且 ',
    ' OR ': ' 或 ',
    'Rule': '规则',
    'Unknown condition': '未知条件',
    'Import {n} rule(s) and replace your current rules?': '导入 {n} 条规则并替换当前规则？',
    'Apple FM added rule: {name}': 'Apple FM 已添加规则：{name}',
    'Added rule: {name}': '已添加规则：{name}',
    'Could not write rule: ': '无法编写规则：',
    'Could not learn a rule: ': '无法学习规则：',
    'Could not save: ': '保存失败：',
    'Could not save the rule: ': '无法保存规则：',
    'Could not save settings': '无法保存设置',
    'Could not restore: ': '恢复失败：',
    'Could not write rule: unknown error': '无法编写规则：未知错误',
    'Could not learn a rule: unknown error': '无法学习规则：未知错误',
    'Built-in rules restored': '已恢复内置规则',
    'Rule saved': '规则已保存',
    'Rule added': '规则已添加',
    'Rule duplicated': '规则已复制',
    'Rule deleted': '规则已删除',
    'Rules exported': '规则已导出',
    'Rules imported': '规则已导入',
    'Import failed: the file is not valid JSON.': '导入失败：文件不是有效的 JSON。',
    'Import failed: no “rules” array found.': '导入失败：未找到 “rules” 数组。',
    'Import failed: too many rules (maximum 100).': '导入失败：规则过多（最多 100 条）。',
    'Rule name is required.': '规则名称不能为空。',
    'Rule name is too long.': '规则名称过长。',
    'Add at least one condition.': '至少添加一个条件。',
    'Unknown field.': '未知字段。',
    'Unknown condition type.': '未知条件类型。',
    'AI classifier instruction is required.': 'AI 分类器指令不能为空。',
    'AI classifier instruction is too long.': 'AI 分类器指令过长。',
    'Unknown AI classifier provider.': '未知的 AI 分类器提供方。',
    'Unknown AI classifier text target.': '未知的 AI 分类文本目标。',
    'Match': '匹配方式'
  };

  let currentLang = 'en';

  function detectLang(pref) {
    if (pref === 'en' || pref === 'zh') return pref;
    let ui = '';
    try {
      if (typeof chrome !== 'undefined' && chrome.i18n && typeof chrome.i18n.getUILanguage === 'function') {
        ui = chrome.i18n.getUILanguage() || '';
      }
    } catch {
      /* ignore */
    }
    if (!ui && typeof navigator !== 'undefined') ui = navigator.language || '';
    return /^zh/i.test(ui) ? 'zh' : 'en';
  }

  function setLang(lang) {
    currentLang = lang === 'zh' ? 'zh' : 'en';
  }

  function getLang() {
    return currentLang;
  }

  function t(source, params) {
    let text = currentLang === 'zh' && Object.prototype.hasOwnProperty.call(ZH, source) ? ZH[source] : source;
    if (params) {
      for (const key of Object.keys(params)) {
        text = text.split('{' + key + '}').join(String(params[key]));
      }
    }
    return text;
  }

  function translateDom(root) {
    if (currentLang !== 'zh') return;
    if (typeof document === 'undefined' || !root) return;
    root = root.nodeType === 9 ? root : root;
    const showText = typeof NodeFilter !== 'undefined' ? NodeFilter.SHOW_TEXT : 4;
    const walker = document.createTreeWalker(root, showText, {
      acceptNode(node) {
        const parent = node.parentElement;
        if (!parent) return 2; // reject
        if (parent.closest('script, style, code, pre, textarea, [data-no-i18n]')) return 2;
        return 1;
      }
    });
    const nodes = [];
    while (walker.nextNode()) nodes.push(walker.currentNode);
    for (const node of nodes) {
      const raw = node.nodeValue || '';
      const match = raw.match(/^(\s*)([\s\S]*?)(\s*)$/);
      if (!match) continue;
      const core = match[2].replace(/\s+/g, ' ').trim();
      if (!core || !Object.prototype.hasOwnProperty.call(ZH, core)) continue;
      node.nodeValue = match[1] + ZH[core] + match[3];
    }
    const attrs = ['placeholder', 'title', 'aria-label'];
    for (const el of root.querySelectorAll('[placeholder], [title], [aria-label]')) {
      for (const attr of attrs) {
        if (!el.hasAttribute(attr)) continue;
        const value = el.getAttribute(attr) || '';
        if (Object.prototype.hasOwnProperty.call(ZH, value)) el.setAttribute(attr, ZH[value]);
      }
    }
    if (root.title && Object.prototype.hasOwnProperty.call(ZH, root.title)) root.title = ZH[root.title];
    try {
      root.documentElement && root.documentElement.setAttribute('lang', 'zh-CN');
    } catch {
      /* ignore */
    }
  }

  return { detectLang, setLang, getLang, t, translateDom, ZH };
});
