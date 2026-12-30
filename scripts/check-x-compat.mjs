#!/usr/bin/env node
/*
 * Feed Sieve X — Live X (x.com / x-web) Compatibility Monitor.
 *
 * Checks whether X's live web client (bundles, GraphQL contracts, and rendered
 * DOM) still matches our DOM adapter (`src/dom-adapter.js`) and page-world
 * interceptor (`src/interceptor.js`).
 *
 * Exit codes:
 *   0 — compatible (no drift detected)
 *   2 — compatibility drift detected (actionable; triggers automated fix in CI)
 *   1 — transient network/environment error (should NOT trigger code changes)
 *
 * Usage:
 *   node scripts/check-x-compat.mjs [--json report.json] [--skip-browser]
 */
import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BROWSER_UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const args = process.argv.slice(2);
let jsonOut = '';
let skipBrowser = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === '--json' && args[i + 1]) {
    jsonOut = args[i + 1];
    i += 1;
  } else if (args[i] === '--skip-browser') {
    skipBrowser = true;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function readRepoFile(rel) {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function extractInterceptorConstants() {
  const src = readRepoFile('src/interceptor.js');
  const readConst = (name) => {
    const m = src.match(new RegExp(`const\\s+${name}\\s*=\\s*['"\`]([^'"\`]+)['"\`]`));
    return m ? m[1] : '';
  };
  return {
    bearerFallback: readConst('BEARER_FALLBACK'),
    xwebQueryId: readConst('XWEB_QUERY_ID'),
    legacyQueryId: readConst('LEGACY_QUERY_ID')
  };
}

function curlFetchText(url, timeoutSec = 20) {
  return new Promise((resolve) => {
    const proc = spawn(
      'curl',
      [
        '-sS',
        '-L',
        '--compressed',
        '--max-time',
        String(timeoutSec),
        '-A',
        BROWSER_UA,
        '-H',
        'Accept: text/html,application/xhtml+xml,application/javascript,*/*',
        '-w',
        '\n%{http_code}',
        url
      ],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    );
    const chunks = [];
    let stderr = '';
    proc.stdout.on('data', (c) => chunks.push(c));
    proc.stderr.on('data', (c) => {
      stderr += String(c);
    });
    proc.on('error', (err) => {
      resolve({ ok: false, status: 0, url, text: '', error: String((err && err.message) || err) });
    });
    proc.on('close', (code) => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const nl = raw.lastIndexOf('\n');
      const status = nl >= 0 ? Number(raw.slice(nl + 1).trim()) : 0;
      const text = nl >= 0 ? raw.slice(0, nl) : raw;
      if (code !== 0 && !status) {
        resolve({ ok: false, status: 0, url, text: '', error: stderr.trim() || `curl exit ${code}` });
      } else {
        resolve({ ok: status >= 200 && status < 300, status, url, text, error: stderr.trim() || '' });
      }
    });
  });
}

async function fetchText(url, timeoutMs = 20000) {
  // Cloudflare on x.com often rejects Node/undici's TLS fingerprint with 403,
  // while curl and abs.twimg.com CDN work reliably. Try curl first for x.com
  // HTML, and use fast native fetch (falling back to curl on failure) for CDN assets.
  const isXHtml = /^https:\/\/(?:x|twitter)\.com\//i.test(url);
  if (isXHtml) {
    const viaCurl = await curlFetchText(url, Math.ceil(timeoutMs / 1000));
    if (viaCurl.ok) return viaCurl;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      headers: {
        'user-agent': BROWSER_UA,
        accept: 'text/html,application/xhtml+xml,application/javascript,*/*'
      },
      redirect: 'follow',
      signal: controller.signal
    });
    const text = await res.text();
    if (res.ok) return { ok: true, status: res.status, url: res.url, text };
    if (!isXHtml) {
      const viaCurl = await curlFetchText(url, Math.ceil(timeoutMs / 1000));
      if (viaCurl.ok) return viaCurl;
    }
    return { ok: false, status: res.status, url: res.url, text };
  } catch (err) {
    if (!isXHtml) {
      const viaCurl = await curlFetchText(url, Math.ceil(timeoutMs / 1000));
      if (viaCurl.ok) return viaCurl;
    }
    return { ok: false, status: 0, url, text: '', error: String((err && err.message) || err) };
  } finally {
    clearTimeout(timer);
  }
}

async function mapConcurrent(items, limit, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx;
      idx += 1;
      results[i] = await fn(items[i], i);
    }
  }
  const workers = [];
  for (let i = 0; i < Math.min(limit, items.length); i += 1) workers.push(worker());
  await Promise.all(workers);
  return results;
}

/* --------------------------------------------------- Layer 1: live bundles */

async function checkLiveBundles(constants, fallbackScriptUrls = []) {
  const findings = [];
  const details = {
    clientType: 'unknown',
    entryScripts: [],
    scannedFiles: 0,
    liveUserByScreenName: null,
    liveBearerMatched: false,
    foundGraphqlHost: false,
    foundFriendships: false,
    graphqlFields: {},
    domHooks: {}
  };

  const page = await fetchText('https://x.com/X');
  const htmlUrlsXweb =
    page.ok && page.text
      ? page.text.match(/https:\/\/abs\.twimg\.com\/x-web\/x-web\/[^"'\s<>]+\.js/g) || []
      : [];
  const htmlUrlsRweb =
    page.ok && page.text
      ? page.text.match(/https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/[^"'\s<>]+\.js/g) || []
      : [];
  const chromeXweb = (fallbackScriptUrls || []).filter((u) => /^https:\/\/abs\.twimg\.com\/x-web\/x-web\/.+\.js/.test(u));
  const chromeRweb = (fallbackScriptUrls || []).filter((u) =>
    /^https:\/\/abs\.twimg\.com\/responsive-web\/client-web\/.+\.js/.test(u)
  );

  const xwebUrls = Array.from(new Set([...htmlUrlsXweb, ...chromeXweb]));
  const rwebUrls = Array.from(new Set([...htmlUrlsRweb, ...chromeRweb]));

  if (!page.ok && xwebUrls.length === 0 && rwebUrls.length === 0) {
    return {
      status: 'network_error',
      error: `Failed to fetch https://x.com/X (HTTP ${page.status}${page.error ? ': ' + page.error : ''})`,
      findings,
      details
    };
  }

  if (xwebUrls.length === 0 && rwebUrls.length === 0) {
    // Check if we hit a challenge / non-app response
    if (/cloudflare|just a moment|access denied|attention required/i.test(page.text)) {
      return {
        status: 'network_error',
        error: 'Blocked by bot/challenge wall when fetching https://x.com/X',
        findings,
        details
      };
    }
    findings.push({
      id: 'bundle-discovery-failed',
      severity: 'high',
      message: 'No abs.twimg.com x-web or responsive-web JS bundle URLs found in https://x.com/X HTML.',
      snippet: page.text.slice(0, 600)
    });
    return { status: 'drift', findings, details };
  }

  const isXweb = xwebUrls.length > 0;
  details.clientType = isXweb ? 'x-web' : 'responsive-web';
  details.entryScripts = (isXweb ? xwebUrls : rwebUrls).slice(0, 10);

  const base = 'https://abs.twimg.com/x-web/x-web/';
  const seen = new Set();
  const queue = (isXweb ? xwebUrls : rwebUrls).slice();
  const bundleTexts = new Map();

  // Crawl up to 6 hops / 600 JS assets (covers startup + route/query chunks)
  const MAX_FILES = 600;
  for (let hop = 0; hop < 6 && queue.length > 0 && seen.size < MAX_FILES; hop += 1) {
    const batch = [];
    while (queue.length > 0 && batch.length < 120 && seen.size < MAX_FILES) {
      const next = queue.shift();
      if (!seen.has(next)) {
        seen.add(next);
        batch.push(next);
      }
    }
    if (batch.length === 0) break;
    const fetched = await mapConcurrent(batch, 16, async (url) => ({ url, res: await fetchText(url, 15000) }));
    for (const item of fetched) {
      if (!item.res.ok || !item.res.text) continue;
      bundleTexts.set(item.url, item.res.text);
      if (isXweb) {
        const refs = item.res.text.match(/assets\/[A-Za-z0-9._-]+\.js/g) || [];
        for (const ref of refs) {
          const full = base + ref;
          if (!seen.has(full)) queue.push(full);
        }
      }
    }
  }

  details.scannedFiles = bundleTexts.size;
  if (bundleTexts.size === 0) {
    return {
      status: 'network_error',
      error: 'Could not download any X JS bundle assets.',
      findings,
      details
    };
  }

  // Exact UserByScreenName extraction patterns mirroring src/interceptor.js
  const xwebQidPatterns = [
    /params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][\s\S]{0,160}?name\s*:\s*["'`]UserByScreenName["'`]/,
    /id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`](?:\s*,\s*metadata\s*:\s*\{[^}]*\})?\s*,\s*name\s*:\s*["'`]UserByScreenName["'`]/,
    /name\s*:\s*["'`]UserByScreenName["'`][\s\S]{0,160}?params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/,
    /name\s*:\s*["'`]UserByScreenName["'`]\s*,\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
  ];
  const legacyQidPatterns = [
    /queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][^}]{0,400}?operationName\s*:\s*["'`]UserByScreenName["'`]/,
    /operationName\s*:\s*["'`]UserByScreenName["'`][^}]{0,400}?queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
  ];

  const requiredGraphqlFields = [
    'relationship_perspectives',
    'reply_to_results',
    'quoted_tweet_results',
    'note_tweet',
    'full_text'
  ];
  const requiredDomHooks = [
    'data-engagement-action',
    'data-post-avatar',
    'data-navigation-stop',
    'embedded-tweet-frame',
    'x-middot-group',
    'whitespace-pre-wrap',
    'icon-reply',
    'icon-repost',
    'icon-heart',
    'icon-verified',
    'icon-promoted-square-fill'
  ];
  for (const k of requiredGraphqlFields) details.graphqlFields[k] = false;
  for (const k of requiredDomHooks) details.domHooks[k] = false;

  const liveBearers = new Set();
  let userByScreenNameSnippet = '';
  let weakUserByScreenName = null;

  for (const [url, text] of bundleTexts) {
    const file = url.split('/').pop();
    if (!details.liveUserByScreenName) {
      let candidate = null;
      for (const re of xwebQidPatterns) {
        const m = re.exec(text);
        if (m) {
          candidate = { mode: 'x-web', queryId: m[1], file };
          const idx = m.index;
          userByScreenNameSnippet = text.slice(Math.max(0, idx - 80), idx + 360);
          break;
        }
      }
      if (!candidate) {
        for (const re of legacyQidPatterns) {
          const m = re.exec(text);
          if (m) {
            candidate = { mode: 'legacy', queryId: m[1], file };
            break;
          }
        }
      }
      if (candidate) {
        // Prefer the full profile query that selects relationship_perspectives;
        // lightweight operation-name clones lack the follow fields we need.
        if (candidate.mode !== 'x-web' || text.includes('relationship_perspectives')) {
          details.liveUserByScreenName = candidate;
        } else if (!weakUserByScreenName) {
          weakUserByScreenName = candidate;
        }
      }
    }

    for (const m of text.matchAll(/\b(AAAA[A-Za-z0-9%_-]{60,180})\b/g)) {
      liveBearers.add(m[1]);
    }
    if (text.includes('api.x.com/graphql') || text.includes('/i/api/graphql')) {
      details.foundGraphqlHost = true;
    }
    if (text.includes('friendships/create.json') || text.includes('friendships/destroy.json')) {
      details.foundFriendships = true;
    }
    for (const k of requiredGraphqlFields) {
      if (!details.graphqlFields[k] && text.includes(k)) details.graphqlFields[k] = true;
    }
    for (const k of requiredDomHooks) {
      if (!details.domHooks[k] && text.includes(k)) details.domHooks[k] = true;
    }
  }
  if (!details.liveUserByScreenName && weakUserByScreenName) {
    details.liveUserByScreenName = weakUserByScreenName;
  }

  // Evaluate findings
  if (isXweb) {
    if (!details.liveUserByScreenName) {
      findings.push({
        id: 'xweb-userbyscreenname-not-found',
        severity: 'high',
        message: 'Could not extract UserByScreenName persisted queryId from live x-web bundles using interceptor.js patterns.'
      });
    } else if (details.liveUserByScreenName.mode === 'x-web') {
      // Routine queryId rotation is handled dynamically at runtime by
      // interceptor.js (live traffic + bundle scanning), so log it as info
      // instead of triggering an automated LLM PR on every X deploy.
      details.xwebFallbackQidMatches =
        !constants.xwebQueryId || details.liveUserByScreenName.queryId === constants.xwebQueryId;
    }

    if (liveBearers.size > 0) {
      details.liveBearerMatched = liveBearers.has(constants.bearerFallback);
      if (!details.liveBearerMatched) {
        findings.push({
          id: 'xweb-bearer-changed',
          severity: 'high',
          message: 'Live x-web public Bearer token no longer matches BEARER_FALLBACK in src/interceptor.js.',
          actual: Array.from(liveBearers)[0]
        });
      }
    }

    if (!details.foundGraphqlHost) {
      findings.push({
        id: 'xweb-graphql-endpoint-missing',
        severity: 'high',
        message: 'Expected GraphQL endpoint (api.x.com/graphql or /i/api/graphql) not found in live x-web bundles.'
      });
    }

    const missingGraphql = requiredGraphqlFields.filter((k) => !details.graphqlFields[k]);
    if (missingGraphql.length > 0) {
      findings.push({
        id: 'xweb-graphql-fields-missing',
        severity: 'high',
        message: `Expected GraphQL fields missing from live x-web bundles: ${missingGraphql.join(', ')}`,
        missing: missingGraphql
      });
    }

    const missingHooks = requiredDomHooks.filter((k) => !details.domHooks[k]);
    if (missingHooks.length > 0) {
      findings.push({
        id: 'xweb-dom-hooks-missing',
        severity: 'high',
        message: `Expected x-web DOM hooks missing from live bundles: ${missingHooks.join(', ')}`,
        missing: missingHooks
      });
    }
  }

  return { status: findings.length > 0 ? 'drift' : 'ok', findings, details };
}

/* ------------------------------------------ Layer 2: live headless browser */

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium'
  ].filter(Boolean);
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    const base = '/tmp/chrome-for-testing/chrome';
    if (fs.existsSync(base)) {
      for (const dir of fs.readdirSync(base)) {
        for (const rest of [
          'chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
          'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
          'chrome-linux64/chrome'
        ]) {
          const p = path.join(base, dir, rest);
          if (fs.existsSync(p)) return p;
        }
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let data = '';
        res.on('data', (chunk) => {
          data += chunk;
        });
        res.on('end', () => {
          try {
            resolve(JSON.parse(data));
          } catch (err) {
            reject(err);
          }
        });
      })
      .on('error', reject);
  });
}

async function checkLiveDom() {
  if (skipBrowser) return { status: 'skipped', reason: '--skip-browser specified', findings: [] };
  const chromePath = findChrome();
  if (!chromePath) return { status: 'skipped', reason: 'No Chrome/Chromium binary found', findings: [] };

  const port = 9400 + Math.floor(Math.random() * 400);
  const userDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-compat-chrome-'));
  const chromeArgs = [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${userDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--ignore-certificate-errors',
    '--disable-blink-features=AutomationControlled',
    `--user-agent=${BROWSER_UA}`
  ];
  const proxy = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (proxy) chromeArgs.push(`--proxy-server=${proxy}`);
  chromeArgs.push('https://x.com/jack/status/20');

  const proc = spawn(chromePath, chromeArgs, { stdio: 'ignore' });
  const findings = [];
  let details = {};

  try {
    let targets = null;
    for (let i = 0; i < 40; i += 1) {
      await sleep(250);
      try {
        targets = await getJson(`http://127.0.0.1:${port}/json`);
        if (Array.isArray(targets) && targets.length > 0) break;
      } catch {
        /* waiting for CDP */
      }
    }
    const page = targets && targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
    if (!page) {
      return { status: 'skipped_blocked', reason: 'Chrome DevTools target did not open', findings };
    }

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });

    let seq = 1;
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = seq++;
        const timer = setTimeout(() => {
          ws.removeEventListener('message', handler);
          reject(new Error(`CDP timeout: ${method}`));
        }, 15000);
        const handler = (ev) => {
          const msg = JSON.parse(ev.data);
          if (msg.id !== id) return;
          clearTimeout(timer);
          ws.removeEventListener('message', handler);
          if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else resolve(msg.result);
        };
        ws.addEventListener('message', handler);
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send('Runtime.enable');
    let readySnap = null;
    for (let i = 0; i < 16; i += 1) {
      await sleep(1000);
      const r = await send('Runtime.evaluate', {
        expression: `(() => ({
          url: location.href,
          title: document.title,
          articles: document.querySelectorAll('article').length,
          bodyText: (document.body && document.body.innerText || '').slice(0, 600)
        }))()`,
        returnByValue: true
      });
      readySnap = r && r.result ? r.result.value : null;
      if (readySnap && (readySnap.articles > 0 || /just setting up my twttr/i.test(readySnap.bodyText))) {
        break;
      }
    }

    if (!readySnap) {
      ws.close();
      return { status: 'skipped_blocked', reason: 'No page snapshot available', findings };
    }

    const hasTweetTextOnPage = /just setting up my twttr/i.test(readySnap.bodyText || '');
    if (readySnap.articles === 0 && !hasTweetTextOnPage) {
      ws.close();
      return {
        status: 'skipped_blocked',
        reason: `X did not render public post (url=${readySnap.url}, title=${readySnap.title})`,
        findings,
        details: { url: readySnap.url, title: readySnap.title }
      };
    }

    // Inject our actual shared.js + dom-adapter.js and run extraction on live DOM!
    await send('Runtime.evaluate', { expression: readRepoFile('src/shared.js') });
    await send('Runtime.evaluate', { expression: readRepoFile('src/dom-adapter.js') });
    const evalRes = await send('Runtime.evaluate', {
      expression: `(() => {
        const D = globalThis.FeedSieveDomAdapter;
        const S = globalThis.FeedSieveShared;
        const articles = D.findTweetArticles(document);
        const scriptUrls = Array.from(new Set(
          Array.from(document.querySelectorAll('script[src], link[href][rel="modulepreload"], link[href][as="script"]'))
            .map((el) => el.src || el.href || '')
            .filter((u) => u.startsWith('https://abs.twimg.com/') && u.includes('.js'))
        ));
        return {
          url: location.href,
          layout: D.detectLayout(document),
          scriptUrls,
          rawArticleCount: document.querySelectorAll('article').length,
          detectedArticleCount: articles.length,
          items: articles.slice(0, 6).map((a) => {
            const q = D.findQuoteRoot(a);
            const slots = D.getAriaSlots(a, q);
            const bar = D.findActionBar(a, q, slots);
            const f = D.extractFacts(a, S, null);
            return {
              tweetId: f.tweetId,
              authorHandle: f.authorHandle,
              authorVerified: f.authorVerified,
              text: f.text.slice(0, 200),
              hasMedia: f.hasMedia,
              hasActionBar: !!bar,
              slotKeys: Object.keys(slots)
            };
          }),
          sampleOuterHtml: (document.querySelector('article') || document.querySelector('main') || document.body).outerHTML.slice(0, 4000)
        };
      })()`,
      returnByValue: true
    });
    ws.close();

    if (evalRes && evalRes.exceptionDetails) {
      return {
        status: 'skipped_blocked',
        reason: 'Browser evaluation error: ' + (evalRes.exceptionDetails.text || 'exception'),
        findings
      };
    }
    details = (evalRes && evalRes.result && evalRes.result.value) || {};
    if (!details || details.detectedArticleCount === 0) {
      findings.push({
        id: 'live-dom-no-articles-detected',
        severity: 'high',
        message: `Live post rendered ("twttr" present), but dom-adapter.js detected 0 tweet articles (raw <article>: ${details.rawArticleCount || 0}).`,
        sampleOuterHtml: details.sampleOuterHtml || ''
      });
    } else {
      const focal = details.items.find((x) => x.tweetId === '20') || details.items[0];
      if (!focal || focal.authorHandle !== 'jack') {
        findings.push({
          id: 'live-dom-author-failed',
          severity: 'high',
          message: `Expected focal authorHandle="jack", got "${focal ? focal.authorHandle : ''}".`,
          sampleOuterHtml: details.sampleOuterHtml || ''
        });
      }
      if (!focal || !/twttr/i.test(focal.text || '')) {
        findings.push({
          id: 'live-dom-text-failed',
          severity: 'high',
          message: `Expected focal text to contain "twttr", got "${focal ? focal.text : ''}".`,
          sampleOuterHtml: details.sampleOuterHtml || ''
        });
      }
      if (!focal || focal.tweetId !== '20') {
        findings.push({
          id: 'live-dom-tweetid-failed',
          severity: 'high',
          message: `Expected focal tweetId="20", got "${focal ? focal.tweetId : ''}".`,
          sampleOuterHtml: details.sampleOuterHtml || ''
        });
      }
      if (!focal || !focal.hasActionBar) {
        findings.push({
          id: 'live-dom-actionbar-failed',
          severity: 'high',
          message: 'dom-adapter.js could not locate the engagement action bar on the live focal post.',
          sampleOuterHtml: details.sampleOuterHtml || ''
        });
      }
      const missingBarReplies = details.items.slice(1).filter((x) => !x.hasActionBar || !x.authorHandle || !x.tweetId);
      if (missingBarReplies.length > 0) {
        findings.push({
          id: 'live-dom-reply-extraction-failed',
          severity: 'high',
          message: `${missingBarReplies.length} rendered reply post(s) failed author/tweetId/actionBar extraction.`,
          items: missingBarReplies
        });
      }
    }

    return { status: findings.length > 0 ? 'drift' : 'ok', findings, details };
  } catch (err) {
    return {
      status: 'skipped_blocked',
      reason: String((err && err.message) || err),
      findings
    };
  } finally {
    try {
      proc.kill('SIGTERM');
    } catch {
      /* ignore */
    }
    await sleep(300);
    try {
      fs.rmSync(userDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------- Layer 3: local tests */

function runUnitTests() {
  try {
    const out = execFileSync(process.execPath, ['--test', 'test/shared.test.js'], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 30000
    });
    return { status: 'ok', output: out.trim() };
  } catch (err) {
    return {
      status: 'failed',
      output: ((err.stdout || '') + '\n' + (err.stderr || '')).trim()
    };
  }
}

/* ------------------------------------------------------------------- main */

async function main() {
  const constants = extractInterceptorConstants();
  const dom = await checkLiveDom();
  const bundle = await checkLiveBundles(constants, (dom.details && dom.details.scriptUrls) || []);
  const unit = runUnitTests();

  const allFindings = [...(bundle.findings || []), ...(dom.findings || [])];
  if (unit.status !== 'ok') {
    allFindings.push({
      id: 'unit-tests-failed',
      severity: 'high',
      message: 'Local unit tests failed.',
      output: unit.output.slice(0, 1500)
    });
  }

  let overallStatus = 'ok';
  if (allFindings.length > 0) {
    overallStatus = 'drift';
  } else if (bundle.status === 'network_error') {
    overallStatus = 'network_error';
  }

  const fingerprintSeed = allFindings
    .map((f) => `${f.id}:${f.actual || ''}:${(f.missing || []).join(',')}`)
    .sort()
    .join('|');
  const fingerprint = fingerprintSeed
    ? crypto.createHash('sha256').update(fingerprintSeed).digest('hex').slice(0, 12)
    : '';

  const report = {
    checkedAt: new Date().toISOString(),
    status: overallStatus,
    fingerprint,
    findings: allFindings,
    checks: {
      bundles: { status: bundle.status, error: bundle.error || '', details: bundle.details },
      liveDom: {
        status: dom.status,
        reason: dom.reason || '',
        details: dom.details
          ? {
              layout: dom.details.layout,
              rawArticleCount: dom.details.rawArticleCount,
              detectedArticleCount: dom.details.detectedArticleCount,
              items: dom.details.items
            }
          : null
      },
      unitTests: { status: unit.status }
    }
  };

  if (jsonOut) {
    fs.mkdirSync(path.dirname(path.resolve(jsonOut)), { recursive: true });
    fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2) + '\n', 'utf8');
  }

  console.log(`X compatibility status: ${report.status.toUpperCase()}`);
  console.log(
    `  bundles: ${bundle.status} (${bundle.details.clientType}, ${bundle.details.scannedFiles} files, UserByScreenName=${
      bundle.details.liveUserByScreenName ? bundle.details.liveUserByScreenName.queryId : 'none'
    })`
  );
  console.log(
    `  liveDom: ${dom.status}${
      dom.details && dom.details.detectedArticleCount
        ? ` (layout=${dom.details.layout}, articles=${dom.details.detectedArticleCount})`
        : dom.reason
          ? ` (${dom.reason})`
          : ''
    }`
  );
  console.log(`  unitTests: ${unit.status}`);
  if (allFindings.length > 0) {
    console.log(`  fingerprint: ${fingerprint}`);
    for (const f of allFindings) {
      console.log(`  [DRIFT:${f.severity}] ${f.id}: ${f.message}`);
    }
  }

  if (overallStatus === 'drift') process.exit(2);
  if (overallStatus === 'network_error') process.exit(1);
  process.exit(0);
}

main().catch((err) => {
  console.error('Fatal monitor error:', err);
  process.exit(1);
});
