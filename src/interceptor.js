/*
 * Feed Sieve X — page-world interceptor (MAIN world, document_start).
 *
 * Two jobs:
 *   1. Passive: read the GraphQL responses X already receives, pulling out
 *      each user's `relationship_perspectives.following` (or legacy
 *      `following`). No extra requests are made for this.
 *   2. Active: when the content script asks about an author whose follow
 *      status is still unknown, perform a paced `UserByScreenName` GraphQL
 *      request using the signed-in X session. Query IDs and feature payloads
 *      are learned from X's own traffic (with bundle scanning and a static
 *      fallback as recovery).
 *
 * The page is never slowed down or broken by interception failures: every
 * hook catches and ignores its own errors.
 */
(() => {
  'use strict';

  const APP = 'feed-sieve';
  const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
  const GRAPHQL_RE = /\/i\/api\/(?:\d+(?:\.\d+)?\/)?graphql\/([^/?#]+)\/([A-Za-z0-9_]+)/;
  const FRIENDSHIP_RE = /\/i\/api\/1\.1\/friendships\/(create|destroy)\.json/;
  const FOLLOW_OP_RE = /^(?:Follow|Unfollow|FollowUser|UnfollowUser|CreateFriendship|DestroyFriendship)$/i;
  const UNFOLLOW_OP_RE = /^(?:Unfollow|UnfollowUser|DestroyFriendship)$/i;

  const BEARER_FALLBACK =
    'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

  // Current legacy fallback (twitter-openapi placeholder, 2026-11-27).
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
  /** tweet id -> { text, replyToId } (passive, for parent/thread context) */
  const tweetsBuffer = new Map();
  /** rest_id -> handle */
  const idToHandle = new Map();

  function rememberId(restId, handle) {
    if (!restId || !handle) return;
    if (!idToHandle.has(restId) && idToHandle.size >= MAX_ID_MAP) {
      const oldest = idToHandle.keys().next().value;
      if (oldest !== undefined) idToHandle.delete(oldest);
    }
    idToHandle.set(restId, handle);
  }

  /**
   * Extracts { handle, following, followedBy } from a user-looking object.
   * Returns null when the object does not carry a definitive follow flag.
   */
  function relationFromUserObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    let target = value;
    if (value.__typename === 'UserWithVisibilityResults' && value.user && typeof value.user === 'object') {
      target = value.user;
    }
    const core = target.core && typeof target.core === 'object' ? target.core : null;
    const legacy = target.legacy && typeof target.legacy === 'object' ? target.legacy : null;
    const screenName =
      (core && typeof core.screen_name === 'string' && core.screen_name) ||
      (legacy && typeof legacy.screen_name === 'string' && legacy.screen_name) ||
      (typeof target.screen_name === 'string' ? target.screen_name : '');
    if (!screenName || !HANDLE_RE.test(screenName)) return null;

    const rp = target.relationship_perspectives;
    let following;
    if (rp && typeof rp.following === 'boolean') following = rp.following;
    else if (legacy && typeof legacy.following === 'boolean') following = legacy.following;
    else if (typeof target.following === 'boolean') following = target.following;
    if (typeof following !== 'boolean') return null;

    let followedBy;
    if (rp && typeof rp.followed_by === 'boolean') followedBy = rp.followed_by;
    else if (legacy && typeof legacy.followed_by === 'boolean') followedBy = legacy.followed_by;

    const restId = target.rest_id || (legacy && legacy.id_str) || '';
    const handle = screenName.toLowerCase();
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

  function tweetFromObject(node) {
    if (!node || typeof node !== 'object' || Array.isArray(node)) return null;
    const legacy = node.legacy && typeof node.legacy === 'object' ? node.legacy : null;
    if (!legacy) return null;
    const restId = node.rest_id;
    if (typeof restId !== 'string' && typeof restId !== 'number') return null;
    let text = '';
    const note =
      node.note_tweet &&
      node.note_tweet.note_tweet_results &&
      node.note_tweet.note_tweet_results.result &&
      node.note_tweet.note_tweet_results.result.text;
    if (typeof note === 'string' && note) text = note;
    else if (typeof legacy.full_text === 'string') text = legacy.full_text;
    if (!text) return null;
    const replyRaw = legacy.in_reply_to_status_id_str || legacy.in_reply_to_status_id || '';
    return {
      id: String(restId),
      text: text.slice(0, 4000),
      replyToId: replyRaw ? String(replyRaw) : ''
    };
  }

  /** Collects tweet id, text and parent id from GraphQL timeline/conversation responses. */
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
      if (tweet) out[tweet.id] = { text: tweet.text, replyToId: tweet.replyToId };
      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i += 1) {
        const child = node[keys[i]];
        if (child && typeof child === 'object') stack.push(child);
      }
    }
    return out;
  }

  function rememberTweets(tweets) {
    const fresh = Object.create(null);
    let count = 0;
    for (const id of Object.keys(tweets || {})) {
      const tweet = tweets[id];
      if (!tweet || typeof tweet.text !== 'string') continue;
      const value = {
        text: tweet.text.slice(0, 4000),
        replyToId: tweet.replyToId ? String(tweet.replyToId) : ''
      };
      const prev = tweetsBuffer.get(id);
      const changed = !prev || prev.text !== value.text || prev.replyToId !== value.replyToId;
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
    return users;
  }

  function publishText(text) {
    if (typeof text !== 'string' || text.length > MAX_JSON_BYTES) return;
    // Cheap pre-filter: responses without either of these strings cannot carry
    // a follow flag, so don't JSON.parse the whole payload for them.
    if (!text.includes('relationship_perspectives') && !text.includes('"following"') && !text.includes('"full_text"') && !text.includes('"tweet_results"')) return;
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

  function sanitizeMeta(raw) {
    if (!raw || typeof raw !== 'object') return null;
    if (typeof raw.queryId !== 'string' || !/^[A-Za-z0-9_-]{8,}$/.test(raw.queryId)) return null;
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
    return { queryId: raw.queryId, features, fieldToggles, variables };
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
            queryId: meta.queryId,
            features: meta.features,
            fieldToggles: meta.fieldToggles,
            variables: meta.variables,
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
   * GET requests carry JSON in query params; POST requests can carry them in
   * the JSON body. Returns the request's meta, if it was one.
   */
  function recordUserLookupRequest(url, qid, queryParams, bodyParams) {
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

    const meta = sanitizeMeta({
      queryId: qid,
      features: features || bodyFeatures || FALLBACK_FEATURES,
      fieldToggles: fieldToggles || bodyToggles || FALLBACK_FIELD_TOGGLES,
      variables: variables || bodyVariables || FALLBACK_VARIABLES
    });
    if (!meta) return null;
    // Only learn from requests that look like a screen-name lookup.
    const vars = meta.variables;
    if (!vars || (!Object.prototype.hasOwnProperty.call(vars, 'screen_name') && !Object.keys(vars).length)) {
      return meta;
    }
    liveUserMeta = meta;
    saveMeta(meta);
    return meta;
  }

  /** Records/updates GraphQL query ids seen in X's live traffic. */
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
    const userId = vars.user_id || vars.userId || vars.id;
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

  /**
   * Inspects a request. Returns a meta object describing what to do with the
   * response, or an empty object. Also captures Bearer tokens and live
   * UserByScreenName query parameters as a side effect.
   */
  function sniffRequest(url, method, headers, body) {
    const out = {};
    try {
      const auth = getHeader(headers, 'authorization');
      if (auth) captureBearer(auth);

      const urlObj = parseUrl(url);
      if (!urlObj) return out;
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
        recordUserLookupRequest(fullUrl, graph[1], queryParams, bodyParams);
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
    // Last resort: pull a screen_name out of the response.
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
  let bundleScanResult = null;

  function extractUserLookupQid(text) {
    const patterns = [
      /queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][^}]{0,400}?operationName\s*:\s*["'`]UserByScreenName["'`]/,
      /operationName\s*:\s*["'`]UserByScreenName["'`][^}]{0,400}?queryId\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/,
      /params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][\s\S]{0,300}?name\s*:\s*["'`]UserByScreenName["'`]/,
      /name\s*:\s*["'`]UserByScreenName["'`][\s\S]{0,300}?params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
    ];
    for (const pattern of patterns) {
      const match = pattern.exec(text);
      if (match) return match[1];
    }
    return null;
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
    // Prefer entry/startup/client bundles; chunk discovery follows their refs.
    return Array.from(urls).sort((a, b) => {
      const score = (url) => /\/(?:entry|main|startup|client|loader|vendors|index)[^/]*\.js/i.test(url) ? 0 : 1;
      return score(a) - score(b);
    });
  }

  function resolveChunkUrl(ref, fromUrl) {
    try {
      if (/^https?:\/\//.test(ref)) return ref;
      const base = new URL(fromUrl);
      if (ref.startsWith('/')) return base.origin + ref;
      // X's bundles live in .../assets/ and refer to siblings as "assets/x.js"
      // or "./x.js".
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
    return out;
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
        // Last-resort bootstrap: X's logged-in HTML shell references the
        // bundles too (twitter-cli uses this endpoint).
        const html = await fetchText(origin + '/i/jf/');
        const re = /https:\/\/abs\.twimg\.com\/(?:responsive-web\/client-web|x-web\/x-web)\/[^"'\s<>]+\.js/g;
        let match;
        while ((match = re.exec(html))) initial.push(match[0]);
      }
      if (initial.length === 0) return null;

      const seen = new Set();
      const queue = initial.slice(0, 12);
      let scanned = 0;
      while (queue.length && scanned < 60) {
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
          const found = extractUserLookupQid(item.text);
          if (found) return found;
          for (const ref of extractChunkRefs(item.text, item.url)) {
            if (!seen.has(ref) && queue.length < 200) queue.push(ref);
          }
        }
      }
      return null;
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

  function buildLookupUrl(meta, handle) {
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
        const missing = extractMissingFeatures(body);
        if (missing.length > 0 && attempt < 2) {
          for (const name of missing) candidate.features[name] = true;
          continue;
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

    // If we have no live, saved or known-working meta yet, try the
    // bundle-discovered id. A failed saved meta triggers a scan next time.
    const needScan = !workingMeta && !liveUserMeta && !savedMeta;
    const scannedQid = await getScannedQid(needScan);
    if (scannedQid) {
      add({
        queryId: scannedQid,
        features: FALLBACK_FEATURES,
        fieldToggles: FALLBACK_FIELD_TOGGLES,
        variables: FALLBACK_VARIABLES
      });
    }
    add({
      queryId: LEGACY_QUERY_ID,
      features: FALLBACK_FEATURES,
      fieldToggles: FALLBACK_FIELD_TOGGLES,
      variables: FALLBACK_VARIABLES
    });

    if (candidates.length === 0) return { ok: false, code: 'no_candidate' };

    let lastError = { ok: false, code: 'all_candidates_failed' };
    for (const item of candidates.slice(0, 5)) {
      const result = await lookupWithMeta(item.meta, handle);
      if (result.ok) {
        if (result.meta) recordGraphQLSuccessMeta(result.meta);
        return result;
      }
      lastError = result;
      if (result.code === 'rate_limited' || result.code === 'unauthorized' || result.code === 'forbidden' || result.code === 'no_csrf' || result.code === 'network') {
        return result;
      }
      if (result.queryProblem) {
        // The saved meta is stale; forget it so the next lookup re-learns.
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
    const now = Date.now();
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
      // Keep UI responsive about lookup health without spamming page console.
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

  // Kick off a lazy bundle scan shortly after start when idle, so the first
  // active lookup does not pay the whole discovery cost. It performs no
  // authenticated/session requests.
  setTimeout(() => {
    try {
      if (!savedMeta && !liveUserMeta) getScannedQid(false);
    } catch {
      /* ignore */
    }
  }, 3000);
})();
