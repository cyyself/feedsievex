# Privacy

Feed Sieve X is open source: https://github.com/cyyself/feedsievex

Feed Sieve X does not collect, sell, or transmit personal data to any server operated by its authors. It has no analytics, tracking, ads, or remote code.

## Data stored locally

Stored in `chrome.storage.local` on your device (and nowhere else):

- **Settings and rules** — your master switch, follow-check preferences, UI language, custom rules (including classifier instructions), and optional OpenAI-compatible API settings (**base URL, API key, model names**). The API key is sent only to the endpoint you configure when making API requests.
- **Blocked-post examples** — tweets you block with the per-tweet block button, used when asking Apple FM to learn rules; the options page lists them and lets you remove them.
- **Follow-status cache** — `handle → { following, timestamp }` for authors whose status was learned from X or looked up; entries expire after 6 hours.
- **AI result cache** — hash of the classifier instruction + text → YES/NO verdict; entries expire after 14 days.

You can clear the follow-status and AI result caches from the options page; removing the extension removes all stored data.

## Network access

Feed Sieve X makes no requests to any Feed Sieve X server (there are none).

- **Passive reading** — a content script in the page's own world reads JSON responses that x.com / twitter.com already fetched from X. No extra request is made for this.
- **API providers (optional)** — when you configure OpenAI, DeepSeek, OpenRouter, Claude (Anthropic), or a custom OpenAI-compatible endpoint and grant host permission for its origin, the extension background worker sends the selected endpoint the classifier instruction and tweet text (clipped to 6,000 UTF-16 code units before local/API processing), rule-writing prompts, blocked examples for learning (up to 5 texts, each clipped), selected UI language, and optional learning guidance. API keys are sent only to the provider you configured them for. No credentials or data are sent anywhere else.
- **On-demand follow lookup (disabled by default)** — only when you enable **Check unknown authors automatically**, an enabled rule needs your follow relationship with a tweet's author, and X's responses have not supplied it, Feed Sieve X makes a same-origin `GET /i/api/graphql/<queryId>/UserByScreenName` request to x.com / twitter.com using your existing signed-in session (`ct0` cookie and X web Bearer). Requests are paced (at most 20 per minute, 1.2 s apart) and cached for 6 hours. No credentials are sent anywhere else.
- **Rule-bundle scan** — if no live `UserByScreenName` query metadata has been observed, Feed Sieve X fetches X's own JavaScript bundles from `abs.twimg.com` to discover the current query ID and fallback values. These are static asset downloads from X's CDN, not requests to a third party.

## Native messaging / Apple Foundation Models

The optional Apple FM bridge runs as a local native messaging host (`native/apple-fm-host`) spawned by Chrome on your Mac.

- Messages to it contain only the classifier instruction, the target tweet text (clipped to 3,000 characters; batch classification sends up to 32 texts with the same instruction), blocked-post examples (up to 5 texts, each clipped for rule learning), and the request ID.
- Classification runs on-device through Apple's `FoundationModels` framework. The host has no network code and sends nothing off the device.
- The native messaging host manifest allows only this extension's fixed ID (`chrome-extension://gfdmgajolmehpdcmlbgfhkhfdgchpfel/`).

## Permissions

- `storage` — save rules, settings and the two local caches above.
- `nativeMessaging` — talk to the optional Apple FM bridge. If you do not install the bridge, the permission is unused.
- `optional_host_permissions` (`https://*/*`, `http://*/*`) — requested per origin only when you save API provider settings and choose to grant access. Not granted by default.
- Content scripts on `https://x.com/*` and `https://twitter.com/*` — read tweets and apply rules.
- No `tabs`, history, cookies, or webRequest permission is requested. The popup talks only to the active tab's content script via `chrome.tabs.sendMessage`.
