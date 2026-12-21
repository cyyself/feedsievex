#!/usr/bin/env node
/*
 * End-to-end test for Feed Sieve X.
 *
 * Loads the unpacked extension into Chrome for Testing (new headless), serves
 * an X-like page from a local HTTPS server mapped to x.com, and checks:
 *   - options page / popup load and rules render
 *   - the Apple FM native bridge answers status + classify (when available)
 *   - passive GraphQL harvesting + paced UserByScreenName lookup
 *   - hiding, reveal-all, click-to-reveal collapse, live follow-status updates
 *   - an AI classifier rule blocking a tweet end-to-end through native messaging
 *
 * Requirements:
 *   - macOS 26+ with Apple Intelligence for the AI part (other parts are skipped
 *     gracefully when the bridge reports unavailable)
 *   - a Chromium build that still allows --load-extension (e.g. Chrome for Testing)
 *   - openssl on PATH
 *   - native host installed: bash native/install.sh
 *
 * Usage:
 *   CHROME_PATH="/path/to/Chrome for Testing" node test/e2e.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXT_ID = 'gfdmgajolmehpdcmlbgfhkhfdgchpfel';

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/tmp/chrome-for-testing/chrome/mac_arm-159.0.8154.107/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing'
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  // Search /tmp/chrome-for-testing for any installed build.
  try {
    const base = '/tmp/chrome-for-testing/chrome';
    if (fs.existsSync(base)) {
      for (const dir of fs.readdirSync(base)) {
        for (const rest of ['chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', 'chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing']) {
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

const CHROME = findChrome();
if (!CHROME) {
  console.error('No Chrome for Testing / Chromium found. Set CHROME_PATH to a binary that supports --load-extension.');
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 15000, label = 'condition', intervalMs = 120) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await sleep(intervalMs);
  }
  throw new Error('Timed out waiting for ' + label + (lastError ? ' (' + lastError.message + ')' : ''));
}

/* ------------------------------------------------------------- CDP client */

class CDP {
  constructor(ws) {
    this.ws = ws;
    this.seq = 1;
    this.pending = new Map();
    this.exceptions = [];
    this.consoleErrors = [];
    this.ws.addEventListener('message', (event) => {
      let msg;
      try {
        msg = JSON.parse(event.data);
      } catch {
        return;
      }
      if (msg.id) {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.exceptionThrown') {
        const details = msg.params && msg.params.exceptionDetails;
        const text = details && (details.exception && details.exception.description || details.text);
        this.exceptions.push(String(text || 'Runtime exception'));
      } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') {
        const text = (msg.params.args || []).map((a) => a.value !== undefined ? String(a.value) : (a.description || '')).join(' ');
        this.consoleErrors.push(text);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('WebSocket connect timeout')), 8000);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', (event) => { clearTimeout(timer); reject(new Error('WebSocket error: ' + (event.message || 'unknown'))); }, { once: true });
    });
    const client = new CDP(ws);
    try {
      await client.send('Runtime.enable');
      await client.send('Page.enable');
    } catch {
      /* about:blank / workers may not support Page */
    }
    return client;
  }

  send(method, params) {
    const id = this.seq;
    this.seq += 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP timeout: ' + method));
        }
      }, 30000);
    });
  }

  async eval(expression, userGesture = true) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: userGesture
    });
    if (result.exceptionDetails) {
      const d = result.exceptionDetails;
      throw new Error('Evaluation error: ' + ((d.exception && d.exception.description) || d.text));
    }
    return result.result ? result.result.value : undefined;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

/* ------------------------------------------------------------- fake X page */

const esc = (value) => String(value)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

const TWEETS = [
  { handle: 'alice', name: 'Alice', text: '今天天气真好！', id: '1001', showMore: true, emojiImg: true },
  { handle: 'bob', name: 'Bob', text: '你好，世界', id: '1002' },
  { handle: 'carol', name: 'Carol', text: '比特币即将暴涨，快买！', id: '1003' },
  { handle: 'dave', name: 'Dave', text: '早上好', id: '1004' },
  { handle: 'erin', name: 'Erin', text: 'Hello 你好', id: '1005' },
  { handle: 'frank', name: 'Frank', text: 'Look at this quote', quotedText: '中文引用', id: '1006' },
  { handle: 'grace', name: 'Grace', text: '看这里 t.co/abc123 @someone 😂', textHtml: '看这里 <a href="https://t.co/abc123">t.co/abc123</a> @someone 😂', id: '1007' },
  { handle: 'me', name: 'Me', text: '我自己的推文', id: '1008' },
  { handle: 'helen', name: 'Helen', text: '看图说话', id: '1009', media: true }
];

const PASSIVE_RELATIONS = {
  alice: false,
  bob: true,
  erin: false,
  frank: false,
  helen: false
};
const FLIPPED_RELATIONS = { alice: true, bob: false };
const LOOKUP_RELATIONS = { carol: false, dave: true };

function articleHtml(tweet) {
  const quote = tweet.quotedText
    ? `<div data-testid="quoteTweet"><div data-testid="User-Name"><a href="/quoted"><span>Quoted</span><span>@quoted</span></a></div><div data-testid="tweetText">${esc(tweet.quotedText)}</div></div>`
    : '';
  const tweetText = tweet.textHtml || esc(tweet.text);
  const media = tweet.media ? '<div data-testid="tweetPhoto"><img alt="a photo"></div>' : '';
  const social = tweet.socialContext ? `<div data-testid="socialContext">${esc(tweet.socialContext)}</div>` : '';
  const actions = '<div role="group" data-testid="action-bar"><button type="button" data-testid="reply">Reply</button><button type="button" data-testid="like">Like</button><button type="button" data-testid="share">Share</button></div>';
  return `<div data-testid="cellInnerDiv" data-e2e-cell="${tweet.e2eHandle || tweet.handle}"><article data-testid="tweet" data-e2e-handle="${tweet.e2eHandle || tweet.handle}">
    ${social}
    <div data-testid="User-Name"><a href="/${tweet.handle}"><span>${esc(tweet.name)}</span><span>@${tweet.handle}</span></a></div>
    <div data-testid="tweetText" lang="zh">${tweetText}${tweet.showMore ? '<span data-testid="tweet-text-show-more-link">Show more</span>' : ''}${tweet.emojiImg ? '<img alt="grinning face with sweat">' : ''}</div>
    ${media}
    ${quote}
    <a href="/${tweet.handle}/status/${tweet.id}"><time>now</time></a>
    ${actions}
  </article></div>`;
}

function fixtureHtml({ delayMs = 250 } = {}) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>X fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline"></div>
<script>
(async function () {
  try { await fetch('/i/api/graphql/fake/HomeTimeline?variables=%7B%7D&features=%7B%7D'); } catch (e) {}
  await new Promise(function (resolve) { setTimeout(resolve, ${delayMs}); });
  document.getElementById('timeline').innerHTML = ${JSON.stringify(TWEETS.map(articleHtml).join(''))};
})();
</script>
</body></html>`;
}

function aiFixtureHtml() {
  const tweets = [
    { handle: 'crypto_promo', name: 'Crypto Promo', text: '比特币即将暴涨，快买！', id: '2001' },
    { handle: 'weather_fan', name: 'Weather Fan', text: '今天天气真好，适合去公园散步。', id: '2002' }
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>AI fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline">${tweets.map(articleHtml).join('')}</div>
</body></html>`;
}

function keywordFixtureHtml() {
  const tweets = [
    { handle: 'spammer', name: 'Spammer', text: '应该没人比我玩的开吧 我福不黑 不信你看', id: '3001' },
    { handle: 'spammer2', name: 'Spammer 2', text: '比我好看的没我骚,比我骚的没我好看', id: '3002' },
    { handle: 'spammer3', name: 'Spammer 3', text: '比她好看的没她骚比她骚的没她好看@naiuwm ♂79', id: '3003' },
    { handle: 'spammer4', name: 'Spammer 4', text: '没人比我玩的开了吧', id: '3004' }
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Keyword fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline">${tweets.map(articleHtml).join('')}</div>
</body></html>`;
}

function aiSpamFixtureHtml() {
  const tweets = [
    { handle: 'spammer', name: 'Spammer', text: '我福不黑 不信你看', id: '4001' },
    { handle: 'spammer2', name: 'Spammer 2', text: '应该没人比我玩的开吧 比我好看的没我骚，比我骚的没我好看', id: '4002' },
    { handle: 'normal', name: 'Normal', text: '今天天气真好，适合散步。', id: '4003' }
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>AI spam fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline">${tweets.map(articleHtml).join('')}</div>
</body></html>`;
}

const SUMMARY_PARENT_TEXT =
  'Today I tried setting up my own eSIM, building a small LTE core network and IMS, and successfully connected two phones for calls and data.';
const SUMMARY_REPLY_TEXT =
  'This is basically a mini mobile carrier in your living room! From eSIM authentication to the core network and SIP calls, it breaks down the whole carrier stack.';
const SUMMARY_NORMAL_REPLY_TEXT = 'I disagree — that setup sounds way too complicated for most people.';
const SUMMARY_NONREPLY_TEXT = 'Summary: The author explains that the new update improves battery life and fixes several bugs.';
const SUMMARY_QUESTION_TEXT = 'Did you use the physical eSIM card or the built-in eSIM on the two phones?';
const SUMMARY_ANSWER_REPLY_TEXT = 'Yes. The older phone used a physical eSIM card, while the newer phone used the built-in eSIM with manually configured profiles.';
const SUMMARY_CORE_QUESTION_TEXT = 'Which core network are you using for this test?';
const SUMMARY_ONE_WORD_REPLY_TEXT = 'Open5GS';

function summaryFixtureHtml() {
  const tweets = [
    { handle: 'summary_reply', name: 'Summary Reply', text: SUMMARY_REPLY_TEXT, id: '5001' },
    { handle: 'normal_reply', name: 'Normal Reply', text: SUMMARY_NORMAL_REPLY_TEXT, id: '5002' },
    { handle: 'summary_nonreply', name: 'Summary Non-reply', text: SUMMARY_NONREPLY_TEXT, id: '5003' },
    { handle: 'answer_reply', name: 'Answer Reply', text: SUMMARY_ANSWER_REPLY_TEXT, id: '5005' },
    { handle: 'one_word_reply', name: 'One Word Reply', text: SUMMARY_ONE_WORD_REPLY_TEXT, id: '5007' }
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Summary fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline"></div>
<script>
(async function () {
  try { await fetch('/i/api/graphql/fake/TweetDetail?variables=%7B%7D&features=%7B%7D'); } catch (e) {}
  await new Promise(function (resolve) { setTimeout(resolve, 200); });
  document.getElementById('timeline').innerHTML = ${JSON.stringify(tweets.map(articleHtml).join(''))};
})();
</script>
</body></html>`;
}

function summaryGraphJson() {
  const tweet = (id, text, replyToId) => ({
    __typename: 'Tweet',
    rest_id: id,
    legacy: {
      full_text: text,
      in_reply_to_status_id_str: replyToId || null
    },
    core: {
      user_results: {
        result: { core: { screen_name: 'user_' + id } }
      }
    }
  });
  return {
    data: {
      threaded_conversation: [
        { tweet_results: { result: tweet('5000', SUMMARY_PARENT_TEXT, null) } },
        { tweet_results: { result: tweet('5001', SUMMARY_REPLY_TEXT, '5000') } },
        { tweet_results: { result: tweet('5002', SUMMARY_NORMAL_REPLY_TEXT, '5000') } },
        { tweet_results: { result: tweet('5003', SUMMARY_NONREPLY_TEXT, null) } },
        { tweet_results: { result: tweet('5004', SUMMARY_QUESTION_TEXT, null) } },
        { tweet_results: { result: tweet('5005', SUMMARY_ANSWER_REPLY_TEXT, '5004') } },
        { tweet_results: { result: tweet('5006', SUMMARY_CORE_QUESTION_TEXT, null) } },
        { tweet_results: { result: tweet('5007', SUMMARY_ONE_WORD_REPLY_TEXT, '5006') } }
      ]
    }
  };
}

function feedbackFixtureHtml() {
  const tweets = [
    { handle: 'summary1', name: 'Summary One', text: 'Summary: The author explains that the new update improves battery life and fixes several bugs.', id: '6001' },
    { handle: 'summary2', name: 'Summary Two', text: 'TL;DR: This article argues that remote work increases productivity.', id: '6002' },
    { handle: 'summary3', name: 'Summary Three', text: "Summary: The post reviews the new smartphone's camera, battery, and display.", id: '6003' }
  ];
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>Feedback fixture</title></head>
<body>
<a data-testid="AppTabBar_Profile_Link" href="/me">Profile</a>
<div id="timeline">${tweets.map(articleHtml).join('')}</div>
</body></html>`;
}

function relationsJson(map) {
  const results = {};
  for (const [handle, following] of Object.entries(map)) {
    results[handle] = {
      __typename: 'User',
      rest_id: String(100000 + handle.length * 7 + handle.charCodeAt(0)),
      core: { screen_name: handle, name: handle },
      legacy: { screen_name: handle, following },
      relationship_perspectives: { following, followed_by: false }
    };
  }
  return {
    data: {
      home: {
        home_timeline_urt: {
          instructions: [{ type: 'TimelineAddEntries', entries: Object.values(results) }]
        }
      },
      users: results
    }
  };
}

function lookupJson(handle, following) {
  return {
    data: {
      user: {
        result: {
          __typename: 'User',
          rest_id: String(200000 + handle.length),
          core: { screen_name: handle, name: handle },
          legacy: { screen_name: handle, following },
          relationship_perspectives: { following, followed_by: false }
        }
      }
    }
  };
}

/* -------------------------------------------------------------- test server */

async function startServer() {
  const certDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-e2e-cert-'));
  const keyPath = path.join(certDir, 'key.pem');
  const certPath = path.join(certDir, 'cert.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
    '-keyout', keyPath, '-out', certPath, '-days', '2',
    '-subj', '/CN=x.com',
    '-addext', 'subjectAltName=DNS:x.com,DNS:twitter.com,DNS:localhost'
  ], { stdio: 'ignore' });

  const lookupLog = [];
  const lookupRequests = [];
  const server = https.createServer(
    { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) },
    (req, res) => {
      const url = new URL(req.url, 'https://x.com');
      const pathname = url.pathname;
      const sendJson = (obj, status = 200, extraHeaders = {}) => {
        const body = JSON.stringify(obj);
        res.writeHead(status, Object.assign({
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'access-control-allow-origin': '*'
        }, extraHeaders));
        res.end(body);
      };
      const sendHtml = (html) => {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': 'ct0=e2e-csrf-token; Path=/; SameSite=Lax'
        });
        res.end(html);
      };

      if (pathname === '/fixture.html') return sendHtml(fixtureHtml());
      if (pathname === '/ai-fixture.html') return sendHtml(aiFixtureHtml());
      if (pathname === '/keyword-fixture.html') return sendHtml(keywordFixtureHtml());
      if (pathname === '/ai-spam-fixture.html') return sendHtml(aiSpamFixtureHtml());
      if (pathname === '/summary-fixture.html') return sendHtml(summaryFixtureHtml());
      if (pathname === '/feedback-fixture.html') return sendHtml(feedbackFixtureHtml());
      if (pathname === '/i/api/graphql/fake/TweetDetail') return sendJson(summaryGraphJson());
      if (pathname === '/i/api/graphql/fake/HomeTimeline') return sendJson(relationsJson(PASSIVE_RELATIONS));
      if (pathname === '/i/api/graphql/fake/Flip') return sendJson(relationsJson(FLIPPED_RELATIONS));

      const lookupMatch = pathname.match(/^\/i\/api\/graphql\/[^/]+\/UserByScreenName$/);
      if (lookupMatch) {
        let handle = '';
        try {
          const vars = JSON.parse(url.searchParams.get('variables') || '{}');
          handle = String(vars.screen_name || vars.screenName || '').toLowerCase();
        } catch {
          /* ignore */
        }
        lookupLog.push(handle);
        lookupRequests.push({ handle, query: url.searchParams.get('variables'), qid: pathname.split('/')[4] });
        const following = Object.prototype.hasOwnProperty.call(LOOKUP_RELATIONS, handle)
          ? LOOKUP_RELATIONS[handle]
          : false;
        const delayMs = handle === 'focal_author' ? 1200 : 60;
        setTimeout(() => sendJson(lookupJson(handle, following)), delayMs);
        return;
      }

      if (pathname === '/favicon.ico') {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
    }
  );

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  return { server, port, lookupLog, lookupRequests };
}

/* -------------------------------------------------------------------- main */

const results = [];
function pass(message) {
  results.push({ ok: true, message });
  console.log('  ✓ ' + message);
}
function fail(message, err) {
  results.push({ ok: false, message, err });
  console.error('  ✗ ' + message + (err ? ': ' + (err.message || err) : ''));
}

async function run() {
  console.log('Chrome:', CHROME);
  const { server, port, lookupLog } = await startServer();
  const debugPort = 9400 + Math.floor(Math.random() * 300);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'fs-e2e-profile-'));
  const stderrLines = [];
  const chrome = spawn(CHROME, [
    '--headless=new',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--ignore-certificate-errors',
    '--host-resolver-rules=MAP x.com 127.0.0.1, MAP twitter.com 127.0.0.1',
    `--user-data-dir=${profile}`,
    `--remote-debugging-port=${debugPort}`,
    `--load-extension=${ROOT}`,
    '--enable-logging=stderr',
    '--v=0',
    'about:blank'
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  chrome.stderr.on('data', (data) => {
    stderrLines.push(data.toString());
  });

  let browser = null;
  const pages = [];

  const cleanup = () => {
    for (const page of pages) page.close();
    if (browser) browser.close();
    try { chrome.kill('SIGKILL'); } catch { /* ignore */ }
    try { server.close(); } catch { /* ignore */ }
  };

  try {
    // Wait for the extension service worker to appear.
    const targets = await waitFor(async () => {
      try {
        const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const list = await res.json();
        const sw = list.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
        return sw ? list : null;
      } catch {
        return null;
      }
    }, 15000, 'extension service worker');
    pass('extension loaded in Chrome with expected ID (' + EXT_ID + ')');

    const version = await (await fetch(`http://127.0.0.1:${debugPort}/json/version`)).json();
    browser = await CDP.connect(version.webSocketDebuggerUrl);
    const swInfo = targets.find((t) => t.type === 'service_worker' && t.url.includes(EXT_ID));
    assert.ok(swInfo, 'service worker target has a debugger URL');
    const sw = await CDP.connect(swInfo.webSocketDebuggerUrl);
    pages.push(sw);
    await sw.send('Runtime.enable');

    async function listTargets() {
      const res = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
      return res.json();
    }

    async function openPage(url) {
      const created = await browser.send('Target.createTarget', { url: 'about:blank' });
      const targetId = created.targetId;
      const info = await waitFor(async () => {
        const list = await listTargets();
        return list.find((t) => t.id === targetId) || null;
      }, 5000, 'new tab target');
      const page = await CDP.connect(info.webSocketDebuggerUrl);
      pages.push(page);
      if (url !== 'about:blank') {
        try {
          await page.send('Page.enable');
        } catch {
          /* ignore */
        }
        await page.send('Page.navigate', { url });
      }
      return { page, targetId };
    }

    async function clickTrusted(client, selector, index = 0) {
  const point = await client.eval(`(() => {
    const items = [...document.querySelectorAll(${JSON.stringify(selector)})].filter((el) => {
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const el = items[${index}];
    if (!el) return null;
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  })()`);
  assert.ok(point, 'no visible element for ' + selector + ' #' + index);
  await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mousePressed', x: point.x, y: point.y, button: 'left', buttons: 1, clickCount: 1
  });
  await client.send('Input.dispatchMouseEvent', {
    type: 'mouseReleased', x: point.x, y: point.y, button: 'left', buttons: 0, clickCount: 1
  });
}

async function navigate(page, url) {
      await page.send('Page.navigate', { url });
    }

    async function closeTarget(targetId) {
      try { await browser.send('Target.closeTarget', { targetId }); } catch { /* ignore */ }
    }

    // Helper evaluated in the options page: sends a message to every tab whose
    // content script answers (only the x.com tab will).
    async function contentRequest(optionsPage, message) {
      return optionsPage.eval(`(async () => {
        const tabs = await chrome.tabs.query({});
        for (const tab of tabs) {
          if (tab.id === undefined) continue;
          try {
            const response = await new Promise((resolve, reject) => {
              chrome.tabs.sendMessage(tab.id, ${JSON.stringify(message)}, (res) => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
                else resolve(res);
              });
            });
            if (response && typeof response.total === 'number') return response;
          } catch (e) {}
        }
        return null;
      })()`);
    }

    /* ---------------------------------------------------------- options page */

    const optionsTab = await openPage(`chrome-extension://${EXT_ID}/src/options.html`);
    const options = optionsTab.page;
    await waitFor(() => options.eval(`document.querySelectorAll('#rulesList .rule-card').length === 3`), 8000, 'options rules to render');
    assert.equal(await options.eval(`document.getElementById('followLookups').checked`), false);
    pass('options page loads and renders the three built-in rules');
    pass('automatic follow lookups are disabled by default');
    assert.equal(await options.eval(`document.getElementById('aiOnlineProvider').value`), 'apple-fm');
    assert.equal(await options.eval(`document.getElementById('aiRuleProvider').value`), 'apple-fm');
    assert.equal(await options.eval(`document.getElementById('openaiBaseUrl').value`), 'https://api.openai.com/v1');
    assert.equal(await options.eval(`document.getElementById('openaiApiKey').type`), 'password');
    assert.equal(await options.eval(`document.getElementById('deepseekBaseUrl').value`), 'https://api.deepseek.com/v1');
    assert.equal(await options.eval(`document.getElementById('claudeBaseUrl').value`), 'https://api.anthropic.com');
    assert.equal(await options.eval(`document.getElementById('openrouterClassifierModel').tagName`), 'INPUT');
    assert.equal(await options.eval(`document.getElementById('btnLoadOpenRouterModels').textContent`), 'Load OpenRouter models');
    assert.ok((await options.eval(`document.getElementById('openrouterClassifierModelSelect').options.length`)) > 1);
    assert.ok((await options.eval(`document.getElementById('openaiProviderClassifierModelSelect').options.length`)) > 1);
    const providerOptions = await options.eval(`[...document.querySelectorAll('#aiOnlineProvider option')].map((o) => o.value)`);
    assert.deepEqual(providerOptions, ['apple-fm', 'openai', 'deepseek', 'openrouter', 'claude', 'openai-compatible']);
    const openaiDefaultStatus = await options.eval(`(async () => chrome.runtime.sendMessage({
      type: 'feed-sieve:classifier-status',
      provider: 'openai-compatible'
    }))()`);
    assert.equal(openaiDefaultStatus.ok, true);
    assert.equal(openaiDefaultStatus.available, false);
    assert.equal(openaiDefaultStatus.code, 'missing-config');
    pass('AI providers default to Apple FM and expose OpenAI-compatible API settings');

    const optionsState = await options.eval(`(() => ({
      title: document.title,
      ruleCount: document.querySelectorAll('#rulesList .rule-card').length,
      names: [...document.querySelectorAll('#rulesList .rule-title')].map((el) => el.textContent || ''),
      summaries: [...document.querySelectorAll('#rulesList .rule-summary')].map((el) => el.textContent || '')
    }))()`);
    assert.equal(optionsState.ruleCount, 3);
    assert.match(optionsState.names[0], /我福不黑，不信你看/);
    assert.match(optionsState.names[1], /比我好看的没我骚，比我骚的没我好看/);
    assert.equal(optionsState.names[2], 'AI summary bot replies');
    assert.match(optionsState.summaries[0], /ignoring punctuation\/spacing/);
    assert.match(optionsState.summaries[2], /Is a reply/);
    pass('built-in rules are the two spam blockers plus the AI summary-bot reply classifier');

    // Editor UI smoke test
    await options.eval(`document.getElementById('btnAddAiRule').click()`);
    assert.equal(await options.eval(`document.getElementById('editorBackdrop').hidden`), false);
    assert.ok((await options.eval(`document.querySelectorAll('#conditionsList .cond-row').length`)) >= 1);
    assert.equal(await options.eval(`document.querySelector('#conditionsList .cond-instruction')?.value.length > 0`), true);
    await options.eval(`document.getElementById('btnCancelEditor').click()`);
    await options.eval(`document.getElementById('btnAddKeywordRule').click()`);
    assert.equal(await options.eval(`document.querySelector('#conditionsList .cond-field')?.value`), 'text');
    await options.eval(`document.getElementById('btnCancelEditor').click()`);
    pass('templates open with the expected fields (AI, keyword)');

    // Saving a rule through the editor (keyword template).
    await options.eval(`(() => {
      document.getElementById('btnAddKeywordRule').click();
      const name = document.getElementById('ruleName');
      name.value = 'E2E keyword rule';
      const value = document.querySelector('#conditionsList .cond-value');
      value.value = 'spoiler';
      value.dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('btnSaveRule').click();
    })()`);
    await waitFor(() => options.eval(`document.getElementById('editorBackdrop').hidden`), 4000, 'keyword rule saved');
    await waitFor(() => options.eval(`document.querySelectorAll('#rulesList .rule-card').length === 4`), 4000, 'four rules rendered');
    const savedRules = await options.eval(`(async () => (await chrome.storage.local.get('feedSieve.rules.v1'))['feedSieve.rules.v1'])()`);
    assert.equal(savedRules.length, 4);
    const savedKeyword = savedRules.find((r) => r.name === 'E2E keyword rule');
    assert.ok(savedKeyword, 'keyword rule present in storage');
    assert.equal(savedKeyword.conditions[0].value, 'spoiler');
    pass('rule editor saves a keyword rule with its bound value');

    // Invalid rule shows validation errors and stays open.
    await options.eval(`document.getElementById('btnAddAiRule').click()`);
    await options.eval(`(() => {
      document.getElementById('ruleName').value = '';
      document.querySelector('#conditionsList .cond-instruction').value = '';
      document.getElementById('btnSaveRule').click();
    })()`);
    const editorErrors = await options.eval(`({ hidden: document.getElementById('editorErrors').hidden, text: document.getElementById('editorErrors').textContent })`);
    assert.equal(editorErrors.hidden, false);
    assert.match(editorErrors.text, /name|instruction/i);
    assert.equal(await options.eval(`document.getElementById('editorBackdrop').hidden`), false);
    await options.eval(`document.getElementById('btnCancelEditor').click()`);
    pass('rule editor blocks saving invalid rules with visible errors');

    // Restore defaults after the editor tests.
    await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': FeedSieveShared.cloneDefaultRules() })`);
    await waitFor(() => options.eval(`document.querySelectorAll('#rulesList .rule-card').length === 3`), 4000, 'rules restored');

    // Bridge status
    const bridgeText = await waitFor(async () => {
      const text = await options.eval(`document.getElementById('bridgeStatus').textContent`);
      return /Available|Unavailable/.test(text) ? text : null;
    }, 12000, 'bridge status');
    const bridgeAvailable = /^Available/.test(bridgeText.trim());
    console.log('  bridge:', bridgeText.trim().replace(/\s+/g, ' ').slice(0, 220));
    if (bridgeAvailable) pass('Apple FM bridge reports available');
    else console.log('  ! Apple FM bridge unavailable — AI end-to-end checks will be skipped');

    let nativeClassify = null;
    if (bridgeAvailable) {
      nativeClassify = await options.eval(`(async () => {
        const yes = await chrome.runtime.sendMessage({ type: 'feed-sieve:classify', provider: 'apple-fm', instruction: 'Does this post promote cryptocurrency or ask people to buy an asset?', text: '比特币即将暴涨，快买！' });
        const no = await chrome.runtime.sendMessage({ type: 'feed-sieve:classify', provider: 'apple-fm', instruction: 'Does this post promote cryptocurrency or ask people to buy an asset?', text: '今天天气真好，适合去公园散步。' });
        return { yes, no };
      })()`);
      assert.equal(nativeClassify.yes.ok, true, JSON.stringify(nativeClassify.yes));
      assert.equal(nativeClassify.yes.matches, true);
      assert.equal(nativeClassify.no.ok, true, JSON.stringify(nativeClassify.no));
      assert.equal(nativeClassify.no.matches, false);
      pass('native bridge classifies a positive and a negative Chinese tweet correctly');

      const batched = await options.eval(`(async () => {
        const batch = await chrome.runtime.sendMessage({
          type: 'feed-sieve:classify-batch',
          provider: 'apple-fm',
          instruction: 'Does this post promote cryptocurrency or ask people to buy an asset?',
          texts: ['比特币即将暴涨，快买！', '今天天气真好，适合去公园散步。']
        });
        const single = await chrome.runtime.sendMessage({
          type: 'feed-sieve:classify',
          provider: 'apple-fm',
          instruction: 'Does this post promote cryptocurrency or ask people to buy an asset?',
          text: '比特币即将暴涨，快买！'
        });
        return { batch, single };
      })()`);
      assert.equal(batched.batch.ok, true, JSON.stringify(batched.batch));
      assert.deepEqual(batched.batch.results.map((item) => item.matches), [true, false]);
      assert.equal(batched.single.ok, true, JSON.stringify(batched.single));
      assert.equal(batched.single.matches, true);
      pass('on-device classifier batches multiple texts in one native request');

      const manyTexts = Array.from({ length: 9 }, (_, index) => '今天天气很好，适合散步 ' + index);
      const manyResults = await options.eval(`(async () => Promise.all(${JSON.stringify(manyTexts)}.map((text) => chrome.runtime.sendMessage({
        type: 'feed-sieve:classify',
        provider: 'apple-fm',
        instruction: 'Does this post mention cryptocurrency?',
        text
      }))))()`);
      assert.equal(manyResults.length, 9);
      assert.ok(manyResults.every((result) => result && result.ok && result.matches === false), JSON.stringify(manyResults));
      pass('classifier queue splits concurrent requests across multiple batch chunks');

      // AI rule writer: describe a need, Apple FM writes a classifier rule.
      await waitFor(
        () => options.eval(`document.getElementById('btnWriteRule') && !document.getElementById('btnWriteRule').disabled`),
        8000,
        'rule writer button enabled'
      );
      await options.eval(`(() => {
        document.getElementById('ruleWriterInput').value = 'Block replies that just summarize the content, possibly generated by an AI bot';
        document.getElementById('btnWriteRule').click();
      })()`);
      await waitFor(
        () => options.eval(`document.querySelectorAll('#rulesList .rule-card').length === 4`),
        30000,
        'AI-written rule appended'
      );
      const writtenRules = await options.eval(`(async () => (await chrome.storage.local.get('feedSieve.rules.v1'))['feedSieve.rules.v1'])()`);
      const written = writtenRules.find((r) => !String(r.id).startsWith('builtin-') && (r.conditions || []).some((c) => c.type === 'classifier'));
      assert.ok(written, 'AI-written rule contains a classifier condition');
      assert.equal(written.conditions[0].provider, 'apple-fm');
      assert.match(written.conditions[0].instruction, /summar/i);
      assert.match(written.conditions[0].instruction, /AI|bot|summar/i);
      assert.match(written.name, /summar|AI/i);
      assert.equal(written.enabled, true);
      await waitFor(
        () => options.eval(`/Added rule/i.test(document.getElementById('ruleWriterStatus').textContent)`),
        5000,
        'rule writer status to confirm the added rule'
      );
      const writerStatus = await options.eval(`document.getElementById('ruleWriterStatus').textContent`);
      assert.match(writerStatus, /Added rule/i);
      pass('rule writer: Apple FM turns a description into an editable classifier rule');

      const zhRuleResponse = await options.eval(`(async () => chrome.runtime.sendMessage({
        type: 'feed-sieve:generate-rule',
        description: '屏蔽像 AI 机器人那样只总结原帖内容的回复',
        language: 'zh'
      }))()`);
      assert.equal(zhRuleResponse.ok, true, JSON.stringify(zhRuleResponse));
      assert.match(zhRuleResponse.rule.name, /[\u4e00-\u9fff]/);
      assert.match(zhRuleResponse.rule.conditions[0].instruction, /[\u4e00-\u9fff]/);
      pass('AI rule writer generates rule name and question in the selected language');

      const keywordRuleResponse = await options.eval(`(async () => chrome.runtime.sendMessage({
        type: 'feed-sieve:generate-rule',
        description: 'filter out keyword "JEPA" without technical details',
        language: 'en'
      }))()`);
      assert.equal(keywordRuleResponse.ok, true, JSON.stringify(keywordRuleResponse));
      const keywordRule = keywordRuleResponse.rule;
      assert.equal(keywordRule.conditions[0].type, 'fact');
      assert.equal(keywordRule.conditions[0].field, 'text');
      assert.equal(keywordRule.conditions[0].op, 'contains_normalized');
      assert.equal(keywordRule.conditions[0].value.toLowerCase(), 'jepa');
      const keywordClassifier = keywordRule.conditions.find((c) => c.type === 'classifier');
      assert.ok(keywordClassifier, 'rule also has a classifier condition');
      assert.match(keywordClassifier.instruction, /without technical details/i);
      const prefilterCheck = await options.eval(`(() => {
        const S = FeedSieveShared;
        const rule = ${JSON.stringify(keywordRule)};
        const calls = [];
        const deps = {
          getClassifierState: (condition, text) => {
            calls.push(text);
            return { status: 'known', value: true };
          }
        };
        const base = {
          quotedText: '', fullText: '', parentText: '', threadText: '', textLanguage: 'other', charCount: 0,
          hasMedia: false, hasLink: false, isQuote: false, isReply: false, isRepost: false, isPromoted: false,
          socialContext: '', authorHandle: 'someone', authorFollowed: null, authorIsSelf: false, authorVerified: false
        };
        const noKeyword = S.evaluateRule(rule, Object.assign({}, base, { text: 'ordinary post', fullText: 'ordinary post' }), deps);
        const withKeyword = S.evaluateRule(rule, Object.assign({}, base, { text: 'JEPA news', fullText: 'JEPA news' }), deps);
        return { noStatus: noKeyword.status, withStatus: withKeyword.status, calls };
      })()`);
      assert.equal(prefilterCheck.noStatus, 'not_matched');
      assert.equal(prefilterCheck.withStatus, 'matched');
      assert.deepEqual(prefilterCheck.calls, ['JEPA news']);
      const orKeywordResponse = await options.eval(`(async () => chrome.runtime.sendMessage({
        type: 'feed-sieve:generate-rule',
        description: 'filter out keywords "AI" or "ML" without technical details',
        language: 'en'
      }))()`);
      assert.equal(orKeywordResponse.ok, true, JSON.stringify(orKeywordResponse));
      const orRule = orKeywordResponse.rule;
      assert.equal(orRule.conditions[0].type, 'fact');
      assert.equal(orRule.conditions[0].op, 'matches_regex');
      assert.equal(orRule.conditions[0].value, 'AI|ML');
      assert.match(orRule.conditions.find((c) => c.type === 'classifier').instruction, /without technical details/i);
      pass('Apple FM returns structured rule JSON and keyword prefilters skip the AI model when absent');

      // Restore the built-in rules before the popup and timeline checks.
      await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': FeedSieveShared.cloneDefaultRules() })`);
      await waitFor(() => options.eval(`document.querySelectorAll('#rulesList .rule-card').length === 3`), 4000, 'built-ins restored after rule writer');
    }

    /* ------------------------------------------------------------ popup page */

    const popupTab = await openPage(`chrome-extension://${EXT_ID}/src/popup.html`);
    const popup = popupTab.page;
    await waitFor(() => popup.eval(`document.querySelectorAll('#popupRules .popup-rule').length === 3`), 8000, 'popup rules');
    const popupState = await popup.eval(`(() => ({
      label: document.getElementById('blockedLabel').textContent,
      names: [...document.querySelectorAll('.popup-rule-name')].map((el) => el.textContent || ''),
      master: document.getElementById('masterEnabled').checked
    }))()`);
    assert.match(popupState.names[0], /我福不黑，不信你看/);
    assert.match(popupState.names[1], /比我好看的没我骚，比我骚的没我好看/);
    assert.equal(popupState.names[2], 'AI summary bot replies');
    assert.equal(popupState.master, true);
    assert.match(popupState.label, /Open x\.com/);
    pass('popup loads, lists the three built-in rules and shows the non-X placeholder');
    await closeTarget(popupTab.targetId);

    /* ------------------------------------------------------------- x.com page */

    // The fixture exercises the generic fact-condition path with an explicit
    // pure-Chinese test rule. (Built-ins are only the two spam phrase rules.)
    await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': [{
      id: 'e2e-pure-chinese',
      name: 'E2E pure Chinese rule',
      description: '',
      enabled: true,
      match: 'all',
      conditions: [
        { type: 'fact', field: 'textLanguage', op: 'equals', value: 'pure-chinese' },
        { type: 'fact', field: 'hasLink', op: 'is_false' },
        { type: 'fact', field: 'hasMedia', op: 'is_false' },
        { type: 'fact', field: 'authorFollowed', op: 'is_false' }
      ],
      action: { type: 'hide', label: '' }
    }] })`);
    await options.eval(`chrome.storage.local.set({ 'feedSieve.settings.v1': { enabled: true, followLookupsEnabled: true, unknownFollowBehavior: 'show' } })`);
    await sleep(150);

    const fixtureTab = await openPage(`https://x.com:${port}/fixture.html`);
    const page = fixtureTab.page;
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 9`), 10000, 'fixture tweets');

    const stateExpr = `(() => {
      const out = {};
      for (const a of document.querySelectorAll('article[data-testid="tweet"]')) {
        out[a.dataset.e2eHandle] = {
          hidden: a.classList.contains('feed-sieve-hidden'),
          collapsed: a.classList.contains('feed-sieve-collapsed'),
          revealedTag: a.classList.contains('feed-sieve-revealed'),
          tag: a.getAttribute('data-feed-sieve-tag') || '',
          state: a.getAttribute('data-feed-sieve-state') || '',
          visible: !a.classList.contains('feed-sieve-hidden') && !a.classList.contains('feed-sieve-collapsed') &&
            a.getAttribute('data-feed-sieve-state') !== 'hidden' && a.getAttribute('data-feed-sieve-state') !== 'collapsed',
          rule: a.getAttribute('data-feed-sieve-rule') || ''
        };
      }
      return out;
    })()`;

    // Wait until the two text-only pure-Chinese, non-followed authors are
    // hidden: alice via passive relations, carol via active lookup. Grace
    // (has a link) and helen (has media) must stay visible under the default
    // rule.
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.alice && st.alice.hidden && st.carol && st.carol.hidden;
    }, 16000, 'initial blocking to settle');
    await waitFor(() => lookupLog.includes('carol') && lookupLog.includes('dave'), 8000, 'active lookups for carol and dave');
    const stats = await waitFor(async () => {
      const st = await contentRequest(options, { type: 'feed-sieve:stats' });
      return st && st.pendingFollow === 0 && st.pendingClassifier === 0 ? st : null;
    }, 10000, 'lookups to settle');

    const initial = await page.eval(stateExpr);
    for (const handle of ['bob', 'dave', 'erin', 'frank', 'grace', 'helen', 'me']) {
      assert.equal(initial[handle].visible, true, handle + ' should stay visible: ' + JSON.stringify(initial[handle]));
    }
    pass('passive GraphQL relations hide alice; followed bob/dave/erin/frank/self stay visible');
    pass('test rule leaves pure-Chinese tweets with a link (grace) or media (helen) visible');
    pass('active UserByScreenName lookup hides carol and keeps followed dave visible');

    assert.ok(lookupLog.includes('carol'), 'carol lookup happened');
    assert.ok(lookupLog.includes('dave'), 'dave lookup happened');
    assert.ok(!lookupLog.includes('grace'), 'grace has a link and should not trigger a lookup');
    assert.ok(!lookupLog.includes('helen'), 'helen has media and should not trigger a lookup');
    const unexpected = lookupLog.filter((h) => ['alice', 'bob', 'erin', 'frank'].includes(h));
    if (unexpected.length > 0) console.log('  note: extra lookups for passively-known authors (timing):', unexpected.join(', '));
    else pass('passively-known authors and link/media-excluded tweets did not trigger active lookups');

    assert.ok(stats, 'got stats from content script');
    assert.equal(stats.matched, 2);
    assert.equal(stats.applied, 2);
    pass('popup stats message reports 2 blocked tweets');

    // Optional: real action popup opened from the service worker while the
    // x.com tab is active. Headless Chrome may not expose popup targets; when
    // it does, verify the live stats UI.
    try {
      await browser.send('Target.activateTarget', { targetId: fixtureTab.targetId });
      await sleep(150);
      const opened = await sw.eval(`chrome.action.openPopup().then(() => 'ok').catch((e) => 'ERR:' + (e && e.message))`);
      const popupInfo = await waitFor(async () => {
        const list = await listTargets();
        return list.find((t) => t.url.includes(EXT_ID) && t.url.includes('/src/popup.html')) || null;
      }, 2500, 'action popup target').catch(() => null);
      if (popupInfo) {
        const realPopup = await CDP.connect(popupInfo.webSocketDebuggerUrl);
        pages.push(realPopup);
        await waitFor(() => realPopup.eval(`document.getElementById('blockedCount').textContent === '2'`), 6000, 'popup live stats');
        const live = await realPopup.eval(`(() => ({ label: document.getElementById('blockedLabel').textContent, rules: document.querySelectorAll('#popupRules .popup-rule').length, revealDisabled: document.getElementById('revealToggle').disabled }))()`);
        assert.equal(live.revealDisabled, false);
        assert.equal(live.rules, 1);
        assert.match(live.label, /blocked on this page/);
        await realPopup.eval(`(() => { const cb = document.getElementById('revealToggle'); cb.checked = true; cb.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        await waitFor(async () => (await page.eval(stateExpr)).alice.visible, 4000, 'popup reveal toggle');
        await realPopup.eval(`(() => { const cb = document.getElementById('revealToggle'); cb.checked = false; cb.dispatchEvent(new Event('change', { bubbles: true })); })()`);
        await waitFor(async () => (await page.eval(stateExpr)).alice.hidden, 4000, 'popup reveal toggle off');
        pass('real action popup shows live stats and its reveal toggle controls the page');
        await closeTarget(popupInfo.id);
      } else {
        console.log('  note: headless Chrome did not expose an action popup target; skipped real-popup UI check (' + opened + ')');
      }
    } catch (err) {
      console.log('  note: real action popup check skipped:', err.message);
    }

    // Reveal all toggle
    const revealedStats = await contentRequest(options, { type: 'feed-sieve:set-reveal', reveal: true });
    assert.equal(revealedStats.revealAll, true);
    const revealedState = await page.eval(stateExpr);
    for (const handle of Object.keys(revealedState)) {
      assert.equal(revealedState[handle].visible, true, handle + ' should be visible in reveal mode');
    }
    for (const handle of ['alice', 'carol']) {
      assert.equal(revealedState[handle].revealedTag, true, handle + ' should carry the revealed tag');
      assert.equal(revealedState[handle].state, 'revealed');
      assert.match(revealedState[handle].tag, /^Blocked by Feed Sieve X/);
      assert.match(revealedState[handle].tag, /E2E pure Chinese rule/);
      assert.equal(revealedState[handle].rule, 'e2e-pure-chinese');
    }

    // Simulate React rewriting className (a common cause of labels dropping
    // while scrolling X's virtualized timeline). The attribute-driven CSS must
    // keep the tag visible even after the class is wiped.
    const tagBeforeWipe = await page.eval(
      `getComputedStyle(document.querySelector('article[data-e2e-handle="alice"]'), '::before').content`
    );
    assert.match(tagBeforeWipe, /Blocked by Feed Sieve X/);
    await page.eval(`(() => {
      const a = document.querySelector('article[data-e2e-handle="alice"]');
      a.className = 'react-rewritten-class';
    })()`);
    const afterClassWipe = await page.eval(`(() => {
      const a = document.querySelector('article[data-e2e-handle="alice"]');
      const cs = getComputedStyle(a);
      const before = getComputedStyle(a, '::before');
      return {
        className: a.className,
        state: a.getAttribute('data-feed-sieve-state'),
        content: before.content,
        position: before.position,
        paddingTop: cs.paddingTop
      };
    })()`);
    assert.equal(afterClassWipe.className, 'react-rewritten-class');
    assert.equal(afterClassWipe.state, 'revealed');
    assert.match(afterClassWipe.content, /Blocked by Feed Sieve X/);
    assert.equal(afterClassWipe.position, 'absolute');
    assert.equal(afterClassWipe.paddingTop, '0px');

    // Even if the state attribute itself is stripped, the observer restores it.
    await page.eval(`document.querySelector('article[data-e2e-handle="alice"]').removeAttribute('data-feed-sieve-state')`);
    await waitFor(async () => (await page.eval(stateExpr)).alice.state === 'revealed', 4000, 'state attribute restored after wipe');
    pass('overlay reveal tag survives React className rewrites without changing layout');
    for (const handle of ['bob', 'dave', 'grace']) {
      assert.equal(revealedState[handle].revealedTag, false, handle + ' was not blocked and must not be tagged');
      assert.equal(revealedState[handle].tag, '');
    }
    const restoredStats = await contentRequest(options, { type: 'feed-sieve:set-reveal', reveal: false });
    assert.equal(restoredStats.revealAll, false);
    const restoredState = await page.eval(stateExpr);
    assert.equal(restoredState.alice.hidden, true);
    assert.equal(restoredState.carol.hidden, true);
    assert.equal(restoredState.alice.revealedTag, false);
    assert.equal(restoredState.alice.tag, '');
    assert.equal(restoredState.alice.state, 'hidden');
    pass('reveal-all shows a blocked/reason tag on matches, and turning it off restores blocking');

    // Live relation updates from a new GraphQL response (flip alice/bob).
    await page.eval(`fetch('/i/api/graphql/fake/Flip?variables=%7B%7D&features=%7B%7D').then(r => r.json())`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.alice.visible && st.bob.hidden;
    }, 4000, 'flipped relations');
    pass('live passive relation update unblocks alice and blocks bob');
    await page.eval(`fetch('/i/api/graphql/fake/HomeTimeline?variables=%7B%7D&features=%7B%7D').then(r => r.json())`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.alice.hidden && st.bob.visible;
    }, 4000, 'restored relations');

    // Collapse rule + click-to-reveal.
    await options.eval(`(async () => {
      const cur = await chrome.storage.local.get('feedSieve.rules.v1');
      const rules = cur['feedSieve.rules.v1'];
      const collapse = {
        id: 'e2e-collapse',
        name: 'Collapse weather tweets',
        description: '',
        enabled: true,
        match: 'all',
        conditions: [{ type: 'fact', field: 'text', op: 'contains', value: '今天天气', caseSensitive: false }],
        action: { type: 'collapse', label: 'Collapsed for test — click to show' }
      };
      await chrome.storage.local.set({ 'feedSieve.rules.v1': [collapse, ...rules] });
    })()`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.alice.collapsed;
    }, 5000, 'alice collapsed by keyword rule');
    const label = await page.eval(`document.querySelector('article[data-e2e-handle="alice"]').getAttribute('data-feed-sieve-label')`);
    assert.match(label, /Collapsed for test/);
    await page.eval(`document.querySelector('article[data-e2e-handle="alice"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
    await waitFor(async () => (await page.eval(stateExpr)).alice.visible, 3000, 'click-to-reveal collapsed tweet');
    const clicked = await page.eval(stateExpr);
    assert.equal(clicked.alice.revealedTag, true);
    assert.equal(clicked.alice.state, 'revealed');
    assert.match(clicked.alice.tag, /Blocked by Feed Sieve X/);
    assert.match(clicked.alice.tag, /Collapse weather tweets/);
    pass('collapse action renders placeholder attr and click reveals that tweet with a blocked/reason tag');

    // Replacing the article node (as hover/scroll virtualization can do) must
    // keep an individually revealed tweet revealed, tagged, and shown.
    await page.eval(`(() => {
      const old = document.querySelector('article[data-e2e-handle="alice"]');
      const clone = old.cloneNode(true);
      clone.className = 'react-replaced-node';
      clone.removeAttribute('data-feed-sieve-state');
      clone.removeAttribute('data-feed-sieve-tag');
      clone.removeAttribute('data-feed-sieve-rule');
      old.replaceWith(clone);
    })()`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.alice && st.alice.state === 'revealed' && st.alice.visible && /Collapse weather tweets/.test(st.alice.tag);
    }, 4000, 'individual reveal to survive article node replacement');
    pass('individual click-to-reveal survives article node replacement (hover/scroll virtualization)');

    // Restore the test rule before the AI phase.
    await options.eval(`(async () => {
      const cur = await chrome.storage.local.get('feedSieve.rules.v1');
      const rules = cur['feedSieve.rules.v1'].filter((r) => r.id !== 'e2e-collapse');
      await chrome.storage.local.set({ 'feedSieve.rules.v1': rules });
    })()`);
    await sleep(250);

    /* --------------------------------------------------------------- AI phase */

    if (bridgeAvailable) {
      await options.eval(`(async () => {
        const ai = {
          id: 'e2e-ai',
          name: 'AI crypto filter',
          description: '',
          enabled: true,
          match: 'all',
          conditions: [{
            type: 'classifier',
            provider: 'apple-fm',
            instruction: 'Does this post promote cryptocurrency or ask people to buy an asset?',
            target: 'fullText',
            expect: true
          }],
          action: { type: 'hide', label: '' }
        };
        await chrome.storage.local.set({ 'feedSieve.rules.v1': [ai] });
        await chrome.storage.local.set({ 'feedSieve.settings.v1': { enabled: true, followLookupsEnabled: true, unknownFollowBehavior: 'show' } });
      })()`);

      await navigate(page, `https://x.com:${port}/ai-fixture.html`);
      await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 2`), 8000, 'AI fixture tweets');
      await waitFor(async () => {
        const st = await page.eval(stateExpr);
        return st.crypto_promo && st.crypto_promo.hidden && st.weather_fan && st.weather_fan.visible;
      }, 25000, 'AI classifier blocking');
      pass('AI classifier rule blocks the crypto tweet and keeps the weather tweet, end-to-end via Apple FM');

      const aiStats = await waitFor(async () => {
        const st = await contentRequest(options, { type: 'feed-sieve:stats' });
        return st && st.pendingClassifier === 0 ? st : null;
      }, 12000, 'AI classifications to finish');
      assert.equal(aiStats.matched, 1);
      assert.equal(aiStats.providers.find((p) => p.id === 'apple-fm').state, 'available');
      pass('AI stats report provider available and no classifications left pending');
    }

    /* ---------------------------------------------------------- keyword phrase */

    await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': FeedSieveShared.cloneDefaultRules().slice(0, 2) })`);
    await navigate(page, `https://x.com:${port}/keyword-fixture.html`);
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 4`), 8000, 'keyword fixture tweets');
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.spammer && st.spammer.collapsed &&
        st.spammer2 && st.spammer2.collapsed &&
        st.spammer3 && st.spammer3.collapsed &&
        st.spammer4 && st.spammer4.collapsed;
    }, 5000, 'spam phrase tweets collapsed');
    const spamLabel = await page.eval(`document.querySelector('article[data-e2e-handle="spammer"]').getAttribute('data-feed-sieve-label')`);
    assert.equal(spamLabel, 'Blocked: spam phrase — click to show');
    await page.eval(`document.querySelector('article[data-e2e-handle="spammer"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.spammer && st.spammer.state === 'revealed' && st.spammer.visible;
    }, 4000, 'spam phrase tweet revealed');
    const revealedSpam = await page.eval(stateExpr);
    assert.match(revealedSpam.spammer.tag, /Blocked by Feed Sieve X/);
    assert.match(revealedSpam.spammer.tag, /Mute spam phrase/);
    await page.eval(`document.querySelector('article[data-e2e-handle="spammer2"]').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))`);
    await waitFor(async () => {
      const st = await page.eval(stateExpr);
      return st.spammer2 && st.spammer2.state === 'revealed' && st.spammer2.visible;
    }, 4000, 'second spam phrase tweet revealed');
    const revealedSpam2 = await page.eval(stateExpr);
    assert.match(revealedSpam2.spammer2.tag, /Blocked by Feed Sieve X/);
    assert.match(revealedSpam2.spammer2.tag, /Mute spam phrase/);
    pass('built-in spam phrase rules match normalized keywords, prefix, pronoun variants, and short-length spam');

    /* -------------------------------------------------------------- AI spam */

    if (bridgeAvailable) {
      const aiSpamInstruction =
        'Is this post spam, adult-service solicitation, or a crude attention-seeking pickup line rather than a normal reply? Treat posts containing or consisting of \"我福不黑，不信你看\" or \"比我好看的没我骚，比我骚的没我好看\" (including shortened or punctuation variants) as matching.';
      await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': [{
        id: 'e2e-ai-spam',
        name: 'AI spam filter',
        description: '',
        enabled: true,
        match: 'all',
        conditions: [{
          type: 'classifier',
          provider: 'apple-fm',
          instruction: ${JSON.stringify(aiSpamInstruction)},
          target: 'fullText',
          expect: true
        }],
        action: { type: 'hide', label: '' }
      }] })`);
      await navigate(page, `https://x.com:${port}/ai-spam-fixture.html`);
      await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 3`), 8000, 'AI spam fixture tweets');
      await waitFor(async () => {
        const st = await page.eval(stateExpr);
        return st.spammer && st.spammer.hidden && st.spammer2 && st.spammer2.hidden && st.normal && st.normal.visible;
      }, 30000, 'AI classifier to catch both spam phrases');
      await waitFor(async () => {
        const st = await contentRequest(options, { type: 'feed-sieve:stats' });
        return st && st.pendingClassifier === 0 ? st : null;
      }, 12000, 'AI spam classifications to finish');
      const aiSpamStats = await contentRequest(options, { type: 'feed-sieve:stats' });
      assert.equal(aiSpamStats.matched, 2);
      assert.equal(aiSpamStats.providers.find((p) => p.id === 'apple-fm').state, 'available');
      pass('AI classifier catches both documented spam phrases (incl. a variant) and leaves a normal tweet visible');
    }

    /* ---------------------------------------------------- AI summary replies */

    if (bridgeAvailable) {
      await options.eval(`chrome.storage.local.set({ 'feedSieve.rules.v1': FeedSieveShared.cloneDefaultRules().filter((r) => r.id === 'builtin-ai-summary-bot') })`);
      await navigate(page, `https://x.com:${port}/summary-fixture.html`);
      await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 5`), 8000, 'summary fixture tweets');
      await waitFor(async () => {
        const st = await page.eval(stateExpr);
        return st.summary_reply && st.summary_reply.hidden &&
          st.normal_reply && st.normal_reply.visible &&
          st.summary_nonreply && st.summary_nonreply.visible &&
          st.answer_reply && st.answer_reply.visible &&
          st.one_word_reply && st.one_word_reply.visible;
      }, 30000, 'summary reply blocked; normal reply, answer reply, one-word answer and non-reply summary kept');
      await waitFor(async () => {
        const st = await contentRequest(options, { type: 'feed-sieve:stats' });
        return st && st.pendingClassifier === 0 ? st : null;
      }, 12000, 'summary classifications to finish');
      const summaryStats = await contentRequest(options, { type: 'feed-sieve:stats' });
      assert.equal(summaryStats.matched, 1);
      pass('AI summary-bot rule blocks a summary reply but keeps direct answers (including a single word), normal reply, and non-reply summary');
    }

    /* ---------------------------------------------------- block + Apple FM learn */

    await navigate(page, `https://x.com:${port}/feedback-fixture.html`);
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 3`), 8000, 'feedback fixture tweets');
    await waitFor(() => page.eval(`document.querySelectorAll('[data-feed-sieve-block]').length === 3`), 6000, 'block buttons injected');
    // Synthetic clicks and page-injected fake buttons must not mutate extension storage.
    await page.eval(`(() => {
      const real = document.querySelector('[data-feed-sieve-block]');
      if (real) real.click();
      const fake = document.createElement('button');
      fake.setAttribute('data-feed-sieve-block', '1');
      fake.setAttribute('data-block-key', 'id:6001');
      fake.textContent = 'fake';
      document.body.appendChild(fake);
      fake.click();
      fake.remove();
    })()`);
    await sleep(250);
    const afterSynthetic = await options.eval(`(async () => (await chrome.storage.local.get('feedSieve.blockedPosts.v1'))['feedSieve.blockedPosts.v1'])()`);
    assert.ok(!afterSynthetic || !Array.isArray(afterSynthetic.items) || afterSynthetic.items.length === 0);

    for (let i = 0; i < 3; i += 1) {
      if (i > 0) {
        await navigate(page, `https://x.com:${port}/feedback-fixture.html`);
        await waitFor(() => page.eval(`document.querySelectorAll('article[data-testid="tweet"]').length === 3`), 8000, 'feedback fixture tweets reloaded');
        await waitFor(() => page.eval(`document.querySelectorAll('[data-feed-sieve-block]').length === 3`), 6000, 'block buttons reinjected');
      }
      await clickTrusted(page, '[data-feed-sieve-block]', 0);
      await waitFor(async () => {
        const stored = await options.eval(`(async () => (await chrome.storage.local.get('feedSieve.blockedPosts.v1'))['feedSieve.blockedPosts.v1'])()`);
        return stored && Array.isArray(stored.items) && stored.items.length === i + 1;
      }, 5000, 'blocked post persisted via trusted click ' + (i + 1));
    }

    const blockedStored = await options.eval(`(async () => (await chrome.storage.local.get('feedSieve.blockedPosts.v1'))['feedSieve.blockedPosts.v1'])()`);
    assert.equal(blockedStored.items.length, 3);
    assert.match(blockedStored.items.map((item) => item.text).join(' '), /Summary:/);
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-feed-sieve-state="collapsed"]').length === 3`), 5000, 'blocked posts collapsed');
    const blockInfo = await page.eval(`[...document.querySelectorAll('[data-feed-sieve-block]')].map((b) => ({
      active: b.classList.contains('is-active'),
      pressed: b.getAttribute('aria-pressed'),
      hasKey: b.hasAttribute('data-block-key')
    }))`);
    assert.equal(blockInfo.length, 3);
    assert.ok(blockInfo.every((item) => item.active && item.pressed === 'true' && !item.hasKey));
    await waitFor(() => options.eval(`document.querySelectorAll('#blockedList .blocked-item').length === 3`), 5000, 'options blocked list shows all 3 posts');
    const blockedListText = await options.eval(`document.querySelector('#blockedList').textContent`);
    assert.match(blockedListText, /Summary:/);
    assert.match(blockedListText, /TL;DR:/);
    assert.match(blockedListText, /smartphone/);
    pass('trusted block clicks persist examples, synthetic clicks are ignored, and the options list shows every blocked post');

    // Master switch off hides block buttons and releases manual blocks.
    await options.eval(`chrome.storage.local.set({ 'feedSieve.settings.v1': { enabled: false, followLookupsEnabled: true, unknownFollowBehavior: 'show' } })`);
    await waitFor(() => page.eval(`document.querySelectorAll('[data-feed-sieve-block]').length === 0`), 5000, 'block buttons hidden when extension is off');
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-feed-sieve-state="collapsed"]').length === 0`), 5000, 'manual blocks released when extension is off');
    await options.eval(`chrome.storage.local.set({ 'feedSieve.settings.v1': { enabled: true, followLookupsEnabled: true, unknownFollowBehavior: 'show' } })`);
    await waitFor(() => page.eval(`document.querySelectorAll('[data-feed-sieve-block]').length === 3`), 5000, 'block buttons restored when extension is on');
    pass('turning Feed Sieve X off hides block buttons and releases manual blocks');

    if (bridgeAvailable) {
      await waitFor(() => options.eval(`document.getElementById('btnLearnRule') && !document.getElementById('btnLearnRule').disabled`), 8000, 'learn button enabled');
      await waitFor(() => options.eval(`document.getElementById('blockedCount').textContent.includes('3')`), 5000, 'options blocked count updated');
      const beforeIds = await options.eval(`(async () => ((await chrome.storage.local.get('feedSieve.rules.v1'))['feedSieve.rules.v1'] || []).map((r) => r.id))()`);
      await options.eval(`(() => {
        document.getElementById('learnPrompt').value = 'Focus on short summary posts';
        document.getElementById('btnLearnRule').click();
      })()`);
      const optionUi = await waitFor(async () => {
        const state = await options.eval(`(() => {
          const items = [...document.querySelectorAll('#learnOptions .learn-option')];
          return {
            count: items.length,
            names: items.map((item) => (item.querySelector('.learn-option-name') || {}).textContent || ''),
            badges: items.map((item) => (item.querySelector('.learn-option-badge') || {}).textContent || ''),
            instructions: items.map((item) => (item.querySelector('.learn-option-instruction') || {}).textContent || ''),
            status: document.getElementById('learnStatus').textContent
          };
        })()`);
        return state.count > 0 && /suggested \d+ rule option/i.test(state.status) ? state : null;
      }, 120000, 'Apple FM to suggest rule options');
      assert.ok(optionUi.count >= 1 && optionUi.count <= 3, 'expected 1-3 rule options, got ' + optionUi.count);
      assert.ok(optionUi.names.every((name) => name.length > 0), 'every option has a rule name');
      assert.ok(optionUi.badges.every((badge) => /\d+\/3 blocked/.test(badge)), 'every option shows test counts');
      assert.ok(optionUi.instructions.every((text) => text.length > 0), 'every option shows its classifier question');
      const afterSuggestIds = await options.eval(`(async () => ((await chrome.storage.local.get('feedSieve.rules.v1'))['feedSieve.rules.v1'] || []).map((r) => r.id))()`);
      assert.deepEqual(afterSuggestIds, beforeIds, 'suggested options must not be added until the user selects them');

      const selectCount = Math.min(optionUi.count, 2);
      await options.eval(`(() => {
        const boxes = [...document.querySelectorAll('#learnOptions input[data-learn-option]')];
        boxes.forEach((box, index) => {
          box.checked = index < ${selectCount};
          box.dispatchEvent(new Event('change', { bubbles: true }));
        });
      })()`);
      const addLabel = await options.eval(`document.getElementById('btnAddLearnSelected').textContent`);
      if (selectCount > 1) assert.match(addLabel, new RegExp('Add ' + selectCount + ' selected'));
      else assert.match(addLabel, /Add selected/);
      await options.eval(`document.getElementById('btnAddLearnSelected').click()`);
      const learned = await waitFor(async () => {
        const state = await options.eval(`(async () => {
          const rules = (await chrome.storage.local.get('feedSieve.rules.v1'))['feedSieve.rules.v1'] || [];
          const before = ${JSON.stringify(beforeIds)};
          const newRules = rules.filter((r) => !before.includes(r.id) && (r.conditions || []).some((c) => c.type === 'classifier' && c.provider === 'apple-fm'));
          return {
            newRules,
            status: document.getElementById('learnStatus').textContent,
            optionsHidden: document.getElementById('learnOptions').hidden
          };
        })()`);
        return state.newRules.length === selectCount && /^Added /.test(state.status) ? state : null;
      }, 10000, 'selected rule options to be added');
      assert.equal(learned.newRules.length, selectCount);
      assert.ok(learned.newRules.every((rule) => (rule.conditions || [])[0].provider === 'apple-fm'));
      assert.equal(learned.optionsHidden, true);
      assert.match(learned.status, new RegExp('^Added ' + selectCount + ' rule'));
      pass('Apple FM suggests multiple rule options from blocked posts and adds only the selected ones');
    }

    // Removing/clearing blocked examples should immediately unblock existing tweets.
    await options.eval(`document.querySelector('#blockedList .blocked-item-remove').click()`);
    await waitFor(() => options.eval(`document.querySelectorAll('#blockedList .blocked-item').length === 2`), 5000, 'blocked list after individual removal');
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-feed-sieve-state="collapsed"]').length === 2`), 5000, 'tweet unblocked after example removal');
    await options.eval(`(() => { window.confirm = () => true; document.getElementById('btnClearBlocked').click(); })()`);
    await waitFor(() => options.eval(`document.querySelectorAll('#blockedList .blocked-item').length === 0`), 5000, 'blocked list after clear');
    await waitFor(() => page.eval(`document.querySelectorAll('article[data-feed-sieve-state="collapsed"]').length === 0`), 5000, 'tweets unblocked after clear');
    pass('removing or clearing blocked examples immediately unblocks tweets across tabs');

    /* -------------------------------------- x-web DOM + GraphQL + badge checks */

    // Replace feed with X's new x-web DOM (ZERO data-testid attributes):
    //   1) Timeline post matching spam keyword inside [role="article"][data-navigation-stop][data-href]
    //   2) Focal post with nested reply <form><div data-composer="v1"> and nested quote inside [data-slot="embedded-tweet-frame"]
    //   3) Promoted x-web post with svg[data-icon="icon-promoted-square-fill"]
    //   4) Stripped future-DOM post (no data-testid, no x-web text classes) enriched via x-web GraphQL reply_to_results + full_text
    await options.eval(`chrome.storage.local.set({
      'feedSieve.settings.v1': { enabled: true, followLookupsEnabled: false, unknownFollowBehavior: 'show' },
      'feedSieve.rules.v1': [
        {
          id: 'r-xweb-spam',
          name: 'X-Web Spam',
          enabled: true,
          match: 'all',
          conditions: [{ id: 'c1', type: 'fact', field: 'text', op: 'contains_normalized', value: 'xwebspam' }],
          action: { type: 'hide', label: '' }
        },
        {
          id: 'r-xweb-promoted',
          name: 'X-Web Promoted',
          enabled: true,
          match: 'all',
          conditions: [{ id: 'c2', type: 'fact', field: 'isPromoted', op: 'is_true' }],
          action: { type: 'hide', label: '' }
        },
        {
          id: 'r-xweb-gql-fallback',
          name: 'X-Web GQL Fallback',
          enabled: true,
          match: 'all',
          conditions: [
            { id: 'c3', type: 'fact', field: 'isReply', op: 'is_true' },
            { id: 'c4', type: 'fact', field: 'text', op: 'contains', value: 'graphql-recovered-token' }
          ],
          action: { type: 'collapse', label: 'Blocked via GraphQL fallback' }
        }
      ]
    })`);

    await page.eval(`(() => {
      const feed = document.getElementById('timeline');
      feed.innerHTML = \`
        <div id="xweb-wrap-spam" role="article" tabindex="0" data-navigation-stop="" data-href="/xweb_spammer/status/990001"
             aria-labelledby="xw1-promoted xw1-social xw1-author xw1-time xw1-text xw1-counts">
          <article id="xweb-art-spam" class="flex flex-col gap-1" role="none">
            <div data-post-avatar="true"><img alt="@xweb_spammer" src=""></div>
            <div class="x-middot-group">
              <div id="xw1-author"><a href="/xweb_spammer"><div dir="auto">Spammer</div></a><a href="/xweb_spammer"><span>@xweb_spammer</span></a>
                <svg aria-label="Verified account"><use href="#icon-verified-premium-color"></use></svg>
              </div>
              <a id="xw1-time" href="/xweb_spammer/status/990001">1m</a>
            </div>
            <div class="whitespace-pre-wrap letterforms-chirp" dir="auto" lang="en"><span id="xw1-text">Check out X-Web Spam!</span></div>
            <div id="xw1-counts" role="group">
              <div data-engagement-action="reply"><button type="button"><svg><use href="#icon-reply"></use></svg></button></div>
              <div data-engagement-action="retweet"><button type="button"><svg><use href="#icon-repost"></use></svg></button></div>
              <div data-engagement-action="like"><button type="button"><svg><use href="#icon-heart"></use></svg></button></div>
              <button data-engagement-action="share" type="button"><svg><use href="#icon-share-ios"></use></svg></button>
            </div>
          </article>
        </div>

        <article id="xweb-art-focal" class="flex flex-col gap-1">
          <div data-post-avatar="true"><img alt="@focal_author" src=""></div>
          <div data-anchor-to-hovered-child="">
            <a href="/focal_author"><div dir="auto">Focal Author</div></a>
            <a href="/focal_author"><span>@focal_author</span></a>
          </div>
          <div class="whitespace-pre-wrap letterforms-chirp" dir="auto" lang="en"><span>Normal focal post</span></div>
          <div data-slot="embedded-tweet-frame" role="link" data-href="/quoted_user/status/990009">
            <article id="xweb-art-nested-quote" role="none">
              <div class="x-middot-group"><a href="/quoted_user"><span>@quoted_user</span></a></div>
              <div class="whitespace-pre-wrap" dir="auto" lang="en">Quoted inner xwebspam text should not hide focal</div>
            </article>
          </div>
          <a href="/focal_author/status/990002">10:00 AM</a>
          <div role="group">
            <div data-engagement-action="reply"><button type="button"><svg><use href="#icon-reply"></use></svg></button></div>
            <div data-engagement-action="retweet"><button type="button"><svg><use href="#icon-repost"></use></svg></button></div>
            <div data-engagement-action="like"><button type="button"><svg><use href="#icon-heart"></use></svg></button></div>
            <button data-engagement-action="share" type="button"><svg><use href="#icon-share-ios"></use></svg></button>
          </div>
          <form><div data-composer="v1"><a href="/viewer_me"><span>@viewer_me</span></a><div class="whitespace-pre-wrap" dir="auto">xwebspam composer draft</div></div></form>
        </article>

        <div id="xweb-wrap-ad" role="article" data-navigation-stop="" data-href="/brand_ad/status/990003">
          <article id="xweb-art-ad" role="none">
            <div class="x-middot-group"><a href="/brand_ad"><span>@brand_ad</span></a></div>
            <svg data-icon="icon-promoted-square-fill"></svg>
            <div class="whitespace-pre-wrap" dir="auto" lang="en">Buy our shiny widget</div>
            <div role="group">
              <button type="button"><svg><use href="#icon-reply"></use></svg></button>
              <button type="button"><svg><use href="#icon-repost"></use></svg></button>
              <button type="button"><svg><use href="#icon-heart"></use></svg></button>
              <button type="button"><svg><use href="#icon-share-ios"></use></svg></button>
            </div>
          </article>
        </div>

        <div id="xweb-wrap-fallback" data-href="/stripped_user/status/990004">
          <article id="xweb-art-fallback">
            <a href="/stripped_user/status/990004">Now</a>
            <div role="group"><button type="button">R</button><button type="button">T</button><button type="button">L</button><button type="button">S</button></div>
          </article>
        </div>
      \`;
      // Simulate an x-web GraphQL response delivering reply_to_results + full_text for stripped post 990004
      window.postMessage({
        source: 'feed-sieve',
        type: 'tweets',
        tweets: {
          '990004': {
            text: 'This is a graphql-recovered-token reply',
            replyToId: '990002',
            authorHandle: 'stripped_user'
          }
        }
      }, location.origin);
    })()`);

    await waitFor(() => page.eval(`
      document.getElementById('xweb-art-spam').getAttribute('data-feed-sieve-state') === 'hidden' &&
      getComputedStyle(document.getElementById('xweb-wrap-spam')).display === 'none' &&
      document.getElementById('xweb-art-ad').getAttribute('data-feed-sieve-state') === 'hidden' &&
      document.getElementById('xweb-art-fallback').getAttribute('data-feed-sieve-state') === 'collapsed' &&
      !document.getElementById('xweb-art-focal').getAttribute('data-feed-sieve-state') &&
      !document.getElementById('xweb-art-nested-quote').getAttribute('data-feed-sieve-state')
    `), 8000, 'x-web DOM extraction, wrapper hiding, quote/composer isolation, and GraphQL fallback');

    const xwebCheck = await page.eval(`(() => ({
      testIdsOnFeed: document.getElementById('timeline').querySelectorAll('[data-testid]').length,
      blockButtons: document.getElementById('timeline').querySelectorAll('[data-feed-sieve-block]').length,
      focalButtonInGroup: !!document.querySelector('#xweb-art-focal [role="group"] [data-feed-sieve-block]'),
      nestedHasButton: !!document.querySelector('#xweb-art-nested-quote [data-feed-sieve-block]')
    }))()`);
    assert.equal(xwebCheck.testIdsOnFeed, 0, 'x-web fixture uses zero data-testid attributes');
    assert.equal(xwebCheck.blockButtons, 4, 'block buttons injected on all 4 top-level x-web tweets');
    assert.equal(xwebCheck.focalButtonInGroup, true, 'block button placed inside x-web engagement action bar');
    assert.equal(xwebCheck.nestedHasButton, false, 'nested quote article does not receive a top-level block button');
    pass('new x-web DOM (no data-testid), quote/composer isolation, wrapper hiding, and GraphQL fallback all work');

    // Verify Chrome toolbar icon badge shows blocked/pending numbers for the X tab.
    const xTabId = await sw.eval(`(async () => {
      const tabs = await chrome.tabs.query({});
      for (const tab of tabs) {
        if (typeof tab.id !== 'number') continue;
        try {
          const stats = await chrome.tabs.sendMessage(tab.id, { type: 'feed-sieve:stats' });
          if (stats && typeof stats.total === 'number') return tab.id;
        } catch {}
      }
      return null;
    })()`);
    assert.ok(typeof xTabId === 'number', 'found x.com tab id for badge verification');

    const badgeBlocked = await waitFor(async () => {
      const b = await sw.eval(`(async () => ({
        text: await chrome.action.getBadgeText({ tabId: ${xTabId} }),
        title: await chrome.action.getTitle({ tabId: ${xTabId} })
      }))()`);
      return b.text === '3/0' ? b : null;
    }, 6000, 'action badge showing 3/0 (3 blocked, 0 pending)');
    assert.equal(badgeBlocked.text, '3/0');
    assert.match(badgeBlocked.title, /3 blocked, 0 pending/);

    // Verify pending count appears on badge when an unknown-author follow lookup is waiting.
    await options.eval(`chrome.storage.local.set({
      'feedSieve.settings.v1': { enabled: true, followLookupsEnabled: true, unknownFollowBehavior: 'show' },
      'feedSieve.rules.v1': [
        {
          id: 'r-xweb-spam',
          name: 'X-Web Spam',
          enabled: true,
          match: 'all',
          conditions: [{ id: 'c1', type: 'fact', field: 'text', op: 'contains_normalized', value: 'xwebspam' }],
          action: { type: 'hide', label: '' }
        },
        {
          id: 'r-xweb-follow-wait',
          name: 'Needs follow',
          enabled: true,
          match: 'all',
          conditions: [
            { id: 'c5', type: 'fact', field: 'authorFollowed', op: 'is_false' },
            { id: 'c6', type: 'fact', field: 'text', op: 'contains', value: 'Normal focal post' }
          ],
          action: { type: 'hide', label: '' }
        }
      ]
    })`);
    const badgePending = await waitFor(async () => {
      const b = await sw.eval(`(async () => ({
        text: await chrome.action.getBadgeText({ tabId: ${xTabId} }),
        title: await chrome.action.getTitle({ tabId: ${xTabId} })
      }))()`);
      return b.text === '1/1' ? b : null;
    }, 6000, 'action badge showing 1/1 (1 blocked, 1 pending)', 50);
    assert.equal(badgePending.text, '1/1');
    assert.match(badgePending.title, /1 blocked, 1 pending/);

    const badgeSettled = await waitFor(async () => {
      const b = await sw.eval(`(async () => ({
        text: await chrome.action.getBadgeText({ tabId: ${xTabId} }),
        title: await chrome.action.getTitle({ tabId: ${xTabId} })
      }))()`);
      return b.text === '2/0' ? b : null;
    }, 8000, 'action badge transitioning from 1/1 to 2/0 once lookup finishes');
    assert.equal(badgeSettled.text, '2/0');
    assert.match(badgeSettled.title, /2 blocked, 0 pending/);

    // Verify badge shows OFF when blocking is turned off.
    await options.eval(`chrome.storage.local.set({ 'feedSieve.settings.v1': { enabled: false, followLookupsEnabled: false, unknownFollowBehavior: 'show' } })`);
    const badgeOff = await waitFor(async () => {
      const b = await sw.eval(`(async () => ({
        text: await chrome.action.getBadgeText({ tabId: ${xTabId} }),
        title: await chrome.action.getTitle({ tabId: ${xTabId} })
      }))()`);
      return b.text === 'OFF' ? b : null;
    }, 6000, 'action badge showing OFF when disabled');
    assert.equal(badgeOff.text, 'OFF');
    assert.match(badgeOff.title, /Off/);
    pass('toolbar icon badge displays blocked/pending counts (3/0, 1/1) and OFF state');

    /* --------------------------------------------------------------- page errors */

    for (const [name, client] of [['options', options], ['popup', popup], ['x.com', page]]) {
      if (client.exceptions.length > 0) {
        fail(name + ' page had uncaught exceptions', new Error(client.exceptions.join(' | ')));
      } else {
        pass(name + ' page had no uncaught exceptions');
      }
    }
    if (sw.exceptions.length > 0) fail('service worker exceptions', new Error(sw.exceptions.join(' | ')));
    else pass('service worker had no uncaught exceptions');

    // Print any console errors for debugging, without failing resource-load noise.
    for (const [name, client] of [['options', options], ['popup', popup], ['x.com', page], ['sw', sw]]) {
      const real = client.consoleErrors.filter((text) => text && !/Failed to load resource/.test(text));
      if (real.length > 0) console.log('  console errors (' + name + '):', real.slice(0, 5));
    }
  } finally {
    cleanup();
  }

  const failed = results.filter((r) => !r.ok);
  console.log('\n' + (results.length - failed.length) + ' passed, ' + failed.length + ' failed');
  if (failed.length > 0) {
    const interesting = stderrLines.join('').split('\n').filter((line) =>
      /feed-sieve|extension|native|manifest|error/i.test(line) && !/CVDisplayLink|sandbox_extension/i.test(line)
    );
    if (interesting.length) console.log('Chrome stderr (filtered):\n' + interesting.slice(-20).join('\n'));
    process.exitCode = 1;
  }
}

run().catch((err) => {
  console.error('E2E FAILED:', err && err.stack || err);
  process.exitCode = 1;
});
