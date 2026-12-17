(() => {
  'use strict';

  const S = globalThis.FeedSieveShared;
  if (!S) return;
  const KEYS = S.STORAGE_KEYS;
  const I18N = globalThis.FeedSieveI18N || null;
  const T = (text, params) => (I18N ? I18N.t(text, params) : text);
  const localize = (node) => {
    if (I18N && node) I18N.translateDom(node);
  };
  const $ = (id) => document.getElementById(id);

  const state = {
    settings: Object.assign({}, S.DEFAULT_SETTINGS),
    rules: [],
    stats: null,
    tabId: null,
    statsTimer: 0
  };

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'value' || key === 'checked' || key === 'disabled') node[key] = value;
        else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value);
        else node.setAttribute(key, value === true ? '' : String(value));
      }
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') node.appendChild(document.createTextNode(String(child)));
      else node.appendChild(child);
    }
    return node;
  }

  function storageGet(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.get(keys, (result) => resolve(result || {}));
      } catch {
        resolve({});
      }
    });
  }

  function storageSet(values) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.set(values, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function getActiveTab() {
    return new Promise((resolve) => {
      try {
        chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
          resolve(tabs && tabs[0] ? tabs[0] : null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function sendToTab(tabId, message) {
    return new Promise((resolve) => {
      if (tabId === null || tabId === undefined) {
        resolve({ __error: 'no-tab' });
        return;
      }
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ __error: 'timeout' });
      }, 3000);
      try {
        chrome.tabs.sendMessage(tabId, message, (response) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const error = chrome.runtime.lastError;
          if (error) resolve({ __error: error.message || 'unreachable' });
          else if (!response) resolve({ __error: 'no-response' });
          else resolve(response);
        });
      } catch (err) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ __error: String((err && err.message) || err) });
      }
    });
  }

  function renderHeader() {
    const on = !!state.settings.enabled;
    $('masterEnabled').checked = on;
    $('masterLabel').textContent = on ? 'On' : 'Off';
  }

  function aiEnabledRuleExists() {
    return state.rules.some(
      (rule) => rule.enabled && rule.conditions.some((c) => (c.type || 'fact') === 'classifier')
    );
  }

  function lookupErrorText(error) {
    if (!error || !error.code) return '';
    switch (error.code) {
      case 'rate_limited':
        return T('X rate-limited follow checks; Feed Sieve X is pausing them.');
      case 'forbidden':
      case 'unauthorized':
        return T('X refused the follow check ({code}). Follow checks are paused for this author.', { code: error.code });
      case 'no_csrf':
        return T('Could not read X’s CSRF cookie, so follow checks are unavailable in this tab.');
      case 'timeout':
        return T('A follow check timed out.');
      case 'invalid_handle':
        return T('Could not parse an author handle for a follow check.');
      default:
        return T('Follow check issue: {code}.', { code: error.code });
    }
  }

  function renderStats() {
    const count = $('blockedCount');
    const label = $('blockedLabel');
    const detail = $('statsDetail');
    const chips = $('statsChips');
    const notice = $('statsNotice');
    const reveal = $('revealToggle');
    const revealRow = reveal.closest('.reveal-row');
    const stats = state.stats;
    chips.replaceChildren();
    notice.hidden = true;
    notice.textContent = '';

    if (!stats) {
      count.textContent = '–';
      label.textContent = T('Open x.com to check this page');
      detail.textContent = T('Feed Sieve X runs on X / Twitter timelines. Open x.com or twitter.com, then open this popup again.');
      reveal.checked = false;
      reveal.disabled = true;
      revealRow.classList.add('is-disabled');
      return;
    }

    reveal.disabled = false;
    revealRow.classList.remove('is-disabled');
    reveal.checked = !!stats.revealAll;

    if (!state.settings.enabled) {
      count.textContent = 'Off';
      count.textContent = T('Off');
      label.textContent = T('blocking is paused');
      detail.textContent = T(
        stats.total === 1
          ? '{n} tweet on this page. Your rules are saved and will apply when you turn blocking back on.'
          : '{n} tweets on this page. Your rules are saved and will apply when you turn blocking back on.',
        { n: stats.total }
      );
      reveal.disabled = true;
      revealRow.classList.add('is-disabled');
      return;
    }

    count.textContent = String(stats.matched || 0);
    if (stats.revealAll) {
      label.textContent = T(
        stats.matched === 1 ? 'blocked tweet revealed for now' : 'blocked tweets revealed for now'
      );
      detail.textContent = T(
        stats.matched > 0
          ? 'All matches on this page are temporarily visible. Turn off reveal mode or reload to block them again.'
          : 'No tweets matched your rules on this page.'
      );
    } else {
      label.textContent = T(
        stats.matched === 1 ? 'tweet blocked on this page' : 'tweets blocked on this page'
      );
      const parts = [];
      if (stats.matched > 0) parts.push(T('{n} hidden or collapsed now', { n: stats.applied }));
      if (stats.revealed > 0) parts.push(T('{n} shown individually', { n: stats.revealed }));
      if (parts.length === 0) {
        parts.push(
          T(
            stats.total === 1
              ? '{n} tweet checked; nothing matched your rules'
              : '{n} tweets checked; nothing matched your rules',
            { n: stats.total }
          )
        );
      }
      detail.textContent = parts.join(' · ') + '.';
    }

    if (stats.revealAll) chips.appendChild(el('span', { class: 'chip warn', text: T('Reveal mode on') }));
    if (stats.pendingFollow > 0) {
      chips.appendChild(
        el('span', {
          class: 'chip accent',
          text: T('Waiting on follow data: {n}', { n: stats.pendingFollow })
        })
      );
    }
    if (stats.pendingClassifier > 0) {
      chips.appendChild(
        el('span', {
          class: 'chip accent',
          text: T('Classifying: {n}', { n: stats.pendingClassifier })
        })
      );
    }
    if (stats.lastLookupError) {
      chips.appendChild(el('span', { class: 'chip warn', text: T('Follow check issue') }));
    }

    const notices = [];
    if (aiEnabledRuleExists()) {
      const selectedProvider = state.settings.aiOnlineProvider || 'apple-fm';
      const provider = (stats.providers || []).find((p) => p.id === selectedProvider);
      if (provider && provider.state === 'unavailable') {
        const providerInfo = (S.CLASSIFIER_PROVIDERS || []).find((p) => p.id === selectedProvider);
        const providerLabel = providerInfo ? providerInfo.shortLabel : selectedProvider;
        const hint = selectedProvider === 'apple-fm'
          ? T(' In settings, accept the license with “sudo fm license” (type YES) and install the bridge.')
          : T(' Check the {provider} API URL, model, and API access in settings.', { provider: providerLabel });
        notices.push(
          T('AI classifier unavailable') + (provider.code ? ' (' + provider.code + ')' : '') + ': ' +
            (provider.message || 'Configure the selected AI provider in settings.') + hint
        );
      } else if (stats.lastClassifierError) {
        notices.push(T('AI classifier issue: ') + (stats.lastClassifierError.message || stats.lastClassifierError.code));
      }
    }
    const lookupIssue = lookupErrorText(stats.lastLookupError);
    if (lookupIssue) notices.push(lookupIssue);
    if (notices.length > 0) {
      notice.hidden = false;
      notice.textContent = notices.join(' ');
    }
    localize(document.querySelector('.stats-card'));
    localize(document.querySelector('.reveal-row'));
  }

  function renderRules() {
    const list = $('popupRules');
    list.replaceChildren();
    $('ruleCount').textContent = String(state.rules.length);
    $('popupRulesEmpty').hidden = state.rules.length > 0;

    state.rules.forEach((rule, index) => {
      const row = el('label', { class: 'popup-rule' + (rule.enabled ? '' : ' is-disabled') });
      const checkbox = el('input', {
        type: 'checkbox',
        checked: rule.enabled,
        'aria-label': T('Enable rule {name}', { name: rule.name })
      });
      checkbox.addEventListener('change', async () => {
        const next = S.clone(state.rules);
        next[index].enabled = checkbox.checked;
        state.rules = S.normalizeRules(next);
        renderRules();
        await storageSet({ [KEYS.rules]: state.rules });
        scheduleStatsRefresh();
      });
      const text = el('span', { class: 'popup-rule-text' });
      text.appendChild(el('span', { class: 'popup-rule-name', text: rule.name }));
      text.appendChild(el('span', { class: 'popup-rule-summary', text: S.summarizeRule(rule) }));
      row.append(checkbox, text);
      list.appendChild(row);
    });
    localize(list);
    localize($('popupRulesEmpty'));
  }

  async function refreshStats() {
    const tab = await getActiveTab();
    state.tabId = tab && tab.id !== undefined ? tab.id : null;
    if (state.tabId === null) {
      state.stats = null;
      renderStats();
      return;
    }
    const response = await sendToTab(state.tabId, { type: 'feed-sieve:stats' });
    if (response && !response.__error) {
      state.stats = response;
    } else {
      state.stats = null;
    }
    renderStats();
  }

  function scheduleStatsRefresh(delay) {
    clearTimeout(state.statsTimer);
    state.statsTimer = setTimeout(() => {
      refreshStats();
    }, typeof delay === 'number' ? delay : 260);
  }

  function wireEvents() {
    $('masterEnabled').addEventListener('change', async () => {
      const next = S.normalizeSettings(Object.assign({}, state.settings, { enabled: $('masterEnabled').checked }));
      state.settings = next;
      renderHeader();
      renderStats();
      await storageSet({ [KEYS.settings]: next });
      scheduleStatsRefresh();
    });

    $('revealToggle').addEventListener('change', async () => {
      const want = $('revealToggle').checked;
      if (state.tabId === null) {
        $('revealToggle').checked = false;
        return;
      }
      const response = await sendToTab(state.tabId, { type: 'feed-sieve:set-reveal', reveal: want });
      if (response && !response.__error) {
        state.stats = response;
      } else {
        $('revealToggle').checked = !want;
      }
      renderStats();
    });

    $('openOptions').addEventListener('click', () => {
      try {
        chrome.runtime.openOptionsPage();
      } catch {
        /* ignore */
      }
      window.close();
    });

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      let touched = false;
      if (changes[KEYS.settings]) {
        state.settings = S.normalizeSettings(changes[KEYS.settings].newValue);
        renderHeader();
        touched = true;
      }
      if (changes[KEYS.rules]) {
        state.rules = S.normalizeRules(changes[KEYS.rules].newValue);
        renderRules();
        touched = true;
      }
      if (touched) renderStats();
    });
  }

  async function init() {
    wireEvents();
    const stored = await storageGet([KEYS.settings, KEYS.rules, KEYS.uiLang]);
    if (I18N) {
      const pref = stored[KEYS.uiLang] === 'zh' || stored[KEYS.uiLang] === 'en' ? stored[KEYS.uiLang] : 'auto';
      I18N.setLang(I18N.detectLang(pref));
      I18N.translateDom(document);
    }
    state.settings = S.normalizeSettings(stored[KEYS.settings]);
    state.rules = S.normalizeRules(stored[KEYS.rules]);
    renderHeader();
    renderRules();
    renderStats();
    await refreshStats();
  }

  init().catch((err) => {
    console.error('[Feed Sieve X] popup failed:', err);
    $('blockedLabel').textContent = 'Could not load Feed Sieve X';
  });
})();
