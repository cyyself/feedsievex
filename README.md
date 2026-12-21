# Feed Sieve X

English | [简体中文](README.zh-CN.md)

A rule-based content blocker for **x.com / twitter.com** (Chrome MV3).

Open source: https://github.com/cyyself/feedsievex

![Feed Sieve X rules and settings](docs/screenshot.png)

Define rules over tweet content and author relationship to hide or collapse matching tweets. Includes an optional Apple Foundation Model classifier that runs **locally** on your Mac, and support for your own OpenAI, DeepSeek, OpenRouter, Claude, or custom OpenAI-compatible API providers. No Feed Sieve X server or telemetry.

## Features

- **Rule engine** — combine text, quoted text, language, character count, media/link flags, reply/repost/promoted, author handle, follow/self/verified, and AI classifier conditions with AND (`all`) or OR (`any`); apply **hide** or **collapse**.
- **Keyword & regex rules** — exact, normalized (ignores punctuation/spacing/emoji), and regex matching.
- **Follow status** — passive reading from X’s GraphQL responses; optional paced lookup for unknown authors (disabled by default).
- **AI classifiers** — Apple FM running **locally** on your Mac, or built-in OpenAI / DeepSeek / OpenRouter / Claude APIs, or a custom OpenAI-compatible endpoint. Online classification and rule writing/learning can use different providers/models.
- **AI rule writer & learning** — describe a rule or block example tweets, add optional instructions, get tested rule options, and choose which to add. Requested keywords become fast preconditions checked before the AI model.
- **Block button** — block a tweet from its action bar to collect examples; hidden when the master switch is off.
- **Popup, badge & options** — toolbar icon badge showing `blocked/pending` counts per X tab, live stats, reveal mode with overlaid reason labels, rule editor, import/export, Chinese/English UI.
- **Resilient X support** — works on both X’s new `x-web` client (without `data-testid`) and the classic client, with layered DOM fallbacks and passive GraphQL enrichment.

## Install

1. Open `chrome://extensions` → enable **Developer mode**.
2. Click **Load unpacked** and select this folder.
3. Open [x.com](https://x.com) and configure rules in **Rules & settings**.

Built-in rules: two spam phrase blockers and **AI summary bot replies**.

### Optional: Apple FM classifier

Requires macOS 26+, Apple Intelligence, Xcode Command Line Tools, and the native bridge:

```bash
sudo fm license   # type YES once
bash native/install.sh
```

Reload the extension, then check **Rules & settings → AI classifiers**. See `native/AppleFMHost.swift` for the bridge. Remove host manifests with `bash native/install.sh --uninstall`.

### Optional: API providers

In **Rules & settings → AI classifiers**, configure any of OpenAI, DeepSeek, OpenRouter, Claude (Anthropic), or a custom OpenAI-compatible API with URL, API key, and models. Click **Save API settings** and grant host access for configured endpoints. Keys stay in local extension storage.

## Rule basics

Each rule has a name, `all`/`any` match mode, conditions, and an action.

- **Content fields**: `text`, `quotedText`, `fullText`, `parentText`, `threadText`, `textLanguage`, `charCount`, `hasMedia`, `hasLink`, `isQuote`, `isReply`, `isRepost`, `isPromoted`, `socialContext`
- **Author fields**: `authorHandle`, `authorFollowed`, `authorIsSelf`, `authorVerified`
- **Operators**: string contains/equals/starts/ends/regex (plus normalized variants), enum equals, numeric comparisons, boolean true/false
- **AI conditions**: select provider, text target (`text`, `quotedText`, `fullText`, `parentText`, `threadText`), instruction, expected YES/NO

Use the visual rule editor or **Write rule with AI**; use **Learn from blocked posts** to generate rule options from examples. Export/import rules as JSON from the options page.

## Tests & CI

```bash
node --test test/shared.test.js
CHROME_PATH="/path/to/Google Chrome for Testing" node test/e2e.mjs
node scripts/check-x-compat.mjs
```

Latest local run: **17 unit tests**, **42 E2E checks**, and live X compatibility check passed (Chrome for Testing 159 / macOS 27, Apple FM available).

Hourly GitHub Actions workflow (`.github/workflows/x-compat-monitor.yml`) checks live X bundles and DOM. When drift is detected, it runs `pi` with DeepSeek to open a verified fix PR. Configure `DEEPSEEK_API_KEY` in repository **Settings → Secrets and variables → Actions** and enable **Allow GitHub Actions to create and approve pull requests** in **Settings → Actions → General**.

## Privacy & limitations

- X DOM selectors and GraphQL APIs change frequently; follow lookups can fail due to rate limits or session issues.
- Only rendered tweet articles are evaluated; language detection is script-based.
- Apple FM requires macOS 26+ and may refuse some requests via guardrails.
- Settings, keys, rules, and caches stay in `chrome.storage.local`; API requests go only to endpoints you configure. See [PRIVACY.md](PRIVACY.md).

## License

MIT — see [LICENSE](LICENSE).
