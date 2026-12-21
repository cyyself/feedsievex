/*
 * Feed Sieve X — resilient X / Twitter DOM adapter.
 *
 * X serves both its classic responsive-web (rweb, data-testid based) client and
 * its rewritten x-web (React + Relay + Base UI / Tailwind, no data-testid)
 * client, and periodically tweaks markup within each.
 *
 * Every extraction primitive uses a layered fallback chain:
 *   1. Explicit legacy hooks (`data-testid=...`)
 *   2. Current x-web semantic/accessibility hooks (`aria-labelledby` slots,
 *      `data-href`, `data-engagement-action`, `data-slot`, `data-post-avatar`,
 *      SVG sprite `#icon-*` / `data-icon`, `.whitespace-pre-wrap`, `.x-middot-group`)
 *   3. Structural/URL/ARIA heuristics (status permalink `/<handle>/status/<id>`,
 *      `role="group"` action bars, `dir="auto"`/`[lang]` text blocks, media URLs)
 *   4. Optional passively-harvested GraphQL metadata keyed by tweet ID
 *
 * Loaded before content.js in the extension, and require()-able in Node tests
 * and CI compatibility probes.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.FeedSieveDomAdapter = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const CANONICAL_STATUS_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/)?$/;
  const ANY_STATUS_RE = /^\/([A-Za-z0-9_]{1,15})\/status\/(\d+)(?:\/|$)/;
  const STATUS_ID_RE = /\/status\/(\d+)/;

  const RESERVED_ROUTES = new Set([
    'home', 'explore', 'notifications', 'messages', 'i', 'search', 'settings', 'compose',
    'login', 'logout', 'signup', 'tos', 'privacy', 'about', 'jobs', 'download', 'hashtag',
    'intent', 'share', 'account', 'oauth', 'welcome', 'who_to_follow', 'connect_people',
    'topics', 'trends', 'x', 'help', 'support', 'developer', 'live', 'lists', 'communities',
    'spaces', 'premium', 'verified', 'verified-choose', 'creator', 'bookmarks', 'grok',
    'premium_sign_up', 'status', 'web', 'articles', 'following', 'followers', 'lists'
  ]);

  const REPOST_RE =
    /(reposted|retweeted|repost\b|retweet\b|转帖|已转帖|转推|轉推|已转推|轉貼|リポスト|리포스트|repostado|reposté|reposte|ripubblicato)/i;
  const REPLY_RE =
    /(replying to|reply to|回复|回覆|返信|respondiendo|en réponse|antwort auf|rispondendo|respondendo|в ответ|ردًا على|返信先)/i;
  const VERIFIED_ARIA_RE = /(verif|认证|認證|認証|公式|인증|vérifi|verifiz|verificad|подтвержд)/i;
  const PROMOTED_TEXT_RE = /^(?:ad|promoted|广告|廣告|プロモーション|프로모션|sponsorisé|anzeige|promocionado)$/i;

  const CONTENT_SELECTOR = [
    // Classic rweb hooks
    '[data-testid="tweetText"]',
    '[data-testid="quoteTweet"]',
    '[data-testid="socialContext"]',
    '[data-testid="User-Name"]',
    '[data-testid="card.wrapper"]',
    '[data-testid="tweetPhoto"]',
    '[data-testid="videoPlayer"]',
    '[data-testid="icon-verified"]',
    '[data-testid="placementTracking"]',
    '[data-testid="share"]',
    // New x-web hooks
    '[data-engagement-action]',
    '[data-slot="embedded-tweet-frame"]',
    '[data-post-avatar]',
    '.x-middot-group',
    '.whitespace-pre-wrap',
    '.letterforms-chirp',
    '[dir="auto"][lang]',
    '[role="group"]',
    'a[href*="/status/"]'
  ].join(', ');

  /* ------------------------------------------------------------- utilities */

  function isElement(node) {
    return !!(node && node.nodeType === 1);
  }

  function safeMatches(el, selector) {
    if (!isElement(el) || typeof el.matches !== 'function') return false;
    try {
      return el.matches(selector);
    } catch {
      return false;
    }
  }

  function safeClosest(node, selector) {
    const el = isElement(node) ? node : node && node.parentElement;
    if (!el || typeof el.closest !== 'function') return null;
    try {
      return el.closest(selector);
    } catch {
      return null;
    }
  }

  function safeQuery(root, selector) {
    if (!root || typeof root.querySelector !== 'function') return null;
    try {
      return root.querySelector(selector);
    } catch {
      return null;
    }
  }

  function safeQueryAll(root, selector) {
    if (!root || typeof root.querySelectorAll !== 'function') return [];
    try {
      return Array.from(root.querySelectorAll(selector));
    } catch {
      return [];
    }
  }

  function isInsideComposer(el, article) {
    if (!isElement(el)) return false;
    const composer = safeClosest(el, 'form, [data-composer]');
    if (!composer) return false;
    return !article || (article.contains(composer) && composer !== article);
  }

  function isEmbeddedQuoteArticle(article) {
    if (!isElement(article) || article.tagName !== 'ARTICLE') return false;
    const parent = article.parentElement;
    if (!parent) return false;
    if (safeClosest(parent, 'article')) return true;
    if (safeClosest(parent, '[data-testid="quoteTweet"], [data-slot="embedded-tweet-frame"]')) return true;
    return false;
  }

  function looksLikeTweetArticle(article) {
    if (!isElement(article) || article.tagName !== 'ARTICLE') return false;
    if (isEmbeddedQuoteArticle(article)) return false;
    // Tier 1: classic rweb
    if (article.getAttribute('data-testid') === 'tweet') return true;
    // Tier 2: x-web timeline wrapper or focal post markers
    const parent = article.parentElement;
    if (parent) {
      if (parent.hasAttribute('data-navigation-stop')) return true;
      const dataHref = parent.getAttribute('data-href') || '';
      if (STATUS_ID_RE.test(dataHref)) return true;
      if (parent.getAttribute('role') === 'article' && parent.hasAttribute('aria-labelledby')) return true;
    }
    if (safeQuery(article, '[data-engagement-action], [data-post-avatar], .x-middot-group')) return true;
    // Tier 3: structural signals (status permalink, engagement sprite icons, or text+author)
    if (safeQuery(article, 'a[href*="/status/"]')) return true;
    if (safeQuery(article, 'svg use[href*="#icon-reply"], svg use[href*="#icon-heart"], svg[data-icon="icon-reply"]')) {
      return true;
    }
    if (safeQuery(article, '[data-testid="tweetText"], [data-testid="User-Name"]')) return true;
    return false;
  }

  function isTweetArticle(el) {
    return looksLikeTweetArticle(el);
  }

  function findTweetArticles(root) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope) return [];
    const out = [];
    const seen = new Set();
    const candidates = safeQueryAll(scope, 'article');
    for (const article of candidates) {
      if (seen.has(article)) continue;
      if (!looksLikeTweetArticle(article)) continue;
      seen.add(article);
      out.push(article);
    }
    return out;
  }

  /**
   * Walks up from any node to the enclosing top-level tweet <article>
   * (skipping nested quote articles so mutations inside a quote still mark the
   * owning tweet dirty).
   */
  function closestTweetArticle(node) {
    let current = safeClosest(node, 'article');
    while (current) {
      if (looksLikeTweetArticle(current)) return current;
      current = safeClosest(current.parentElement, 'article');
    }
    return null;
  }

  function ownedByArticle(el, article, quoteRoot) {
    if (!isElement(el) || !article) return false;
    if (!article.contains(el)) return false;
    if (quoteRoot && quoteRoot.contains(el)) return false;
    if (isInsideComposer(el, article)) return false;
    const owner = safeClosest(el, 'article');
    return owner === article;
  }

  function detectLayout(root) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope) return 'unknown';
    if (safeQuery(scope, 'article[data-testid="tweet"], [data-testid="primaryColumn"]')) return 'legacy';
    const docEl = scope.documentElement || (scope.ownerDocument && scope.ownerDocument.documentElement);
    if (docEl && docEl.dataset && docEl.dataset.appVersion) return 'x-web';
    if (safeQuery(scope, '[data-navigation-stop] > article, [data-engagement-action], [data-post-avatar], [data-slot="xds-button"]')) {
      return 'x-web';
    }
    if (findTweetArticles(scope).length > 0) return 'generic';
    return 'unknown';
  }

  /* --------------------------------------------------------- ARIA slots */

  /**
   * In x-web, timeline rows carry:
   *   aria-labelledby="<id>-promoted <id>-social <id>-author <id>-time ... <id>-reply <id>-text <id>-attachments ... <id>-counts"
   * Resolving those IDs gives stable, accessibility-backed anchors even when
   * class names or wrappers shift.
   */
  function getAriaSlots(article, quoteRoot) {
    const slots = Object.create(null);
    if (!isElement(article)) return slots;
    const doc = article.ownerDocument || (typeof document !== 'undefined' ? document : null);
    if (!doc || typeof doc.getElementById !== 'function') return slots;

    const sources = [article];
    if (article.parentElement) sources.push(article.parentElement);

    for (const src of sources) {
      const raw = src.getAttribute && src.getAttribute('aria-labelledby');
      if (!raw) continue;
      for (const id of raw.trim().split(/\s+/)) {
        const dash = id.lastIndexOf('-');
        if (dash <= 0) continue;
        const slotName = id.slice(dash + 1);
        if (slots[slotName]) continue;
        const el = doc.getElementById(id);
        if (!el) continue;
        // For timeline rows, social/promoted labels can sit as siblings inside
        // the wrapper or inside article; accept either if not in quote/composer.
        const withinScope = article.contains(el) || (article.parentElement && article.parentElement.contains(el));
        if (!withinScope) continue;
        if (quoteRoot && quoteRoot.contains(el)) continue;
        if (isInsideComposer(el, article)) continue;
        const owner = safeClosest(el, 'article');
        if (owner && owner !== article) continue;
        slots[slotName] = el;
      }
    }
    return slots;
  }

  /* ------------------------------------------------------- quote container */

  function findQuoteRoot(article) {
    if (!isElement(article)) return null;
    // Tier 1: classic rweb
    for (const el of safeQueryAll(article, '[data-testid="quoteTweet"]')) {
      if (!isInsideComposer(el, article) && safeClosest(el, 'article') === article) return el;
    }
    // Tier 2: x-web embedded tweet frame
    for (const el of safeQueryAll(article, '[data-slot="embedded-tweet-frame"]')) {
      if (!isInsideComposer(el, article) && safeClosest(el, 'article') === article) return el;
    }
    // Tier 3: nested <article> inside the outer <article>
    for (const nested of safeQueryAll(article, 'article')) {
      if (nested === article || isInsideComposer(nested, article)) continue;
      const frame = safeClosest(nested.parentElement, '[data-slot="embedded-tweet-frame"], [data-href*="/status/"], [role="link"]');
      if (frame && article.contains(frame) && frame !== article && !isInsideComposer(frame, article)) {
        return frame;
      }
      return nested;
    }
    return null;
  }

  /* ---------------------------------------------------------- visible text */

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

  /* --------------------------------------------------- permalink & handles */

  function parseStatusHref(href) {
    if (!href) return null;
    const path = String(href).split(/[?#]/)[0];
    let pathname = path;
    if (/^https?:\/\//i.test(path)) {
      try {
        pathname = new URL(path).pathname;
      } catch {
        return null;
      }
    }
    const canonical = pathname.match(CANONICAL_STATUS_RE);
    if (canonical) {
      const handle = canonical[1].toLowerCase();
      return {
        canonical: true,
        handle: RESERVED_ROUTES.has(handle) ? '' : handle,
        tweetId: canonical[2],
        href: pathname
      };
    }
    const any = pathname.match(ANY_STATUS_RE);
    if (any) {
      const handle = any[1].toLowerCase();
      return {
        canonical: false,
        handle: RESERVED_ROUTES.has(handle) ? '' : handle,
        tweetId: any[2],
        href: pathname
      };
    }
    const idOnly = pathname.match(STATUS_ID_RE);
    if (idOnly) {
      return { canonical: false, handle: '', tweetId: idOnly[1], href: pathname };
    }
    return null;
  }

  function extractStatusInfo(article, quoteRoot, slots) {
    // Tier 1: x-web parent wrapper data-href="/<handle>/status/<id>"
    const parent = article && article.parentElement;
    if (parent && parent.getAttribute) {
      const dataHref = parent.getAttribute('data-href');
      const parsed = parseStatusHref(dataHref);
      if (parsed && parsed.tweetId) return parsed;
    }

    // Tier 2: ARIA time slot
    if (slots && slots.time) {
      const link = slots.time.tagName === 'A' ? slots.time : safeQuery(slots.time, 'a[href*="/status/"]');
      const parsed = link ? parseStatusHref(link.getAttribute('href')) : null;
      if (parsed && parsed.tweetId) return parsed;
    }

    // Tier 3: classic <time> inside a status permalink
    for (const timeEl of safeQueryAll(article, 'time')) {
      if (!ownedByArticle(timeEl, article, quoteRoot)) continue;
      const link = safeClosest(timeEl, 'a[href*="/status/"]');
      if (link && ownedByArticle(link, article, quoteRoot)) {
        const parsed = parseStatusHref(link.getAttribute('href'));
        if (parsed && parsed.tweetId) return parsed;
      }
    }

    // Tier 4: scan status links owned by article, preferring canonical permalink
    let fallback = null;
    for (const link of safeQueryAll(article, 'a[href*="/status/"]')) {
      if (!ownedByArticle(link, article, quoteRoot)) continue;
      const parsed = parseStatusHref(link.getAttribute('href'));
      if (!parsed || !parsed.tweetId) continue;
      if (parsed.canonical) return parsed;
      if (!fallback) fallback = parsed;
    }
    return fallback || { canonical: false, handle: '', tweetId: '', href: '' };
  }

  function parseProfileHref(href) {
    if (!href) return '';
    let pathname = String(href).split(/[?#]/)[0];
    if (/^https?:\/\//i.test(pathname)) {
      try {
        pathname = new URL(pathname).pathname;
      } catch {
        return '';
      }
    }
    const match = pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    if (!match) return '';
    const handle = match[1].toLowerCase();
    return RESERVED_ROUTES.has(handle) ? '' : handle;
  }

  function extractHandleFromElement(el) {
    if (!el) return '';
    // Prefer explicit @handle text when present (avoids affiliate org badges like /Square)
    const text = el.textContent || '';
    const atMatch = text.match(/@([A-Za-z0-9_]{1,15})\b/);
    if (atMatch) {
      const handle = atMatch[1].toLowerCase();
      if (!RESERVED_ROUTES.has(handle)) return handle;
    }
    // Check avatar alt="@handle"
    for (const img of safeQueryAll(el, 'img[alt]')) {
      const alt = (img.getAttribute('alt') || '').trim();
      const m = alt.match(/^@([A-Za-z0-9_]{1,15})$/);
      if (m) {
        const handle = m[1].toLowerCase();
        if (!RESERVED_ROUTES.has(handle)) return handle;
      }
    }
    // Profile links
    for (const link of safeQueryAll(el, 'a[href]')) {
      const handle = parseProfileHref(link.getAttribute('href'));
      if (handle) return handle;
    }
    return '';
  }

  function hasVerifiedBadge(root) {
    if (!root) return false;
    if (safeQuery(root, '[data-testid="icon-verified"]')) return true;
    if (safeQuery(root, 'svg use[href^="#icon-verified"], svg[data-icon^="icon-verified"]')) return true;
    for (const node of safeQueryAll(root, 'svg[aria-label], [role="button"][aria-label], span[aria-label]')) {
      if (VERIFIED_ARIA_RE.test(node.getAttribute('aria-label') || '')) return true;
    }
    return false;
  }

  function extractAuthor(article, quoteRoot, slots, statusInfo) {
    let authorBlock = null;
    let authorHandle = '';

    // Tier 1: classic rweb [data-testid="User-Name"]
    const userNames = safeQueryAll(article, '[data-testid="User-Name"]').filter((el) =>
      ownedByArticle(el, article, quoteRoot)
    );
    if (userNames.length > 0) {
      authorBlock = userNames[0];
      authorHandle = extractHandleFromElement(authorBlock);
    }

    // Tier 2: x-web ARIA author slot
    if (!authorHandle && slots && slots.author) {
      authorBlock = slots.author;
      authorHandle = extractHandleFromElement(slots.author);
    }

    // Tier 3: x-web header (.x-middot-group or avatar row)
    if (!authorHandle) {
      const middot = safeQueryAll(article, '.x-middot-group').find((el) => ownedByArticle(el, article, quoteRoot));
      if (middot) {
        const h = extractHandleFromElement(middot);
        if (h) {
          authorBlock = middot;
          authorHandle = h;
        }
      }
    }

    // Tier 4: x-web focal post header (avatar alt="@handle" or sibling header block)
    if (!authorHandle) {
      const avatarImg = safeQueryAll(article, 'img[alt^="@"]').find((img) =>
        ownedByArticle(img, article, quoteRoot)
      );
      if (avatarImg) {
        const alt = (avatarImg.getAttribute('alt') || '').trim();
        const m = alt.match(/^@([A-Za-z0-9_]{1,15})$/);
        if (m && !RESERVED_ROUTES.has(m[1].toLowerCase())) {
          authorHandle = m[1].toLowerCase();
          authorBlock = safeClosest(avatarImg, '[data-anchor-to-hovered-child]') || avatarImg.parentElement;
        }
      }
    }

    // Tier 5: canonical permalink /<handle>/status/<id>
    if (!authorHandle && statusInfo && statusInfo.handle) {
      authorHandle = statusInfo.handle;
    }

    // Tier 6: structural profile link outside socialContext/action bar/quote
    if (!authorHandle) {
      const socialEl = (slots && slots.social) || safeQuery(article, '[data-testid="socialContext"]');
      const countsEl = slots && slots.counts;
      for (const link of safeQueryAll(article, 'a[href]')) {
        if (!ownedByArticle(link, article, quoteRoot)) continue;
        if (socialEl && socialEl.contains(link)) continue;
        if (countsEl && countsEl.contains(link)) continue;
        if (safeClosest(link, '[role="group"]')) continue;
        const handle = parseProfileHref(link.getAttribute('href'));
        if (handle) {
          authorHandle = handle;
          authorBlock = link.parentElement || link;
          break;
        }
      }
    }

    let authorVerified = hasVerifiedBadge(authorBlock);
    if (!authorVerified && authorHandle) {
      // Check the header container owning the author's @handle or link (covers x-web focal post
      // where the avatar and name block sit in the same anchor container).
      const headerRoot =
        (authorBlock && safeClosest(authorBlock, '[data-anchor-to-hovered-child], .x-middot-group')) ||
        safeQuery(article, '[data-anchor-to-hovered-child], .x-middot-group');
      if (headerRoot && ownedByArticle(headerRoot, article, quoteRoot)) {
        authorVerified = hasVerifiedBadge(headerRoot);
      }
    }

    return { authorHandle, authorVerified, authorBlock };
  }

  /* ----------------------------------------------------- text & quote text */

  function isExcludedFromTextFallback(el, article, quoteRoot, slots, authorBlock) {
    if (!ownedByArticle(el, article, quoteRoot)) return true;
    if (el === article) return true;
    if (authorBlock && (authorBlock === el || authorBlock.contains(el))) return true;
    if (slots) {
      if (slots.author && slots.author.contains(el)) return true;
      if (slots.social && slots.social.contains(el)) return true;
      if (slots.time && slots.time.contains(el)) return true;
      if (slots.counts && slots.counts.contains(el)) return true;
      if (slots.promoted && slots.promoted.contains(el)) return true;
    }
    if (safeClosest(el, '[data-testid="User-Name"], [data-testid="socialContext"], .x-middot-group, [role="group"], [data-engagement-action], a[href]')) {
      return true;
    }
    return false;
  }

  function findTextElementInScope(scope, article, quoteRoot, slots, authorBlock, isQuoteScope) {
    const owned = (el) => {
      if (isQuoteScope) return scope.contains(el) && !isInsideComposer(el, article);
      return ownedByArticle(el, article, quoteRoot);
    };

    // Tier 1: classic rweb [data-testid="tweetText"]
    for (const el of safeQueryAll(scope, '[data-testid="tweetText"]')) {
      if (owned(el)) return el;
    }

    // Tier 2: ARIA text slot
    if (!isQuoteScope && slots && slots.text && owned(slots.text)) {
      return slots.text;
    }
    if (isQuoteScope) {
      const qArticle = scope.tagName === 'ARTICLE' ? scope : safeQuery(scope, 'article');
      if (qArticle) {
        const qSlots = getAriaSlots(qArticle, null);
        if (qSlots.text && scope.contains(qSlots.text)) return qSlots.text;
      }
    }

    // Tier 3: x-web semantic tweet text containers
    const xwebSelectors = [
      'div[dir="auto"].whitespace-pre-wrap',
      'div.letterforms-chirp[dir="auto"]',
      'div.whitespace-pre-wrap[lang]',
      'div[dir="auto"][lang]'
    ];
    for (const sel of xwebSelectors) {
      for (const el of safeQueryAll(scope, sel)) {
        if (!owned(el)) continue;
        if (!isQuoteScope && isExcludedFromTextFallback(el, article, quoteRoot, slots, authorBlock)) continue;
        if (isQuoteScope && safeClosest(el, '.x-middot-group, [data-testid="User-Name"], [role="group"], a[href]')) {
          continue;
        }
        return el;
      }
    }

    // Tier 4: generic [lang] fallback
    for (const el of safeQueryAll(scope, '[lang]')) {
      if (!owned(el)) continue;
      if (el.tagName === 'ARTICLE' || el.tagName === 'HTML') continue;
      if (!isQuoteScope && isExcludedFromTextFallback(el, article, quoteRoot, slots, authorBlock)) continue;
      if (isQuoteScope && safeClosest(el, '.x-middot-group, [data-testid="User-Name"], [role="group"], a[href]')) {
        continue;
      }
      if (extractVisibleText(el)) return el;
    }

    return null;
  }

  function extractTexts(article, quoteRoot, slots, authorBlock) {
    const mainTextEl = findTextElementInScope(article, article, quoteRoot, slots, authorBlock, false);
    const text = mainTextEl ? extractVisibleText(mainTextEl) : '';

    let quotedText = '';
    if (quoteRoot) {
      const qEl = findTextElementInScope(quoteRoot, article, null, null, null, true);
      quotedText = qEl ? extractVisibleText(qEl) : '';
    } else {
      // Legacy fallback without a quoteTweet wrapper: a second tweetText owned by article
      const legacyTexts = safeQueryAll(article, '[data-testid="tweetText"]').filter((el) =>
        ownedByArticle(el, article, null)
      );
      const second = legacyTexts.find((el) => el !== mainTextEl) || null;
      quotedText = second ? extractVisibleText(second) : '';
    }

    return { text, quotedText, mainTextEl };
  }

  /* --------------------------------------------------- social/reply/ad flags */

  function extractFlags(article, quoteRoot, slots) {
    const socialParts = [];
    // Tier 1: classic rweb [data-testid="socialContext"]
    const legacySocial = safeQueryAll(article, '[data-testid="socialContext"]').find((el) =>
      ownedByArticle(el, article, quoteRoot)
    );
    if (legacySocial) {
      const t = extractVisibleText(legacySocial);
      if (t) socialParts.push(t);
    }

    // Tier 2: x-web ARIA social & reply slots
    if (slots && slots.social) {
      const t = extractVisibleText(slots.social);
      if (t && !socialParts.includes(t)) socialParts.push(t);
    }
    if (slots && slots.reply) {
      const t = extractVisibleText(slots.reply);
      if (t && !socialParts.includes(t)) socialParts.push(t);
    }

    // Tier 3: structural repost header outside action bar
    let hasRepostIconInHeader = false;
    if (slots && slots.social && safeQuery(slots.social, 'svg use[href*="icon-repost"], svg[data-icon*="icon-repost"]')) {
      hasRepostIconInHeader = true;
    } else if (!legacySocial && !(slots && slots.social)) {
      for (const icon of safeQueryAll(article, 'svg use[href*="icon-repost"], svg[data-icon*="icon-repost"]')) {
        if (!ownedByArticle(icon, article, quoteRoot)) continue;
        if (safeClosest(icon, '[role="group"], [data-engagement-action]')) continue;
        hasRepostIconInHeader = true;
        const row = safeClosest(icon, 'div, span');
        const t = row ? extractVisibleText(row) : '';
        if (t && t.length <= 120 && !socialParts.includes(t)) socialParts.push(t);
        break;
      }
    }

    const socialContext = socialParts.join(' · ');
    const isRepost = hasRepostIconInHeader || REPOST_RE.test(socialContext);
    const isReply = !!(slots && slots.reply && extractVisibleText(slots.reply)) || REPLY_RE.test(socialContext);

    // Promoted detection
    let isPromoted = false;
    // Tier 1: classic rweb placementTracking
    const placement = safeQuery(article, '[data-testid="placementTracking"]');
    if ((placement && (!quoteRoot || !quoteRoot.contains(placement))) || safeClosest(article, '[data-testid="placementTracking"]')) {
      isPromoted = true;
    }
    // Tier 2: x-web ARIA promoted slot
    if (!isPromoted && slots && slots.promoted && extractVisibleText(slots.promoted)) {
      isPromoted = true;
    }
    // Tier 3: x-web promoted icon
    if (!isPromoted) {
      for (const icon of safeQueryAll(article, 'svg[data-icon="icon-promoted-square-fill"], svg use[href="#icon-promoted-square-fill"]')) {
        if (ownedByArticle(icon, article, quoteRoot)) {
          isPromoted = true;
          break;
        }
      }
    }
    // Tier 4: standalone "Ad" / "Promoted" badge in header right controls
    if (!isPromoted) {
      for (const badge of safeQueryAll(article, 'span, div')) {
        if (!ownedByArticle(badge, article, quoteRoot)) continue;
        if (badge.children.length > 0) continue;
        const txt = (badge.textContent || '').trim();
        if (txt && PROMOTED_TEXT_RE.test(txt) && !safeClosest(badge, '.whitespace-pre-wrap, [data-testid="tweetText"], [role="group"]')) {
          // Verify it's not a username or display name
          if (!safeClosest(badge, 'a[href], [data-testid="User-Name"]')) {
            isPromoted = true;
            break;
          }
        }
      }
    }

    return { socialContext, isRepost, isReply, isPromoted };
  }

  /* ---------------------------------------------------------- media & links */

  function isExternalHttpUrl(href) {
    if (!href || !/^https?:\/\//i.test(href)) return false;
    try {
      const u = new URL(href);
      const host = u.hostname.toLowerCase();
      if (host === 't.co') return true;
      if (host === 'x.com' || host === 'twitter.com' || host === 'www.twitter.com' || host === 'mobile.twitter.com') {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  function extractMediaAndLinks(article, quoteRoot, slots, mainTextEl, text) {
    let hasMedia = false;
    // Tier 1: classic rweb + x-web media selectors
    const mediaSelector = [
      '[data-testid="tweetPhoto"]',
      '[data-testid="videoPlayer"]',
      '[data-testid="card.layoutLarge.media"]',
      '[data-testid="card.layoutSmall.media"]',
      '[data-engagement-action="media"]',
      'video',
      'a[href*="/photo/"]',
      'a[href*="/video/"]',
      'img[src*="pbs.twimg.com/media/"]',
      'img[src*="pbs.twimg.com/ext_tw_video_thumb/"]',
      'img[src*="pbs.twimg.com/amplify_video_thumb/"]',
      'img[src*="pbs.twimg.com/tweet_video_thumb/"]'
    ].join(', ');
    for (const el of safeQueryAll(article, mediaSelector)) {
      if (ownedByArticle(el, article, quoteRoot)) {
        hasMedia = true;
        break;
      }
    }
    if (!hasMedia && slots && slots.attachments) {
      for (const el of safeQueryAll(slots.attachments, 'video, img')) {
        if (!ownedByArticle(el, article, quoteRoot)) continue;
        const src = el.getAttribute && (el.getAttribute('src') || '');
        if (el.tagName === 'VIDEO' || (src && !/profile_images|emoji\/v2/i.test(src))) {
          hasMedia = true;
          break;
        }
      }
    }

    let hasLink = false;
    if (mainTextEl) {
      for (const link of safeQueryAll(mainTextEl, 'a[href^="http"]')) {
        if (isExternalHttpUrl(link.getAttribute('href'))) {
          hasLink = true;
          break;
        }
      }
    }
    if (!hasLink) {
      for (const card of safeQueryAll(article, '[data-testid="card.wrapper"], [data-engagement-action="card"]')) {
        if (ownedByArticle(card, article, quoteRoot)) {
          hasLink = true;
          break;
        }
      }
    }
    if (!hasLink && slots && slots.attachments) {
      for (const link of safeQueryAll(slots.attachments, 'a[href^="http"]')) {
        if (ownedByArticle(link, article, quoteRoot) && isExternalHttpUrl(link.getAttribute('href'))) {
          hasLink = true;
          break;
        }
      }
    }
    if (!hasLink && /\b(?:https?:\/\/|t\.co\/|www\.)/i.test(text)) hasLink = true;

    return { hasMedia, hasLink };
  }

  /* ------------------------------------------------------------- action bar */

  function findActionBar(article, quoteRoot, slots) {
    if (!isElement(article)) return null;

    // Tier 1: x-web ARIA counts slot
    if (slots && slots.counts && ownedByArticle(slots.counts, article, quoteRoot)) {
      if (slots.counts.getAttribute('role') === 'group' || safeQuery(slots.counts, 'button')) {
        return slots.counts;
      }
    }

    // Tier 2: x-web [data-engagement-action]
    for (const action of ['reply', 'like', 'retweet', 'share']) {
      const node = safeQueryAll(article, '[data-engagement-action="' + action + '"]').find((el) =>
        ownedByArticle(el, article, quoteRoot)
      );
      if (!node) continue;
      const group = safeClosest(node, '[role="group"]');
      if (group && ownedByArticle(group, article, quoteRoot)) return group;
      if (node.parentElement && ownedByArticle(node.parentElement, article, quoteRoot)) {
        return node.parentElement;
      }
    }

    // Tier 3: x-web 2026-12 SVG sprite icons (#icon-reply / #icon-heart / #icon-share-ios)
    const iconSelector = [
      'svg use[href="#icon-reply"]',
      'svg use[href="#icon-heart"]',
      'svg use[href="#icon-share-ios"]',
      'svg[data-icon="icon-reply"]',
      'svg[data-icon="icon-heart"]'
    ].join(', ');
    for (const icon of safeQueryAll(article, iconSelector)) {
      if (!ownedByArticle(icon, article, quoteRoot)) continue;
      const group = safeClosest(icon, '[role="group"]');
      if (group && ownedByArticle(group, article, quoteRoot)) return group;
      // Fallback: walk up from button to row holding >= 3 buttons
      let parent = safeClosest(icon, 'button');
      parent = parent ? parent.parentElement : icon.parentElement;
      for (let depth = 0; parent && parent !== article && depth < 5; depth += 1) {
        if (safeQueryAll(parent, 'button').length >= 3) return parent;
        parent = parent.parentElement;
      }
    }

    // Tier 4: classic rweb [data-testid="share" / "like" / "reply"]
    const share = safeQueryAll(article, '[data-testid="share"]').find((el) => ownedByArticle(el, article, quoteRoot));
    if (share) {
      const group = safeClosest(share, '[role="group"]');
      if (group && ownedByArticle(group, article, quoteRoot) && safeQuery(group, '[data-testid="like"], [data-testid="unlike"], [data-testid="reply"]')) {
        return group;
      }
      let node = share.parentElement;
      while (node && node !== article) {
        if (safeQuery(node, '[data-testid="reply"]') && safeQuery(node, '[data-testid="like"], [data-testid="unlike"]')) {
          return node;
        }
        node = node.parentElement;
      }
    }

    // Tier 5: structural fallback — [role="group"] with analytics link or >= 3 buttons
    for (const group of safeQueryAll(article, '[role="group"]')) {
      if (!ownedByArticle(group, article, quoteRoot)) continue;
      if (safeQuery(group, '[data-testid="like"], [data-testid="unlike"], a[href*="/analytics"]')) return group;
      if (safeQueryAll(group, 'button').length >= 3) return group;
    }
    return null;
  }

  /* ------------------------------------------------------------- own handle */

  function detectOwnHandle(root) {
    const scope = root || (typeof document !== 'undefined' ? document : null);
    if (!scope) return '';
    // Tier 1: classic rweb
    const profileLink = safeQuery(scope, 'a[data-testid="AppTabBar_Profile_Link"]');
    if (profileLink) {
      const h = parseProfileHref(profileLink.getAttribute('href'));
      if (h) return h;
    }
    const switcher = safeQuery(scope, '[data-testid="SideNav_AccountSwitcher_Button"]');
    if (switcher) {
      const m = (switcher.textContent || '').match(/@([A-Za-z0-9_]{1,15})\b/);
      if (m && !RESERVED_ROUTES.has(m[1].toLowerCase())) return m[1].toLowerCase();
    }

    // Tier 2: x-web sidebar / dock / navigation profile link
    const navLinks = safeQueryAll(scope, 'nav a[href^="/"], header a[href^="/"], [data-slot="xds-dock"] a[href^="/"]');
    for (const link of navLinks) {
      const label = (link.getAttribute('aria-label') || link.textContent || '').trim();
      if (/^(?:profile|个人资料|個人資料|プロフィール|프로필|perfil|profil)$/i.test(label) ||
          safeQuery(link, 'svg use[href*="icon-person"], svg[data-icon*="icon-person"]')) {
        const h = parseProfileHref(link.getAttribute('href'));
        if (h) return h;
      }
    }

    // Tier 3: x-web account switcher button in nav/header/aside/dock
    const accountButtons = safeQueryAll(
      scope,
      'header button, nav button, [data-slot="xds-dock"] button, button[aria-label*="Account" i], button[aria-label*="账号"], button[aria-label*="アカウント"]'
    );
    for (const btn of accountButtons) {
      const m = (btn.textContent || '').match(/@([A-Za-z0-9_]{1,15})\b/);
      if (m && !RESERVED_ROUTES.has(m[1].toLowerCase())) return m[1].toLowerCase();
    }

    return '';
  }

  /* ------------------------------------------------------- full extraction */

  function cleanMediaOnlyFallbackText(text) {
    return String(text || '').replace(/https?:\/\/t\.co\/[A-Za-z0-9]+/g, '').trim();
  }

  function extractFacts(article, shared, graphqlTweet) {
    const S = shared || (typeof globalThis !== 'undefined' ? globalThis.FeedSieveShared : null);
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

    const quoteRoot = findQuoteRoot(article);
    const slots = getAriaSlots(article, quoteRoot);
    const statusInfo = extractStatusInfo(article, quoteRoot, slots);
    const author = extractAuthor(article, quoteRoot, slots, statusInfo);
    const texts = extractTexts(article, quoteRoot, slots, author.authorBlock);
    const flags = extractFlags(article, quoteRoot, slots);
    const mediaLinks = extractMediaAndLinks(article, quoteRoot, slots, texts.mainTextEl, texts.text);

    const legacyUserNames = safeQueryAll(article, '[data-testid="User-Name"]').filter((el) =>
      ownedByArticle(el, article, null)
    );

    let text = texts.text;
    let quotedText = texts.quotedText;
    let authorHandle = author.authorHandle;
    let authorVerified = author.authorVerified;
    let isQuote = !!quoteRoot || !!quotedText || legacyUserNames.length > 1;
    let isReply = flags.isReply;
    let isRepost = flags.isRepost;
    let isPromoted = flags.isPromoted;
    let hasMedia = mediaLinks.hasMedia;
    let hasLink = mediaLinks.hasLink;

    // GraphQL fallback: if DOM changes break extraction for any field while
    // tweetId is known, recover from passively harvested GraphQL metadata.
    const gql = graphqlTweet && typeof graphqlTweet === 'object' ? graphqlTweet : null;
    if (gql) {
      if (!isReply && gql.replyToId) isReply = true;
      if (!isRepost && gql.isRepost === true) isRepost = true;
      if (!isQuote && gql.isQuote === true) isQuote = true;
      if (!isPromoted && gql.isPromoted === true) isPromoted = true;
      if (!hasMedia && gql.hasMedia === true) hasMedia = true;
      if (!hasLink && gql.hasLink === true) hasLink = true;
      if (!quotedText && typeof gql.quotedText === 'string' && gql.quotedText) {
        quotedText = gql.quotedText;
        isQuote = true;
      }
      if (!text && !texts.mainTextEl && typeof gql.text === 'string' && gql.text) {
        // Avoid turning a media/quote-only tweet with a trailing t.co link into text.
        if (cleanMediaOnlyFallbackText(gql.text).length > 0 || (!hasMedia && !isQuote)) {
          text = gql.text;
        }
      }
      if (!authorHandle && typeof gql.authorHandle === 'string' && HANDLE_RE.test(gql.authorHandle)) {
        authorHandle = gql.authorHandle.toLowerCase();
      }
      if (!authorVerified && gql.authorVerified === true) authorVerified = true;
    }

    const analysis = S && typeof S.analyzeText === 'function'
      ? S.analyzeText(text)
      : { textLanguage: 'none', charCount: text.length, letterCount: 0 };

    const tweetId = statusInfo.tweetId || '';
    const key = tweetId
      ? 'id:' + tweetId
      : 'sig:' + authorHandle + '|' + (S && typeof S.hashString === 'function' ? S.hashString(text + '\u0000' + quotedText) : text.length);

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
    facts.socialContext = flags.socialContext;
    facts.authorHandle = authorHandle;
    facts.authorVerified = authorVerified;
    facts.key = key;
    facts.tweetId = tweetId;
    return facts;
  }

  return {
    CONTENT_SELECTOR,
    RESERVED_ROUTES,
    HANDLE_RE,
    detectLayout,
    isInsideComposer,
    isEmbeddedQuoteArticle,
    isTweetArticle,
    findTweetArticles,
    closestTweetArticle,
    ownedByArticle,
    getAriaSlots,
    findQuoteRoot,
    extractVisibleText,
    parseStatusHref,
    extractStatusInfo,
    parseProfileHref,
    extractHandleFromElement,
    hasVerifiedBadge,
    extractAuthor,
    extractTexts,
    extractFlags,
    extractMediaAndLinks,
    findActionBar,
    detectOwnHandle,
    extractFacts
  };
});
