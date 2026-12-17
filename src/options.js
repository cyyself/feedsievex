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
    bridge: { state: 'checking' },
    apiStatuses: new Map(),
    editing: null, // { index, draft }
    writerBusy: false,
    learnBusy: false,
    uiLangPref: 'auto',
    blockedPosts: [],
    learnOptions: [],
    toastTimer: 0
  };

  /* --------------------------------------------------------------- helpers */

  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const key of Object.keys(attrs)) {
        const value = attrs[key];
        if (value === undefined || value === null || value === false) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'dataset') Object.assign(node.dataset, value);
        else if (key === 'value' || key === 'checked' || key === 'disabled' || key === 'selected' || key === 'hidden' || key === 'readOnly') {
          node[key] = value;
        } else if (key.startsWith('on') && typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        } else {
          node.setAttribute(key, value === true ? '' : String(value));
        }
      }
    }
    for (const child of children.flat()) {
      if (child === undefined || child === null || child === false) continue;
      if (typeof child === 'string' || typeof child === 'number') node.appendChild(document.createTextNode(String(child)));
      else node.appendChild(child);
    }
    return node;
  }

  function makeSelect(options, value, attrs) {
    const select = el('select', attrs);
    for (const option of options) {
      select.appendChild(el('option', { value: option.value }, option.label));
    }
    select.value = value === undefined || value === null ? '' : String(value);
    return select;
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
    return new Promise((resolve, reject) => {
      try {
        chrome.storage.local.set(values, () => {
          const error = chrome.runtime.lastError;
          if (error) reject(new Error(error.message));
          else resolve();
        });
      } catch (err) {
        reject(err);
      }
    });
  }

  function storageRemove(keys) {
    return new Promise((resolve) => {
      try {
        chrome.storage.local.remove(keys, () => resolve());
      } catch {
        resolve();
      }
    });
  }

  function sendMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (response) => {
          const error = chrome.runtime.lastError;
          if (error) resolve({ ok: false, code: 'background-error', message: error.message });
          else resolve(response || { ok: false, code: 'no-response', message: 'No response.' });
        });
      } catch (err) {
        resolve({ ok: false, code: 'background-error', message: String((err && err.message) || err) });
      }
    });
  }

  function showToast(message) {
    const toast = $('toast');
    toast.textContent = T(message);
    localize(toast);
    toast.hidden = false;
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => {
      toast.hidden = true;
    }, 3200);
  }

  function ruleUsesClassifier(rule) {
    return (rule.conditions || []).some((c) => (c.type || 'fact') === 'classifier');
  }

  function ruleUsesFollow(rule) {
    return (rule.conditions || []).some((c) => (c.type || 'fact') === 'fact' && c.field === 'authorFollowed');
  }

  /* ------------------------------------------------------------ persistence */

  async function saveRules(nextRules, toastMessage) {
    const normalized = S.normalizeRules(nextRules);
    state.rules = normalized;
    await storageSet({ [KEYS.rules]: normalized });
    renderRules();
    if (toastMessage) showToast(toastMessage);
    return normalized;
  }

  async function saveSettings(patch, toastMessage) {
    const next = S.normalizeSettings(Object.assign({}, state.settings, patch));
    state.settings = next;
    syncSettingsInputs();
    await storageSet({ [KEYS.settings]: next });
    if (toastMessage) showToast(toastMessage);
  }

  /* ------------------------------------------------------------------ bridge */

  function renderBridge() {
    const box = $('bridgeStatus');
    box.replaceChildren();
    const bridge = state.bridge;
    box.className = 'status-box ' + (bridge.state || 'checking');
    if (bridge.state === 'available') {
      box.appendChild(el('strong', { text: T('Available — Apple Foundation Models on this Mac') }));
      const details = [];
      if (bridge.model) details.push(bridge.model);
      details.push(T('Classification runs on-device; results are cached locally.'));
      box.appendChild(el('span', { class: 'status-detail', text: details.join(' · ') }));
      if (bridge.supportsCurrentLocale === false) {
        box.appendChild(
          el('span', {
            class: 'status-detail',
            text: 'Note: your current system language is not in the model’s supported list, so results may be less reliable.'
          })
        );
      }
    } else if (bridge.state === 'unavailable') {
      box.appendChild(el('strong', { text: 'Unavailable' }));
      let message = bridge.message || 'The on-device classifier is not available.';
      if (bridge.code) message += ' [' + bridge.code + ']';
      box.appendChild(el('span', { class: 'status-detail', text: message }));
      let hint = '';
      if (bridge.code === 'native-unavailable' || bridge.code === 'native-disconnected') {
        hint = 'Run “bash native/install.sh” in the extension folder, reload Feed Sieve X in chrome://extensions, then click Check again.';
      } else if (bridge.code === 'apple-intelligence-disabled') {
        hint = 'Enable Apple Intelligence in System Settings, then click Check again.';
      } else if (bridge.code === 'model-not-ready') {
        hint =
          'Wait for the model to finish downloading, or accept the Foundation Models license with “sudo fm license” (type YES), then click Check again.';
      } else if (bridge.code === 'unsupported-os') {
        hint = 'This feature requires macOS 26 or later.';
      } else if (bridge.code === 'unavailable' || bridge.code === 'apple-fm-unavailable') {
        hint =
          'Check Apple Intelligence in System Settings and accept the Foundation Models license with “sudo fm license” (type YES), then click Check again.';
      }
      if (hint) box.appendChild(el('span', { class: 'status-detail', text: hint }));
    } else {
      box.textContent = 'Checking Apple FM bridge…';
    }
    localize(box);
    updateRuleWriterState();
    updateLearnUi();
  }

  async function refreshBridgeStatus() {
    state.bridge = { state: 'checking' };
    renderBridge();
    renderRules();
    const response = await sendMessage({ type: 'feed-sieve:classifier-status', provider: 'apple-fm' });
    if (response && response.ok && response.available) {
      state.bridge = {
        state: 'available',
        model: response.model || '',
        supportsCurrentLocale: response.supportsCurrentLocale
      };
    } else {
      state.bridge = {
        state: 'unavailable',
        code: (response && response.code) || 'unavailable',
        message: (response && response.message) || 'The on-device classifier is not available.'
      };
    }
    renderBridge();
    renderRules();
  }

  function ruleProviderStatus(provider) {
    return state.apiStatuses.get(provider) || { available: false, state: 'checking', message: '' };
  }

  function ruleProviderChecking() {
    const provider = state.settings.aiRuleProvider;
    if (provider === 'apple-fm') return state.bridge.state === 'checking';
    return ruleProviderStatus(provider).state === 'checking';
  }

  function ruleProviderAvailable() {
    const provider = state.settings.aiRuleProvider;
    if (provider === 'apple-fm') return state.bridge.state === 'available';
    return !!ruleProviderStatus(provider).available;
  }

  function ruleProviderUnavailableText() {
    const provider = state.settings.aiRuleProvider;
    if (provider === 'apple-fm') {
      return 'Apple FM bridge unavailable — set it up under AI classifiers first.';
    }
    const status = ruleProviderStatus(provider);
    return status.message || 'Configure the selected AI provider under AI classifiers first.';
  }

  function updateRuleWriterState(message, vars) {

    const button = $('btnWriteRule');
    const status = $('ruleWriterStatus');
    if (!button || !status) return;
    button.disabled = state.writerBusy || !ruleProviderAvailable();
    if (typeof message === 'string') {
      status.textContent = T(message, vars || {});
      localize(status);
      return;
    }
    if (state.writerBusy) {
      status.textContent = T('AI is writing your rule…');
    } else if (ruleProviderChecking()) {
      status.textContent = T('Checking AI provider…');
    } else if (!ruleProviderAvailable()) {
      status.textContent = ruleProviderUnavailableText();
    } else {
      status.textContent = T('Uses the selected rule-generation AI; the result is an editable AI classifier rule.');
    }
    localize(status);
  }

  async function writeRuleWithAi() {
    if (state.writerBusy) return;
    const input = $('ruleWriterInput');
    const description = input.value.trim();
    if (!description) {
      updateRuleWriterState('Describe what you want to block first.');
      input.focus();
      return;
    }
    if (!ruleProviderAvailable()) {
      updateRuleWriterState(ruleProviderUnavailableText());
      return;
    }
    state.writerBusy = true;
    updateRuleWriterState();
    try {
      const response = await sendMessage({
        type: 'feed-sieve:generate-rule',
        description,
        language: I18N ? I18N.getLang() : 'en'
      });
      if (response && response.ok && response.rule) {
        const rule = response.rule;
        rule.id = S.newRuleId();
        const next = S.clone(state.rules);
        next.push(rule);
        await saveRules(next, T('AI added rule: {name}', { name: rule.name }));
        input.value = '';
        state.writerBusy = false;
        updateRuleWriterState(T('Added rule: {name}', { name: rule.name }));
      } else {
        state.writerBusy = false;
        updateRuleWriterState(T('Could not write rule: ', {}) + ((response && response.message) || 'unknown error'));
      }
    } catch (err) {
      state.writerBusy = false;
      updateRuleWriterState('Could not write rule: ' + (err.message || err));
    }
  }

  function renderBlockedList() {
    const list = $('blockedList');
    if (!list) return;
    list.replaceChildren();
    for (const item of state.blockedPosts) {
      const row = el('div', { class: 'blocked-item', dataset: { blockedKey: item.key || '' } });
      const main = el('div', { class: 'blocked-item-main' });
      const meta = el('span', { class: 'blocked-item-meta' });
      const text = item.fullText || item.text || '';
      if (item.authorHandle && item.tweetId) {
        const url = 'https://x.com/' + encodeURIComponent(item.authorHandle) + '/status/' + encodeURIComponent(item.tweetId);
        meta.appendChild(el('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, '@' + item.authorHandle));
      } else if (item.authorHandle) {
        meta.appendChild(document.createTextNode('@' + item.authorHandle));
      }
      if (item.at) {
        if (meta.childNodes.length > 0) meta.appendChild(document.createTextNode(' · '));
        try {
          meta.appendChild(document.createTextNode(new Date(item.at).toLocaleString()));
        } catch {
          /* ignore */
        }
      }
      if (meta.childNodes.length > 0) main.appendChild(meta);
      main.appendChild(el('span', { class: 'blocked-item-text', text }));
      const remove = el('button', {
        type: 'button',
        class: 'blocked-item-remove',
        title: T('Remove this blocked post'),
        'aria-label': T('Remove this blocked post'),
        text: '×'
      });
      remove.addEventListener('click', async () => {
        const next = state.blockedPosts.filter((entry) => entry.key !== item.key);
        state.blockedPosts = next;
        await storageSet({ [KEYS.blockedPosts]: { version: 1, items: next } });
        updateLearnUi();
      });
      row.append(main, remove);
      list.appendChild(row);
    }
    localize(list);
  }

  function renderLearnOptions() {
    const box = $('learnOptions');
    if (!box) return;
    box.replaceChildren();
    if (state.learnOptions.length === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;

    const head = el('div', { class: 'learn-options-head' });
    head.appendChild(el('strong', { class: 'learn-options-title', text: T('Suggested rules') }));
    const addButton = el('button', {
      type: 'button',
      id: 'btnAddLearnSelected',
      class: 'btn primary small',
      text: T('Add selected')
    });
    head.appendChild(addButton);
    const list = el('div', { class: 'learn-options-list' });

    function syncAddButton() {
      const count = box.querySelectorAll('input[data-learn-option]:checked').length;
      addButton.disabled = state.learnBusy || count === 0;
      addButton.textContent = count > 1
        ? T('Add {n} selected', { n: count })
        : T('Add selected');
    }

    state.learnOptions.forEach((option, index) => {
      const row = el('label', { class: 'learn-option' });
      const checkbox = el('input', {
        type: 'checkbox',
        checked: index === 0,
        'data-learn-option': String(index),
        'aria-label': T('Select rule {name}', { name: option.name || T('Rule') })
      });
      checkbox.addEventListener('change', syncAddButton);
      const main = el('div', { class: 'learn-option-main' });
      const titleRow = el('div', { class: 'learn-option-head' });
      titleRow.appendChild(el('span', { class: 'learn-option-name', text: option.name || T('Rule') }));
      const test = option.test || {};
      titleRow.appendChild(
        el('span', {
          class: 'learn-option-badge',
          text: T('Matched {matched}/{examples} blocked · rejected {negatives}/{total} neutral', {
            matched: test.matchedExamples ?? 0,
            examples: test.examples ?? 0,
            negatives: test.rejectedNegatives ?? 0,
            total: test.negatives ?? 0
          })
        })
      );
      main.appendChild(titleRow);
      const instruction =
        option.question ||
        (option.rule && Array.isArray(option.rule.conditions)
          ? (option.rule.conditions.find((c) => c.type === 'classifier') || {}).instruction || ''
          : '');
      main.appendChild(el('span', { class: 'learn-option-instruction', text: instruction }));
      if (Array.isArray(option.keywords) && option.keywords.length > 0) {
        main.appendChild(
          el('span', {
            class: 'learn-option-keywords',
            text: T('Keyword prefilter: {keywords}', { keywords: option.keywords.join(', ') })
          })
        );
      }
      row.append(checkbox, main);
      list.appendChild(row);
    });

    addButton.addEventListener('click', addSelectedLearnOptions);
    box.append(head, list);
    syncAddButton();
    localize(box);
  }

  async function addSelectedLearnOptions() {
    const box = $('learnOptions');
    if (!box || state.learnBusy) return;
    const selected = [];
    box.querySelectorAll('input[data-learn-option]:checked').forEach((checkbox) => {
      const index = Number(checkbox.getAttribute('data-learn-option'));
      const option = state.learnOptions[index];
      if (option && option.rule) selected.push(option);
    });
    if (selected.length === 0) return;
    const added = selected.map((option) => {
      const copy = S.clone(option.rule);
      copy.id = S.newRuleId();
      return copy;
    });
    const next = S.clone(state.rules);
    next.push(...added);
    const names = added.map((rule) => rule.name).join(', ');
    try {
      await saveRules(next, T('AI added rules: {names}', { names }));
    } catch (err) {
      updateLearnUi(T('Could not save: ') + (err.message || err));
      return;
    }
    state.learnOptions = [];
    updateLearnUi('Added {count} rule(s): {names}', { count: added.length, names });
  }

  function updateLearnUi(message, vars) {
    const button = $('btnLearnRule');
    const clearButton = $('btnClearBlocked');
    const status = $('learnStatus');
    const count = $('blockedCount');
    if (!button || !status) return;
    const n = state.blockedPosts.length;
    if (count) count.textContent = T('{n} blocked', { n });
    renderLearnOptions();
    renderBlockedList();
    if (clearButton) clearButton.disabled = state.learnBusy || n === 0;
    button.disabled = state.learnBusy || !ruleProviderAvailable() || n === 0;
    if (typeof message === 'string') {
      status.textContent = T(message, vars || {});
      localize(status);
      return;
    }
    if (state.learnBusy) {
      status.textContent = T('AI is finding what the blocked posts have in common and testing rules…');
    } else if (n === 0) {
      status.textContent = T('No blocked posts yet — click the block button on tweets you want to block.');
    } else if (ruleProviderChecking()) {
      status.textContent = T('Checking AI provider…');
    } else if (!ruleProviderAvailable()) {
      status.textContent = ruleProviderUnavailableText();
    } else if (state.learnOptions.length > 0) {
      status.textContent = T('AI suggested {n} rule option(s). Choose which rule(s) to add.', {
        n: state.learnOptions.length
      });
    } else {
      status.textContent = T(n === 1 ? '{n} blocked post collected. AI will test any rule it writes.' : '{n} blocked posts collected. AI will test any rule it writes.', { n });
    }
    localize(status);
  }

  async function learnRuleFromBlocked() {
    if (state.learnBusy) return;
    const examples = state.blockedPosts
      .map((item) => ({ text: item.text || '', fullText: item.fullText || item.text || '' }))
      .filter((item) => item.text || item.fullText)
      .slice(-5);
    if (examples.length === 0) {
      updateLearnUi('Block some posts first (click the block button on tweets).');
      return;
    }
    if (!ruleProviderAvailable()) {
      updateLearnUi(ruleProviderUnavailableText());
      return;
    }
    state.learnBusy = true;
    state.learnOptions = [];
    updateLearnUi();
    try {
      const promptInput = $('learnPrompt');
      const extraPrompt = promptInput ? promptInput.value.trim().slice(0, 400) : '';
      const learnMessage = {
        type: 'feed-sieve:learn-rule',
        examples,
        language: I18N ? I18N.getLang() : 'en'
      };
      if (extraPrompt) learnMessage.extraPrompt = extraPrompt;
      const response = await sendMessage(learnMessage);
      const incomingOptions = response && response.ok && Array.isArray(response.options)
        ? response.options.filter((option) => option && option.rule)
        : [];
      state.learnBusy = false;
      if (incomingOptions.length > 0) {
        state.learnOptions = incomingOptions;
        updateLearnUi('AI suggested {n} rule option(s). Choose which rule(s) to add.', {
          n: incomingOptions.length
        });
      } else {
        updateLearnUi(T('Could not learn a rule: ') + ((response && response.message) || 'unknown error'));
      }
    } catch (err) {
      state.learnBusy = false;
      updateLearnUi(T('Could not learn a rule: ') + (err.message || err));
    }
  }

  function populateProviderSelects() {
    for (const id of ['aiOnlineProvider', 'aiRuleProvider']) {
      const select = $(id);
      if (!select) continue;
      select.replaceChildren();
      for (const provider of S.CLASSIFIER_PROVIDERS) {
        const label = provider.id === 'apple-fm' ? T('Apple FM (on-device)') : T(provider.label);
        select.appendChild(el('option', { value: provider.id }, label));
      }
    }
  }

  function syncModelSelectForField(fieldId) {
    const select = $(fieldId + 'Select');
    const input = $(fieldId);
    if (!select || !input) return;
    const value = input.value || '';
    const hasOption = Array.from(select.options || []).some((option) => option.value === value);
    select.value = value && hasOption ? value : '';
  }

  function renderApiProviderSettings() {
    const box = $('apiProvidersConfig');
    if (!box) return;
    box.replaceChildren();
    for (const provider of S.API_PROVIDERS) {
      const details = el('details', {
        class: 'provider-config',
        dataset: { providerId: provider.id }
      });
      details.open = true;
      const summary = el('summary');
      summary.appendChild(el('strong', { text: T(provider.label) }));
      summary.appendChild(
        el('span', {
          class: 'provider-status',
          id: provider.id + '-status',
          text: T('Not configured')
        })
      );
      details.appendChild(summary);

      const grid = el('div', { class: 'ai-settings-grid' });
      const baseField = provider.baseUrlField || 'openaiBaseUrl';
      const baseLabel = el('label', { class: 'ai-field' });
      baseLabel.appendChild(el('span', { text: T('Base URL') }));
      baseLabel.appendChild(
        el('input', {
          type: 'url',
          id: baseField,
          placeholder: provider.baseUrl || S.DEFAULT_SETTINGS[baseField] || 'https://api.openai.com/v1',
          autocomplete: 'off',
          spellcheck: 'false'
        })
      );
      grid.appendChild(baseLabel);

      const keyLabel = el('label', { class: 'ai-field' });
      keyLabel.appendChild(el('span', { text: T('API key') }));
      keyLabel.appendChild(
        el('input', {
          type: 'password',
          id: provider.keyField,
          placeholder: 'sk-...',
          autocomplete: 'off',
          spellcheck: 'false'
        })
      );
      grid.appendChild(keyLabel);

      const datalistId = provider.id + '-model-options';
      const datalist = el('datalist', { id: datalistId });
      for (const model of provider.models || []) {
        datalist.appendChild(el('option', { value: model }));
      }
      const modelPlaceholder = (provider.models && provider.models[0]) || 'e.g. model-name';

      const createModelField = (labelText, fieldId, placeholder) => {
        const field = el('div', { class: 'ai-field' });
        field.appendChild(el('span', { text: labelText }));
        const select = el('select', {
          id: fieldId + 'Select',
          class: 'ai-model-select',
          dataset: { modelTarget: fieldId },
          'aria-label': T(labelText) + ' — ' + T('choose a suggested model')
        });
        select.appendChild(el('option', { value: '' }, T('Choose a suggested model…')));
        for (const model of provider.models || []) {
          select.appendChild(el('option', { value: model }, model));
        }
        select.addEventListener('change', () => {
          if (select.value) {
            const input = $(fieldId);
            if (input) input.value = select.value;
          }
        });
        field.appendChild(select);
        field.appendChild(
          el('input', {
            type: 'text',
            id: fieldId,
            list: datalistId,
            placeholder,
            autocomplete: 'off',
            spellcheck: 'false'
          })
        );
        return field;
      };

      grid.appendChild(
        createModelField(T('Online classification model'), provider.classifierModelField, modelPlaceholder)
      );
      grid.appendChild(
        createModelField(
          T('Rule generation model'),
          provider.ruleModelField,
          T('Optional; defaults to classification model')
        )
      );
      details.appendChild(grid);
      details.appendChild(datalist);

      if (provider.id === 'openrouter') {
        const actions = el('div', { class: 'button-row openai-actions' });
        const loadButton = el('button', {
          type: 'button',
          id: 'btnLoadOpenRouterModels',
          class: 'btn subtle small',
          text: T('Load OpenRouter models')
        });
        loadButton.addEventListener('click', () => {
          loadOpenRouterModels().catch((err) => {
            const span = $('openrouter-status');
            if (span) span.textContent = T('Could not load models: ') + (err.message || err);
          });
        });
        actions.appendChild(loadButton);
        details.appendChild(actions);
      }
      box.appendChild(details);
    }

    const actions = el('div', { class: 'button-row openai-actions' });
    const save = el('button', {
      type: 'button',
      id: 'btnSaveOpenAI',
      class: 'btn subtle',
      text: T('Save API settings')
    });
    save.addEventListener('click', () => {
      saveOpenAISettings().catch((err) => showToast(T('Could not save: ') + (err.message || err)));
    });
    actions.appendChild(save);
    actions.appendChild(el('span', { id: 'openaiStatus', class: 'muted small', text: '' }));
    box.appendChild(actions);
    localize(box);
  }

  async function refreshApiStatus(providerId) {
    state.apiStatuses.set(providerId, { available: false, state: 'checking', message: '' });
    const response = await sendMessage({ type: 'feed-sieve:classifier-status', provider: providerId });
    if (response && response.ok && response.available) {
      state.apiStatuses.set(providerId, {
        available: true,
        state: 'available',
        code: '',
        message: '',
        model: response.model || ''
      });
      const span = $(providerId + '-status');
      if (span) span.textContent = T('Configured — {model}', { model: response.model || '' });
    } else {
      state.apiStatuses.set(providerId, {
        available: false,
        state: 'unavailable',
        code: (response && response.code) || 'unavailable',
        message: (response && response.message) || ''
      });
      const span = $(providerId + '-status');
      if (span) span.textContent = T('Not ready: ') + ((response && response.message) || T('Not configured'));
    }
    renderRules();
    updateRuleWriterState();
    updateLearnUi();
    return response;
  }

  async function refreshAllApiStatuses() {
    await Promise.all(S.API_PROVIDERS.map((provider) => refreshApiStatus(provider.id)));
  }

  async function loadOpenRouterModels() {
    const status = $('openrouter-status');
    const provider = S.API_PROVIDERS.find((item) => item.id === 'openrouter');
    const baseRaw =
      ($('openrouterBaseUrl') && $('openrouterBaseUrl').value.trim()) ||
      (provider && provider.baseUrl) ||
      'https://openrouter.ai/api/v1';
    let parsed;
    try {
      parsed = new URL(baseRaw);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
    } catch {
      if (status) status.textContent = T('Enter a valid http(s) base URL.');
      return;
    }
    let granted = false;
    try {
      if (chrome.permissions && typeof chrome.permissions.request === 'function') {
        granted = await new Promise((resolve) => {
          chrome.permissions.request(
            { origins: [parsed.protocol + '//' + parsed.hostname + '/*'] },
            (result) => resolve(!!result)
          );
        });
      }
    } catch {
      granted = false;
    }
    if (!granted) {
      if (status) {
        status.textContent = T('Host permission was not granted for {origin}.', {
          origin: parsed.protocol + '//' + parsed.hostname
        });
      }
      return;
    }
    const response = await sendMessage({ type: 'feed-sieve:list-models', provider: 'openrouter' });
    if (!response || !response.ok) {
      if (status) status.textContent = T('Could not load models: ') + ((response && response.message) || 'unknown error');
      return;
    }
    const models = Array.isArray(response.models) ? response.models : [];
    const list = $('openrouter-model-options');
    if (list) {
      list.replaceChildren();
      for (const model of models) list.appendChild(el('option', { value: model }));
    }
    for (const fieldId of ['openrouterClassifierModel', 'openrouterRuleModel']) {
      const select = $(fieldId + 'Select');
      if (!select) continue;
      const currentInput = $(fieldId) ? $(fieldId).value : '';
      select.replaceChildren();
      select.appendChild(el('option', { value: '' }, T('Choose a suggested model…')));
      for (const model of models) select.appendChild(el('option', { value: model }, model));
      const hasOption = models.includes(currentInput);
      select.value = hasOption ? currentInput : '';
    }
    if (status) status.textContent = T('Loaded {n} models', { n: models.length });
  }

  async function saveOpenAISettings() {
    const patch = {};
    const origins = new Set();
    for (const provider of S.API_PROVIDERS) {
      const baseField = provider.baseUrlField || 'openaiBaseUrl';
      const baseRaw = ($(baseField) && $(baseField).value.trim()) || provider.baseUrl || S.DEFAULT_SETTINGS[baseField] || '';
      let parsed;
      try {
        parsed = new URL(baseRaw);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error('protocol');
      } catch {
        const span = $(provider.id + '-status');
        if (span) span.textContent = T('Enter a valid http(s) base URL.');
        return;
      }
      const key = $(provider.keyField) ? $(provider.keyField).value.trim() : '';
      const classifierModel = $(provider.classifierModelField) ? $(provider.classifierModelField).value.trim() : '';
      const ruleModel = $(provider.ruleModelField) ? $(provider.ruleModelField).value.trim() : '';
      patch[baseField] = baseRaw.replace(/\/+$/, '');
      patch[provider.keyField] = key;
      patch[provider.classifierModelField] = classifierModel;
      patch[provider.ruleModelField] = ruleModel;
      if (key || classifierModel || ruleModel) {
        origins.add(parsed.protocol + '//' + parsed.hostname + '/*');
      }
    }
    let granted = true;
    if (origins.size > 0 && chrome.permissions && typeof chrome.permissions.request === 'function') {
      try {
        granted = await new Promise((resolve) => {
          chrome.permissions.request({ origins: Array.from(origins) }, (result) => resolve(!!result));
        });
      } catch {
        granted = false;
      }
    }
    await saveSettings(patch, T('API settings saved'));
    await refreshAllApiStatuses();
    if (!granted) {
      $('openaiStatus').textContent = T('API settings saved, but host permission was not granted for {origin}.', {
        origin: Array.from(origins).join(', ').replace(/\/\*/g, '')
      });
    }
  }

  /* ------------------------------------------------------------------ rules */  /* ------------------------------------------------------------------ rules */

  function renderRules() {
    const list = $('rulesList');
    list.replaceChildren();
    $('rulesEmpty').hidden = state.rules.length > 0;

    state.rules.forEach((rule, index) => {
      const card = el('div', {
        class: 'rule-card' + (rule.enabled ? '' : ' is-disabled'),
        dataset: { ruleId: rule.id }
      });

      const toggle = el('input', {
        type: 'checkbox',
        class: 'switch',
        checked: rule.enabled,
        'aria-label': T('Enable rule {name}', { name: rule.name })
      });
      toggle.addEventListener('change', async () => {
        const next = S.clone(state.rules);
        next[index].enabled = toggle.checked;
        try {
          await saveRules(next);
        } catch (err) {
          showToast('Could not save: ' + (err.message || err));
        }
      });
      card.appendChild(el('div', { class: 'rule-toggle' }, toggle));

      const main = el('div', { class: 'rule-main' });
      const titleRow = el('div', { class: 'rule-title-row' });
      titleRow.appendChild(el('span', { class: 'rule-title', text: rule.name }));
      if (typeof rule.id === 'string' && rule.id.startsWith('builtin-')) {
        titleRow.appendChild(el('span', { class: 'badge', text: 'Built-in' }));
      }
      titleRow.appendChild(el('span', { class: 'badge accent', text: rule.action.type === 'collapse' ? 'Collapse' : 'Hide' }));
      if (ruleUsesFollow(rule)) titleRow.appendChild(el('span', { class: 'badge', text: 'Follow check' }));
      if (ruleUsesClassifier(rule)) {
        const classifierCond = (rule.conditions || []).find((c) => (c.type || 'fact') === 'classifier');
        const usesApi = classifierCond && classifierCond.provider !== 'apple-fm';
        if (usesApi) {
          const st = ruleProviderStatus(classifierCond.provider);
          const provider = S.CLASSIFIER_PROVIDERS.find((p) => p.id === classifierCond.provider);
          if (st.available) {
            titleRow.appendChild(el('span', { class: 'badge ok', text: 'AI · ' + (provider ? provider.shortLabel : classifierCond.provider) }));
          } else if (st.state === 'unavailable') {
            titleRow.appendChild(el('span', { class: 'badge warn', text: 'AI API unavailable' }));
          } else {
            titleRow.appendChild(el('span', { class: 'badge', text: 'AI · checking API' }));
          }
        } else if (state.bridge.state === 'available') {
          titleRow.appendChild(el('span', { class: 'badge ok', text: 'AI · on-device' }));
        } else if (state.bridge.state === 'unavailable') {
          titleRow.appendChild(el('span', { class: 'badge warn', text: 'AI bridge unavailable' }));
        } else {
          titleRow.appendChild(el('span', { class: 'badge', text: 'AI · checking bridge' }));
        }
      }
      main.appendChild(titleRow);
      main.appendChild(el('p', { class: 'rule-summary', text: S.summarizeRule(rule) }));
      if (rule.description) main.appendChild(el('p', { class: 'rule-desc', text: rule.description }));
      card.appendChild(main);

      const actions = el('div', { class: 'rule-actions' });

      const up = el('button', {
        type: 'button',
        class: 'icon-move',
        title: T('Move rule up'),
        'aria-label': T('Move rule up'),
        disabled: index === 0,
        text: '↑'
      });
      up.addEventListener('click', async () => {
        if (index === 0) return;
        const next = S.clone(state.rules);
        const [item] = next.splice(index, 1);
        next.splice(index - 1, 0, item);
        await saveRules(next);
      });

      const down = el('button', {
        type: 'button',
        class: 'icon-move',
        title: T('Move rule down'),
        'aria-label': T('Move rule down'),
        disabled: index === state.rules.length - 1,
        text: '↓'
      });
      down.addEventListener('click', async () => {
        if (index >= state.rules.length - 1) return;
        const next = S.clone(state.rules);
        const [item] = next.splice(index, 1);
        next.splice(index + 1, 0, item);
        await saveRules(next);
      });

      const edit = el('button', { type: 'button', class: 'btn subtle small', text: 'Edit' });
      edit.addEventListener('click', () => openEditor(index));

      const duplicate = el('button', { type: 'button', class: 'btn subtle small', text: 'Duplicate' });
      duplicate.addEventListener('click', async () => {
        const next = S.clone(state.rules);
        const copy = S.clone(rule);
        copy.id = S.newRuleId();
        let name = rule.name + ' (copy)';
        if (name.length > S.MAX_NAME_LENGTH) name = name.slice(0, S.MAX_NAME_LENGTH);
        copy.name = name;
        next.splice(index + 1, 0, copy);
        await saveRules(next, 'Rule duplicated');
      });

      const remove = el('button', { type: 'button', class: 'btn danger-ghost small', text: 'Delete' });
      remove.addEventListener('click', async () => {
        if (!window.confirm(T('Delete rule “{name}”?', { name: rule.name }))) return;
        const next = S.clone(state.rules);
        next.splice(index, 1);
        await saveRules(next, 'Rule deleted');
      });

      actions.append(up, down, edit, duplicate, remove);
      card.appendChild(actions);
      list.appendChild(card);
    });
    localize(list);
  }

  /* --------------------------------------------------------------- settings */

  function syncSettingsInputs() {
    $('masterEnabled').checked = !!state.settings.enabled;
    $('masterLabel').textContent = T(state.settings.enabled ? 'Blocking on' : 'Blocking off');
    $('followLookups').checked = !!state.settings.followLookupsEnabled;
    $('unknownBehavior').value = state.settings.unknownFollowBehavior;
    if ($('aiOnlineProvider')) $('aiOnlineProvider').value = state.settings.aiOnlineProvider;
    if ($('aiRuleProvider')) $('aiRuleProvider').value = state.settings.aiRuleProvider;
    for (const provider of S.API_PROVIDERS) {
      const baseField = provider.baseUrlField || 'openaiBaseUrl';
      if ($(baseField)) $(baseField).value = state.settings[baseField] || provider.baseUrl || '';
      if ($(provider.keyField)) $(provider.keyField).value = state.settings[provider.keyField] || '';
      if ($(provider.classifierModelField)) $(provider.classifierModelField).value = state.settings[provider.classifierModelField] || '';
      if ($(provider.ruleModelField)) $(provider.ruleModelField).value = state.settings[provider.ruleModelField] || '';
      syncModelSelectForField(provider.classifierModelField);
      syncModelSelectForField(provider.ruleModelField);
    }
  }

  /* ----------------------------------------------------------------- editor */

  function editorDraft() {
    return state.editing ? state.editing.draft : null;
  }

  function showEditorErrors(errors) {
    const box = $('editorErrors');
    box.replaceChildren();
    if (!errors || errors.length === 0) {
      box.hidden = true;
      return;
    }
    box.hidden = false;
    const list = el('ul');
    for (const message of errors) list.appendChild(el('li', { text: message }));
    box.appendChild(el('strong', { text: T('Please fix the following:') }));
    box.appendChild(list);
    localize(box);
  }

  function placeholderForOp(op) {
    if (op === 'matches_regex' || op === 'not_matches_regex') return 'Regular expression, e.g. ^crypto|airdrop$';
    if (op === 'contains_normalized' || op === 'not_contains_normalized') {
      return 'Phrase to match (punctuation & spacing ignored)';
    }
    return 'Value to match';
  }

  function removeConditionButton(index) {
    const draft = editorDraft();
    const button = el('button', {
      type: 'button',
      class: 'cond-remove',
      title: 'Remove condition',
      'aria-label': 'Remove condition',
      text: '×',
      disabled: draft.conditions.length <= 1
    });
    button.addEventListener('click', () => {
      const current = editorDraft();
      if (!current || current.conditions.length <= 1) return;
      current.conditions.splice(index, 1);
      renderConditions();
    });
    return button;
  }

  function updateActionLabelField() {
    const action = $('ruleAction').value;
    $('labelField').hidden = action !== 'collapse';
  }

  function renderConditions() {
    const draft = editorDraft();
    const list = $('conditionsList');
    if (!draft || !list) return;
    list.replaceChildren();
    draft.conditions.forEach((condition, index) => {
      const type = condition.type || 'fact';
      if (type === 'classifier') {
        const row = el('div', { class: 'cond-row' });
        const main = el('div', { class: 'cond-main' });

        const typeSel = makeSelect(
          [
            { value: 'fact', label: 'Fact' },
            { value: 'classifier', label: 'AI classifier' }
          ],
          'classifier',
          { class: 'cond-type', 'aria-label': 'Condition type' }
        );
        typeSel.addEventListener('change', () => {
          if (typeSel.value === 'fact') {
            delete condition.target;
            delete condition.expect;
            delete condition.provider;
            delete condition.instruction;
            condition.type = 'fact';
            condition.field = 'text';
            condition.op = 'contains';
            condition.value = '';
            condition.caseSensitive = false;
            renderConditions();
          }
        });

        const providerSel = makeSelect(
          S.CLASSIFIER_PROVIDERS.map((p) => ({
            value: p.id,
            label: p.id === 'apple-fm' ? T(p.shortLabel + ' (on-device)') : T(p.shortLabel)
          })),
          condition.provider,
          { class: 'cond-op wide', 'aria-label': 'Classifier provider' }
        );
        providerSel.addEventListener('change', () => {
          condition.provider = providerSel.value;
        });

        const targetSel = makeSelect(
          S.CLASSIFIER_TARGETS.map((t) => ({ value: t.value, label: t.label })),
          condition.target,
          { class: 'cond-op wide', 'aria-label': 'Text to classify' }
        );
        targetSel.addEventListener('change', () => {
          condition.target = targetSel.value;
        });

        const expectSel = makeSelect(
          [
            { value: 'true', label: 'matches (YES)' },
            { value: 'false', label: 'does not match (NO)' }
          ],
          String(condition.expect !== false),
          { class: 'cond-op', 'aria-label': 'Expected classifier answer' }
        );
        expectSel.addEventListener('change', () => {
          condition.expect = expectSel.value === 'true';
        });

        main.append(typeSel, providerSel, targetSel, expectSel, removeConditionButton(index));
        row.appendChild(main);

        const instruction = el('textarea', {
          class: 'cond-instruction',
          rows: '2',
          placeholder: 'Describe what to detect, e.g. “Does this post promote cryptocurrency or ask people to buy an asset?”',
          'aria-label': 'Classifier instruction'
        });
        instruction.value = condition.instruction || '';
        instruction.addEventListener('input', () => {
          condition.instruction = instruction.value;
        });
        row.appendChild(instruction);
        row.appendChild(
          el('div', {
            class: 'cond-note',
            text:
              'The active Online tweet classification AI selected above answers YES or NO; pick “does not match (NO)” to block when the answer is NO. Make sure that provider is configured and available above.'
          })
        );
        list.appendChild(row);
        return;
      }

      // Normalise a fact condition whose field is no longer known.
      if (!S.FIELD_MAP[condition.field]) {
        condition.field = 'text';
        condition.op = 'contains';
        condition.value = '';
      }
      const meta = S.FIELD_MAP[condition.field];
      const ops = S.OPERATORS_BY_TYPE[meta.type];
      if (!ops.includes(condition.op)) condition.op = ops[0];
      if (meta.type === 'enum' && !meta.options.some((o) => o.value === condition.value)) {
        condition.value = meta.options[0].value;
      }

      const row = el('div', { class: 'cond-row' });
      const main = el('div', { class: 'cond-main' });

      const typeSel = makeSelect(
        [
          { value: 'fact', label: 'Fact' },
          { value: 'classifier', label: 'AI classifier' }
        ],
        'fact',
        { class: 'cond-type', 'aria-label': 'Condition type' }
      );
      typeSel.addEventListener('change', () => {
        if (typeSel.value === 'classifier') {
          delete condition.field;
          delete condition.op;
          delete condition.value;
          delete condition.caseSensitive;
          condition.type = 'classifier';
          condition.provider = 'apple-fm';
          condition.instruction = '';
          condition.target = 'fullText';
          condition.expect = true;
          renderConditions();
        }
      });
      main.appendChild(typeSel);

      const fieldSel = el('select', { class: 'cond-field', 'aria-label': 'Field' });
      const groups = new Map();
      for (const field of S.FIELDS) {
        if (!groups.has(field.group)) {
          const group = el('optgroup', { label: field.group });
          groups.set(field.group, group);
          fieldSel.appendChild(group);
        }
        groups.get(field.group).appendChild(el('option', { value: field.id }, field.label));
      }
      fieldSel.value = condition.field;
      fieldSel.addEventListener('change', () => {
        const nextMeta = S.FIELD_MAP[fieldSel.value];
        condition.field = nextMeta.id;
        const nextOps = S.OPERATORS_BY_TYPE[nextMeta.type];
        condition.op = nextOps[0];
        if (nextMeta.type === 'boolean') {
          delete condition.value;
          delete condition.caseSensitive;
        } else if (nextMeta.type === 'enum') {
          condition.value = nextMeta.options[0].value;
          delete condition.caseSensitive;
        } else if (nextMeta.type === 'number') {
          condition.value = '0';
          delete condition.caseSensitive;
        } else {
          condition.value = '';
          condition.caseSensitive = false;
        }
        renderConditions();
      });
      main.appendChild(fieldSel);

      const opSel = makeSelect(
        ops.map((op) => ({ value: op, label: S.OPERATOR_LABELS[op] || op })),
        condition.op,
        { class: 'cond-op', 'aria-label': 'Operator' }
      );
      opSel.addEventListener('change', () => {
        condition.op = opSel.value;
        renderConditions();
      });
      main.appendChild(opSel);

      let valueControl = null;
      if (meta.type === 'enum') {
        valueControl = makeSelect(
          meta.options.map((o) => ({ value: o.value, label: o.label })),
          condition.value,
          { class: 'cond-value', 'aria-label': 'Value' }
        );
        valueControl.addEventListener('change', () => {
          condition.value = valueControl.value;
        });
      } else if (meta.type === 'number') {
        valueControl = el('input', {
          type: 'number',
          step: 'any',
          class: 'cond-value',
          placeholder: 'Number',
          'aria-label': 'Numeric value'
        });
        valueControl.value = condition.value === undefined || condition.value === null ? '' : String(condition.value);
        valueControl.addEventListener('input', () => {
          condition.value = valueControl.value;
        });
      } else if (meta.type === 'string') {
        const isRegex = condition.op === 'matches_regex' || condition.op === 'not_matches_regex';
        valueControl = el('input', {
          type: 'text',
          class: 'cond-value' + (isRegex ? ' grow' : ''),
          placeholder: placeholderForOp(condition.op),
          'aria-label': 'Value'
        });
        valueControl.value = condition.value === undefined || condition.value === null ? '' : String(condition.value);
        valueControl.addEventListener('input', () => {
          condition.value = valueControl.value;
        });
      }
      if (valueControl) main.appendChild(valueControl);

      if (meta.type === 'string') {
        const caseBox = el('input', {
          type: 'checkbox',
          checked: !!condition.caseSensitive,
          'aria-label': 'Case sensitive'
        });
        caseBox.addEventListener('change', () => {
          condition.caseSensitive = caseBox.checked;
        });
        main.appendChild(el('label', { class: 'cond-case', title: 'Case sensitive' }, caseBox, 'Aa'));
      }

      main.appendChild(removeConditionButton(index));
      row.appendChild(main);

      if (condition.op === 'matches_regex' || condition.op === 'not_matches_regex') {
        row.appendChild(
          el('div', {
            class: 'cond-note',
            text: 'JavaScript regular expression. Case-insensitive unless “Aa” is checked.'
          })
        );
      } else if (meta.type === 'boolean') {
        const note =
          condition.field === 'authorFollowed'
            ? 'Uses follow data from X; Feed Sieve X checks unknown authors automatically when enabled in Follow checks.'
            : 'Boolean comparison; no value is needed.';
        row.appendChild(el('div', { class: 'cond-note', text: note }));
      }
      list.appendChild(row);
    });
    localize(list);
  }

  function syncDraftFromBasics() {
    const draft = editorDraft();
    if (!draft) return;
    draft.name = $('ruleName').value;
    draft.description = $('ruleDescription').value;
    const matchInput = document.querySelector('input[name="ruleMatch"]:checked');
    draft.match = matchInput ? matchInput.value : 'all';
    draft.action = draft.action && typeof draft.action === 'object' ? draft.action : { type: 'hide', label: '' };
    draft.action.type = $('ruleAction').value;
    draft.action.label = $('ruleLabel').value;
    draft.enabled = $('ruleEnabled').checked;
  }

  function openEditor(index, templateId) {
    let draft;
    let editingIndex = index;
    if (typeof index === 'number' && index >= 0) {
      draft = S.clone(state.rules[index]);
    } else {
      draft = S.templateRule(templateId || 'blank');
      editingIndex = -1;
      for (const condition of draft.conditions || []) {
        if ((condition.type || 'fact') === 'classifier') {
          condition.provider = state.settings.aiOnlineProvider === 'openai-compatible' ? 'openai-compatible' : 'apple-fm';
        }
      }
    }
    if (!Array.isArray(draft.conditions) || draft.conditions.length === 0) {
      draft.conditions = [{ type: 'fact', field: 'text', op: 'contains', value: '', caseSensitive: false }];
    }
    draft.action = draft.action && typeof draft.action === 'object' ? draft.action : { type: 'hide', label: '' };
    draft.match = draft.match === 'any' ? 'any' : 'all';
    state.editing = { index: editingIndex, draft };

    $('editorTitle').textContent = T(editingIndex >= 0 ? 'Edit rule' : 'New rule');
    $('ruleName').value = draft.name || '';
    $('ruleDescription').value = draft.description || '';
    const matchRadio = document.querySelector('input[name="ruleMatch"][value="' + draft.match + '"]');
    if (matchRadio) matchRadio.checked = true;
    $('ruleAction').value = draft.action.type === 'collapse' ? 'collapse' : 'hide';
    $('ruleLabel').value = draft.action.label || '';
    $('ruleEnabled').checked = draft.enabled !== false;
    updateActionLabelField();
    renderConditions();
    showEditorErrors([]);
    localize($('editorBackdrop'));
    $('editorBackdrop').hidden = false;
    setTimeout(() => {
      try {
        $('ruleName').focus();
      } catch {
        /* ignore */
      }
    }, 20);
  }

  function closeEditor() {
    $('editorBackdrop').hidden = true;
    state.editing = null;
  }

  async function saveEditor() {
    if (!state.editing) return;
    const editing = state.editing;
    syncDraftFromBasics();
    const draft = editing.draft;
    const errors = S.validateRule(draft);
    if (errors.length > 0) {
      showEditorErrors(errors);
      return;
    }
    if (editing.index < 0 && state.rules.length >= 100) {
      showEditorErrors(['A maximum of 100 rules is supported.']);
      return;
    }
    const normalized = S.normalizeRule(draft);
    if (!normalized) {
      showEditorErrors(['The rule could not be saved. Please check its conditions.']);
      return;
    }
    const next = S.clone(state.rules);
    if (editing.index >= 0) next[editing.index] = normalized;
    else next.push(normalized);
    try {
      await saveRules(next, editing.index >= 0 ? 'Rule saved' : 'Rule added');
      closeEditor();
    } catch (err) {
      showEditorErrors(['Could not save the rule: ' + (err.message || err)]);
    }
  }

  function addCondition(kind) {
    const draft = editorDraft();
    if (!draft) return;
    if (draft.conditions.length >= S.MAX_CONDITIONS_PER_RULE) {
      showEditorErrors([T('A rule can have at most {n} conditions.', { n: S.MAX_CONDITIONS_PER_RULE })]);
      return;
    }
    if (kind === 'classifier') {
      draft.conditions.push({
        type: 'classifier',
        provider: 'apple-fm',
        instruction: '',
        target: 'fullText',
        expect: true
      });
    } else {
      draft.conditions.push({ type: 'fact', field: 'text', op: 'contains', value: '', caseSensitive: false });
    }
    showEditorErrors([]);
    renderConditions();
  }

  /* ----------------------------------------------------------- import/export */

  function exportRules() {
    const payload = {
      app: 'feed-sieve-x',
      version: S.VERSION,
      exportedAt: new Date().toISOString(),
      rules: state.rules
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const anchor = el('a', { href: url, download: 'feed-sieve-x-rules.json' });
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('Rules exported');
  }

  async function importRulesFromFile(file) {
    let data;
    try {
      const text = await file.text();
      data = JSON.parse(text);
    } catch {
      showToast('Import failed: the file is not valid JSON.');
      return;
    }
    const rawRules = Array.isArray(data) ? data : data && Array.isArray(data.rules) ? data.rules : null;
    if (!rawRules) {
      showToast('Import failed: no “rules” array found.');
      return;
    }
    if (rawRules.length > 100) {
      showToast('Import failed: too many rules (maximum 100).');
      return;
    }
    for (let i = 0; i < rawRules.length; i += 1) {
      const errors = S.validateRule(rawRules[i]);
      if (errors.length > 0) {
        showToast('Import failed: rule ' + (i + 1) + ' is invalid — ' + errors[0]);
        return;
      }
    }
    if (!window.confirm(T('Import {n} rule(s) and replace your current rules?', { n: rawRules.length }))) return;
    try {
      await saveRules(S.normalizeRules(rawRules), 'Rules imported');
    } catch (err) {
      showToast('Import failed: ' + (err.message || err));
    }
  }

  /* ------------------------------------------------------------- event wiring */

  function wireEvents() {
    $('uiLanguage').addEventListener('change', async () => {
      try {
        await storageSet({ [KEYS.uiLang]: $('uiLanguage').value });
      } catch {
        /* ignore */
      }
      location.reload();
    });
    $('masterEnabled').addEventListener('change', () => {
      saveSettings({ enabled: $('masterEnabled').checked }).catch(() => showToast('Could not save settings'));
    });
    $('followLookups').addEventListener('change', () => {
      saveSettings({ followLookupsEnabled: $('followLookups').checked }).catch(() => showToast('Could not save settings'));
    });
    $('unknownBehavior').addEventListener('change', () => {
      saveSettings({ unknownFollowBehavior: $('unknownBehavior').value }).catch(() => showToast('Could not save settings'));
    });

    $('btnWriteRule').addEventListener('click', writeRuleWithAi);
    $('btnLearnRule').addEventListener('click', learnRuleFromBlocked);
    $('btnClearBlocked').addEventListener('click', async () => {
      if (!window.confirm(T('Clear all blocked posts collected for Apple FM rule learning?'))) return;
      await storageRemove(KEYS.blockedPosts);
      state.blockedPosts = [];
      state.learnOptions = [];
      updateLearnUi();
      showToast('Blocked posts cleared');
    });
    $('ruleWriterInput').addEventListener('keydown', (event) => {
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
        event.preventDefault();
        writeRuleWithAi();
      }
    });
    $('btnAddRule').addEventListener('click', () => openEditor(-1, 'blank'));
    $('btnAddKeywordRule').addEventListener('click', () => openEditor(-1, 'keyword'));
    $('btnAddAiRule').addEventListener('click', () => openEditor(-1, 'ai'));

    $('btnResetRules').addEventListener('click', async () => {
      if (!window.confirm(T('Replace all current rules with the built-in rules?'))) return;
      try {
        await saveRules(S.cloneDefaultRules(), 'Built-in rules restored');
      } catch (err) {
        showToast('Could not restore: ' + (err.message || err));
      }
    });

    $('btnExport').addEventListener('click', exportRules);
    $('btnImport').addEventListener('click', () => $('importFile').click());
    $('importFile').addEventListener('change', async () => {
      const file = $('importFile').files && $('importFile').files[0];
      $('importFile').value = '';
      if (file) await importRulesFromFile(file);
    });

    $('btnRecheckBridge').addEventListener('click', () => refreshBridgeStatus());
    $('aiOnlineProvider').addEventListener('change', async () => {
      const provider = $('aiOnlineProvider').value;
      try {
        await saveSettings({ aiOnlineProvider: provider });
        const next = S.clone(state.rules);
        let updated = 0;
        for (const rule of next) {
          for (const condition of rule.conditions || []) {
            if ((condition.type || 'fact') === 'classifier' && condition.provider !== provider) {
              condition.provider = provider;
              updated += 1;
            }
          }
        }
        if (updated > 0) {
          await saveRules(next, T('Updated classifier provider for {n} condition(s).', { n: updated }));
        }
      } catch (err) {
        showToast(T('Could not save settings'));
      }
      if (provider !== 'apple-fm') await refreshApiStatus(provider);
    });
    $('aiRuleProvider').addEventListener('change', async () => {
      await saveSettings({ aiRuleProvider: $('aiRuleProvider').value }).catch(() => showToast('Could not save settings'));
      if ($('aiRuleProvider').value !== 'apple-fm') await refreshApiStatus($('aiRuleProvider').value);
    });

    $('btnClearRelations').addEventListener('click', async () => {
      if (!window.confirm(T('Clear all cached follow statuses? Open X tabs will re-check authors as needed.'))) return;
      await storageRemove(KEYS.relations);
      showToast('Cached follow status cleared');
    });

    $('btnClearClassifierCache').addEventListener('click', async () => {
      if (!window.confirm(T('Clear all cached AI classification results?'))) return;
      await storageRemove(KEYS.classifierCache);
      showToast('AI result cache cleared');
    });

    // Editor
    $('btnCloseEditor').addEventListener('click', closeEditor);
    $('btnCancelEditor').addEventListener('click', closeEditor);
    $('btnSaveRule').addEventListener('click', saveEditor);
    $('editorBackdrop').addEventListener('mousedown', (event) => {
      if (event.target === $('editorBackdrop')) closeEditor();
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape' && !$('editorBackdrop').hidden) closeEditor();
      if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && !$('editorBackdrop').hidden) saveEditor();
    });
    $('btnAddCondition').addEventListener('click', () => addCondition('fact'));
    $('btnAddClassifierCondition').addEventListener('click', () => addCondition('classifier'));
    $('ruleAction').addEventListener('change', updateActionLabelField);

    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local') return;
      if (changes[KEYS.rules]) {
        state.rules = S.normalizeRules(changes[KEYS.rules].newValue);
        renderRules();
      }
      if (changes[KEYS.settings]) {
        state.settings = S.normalizeSettings(changes[KEYS.settings].newValue);
        syncSettingsInputs();
      }
      if (changes[KEYS.blockedPosts]) {
        const items = changes[KEYS.blockedPosts].newValue && Array.isArray(changes[KEYS.blockedPosts].newValue.items)
          ? changes[KEYS.blockedPosts].newValue.items
          : [];
        state.blockedPosts = items.filter((item) => item && typeof item.text === 'string');
        state.learnOptions = [];
        updateLearnUi();
      }
    });
  }

  /* ------------------------------------------------------------------- start */

  async function loadInitial() {
    const stored = await storageGet([KEYS.settings, KEYS.rules, KEYS.blockedPosts, KEYS.uiLang]);
    const pref = stored[KEYS.uiLang] === 'zh' || stored[KEYS.uiLang] === 'en' ? stored[KEYS.uiLang] : 'auto';
    state.uiLangPref = pref;
    if (I18N) {
      I18N.setLang(I18N.detectLang(pref));
      $('uiLanguage').value = pref;
      I18N.translateDom(document);
    }
    state.settings = S.normalizeSettings(stored[KEYS.settings]);
    state.rules = S.normalizeRules(stored[KEYS.rules]);
    populateProviderSelects();
    renderApiProviderSettings();
    const blockedItems =
      stored[KEYS.blockedPosts] && Array.isArray(stored[KEYS.blockedPosts].items) ? stored[KEYS.blockedPosts].items : [];
    state.blockedPosts = blockedItems.filter((item) => item && typeof item.text === 'string');
    const patch = {};
    if (stored[KEYS.settings] === undefined) patch[KEYS.settings] = state.settings;
    if (stored[KEYS.rules] === undefined) patch[KEYS.rules] = state.rules;
    if (Object.keys(patch).length > 0) {
      try {
        await storageSet(patch);
      } catch {
        /* ignore */
      }
    }
    syncSettingsInputs();
    renderRules();
    renderBridge();
    updateLearnUi();
    refreshBridgeStatus();
    refreshAllApiStatuses();
  }

  wireEvents();
  loadInitial().catch((err) => {
    console.error('[Feed Sieve X] options failed to load:', err);
    showToast('Failed to load settings.');
  });
})();
