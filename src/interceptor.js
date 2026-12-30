/*
 * Feed Sieve X — page-world interceptor (MAIN world, document_start).
 *
 * Supports both X's classic responsive-web (rweb) client and its rewritten
 * x-web (React + Relay) client:
 *   1. Passive: read GraphQL responses X already receives (both `/i/api/graphql`
 *      and `api.x.com/graphql`), pulling out user follow relationships, tweet
 *      metadata (text, reply parent ID, quote, author, media/link/promoted flags)
 *      and logged-in viewer handle. No extra requests are made for this.
 *   2. Active: when the content script asks about an author whose follow
 *      status is still unknown, perform a paced `UserByScreenName` GraphQL
 *      request using the signed-in X session. Supports both x-web Relay
 *      persisted queries (`screenName`) and legacy rweb queries (`screen_name`).
 *      Query IDs and parameters are learned from X's live traffic with bundle
 *      scanning and static fallbacks as recovery.
 *
 * The page is never slowed down or broken by interception failures: every
 * hook catches and ignores its own errors.
 */
(() => {
  'use strict';

  const APP = 'feed-sieve';
  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const X_API_HOSTS = new Set(['x.com', 'twitter.com', 'api.x.com', 'api.twitter.com', 'mobile.x.com', 'mobile.twitter.com']);
  const GRAPHQL_RE = /\/(?:i\/api\/(?:\d+(?:\.\d+)?\/)?)?graphql\/([^/?#]+)\/([A-Za-z0-9_]+)/;
  const FRIENDSHIP_RE = /\/(?:i\/api\/)?1\.1\/friendships\/(create|destroy)\.json/;
  const FOLLOW_OP_RE = /^(?:Follow|Unfollow|FollowUser|UnfollowUser|CreateFriendship|DestroyFriendship)$/i;
  const UNFOLLOW_OP_RE = /^(?:Unfollow|UnfollowUser|DestroyFriendship)$/i;

  const BEARER_FALLBACK =
    'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

  // Live x-web Relay persisted query fallback (verified 2026-12-30).
  const XWEB_QUERY_ID = 'gFItwaarqCVk6mXBeVywRA';
  const XWEB_FALLBACK_VARIABLES = {
    screenName: '',
    withIdentity: false,
    __relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider: false,
    __relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider: true
  };

  // Classic rweb fallback.
  const LEGACY_QUERY_ID = 'AMIBMjtxEEATh4z8V9GtRg';
  const FALLBACK_FEATURES = {
    hidden_profile_subscriptions_enabled: true,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: true,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    subscriptions_verification_info_is_identity_verified_enabled: true,
    subscriptions_verification_info_verified_since_enabled: true,
    highlights_tweets_tab_ui_enabled: true,
    responsive_web_twitter_article_notes_tab_enabled: true,
    subscriptions_feature_can_gift_premium: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true
  };
  const FALLBACK_FIELD_TOGGLES = { withPayments: false, withAuxiliaryUserLabels: true };
  const FALLBACK_VARIABLES = { screen_name: '', withGrokTranslatedBio: true };

  const LS_META_KEY = 'feed-sieve:meta:v1';
  const MAX_JSON_BYTES = 8 * 1024 * 1024;
  const MAX_HARVEST_NODES = 60000;
  const MAX_BUFFERED_USERS = 5000;
  const MAX_BUFFERED_TWEETS = 1500;
  const MAX_ID_MAP = 5000;

  // Active lookup pacing. Conservative on purpose.
  const MIN_LOOKUP_INTERVAL_MS = 1200;
  const MAX_LOOKUPS_PER_MINUTE = 20;
  const RATE_LIMIT_PAUSE_MS = 2 * 60 * 1000;

  const pageWin = window;
  const origin = location.origin;
  const origFetch = typeof pageWin.fetch === 'function' ? pageWin.fetch.bind(pageWin) : null;

  /* ------------------------------------------------------------ messaging */

  function post(message) {
    try {
      pageWin.postMessage(Object.assign({ source: APP }, message), origin);
    } catch {
      /* ignore */
    }
  }

  /* ----------------------------------------------------- relationship store */

  /** handle (lowercase) -> { following, followedBy } */
  const relationsBuffer = new Map();
  /** tweet id -> { text, replyToId, quotedText?, authorHandle?, ... } */
  const tweetsBuffer = new Map();
  /** rest_id -> handle */
  const idToHandle = new Map();
  /** Logged-in viewer handle when observed in viewer GraphQL responses */
  let viewerHandle = '';

  function rememberId(restId, handle) {
    if (!restId || !handle) return;
    if (!idToHandle.has(restId) && idToHandle.size >= MAX_ID_MAP) {
      const oldest = idToHandle.keys().next().value;
      if (oldest !== undefined) idToHandle.delete(oldest);
    }
    idToHandle.set(restId, handle);
  }

  function unwrapUserObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (value.__typename === 'UserWithVisibilityResults' && value.user && typeof value.user === 'object') {
      return value.user;
    }
    if (value.user && typeof value.user === 'object' && !value.core && !value.legacy && !value.screen_name) {
      return value.user;
    }
    return value;
  }

  function extractUserScreenName(user) {
    if (!user || typeof user !== 'object') return '';
    const core = user.core && typeof user.core === 'object' ? user.core : null;
    const legacy = user.legacy && typeof user.legacy === 'object' ? user.legacy : null;
    const raw =
      (core && typeof core.screen_name === 'string' && core.screen_name) ||
      (legacy && typeof legacy.screen_name === 'string' && legacy.screen_name) ||
      (typeof user.screen_name === 'string' ? user.screen_name : '');
    return raw && HANDLE_RE.test(raw) ? raw.toLowerCase() : '';
  }

  function extractUserVerified(user) {
    if (!user || typeof user !== 'object') return false;
    if (user.is_blue_verified === true) return true;
    const legacy = user.legacy && typeof user.legacy === 'object' ? user.legacy : null;
    if (legacy && (legacy.verified === true || legacy.is_blue_verified === true)) return true;
    const ver = user.verification && typeof user.verification === 'object' ? user.verification : null;
    if (ver && (ver.verified === true || ver.is_blue_verified === true || !!ver.verified_type)) return true;
    return false;
  }

  /**
   * Extracts { handle, following, followedBy } from a user-looking object.
   * Returns null when the object does not carry a definitive follow flag.
   */
  function relationFromUserObject(value) {
    const target = unwrapUserObject(value);
    if (!target) return null;
    const handle = extractUserScreenName(target);
    if (!handle) return null;

    const legacy = target.legacy && typeof target.legacy === 'object' ? target.legacy : null;
    const rp = target.relationship_perspectives;
    let following;
    if (rp && typeof rp.following === 'boolean') following = rp.following;
    else if (typeof target.is_following === 'boolean') following = target.is_following;
    else if (legacy && typeof legacy.following === 'boolean') following = legacy.following;
    else if (typeof target.following === 'boolean') following = target.following;
    if (typeof following !== 'boolean') return null;

    let followedBy;
    if (rp && typeof rp.followed_by === 'boolean') followedBy = rp.followed_by;
    else if (typeof target.is_followed_by === 'boolean') followedBy = target.is_followed_by;
    else if (legacy && typeof legacy.followed_by === 'boolean') followedBy = legacy.followed_by;

    const restId = target.rest_id || (legacy && legacy.id_str) || '';
    if (restId) rememberId(String(restId), handle);
    return { handle, following, followedBy };
  }

  /** Recursively collects all user relations from a GraphQL response object. */
  function harvestObject(root) {
    const out = Object.create(null);
    if (!root || typeof root !== 'object') return out;
    const stack = [root];
    let visited = 0;
    while (stack.length && visited < MAX_HARVEST_NODES) {
      const node = stack.pop();
      visited += 1;
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          const item = node[i];
          if (item && typeof item === 'object') stack.push(item);
        }
        continue;
      }
      const rel = relationFromUserObject(node);
      if (rel) {
        out[rel.handle] = { following: rel.following, followedBy: rel.followedBy };
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const child = node[keys[i]];
        if (child && typeof child === 'object') stack.push(child);
      }
    }
    return out;
  }

  function unwrapTweetNode(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    if (node.__typename === 'TweetWithVisibilityResults' && node.tweet && typeof node.tweet === 'object') {
      return node.tweet;
    }
    if (node.tweet && typeof node.tweet === 'object' && !node.rest_id && !node.legacy) {
      return node.tweet;
    }
    return node;
  }

  function extractTweetTextOnly(node) {
    const t = unwrapTweetNode(node);
    if (!t) return '';
    const note =
      t.note_tweet &&
      t.note_tweet.note_tweet_results &&
      t.note_tweet.note_tweet_results.result &&
      t.note_tweet.note_tweet_results.result.text;
    if (typeof note === 'string' && note) return note;
    const legacy = t.legacy && typeof t.legacy === 'object' ? t.legacy : null;
    if (legacy && typeof legacy.full_text === 'string' && legacy.full_text) return legacy.full_text;
    if (typeof t.full_text === 'string' && t.full_text) return t.full_text;
    if ((t.__typename === 'Tweet' || t.core || legacy) && typeof t.text === 'string' && t.text) return t.text;
    return '';
  }

  function tweetFromObject(rawNode) {
    const node = unwrapTweetNode(rawNode);
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const restId = node.rest_id;
    if (typeof restId !== 'string' && typeof restId !== 'number') return null;
    const idStr = String(restId);
    if (!/^\d+$/.test(idStr)) return null;

    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
    const isTweetShape =
      node.__typename === 'Tweet' ||
      !!(legacy && (typeof legacy.full_text === 'string' || legacy.in_reply_to_status_id_str || legacy.entities)) ||
      !!node.note_tweet ||
      !!node.reply_to_results ||
      !!node.quoted_tweet_results ||
      !!(node.core && node.core.user_results);
    if (!isTweetShape) return null;

    const text = extractTweetTextOnly(node);

    // Reply parent ID: legacy (`legacy.in_reply_to_status_id_str`) + x-web (`reply_to_results`)
    const replyRaw =
      (legacy && (legacy.in_reply_to_status_id_str || legacy.in_reply_to_status_id)) ||
      (node.reply_to_results &&
        (node.reply_to_results.rest_id ||
          (node.reply_to_results.result &&
            (node.reply_to_results.result.rest_id ||
              (node.reply_to_results.result.tweet && node.reply_to_results.result.tweet.rest_id))))) ||
      '';
    const replyToId = replyRaw && /^\d+$/.test(String(replyRaw)) ? String(replyRaw) : '';

    // Quoted tweet: x-web (`quoted_tweet_results`) + legacy (`quoted_status_result`)
    const quotedRes =
      (node.quoted_tweet_results && node.quoted_tweet_results.result) ||
      (node.quoted_status_result && node.quoted_status_result.result) ||
      null;
    const quotedText = quotedRes ? extractTweetTextOnly(quotedRes).slice(0, 2000) : '';
    const isQuote = !!(
      quotedRes ||
      quotedText ||
      (legacy && (legacy.is_quote_status === true || legacy.quoted_status_id_str || legacy.quoted_status_permalink))
    );

    // Author handle & verification
    const userResult = node.core && node.core.user_results && node.core.user_results.result;
    const authorObj = unwrapUserObject(userResult);
    const authorHandle = extractUserScreenName(authorObj);
    const authorVerified = extractUserVerified(authorObj);

    const isRepost = !!(legacy && legacy.retweeted_status_results && legacy.retweeted_status_results.result);
    const isPromoted = !!(node.is_paid_promotion === true || node.promotedMetadata || node.promoted_metadata);

    const entities = (legacy && legacy.entities) || null;
    const extEntities = (legacy && legacy.extended_entities) || null;
    const hasMedia = !!(
      (Array.isArray(node.media_entities2) && node.media_entities2.length > 0) ||
      (Array.isArray(node.media_entities_results) && node.media_entities_results.length > 0) ||
      (extEntities && Array.isArray(extEntities.media) && extEntities.media.length > 0) ||
      (entities && Array.isArray(entities.media) && entities.media.length > 0)
    );
    const hasLink = !!(
      (entities && Array.isArray(entities.urls) && entities.urls.length > 0) ||
      (Array.isArray(node.url_entities) && node.url_entities.length > 0) ||
      (node.card && typeof node.card === 'object')
    );

    if (!text && !replyToId && !quotedText && !authorHandle && !hasMedia && !isPromoted) return null;

    const record = {
      id: idStr,
      text: text.slice(0, 4000),
      replyToId
    };
    if (quotedText) record.quotedText = quotedText;
    if (authorHandle) record.authorHandle = authorHandle;
    if (authorVerified) record.authorVerified = true;
    if (isRepost) record.isRepost = true;
    if (isQuote) record.isQuote = true;
    if (isPromoted) record.isPromoted = true;
    if (hasMedia) record.hasMedia = true;
    if (hasLink) record.hasLink = true;
    return record;
  }

  /** Collects tweet id, text, parent id and fallback metadata from GraphQL responses. */
  function harvestTweetsObject(root) {
    const out = Object.create(null);
    if (!root || typeof root !== 'object') return out;
    const stack = [root];
    let visited = 0;
    while (stack.length && visited < MAX_HARVEST_NODES) {
      const node = stack.pop();
      visited += 1;
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
        }
        continue;
      }
      const tweet = tweetFromObject(node);
      if (tweet) {
        const prev = out[tweet.id];
        if (!prev || (tweet.text && !prev.text) || (tweet.replyToId && !prev.replyToId)) {
          const merged = Object.assign({}, prev || {}, tweet);
          delete merged.id;
          out[tweet.id] = merged;
        }
      }
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const child = node[keys[i]];
        if (child && typeof child === 'object') stack.push(child);
      }
    }
    return out;
  }

  function harvestViewerHandle(root) {
    if (!root || typeof root !== 'object') return '';
    const data = root.data && typeof root.data === 'object' ? root.data : root;
    const candidates = [
      data.viewer && data.viewer.user_results && data.viewer.user_results.result,
      data.viewer_v2 && data.viewer_v2.user_results && data.viewer_v2.user_results.result,
      data.viewer && data.viewer.user,
      data.authenticated_user
    ];
    for (const c of candidates) {
      const u = unwrapUserObject(c);
      const h = extractUserScreenName(u);
      if (h) return h;
    }
    return '';
  }

  function rememberViewer(handle) {
    if (!handle || !HANDLE_RE.test(handle)) return;
    const normalized = handle.toLowerCase();
    if (normalized === viewerHandle) return;
    viewerHandle = normalized;
    post({ type: 'viewer', handle: normalized });
  }

  function rememberTweets(tweets) {
    const fresh = Object.create(null);
    let count = 0;
    for (const id of Object.keys(tweets || {})) {
      const tweet = tweets[id];
      if (!tweet || typeof tweet.text !== 'string') continue;
      const prev = tweetsBuffer.get(id);
      const value = {
        text: (tweet.text || (prev && prev.text) || '').slice(0, 4000),
        replyToId: tweet.replyToId ? String(tweet.replyToId) : (prev && prev.replyToId) || ''
      };
      if (tweet.quotedText || (prev && prev.quotedText)) value.quotedText = (tweet.quotedText || prev.quotedText).slice(0, 2000);
      if (tweet.authorHandle || (prev && prev.authorHandle)) value.authorHandle = tweet.authorHandle || prev.authorHandle;
      if (tweet.authorVerified || (prev && prev.authorVerified)) value.authorVerified = true;
      if (tweet.isRepost || (prev && prev.isRepost)) value.isRepost = true;
      if (tweet.isQuote || (prev && prev.isQuote)) value.isQuote = true;
      if (tweet.isPromoted || (prev && prev.isPromoted)) value.isPromoted = true;
      if (tweet.hasMedia || (prev && prev.hasMedia)) value.hasMedia = true;
      if (tweet.hasLink || (prev && prev.hasLink)) value.hasLink = true;

      const changed =
        !prev ||
        prev.text !== value.text ||
        prev.replyToId !== value.replyToId ||
        prev.quotedText !== value.quotedText ||
        prev.authorHandle !== value.authorHandle ||
        !!prev.isPromoted !== !!value.isPromoted;
      if (!tweetsBuffer.has(id) && tweetsBuffer.size >= MAX_BUFFERED_TWEETS) {
        const oldest = tweetsBuffer.keys().next().value;
        if (oldest !== undefined) tweetsBuffer.delete(oldest);
      }
      tweetsBuffer.set(id, value);
      if (changed) {
        fresh[id] = value;
        count += 1;
      }
    }
    if (count > 0) post({ type: 'tweets', tweets: fresh });
    return count;
  }

  function rememberRelations(users) {
    const fresh = Object.create(null);
    let count = 0;
    for (const handle of Object.keys(users || {})) {
      const rel = users[handle];
      if (!rel || typeof rel.following !== 'boolean') continue;
      const value = { following: rel.following };
      if (typeof rel.followedBy === 'boolean') value.followedBy = rel.followedBy;
      const prev = relationsBuffer.get(handle);
      const changed =
        !prev || prev.following !== value.following || prev.followedBy !== value.followedBy;
      if (!relationsBuffer.has(handle) && relationsBuffer.size >= MAX_BUFFERED_USERS) {
        const oldest = relationsBuffer.keys().next().value;
        if (oldest !== undefined) relationsBuffer.delete(oldest);
      }
      relationsBuffer.set(handle, value);
      if (changed) {
        fresh[handle] = value;
        count += 1;
      }
    }
    if (count > 0) post({ type: 'relations', users: fresh });
    return count;
  }

  function harvestAndRemember(data) {
    const users = harvestObject(data);
    rememberRelations(users);
    const tweets = harvestTweetsObject(data);
    rememberTweets(tweets);
    const viewer = harvestViewerHandle(data);
    if (viewer) rememberViewer(viewer);
    return users;
  }

  function publishText(text) {
    if (typeof text !== 'string' || text.length > MAX_JSON_BYTES) return;
    // Cheap pre-filter: skip JSON.parse for telemetry/config responses that
    // cannot carry user relationships, tweets, or viewer identity.
    if (
      !text.includes('relationship_perspectives') &&
      !text.includes('"following"') &&
      !text.includes('"is_following"') &&
      !text.includes('"full_text"') &&
      !text.includes('"tweet_results"') &&
      !text.includes('"reply_to_results"') &&
      !text.includes('"quoted_tweet_results"') &&
      !text.includes('"viewer"') &&
      !text.includes('"viewer_v2"')
    ) {
      return;
    }
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      return;
    }
    harvestAndRemember(data);
  }

  /* --------------------------------------------------- intercepted requests */

  let bearer = null;

  function captureBearer(value) {
    if (typeof value !== 'string') return;
    const v = value.trim();
    if (v.length > 30 && /^Bearer\s+/i.test(v)) bearer = v.replace(/^Bearer\s+/i, '');
  }

  function getHeader(headers, name) {
    if (!headers) return '';
    try {
      if (typeof headers.get === 'function') return headers.get(name) || '';
      const lower = name.toLowerCase();
      if (Array.isArray(headers)) {
        const hit = headers.find((pair) => String(pair[0]).toLowerCase() === lower);
        return hit ? String(hit[1]) : '';
      }
      if (typeof headers === 'object') {
        const key = Object.keys(headers).find((k) => k.toLowerCase() === lower);
        return key ? String(headers[key]) : '';
      }
    } catch {
      /* ignore */
    }
    return '';
  }

  function parseUrl(url) {
    try {
      return new URL(String(url), location.href);
    } catch {
      return null;
    }
  }

  function isXApiUrl(urlObj) {
    if (!urlObj) return false;
    if (urlObj.origin === origin) return true;
    return X_API_HOSTS.has(urlObj.hostname.toLowerCase());
  }

  function paramsFromBody(body) {
    if (!body) return null;
    if (typeof body === 'string') {
      try {
        const json = JSON.parse(body);
        if (json && typeof json === 'object') return json;
      } catch {
        /* not JSON */
      }
      try {
        return new URLSearchParams(body);
      } catch {
        return null;
      }
    }
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body;
    if (typeof FormData !== 'undefined' && body instanceof FormData) return body;
    return null;
  }

  function readParam(params, name) {
    if (!params) return null;
    try {
      if (typeof params.get === 'function') return params.get(name);
      if (typeof params === 'object' && Object.prototype.hasOwnProperty.call(params, name)) {
        return params[name];
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  /* ----------------------------------------------------- query-id/features */

  let savedMeta = loadSavedMeta();
  let liveUserMeta = null;
  let workingMeta = null;

  function detectMetaMode(raw) {
    if (raw && (raw.mode === 'x-web' || raw.mode === 'legacy')) return raw.mode;
    const vars = raw && raw.variables;
    if (vars && typeof vars === 'object' && Object.prototype.hasOwnProperty.call(vars, 'screenName')) {
      return 'x-web';
    }
    return 'legacy';
  }

  function sanitizeMeta(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.queryId !== 'string' || !/^[A-Za-z0-9_-]{8,}$/.test(raw.queryId)) return null;
    const mode = detectMetaMode(raw);
    if (mode === 'x-web') {
      const variables =
        raw.variables && typeof raw.variables === 'object' && !Array.isArray(raw.variables)
          ? Object.assign({}, raw.variables)
          : Object.assign({}, XWEB_FALLBACK_VARIABLES);
      return {
        mode: 'x-web',
        queryId: raw.queryId,
        features: null,
        fieldToggles: null,
        variables,
        endpoint: raw.endpoint === 'api' ? 'api' : 'proxy'
      };
    }
    const features =
      raw.features && typeof raw.features === 'object' && !Array.isArray(raw.features)
        ? Object.assign({}, raw.features)
        : Object.assign({}, FALLBACK_FEATURES);
    const fieldToggles =
      raw.fieldToggles && typeof raw.fieldToggles === 'object' && !Array.isArray(raw.fieldToggles)
        ? Object.assign({}, raw.fieldToggles)
        : Object.assign({}, FALLBACK_FIELD_TOGGLES);
    const variables =
      raw.variables && typeof raw.variables === 'object' && !Array.isArray(raw.variables)
        ? Object.assign({}, raw.variables)
        : Object.assign({}, FALLBACK_VARIABLES);
    return { mode: 'legacy', queryId: raw.queryId, features, fieldToggles, variables, endpoint: 'proxy' };
  }

  function loadSavedMeta() {
    try {
      const raw = pageWin.localStorage.getItem(LS_META_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return null;
      if (parsed.savedAt && Date.now() - parsed.savedAt > 7 * 24 * 60 * 60 * 1000) return null;
      return sanitizeMeta(parsed);
    } catch {
      return null;
    }
  }

  let saveMetaTimer = 0;
  function saveMeta(meta) {
    if (!meta) return;
    clearTimeout(saveMetaTimer);
    saveMetaTimer = setTimeout(() => {
      try {
        pageWin.localStorage.setItem(
          LS_META_KEY,
          JSON.stringify({
            mode: meta.mode,
            queryId: meta.queryId,
            features: meta.features,
            fieldToggles: meta.fieldToggles,
            variables: meta.variables,
            endpoint: meta.endpoint,
            savedAt: Date.now()
          })
        );
      } catch {
        /* storage may be unavailable */
      }
    }, 100);
  }

  function parseJsonParam(value) {
    if (typeof value !== 'string' || !value) return null;
    try {
      const parsed = JSON.parse(value);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  /**
   * Learns the live UserByScreenName query parameters from X's own request.
   * Supports both legacy (`screen_name` + features/fieldToggles) and x-web Relay
   * (`screenName` + `__relay_internal__pv__*`).
   */
  function recordUserLookupRequest(urlObj, qid, queryParams, bodyParams) {
    const variables = parseJsonParam(readParam(queryParams, 'variables'));
    const features = parseJsonParam(readParam(queryParams, 'features'));
    const fieldToggles = parseJsonParam(readParam(queryParams, 'fieldToggles'));
    const bodyFeatures =
      bodyParams && typeof bodyParams === 'object' && !Array.isArray(bodyParams)
        ? bodyParams.features
        : null;
    const bodyVariables =
      bodyParams && typeof bodyParams === 'object' && !Array.isArray(bodyParams)
        ? bodyParams.variables
        : null;
    const bodyToggles =
      bodyParams && typeof bodyParams === 'object' && !Array.isArray(bodyParams)
        ? bodyParams.fieldToggles
        : null;

    const vars = variables || bodyVariables || null;
    const isXweb =
      (vars && Object.prototype.hasOwnProperty.call(vars, 'screenName')) ||
      (!features && !bodyFeatures && urlObj && urlObj.hostname === 'api.x.com');
    const meta = sanitizeMeta({
      mode: isXweb ? 'x-web' : 'legacy',
      queryId: qid,
      features: isXweb ? null : features || bodyFeatures || FALLBACK_FEATURES,
      fieldToggles: isXweb ? null : fieldToggles || bodyToggles || FALLBACK_FIELD_TOGGLES,
      variables: vars || (isXweb ? XWEB_FALLBACK_VARIABLES : FALLBACK_VARIABLES),
      endpoint: urlObj && urlObj.hostname === 'api.x.com' ? 'api' : 'proxy'
    });
    if (!meta) return null;
    const finalVars = meta.variables;
    if (
      !finalVars ||
      (!Object.prototype.hasOwnProperty.call(finalVars, 'screen_name') &&
        !Object.prototype.hasOwnProperty.call(finalVars, 'screenName') &&
        !Object.keys(finalVars).length)
    ) {
      return meta;
    }
    liveUserMeta = meta;
    saveMeta(meta);
    return meta;
  }

  function recordGraphQLSuccessMeta(meta) {
    if (!meta) return;
    workingMeta = meta;
    savedMeta = meta;
    saveMeta(meta);
  }

  function parseFollowMeta(operation, urlObj, bodyParams, queryParams) {
    if (!FOLLOW_OP_RE.test(operation)) return null;
    const variables = parseJsonParam(readParam(queryParams, 'variables'));
    const bodyVars =
      bodyParams && typeof bodyParams === 'object' && !Array.isArray(bodyParams)
        ? bodyParams.variables
        : null;
    const vars = Object.assign({}, bodyVars || {}, variables || {});
    const screenName = vars.screen_name || vars.screenName;
    const userId = vars.user_id || vars.userId || vars.target_user_id || vars.targetUserId || vars.id;
    return {
      followOp: true,
      following: !UNFOLLOW_OP_RE.test(operation),
      handle: typeof screenName === 'string' && HANDLE_RE.test(screenName) ? screenName.toLowerCase() : null,
      userId: userId !== undefined && userId !== null ? String(userId) : null
    };
  }

  function parseFriendshipMeta(action, queryParams, bodyParams) {
    const params = bodyParams;
    const handleRaw =
      readParam(queryParams, 'screen_name') ||
      readParam(params, 'screen_name') ||
      readParam(params, 'screenName') ||
      '';
    const userIdRaw =
      readParam(queryParams, 'user_id') ||
      readParam(params, 'user_id') ||
      readParam(params, 'userId') ||
      '';
    const handle = typeof handleRaw === 'string' && HANDLE_RE.test(handleRaw) ? handleRaw.toLowerCase() : null;
    return {
      friendship: true,
      following: action === 'create',
      handle,
      userId: userIdRaw ? String(userIdRaw) : null
    };
  }

  function sniffRequest(url, method, headers, body) {
    const out = {};
    try {
      const auth = getHeader(headers, 'authorization');
      if (auth) captureBearer(auth);

      const urlObj = parseUrl(url);
      if (!urlObj || !isXApiUrl(urlObj)) return out;
      const fullUrl = urlObj.pathname + urlObj.search;
      const queryParams = urlObj.searchParams;
      const bodyParams = paramsFromBody(body);

      const friendship = fullUrl.match(FRIENDSHIP_RE);
      if (friendship) {
        Object.assign(out, parseFriendshipMeta(friendship[1], queryParams, bodyParams));
        out.graphql = false;
        return out;
      }

      const graph = fullUrl.match(GRAPHQL_RE);
      if (!graph) return out;
      out.graphql = true;
      out.operation = graph[2];
      out.queryId = graph[1];

      if (graph[2] === 'UserByScreenName') {
        recordUserLookupRequest(urlObj, graph[1], queryParams, bodyParams);
      }
      const followMeta = parseFollowMeta(graph[2], urlObj, bodyParams, queryParams);
      if (followMeta) Object.assign(out, followMeta);
    } catch {
      /* ignore */
    }
    return out;
  }

  function resolveMetaHandle(meta, responseData) {
    if (meta.handle) return meta.handle;
    if (meta.userId && idToHandle.has(meta.userId)) return idToHandle.get(meta.userId);
    try {
      const rp = responseData && responseData.relationship_perspectives;
      if (rp && typeof responseData.screen_name === 'string' && HANDLE_RE.test(responseData.screen_name)) {
        return responseData.screen_name.toLowerCase();
      }
      const stack = [responseData];
      let visited = 0;
      while (stack.length && visited < 200) {
        const node = stack.pop();
        visited += 1;
        if (!node || typeof node !== 'object') continue;
        if (!Array.isArray(node) && typeof node.screen_name === 'string' && HANDLE_RE.test(node.screen_name)) {
          if (node.following === meta.following || typeof node.following === 'boolean') {
            return node.screen_name.toLowerCase();
          }
        }
        if (Array.isArray(node)) {
          for (let i = 0; i < node.length; i += 1) if (node[i] && typeof node[i] === 'object') stack.push(node[i]);
        } else {
          for (const key of Object.keys(node)) {
            const child = node[key];
            if (child && typeof child === 'object') stack.push(child);
          }
        }
      }
    } catch {
      /* ignore */
    }
    return null;
  }

  function applyFollowSuccess(meta, data, ok) {
    if (!ok || !meta) return;
    const handle = resolveMetaHandle(meta, data);
    if (!handle) return;
    rememberRelations({ [handle]: { following: meta.following } });
  }

  /* --------------------------------------------------------------- fetch */

  if (origFetch) {
    pageWin.fetch = function (input, init) {
      let meta = {};
      try {
        let url = '';
        let method = 'GET';
        let headers = null;
        if (typeof input === 'string' || (typeof URL !== 'undefined' && input instanceof URL)) {
          url = String(input);
        } else if (input && typeof input.url === 'string') {
          url = input.url;
          method = input.method || 'GET';
          headers = input.headers || null;
        }
        if (init) {
          if (init.method) method = init.method;
          if (init.headers) headers = init.headers;
        }
        meta = sniffRequest(url, method, headers, init ? init.body : null);
      } catch {
        meta = {};
      }

      const promise = origFetch.apply(this, arguments);
      try {
        const wantsJson = meta.graphql || meta.friendship || meta.followOp;
        if (wantsJson && promise && typeof promise.then === 'function') {
          promise
            .then((response) => {
              try {
                if (!response || typeof response.clone !== 'function') return;
                response
                  .clone()
                  .text()
                  .then((text) => {
                    if (meta.graphql) publishText(text);
                    if (meta.friendship || meta.followOp) {
                      let data = null;
                      try {
                        if (typeof text === 'string' && text.length <= MAX_JSON_BYTES) data = JSON.parse(text);
                      } catch {
                        /* ignore */
                      }
                      if (data) {
                        if (meta.graphql) harvestAndRemember(data);
                        applyFollowSuccess(meta, data, !!response.ok);
                      } else {
                        applyFollowSuccess(meta, null, !!response.ok);
                      }
                    }
                  })
                  .catch(() => {});
              } catch {
                /* ignore */
              }
            })
            .catch(() => {});
        }
      } catch {
        /* ignore */
      }
      return promise;
    };
  }

  /* --------------------------------------------------------- XMLHttpRequest */

  try {
    const XHR = pageWin.XMLHttpRequest;
    if (XHR && XHR.prototype) {
      const origOpen = XHR.prototype.open;
      const origSetHeader = XHR.prototype.setRequestHeader;
      const origSend = XHR.prototype.send;

      XHR.prototype.open = function (method, url) {
        try {
          this.__feedSieve = { method: method || 'GET', url: String(url), body: null };
        } catch {
          /* ignore */
        }
        return origOpen.apply(this, arguments);
      };

      XHR.prototype.setRequestHeader = function (name, value) {
        try {
          if (/^authorization$/i.test(String(name))) captureBearer(String(value));
        } catch {
          /* ignore */
        }
        return origSetHeader.apply(this, arguments);
      };

      XHR.prototype.send = function (body) {
        try {
          const info = this.__feedSieve;
          if (info) {
            info.body = body;
            const meta = sniffRequest(info.url, info.method, null, body);
            if (meta.graphql || meta.friendship || meta.followOp) {
              this.addEventListener('load', () => {
                try {
                  const status = this.status;
                  let data = null;
                  if (this.responseType === 'json') {
                    data = this.response;
                  } else if (this.responseType === '' || this.responseType === 'text') {
                    const text = this.responseText;
                    if (typeof text === 'string' && text.length <= MAX_JSON_BYTES) {
                      try {
                        data = JSON.parse(text);
                      } catch {
                        data = null;
                      }
                    }
                  }
                  if (data) {
                    if (meta.graphql) harvestAndRemember(data);
                    if (meta.friendship || meta.followOp) {
                      applyFollowSuccess(meta, data, status >= 200 && status < 300);
                    }
                  } else if (meta.friendship || meta.followOp) {
                    applyFollowSuccess(meta, null, status >= 200 && status < 300);
                  }
                } catch {
                  /* ignore */
                }
              });
            }
          }
        } catch {
          /* ignore */
        }
        return origSend.apply(this, arguments);
      };
    }
  } catch {
    /* ignore */
  }

  /* ------------------------------------------------------- bundle scanning */

  let bundleScanPromise = null;
  let bundleScanAt = 0;
  let bundleScanResult = null; // { queryId, mode }

  function extractUserLookupQid(text) {
    // x-web Relay persisted query formats:
    //   params:{id:`<qid>`,metadata:{},name:`UserByScreenName`,operationKind:`query`,...}
    //   {id:`<qid>`,name:`UserByScreenName`} (newer direct descriptor)
    const xwebPatterns = [
      /params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][\s\S]{0,160}?name\s*:\s*["'`]UserByScreenName["'`]/,
      /id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`](?:\s*,\s*metadata\s*:\s*\{[^}]*\})?\s*,\s*name\s*:\s*["'`]UserByScreenName["'`]/,
      /name\s*:\s*["'`]UserByScreenName["'`][\s\S]{0,160}?params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/,
      /name\s*:\s*["'`]UserByScreenName["'`]\s*,\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
    ];
    for (const pattern of xwebPatterns) {
      const match = pattern.exec(text);
      if (match) return { queryId: match[1], mode: 'x-web' };
    }
    const legacyPatterns = [
      /queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][^}]{0,400}?operationName\s*:\s*["'`]UserByScreenName["'`]/,
      /operationName\s*:\s*["'`]UserByScreenName["'`][^}]{0,400}?queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
    ];
    for (const pattern of legacyPatterns) {
      const match = pattern.exec(text);
      if (match) return { queryId: match[1], mode: 'legacy' };
    }
    return null;
  }

  function extractBearerFromText(text) {
    const m = String(text || '').match(/\b(AAAA[A-Za-z0-9%_-]{60,180})\b/);
    return m ? m[1] : null;
  }

  function collectBundleUrls() {
    const urls = new Set();
    try {
      const nodes = document.querySelectorAll('script[src], link[href][rel="modulepreload"], link[href][as="script"]');
      for (const node of nodes) {
        const raw = node.src || node.href || '';
        if (!raw) continue;
        if (!/^https:\/\/abs\.twimg\.com\//.test(raw)) continue;
        if (!/\.js(?:[?#]|$)/.test(raw)) continue;
        urls.add(raw);
      }
    } catch {
      /* ignore */
    }
    // Prefer startup/entry/main/client bundles where UserByScreenName & Bearer live.
    return Array.from(urls).sort((a, b) => {
      const score = (url) => {
        if (/\/startup[^/]*\.js/i.test(url)) return 0;
        if (/\/(?:entry-client|entry|main|client|loader|vendors|index)[^/]*\.js/i.test(url)) return 1;
        return 2;
      };
      return score(a) - score(b);
    });
  }

  function resolveChunkUrl(ref, fromUrl) {
    try {
      if (/^https?:\/\//.test(ref)) return ref;
      const base = new URL(fromUrl);
      if (ref.startsWith('/')) return base.origin + ref;
      if (ref.startsWith('assets/')) {
        const idx = fromUrl.lastIndexOf('/assets/');
        const root = idx >= 0 ? fromUrl.slice(0, idx + 1) : fromUrl.slice(0, fromUrl.lastIndexOf('/') + 1);
        return root + ref;
      }
      return new URL(ref, fromUrl).href;
    } catch {
      return null;
    }
  }

  function extractChunkRefs(text, fromUrl) {
    const out = [];
    const re = /["'`](?:\.\/)?(assets\/[A-Za-z0-9._-]+\.js|[A-Za-z0-9._-]+\.js)["'`]/g;
    let match;
    while ((match = re.exec(text))) {
      if (match[1].startsWith('assets/') || /^(?:chunk|startup|entry|main|vendors)[A-Za-z0-9._-]*\.js$/.test(match[1])) {
        const resolved = resolveChunkUrl(match[1], fromUrl);
        if (resolved && /^https:\/\/abs\.twimg\.com\//.test(resolved)) out.push(resolved);
      }
    }
    return out.sort((a, b) => (/\/startup/i.test(a) ? 0 : 1) - (/\/startup/i.test(b) ? 0 : 1));
  }

  async function fetchText(url) {
    if (!origFetch) return '';
    try {
      const response = await origFetch(url, { credentials: 'omit' });
      if (!response || !response.ok) return '';
      return await response.text();
    } catch {
      return '';
    }
  }

  function scanBundlesForUserQid() {
    if (bundleScanPromise) return bundleScanPromise;
    bundleScanPromise = (async () => {
      const initial = collectBundleUrls();
      if (initial.length === 0) {
        const html = await fetchText(origin + '/i/jf/');
        const re = /https:\/\/abs\.twimg\.com\/(?:responsive-web\/client-web|x-web\/x-web)\/[^"'\s<>]+\.js/g;
        let match;
        while ((match = re.exec(html))) initial.push(match[0]);
      }
      if (initial.length === 0) return null;

      const seen = new Set();
      const queue = initial.slice(0, 20);
      let weakResult = null;
      let scanned = 0;
      while (queue.length && scanned < 80) {
        const batch = queue.splice(0, 4);
        const texts = await Promise.all(
          batch.map(async (url) => {
            if (seen.has(url)) return null;
            seen.add(url);
            scanned += 1;
            return { url, text: await fetchText(url) };
          })
        );
        for (const item of texts) {
          if (!item || !item.text) continue;
          if (!bearer) {
            const b = extractBearerFromText(item.text);
            if (b) bearer = b;
          }
          const found = extractUserLookupQid(item.text);
          if (found) {
            // Prefer the full profile query, which selects relationship_perspectives.
            // Lightweight operation-name clones (e.g. delegate-groups member lookup)
            // lack relationship data and cannot serve follow-status lookups.
            if (found.mode !== 'x-web' || item.text.includes('relationship_perspectives')) return found;
            if (!weakResult) weakResult = found;
          }
          for (const ref of extractChunkRefs(item.text, item.url)) {
            if (!seen.has(ref) && queue.length < 220) queue.push(ref);
          }
        }
      }
      return weakResult;
    })()
      .then((result) => {
        bundleScanResult = result;
        bundleScanAt = Date.now();
        bundleScanPromise = null;
        return result;
      })
      .catch(() => {
        bundleScanPromise = null;
        return null;
      });
    return bundleScanPromise;
  }

  function getScannedQid(force) {
    if (!force && bundleScanAt && Date.now() - bundleScanAt < 10 * 60 * 1000) {
      return Promise.resolve(bundleScanResult);
    }
    if (bundleScanPromise) return bundleScanPromise;
    bundleScanPromise = null;
    return scanBundlesForUserQid();
  }

  /* ---------------------------------------------------------- active lookup */

  function csrfToken() {
    try {
      const match = document.cookie.match(/(?:^|;\s*)ct0=([^;]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch {
      return '';
    }
  }

  function isXwebPage() {
    try {
      if (document.documentElement && document.documentElement.dataset && document.documentElement.dataset.appVersion) {
        return true;
      }
      const scripts = document.querySelectorAll('script[src*="abs.twimg.com/x-web/"], link[href*="abs.twimg.com/x-web/"]');
      return scripts.length > 0;
    } catch {
      return false;
    }
  }

  function buildLookupUrl(meta, handle) {
    if (meta.mode === 'x-web') {
      const variables = Object.assign({}, XWEB_FALLBACK_VARIABLES, meta.variables || {});
      variables.screenName = handle;
      delete variables.screen_name;
      const base =
        meta.endpoint === 'api'
          ? 'https://api.x.com/graphql/'
          : origin + '/i/api/graphql/';
      return (
        base +
        encodeURIComponent(meta.queryId) +
        '/UserByScreenName?variables=' +
        encodeURIComponent(JSON.stringify(variables))
      );
    }
    const variables = Object.assign({}, meta.variables || FALLBACK_VARIABLES);
    variables.screen_name = handle;
    if (!Object.keys(meta.variables || {}).length) variables.withGrokTranslatedBio = true;
    const params = [
      'variables=' + encodeURIComponent(JSON.stringify(variables)),
      'features=' + encodeURIComponent(JSON.stringify(meta.features || FALLBACK_FEATURES)),
      'fieldToggles=' + encodeURIComponent(JSON.stringify(meta.fieldToggles || FALLBACK_FIELD_TOGGLES))
    ];
    return (
      origin +
      '/i/api/graphql/' +
      encodeURIComponent(meta.queryId) +
      '/UserByScreenName?' +
      params.join('&')
    );
  }

  function extractMissingFeatures(body) {
    const names = new Set();
    const addFromMessage = (message) => {
      const match = String(message || '').match(/cannot be null[:\s]+([A-Za-z0-9_,\s]+)/i);
      if (!match) return;
      for (const piece of match[1].split(',')) {
        const name = piece.trim();
        if (/^[A-Za-z0-9_]{2,80}$/.test(name)) names.add(name);
      }
    };
    try {
      if (body && Array.isArray(body.errors)) {
        for (const error of body.errors) addFromMessage(error && error.message);
      }
    } catch {
      /* ignore */
    }
    return Array.from(names).slice(0, 40);
  }

  async function lookupWithMeta(meta, handle) {
    const candidate = sanitizeMeta(meta);
    if (!candidate) return { ok: false, code: 'invalid_meta' };
    if (!csrfToken()) return { ok: false, code: 'no_csrf' };

    for (let attempt = 0; attempt < 3; attempt += 1) {
      let response;
      try {
        const url = buildLookupUrl(candidate, handle);
        response = await origFetch(url, {
          method: 'GET',
          credentials: 'include',
          headers: {
            authorization: 'Bearer ' + (bearer || BEARER_FALLBACK),
            'x-csrf-token': csrfToken(),
            'x-twitter-active-user': 'yes',
            'x-twitter-auth-type': 'OAuth2Session',
            'x-twitter-client-language': navigator.language || 'en',
            accept: 'application/json',
            'content-type': 'application/json'
          }
        });
      } catch (err) {
        return { ok: false, code: 'network', message: String((err && err.message) || err) };
      }

      if (response.status === 429) {
        let pauseMs = RATE_LIMIT_PAUSE_MS;
        try {
          const reset = Number(response.headers.get('x-rate-limit-reset'));
          if (Number.isFinite(reset)) {
            const until = reset * 1000;
            if (until > Date.now()) pauseMs = Math.min(Math.max(until - Date.now(), 15000), 15 * 60 * 1000);
          }
        } catch {
          /* ignore */
        }
        pausedUntil = Math.max(pausedUntil, Date.now() + pauseMs);
        return { ok: false, code: 'rate_limited', retryAfterMs: pauseMs };
      }

      if (response.status === 401) return { ok: false, code: 'unauthorized' };
      if (response.status === 403) return { ok: false, code: 'forbidden' };

      let text = '';
      try {
        text = await response.text();
      } catch {
        text = '';
      }
      let body = null;
      if (text && text.length <= MAX_JSON_BYTES) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }

      if (response.status === 400) {
        if (candidate.mode === 'legacy' && candidate.features) {
          const missing = extractMissingFeatures(body);
          if (missing.length > 0 && attempt < 2) {
            for (const name of missing) candidate.features[name] = true;
            continue;
          }
        }
        return { ok: false, code: 'bad_request', queryProblem: true, message: text.slice(0, 300) };
      }
      if (response.status === 404) {
        return { ok: false, code: 'not_found', queryProblem: true };
      }
      if (!response.ok) {
        return { ok: false, code: 'http_' + response.status, queryProblem: response.status >= 500 };
      }
      if (!body) return { ok: false, code: 'invalid_response' };

      const data = body && typeof body === 'object' ? body.data : null;
      const resultCandidates = [];
      if (data && typeof data === 'object') {
        if (data.user && data.user.result) resultCandidates.push(data.user.result);
        if (data.user_result_by_screen_name && data.user_result_by_screen_name.result) {
          resultCandidates.push(data.user_result_by_screen_name.result);
        }
      }
      for (const result of resultCandidates) {
        if (result && result.__typename === 'UserUnavailable') {
          return { ok: false, code: 'unavailable' };
        }
      }

      const users = harvestObject(body);
      rememberRelations(users);
      let rel = users[handle];
      if (!rel) {
        for (const result of resultCandidates) {
          const direct = relationFromUserObject(result);
          if (direct && direct.handle === handle) {
            rel = { following: direct.following, followedBy: direct.followedBy };
            break;
          }
        }
      }
      if (!rel) {
        const keys = Object.keys(users);
        if (keys.length === 1 && users[keys[0]] && typeof users[keys[0]].following === 'boolean') {
          rel = users[keys[0]];
        }
      }
      if (!rel) return { ok: false, code: 'missing_relationship' };
      return { ok: true, following: rel.following, followedBy: rel.followedBy, meta: candidate };
    }
    return { ok: false, code: 'bad_request', queryProblem: true };
  }

  async function lookupRelation(handle) {
    const candidates = [];
    const add = (meta) => {
      const clean = sanitizeMeta(meta);
      if (!clean) return;
      const key =
        clean.mode +
        '|' +
        clean.endpoint +
        '|' +
        clean.queryId +
        '|' +
        JSON.stringify(clean.features) +
        '|' +
        JSON.stringify(clean.fieldToggles) +
        '|' +
        JSON.stringify(clean.variables);
      if (candidates.some((c) => c.key === key)) return;
      candidates.push({ meta: clean, key });
    };

    add(workingMeta);
    add(liveUserMeta);
    add(savedMeta);

    const needScan = !workingMeta && !liveUserMeta && !savedMeta;
    const scanned = await getScannedQid(needScan);
    if (scanned && scanned.queryId) {
      if (scanned.mode === 'x-web') {
        add({ mode: 'x-web', queryId: scanned.queryId, variables: XWEB_FALLBACK_VARIABLES, endpoint: 'proxy' });
        add({ mode: 'x-web', queryId: scanned.queryId, variables: XWEB_FALLBACK_VARIABLES, endpoint: 'api' });
      } else {
        add({
          mode: 'legacy',
          queryId: scanned.queryId,
          features: FALLBACK_FEATURES,
          fieldToggles: FALLBACK_FIELD_TOGGLES,
          variables: FALLBACK_VARIABLES
        });
      }
    }

    const xwebFirst = isXwebPage();
    if (xwebFirst) {
      add({ mode: 'x-web', queryId: XWEB_QUERY_ID, variables: XWEB_FALLBACK_VARIABLES, endpoint: 'proxy' });
      add({ mode: 'x-web', queryId: XWEB_QUERY_ID, variables: XWEB_FALLBACK_VARIABLES, endpoint: 'api' });
      add({
        mode: 'legacy',
        queryId: LEGACY_QUERY_ID,
        features: FALLBACK_FEATURES,
        fieldToggles: FALLBACK_FIELD_TOGGLES,
        variables: FALLBACK_VARIABLES
      });
    } else {
      add({
        mode: 'legacy',
        queryId: LEGACY_QUERY_ID,
        features: FALLBACK_FEATURES,
        fieldToggles: FALLBACK_FIELD_TOGGLES,
        variables: FALLBACK_VARIABLES
      });
      add({ mode: 'x-web', queryId: XWEB_QUERY_ID, variables: XWEB_FALLBACK_VARIABLES, endpoint: 'proxy' });
    }

    if (candidates.length === 0) return { ok: false, code: 'no_candidate' };

    let lastError = { ok: false, code: 'all_candidates_failed' };
    for (const item of candidates.slice(0, 6)) {
      const result = await lookupWithMeta(item.meta, handle);
      if (result.ok) {
        if (result.meta) recordGraphQLSuccessMeta(result.meta);
        return result;
      }
      lastError = result;
      if (
        result.code === 'rate_limited' ||
        result.code === 'unauthorized' ||
        result.code === 'forbidden' ||
        result.code === 'no_csrf' ||
        result.code === 'network'
      ) {
        return result;
      }
      if (result.queryProblem) {
        if (savedMeta && savedMeta.queryId === item.meta.queryId) {
          savedMeta = null;
          try {
            pageWin.localStorage.removeItem(LS_META_KEY);
          } catch {
            /* ignore */
          }
        }
        if (workingMeta && workingMeta.queryId === item.meta.queryId) workingMeta = null;
        if (liveUserMeta && liveUserMeta.queryId === item.meta.queryId) liveUserMeta = null;
      }
    }
    return lastError;
  }

  /* ---------------------------------------------------------- lookup queue */

  const queued = new Map(); // handle -> {handle, requestIds: [], addedAt}
  const queue = [];
  let activeLookups = 0;
  let lastStartAt = 0;
  let pausedUntil = 0;
  let pumpTimer = 0;
  const recentStarts = [];

  const LOOKUP_CONCURRENCY = 1;

  function estimateQueueWaitMs() {
    if (queue.length === 0) return 0;
    const perItem = Math.max(MIN_LOOKUP_INTERVAL_MS, 60000 / MAX_LOOKUPS_PER_MINUTE);
    return queue.length * perItem;
  }

  function enqueueLookup(handle, requestId) {
    const normalized = String(handle || '').toLowerCase();
    if (!HANDLE_RE.test(normalized)) {
      post({
        type: 'lookup-result',
        requestId,
        handle: normalized,
        ok: false,
        code: 'invalid_handle',
        queueWaitMs: 0
      });
      return;
    }
    let item = queued.get(normalized);
    if (!item) {
      item = { handle: normalized, requestIds: [], addedAt: Date.now() };
      queued.set(normalized, item);
      queue.push(item);
    }
    if (requestId !== undefined && requestId !== null) item.requestIds.push(requestId);
    pumpLookups();
  }

  function minuteQuotaWaitMs(now) {
    while (recentStarts.length && now - recentStarts[0] > 60000) recentStarts.shift();
    if (recentStarts.length < MAX_LOOKUPS_PER_MINUTE) return 0;
    return recentStarts[0] + 60000 - now;
  }

  function schedulePump(delay) {
    if (pumpTimer) return;
    pumpTimer = setTimeout(() => {
      pumpTimer = 0;
      pumpLookups();
    }, Math.max(10, delay));
  }

  function pumpLookups() {
    if (queue.length === 0) return;
    if (activeLookups >= LOOKUP_CONCURRENCY) return;
    if (document.visibilityState === 'hidden') return;
    const now = Date.now();
    const pauseWait = Math.max(0, pausedUntil - now);
    const quotaWait = minuteQuotaWaitMs(now);
    const spacingWait = Math.max(0, lastStartAt + MIN_LOOKUP_INTERVAL_MS - now);
    const wait = Math.max(pauseWait, quotaWait, spacingWait);
    if (wait > 0) {
      schedulePump(wait);
      return;
    }
    const item = queue.shift();
    if (!item) return;
    queued.delete(item.handle);
    activeLookups += 1;
    lastStartAt = now;
    recentStarts.push(now);
    runLookup(item).finally(() => {
      activeLookups -= 1;
      pumpLookups();
    });
  }

  async function runLookup(item) {
    let result;
    try {
      result = await lookupRelation(item.handle);
    } catch (err) {
      result = { ok: false, code: 'internal', message: String((err && err.message) || err) };
    }
    const base = {
      type: 'lookup-result',
      handle: item.handle,
      ok: !!result.ok,
      following: result.ok ? !!result.following : undefined,
      followedBy: result.ok && typeof result.followedBy === 'boolean' ? result.followedBy : undefined,
      code: result.ok ? undefined : result.code,
      message: result.ok ? undefined : result.message,
      retryAfterMs: result.ok ? undefined : result.retryAfterMs,
      queueWaitMs: estimateQueueWaitMs()
    };
    for (const requestId of item.requestIds) {
      post(Object.assign({ requestId }, base));
    }
    if (!result.ok && result.code !== 'rate_limited') {
      post({ type: 'lookup-error', handle: item.handle, code: result.code || 'error' });
    }
  }

  /* --------------------------------------------------------- content events */

  pageWin.addEventListener('message', (event) => {
    try {
      if (event.source !== pageWin) return;
      const data = event.data;
      if (!data || data.source !== APP) return;
      if (data.type === 'hello') {
        const users = Object.create(null);
        for (const [handle, rel] of relationsBuffer) users[handle] = rel;
        post({ type: 'relations', users, snapshot: true });
        const tweets = Object.create(null);
        for (const [id, tweet] of tweetsBuffer) tweets[id] = tweet;
        post({ type: 'tweets', tweets, snapshot: true });
        if (viewerHandle) post({ type: 'viewer', handle: viewerHandle });
        post({ type: 'interceptor-ready', queuedLookups: queue.length + activeLookups });
      } else if (data.type === 'lookup') {
        enqueueLookup(data.handle, data.requestId);
      }
    } catch {
      /* ignore */
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') pumpLookups();
  });

  setTimeout(() => {
    try {
      if (!savedMeta && !liveUserMeta) getScannedQid(false);
    } catch {
      /* ignore */
    }
  }, 3000);
})();
