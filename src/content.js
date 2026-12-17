/*
 * Feed Sieve X — content script (isolated world).
 *
 * - Extracts observable facts from every tweet article on x.com / twitter.com.
 * - Evaluates the user's rules (and resolves follow status / AI classifications
 *   asynchronously when a rule needs them).
 * - Hides or collapses matched tweets. Individual collapsed tweets can be
 *   revealed with a click; the popup can reveal everything until reload.
 */
(() => {
  'use strict';

  const S = globalThis.FeedSieveShared;
  if (!S) {
    console.error('[Feed Sieve X] shared.js was not loaded.');
    return;
  }
  const I18N = globalThis.FeedSieveI18N || null;
  const T = (text, params) => (I18N ? I18N.t(text, params) : text);

  const APP = S.APP_SOURCE;
  const KEYS = S.STORAGE_KEYS;

  const RELATION_TTL_MS = 6 * 60 * 60 * 1000;
  const RELATION_CACHE_MAX = 3000;
  const LOOKUP_RETRY_MS = 5 * 60 * 1000;
  const LOOKUP_RATE_LIMIT_RETRY_MS = 2 * 60 * 1000;
  const LOOKUP_AUTH_RETRY_MS = 30 * 60 * 1000;
  const LOOKUP_TIMEOUT_MS = 90000;
  const CLASSIFIER_CACHE_TTL_MS = 14 * 24 * 60 * 60 * 1000;
  const CLASSIFIER_CACHE_MAX = 1500;
  const CLASSIFIER_ERROR_COOLDOWN_MS = 5 * 60 * 1000;
  const CLASSIFIER_STATUS_RECHECK_MS = 2 * 60 * 1000;
  const PROCESS_DEBOUNCE_MS = 70;

  const RESERVED_ROUTES = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose',
    'login', 'logout', 'signup', 'tos', 'privacy', 'about', 'jobs', 'download', 'hashtag',
    'intent', 'share', 'account', 'oauth', 'welcome', 'who_to_follow', 'connect_people',
    'topics', 'trends', 'x', 'help', 'support', 'developer', 'live', 'lists', 'communities',
    'spaces', 'premium', 'verified', 'verified-choose', 'creator', 'bookmarks', 'grok',
    'premium_sign_up', 'jobs', 'explore', 'status'
  ]);

  const CONTENT_SELECTOR = [
    '[data-testid="tweetText"]',
    '[data-testid="quoteTweet"]',
    '[data-testid="socialContext"]',
    '[data-testid="User-Name"]',
    '[data-testid="card.wrapper"]',
    '[data-testid="tweetPhoto"]',
    '[data-testid="videoPlayer"]',
    '[data-testid="icon-verified"]',
    '[data-testid="placementTracking"]',
    '[data-testid="share"]'
  ].join(', ');

  /* ------------------------------------------------------------------ state */

  const state = {
    settings: Object.assign({}, S.DEFAULT_SETTINGS),
    rules: S.cloneDefaultRules(),
    relations: new Map(), // handle -> { following, followedBy, at, source }
    tweets: new Map(), // tweet id -> { text, replyToId } from passive GraphQL
    blockedPosts: new Map(), // tweet key -> { key, text, fullText, ... } blocked by user for Apple FM learning
    blockButtons: new Map(), // button element -> { article, key } created by this script
    lookupPending: new Set(),
    lookupWaiters: new Map(), // requestId -> handle
    lookupRetryAt: new Map(), // handle -> timestamp
    lookupSeq: 1,
    lastLookupError: null,
    classifierCache: new Map(), // key -> { value, at }
    classifierInflight: new Set(),
    classifierErrors: new Map(), // key -> { until, code, message }
    classifierStatus: new Map(), // provider -> { state, checkedAt, code, message }
    lastClassifierError: null,
    revealAll: false,
    ownHandle: null,
    facts: new WeakMap(), // article -> facts (with key)
    articleStates: new WeakMap(), // article -> evaluation summary
    revealed: new Set(), // facts.key values revealed individually by click
    dirty: new Set(),
    recheckAll: true,
    reextractAll: true,
    processTimer: 0,
    currentHref: location.href,
    started: false,
    relationPersistTimer: 0,
    classifierPersistTimer: 0
  };

  /* ------------------------------------------------------------ small utils */

  function safeStorageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (result) => {
          if (chrome.runtime.lastError) resolve({});
          else resolve(result || {});
        });
      } catch {
        resolve({});
      }
    });
  }

  function safeStorageSet(values) {
    try {
      chrome.storage.local.set(values, () => {
        // Reading lastError prevents "unchecked runtime.lastError" noise.
        void chrome.runtime.lastError;
      });
    } catch {
      /* ignore */
    }
  }

  function sendRuntimeMessage(message, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      const limit = timeoutMs || 60000;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, code: 'timeout', message: 'The extension background did not respond.' });
      }, limit);
      const finish = (response) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(response || { ok: false, code: 'no-response', message: 'No response.' });
      };
      try {
        chrome.runtime.sendMessage(message, (response) => {
          try {
            if (chrome.runtime.lastError) {
              finish({
                ok: false,
                code: 'background-error',
                message: chrome.runtime.lastError.message || 'Extension background unavailable.'
              });
              return;
            }
          } catch {
            /* ignore */
          }
          finish(response);
        });
      } catch (err) {
        finish({
          ok: false,
          code: 'background-error',
          message: String((err && err.message) || err)
        });
      }
    });
  }

  /* ------------------------------------------------------------ persistence */

  function persistRelationsSoon() {
    clearTimeout(state.relationPersistTimer);
    state.relationPersistTimer = setTimeout(() => {
      const now = Date.now();
      const entries = [];
      for (const [handle, rel] of state.relations) {
        if (!rel || now - rel.at > RELATION_TTL_MS) continue;
        entries.push([handle, rel.at, rel]);
      }
      entries.sort((a, b) => b[1] - a[1]);
      const out = {};
      for (const [handle, , rel] of entries.slice(0, RELATION_CACHE_MAX)) {
        out[handle] = { following: !!rel.following, at: rel.at, source: rel.source || 'passive' };
        if (typeof rel.followedBy === 'boolean') out[handle].followedBy = rel.followedBy;
      }
      safeStorageSet({ [KEYS.relations]: { version: 1, entries: out } });
    }, 800);
  }

  /**
   * Merges stored relations into memory, keeping the newer entry per handle.
   * Returns true when any follow value changed (caller should re-evaluate).
   */
  function mergeStoredRelations(raw, replace) {
    if (replace) state.relations.clear();
    const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : null;
    if (!entries) return false;
    const now = Date.now();
    let changed = false;
    for (const rawHandle of Object.keys(entries)) {
      const handle = rawHandle.toLowerCase();
      if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) continue;
      const entry = entries[rawHandle];
      if (!entry || typeof entry.following !== 'boolean') continue;
      if (!Number.isFinite(entry.at) || now - entry.at > RELATION_TTL_MS) continue;
      const existing = state.relations.get(handle);
      if (existing && existing.at >= entry.at) continue;
      const rel = {
        following: entry.following,
        at: entry.at,
        source: entry.source || 'cache'
      };
      if (typeof entry.followedBy === 'boolean') rel.followedBy = entry.followedBy;
      const prevFresh = existing && now - existing.at <= RELATION_TTL_MS;
      if (!prevFresh || existing.following !== rel.following) changed = true;
      state.relations.set(handle, rel);
    }
    // Trim to the configured bound (newest first) when merging from storage.
    if (state.relations.size > RELATION_CACHE_MAX) {
      const sorted = Array.from(state.relations.entries()).sort((a, b) => b[1].at - a[1].at);
      state.relations.clear();
      for (const [handle, rel] of sorted.slice(0, RELATION_CACHE_MAX)) state.relations.set(handle, rel);
    }
    return changed;
  }

  function loadStoredRelations(raw) {
    mergeStoredRelations(raw, true);
  }

  function persistClassifierCacheSoon() {
    clearTimeout(state.classifierPersistTimer);
    state.classifierPersistTimer = setTimeout(() => {
      const now = Date.now();
      const entries = [];
      for (const [key, entry] of state.classifierCache) {
        if (!entry || typeof entry.value !== 'boolean') continue;
        if (!Number.isFinite(entry.at) || now - entry.at > CLASSIFIER_CACHE_TTL_MS) continue;
        entries.push([key, entry.at, entry.value]);
      }
      entries.sort((a, b) => b[1] - a[1]);
      const out = {};
      for (const [key, at, value] of entries.slice(0, CLASSIFIER_CACHE_MAX)) {
        out[key] = { value, at };
      }
      safeStorageSet({ [KEYS.classifierCache]: { version: 1, entries: out } });
    }, 1000);
  }

  function loadStoredClassifierCache(raw) {
    state.classifierCache.clear();
    const entries = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : null;
    if (!entries) return;
    const now = Date.now();
    for (const key of Object.keys(entries)) {
      if (state.classifierCache.size >= CLASSIFIER_CACHE_MAX) break;
      const entry = entries[key];
      if (!entry || typeof entry.value !== 'boolean') continue;
      if (!Number.isFinite(entry.at) || now - entry.at > CLASSIFIER_CACHE_TTL_MS) continue;
      state.classifierCache.set(key, { value: entry.value, at: entry.at });
    }
  }

  /* --------------------------------------------------------- DOM extraction */

  function closestArticle(node) {
    if (!node) return null;
    const el = node.nodeType === 1 ? node : node.parentElement;
    return el && el.closest ? el.closest('article[data-testid="tweet"]') : null;
  }

  function ownedByArticle(el, article) {
    return el && el.closest && el.closest('article[data-testid="tweet"]') === article;
  }

  function extractHandleFromElement(el) {
    if (!el) return '';
    const links = el.querySelectorAll('a[href]');
    for (const link of links) {
      const href = (link.getAttribute('href') || '').split(/[?#]/)[0];
      const match = href.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
      if (match) {
        const handle = match[1].toLowerCase();
        if (!RESERVED_ROUTES.has(handle)) return handle;
      }
    }
    const text = el.textContent || '';
    const match = text.match(/@([A-Za-z0-9_]{1,15})\b/);
    if (match) {
      const handle = match[1].toLowerCase();
      if (!RESERVED_ROUTES.has(handle)) return handle;
    }
    return '';
  }

  /** Collects text nodes (and <br> newlines) while ignoring images/svgs/scripts. */
  function extractVisibleText(root) {
    if (!root) return '';
    let out = '';
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (!node) continue;
      if (node.nodeType === 3) {
        out += node.nodeValue || '';
        continue;
      }
      if (node.nodeType !== 1) continue;
      const tag = node.tagName;
      if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'TEMPLATE' || tag === 'SVG' || tag === 'IMG') {
        continue;
      }
      if (tag === 'BUTTON' || tag === 'INPUT' || tag === 'TEXTAREA' || node.getAttribute('role') === 'button') {
        continue;
      }
      const testid = node.getAttribute('data-testid') || '';
      if (testid === 'tweet-text-show-more-link' || testid === 'tweet-text-show-less-link') {
        continue;
      }
      if (tag === 'BR') {
        out += '\n';
        continue;
      }
      const children = node.childNodes;
      for (let i = children.length - 1; i >= 0; i -= 1) stack.push(children[i]);
    }
    return out.replace(/\u00a0/g, ' ').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function extractTweetKey(article, quoteRoot, authorHandle, text, quotedText) {
    try {
      const links = article.querySelectorAll('a[href*="/status/"]');
      for (const link of links) {
        if (quoteRoot && quoteRoot.contains(link)) continue;
        if (!ownedByArticle(link, article)) continue;
        const match = (link.getAttribute('href') || '').match(/\/status\/(\d+)/);
        if (match) return 'id:' + match[1];
      }
    } catch {
      /* ignore */
    }
    return 'sig:' + authorHandle + '|' + S.hashString(text + '\u0000' + quotedText);
  }

  function extractFacts(article) {
    const facts = {
      text: '',
      quotedText: '',
      fullText: '',
      parentText: '',
      threadText: '',
      tweetId: '',
      textLanguage: 'none',
      charCount: 0,
      letterCount: 0,
      hasMedia: false,
      hasLink: false,
      isQuote: false,
      isReply: false,
      isRepost: false,
      isPromoted: false,
      socialContext: '',
      authorHandle: '',
      authorVerified: false,
      key: ''
    };
    if (!article) return facts;

    // Quote container: current X DOM uses [data-testid="quoteTweet"]; older
    // variants nested an <article data-testid="tweet"> inside the main one.
    let quoteRoot = null;
    try {
      const quoteEl = article.querySelector('[data-testid="quoteTweet"]');
      if (quoteEl && ownedByArticle(quoteEl, article)) quoteRoot = quoteEl;
      if (!quoteRoot) {
        const nested = article.querySelector('article[data-testid="tweet"]');
        if (nested) quoteRoot = nested;
      }
    } catch {
      quoteRoot = null;
    }
    const inQuote = (el) => !!(quoteRoot && quoteRoot.contains(el));

    let userNameEls = [];
    let textEls = [];
    try {
      userNameEls = Array.from(article.querySelectorAll('[data-testid="User-Name"]')).filter((el) => ownedByArticle(el, article));
      textEls = Array.from(article.querySelectorAll('[data-testid="tweetText"]')).filter((el) => ownedByArticle(el, article));
    } catch {
      /* ignore */
    }

    const mainUserName = userNameEls.find((el) => !inQuote(el)) || userNameEls[0] || null;
    let mainTextEl = textEls.find((el) => !inQuote(el) && !el.closest('[data-testid="quoteTweet"]')) || null;

    // If no User-Name could be found through the main path, fall back to any
    // User-Name not inside a quote container.
    const authorHandle = extractHandleFromElement(mainUserName);
    const authorVerified = !!(mainUserName && (
      mainUserName.querySelector('[data-testid="icon-verified"]') ||
      Array.from(mainUserName.querySelectorAll('svg[aria-label]')).some((svg) =>
        /verif|认证|認證|認証/i.test(svg.getAttribute('aria-label') || '')
      )
    ));


    let text = mainTextEl ? extractVisibleText(mainTextEl) : '';
    // Some media-only / poll / card tweets have no tweetText. If a text node
    // exists alongside a quote, prefer the first non-quote text element.
    if (!mainTextEl && textEls.length > 0) {
      mainTextEl = textEls.find((el) => !inQuote(el)) || null;
      text = mainTextEl ? extractVisibleText(mainTextEl) : '';
    }

    let quotedText = '';
    let quotedTextEl = null;
    if (quoteRoot) {
      const quoteTextEls = Array.from(quoteRoot.querySelectorAll('[data-testid="tweetText"]'));
      quotedTextEl = quoteTextEls[0] || null;
      quotedText = quotedTextEl ? extractVisibleText(quotedTextEl) : '';
    } else {
      // Fallback for DOM variants without a quoteTweet wrapper: a second
      // tweetText owned by the main article.
      quotedTextEl = textEls.find((el) => el !== mainTextEl && !inQuote(el)) || null;
      quotedText = quotedTextEl ? extractVisibleText(quotedTextEl) : '';
    }

    const isQuote = !!quoteRoot || !!quotedText || userNameEls.length > 1;

    let socialContext = '';
    try {
      const scEl = Array.from(article.querySelectorAll('[data-testid="socialContext"]')).find(
        (el) => ownedByArticle(el, article) && !inQuote(el)
      );
      socialContext = scEl ? extractVisibleText(scEl) : '';
    } catch {
      socialContext = '';
    }
    const isRepost = /(reposted|retweeted|repost\b|retweet\b|转帖|已转帖|转推|轉推|已转推|轉貼|リポスト|리포스트|repostado|reposté|reposte|ripubblicato)/i.test(socialContext);
    const isReply = /(replying to|reply to|回复|回覆|返信|respondiendo|en réponse|antwort auf|rispondendo|respondendo|в ответ|ردًا على|返信先)/i.test(socialContext);

    let isPromoted = false;
    try {
      const placement = article.querySelector('[data-testid="placementTracking"]');
      isPromoted = !!(placement && !inQuote(placement)) || !!article.closest('[data-testid="placementTracking"]');
    } catch {
      isPromoted = false;
    }

    let hasMedia = false;
    try {
      const media = article.querySelectorAll(
        '[data-testid="tweetPhoto"], [data-testid="videoPlayer"], [data-testid="card.layoutLarge.media"], [data-testid="card.layoutSmall.media"]'
      );
      for (const el of media) {
        if (inQuote(el)) continue;
        if (!ownedByArticle(el, article)) continue;
        hasMedia = true;
        break;
      }
    } catch {
      hasMedia = false;
    }

    let hasLink = false;
    try {
      if (mainTextEl && mainTextEl.querySelector('a[href^="http"]')) hasLink = true;
      if (!hasLink) {
        const cards = article.querySelectorAll('[data-testid="card.wrapper"]');
        for (const card of cards) {
          if (inQuote(card) || !ownedByArticle(card, article)) continue;
          hasLink = true;
          break;
        }
      }
    } catch {
      hasLink = false;
    }
    if (!hasLink && /\b(?:https?:\/\/|t\.co\/|www\.)/i.test(text)) hasLink = true;

    const analysis = S.analyzeText(text);
    facts.text = text;
    facts.quotedText = quotedText;
    facts.fullText = [text, quotedText].filter(Boolean).join('\n');
    facts.textLanguage = analysis.textLanguage;
    facts.charCount = analysis.charCount;
    facts.letterCount = analysis.letterCount;
    facts.hasMedia = hasMedia;
    facts.hasLink = hasLink;
    facts.isQuote = isQuote;
    facts.isReply = isReply;
    facts.isRepost = isRepost;
    facts.isPromoted = isPromoted;
    facts.socialContext = socialContext;
    facts.authorHandle = authorHandle;
    facts.authorVerified = authorVerified;
    facts.key = extractTweetKey(article, quoteRoot, authorHandle, text, quotedText);
    facts.tweetId = facts.key.startsWith('id:') ? facts.key.slice(3) : '';
    return facts;
  }

  /* -------------------------------------------------------------- own handle */

  function parseProfileHref(href) {
    const match = String(href || '').split(/[?#]/)[0].match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    if (!match) return '';
    const handle = match[1].toLowerCase();
    return RESERVED_ROUTES.has(handle) ? '' : handle;
  }

  function detectOwnHandle() {
    try {
      const profileLink = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
      if (profileLink) {
        const fromHref = parseProfileHref(profileLink.getAttribute('href'));
        if (fromHref) return fromHref;
      }
      const switcher = document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
      if (switcher) {
        const match = (switcher.textContent || '').match(/@([A-Za-z0-9_]{1,15})\b/);
        if (match) return match[1].toLowerCase();
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  function updateOwnHandle() {
    const found = detectOwnHandle();
    if (found && found !== state.ownHandle) {
      state.ownHandle = found;
      state.recheckAll = true;
    }
  }

  /* ------------------------------------------------------ follow resolution */

  function getFreshRelation(handle) {
    if (!handle) return null;
    const rel = state.relations.get(handle);
    if (!rel) return null;
    if (Date.now() - rel.at > RELATION_TTL_MS) return null;
    return rel;
  }

  function followStatusFor(handle) {
    if (!handle) return null;
    if (state.ownHandle && handle === state.ownHandle) return true;
    const rel = getFreshRelation(handle);
    return rel ? !!rel.following : null;
  }

  function requestFollowLookup(handle) {
    if (!handle || !state.settings.followLookupsEnabled) return;
    if (state.lookupPending.has(handle)) return;
    const retryAt = state.lookupRetryAt.get(handle) || 0;
    if (Date.now() < retryAt) return;
    if (followStatusFor(handle) !== null) return;

    const requestId = 'fs-lookup-' + state.lookupSeq;
    state.lookupSeq += 1;
    state.lookupPending.add(handle);
    state.lookupWaiters.set(requestId, handle);

    try {
      window.postMessage({ source: APP, type: 'lookup', requestId, handle }, location.origin);
    } catch {
      state.lookupPending.delete(handle);
      state.lookupWaiters.delete(requestId);
      return;
    }

    const armTimeout = () => {
      setTimeout(() => {
        if (state.lookupWaiters.get(requestId) !== handle) return;
        if (document.visibilityState === 'hidden') {
          // Background tabs pause interceptor requests; don't punish the
          // lookup for time spent hidden.
          armTimeout();
          return;
        }
        state.lookupWaiters.delete(requestId);
        state.lookupPending.delete(handle);
        state.lookupRetryAt.set(handle, Date.now() + LOOKUP_RETRY_MS);
        state.lastLookupError = { handle, code: 'timeout', at: Date.now() };
        scheduleProcess();
      }, LOOKUP_TIMEOUT_MS);
    };
    armTimeout();
  }

  function handleLookupResult(message) {
    if (!message || typeof message !== 'object') return;
    const requestId = message.requestId;
    const expectedHandle = state.lookupWaiters.get(requestId);
    if (!expectedHandle) return; // stale / duplicate result
    state.lookupWaiters.delete(requestId);
    const handle = String(message.handle || expectedHandle).toLowerCase();
    state.lookupPending.delete(handle);

    if (message.ok && typeof message.following === 'boolean') {
      const relation = {
        following: !!message.following,
        at: Date.now(),
        source: 'lookup'
      };
      if (typeof message.followedBy === 'boolean') relation.followedBy = message.followedBy;
      state.relations.set(handle, relation);
      state.lookupRetryAt.delete(handle);
      state.lastLookupError = null;
      state.recheckAll = true;
      scheduleProcess();
      persistRelationsSoon();
    } else {
      const code = message.code || 'lookup-failed';
      let retryMs = LOOKUP_RETRY_MS;
      if (code === 'rate_limited') retryMs = Math.max(30000, Number(message.retryAfterMs) || LOOKUP_RATE_LIMIT_RETRY_MS);
      else if (code === 'no_csrf' || code === 'unauthorized' || code === 'forbidden' || code === 'invalid_handle' || code === 'no_candidate') {
        retryMs = LOOKUP_AUTH_RETRY_MS;
      }
      state.lookupRetryAt.set(handle, Date.now() + retryMs);
      state.lastLookupError = {
        handle,
        code,
        message: message.message || '',
        at: Date.now()
      };
      state.recheckAll = true;
      scheduleProcess();
    }
  }

  function handleRelationSnapshot(users) {
    if (!users || typeof users !== 'object') return;
    let changed = false;
    const now = Date.now();
    for (const rawHandle of Object.keys(users)) {
      const handle = String(rawHandle).toLowerCase();
      if (!/^[A-Za-z0-9_]{1,15}$/.test(handle)) continue;
      const rel = users[rawHandle];
      if (!rel || typeof rel.following !== 'boolean') continue;
      const prev = state.relations.get(handle);
      const next = {
        following: rel.following,
        at: now,
        source: 'passive'
      };
      if (typeof rel.followedBy === 'boolean') next.followedBy = rel.followedBy;
      const prevFresh = !!prev && now - prev.at <= RELATION_TTL_MS;
      const same = prevFresh && prev.following === next.following &&
        (typeof prev.followedBy === 'boolean') === (typeof next.followedBy === 'boolean') &&
        prev.followedBy === next.followedBy;
      if (!same) {
        changed = true;
        state.recheckAll = true;
        state.lookupRetryAt.delete(handle);
      }
      state.relations.set(handle, next);
    }
    if (changed) {
      persistRelationsSoon();
      scheduleProcess();
    }
  }

  function handleTweetSnapshot(tweets) {
    if (!tweets || typeof tweets !== 'object') return;
    let changed = false;
    const MAX_TWEETS = 3000;
    for (const id of Object.keys(tweets)) {
      if (!/^\d+$/.test(id)) continue;
      const tweet = tweets[id];
      if (!tweet || typeof tweet.text !== 'string') continue;
      const next = {
        text: tweet.text.slice(0, 4000),
        replyToId: /^\d+$/.test(String(tweet.replyToId || '')) ? String(tweet.replyToId) : ''
      };
      const prev = state.tweets.get(id);
      if (prev && prev.text === next.text && prev.replyToId === next.replyToId) continue;
      if (!state.tweets.has(id) && state.tweets.size >= MAX_TWEETS) {
        const oldest = state.tweets.keys().next().value;
        if (oldest !== undefined) state.tweets.delete(oldest);
      }
      state.tweets.set(id, next);
      changed = true;
    }
    if (changed) {
      state.recheckAll = true;
      scheduleProcess();
    }
  }

  /* ----------------------------------------------------------- classifier IO */

  function getProviderStatus(provider) {
    return state.classifierStatus.get(provider) || { state: 'unknown', checkedAt: 0 };
  }

  function refreshClassifierStatus(provider, options) {
    const force = !!(options && options.force);
    const current = getProviderStatus(provider);
    if (current.state === 'checking') return;
    const now = Date.now();
    if (!force && current.checkedAt && now - current.checkedAt < 30000) {
      // A very recent answer (available or unavailable) is good enough.
      if (current.state === 'available') return;
      if (current.state === 'unavailable' && now - current.checkedAt < CLASSIFIER_STATUS_RECHECK_MS) return;
    }
    state.classifierStatus.set(provider, {
      state: 'checking',
      checkedAt: now,
      code: current.code,
      message: current.message
    });
    sendRuntimeMessage({ type: 'feed-sieve:classifier-status', provider }, 10000).then((response) => {
      const checkedAt = Date.now();
      if (response && response.ok && response.available) {
        state.classifierStatus.set(provider, {
          state: 'available',
          checkedAt,
          model: response.model || '',
          code: '',
          message: ''
        });
      } else {
        const code = (response && response.code) || 'unavailable';
        const message = (response && response.message) || 'On-device classifier is unavailable.';
        state.classifierStatus.set(provider, {
          state: 'unavailable',
          checkedAt,
          code,
          message
        });
        if (code !== 'apple-fm-unavailable' && code !== 'unsupported-os') {
          // Bridge-level failure: surface it in stats.
          state.lastClassifierError = { key: '', code, message, at: checkedAt };
        }
      }
      state.recheckAll = true;
      scheduleProcess();
    });
  }

  function classifierStateFor(condition, targetText) {
    const provider = condition.provider;
    const key = S.classifierCacheKey(condition, targetText);
    const now = Date.now();

    const cached = state.classifierCache.get(key);
    if (cached && typeof cached.value === 'boolean' && now - cached.at <= CLASSIFIER_CACHE_TTL_MS) {
      return { status: 'known', value: cached.value };
    }

    const failed = state.classifierErrors.get(key);
    if (failed && failed.until > now) {
      return { status: 'unavailable' };
    }

    const providerStatus = getProviderStatus(provider);
    if (providerStatus.state === 'available') {
      return {
        status: 'pending',
        request: {
          key,
          provider,
          instruction: condition.instruction,
          target: condition.target,
          text: targetText
        }
      };
    }
    if (providerStatus.state === 'unknown' ||
        (providerStatus.state === 'unavailable' && now - providerStatus.checkedAt > CLASSIFIER_STATUS_RECHECK_MS)) {
      refreshClassifierStatus(provider);
    }
    return { status: 'unavailable' };
  }

  function requestClassification(request) {
    if (!request || !request.key) return;
    if (state.classifierInflight.has(request.key)) return;
    if (request.provider !== 'apple-fm' && request.provider !== 'openai-compatible') return;

    state.classifierInflight.add(request.key);
    sendRuntimeMessage(
      {
        type: 'feed-sieve:classify',
        provider: request.provider,
        instruction: request.instruction,
        text: request.text
      },
      60000
    ).then((response) => {
      state.classifierInflight.delete(request.key);
      const now = Date.now();
      if (response && response.ok) {
        state.classifierCache.set(request.key, { value: !!response.matches, at: now });
        state.classifierErrors.delete(request.key);
        state.lastClassifierError = null;
        persistClassifierCacheSoon();
      } else {
        const code = (response && response.code) || 'classifier-error';
        const message = (response && response.message) || 'On-device classification failed.';
        state.lastClassifierError = { key: request.key, code, message, at: now };
        const fatal = code === 'native-unavailable' || code === 'native-disconnected' ||
          code === 'unsupported-os' || code === 'apple-fm-unavailable' || code === 'unknown-provider' ||
          code === 'missing-config' || code === 'api-origin-not-permitted' || code === 'unauthorized';
        if (fatal) {
          state.classifierStatus.set(request.provider, {
            state: 'unavailable',
            checkedAt: now,
            code,
            message
          });
        } else {
          state.classifierErrors.set(request.key, {
            until: now + CLASSIFIER_ERROR_COOLDOWN_MS,
            code,
            message
          });
        }
      }
      state.recheckAll = true;
      scheduleProcess();
    });
  }

  /* -------------------------------------------------------------- evaluation */

  function ruleUsesFollow(rule) {
    if (!rule || !Array.isArray(rule.conditions)) return false;
    return rule.conditions.some((c) => (c.type || 'fact') === 'fact' && c.field === 'authorFollowed');
  }

  function enabledRulesUseClassifier(provider) {
    for (const rule of state.rules) {
      if (!rule.enabled) continue;
      for (const c of rule.conditions) {
        if ((c.type || 'fact') === 'classifier' && (!provider || c.provider === provider)) return true;
      }
    }
    return false;
  }

  function ensureClassifierProvidersChecked() {
    for (const provider of S.CLASSIFIER_PROVIDERS) {
      if (enabledRulesUseClassifier(provider.id)) refreshClassifierStatus(provider.id);
    }
  }

  function blockedTagText(rule) {
    const reason = rule && rule.name ? rule.name : 'Blocked rule';
    return T('Blocked by Feed Sieve X · {rule}', { rule: reason });
  }

  function setAttrIfChanged(el, name, value) {
    if (value === null || value === undefined) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  /**
   * Applies the visual state to a tweet article and returns the exact state /
   * tag / label values that were applied. CSS targets the data attribute as
   * well as the class, because React re-renders can rewrite className and wipe
   * classes we added; attributes and the MutationObserver guard below keep the
   * label visible while scrolling.
   */
  function applyArticleState(article, matchedRule, shouldApply) {
    const none = { appliedState: 'none', appliedTag: '', appliedLabel: '' };
    if (!article) return none;
    try {
      const matched = !!matchedRule;
      if (matched && shouldApply) {
        const action = matchedRule.action || { type: 'hide', label: '' };
        if (action.type === 'collapse') {
          const label = S.placeholderLabel(matchedRule);
          article.classList.remove('feed-sieve-hidden', 'feed-sieve-revealed');
          article.classList.add('feed-sieve-collapsed');
          setAttrIfChanged(article, 'data-feed-sieve-state', 'collapsed');
          setAttrIfChanged(article, 'data-feed-sieve-label', label);
          setAttrIfChanged(article, 'data-feed-sieve-tag', null);
          setAttrIfChanged(article, 'data-feed-sieve-rule', matchedRule.id);
          return { appliedState: 'collapsed', appliedTag: '', appliedLabel: label };
        }
        article.classList.remove('feed-sieve-collapsed', 'feed-sieve-revealed');
        article.classList.add('feed-sieve-hidden');
        setAttrIfChanged(article, 'data-feed-sieve-state', 'hidden');
        setAttrIfChanged(article, 'data-feed-sieve-label', null);
        setAttrIfChanged(article, 'data-feed-sieve-tag', null);
        setAttrIfChanged(article, 'data-feed-sieve-rule', matchedRule.id);
        return { appliedState: 'hidden', appliedTag: '', appliedLabel: '' };
      }
      if (matched) {
        // Revealed temporarily (reveal-all mode or click-to-reveal): show the
        // tweet normally but keep a clear tag explaining why it was blocked.
        const tag = blockedTagText(matchedRule);
        article.classList.remove('feed-sieve-hidden', 'feed-sieve-collapsed');
        article.classList.add('feed-sieve-revealed');
        setAttrIfChanged(article, 'data-feed-sieve-state', 'revealed');
        setAttrIfChanged(article, 'data-feed-sieve-tag', tag);
        setAttrIfChanged(article, 'data-feed-sieve-label', null);
        setAttrIfChanged(article, 'data-feed-sieve-rule', matchedRule.id);
        return { appliedState: 'revealed', appliedTag: tag, appliedLabel: '' };
      }
      article.classList.remove('feed-sieve-hidden', 'feed-sieve-collapsed', 'feed-sieve-revealed');
      setAttrIfChanged(article, 'data-feed-sieve-state', null);
      setAttrIfChanged(article, 'data-feed-sieve-rule', null);
      setAttrIfChanged(article, 'data-feed-sieve-label', null);
      setAttrIfChanged(article, 'data-feed-sieve-tag', null);
      return none;
    } catch {
      return none;
    }
  }

  /* ----------------------------------------------------------- block button */

  function persistBlockedPosts() {
    const items = Array.from(state.blockedPosts.values()).sort((a, b) => (a.at || 0) - (b.at || 0));
    safeStorageSet({ [KEYS.blockedPosts]: { version: 1, items } });
  }

  function loadBlockedPosts(raw) {
    const next = new Map();
    const items = raw && typeof raw === 'object' && Array.isArray(raw.items) ? raw.items : [];
    for (const item of items) {
      if (!item || typeof item.key !== 'string' || !item.key || typeof item.text !== 'string') continue;
      next.set(item.key, {
        key: item.key,
        text: item.text.slice(0, 2000),
        fullText: (item.fullText || item.text).slice(0, 2000),
        tweetId: /^\d+$/.test(String(item.tweetId || '')) ? String(item.tweetId) : '',
        authorHandle: String(item.authorHandle || '').slice(0, 30),
        isReply: !!item.isReply,
        at: Number(item.at) || Date.now()
      });
      if (next.size >= 100) break;
    }
    state.blockedPosts = next;
  }

  function updateBlockButton(button, record) {
    const active = state.blockedPosts.has(record.key);
    button.classList.toggle('is-active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
    button.title = active
      ? T('Blocked — click to unblock (Apple FM uses blocked posts to learn rules)')
      : T('Block this post (Apple FM can learn a rule from blocked posts)');
    button.setAttribute('aria-label', T(active ? 'Unblock this post' : 'Block this post'));
  }

  function removeTrackedButton(button) {
    if (!button) return;
    const slot = button.closest('.feed-sieve-block-slot');
    if (slot && slot.parentElement) slot.remove();
    else button.remove();
  }

  function refreshBlockButtons() {
    if (!state.settings.enabled) {
      for (const [button, record] of state.blockButtons) {
        removeTrackedButton(button);
        record.article.classList.remove('feed-sieve-has-floating-block');
      }
      state.blockButtons.clear();
      return;
    }
    for (const [button, record] of state.blockButtons) {
      if (!button.isConnected) {
        state.blockButtons.delete(button);
        continue;
      }
      updateBlockButton(button, record);
    }
  }

  function toggleBlock(key, facts) {
    if (!key) return;
    if (state.blockedPosts.has(key)) {
      state.blockedPosts.delete(key);
    } else {
      state.blockedPosts.set(key, {
        key,
        text: String(facts.text || '').slice(0, 2000),
        fullText: String(facts.fullText || facts.text || '').slice(0, 2000),
        tweetId: facts.tweetId || '',
        authorHandle: facts.authorHandle || '',
        isReply: !!facts.isReply,
        at: Date.now()
      });
      while (state.blockedPosts.size > 100) {
        const oldest = state.blockedPosts.keys().next().value;
        if (oldest === undefined) break;
        state.blockedPosts.delete(oldest);
      }
    }
    persistBlockedPosts();
    refreshBlockButtons();
    state.recheckAll = true;
    scheduleProcess(0);
  }

  function findActionBar(article) {
    const share = article.querySelector('[data-testid="share"]');
    if (share) {
      const group = share.closest('[role="group"]');
      if (group && article.contains(group) && group.querySelector('[data-testid="like"]')) return group;
      let node = share.parentElement;
      while (node && node !== article) {
        if (node.querySelector('[data-testid="reply"]') && node.querySelector('[data-testid="like"]')) return node;
        node = node.parentElement;
      }
    }
    for (const group of article.querySelectorAll('[role="group"]')) {
      if (group.querySelector('[data-testid="like"]')) return group;
    }
    return null;
  }

  function removeBlockButton(article) {
    if (!article) return;
    for (const [button, record] of state.blockButtons) {
      if (record.article === article) {
        removeTrackedButton(button);
        state.blockButtons.delete(button);
      }
    }
    article.classList.remove('feed-sieve-has-floating-block');
  }

  function ensureBlockButton(article, facts) {
    if (!article || !facts || !facts.key) return;
    if (!state.settings.enabled) {
      removeBlockButton(article);
      return;
    }
    for (const [button, record] of state.blockButtons) {
      if (record.article === article) {
        if (!button.isConnected) {
          record.article.classList.remove('feed-sieve-has-floating-block');
          state.blockButtons.delete(button);
          break;
        }
        if (record.key !== facts.key) record.key = facts.key;
        updateBlockButton(button, record);
        return;
      }
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'feed-sieve-block-btn';
    button.setAttribute('data-feed-sieve-block', '1');
    button.setAttribute('aria-label', T('Block this post'));
    button.innerHTML =
      '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="9"></circle>' +
      '<line x1="5.7" y1="5.7" x2="18.3" y2="18.3"></line>' +
      '</svg>';
    const record = { article, key: facts.key };
    state.blockButtons.set(button, record);
    button.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!event.isTrusted) return;
      const current = state.blockButtons.get(button);
      if (!current) return;
      const currentFacts = state.facts.get(current.article);
      if (!currentFacts || !currentFacts.key) return;
      toggleBlock(currentFacts.key, currentFacts);
    });
    const bar = findActionBar(article);
    if (bar) {
      const slot = document.createElement('div');
      slot.className = 'feed-sieve-block-slot';
      slot.appendChild(button);
      bar.appendChild(slot);
    } else {
      button.classList.add('feed-sieve-block-floating');
      article.classList.add('feed-sieve-has-floating-block');
      article.appendChild(button);
    }
    updateBlockButton(button, record);
  }

  function evaluateAndApply(article, facts) {
    const handle = facts.authorHandle || '';
    const isSelf = !!handle && !!state.ownHandle && handle === state.ownHandle;
    const resolvedFollow = isSelf ? true : followStatusFor(handle); // true | false | null
    const effectiveFollow =
      resolvedFollow !== null
        ? resolvedFollow
        : state.settings.unknownFollowBehavior === 'block'
          ? false
          : null;

    const tweetInfo = facts.tweetId ? state.tweets.get(facts.tweetId) : null;
    const parentId = tweetInfo && tweetInfo.replyToId ? tweetInfo.replyToId : '';
    const parentInfo = parentId ? state.tweets.get(parentId) : null;
    const parentText = parentInfo ? parentInfo.text : '';
    const threadText = S.buildThreadText(parentText, facts.text);
    const ctx = Object.assign({}, facts, {
      isReply: !!(facts.isReply || parentId),
      parentText,
      threadText,
      authorIsSelf: isSelf,
      authorFollowed: effectiveFollow
    });

    let result;
    const manualBlocked = state.settings.enabled && !!facts.key && state.blockedPosts.has(facts.key);
    if (manualBlocked) {
      result = {
        status: 'matched',
        rule: {
          id: 'manual-block',
          name: T('Blocked by you'),
          action: { type: 'collapse', label: T('Blocked by you — click to show') }
        },
        needsFollow: false,
        classifierRequests: []
      };
    } else if (state.settings.enabled) {
      result = S.evaluateRules(state.rules, ctx, {
        getClassifierState: classifierStateFor
      });
    } else {
      result = { status: 'not_matched', rule: null, needsFollow: false, classifierRequests: [] };
    }

    // A follow lookup is useful when a rule is waiting on follow data, or when
    // an aggressive "assume not followed" match depends on follow status.
    let needsFollowLookup = false;
    if (state.settings.enabled && resolvedFollow === null && handle) {
      if (result.needsFollow) needsFollowLookup = true;
      else if (result.status === 'matched' && ruleUsesFollow(result.rule)) needsFollowLookup = true;
    }
    if (needsFollowLookup) requestFollowLookup(handle);

    let pendingClassifier = false;
    if (state.settings.enabled && Array.isArray(result.classifierRequests) && result.classifierRequests.length > 0) {
      pendingClassifier = true;
      for (const request of result.classifierRequests) requestClassification(request);
    }

    const matchedRule = result.status === 'matched' ? result.rule : null;
    let revealed = state.revealed.has(facts.key);
    if (!matchedRule && revealed) {
      state.revealed.delete(facts.key);
      revealed = false;
    }
    const shouldApply = !!matchedRule && !state.revealAll && !revealed;
    const visual = applyArticleState(article, matchedRule, shouldApply);
    ensureBlockButton(article, facts);

    state.articleStates.set(article, {
      key: facts.key,
      matchedRuleId: matchedRule ? matchedRule.id : null,
      matchedRuleName: matchedRule ? matchedRule.name : null,
      applied: shouldApply,
      pendingFollow: !!(state.settings.enabled && needsFollowLookup),
      pendingClassifier: !!(state.settings.enabled && pendingClassifier),
      revealed: revealed,
      appliedState: visual.appliedState,
      appliedTag: visual.appliedTag,
      appliedLabel: visual.appliedLabel
    });
  }

  /* ---------------------------------------------------------------- scanning */

  function markArticleDirty(node) {
    if (!node) return;
    if (node.nodeType === 1) {
      if (node.matches && node.matches('article[data-testid="tweet"]')) {
        state.dirty.add(node);
        return;
      }
      if (node.querySelectorAll) {
        const nested = node.querySelectorAll('article[data-testid="tweet"]');
        for (const a of nested) state.dirty.add(a);
      }
      const owner = closestArticle(node);
      if (owner) {
        if ((node.closest && node.closest(CONTENT_SELECTOR)) || (node.querySelector && node.querySelector(CONTENT_SELECTOR))) {
          state.dirty.add(owner);
        }
      }
    } else if (node.nodeType === 3) {
      const owner = closestArticle(node);
      if (owner) state.dirty.add(owner);
    }
  }

  function processNow() {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    const href = location.href;
    if (href !== state.currentHref) {
      state.currentHref = href;
      state.recheckAll = true;
      state.reextractAll = true;
    }
    updateOwnHandle();

    const recheckAll = state.recheckAll;
    const reextractAll = state.reextractAll;
    for (const article of articles) {
      const hadFacts = state.facts.has(article);
      const dirty = state.dirty.has(article);
      const shouldExtract = reextractAll || dirty || !hadFacts;
      let facts;
      if (shouldExtract) {
        facts = extractFacts(article);
        state.facts.set(article, facts);
      } else {
        facts = state.facts.get(article);
      }
      const shouldEvaluate = recheckAll || dirty || !hadFacts || !state.articleStates.has(article);
      if (shouldEvaluate) evaluateAndApply(article, facts);
    }
    state.dirty.clear();
    state.recheckAll = false;
    state.reextractAll = false;
  }

  function scheduleProcess(delay) {
    if (state.processTimer) return;
    state.processTimer = setTimeout(() => {
      state.processTimer = 0;
      try {
        processNow();
      } catch (err) {
        console.warn('[Feed Sieve X] processing failed:', err);
      }
    }, typeof delay === 'number' ? delay : PROCESS_DEBOUNCE_MS);
  }

  /** Synchronously restores our visual markers from cached state. */
  function restoreArticleVisual(article, info) {
    if (!article || !info) return;
    try {
      const visual = info.appliedState || 'none';
      article.classList.remove('feed-sieve-hidden', 'feed-sieve-collapsed', 'feed-sieve-revealed');
      if (visual === 'hidden') article.classList.add('feed-sieve-hidden');
      else if (visual === 'collapsed') article.classList.add('feed-sieve-collapsed');
      else if (visual === 'revealed') article.classList.add('feed-sieve-revealed');
      setAttrIfChanged(article, 'data-feed-sieve-state', visual === 'none' ? null : visual);
      setAttrIfChanged(article, 'data-feed-sieve-tag', visual === 'revealed' ? info.appliedTag || '' : null);
      setAttrIfChanged(article, 'data-feed-sieve-label', visual === 'collapsed' ? info.appliedLabel || '' : null);
      if (visual !== 'none' && info.matchedRuleId) {
        setAttrIfChanged(article, 'data-feed-sieve-rule', info.matchedRuleId);
      } else {
        setAttrIfChanged(article, 'data-feed-sieve-rule', null);
      }
    } catch {
      /* ignore */
    }
  }

  function setupObserver() {
    const observer = new MutationObserver((mutations) => {
      let touched = false;
      for (const mutation of mutations) {
        const target = mutation.target;
        if (mutation.type === 'attributes') {
          // If a React re-render strips/rewrites one of our data attributes,
          // schedule a re-check so hidden/revealed state and the reason tag are
          // restored. Our own attribute writes match the cached expectation
          // and do not trigger a loop.
          const article = target && target.nodeType === 1 ? target : null;
          if (!article) continue;
          const info = state.articleStates.get(article);
          if (!info) {
            state.dirty.add(article);
            touched = true;
            continue;
          }
          const attr = mutation.attributeName;
          let mismatch = false;
          if (attr === 'data-feed-sieve-state') {
            mismatch = (article.getAttribute('data-feed-sieve-state') || 'none') !== (info.appliedState || 'none');
          } else if (attr === 'data-feed-sieve-tag') {
            mismatch = (article.getAttribute('data-feed-sieve-tag') || '') !== (info.appliedTag || '');
          } else if (attr === 'data-feed-sieve-label') {
            mismatch = (article.getAttribute('data-feed-sieve-label') || '') !== (info.appliedLabel || '');
          }
          if (mismatch) {
            // Restore synchronously (before paint) so the label does not
            // flicker when X/React strips attributes during hover/scroll.
            restoreArticleVisual(article, info);
            state.recheckAll = true;
            touched = true;
          }
          continue;
        }
        if (mutation.type === 'characterData') {
          const owner = closestArticle(target);
          if (owner) {
            const parent = target.parentElement;
            if (parent && parent.closest && parent.closest(CONTENT_SELECTOR)) {
              state.dirty.add(owner);
              touched = true;
            }
          }
          continue;
        }
        if (mutation.type === 'childList') {
          if (target && target.nodeType) {
            const owner = closestArticle(target);
            if (owner) {
              const targetEl = target.nodeType === 1 ? target : target.parentElement;
              if (targetEl && targetEl.closest && targetEl.closest(CONTENT_SELECTOR)) {
                state.dirty.add(owner);
                touched = true;
              } else if (targetEl && targetEl.matches && targetEl.matches('article[data-testid="tweet"]')) {
                state.dirty.add(owner);
                touched = true;
              }
            }
          }
          for (const added of mutation.addedNodes) {
            if (added.nodeType === 1) {
              const before = state.dirty.size;
              markArticleDirty(added);
              if (state.dirty.size !== before) touched = true;
            }
          }
          for (const removed of mutation.removedNodes) {
            if (removed.nodeType !== 1) continue;
            const hadButton = removed.matches && removed.matches('[data-feed-sieve-block]') ||
              (removed.querySelector && removed.querySelector('[data-feed-sieve-block]'));
            if (hadButton) {
              const owner = closestArticle(target);
              if (owner) {
                state.dirty.add(owner);
                touched = true;
              }
            }
          }
        }
      }
      if (touched) scheduleProcess();
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['data-feed-sieve-state', 'data-feed-sieve-tag', 'data-feed-sieve-label']
    });
  }

  /* ------------------------------------------------------------- interaction */

  document.addEventListener(
    'click',
    (event) => {
      const target = event.target;
      if (!target || !target.closest) return;
      const article = target.closest('article.feed-sieve-collapsed, article[data-feed-sieve-state="collapsed"]');
      if (!article) return;
      event.preventDefault();
      event.stopPropagation();
      // Reveal this one tweet until reload / rule change. Keyed by tweet
      // signature (status id when available) so hover/scroll DOM replacement
      // does not lose the reveal state.
      const facts = state.facts.get(article);
      if (facts && facts.key) {
        if (state.revealed.size >= 1000) {
          const oldest = state.revealed.values().next().value;
          if (oldest !== undefined) state.revealed.delete(oldest);
        }
        state.revealed.add(facts.key);
      }
      state.recheckAll = true;
      scheduleProcess(0);
    },
    true
  );

  /* ------------------------------------------------------------------ stats */

  function computeStats() {
    const articles = Array.from(document.querySelectorAll('article[data-testid="tweet"]'));
    let matched = 0;
    let applied = 0;
    let revealed = 0;
    let pendingFollow = 0;
    let pendingClassifier = 0;
    const byRule = Object.create(null);
    for (const article of articles) {
      const st = state.articleStates.get(article);
      if (!st) continue;
      if (st.matchedRuleId) {
        matched += 1;
        byRule[st.matchedRuleId] = (byRule[st.matchedRuleId] || 0) + 1;
        if (st.applied) applied += 1;
        else revealed += 1;
      }
      if (st.pendingFollow) pendingFollow += 1;
      if (st.pendingClassifier) pendingClassifier += 1;
    }
    const providers = S.CLASSIFIER_PROVIDERS.map((p) => {
      const st = getProviderStatus(p.id);
      return {
        id: p.id,
        state: st.state,
        code: st.code || '',
        message: st.message || ''
      };
    });
    return {
      enabled: !!state.settings.enabled,
      total: articles.length,
      matched,
      applied,
      revealed,
      pendingFollow,
      pendingClassifier,
      byRule,
      revealAll: state.revealAll,
      lookupPending: state.lookupPending.size,
      lastLookupError: state.lastLookupError,
      providers,
      lastClassifierError: state.lastClassifierError
    };
  }

  /* --------------------------------------------------------------- messaging */

  window.addEventListener('message', (event) => {
    try {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== APP) return;
      if (data.type === 'relations') {
        handleRelationSnapshot(data.users);
      } else if (data.type === 'tweets') {
        handleTweetSnapshot(data.tweets);
      } else if (data.type === 'lookup-result') {
        handleLookupResult(data);
      }
    } catch (err) {
      console.warn('[Feed Sieve X] message handling failed:', err);
    }
  });

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message !== 'object') return undefined;
    if (message.type === 'feed-sieve:stats') {
      processNow();
      sendResponse(computeStats());
      return undefined;
    }
    if (message.type === 'feed-sieve:set-reveal') {
      state.revealAll = !!message.reveal;
      state.recheckAll = true;
      processNow();
      sendResponse(computeStats());
      return undefined;
    }
    return undefined;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    let touched = false;

    if (changes[KEYS.rules]) {
      state.rules = S.normalizeRules(changes[KEYS.rules].newValue);
      state.recheckAll = true;
      touched = true;
      ensureClassifierProvidersChecked();
    }
    if (changes[KEYS.settings]) {
      state.settings = S.normalizeSettings(changes[KEYS.settings].newValue);
      state.recheckAll = true;
      touched = true;
      ensureClassifierProvidersChecked();
    }
    if (changes[KEYS.relations]) {
      if (changes[KEYS.relations].newValue === undefined) {
        // Cleared from the options page.
        state.relations.clear();
        state.lookupRetryAt.clear();
        state.lookupPending.clear();
        state.lookupWaiters.clear();
        state.lastLookupError = null;
        state.recheckAll = true;
        touched = true;
      } else if (mergeStoredRelations(changes[KEYS.relations].newValue, false)) {
        // Another tab learned a follow status (lookup, passive response or a
        // follow/unfollow action); use it here too.
        state.recheckAll = true;
        touched = true;
      }
    }
    if (changes[KEYS.uiLang] && I18N) {
      I18N.setLang(I18N.detectLang(changes[KEYS.uiLang].newValue));
      state.recheckAll = true;
      touched = true;
      refreshBlockButtons();
    }
    if (changes[KEYS.blockedPosts]) {
      loadBlockedPosts(changes[KEYS.blockedPosts].newValue);
      refreshBlockButtons();
      state.recheckAll = true;
      touched = true;
    }
    if (changes[KEYS.classifierCache] && changes[KEYS.classifierCache].newValue === undefined) {
      state.classifierCache.clear();
      state.classifierErrors.clear();
      state.lastClassifierError = null;
      state.recheckAll = true;
      touched = true;
    }
    if (touched) scheduleProcess(0);
  });

  /* ------------------------------------------------------------------- start */

  async function start() {
    if (state.started) return;
    state.started = true;
    const stored = await safeStorageGet([
      KEYS.settings,
      KEYS.rules,
      KEYS.relations,
      KEYS.classifierCache,
      KEYS.blockedPosts,
      KEYS.uiLang
    ]);
    if (I18N) I18N.setLang(I18N.detectLang(stored[KEYS.uiLang]));
    state.settings = S.normalizeSettings(stored[KEYS.settings]);
    state.rules = S.normalizeRules(stored[KEYS.rules]);
    loadStoredRelations(stored[KEYS.relations]);
    loadStoredClassifierCache(stored[KEYS.classifierCache]);
    loadBlockedPosts(stored[KEYS.blockedPosts]);

    updateOwnHandle();
    setupObserver();
    ensureClassifierProvidersChecked();
    scheduleProcess(0);

    // Ask the page-world interceptor for its buffered relations and to start
    // reporting. It may already be loaded; if not, retry once.
    const sayHello = () => {
      try {
        window.postMessage({ source: APP, type: 'hello' }, location.origin);
      } catch {
        /* ignore */
      }
    };
    sayHello();
    setTimeout(sayHello, 700);
  }

  start().catch((err) => console.warn('[Feed Sieve X] failed to start:', err));
})();
