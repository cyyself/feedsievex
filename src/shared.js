/*
 * Feed Sieve X — shared definitions, text analysis and the rule engine.
 *
 * This file is loaded by the content script, the popup, the options page and
 * the background service worker, and is also require()-able from Node tests.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else {
    root.FeedSieveShared = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function tr(text, params) {
    const api = typeof globalThis !== 'undefined' ? globalThis.FeedSieveI18N : null;
    let out = api && typeof api.t === 'function' ? api.t(text, params) : String(text);
    if (!api && params) {
      for (const key of Object.keys(params)) {
        out = out.split('{' + key + '}').join(String(params[key]));
      }
    }
    return out;
  }

  const APP_SOURCE = 'feed-sieve';
  const VERSION = 1;

  const STORAGE_KEYS = {
    settings: 'feedSieve.settings.v1',
    rules: 'feedSieve.rules.v1',
    relations: 'feedSieve.relations.v1',
    classifierCache: 'feedSieve.classifierCache.v1',
    blockedPosts: 'feedSieve.blockedPosts.v1',
    uiLang: 'feedSieve.uiLang.v1',
    migrations: 'feedSieve.migrations.v1'
  };

  const DEFAULT_SETTINGS = {
    enabled: true,
    followLookupsEnabled: false,
    // What to do when an enabled rule needs `authorFollowed` but X's data
    // does not tell us yet (and the active lookup has not answered):
    //   'show'  — keep the tweet visible (safe default)
    //   'block' — assume "not followed" (aggressive, can hide followed authors)
    unknownFollowBehavior: 'show',
    aiOnlineProvider: 'apple-fm',
    aiRuleProvider: 'apple-fm',
    openaiBaseUrl: 'https://api.openai.com/v1',
    openaiApiKey: '',
    openaiClassifierModel: '',
    openaiRuleModel: '',
    openaiProviderBaseUrl: 'https://api.openai.com/v1',
    openaiProviderApiKey: '',
    openaiProviderClassifierModel: '',
    openaiProviderRuleModel: '',
    deepseekBaseUrl: 'https://api.deepseek.com/v1',
    deepseekApiKey: '',
    deepseekClassifierModel: 'deepseek-flash',
    deepseekRuleModel: '',
    openrouterBaseUrl: 'https://openrouter.ai/api/v1',
    openrouterApiKey: '',
    openrouterClassifierModel: '',
    openrouterRuleModel: '',
    claudeBaseUrl: 'https://api.anthropic.com',
    claudeApiKey: '',
    claudeClassifierModel: '',
    claudeRuleModel: ''
  };

  const TEXT_LANGUAGE_OPTIONS = [
    { value: 'pure-chinese', label: 'Pure Chinese' },
    { value: 'pure-japanese', label: 'Pure Japanese' },
    { value: 'pure-korean', label: 'Pure Korean' },
    { value: 'pure-english', label: 'Pure English (Latin script)' },
    { value: 'pure-russian', label: 'Pure Russian (Cyrillic script)' },
    { value: 'pure-arabic', label: 'Pure Arabic' },
    { value: 'mixed-chinese', label: 'Mixed Chinese' },
    { value: 'other', label: 'Other language / mixed scripts' },
    { value: 'none', label: 'No letters (emoji / numbers / links only)' }
  ];

  const FIELDS = [
    { id: 'text', label: 'Tweet text', type: 'string', group: 'Content' },
    { id: 'quotedText', label: 'Quoted tweet text', type: 'string', group: 'Content' },
    { id: 'fullText', label: 'Tweet + quoted text', type: 'string', group: 'Content' },
    { id: 'parentText', label: 'Parent post text (if a reply)', type: 'string', group: 'Content' },
    { id: 'threadText', label: 'Parent post + reply', type: 'string', group: 'Content' },
    { id: 'textLanguage', label: 'Text language', type: 'enum', options: TEXT_LANGUAGE_OPTIONS, group: 'Content' },
    { id: 'charCount', label: 'Character count', type: 'number', group: 'Content' },
    { id: 'hasMedia', label: 'Has media', type: 'boolean', group: 'Content' },
    { id: 'hasLink', label: 'Has link', type: 'boolean', group: 'Content' },
    { id: 'isQuote', label: 'Is a quote tweet', type: 'boolean', group: 'Content' },
    { id: 'isReply', label: 'Is a reply', type: 'boolean', group: 'Content' },
    { id: 'isRepost', label: 'Is a repost', type: 'boolean', group: 'Content' },
    { id: 'isPromoted', label: 'Is promoted', type: 'boolean', group: 'Content' },
    { id: 'socialContext', label: 'Social context line', type: 'string', group: 'Content' },
    { id: 'authorHandle', label: 'Author handle', type: 'string', group: 'Author' },
    { id: 'authorFollowed', label: 'You follow the author', type: 'boolean', group: 'Author' },
    { id: 'authorIsSelf', label: 'Author is you', type: 'boolean', group: 'Author' },
    { id: 'authorVerified', label: 'Author is verified', type: 'boolean', group: 'Author' }
  ];

  const FIELD_MAP = Object.create(null);
  for (const field of FIELDS) FIELD_MAP[field.id] = field;

  const OPERATORS_BY_TYPE = {
    string: [
      'contains',
      'not_contains',
      'contains_normalized',
      'not_contains_normalized',
      'equals',
      'not_equals',
      'starts_with',
      'ends_with',
      'matches_regex',
      'not_matches_regex'
    ],
    enum: ['equals', 'not_equals'],
    number: ['gt', 'gte', 'lt', 'lte', 'eq', 'neq'],
    boolean: ['is_true', 'is_false']
  };

  const OPERATOR_LABELS = {
    contains: 'contains',
    not_contains: 'does not contain',
    contains_normalized: 'contains (ignoring punctuation/spacing)',
    not_contains_normalized: 'does not contain (ignoring punctuation/spacing)',
    equals: 'is',
    not_equals: 'is not',
    starts_with: 'starts with',
    ends_with: 'ends with',
    matches_regex: 'matches regex',
    not_matches_regex: 'does not match regex',
    gt: '>',
    gte: '>=',
    lt: '<',
    lte: '<=',
    eq: '=',
    neq: '!=',
    is_true: 'is true',
    is_false: 'is false'
  };

  const API_PROVIDERS = [
    {
      id: 'openai',
      label: 'OpenAI API',
      shortLabel: 'OpenAI',
      kind: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      baseUrlField: 'openaiProviderBaseUrl',
      keyField: 'openaiProviderApiKey',
      classifierModelField: 'openaiProviderClassifierModel',
      ruleModelField: 'openaiProviderRuleModel',
      models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'gpt-6.1-terra', 'gpt-6-cyber']
    },
    {
      id: 'deepseek',
      label: 'DeepSeek API',
      shortLabel: 'DeepSeek',
      kind: 'openai',
      baseUrl: 'https://api.deepseek.com/v1',
      baseUrlField: 'deepseekBaseUrl',
      keyField: 'deepseekApiKey',
      classifierModelField: 'deepseekClassifierModel',
      ruleModelField: 'deepseekRuleModel',
      defaultModel: 'deepseek-flash',
      models: ['deepseek-flash', 'deepseek-v4-pro']
    },
    {
      id: 'openrouter',
      label: 'OpenRouter',
      shortLabel: 'OpenRouter',
      kind: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      baseUrlField: 'openrouterBaseUrl',
      keyField: 'openrouterApiKey',
      classifierModelField: 'openrouterClassifierModel',
      ruleModelField: 'openrouterRuleModel',
      models: [
        'openai/gpt-6.3-astra',
        'anthropic/claude-sonnet-5.5',
        'anthropic/claude-opus-5.5',
        'google/gemini-4-neon',
        'deepseek/deepseek-v4.1-flash-1214',
        'openai/gpt-6.2-sol',
        'openai/gpt-6-luna',
        'anthropic/claude-haiku-5.5',
        'anthropic/claude-fable-5.2',
        'anthropic/claude-mythos-5.2'
      ]
    },
    {
      id: 'claude',
      label: 'Claude API (Anthropic)',
      shortLabel: 'Claude API',
      kind: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      baseUrlField: 'claudeBaseUrl',
      keyField: 'claudeApiKey',
      classifierModelField: 'claudeClassifierModel',
      ruleModelField: 'claudeRuleModel',
      models: ['claude-sonnet-5-5', 'claude-opus-5-5', 'claude-haiku-5-5', 'claude-fable-5-2', 'claude-mythos-5-2']
    },
    {
      id: 'openai-compatible',
      label: 'Custom OpenAI-compatible API',
      shortLabel: 'Custom API',
      kind: 'openai',
      customBase: true,
      baseUrlField: 'openaiBaseUrl',
      keyField: 'openaiApiKey',
      classifierModelField: 'openaiClassifierModel',
      ruleModelField: 'openaiRuleModel',
      models: []
    }
  ];

  const CLASSIFIER_PROVIDERS = [
    {
      id: 'apple-fm',
      label: 'Apple Foundation Model (on-device)',
      shortLabel: 'Apple FM',
      description:
        'Classifies the selected text locally using Apple’s Foundation Models framework. Requires macOS 26 or later with Apple Intelligence enabled, plus the native bridge (run native/install.sh).'
    },
    ...API_PROVIDERS.map((provider) => ({
      id: provider.id,
      label: provider.label,
      shortLabel: provider.shortLabel,
      description:
        provider.kind === 'anthropic'
          ? 'Classifies text with the Anthropic Claude Messages API. Text and instructions are sent to Anthropic.'
          : 'Classifies text with the configured OpenAI-compatible chat completions endpoint. Text and instructions are sent to that provider.'
    }))
  ];

  const CLASSIFIER_TARGETS = [
    { value: 'text', label: 'Tweet text' },
    { value: 'quotedText', label: 'Quoted tweet text' },
    { value: 'fullText', label: 'Tweet + quoted text' },
    { value: 'parentText', label: 'Parent post text' },
    { value: 'threadText', label: 'Parent post + reply' }
  ];

  const DEFAULT_RULES = [
    {
      id: 'builtin-spam-phrase-1',
      name: 'Mute spam phrase: 我福不黑，不信你看',
      description:
        'Built-in keyword blocker for the spam phrase “我福不黑，不信你看” and its prefix “没人比我玩的开了吧”. Matches normalized keywords so punctuation/space/emoji variants are blocked too.',
      enabled: true,
      match: 'any',
      conditions: [
        { type: 'fact', field: 'text', op: 'contains_normalized', value: '福不黑', caseSensitive: false },
        { type: 'fact', field: 'text', op: 'contains_normalized', value: '没人比我玩的开了吧', caseSensitive: false }
      ],
      action: {
        type: 'collapse',
        label: 'Blocked: spam phrase — click to show'
      }
    },
    {
      id: 'builtin-spam-phrase-2',
      name: 'Mute spam phrase: 比我好看的没我骚，比我骚的没我好看',
      description:
        'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看” and pronoun/punctuation variants. Requires both normalized keywords “好看的没” and “骚的没” and at most 40 characters.',
      enabled: true,
      match: 'all',
      conditions: [
        {
          type: 'fact',
          field: 'text',
          op: 'contains_normalized',
          value: '好看的没',
          caseSensitive: false
        },
        {
          type: 'fact',
          field: 'text',
          op: 'contains_normalized',
          value: '骚的没',
          caseSensitive: false
        },
        {
          type: 'fact',
          field: 'charCount',
          op: 'lte',
          value: 40
        }
      ],
      action: {
        type: 'collapse',
        label: 'Blocked: spam phrase — click to show'
      }
    },
    {
      id: 'builtin-ai-summary-bot',
      name: 'AI summary bot replies',
      description:
        "Built-in AI classifier that hides replies which merely summarize or restate the parent post, as AI summary bots often do. Uses the parent post text (threadText) from X's GraphQL responses when available. Requires the Apple FM bridge.",
      enabled: true,
      match: 'all',
      conditions: [
        { type: 'fact', field: 'isReply', op: 'is_true' },
        {
          type: 'fact',
          field: 'text',
          op: 'not_matches_regex',
          value: '^(?:@[A-Za-z0-9_]+\\s+)*(?:yes|no)\\b',
          caseSensitive: false
        },
        {
          type: 'classifier',
          provider: 'apple-fm',
          instruction:
            "Is the reply a bot-like summary of the parent post? Answer YES only if it is a neutral restatement of the parent post's points in any language or script, with or without labels like 'Summary:', 'TL;DR:', '总结:', '摘要:', '要約:', or '요약:'. Answer NO for answers to a question, single words or names, short direct replies, opinions, personal reactions, or new information.",
          target: 'threadText',
          expect: true
        }
      ],
      action: {
        type: 'hide',
        label: ''
      }
    },
  ];

  const TEMPLATES = {
    keyword: {
      id: '',
      name: 'Keyword blocker',
      description: 'Blocks tweets whose text contains a word or phrase.',
      enabled: true,
      match: 'all',
      conditions: [{ type: 'fact', field: 'text', op: 'contains', value: 'spoiler', caseSensitive: false }],
      action: { type: 'collapse', label: 'Blocked: contains a blocked keyword — click to show' }
    },
    ai: {
      id: '',
      name: 'AI classifier rule',
      description: 'Blocks tweets that an on-device Apple Foundation Model classifies as matching your instruction.',
      enabled: true,
      match: 'all',
      conditions: [
        {
          type: 'classifier',
          provider: 'apple-fm',
          instruction: 'Does this post promote cryptocurrency, a token, or ask people to buy an asset?',
          target: 'fullText',
          expect: true
        }
      ],
      action: { type: 'hide', label: '' }
    },
    blank: {
      id: '',
      name: 'New rule',
      description: '',
      enabled: true,
      match: 'all',
      conditions: [{ type: 'fact', field: 'text', op: 'contains', value: '', caseSensitive: false }],
      action: { type: 'hide', label: '' }
    }
  };

  const MAX_RULES = 100;
  const MAX_CONDITIONS_PER_RULE = 12;
  const MAX_NAME_LENGTH = 80;
  const MAX_INSTRUCTION_LENGTH = 1000;
  const MAX_LABEL_LENGTH = 160;

  /* ------------------------------------------------------------ utilities */

  function clone(value) {
    return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
  }

  function cloneDefaultRules() {
    return clone(DEFAULT_RULES);
  }

  function newRuleId() {
    return 'rule-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function newId() {
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  function isPlainObject(value) {
    return !!value && typeof value === 'object' && !Array.isArray(value);
  }

  // cyrb53: fast, deterministic, non-cryptographic string hash (53 bits).
  function hashString(str, seed) {
    let h1 = 0xdeadbeef ^ (seed || 0);
    let h2 = 0x41c6ce57 ^ (seed || 0);
    for (let i = 0; i < str.length; i += 1) {
      const ch = str.charCodeAt(i);
      h1 = Math.imul(h1 ^ ch, 2654435761);
      h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
  }

  /* -------------------------------------------------------- text analysis */

  const RE_URL = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;
  const RE_WWW = /\bwww\.[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/gi;
  const RE_DOMAIN =
    /\b(?:[A-Za-z0-9-]+\.)+[A-Za-z]{2,}(?:\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]*)?/g;
  const RE_MENTION = /(^|[^\w])@[A-Za-z0-9_]{1,15}\b/g;

  /**
   * Removes parts of a tweet that are not prose: URLs, bare domains (including
   * t.co links rendered by X), and @mentions. Emoji, numbers, punctuation and
   * hashtag markers are left in place — they are ignored by the letter scan.
   */
  function stripNonProse(raw) {
    let text = String(raw == null ? '' : raw);
    text = text.replace(RE_URL, ' ');
    text = text.replace(RE_WWW, ' ');
    text = text.replace(RE_DOMAIN, ' ');
    text = text.replace(RE_MENTION, '$1 ');
    return text;
  }

  /**
   * Classifies the writing system / language of a tweet after removing URLs,
   * domains and @mentions. Digits, punctuation, symbols/emoji, whitespace and
   * combining marks are ignored.
   *
   * Values:
   *   pure-chinese   — all letters are Han (Simplified or Traditional)
   *   pure-japanese  — kana (Hiragana/Katakana) with or without Han, no other scripts
   *   pure-korean    — Hangul with or without Han, no other scripts
   *   pure-english   — all letters are Latin script (also matches other Latin-script
   *                    languages such as French/Spanish; script-based, not a dictionary)
   *   pure-russian   — all letters are Cyrillic script (Russian/Ukrainian/etc.)
   *   pure-arabic    — all letters are Arabic script
   *   mixed-chinese  — Han plus another script (e.g. English + Chinese)
   *   other          — any other language or multi-script mix (Thai, Greek, etc.)
   *   none           — no letters at all
   *
   * Note: Kanji-only Japanese is indistinguishable from Chinese and maps to
   * pure-chinese; Latin-script languages other than English map to pure-english.
   */
  function analyzeText(raw) {
    const rawText = String(raw == null ? '' : raw);
    const prose = stripNonProse(rawText);
    const counts = {
      han: 0,
      hiragana: 0,
      katakana: 0,
      hangul: 0,
      latin: 0,
      cyrillic: 0,
      arabic: 0,
      otherLetters: 0
    };
    for (const ch of prose) {
      // Japanese prolonged sound mark / iteration marks are Script=Common;
      // treat them as neutral so kana text stays pure-japanese.
      if (ch === '\u30FC' || ch === '\u3005' || ch === '\u303B') continue;
      if (/\p{Script=Han}/u.test(ch)) counts.han += 1;
      else if (/\p{Script=Hiragana}/u.test(ch)) counts.hiragana += 1;
      else if (/\p{Script=Katakana}/u.test(ch)) counts.katakana += 1;
      else if (/\p{Script=Hangul}/u.test(ch)) counts.hangul += 1;
      else if (/\p{Script=Latin}/u.test(ch)) counts.latin += 1;
      else if (/\p{Script=Cyrillic}/u.test(ch)) counts.cyrillic += 1;
      else if (/\p{Script=Arabic}/u.test(ch)) counts.arabic += 1;
      else if (/\p{L}/u.test(ch)) counts.otherLetters += 1;
    }
    const han = counts.han;
    const kana = counts.hiragana + counts.katakana;
    const hangul = counts.hangul;
    const latin = counts.latin;
    const cyrillic = counts.cyrillic;
    const arabic = counts.arabic;
    const otherLetters = counts.otherLetters;
    const letterCount = han + kana + hangul + latin + cyrillic + arabic + otherLetters;

    let textLanguage;
    if (letterCount === 0) textLanguage = 'none';
    else if (han > 0 && han === letterCount) textLanguage = 'pure-chinese';
    else if (kana > 0 && kana + han === letterCount) textLanguage = 'pure-japanese';
    else if (hangul > 0 && hangul + han === letterCount) textLanguage = 'pure-korean';
    else if (latin > 0 && latin === letterCount) textLanguage = 'pure-english';
    else if (cyrillic > 0 && cyrillic === letterCount) textLanguage = 'pure-russian';
    else if (arabic > 0 && arabic === letterCount) textLanguage = 'pure-arabic';
    else if (han > 0) textLanguage = 'mixed-chinese';
    else textLanguage = 'other';

    return {
      textLanguage,
      letterCount,
      charCount: Array.from(rawText).length
    };
  }

  // Older builds included a Chinese gloss in some classifier templates.
  // Strip that parenthetical from stored descriptions/instructions so labels
  // and prompts stay English-only.
  const LEGACY_GLOSS_RE = /\s*[\uFF08(]\s*\u60C5\u7EEA\u6E32\u6CC4\s*[\uFF09)]/g;

  function stripLegacyGloss(text) {
    return String(text == null ? '' : text).replace(LEGACY_GLOSS_RE, '').trim();
  }

  function classifierCacheKey(condition, text) {
    const provider = String(condition.provider || '');
    const instruction = String(condition.instruction || '').trim();
    return provider + ':' + hashString(provider + '\u0000' + instruction + '\u0000' + String(text));
  }

  /* --------------------------------------------------------------- validation */

  function allowedOperators(fieldId) {
    const meta = FIELD_MAP[fieldId];
    return meta ? OPERATORS_BY_TYPE[meta.type] : [];
  }

  function validateCondition(condition) {
    const errors = [];
    if (!isPlainObject(condition)) return ['Condition must be an object.'];

    const type = condition.type || 'fact';
    if (type === 'classifier') {
      if (!CLASSIFIER_PROVIDERS.some((p) => p.id === condition.provider)) {
        errors.push('Unknown AI classifier provider.');
      }
      if (typeof condition.instruction !== 'string' || !condition.instruction.trim()) {
        errors.push('AI classifier instruction is required.');
      } else if (condition.instruction.length > MAX_INSTRUCTION_LENGTH) {
        errors.push('AI classifier instruction is too long.');
      }
      if (!CLASSIFIER_TARGETS.some((t) => t.value === condition.target)) {
        errors.push('Unknown AI classifier text target.');
      }
      if (typeof condition.expect !== 'boolean') {
        errors.push('AI classifier expectation must be true or false.');
      }
      return errors;
    }

    if (type !== 'fact') errors.push('Unknown condition type.');
    const meta = FIELD_MAP[condition.field];
    if (!meta) {
      errors.push('Unknown field.');
      return errors;
    }
    const ops = OPERATORS_BY_TYPE[meta.type];
    if (!ops.includes(condition.op)) {
      errors.push('Operator “' + condition.op + '” is not valid for ' + meta.label + '.');
      return errors;
    }

    if (meta.type === 'boolean') return errors;

    if (meta.type === 'number') {
      if (condition.value === '' || condition.value === null || condition.value === undefined || !Number.isFinite(Number(condition.value))) {
        errors.push(meta.label + ' needs a numeric value.');
      }
      return errors;
    }

    if (typeof condition.value !== 'string' || condition.value === '') {
      errors.push(meta.label + ' needs a value.');
      return errors;
    }

    if (meta.type === 'enum') {
      if (!meta.options.some((o) => o.value === condition.value)) {
        errors.push('Unknown option for ' + meta.label + '.');
      }
      return errors;
    }

    // string
    if (
      (condition.op === 'contains_normalized' || condition.op === 'not_contains_normalized') &&
      !stripForNormalizedContains(condition.value, true)
    ) {
      errors.push('Value must include at least one letter, digit, or Han character.');
    }
    if ((condition.op === 'matches_regex' || condition.op === 'not_matches_regex') && condition.value.length <= 500) {
      try {
        new RegExp(condition.value, condition.caseSensitive ? '' : 'i');
      } catch (err) {
        errors.push('Invalid regular expression: ' + err.message);
      }
    }
    return errors;
  }

  function validateRule(rule) {
    const errors = [];
    if (!isPlainObject(rule)) return ['Rule must be an object.'];
    if (typeof rule.name !== 'string' || !rule.name.trim()) {
      errors.push('Rule name is required.');
    } else if (rule.name.length > MAX_NAME_LENGTH) {
      errors.push('Rule name is too long.');
    }
    if (rule.match !== 'all' && rule.match !== 'any') {
      errors.push('Rule combinator must be “all” or “any”.');
    }
    if (!Array.isArray(rule.conditions) || rule.conditions.length === 0) {
      errors.push('Add at least one condition.');
    } else if (rule.conditions.length > MAX_CONDITIONS_PER_RULE) {
      errors.push('A rule can have at most ' + MAX_CONDITIONS_PER_RULE + ' conditions.');
    } else {
      rule.conditions.forEach((condition, index) => {
        const conditionErrors = validateCondition(condition);
        for (const message of conditionErrors) errors.push('Condition ' + (index + 1) + ': ' + message);
      });
    }
    const action = rule.action;
    if (!isPlainObject(action) || (action.type !== 'hide' && action.type !== 'collapse')) {
      errors.push('Action must be “hide” or “collapse”.');
    } else if (action.label !== undefined && (typeof action.label !== 'string' || action.label.length > MAX_LABEL_LENGTH)) {
      errors.push('Placeholder label must be a string of at most ' + MAX_LABEL_LENGTH + ' characters.');
    }
    return errors;
  }

  /** Returns a clean, validated rule, or null when the rule is not usable. */
  function normalizeRule(rule) {
    if (validateRule(rule).length > 0) return null;
    const conditions = rule.conditions.map((condition) => {
      if (condition.type === 'classifier') {
        return {
          type: 'classifier',
          provider: condition.provider,
          instruction: stripLegacyGloss(condition.instruction),
          target: condition.target,
          expect: !!condition.expect
        };
      }
      const meta = FIELD_MAP[condition.field];
      const clean = {
        type: 'fact',
        field: condition.field,
        op: condition.op
      };
      if (meta.type === 'boolean') {
        // no value
      } else if (meta.type === 'number') {
        clean.value = Number(condition.value);
      } else {
        clean.value = condition.value;
        if (meta.type === 'string') clean.caseSensitive = !!condition.caseSensitive;
      }
      return clean;
    });

    return {
      id: typeof rule.id === 'string' && rule.id.trim() ? rule.id.trim() : newRuleId(),
      name: rule.name.trim(),
      description: typeof rule.description === 'string' ? stripLegacyGloss(rule.description) : '',
      enabled: rule.enabled !== false,
      match: rule.match,
      conditions,
      action: {
        type: rule.action.type,
        label: typeof rule.action.label === 'string' ? rule.action.label.trim() : ''
      }
    };
  }

  const BUILTIN_MIGRATION_VERSION = 1;

  const LEGACY_AI_SUMMARY_INSTRUCTIONS = [
    "Is the reply a bot-like summary of the parent post? A summary restates the same points as the parent post in different words, with or without labels like 'Summary:' or 'TL;DR:'.",
    "Is the reply a bot-like summary of the parent post? Answer YES only if it is a neutral restatement of the parent post's points, with or without labels like 'Summary:' or 'TL;DR:'. Answer NO for answers to a question, single words or names, short direct replies, opinions, personal reactions, or new information.",
    "Is the reply a bot-like summary of the parent post? Judge text in any language or script, not just Latin/English; labels like 'Summary:', 'TL;DR:', '总结:', '摘要:', '要約:', or '요약:' are optional. Answer YES only if it is a neutral restatement of the parent post's points. Answer NO for answers to a question, single words or names, short direct replies, opinions, personal reactions, or new information."
  ];

  const LEGACY_SPAM_PHRASE_1_DESCRIPTIONS = new Set([
    'Built-in keyword blocker for the spam phrase “我福不黑，不信你看”. Uses punctuation-insensitive matching so comma/space/emoji variants are blocked too.',
    'Built-in keyword blocker for the spam phrase “我福不黑，不信你看”. Matches the normalized keyword “福不黑” so punctuation/space/emoji and pronoun variants are blocked too.'
  ]);

  const LEGACY_SPAM_PHRASE_2_DESCRIPTIONS = new Set([
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看”. Uses punctuation-insensitive matching so comma/space/emoji variants are blocked too.',
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看”. Uses punctuation-insensitive matching and also catches pronoun-swapped variants such as “比她好看的没她骚比她骚的没她好看”.',
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看” and common pronoun-swapped keyword variants (她/他/你). Uses punctuation-insensitive matching so comma/space/emoji variants are blocked too.',
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看” and pronoun/punctuation variants. Requires both normalized keywords “好看的没” and “骚的没” and at least 7 characters.',
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看” and pronoun/punctuation variants. Requires both normalized keywords “好看的没” and “骚的没” and at least 14 characters.'
  ]);

  const LEGACY_RAPID_RULE_NAMES = new Set([
    'Rapid long posts (bot burst)',
    'Rapid posting burst (bot)',
    'Rapid reply burst (bot)'
  ]);
  const LEGACY_RAPID_RULE_DESCRIPTIONS = new Set([
    'Built-in heuristic that hides posts when the same author has at least two long posts (120+ characters) within one minute, based on tweet timestamps from X GraphQL responses or the page.',
    'Built-in heuristic that hides a post when the same author has at least two long posts (120+ characters) within one minute, or two replies within one minute (replies do not need to be long), based on tweet timestamps from X GraphQL responses or the page.',
    'Built-in heuristic that hides a reply when the same author has at least two replies within one minute (replies do not need to be long), based on tweet timestamps and reply metadata from X GraphQL responses or the page.'
  ]);

  function conditionSignature(condition) {
    if (!condition || typeof condition !== 'object') return '';
    if (condition.type === 'classifier') {
      return JSON.stringify([
        'classifier',
        condition.provider,
        condition.instruction,
        condition.target,
        !!condition.expect
      ]);
    }
    if (condition.type === 'fact') {
      const meta = FIELD_MAP[condition.field];
      const value = meta
        ? meta.type === 'boolean'
          ? null
          : meta.type === 'number'
            ? Number(condition.value)
            : condition.value
        : condition.value;
      const caseSensitive = meta
        ? meta.type === 'string'
          ? !!condition.caseSensitive
          : null
        : condition.caseSensitive === undefined
          ? null
          : !!condition.caseSensitive;
      return JSON.stringify(['fact', condition.field, condition.op, value, caseSensitive]);
    }
    return '';
  }

  function conditionsSignature(conditions) {
    if (!Array.isArray(conditions)) return '';
    return conditions.map(conditionSignature).join('\u0001');
  }

  function fact(field, op, value, caseSensitive) {
    const condition = { type: 'fact', field, op };
    const meta = FIELD_MAP[field];
    if (meta) {
      if (meta.type !== 'boolean') condition.value = value;
      if (meta.type === 'string') condition.caseSensitive = !!caseSensitive;
    } else {
      if (value !== undefined) condition.value = value;
      if (typeof caseSensitive === 'boolean') condition.caseSensitive = caseSensitive;
    }
    return condition;
  }

  function classifier(instruction) {
    return {
      type: 'classifier',
      provider: 'apple-fm',
      instruction,
      target: 'threadText',
      expect: true
    };
  }

  function hasExactAction(rule, type, label) {
    return !!(
      rule &&
      rule.action &&
      rule.action.type === type &&
      String(rule.action.label || '').trim() === label
    );
  }

  function matchSummaryLegacy(rule, fresh) {
    if (rule.id !== fresh.id || rule.name !== fresh.name) return { rule, changed: false };
    if (rule.description !== fresh.description) return { rule, changed: false };
    if (rule.match !== 'all' || !hasExactAction(rule, 'hide', '')) return { rule, changed: false };
    const conditions = rule.conditions;
    if (!Array.isArray(conditions)) return { rule, changed: false };
    const guard = fact('text', 'not_matches_regex', '^(?:@[A-Za-z0-9_]+\\s+)*(?:yes|no)\\b', false);
    const isReply = fact('isReply', 'is_true');
    for (const instruction of LEGACY_AI_SUMMARY_INSTRUCTIONS) {
      const classifierCondition = classifier(instruction);
      const two = [isReply, classifierCondition];
      const three = [isReply, guard, classifierCondition];
      if (conditionsSignature(conditions) === conditionsSignature(two) ||
          conditionsSignature(conditions) === conditionsSignature(three)) {
        return {
          rule: Object.assign({}, rule, { conditions: clone(fresh.conditions), match: fresh.match }),
          changed: true
        };
      }
    }
    return { rule, changed: false };
  }

  function matchSpamPhrase1Legacy(rule, fresh) {
    if (rule.id !== fresh.id || rule.name !== fresh.name) return { rule, changed: false };
    if (!LEGACY_SPAM_PHRASE_1_DESCRIPTIONS.has(rule.description)) return { rule, changed: false };
    if (rule.match !== 'all' || !hasExactAction(rule, 'collapse', 'Blocked: spam phrase — click to show')) {
      return { rule, changed: false };
    }
    const variants = [
      [fact('text', 'contains_normalized', '我福不黑，不信你看', false)],
      [fact('text', 'contains_normalized', '福不黑', false)]
    ];
    if (!variants.some((variant) => conditionsSignature(rule.conditions) === conditionsSignature(variant))) {
      return { rule, changed: false };
    }
    return {
      rule: Object.assign({}, rule, {
        conditions: clone(fresh.conditions),
        match: fresh.match,
        description: fresh.description
      }),
      changed: true
    };
  }

  function matchSpamPhrase2Legacy(rule, fresh) {
    if (rule.id !== fresh.id || rule.name !== fresh.name) return { rule, changed: false };
    if (!LEGACY_SPAM_PHRASE_2_DESCRIPTIONS.has(rule.description)) return { rule, changed: false };
    if (!hasExactAction(rule, 'collapse', 'Blocked: spam phrase — click to show')) return { rule, changed: false };
    const conds = rule.conditions;
    if (!Array.isArray(conds)) return { rule, changed: false };
    const variants = [
      { match: 'all', conditions: [fact('text', 'contains_normalized', '比我好看的没我骚，比我骚的没我好看', false)] },
      {
        match: 'any',
        conditions: [
          fact('text', 'contains_normalized', '比我好看的没我骚，比我骚的没我好看', false),
          fact('text', 'matches_regex', '[我你她他它]好看的没[我你她他它]骚[\\s\\S]{0,12}?[我你她他它]骚的没[我你她他它]好看', false)
        ]
      },
      {
        match: 'any',
        conditions: [
          fact('text', 'contains_normalized', '比我好看的没我骚，比我骚的没我好看', false),
          fact('text', 'contains_normalized', '比她好看的没她骚，比她骚的没她好看', false),
          fact('text', 'contains_normalized', '他好看的没他骚，他骚的没他好看', false),
          fact('text', 'contains_normalized', '你好看的没你骚，你骚的没你好看', false)
        ]
      },
      {
        match: 'all',
        conditions: [
          fact('text', 'contains_normalized', '好看的没', false),
          fact('text', 'contains_normalized', '骚的没', false),
          fact('charCount', 'gte', 14)
        ]
      },
      {
        match: 'all',
        conditions: [
          fact('text', 'contains_normalized', '好看的没', false),
          fact('text', 'contains_normalized', '骚的没', false),
          fact('charCount', 'gte', 7)
        ]
      }
    ];
    const matched = variants.some(
      (variant) =>
        rule.match === variant.match &&
        conditionsSignature(conds) === conditionsSignature(variant.conditions)
    );
    if (!matched) return { rule, changed: false };
    return {
      rule: Object.assign({}, rule, {
        conditions: clone(fresh.conditions),
        match: fresh.match,
        description: fresh.description
      }),
      changed: true
    };
  }

  function isRetiredRapidRule(rule) {
    if (!rule || rule.id !== 'builtin-rapid-long-posts') return false;
    if (!LEGACY_RAPID_RULE_NAMES.has(rule.name) || !LEGACY_RAPID_RULE_DESCRIPTIONS.has(rule.description)) {
      return false;
    }
    if (!hasExactAction(rule, 'hide', '') || !Array.isArray(rule.conditions)) return false;
    const variants = [
      { match: 'all', conditions: [fact('authorLongPostsWithinMinute', 'gte', 2)] },
      {
        match: 'any',
        conditions: [
          fact('authorLongPostsWithinMinute', 'gte', 2),
          fact('authorRepliesWithinMinute', 'gte', 2)
        ]
      },
      {
        match: 'all',
        conditions: [fact('isReply', 'is_true'), fact('authorRepliesWithinMinute', 'gte', 2)]
      }
    ];
    return variants.some(
      (variant) =>
        rule.match === variant.match &&
        conditionsSignature(rule.conditions) === conditionsSignature(variant.conditions)
    );
  }

  /**
   * One-time migration for built-in rules. Only exact historical built-in
   * defaults are upgraded; any user customization is left untouched.
   */
  function migrateBuiltinRules(rawRules) {
    if (!Array.isArray(rawRules)) return { rules: rawRules, changed: false };
    let changed = false;
    const rules = [];
    for (const rule of rawRules) {
      if (isRetiredRapidRule(rule)) {
        changed = true;
        continue;
      }
      const freshSummary = DEFAULT_RULES.find((item) => item.id === 'builtin-ai-summary-bot');
      const freshPhrase1 = DEFAULT_RULES.find((item) => item.id === 'builtin-spam-phrase-1');
      const freshPhrase2 = DEFAULT_RULES.find((item) => item.id === 'builtin-spam-phrase-2');
      let next = rule;
      const summary = matchSummaryLegacy(next, freshSummary);
      if (summary.changed) { next = summary.rule; changed = true; }
      const phrase1 = matchSpamPhrase1Legacy(next, freshPhrase1);
      if (phrase1.changed) { next = phrase1.rule; changed = true; }
      const phrase2 = matchSpamPhrase2Legacy(next, freshPhrase2);
      if (phrase2.changed) { next = phrase2.rule; changed = true; }
      rules.push(next);
    }
    return { rules, changed };
  }

  /**
   * Accepts any stored value and returns a usable rules array.
   * `undefined`/`null` → built-in defaults. An array (even an empty one) is
   * respected, with invalid entries dropped.
   */
  function normalizeRules(raw) {
    if (raw === undefined || raw === null) return cloneDefaultRules();
    if (!Array.isArray(raw)) return cloneDefaultRules();
    const out = [];
    const seenIds = new Set();
    for (const item of raw.slice(0, MAX_RULES)) {
      const rule = normalizeRule(item);
      if (!rule) continue;
      let id = rule.id;
      if (seenIds.has(id)) id = newRuleId();
      rule.id = id;
      seenIds.add(id);
      out.push(rule);
    }
    return out;
  }

  function normalizeSettings(raw) {
    const out = Object.assign({}, DEFAULT_SETTINGS);
    if (!isPlainObject(raw)) return out;
    out.enabled = raw.enabled !== false;
    out.followLookupsEnabled = raw.followLookupsEnabled === true;
    out.unknownFollowBehavior = raw.unknownFollowBehavior === 'block' ? 'block' : 'show';
    out.aiOnlineProvider = typeof raw.aiOnlineProvider === 'string' ? raw.aiOnlineProvider : 'apple-fm';
    out.aiRuleProvider = typeof raw.aiRuleProvider === 'string' ? raw.aiRuleProvider : 'apple-fm';
    out.openaiBaseUrl = typeof raw.openaiBaseUrl === 'string' && raw.openaiBaseUrl.trim()
      ? raw.openaiBaseUrl.trim().replace(/\/+$/, '')
      : DEFAULT_SETTINGS.openaiBaseUrl;
    const stringField = (value, fallback = '') =>
      typeof value === 'string' ? value.trim() : fallback;
    out.openaiApiKey = stringField(raw.openaiApiKey);
    out.openaiClassifierModel = stringField(raw.openaiClassifierModel);
    out.openaiRuleModel = stringField(raw.openaiRuleModel);
    out.openaiProviderBaseUrl = stringField(raw.openaiProviderBaseUrl, DEFAULT_SETTINGS.openaiProviderBaseUrl).replace(/\/+$/, '') || DEFAULT_SETTINGS.openaiProviderBaseUrl;
    out.openaiProviderApiKey = stringField(raw.openaiProviderApiKey);
    out.openaiProviderClassifierModel = stringField(raw.openaiProviderClassifierModel);
    out.openaiProviderRuleModel = stringField(raw.openaiProviderRuleModel);
    out.deepseekBaseUrl = stringField(raw.deepseekBaseUrl, DEFAULT_SETTINGS.deepseekBaseUrl).replace(/\/+$/, '') || DEFAULT_SETTINGS.deepseekBaseUrl;
    out.deepseekApiKey = stringField(raw.deepseekApiKey);
    out.deepseekClassifierModel = stringField(raw.deepseekClassifierModel) || DEFAULT_SETTINGS.deepseekClassifierModel;
    out.deepseekRuleModel = stringField(raw.deepseekRuleModel);
    out.openrouterBaseUrl = stringField(raw.openrouterBaseUrl, DEFAULT_SETTINGS.openrouterBaseUrl).replace(/\/+$/, '') || DEFAULT_SETTINGS.openrouterBaseUrl;
    out.openrouterApiKey = stringField(raw.openrouterApiKey);
    out.openrouterClassifierModel = stringField(raw.openrouterClassifierModel);
    out.openrouterRuleModel = stringField(raw.openrouterRuleModel);
    out.claudeBaseUrl = stringField(raw.claudeBaseUrl, DEFAULT_SETTINGS.claudeBaseUrl).replace(/\/+$/, '') || DEFAULT_SETTINGS.claudeBaseUrl;
    out.claudeApiKey = stringField(raw.claudeApiKey);
    out.claudeClassifierModel = stringField(raw.claudeClassifierModel);
    out.claudeRuleModel = stringField(raw.claudeRuleModel);
    const validProviderIds = new Set(['apple-fm', ...API_PROVIDERS.map((provider) => provider.id)]);
    if (!validProviderIds.has(out.aiOnlineProvider)) out.aiOnlineProvider = 'apple-fm';
    if (!validProviderIds.has(out.aiRuleProvider)) out.aiRuleProvider = 'apple-fm';
    return out;
  }

  /* ------------------------------------------------------------- rule engine */

  const TRUE = 'true';
  const FALSE = 'false';
  const UNKNOWN = 'unknown';

  const regexCache = new Map();

  function compileRegex(pattern, caseSensitive) {
    const flags = caseSensitive ? '' : 'i';
    const key = flags + '\u0000' + pattern;
    let re = regexCache.get(key);
    if (!re) {
      re = new RegExp(pattern, flags);
      if (regexCache.size > 200) regexCache.clear();
      regexCache.set(key, re);
    }
    return re;
  }

  /**
   * Normalises text for punctuation/whitespace-insensitive contains checks:
   * NFKC compatibility folding, remove whitespace/punctuation/symbols (including
   * emoji), optionally lowercase. Useful for meme/spam phrases whose commas,
   * spaces or emoji vary between posts.
   */
  function stripForNormalizedContains(value, caseSensitive) {
    let out = String(value == null ? '' : value).normalize('NFKC').replace(/[\s\p{P}\p{S}]/gu, '');
    if (!caseSensitive) out = out.toLowerCase();
    return out;
  }

  function evalFactCondition(condition, ctx) {
    const meta = FIELD_MAP[condition.field];
    if (!meta) return FALSE;
    const raw = ctx[condition.field];
    const op = condition.op;

    if (meta.type === 'boolean') {
      if (raw === null || raw === undefined) {
        // Missing relationship data is the only "unknown" fact.
        return condition.field === 'authorFollowed' ? UNKNOWN : FALSE;
      }
      if (typeof raw !== 'boolean') return UNKNOWN;
      const wantTrue = op === 'is_true';
      return raw === wantTrue ? TRUE : FALSE;
    }

    if (raw === null || raw === undefined) return FALSE;

    if (meta.type === 'number') {
      const a = Number(raw);
      const b = Number(condition.value);
      if (!Number.isFinite(a) || !Number.isFinite(b)) return FALSE;
      switch (op) {
        case 'gt': return a > b ? TRUE : FALSE;
        case 'gte': return a >= b ? TRUE : FALSE;
        case 'lt': return a < b ? TRUE : FALSE;
        case 'lte': return a <= b ? TRUE : FALSE;
        case 'eq': return a === b ? TRUE : FALSE;
        case 'neq': return a !== b ? TRUE : FALSE;
        default: return FALSE;
      }
    }

    if (meta.type === 'enum') {
      const pass = String(raw) === String(condition.value);
      return (op === 'equals' ? pass : !pass) ? TRUE : FALSE;
    }

    // string
    const cs = !!condition.caseSensitive;
    const haystackRaw = String(raw);
    const needleRaw = String(condition.value);
    const haystack = cs ? haystackRaw : haystackRaw.toLowerCase();
    const needle = cs ? needleRaw : needleRaw.toLowerCase();
    let pass = false;
    switch (op) {
      case 'contains': pass = haystack.includes(needle); break;
      case 'not_contains': pass = !haystack.includes(needle); break;
      case 'contains_normalized':
        pass = stripForNormalizedContains(haystackRaw, cs).includes(stripForNormalizedContains(needleRaw, cs));
        break;
      case 'not_contains_normalized':
        pass = !stripForNormalizedContains(haystackRaw, cs).includes(stripForNormalizedContains(needleRaw, cs));
        break;
      case 'equals': pass = haystack === needle; break;
      case 'not_equals': pass = haystack !== needle; break;
      case 'starts_with': pass = haystack.startsWith(needle); break;
      case 'ends_with': pass = haystack.endsWith(needle); break;
      case 'matches_regex': pass = compileRegex(needleRaw, cs).test(haystackRaw); break;
      case 'not_matches_regex': pass = !compileRegex(needleRaw, cs).test(haystackRaw); break;
      default: pass = false;
    }
    return pass ? TRUE : FALSE;
  }

  function isClassifierCondition(condition) {
    return condition.type === 'classifier';
  }

  function isFollowCondition(condition) {
    return !isClassifierCondition(condition) && condition.field === 'authorFollowed';
  }

  /**
   * Evaluates one rule against a fact context.
   *
   * `ctx` holds all FIELDS plus `authorFollowed` which may be true, false or
   * null (unknown). `deps.getClassifierState(condition, targetText)` returns:
   *   { status: 'known', value: boolean }
   *   { status: 'pending', request: {...} }
   *   { status: 'unavailable' }   // treated as false for this condition
   *
   * Returns { status, needsFollow, classifierRequests } where status is
   * 'matched' | 'not_matched' | 'pending'. Rules only block when status is
   * 'matched'; 'pending' tells the caller what else it needs to resolve.
   *
   * Short-circuits: a false condition under "all" or a true condition under
   * "any" never triggers follow lookups or classifier calls. Under "all",
   * follow status is resolved before invoking the classifier.
   */
  function evaluateRule(rule, ctx, deps) {
    const getClassifierState = (deps && deps.getClassifierState) || (() => ({ status: 'unavailable' }));
    const match = rule.match === 'any' ? 'any' : 'all';
    const conditions = Array.isArray(rule.conditions) ? rule.conditions : [];

    const pendingResult = (needsFollow, requests) => ({
      status: 'pending',
      needsFollow: !!needsFollow,
      classifierRequests: requests || []
    });
    const matched = () => ({ status: 'matched', needsFollow: false, classifierRequests: [] });
    const notMatched = () => ({ status: 'not_matched', needsFollow: false, classifierRequests: [] });

    const syncFacts = [];
    const followFacts = [];
    const classifiers = [];
    for (const condition of conditions) {
      if (isClassifierCondition(condition)) classifiers.push(condition);
      else if (isFollowCondition(condition)) followFacts.push(condition);
      else syncFacts.push(condition);
    }

    // Phase 1 — ordinary facts (cheap, synchronous).
    let syncTrue = 0;
    let syncFalse = 0;
    for (const condition of syncFacts) {
      const result = evalFactCondition(condition, ctx);
      if (result === TRUE) syncTrue += 1;
      else if (result === FALSE) syncFalse += 1;
      // Unknown non-follow facts are treated as false.
      else syncFalse += 1;
    }

    if (match === 'all' && syncFalse > 0) return notMatched();
    if (match === 'any' && syncTrue > 0) return matched();

    const remaining = followFacts.length + classifiers.length;
    if (remaining === 0) return match === 'all' ? matched() : notMatched();

    if (match === 'all') {
      // Phase 2 — follow-dependent facts first.
      for (const condition of followFacts) {
        const result = evalFactCondition(condition, ctx);
        if (result === FALSE) return notMatched();
        if (result !== TRUE) return pendingResult(true, []);
      }

      // Phase 3 — AI classifiers.
      const requests = [];
      for (const condition of classifiers) {
        const targetText = String(ctx[condition.target] || '').trim();
        if (!targetText) return notMatched();
        const state = getClassifierState(condition, targetText);
        if (state.status === 'known') {
          const pass = state.value === condition.expect;
          if (!pass) return notMatched();
        } else if (state.status === 'pending') {
          if (state.request) requests.push(state.request);
          else requests.push(null);
        } else {
          return notMatched();
        }
      }
      if (requests.length > 0) {
        return pendingResult(false, requests.filter(Boolean));
      }
      return matched();
    }

    // match === 'any'
    let followUnknown = false;
    let followTrue = false;
    for (const condition of followFacts) {
      const result = evalFactCondition(condition, ctx);
      if (result === TRUE) {
        followTrue = true;
        break;
      }
      if (result === UNKNOWN) followUnknown = true;
    }
    if (followTrue) return matched();

    const requests = [];
    for (const condition of classifiers) {
      const targetText = String(ctx[condition.target] || '').trim();
      if (!targetText) continue;
      const state = getClassifierState(condition, targetText);
      if (state.status === 'known') {
        if (state.value === condition.expect) return matched();
      } else if (state.status === 'pending') {
        if (state.request) requests.push(state.request);
      }
    }

    if (requests.length > 0 || followUnknown) {
      return pendingResult(followUnknown, requests);
    }
    return notMatched();
  }

  /**
   * Evaluates enabled rules in order. Returns the first matched rule, or a
   * pending summary if nothing matched yet but some rule is waiting on follow
   * data or a classifier.
   */
  function evaluateRules(rules, ctx, deps) {
    let needsFollow = false;
    const classifierRequests = [];
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const result = evaluateRule(rule, ctx, deps);
      if (result.status === 'matched') {
        // A higher-priority rule may still be waiting on follow/classifier
        // data; keep those needs so the caller can resolve them and re-run
        // the ordered rule list if the outcome changes.
        return { status: 'matched', rule, needsFollow, classifierRequests };
      }
      if (result.status === 'pending') {
        if (result.needsFollow) needsFollow = true;
        for (const request of result.classifierRequests) {
          if (!classifierRequests.some((existing) => existing.key === request.key)) {
            classifierRequests.push(request);
          }
        }
      }
    }
    if (needsFollow || classifierRequests.length > 0) {
      return { status: 'pending', rule: null, needsFollow, classifierRequests };
    }
    return { status: 'not_matched', rule: null, needsFollow: false, classifierRequests: [] };
  }

  /* ------------------------------------------------------- UI text helpers */

  function valueLabel(meta, value) {
    if (meta.type === 'enum') {
      const option = (meta.options || []).find((o) => o.value === value);
      return option ? option.label : String(value);
    }
    return String(value);
  }

  function describeCondition(condition) {
    if (isClassifierCondition(condition)) {
      const provider = CLASSIFIER_PROVIDERS.find((p) => p.id === condition.provider);
      const target = CLASSIFIER_TARGETS.find((t) => t.value === condition.target);
      const verdict = tr(condition.expect ? 'matches' : 'does not match');
      let providerLabel = provider ? provider.shortLabel : condition.provider;
      if (provider) {
        const key = provider.id === 'apple-fm' ? provider.shortLabel + ' (on-device)' : provider.shortLabel;
        const translated = tr(key);
        if (translated !== key) providerLabel = translated;
      }
      return tr('AI ({provider}) on “{target}” {verdict}: {instruction}', {
        provider: providerLabel,
        target: target ? tr(target.label) : condition.target,
        verdict,
        instruction: condition.instruction
      });
    }
    const meta = FIELD_MAP[condition.field];
    if (!meta) return tr('Unknown condition');
    if (meta.type === 'boolean') {
      if (condition.field === 'authorFollowed') {
        return condition.op === 'is_true' ? tr('You follow the author') : tr('You do not follow the author');
      }
      return tr(meta.label) + ' ' + tr(condition.op === 'is_true' ? 'is true' : 'is false');
    }
    const opLabel = tr(OPERATOR_LABELS[condition.op] || condition.op);
    if (condition.op === 'matches_regex' || condition.op === 'not_matches_regex') {
      return tr('{field} {op} /{value}/', { field: tr(meta.label), op: opLabel, value: condition.value });
    }
    if (meta.type === 'string') {
      return tr('{field} {op} “{value}”', { field: tr(meta.label), op: opLabel, value: condition.value });
    }
    let displayValue = condition.value;
    if (meta.type === 'enum') {
      const option = (meta.options || []).find((o) => o.value === condition.value);
      if (option) displayValue = tr(option.label);
    }
    return tr('{field} {op} {value}', { field: tr(meta.label), op: opLabel, value: displayValue });
  }

  function summarizeRule(rule) {
    const joiner = tr(rule.match === 'any' ? ' OR ' : ' AND ');
    return (rule.conditions || []).map(describeCondition).join(joiner);
  }

  function buildThreadText(parentText, replyText) {
    const parent = String(parentText || '');
    const reply = String(replyText || '');
    const max = 3000;
    if (!parent) return reply.length > max ? reply.slice(0, max - 1) + '…' : reply;
    const sep = '\n\nReply:\n';
    if (parent.length + sep.length + reply.length <= max) return parent + sep + reply;
    const replyPartRaw = reply.length > 1800 ? reply.slice(0, 1799) + '…' : reply;
    const remaining = Math.max(160, max - sep.length - replyPartRaw.length);
    let parentPart = parent.length <= remaining ? parent : parent.slice(0, remaining - 1) + '…';
    let replyPart = replyPartRaw;
    if (parentPart.length + sep.length + replyPart.length > max) {
      const cap = Math.max(0, max - parentPart.length - sep.length);
      replyPart = replyPart.length > cap ? replyPart.slice(0, Math.max(0, cap - 1)) + '…' : replyPart;
    }
    return parentPart + sep + replyPart;
  }

  function defaultPlaceholder(rule) {
    return tr('Blocked by Feed Sieve X — “{rule}” — click to show', { rule: rule.name || tr('Rule') });
  }

  function placeholderLabel(rule) {
    const custom = rule && rule.action && typeof rule.action.label === 'string' ? rule.action.label.trim() : '';
    return custom || defaultPlaceholder(rule);
  }

  function formatBadgeText(blocked, pending) {
    const b = Math.max(0, Math.floor(Number(blocked) || 0));
    const p = Math.max(0, Math.floor(Number(pending) || 0));
    // Chrome action badges fit up to ~4 ASCII characters cleanly.
    // Always display blocked/pending so both counts stay visible at a glance.
    const pair = String(b) + '/' + String(p);
    if (pair.length <= 4) return pair;
    if (p === 0) return b > 99 ? '99+' : String(b);
    if (b >= 100 && p < 10) return '9+/' + String(p);
    if (b < 10 && p >= 100) return String(b) + '/9+';
    if (b < 100) return String(b) + '/…';
    return '99+';
  }

  function formatBadgeState(stats) {
    if (!stats || typeof stats !== 'object') {
      return { text: '', color: '#1d9bf0', textColor: '#ffffff', title: 'Feed Sieve X' };
    }
    if (stats.enabled === false) {
      return {
        text: 'OFF',
        color: '#64748b',
        textColor: '#ffffff',
        title: tr('Feed Sieve X — Off')
      };
    }
    const blocked = Math.max(0, Math.floor(Number(stats.blocked !== undefined ? stats.blocked : stats.matched) || 0));
    const pending = Math.max(0, Math.floor(Number(stats.pending) || 0));
    const text = formatBadgeText(blocked, pending);
    let color = '#64748b';
    if (pending > 0) color = '#d97706';
    else if (blocked > 0) color = '#1d9bf0';
    const baseTitle = tr('Feed Sieve X — {blocked} blocked, {pending} pending', { blocked, pending });
    const title = stats.revealAll ? baseTitle + ' (' + tr('Reveal mode on') + ')' : baseTitle;
    return { text, color, textColor: '#ffffff', title };
  }

  function templateRule(templateId) {
    const base = TEMPLATES[templateId] || TEMPLATES.blank;
    const rule = clone(base);
    rule.id = newRuleId();
    return rule;
  }

  return {
    APP_SOURCE,
    VERSION,
    STORAGE_KEYS,
    DEFAULT_SETTINGS,
    DEFAULT_RULES,
    TEMPLATES,
    FIELDS,
    FIELD_MAP,
    TEXT_LANGUAGE_OPTIONS,
    OPERATORS_BY_TYPE,
    OPERATOR_LABELS,
    CLASSIFIER_PROVIDERS,
    API_PROVIDERS,
    CLASSIFIER_TARGETS,
    MAX_CONDITIONS_PER_RULE,
    MAX_INSTRUCTION_LENGTH,
    MAX_LABEL_LENGTH,
    MAX_NAME_LENGTH,
    TRUE,
    FALSE,
    UNKNOWN,
    clone,
    cloneDefaultRules,
    newRuleId,
    newId,
    isPlainObject,
    hashString,
    stripNonProse,
    analyzeText,
    stripForNormalizedContains,
    classifierCacheKey,
    stripLegacyGloss,
    allowedOperators,
    validateCondition,
    validateRule,
    normalizeRule,
    normalizeRules,
    migrateBuiltinRules,
    BUILTIN_MIGRATION_VERSION,
    normalizeSettings,
    evaluateRule,
    evaluateRules,
    describeCondition,
    summarizeRule,
    defaultPlaceholder,
    buildThreadText,
    placeholderLabel,
    formatBadgeText,
    formatBadgeState,
    templateRule,
    valueLabel
  };
});
