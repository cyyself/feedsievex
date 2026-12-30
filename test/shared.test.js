'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../src/shared.js');

function ctx(overrides) {
  const base = {
    text: '',
    quotedText: '',
    fullText: '',
    parentText: '',
    threadText: '',
    textLanguage: 'none',
    charCount: 0,
    hasMedia: false,
    hasLink: false,
    isQuote: false,
    isReply: false,
    isRepost: false,
    isPromoted: false,
    socialContext: '',
    authorHandle: 'someone',
    authorFollowed: null,
    authorIsSelf: false,
    authorVerified: false
  };
  const facts = Object.assign(base, overrides);
  facts.fullText = facts.fullText || [facts.text, facts.quotedText].filter(Boolean).join('\n');
  return facts;
}

function rule(overrides) {
  return Object.assign(
    {
      id: 'r',
      name: 'Test rule',
      enabled: true,
      match: 'all',
      conditions: [{ type: 'fact', field: 'textLanguage', op: 'equals', value: 'pure-chinese' }],
      action: { type: 'hide', label: '' }
    },
    overrides
  );
}

const noClassifiers = { getClassifierState: () => ({ status: 'unavailable' }) };

test('analyzeText classifies languages while ignoring URLs, mentions, digits and emoji', () => {
  const cases = [
    ['今天天气真好！', 'pure-chinese'],
    ['今天天气真好😂 2026', 'pure-chinese'],
    ['今天天气真好 https://t.co/abc123', 'pure-chinese'],
    ['看这个 https://example.com/path?q=1', 'pure-chinese'],
    ['@elonmusk 你好', 'pure-chinese'],
    ['你好 @user1 世界', 'pure-chinese'],
    ['我在example.com工作', 'pure-chinese'],
    ['#中国', 'pure-chinese'],
    ['繁體中文測試', 'pure-chinese'],
    ['你好，世界！', 'pure-chinese'],
    ['这是我发的 t.co/abc123 链接', 'pure-chinese'],
    ['日本語', 'pure-chinese'],
    ['こんにちは世界', 'pure-japanese'],
    ['カタカナ', 'pure-japanese'],
    ['日本語のテスト 2026 😂', 'pure-japanese'],
    ['ラーメン https://t.co/abc @user', 'pure-japanese'],
    ['한국어', 'pure-korean'],
    ['안녕하세요 세계', 'pure-korean'],
    ['Hello world', 'pure-english'],
    ['Hello @user 123 😂 https://t.co/abc', 'pure-english'],
    ["It's a beautiful day!", 'pure-english'],
    ['Привет мир', 'pure-russian'],
    ['Привет, мир! 2026', 'pure-russian'],
    ['مرحبا بالعالم', 'pure-arabic'],
    ['Hello 你好', 'mixed-chinese'],
    ['$TSLA 涨', 'mixed-chinese'],
    ['Café 你好', 'mixed-chinese'],
    ['こんにちは Hello', 'other'],
    ['Hello Привет', 'other'],
    ['สวัสดี', 'other'],
    ['Γειά σου', 'other'],
    ['12345 😀 !!!', 'none'],
    ['', 'none'],
    ['@user', 'none'],
    ['https://example.com', 'none']
  ];
  for (const [input, expected] of cases) {
    const result = S.analyzeText(input);
    assert.equal(result.textLanguage, expected, JSON.stringify(input));
  }
});

test('analyzeText reports character count in code points', () => {
  assert.equal(S.analyzeText('你好😀').charCount, 3);
  assert.equal(S.analyzeText('abc').letterCount, 3);
  assert.equal(S.analyzeText('').charCount, 0);
});

test('example pure-Chinese rule validates and respects link / media / follow conditions', () => {
  const pureChinese = rule({
    id: 'example-pure-chinese',
    name: 'Pure Chinese example',
    conditions: [
      { type: 'fact', field: 'textLanguage', op: 'equals', value: 'pure-chinese' },
      { type: 'fact', field: 'hasLink', op: 'is_false' },
      { type: 'fact', field: 'hasMedia', op: 'is_false' },
      { type: 'fact', field: 'authorFollowed', op: 'is_false' }
    ]
  });
  assert.deepEqual(S.validateRule(pureChinese), []);

  const matched = S.evaluateRule(
    pureChinese,
    ctx({ text: '早上好', textLanguage: 'pure-chinese', authorFollowed: false }),
    noClassifiers
  );
  assert.equal(matched.status, 'matched');

  const followed = S.evaluateRule(
    pureChinese,
    ctx({ text: '早上好', textLanguage: 'pure-chinese', authorFollowed: true }),
    noClassifiers
  );
  assert.equal(followed.status, 'not_matched');

  assert.equal(
    S.evaluateRule(
      pureChinese,
      ctx({ text: '早上好', textLanguage: 'pure-chinese', authorFollowed: false, hasLink: true }),
      noClassifiers
    ).status,
    'not_matched',
    'link-free condition must be false when the tweet has a link'
  );
  assert.equal(
    S.evaluateRule(
      pureChinese,
      ctx({ text: '早上好', textLanguage: 'pure-chinese', authorFollowed: false, hasMedia: true }),
      noClassifiers
    ).status,
    'not_matched',
    'text-only condition must be false when the tweet has media'
  );

  const unknown = S.evaluateRule(
    pureChinese,
    ctx({ text: '早上好', textLanguage: 'pure-chinese', authorFollowed: null }),
    noClassifiers
  );
  assert.equal(unknown.status, 'pending');
  assert.equal(unknown.needsFollow, true);

  const notChinese = S.evaluateRule(
    pureChinese,
    ctx({ text: 'Good morning', textLanguage: 'other', authorFollowed: null }),
    noClassifiers
  );
  assert.equal(notChinese.status, 'not_matched');
  assert.equal(notChinese.needsFollow, false);

  const mixed = S.evaluateRule(
    pureChinese,
    ctx({ text: 'Good morning 早上好', textLanguage: 'mixed-chinese', authorFollowed: false }),
    noClassifiers
  );
  assert.equal(mixed.status, 'not_matched');
});

test('built-in default rules cover spam phrases and the AI summary-bot reply classifier', () => {
  assert.equal(S.DEFAULT_RULES.length, 3);
  const phrase1 = S.DEFAULT_RULES[0];
  assert.deepEqual(S.validateRule(phrase1), []);
  assert.equal(phrase1.enabled, true);
  assert.equal(phrase1.action.type, 'collapse');
  assert.equal(phrase1.match, 'any');
  assert.equal(phrase1.conditions.length, 2);
  assert.equal(phrase1.conditions[0].field, 'text');
  assert.equal(phrase1.conditions[0].op, 'contains_normalized');
  assert.equal(phrase1.conditions[0].value, '福不黑');
  assert.equal(phrase1.conditions[1].value, '没人比我玩的开了吧');
  assert.ok(phrase1.name.includes('我福不黑，不信你看'));
  assert.equal(S.evaluateRule(phrase1, ctx({ text: '她福不黑 不信你看😅' }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase1, ctx({ text: '没人比我玩的开了吧' }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase1, ctx({ text: '今天天气真好' }), noClassifiers).status, 'not_matched');
  const legacyPhrase1 = JSON.parse(JSON.stringify(phrase1));
  legacyPhrase1.description =
    'Built-in keyword blocker for the spam phrase “我福不黑，不信你看”. Uses punctuation-insensitive matching so comma/space/emoji variants are blocked too.';
  legacyPhrase1.match = 'all';
  legacyPhrase1.conditions = [
    { type: 'fact', field: 'text', op: 'contains_normalized', value: '我福不黑，不信你看', caseSensitive: false }
  ];
  const migratedPhrase1 = S.migrateBuiltinRules([legacyPhrase1]);
  assert.equal(migratedPhrase1.changed, true);
  assert.equal(migratedPhrase1.rules[0].match, 'any');
  assert.equal(migratedPhrase1.rules[0].conditions.length, 2);
  assert.equal(migratedPhrase1.rules[0].conditions[0].value, '福不黑');
  assert.equal(S.migrateBuiltinRules(migratedPhrase1.rules).changed, false, 'migration is idempotent');
  const customizedPhrase1 = JSON.parse(JSON.stringify(legacyPhrase1));
  customizedPhrase1.conditions = [phrase1.conditions[0]];
  customizedPhrase1.match = 'all';
  customizedPhrase1.description = 'My custom rule';
  const migratedCustomPhrase1 = S.migrateBuiltinRules([customizedPhrase1]);
  assert.equal(migratedCustomPhrase1.changed, false);
  assert.equal(migratedCustomPhrase1.rules[0].conditions.length, 1);
  assert.equal(S.normalizeRules([customizedPhrase1])[0].conditions.length, 1);

  const phrase2 = S.DEFAULT_RULES[1];
  assert.deepEqual(S.validateRule(phrase2), []);
  assert.equal(phrase2.enabled, true);
  assert.equal(phrase2.action.type, 'collapse');
  assert.equal(phrase2.match, 'all');
  assert.equal(phrase2.conditions.length, 3);
  assert.equal(phrase2.conditions[0].field, 'text');
  assert.equal(phrase2.conditions[0].op, 'contains_normalized');
  assert.equal(phrase2.conditions[0].value, '好看的没');
  assert.equal(phrase2.conditions[1].field, 'text');
  assert.equal(phrase2.conditions[1].op, 'contains_normalized');
  assert.equal(phrase2.conditions[1].value, '骚的没');
  assert.equal(phrase2.conditions[2].field, 'charCount');
  assert.equal(phrase2.conditions[2].op, 'lte');
  assert.equal(phrase2.conditions[2].value, 40);
  assert.ok(phrase2.name.includes('比我好看的没我骚，比我骚的没我好看'));
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '比我好看的没我骚,比我骚的没我好看😂', charCount: 18 }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '比她好看的没她骚比她骚的没她好看@naiuwm ♂79', charCount: 20 }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '他好看的没他骚，他骚的没他好看', charCount: 16 }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '你好看的没你骚 你骚的没你好看', charCount: 16 }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '今天天气真好，适合散步', charCount: 16 }), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '好看的没 骚的没', charCount: 7 }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(phrase2, ctx({ text: '这是一段很长的推文，里面提了一句比她好看的没她骚比她骚的没她好看作为引用，然后继续讨论很多其他完全不同的话题，并且写得很长很长。', charCount: 64 }), noClassifiers).status, 'not_matched');
  const legacyPhrase2 = JSON.parse(JSON.stringify(phrase2));
  legacyPhrase2.description =
    'Built-in keyword blocker for the spam phrase “比我好看的没我骚，比我骚的没我好看”. Uses punctuation-insensitive matching so comma/space/emoji variants are blocked too.';
  legacyPhrase2.match = 'all';
  legacyPhrase2.conditions = [
    { type: 'fact', field: 'text', op: 'contains_normalized', value: '比我好看的没我骚，比我骚的没我好看', caseSensitive: false }
  ];
  const migratedPhrase2 = S.migrateBuiltinRules([legacyPhrase2]);
  assert.equal(migratedPhrase2.changed, true);
  assert.equal(migratedPhrase2.rules[0].match, 'all');
  assert.equal(migratedPhrase2.rules[0].conditions.length, 3);
  assert.equal(migratedPhrase2.rules[0].conditions[2].op, 'lte');
  assert.equal(migratedPhrase2.rules[0].conditions[2].value, 40);
  const customizedPhrase2 = JSON.parse(JSON.stringify(legacyPhrase2));
  customizedPhrase2.description = 'My custom phrase rule';
  customizedPhrase2.conditions.push({ type: 'fact', field: 'authorVerified', op: 'is_true' });
  assert.equal(S.migrateBuiltinRules([customizedPhrase2]).changed, false);

  const summaryBot = S.DEFAULT_RULES[2];
  assert.equal(summaryBot.name, 'AI summary bot replies');
  assert.deepEqual(S.validateRule(summaryBot), []);
  assert.equal(summaryBot.enabled, true);
  assert.ok(summaryBot.conditions.some((c) => c.type === 'fact' && c.field === 'isReply' && c.op === 'is_true'));
  const guard = summaryBot.conditions.find(
    (c) => c.type === 'fact' && c.field === 'text' && c.op === 'not_matches_regex'
  );
  assert.ok(guard, 'direct yes/no answers are excluded before classification');
  const classifier = summaryBot.conditions.find((c) => c.type === 'classifier');
  assert.ok(classifier);
  assert.equal(classifier.provider, 'apple-fm');
  assert.equal(classifier.target, 'threadText');
  assert.match(classifier.instruction, /summary/i);
  assert.match(classifier.instruction, /neutral restatement/i);
  assert.match(classifier.instruction, /any language|总结/);
  assert.match(classifier.instruction, /answers to a question|personal reactions/i);
  const alwaysMatch = { getClassifierState: () => ({ status: 'known', value: true }) };
  assert.equal(
    S.evaluateRule(
      summaryBot,
      ctx({ isReply: true, text: 'Yes. It uses a physical eSIM card.', threadText: 'Did it work?\n\nReply:\nYes. It uses a physical eSIM card.' }),
      alwaysMatch
    ).status,
    'not_matched',
    'direct yes/no answers should not be treated as summary bots'
  );
  assert.equal(
    S.evaluateRule(
      summaryBot,
      ctx({ isReply: true, text: '@someone No, that is not how it works.', threadText: 'Is it built in?\n\nReply:\n@someone No, that is not how it works.' }),
      alwaysMatch
    ).status,
    'not_matched',
    'direct yes/no answers after an @mention should also be excluded'
  );
  const legacy = JSON.parse(JSON.stringify(summaryBot));
  legacy.conditions = [legacy.conditions[0], legacy.conditions.find((c) => c.type === 'classifier')];
  legacy.conditions[1].instruction =
    "Is the reply a bot-like summary of the parent post? A summary restates the same points as the parent post in different words, with or without labels like 'Summary:' or 'TL;DR:'.";
  const migrated = S.migrateBuiltinRules([legacy]);
  assert.equal(migrated.changed, true);
  assert.equal(
    migrated.rules[0].conditions.find((c) => c.type === 'classifier').instruction,
    classifier.instruction
  );
  assert.ok(migrated.rules[0].conditions.some((c) => c.field === 'text' && c.op === 'not_matches_regex'));
  const normalizedLegacy = S.normalizeRules([legacy]);
  assert.equal(
    normalizedLegacy[0].conditions.find((c) => c.type === 'classifier').instruction,
    legacy.conditions[1].instruction,
    'normalization must not run migrations or undo user edits'
  );
  const customizedSummary = JSON.parse(JSON.stringify(legacy));
  customizedSummary.conditions[1].instruction = 'Is this spammy?';
  assert.equal(S.migrateBuiltinRules([customizedSummary]).changed, false);

  const deps = { getClassifierState: (_c, text) => ({ status: 'known', value: /summary/i.test(text) }) };
  assert.equal(
    S.evaluateRule(summaryBot, ctx({ isReply: true, threadText: 'Summary: the update fixes bugs.', text: 'Summary: the update fixes bugs.' }), deps).status,
    'matched'
  );
  assert.equal(
    S.evaluateRule(summaryBot, ctx({ isReply: true, threadText: 'I disagree with this post.', text: 'I disagree with this post.' }), deps).status,
    'not_matched'
  );
  assert.equal(
    S.evaluateRule(summaryBot, ctx({ isReply: false, threadText: 'Summary: the update fixes bugs.', text: 'Summary: the update fixes bugs.' }), deps).status,
    'not_matched',
    'non-replies never invoke the classifier because isReply is false'
  );

  assert.equal(
    S.evaluateRule(S.DEFAULT_RULES[0], ctx({ text: '应该没人比我玩的开吧 我福不黑 不信你看' }), noClassifiers).status,
    'matched'
  );
  const retiredRapid = {
    id: 'builtin-rapid-long-posts',
    name: 'Rapid reply burst (bot)',
    description:
      'Built-in heuristic that hides a reply when the same author has at least two replies within one minute (replies do not need to be long), based on tweet timestamps and reply metadata from X GraphQL responses or the page.',
    enabled: true,
    match: 'all',
    conditions: [
      { type: 'fact', field: 'isReply', op: 'is_true' },
      { type: 'fact', field: 'authorRepliesWithinMinute', op: 'gte', value: 2 }
    ],
    action: { type: 'hide', label: '' }
  };
  const migratedRetired = S.migrateBuiltinRules([retiredRapid]);
  assert.equal(migratedRetired.changed, true);
  assert.equal(migratedRetired.rules.length, 0);
  const customizedRetired = JSON.parse(JSON.stringify(retiredRapid));
  customizedRetired.description = 'My custom rapid rule';
  assert.equal(S.migrateBuiltinRules([customizedRetired]).changed, false);
  assert.equal(S.migrateBuiltinRules([customizedRetired]).rules.length, 1);

  assert.equal(
    S.evaluateRule(S.DEFAULT_RULES[1], ctx({ text: '比我好看的没我骚,比我骚的没我好看😂', charCount: 18 }), noClassifiers).status,
    'matched'
  );
  assert.equal(
    S.evaluateRule(S.DEFAULT_RULES[0], ctx({ text: '这是一条普通评论' }), noClassifiers).status,
    'not_matched'
  );
  assert.equal(
    S.evaluateRule(S.DEFAULT_RULES[1], ctx({ text: '我福不黑，不信你看' }), noClassifiers).status,
    'not_matched'
  );
});

test('fact operators: strings, regex, numbers, enums, booleans and case sensitivity', () => {
  const c = (overrides) =>
    ctx(Object.assign({ text: 'Hello World', charCount: 3, authorHandle: 'Alice_1' }, overrides));
  const r = (cond) => rule({ conditions: [Object.assign({ type: 'fact' }, cond)] });

  assert.equal(S.evaluateRule(r({ field: 'text', op: 'contains', value: 'world' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'contains', value: 'world', caseSensitive: true }), c(), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'not_contains', value: 'xyz' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'starts_with', value: 'hello' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'ends_with', value: 'world' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'equals', value: 'hello world' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'not_equals', value: 'nope' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'matches_regex', value: '^hello\\s+w' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'text', op: 'not_matches_regex', value: '^bye' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'gte', value: 3 }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'gt', value: 3 }), c(), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'lt', value: 4 }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'lte', value: 2 }), c(), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'eq', value: 3 }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'charCount', op: 'neq', value: 3 }), c(), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(r({ field: 'textLanguage', op: 'not_equals', value: 'pure-chinese' }), c({ textLanguage: 'other' }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'authorHandle', op: 'equals', value: 'alice_1' }), c(), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'authorFollowed', op: 'is_false' }), c({ authorFollowed: false }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'authorFollowed', op: 'is_true' }), c({ authorFollowed: false }), noClassifiers).status, 'not_matched');
  assert.equal(S.evaluateRule(r({ field: 'hasMedia', op: 'is_true' }), c({ hasMedia: true }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'isReply', op: 'is_true' }), c({ isReply: true }), noClassifiers).status, 'matched');
  assert.equal(S.evaluateRule(r({ field: 'isReply', op: 'is_false' }), c({ isReply: true }), noClassifiers).status, 'not_matched');
});

test('all vs any combinators and short-circuiting', () => {
  const catOrUnfollowed = rule({
    match: 'any',
    conditions: [
      { type: 'fact', field: 'text', op: 'contains', value: 'cat' },
      { type: 'fact', field: 'authorFollowed', op: 'is_false' }
    ]
  });
  assert.equal(
    S.evaluateRule(catOrUnfollowed, ctx({ text: 'a cat', authorFollowed: null }), noClassifiers).status,
    'matched',
    'a true fact short-circuits an unknown follow fact under any'
  );
  assert.equal(
    S.evaluateRule(catOrUnfollowed, ctx({ text: 'a dog', authorFollowed: null }), noClassifiers).needsFollow,
    true
  );
  assert.equal(
    S.evaluateRule(catOrUnfollowed, ctx({ text: 'a dog', authorFollowed: false }), noClassifiers).status,
    'matched'
  );
  assert.equal(
    S.evaluateRule(catOrUnfollowed, ctx({ text: 'a dog', authorFollowed: true }), noClassifiers).status,
    'not_matched'
  );

  const catAndUnfollowed = rule({
    match: 'all',
    conditions: [
      { type: 'fact', field: 'text', op: 'contains', value: 'cat' },
      { type: 'fact', field: 'authorFollowed', op: 'is_false' }
    ]
  });
  const dog = S.evaluateRule(catAndUnfollowed, ctx({ text: 'a dog', authorFollowed: null }), noClassifiers);
  assert.equal(dog.status, 'not_matched');
  assert.equal(dog.needsFollow, false, 'a false fact short-circuits an unknown follow fact under all');
});

test('classifier conditions are lazy, cached through deps, and pending propagates', () => {
  const called = [];
  let mode = 'pending';
  const deps = {
    getClassifierState(condition, text) {
      called.push({ instruction: condition.instruction, text });
      if (mode === 'pending') {
        return {
          status: 'pending',
          request: { provider: condition.provider, instruction: condition.instruction, text, target: condition.target }
        };
      }
      if (mode === 'known-true') return { status: 'known', value: true };
      if (mode === 'known-false') return { status: 'known', value: false };
      return { status: 'unavailable' };
    }
  };
  const aiRule = rule({
    conditions: [
      { type: 'fact', field: 'text', op: 'contains', value: 'crypto' },
      { type: 'classifier', provider: 'apple-fm', instruction: 'Is it about crypto?', target: 'text', expect: true }
    ]
  });

  const notEligible = S.evaluateRule(aiRule, ctx({ text: 'hello' }), deps);
  assert.equal(notEligible.status, 'not_matched');
  assert.equal(called.length, 0, 'classifier must not be called when a fact already excludes the tweet');

  const pending = S.evaluateRule(aiRule, ctx({ text: 'crypto news' }), deps);
  assert.equal(pending.status, 'pending');
  assert.equal(pending.classifierRequests.length, 1);
  assert.equal(pending.classifierRequests[0].instruction, 'Is it about crypto?');
  assert.equal(pending.classifierRequests[0].text, 'crypto news');

  mode = 'known-true';
  assert.equal(S.evaluateRule(aiRule, ctx({ text: 'crypto news' }), deps).status, 'matched');

  mode = 'known-false';
  assert.equal(S.evaluateRule(aiRule, ctx({ text: 'crypto news' }), deps).status, 'not_matched');

  mode = 'unavailable';
  assert.equal(S.evaluateRule(aiRule, ctx({ text: 'crypto news' }), deps).status, 'not_matched');

  const negative = rule({
    conditions: [{ type: 'classifier', provider: 'apple-fm', instruction: 'Is it spam?', target: 'text', expect: false }]
  });
  mode = 'known-false';
  assert.equal(S.evaluateRule(negative, ctx({ text: 'hello' }), deps).status, 'matched');
  mode = 'known-true';
  assert.equal(S.evaluateRule(negative, ctx({ text: 'hello' }), deps).status, 'not_matched');

  const empty = S.evaluateRule(negative, ctx({ text: '' }), deps);
  assert.equal(empty.status, 'not_matched');
});

test('under "all", follow status is resolved before invoking a classifier', () => {
  const called = [];
  const deps = {
    getClassifierState() {
      called.push(true);
      return { status: 'known', value: true };
    }
  };
  const combined = rule({
    conditions: [
      { type: 'fact', field: 'textLanguage', op: 'equals', value: 'pure-chinese' },
      { type: 'fact', field: 'authorFollowed', op: 'is_false' },
      { type: 'classifier', provider: 'apple-fm', instruction: 'Is it a scam?', target: 'text', expect: true }
    ]
  });
  const pendingFollow = S.evaluateRule(combined, ctx({ textLanguage: 'pure-chinese', authorFollowed: null, text: '你好' }), deps);
  assert.equal(pendingFollow.status, 'pending');
  assert.equal(pendingFollow.needsFollow, true);
  assert.equal(called.length, 0);

  const matched = S.evaluateRule(combined, ctx({ textLanguage: 'pure-chinese', authorFollowed: false, text: '你好' }), deps);
  assert.equal(matched.status, 'matched');
  assert.equal(called.length, 1);
});

test('under "any", follow lookup and classifier can be pending together', () => {
  const deps = {
    getClassifierState() {
      return { status: 'pending', request: { provider: 'apple-fm', instruction: 'x', text: 't' } };
    }
  };
  const r = rule({
    match: 'any',
    conditions: [
      { type: 'fact', field: 'authorFollowed', op: 'is_false' },
      { type: 'classifier', provider: 'apple-fm', instruction: 'x', target: 'text', expect: true }
    ]
  });
  const result = S.evaluateRule(r, ctx({ authorFollowed: null, text: 't' }), deps);
  assert.equal(result.status, 'pending');
  assert.equal(result.needsFollow, true);
  assert.equal(result.classifierRequests.length, 1);
});

test('evaluateRules picks the first matched rule and accumulates pending needs', () => {
  const first = rule({
    id: 'first',
    conditions: [{ type: 'fact', field: 'text', op: 'contains', value: 'quiet' }]
  });
  const second = rule({
    id: 'second',
    conditions: [{ type: 'fact', field: 'textLanguage', op: 'equals', value: 'pure-chinese' }]
  });
  const result = S.evaluateRules([first, second], ctx({ text: 'quiet 你好', textLanguage: 'mixed-chinese' }), noClassifiers);
  assert.equal(result.status, 'matched');
  assert.equal(result.rule.id, 'first');

  const pendingFollow = S.evaluateRules(
    [rule({ conditions: [{ field: 'authorFollowed', op: 'is_false' }] })],
    ctx({ authorFollowed: null }),
    noClassifiers
  );
  assert.equal(pendingFollow.status, 'pending');
  assert.equal(pendingFollow.needsFollow, true);

  const disabled = rule({ enabled: false, conditions: [{ field: 'text', op: 'contains', value: 'x' }] });
  assert.equal(S.evaluateRules([disabled], ctx({ text: 'x' }), noClassifiers).status, 'not_matched');

  // An earlier rule waiting on follow data still has its lookup request
  // preserved when a lower-priority rule already matches.
  const pendingThenMatch = S.evaluateRules(
    [
      rule({ id: 'needs-follow', conditions: [{ field: 'authorFollowed', op: 'is_false' }] }),
      rule({ id: 'keyword', conditions: [{ field: 'text', op: 'contains', value: 'x' }] })
    ],
    ctx({ text: 'x', authorFollowed: null }),
    noClassifiers
  );
  assert.equal(pendingThenMatch.status, 'matched');
  assert.equal(pendingThenMatch.rule.id, 'keyword');
  assert.equal(pendingThenMatch.needsFollow, true);
});

test('validation catches malformed rules and normalization cleans valid ones', () => {
  assert.ok(S.validateRule(null).length > 0);
  assert.ok(S.validateRule(rule({ name: ' ' })).length > 0);
  assert.ok(S.validateRule(rule({ match: 'xor' })).length > 0);
  assert.ok(S.validateRule(rule({ conditions: [] })).length > 0);
  assert.ok(S.validateRule(rule({ action: { type: 'nuke' } })).length > 0);
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'nope', op: 'equals', value: 'x' }] })).length > 0
  );
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'text', op: 'is_true' }] })).length > 0
  );
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'text', op: 'contains', value: '' }] })).length > 0
  );
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'charCount', op: 'gt', value: 'abc' }] })).length > 0
  );
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'textLanguage', op: 'equals', value: 'klingon' }] })).length > 0
  );
  assert.ok(
    S.validateRule(rule({ conditions: [{ type: 'fact', field: 'text', op: 'matches_regex', value: '[' }] })).length > 0
  );
  assert.ok(
    S.validateRule(
      rule({ conditions: [{ type: 'classifier', provider: 'apple-fm', instruction: '', target: 'text', expect: true }] })
    ).length > 0
  );
  assert.ok(
    S.validateRule(
      rule({ conditions: [{ type: 'classifier', provider: 'other', instruction: 'x', target: 'text', expect: true }] })
    ).length > 0
  );

  const saved = S.normalizeRule({
    id: 'abc',
    name: '  Keyword  ',
    enabled: false,
    match: 'any',
    conditions: [{ type: 'fact', field: 'charCount', op: 'gt', value: '2', extra: 'drop me' }],
    action: { type: 'collapse', label: '  Blocked  ' }
  });
  assert.deepEqual(saved, {
    id: 'abc',
    name: 'Keyword',
    description: '',
    enabled: false,
    match: 'any',
    conditions: [{ type: 'fact', field: 'charCount', op: 'gt', value: 2 }],
    action: { type: 'collapse', label: 'Blocked' }
  });

  const glossCleaned = S.normalizeRule({
    id: 'gloss',
    name: 'Gloss cleanup',
    description: 'Blocks posts which are purely an emotional outlet (\u60c5\u7eea\u6e32\u6cc4): mainly venting.',
    enabled: true,
    match: 'all',
    conditions: [
      {
        type: 'classifier',
        provider: 'apple-fm',
        instruction: 'Is this post purely an emotional outlet (\u60c5\u7eea\u6e32\u6cc4)?',
        target: 'fullText',
        expect: true
      }
    ],
    action: { type: 'hide', label: '' }
  });
  assert.equal(glossCleaned.description, 'Blocks posts which are purely an emotional outlet: mainly venting.');
  assert.equal(glossCleaned.conditions[0].instruction, 'Is this post purely an emotional outlet?');
  assert.equal(S.stripLegacyGloss('Pure emotional outlet\uff08\u60c5\u7eea\u6e32\u6cc4\uff09'), 'Pure emotional outlet');
  assert.equal(S.stripLegacyGloss('No gloss here'), 'No gloss here');

  const raw = [
    S.DEFAULT_RULES[0],
    { name: 'bad', match: 'all', conditions: [], action: { type: 'hide' } },
    Object.assign({}, S.DEFAULT_RULES[0]) // duplicate id gets a fresh one
  ];
  const normalized = S.normalizeRules(raw);
  assert.equal(normalized.length, 2);
  assert.notEqual(normalized[0].id, normalized[1].id);

  assert.deepEqual(S.normalizeRules(undefined), S.DEFAULT_RULES);
  assert.deepEqual(S.normalizeRules(null), S.DEFAULT_RULES);
  assert.deepEqual(S.normalizeRules([]), []);
  assert.deepEqual(S.normalizeRules('garbage'), S.DEFAULT_RULES);
});

test('settings normalize with safe defaults', () => {
  assert.deepEqual(S.normalizeSettings(undefined), S.DEFAULT_SETTINGS);
  assert.equal(S.normalizeSettings({ enabled: false }).enabled, false);
  assert.equal(S.normalizeSettings({ unknownFollowBehavior: 'block' }).unknownFollowBehavior, 'block');
  assert.equal(S.normalizeSettings({ unknownFollowBehavior: 'weird' }).unknownFollowBehavior, 'show');
  assert.equal(S.DEFAULT_SETTINGS.followLookupsEnabled, false);
  assert.equal(S.normalizeSettings(undefined).followLookupsEnabled, false);
  assert.equal(S.normalizeSettings({ followLookupsEnabled: true }).followLookupsEnabled, true);
  assert.equal(S.normalizeSettings({ followLookupsEnabled: false }).followLookupsEnabled, false);
  assert.equal(S.DEFAULT_SETTINGS.aiOnlineProvider, 'apple-fm');
  assert.equal(S.DEFAULT_SETTINGS.aiRuleProvider, 'apple-fm');
  const ai = S.normalizeSettings({
    aiOnlineProvider: 'openai-compatible',
    aiRuleProvider: 'openai-compatible',
    openaiBaseUrl: ' https://example.com/v1/ ',
    openaiApiKey: ' secret ',
    openaiClassifierModel: 'model-a',
    openaiRuleModel: 'model-b'
  });
  assert.equal(ai.aiOnlineProvider, 'openai-compatible');
  assert.equal(ai.aiRuleProvider, 'openai-compatible');
  assert.equal(ai.openaiBaseUrl, 'https://example.com/v1');
  assert.equal(ai.openaiApiKey, 'secret');
  assert.equal(ai.openaiClassifierModel, 'model-a');
  assert.equal(ai.openaiRuleModel, 'model-b');
  assert.equal(S.normalizeSettings({ aiOnlineProvider: 'weird' }).aiOnlineProvider, 'apple-fm');
  assert.deepEqual(
    S.API_PROVIDERS.map((provider) => provider.id),
    ['openai', 'deepseek', 'openrouter', 'claude', 'openai-compatible']
  );
  const builtin = S.normalizeSettings({
    aiOnlineProvider: 'openrouter',
    aiRuleProvider: 'claude',
    openrouterBaseUrl: ' https://router.example/v1/ ',
    openrouterApiKey: 'or-key',
    openrouterClassifierModel: 'openai/gpt-6.3-astra',
    claudeBaseUrl: ' https://claude.example ',
    claudeApiKey: 'cl-key',
    claudeRuleModel: 'claude-sonnet-5-5'
  });
  assert.equal(builtin.aiOnlineProvider, 'openrouter');
  assert.equal(builtin.aiRuleProvider, 'claude');
  assert.equal(builtin.openrouterBaseUrl, 'https://router.example/v1');
  assert.equal(builtin.claudeBaseUrl, 'https://claude.example');
  assert.equal(builtin.deepseekClassifierModel, 'deepseek-flash');
  assert.ok(S.CLASSIFIER_PROVIDERS.some((provider) => provider.id === 'claude'));
  const modelsOf = (id) => S.API_PROVIDERS.find((provider) => provider.id === id).models;
  assert.ok(modelsOf('openai').includes('gpt-6.3-astra'));
  assert.deepEqual(modelsOf('deepseek'), ['deepseek-flash', 'deepseek-v4-pro']);
  assert.ok(modelsOf('claude').includes('claude-sonnet-5-5'));
  assert.ok(modelsOf('openrouter').includes('deepseek/deepseek-v4.1-flash-1214'));
});

test('threadText budgeting keeps the reply, and OpenAI-compatible classifier rules validate', () => {
  const longParent = 'parent phrase '.repeat(400);
  const thread = S.buildThreadText(longParent, 'UNIQUE_REPLY_TEXT');
  assert.ok(thread.length <= 3000);
  assert.ok(thread.includes('\n\nReply:\n'));
  assert.ok(thread.endsWith('UNIQUE_REPLY_TEXT'));
  assert.equal(S.buildThreadText('', 'reply only'), 'reply only');
  assert.equal(S.buildThreadText('short parent', 'short reply'), 'short parent\n\nReply:\nshort reply');
  assert.ok(S.CLASSIFIER_PROVIDERS.some((provider) => provider.id === 'openai-compatible'));
  const openaiRule = rule({
    conditions: [{
      type: 'classifier',
      provider: 'openai-compatible',
      instruction: 'Is this spam?',
      target: 'fullText',
      expect: true
    }]
  });
  assert.deepEqual(S.validateRule(openaiRule), []);
  const normalized = S.normalizeRule(openaiRule);
  assert.equal(normalized.conditions[0].provider, 'openai-compatible');
  const claudeRule = rule({
    conditions: [{
      type: 'classifier',
      provider: 'claude',
      instruction: 'Is this spam?',
      target: 'fullText',
      expect: true
    }]
  });
  assert.deepEqual(S.validateRule(claudeRule), []);
  assert.equal(S.normalizeRule(claudeRule).conditions[0].provider, 'claude');
});

test('keyword rule matches the documented spam phrase example', () => {
  const spamRule = rule({
    id: 'mute-spam-phrase',
    name: 'Mute spam phrase',
    conditions: [
      { type: 'fact', field: 'text', op: 'contains', value: '我福不黑，不信你看', caseSensitive: false }
    ],
    action: { type: 'collapse', label: 'Blocked: spam phrase — click to show' }
  });
  assert.deepEqual(S.validateRule(spamRule), []);
  assert.equal(
    S.evaluateRule(spamRule, ctx({ text: '应该没人比我玩的开吧 我福不黑，不信你看' }), noClassifiers).status,
    'matched'
  );
  assert.equal(
    S.evaluateRule(spamRule, ctx({ text: '我福不黑，不信你看！' }), noClassifiers).status,
    'matched'
  );
  assert.equal(
    S.evaluateRule(spamRule, ctx({ text: '今天天气真好，适合散步。' }), noClassifiers).status,
    'not_matched'
  );

  const shortFragment = rule({
    name: 'Mute spam fragment',
    conditions: [{ type: 'fact', field: 'text', op: 'contains', value: '我福不黑', caseSensitive: false }],
    action: { type: 'collapse', label: '' }
  });
  assert.equal(
    S.evaluateRule(shortFragment, ctx({ text: '我福不黑 不信你看' }), noClassifiers).status,
    'matched'
  );

  const twoPhrases = rule({
    id: 'mute-spam-phrases',
    name: 'Mute spam phrases',
    match: 'any',
    conditions: [
      { type: 'fact', field: 'text', op: 'contains_normalized', value: '我福不黑，不信你看', caseSensitive: false },
      { type: 'fact', field: 'text', op: 'contains_normalized', value: '比我好看的没我骚，比我骚的没我好看', caseSensitive: false }
    ],
    action: { type: 'collapse', label: 'Blocked: spam phrase — click to show' }
  });
  assert.deepEqual(S.validateRule(twoPhrases), []);
  for (const variant of [
    '比我好看的没我骚，比我骚的没我好看',
    '比我好看的没我骚 比我骚的没我好看',
    '比我好看的没我骚,比我骚的没我好看😂',
    '回复：比我好看的没我骚，比我骚的没我好看 😂',
    '我福不黑，不信你看',
    '我福不黑 不信你看',
    '应该没人比我玩的开吧 我福不黑不信你看！'
  ]) {
    assert.equal(
      S.evaluateRule(twoPhrases, ctx({ text: variant }), noClassifiers).status,
      'matched',
      'normalized contains should match: ' + variant
    );
  }
  for (const nonMatch of ['这是一条普通评论', '比我好看', '没我骚没我好看']) {
    assert.equal(
      S.evaluateRule(twoPhrases, ctx({ text: nonMatch }), noClassifiers).status,
      'not_matched',
      'should not match: ' + nonMatch
    );
  }
  assert.equal(S.evaluateRule(spamRule, ctx({ text: '我福不黑 不信你看' }), noClassifiers).status, 'not_matched',
    'plain contains remains strict about punctuation');
  assert.equal(
    S.stripForNormalizedContains('比我好看的没我骚, 比我骚的没我好看😂'),
    S.stripForNormalizedContains('比我好看的没我骚，比我骚的没我好看')
  );
  assert.ok(
    S.validateRule(
      rule({ conditions: [{ type: 'fact', field: 'text', op: 'contains_normalized', value: '，。！' }] })
    ).length > 0,
    'normalized operator rejects values that contain no letters/digits/Han'
  );
});

test('descriptions, placeholders, language options, cache keys and templates behave sanely', () => {
  const aiTemplate = S.templateRule('ai');
  assert.match(S.summarizeRule(aiTemplate), /AI \(Apple FM\)/);
  const builtin = S.DEFAULT_RULES[0];
  assert.match(S.summarizeRule(builtin), /福不黑/);
  assert.match(S.summarizeRule(builtin), /ignoring punctuation\/spacing/);
  assert.equal(S.placeholderLabel(builtin), 'Blocked: spam phrase — click to show');
  assert.equal(
    S.placeholderLabel({ name: 'No label rule', action: { type: 'collapse', label: '' } }),
    S.defaultPlaceholder({ name: 'No label rule' })
  );

  const languageValues = S.TEXT_LANGUAGE_OPTIONS.map((o) => o.value);
  for (const lang of ['pure-chinese', 'pure-japanese', 'pure-korean', 'pure-english', 'pure-russian', 'pure-arabic', 'mixed-chinese', 'other', 'none']) {
    assert.ok(languageValues.includes(lang), 'textLanguage option exists: ' + lang);
  }
  assert.ok(S.FIELD_MAP.textLanguage);
  assert.equal(S.FIELD_MAP.hanCharCount, undefined, 'Chinese character count field is not exposed');
  assert.equal(
    S.placeholderLabel({ name: 'X', action: { type: 'collapse', label: 'Custom label' } }),
    'Custom label'
  );

  const keyA = S.classifierCacheKey({ provider: 'apple-fm', instruction: ' Is it spam? ' }, 'hello');
  const keyB = S.classifierCacheKey({ provider: 'apple-fm', instruction: 'Is it spam?' }, 'hello');
  const keyC = S.classifierCacheKey({ provider: 'apple-fm', instruction: 'Is it spam?' }, 'hello!');
  assert.equal(keyA, keyB);
  assert.notEqual(keyA, keyC);

  for (const id of ['keyword', 'ai', 'blank']) {
    const t = S.templateRule(id);
    assert.ok(t.id);
    assert.ok(S.validateRule(t).length === 0 || id === 'blank', 'template validates: ' + id);
  }
});

test('toolbar badge state formats blocked and pending counts cleanly', () => {
  assert.equal(S.formatBadgeText(0, 0), '0/0');
  assert.equal(S.formatBadgeText(3, 0), '3/0');
  assert.equal(S.formatBadgeText(3, 2), '3/2');
  assert.equal(S.formatBadgeText(12, 4), '12/4');
  assert.equal(S.formatBadgeText(0, 12), '0/12');
  assert.equal(S.formatBadgeText(120, 0), '99+');
  assert.equal(S.formatBadgeText(120, 3), '9+/3');
  assert.equal(S.formatBadgeText(3, 120), '3/9+');
  assert.equal(S.formatBadgeText(12, 15), '12/…');

  const off = S.formatBadgeState({ enabled: false, blocked: 5, pending: 2 });
  assert.equal(off.text, 'OFF');
  assert.match(off.title, /Off/);

  const idle = S.formatBadgeState({ enabled: true, blocked: 0, pending: 0 });
  assert.equal(idle.text, '0/0');
  assert.equal(idle.color, '#64748b');

  const blockedOnly = S.formatBadgeState({ enabled: true, blocked: 4, pending: 0 });
  assert.equal(blockedOnly.text, '4/0');
  assert.equal(blockedOnly.color, '#1d9bf0');
  assert.match(blockedOnly.title, /4 blocked, 0 pending/);

  const pendingActive = S.formatBadgeState({ enabled: true, blocked: 2, pending: 3 });
  assert.equal(pendingActive.text, '2/3');
  assert.equal(pendingActive.color, '#d97706');
  assert.match(pendingActive.title, /2 blocked, 3 pending/);

  const revealed = S.formatBadgeState({ enabled: true, blocked: 2, pending: 0, revealAll: true });
  assert.match(revealed.title, /Reveal mode on/);
});

test('DOM adapter URL parsers and GraphQL fallback enrichment behave safely', () => {
  const D = require('../src/dom-adapter.js');

  assert.deepEqual(D.parseStatusHref('/Jack/status/20'), {
    canonical: true,
    handle: 'jack',
    tweetId: '20',
    href: '/Jack/status/20'
  });
  assert.deepEqual(D.parseStatusHref('/user_1/status/12345/photo/1?s=20'), {
    canonical: false,
    handle: 'user_1',
    tweetId: '12345',
    href: '/user_1/status/12345/photo/1'
  });
  assert.equal(D.parseStatusHref('/i/status/999').handle, '');
  assert.equal(D.parseStatusHref('/i/status/999').tweetId, '999');
  assert.equal(D.parseProfileHref('/lexfridman'), 'lexfridman');
  assert.equal(D.parseProfileHref('/explore'), '');
  assert.equal(D.parseProfileHref('/home'), '');

  // Minimal stub article with only a status permalink in parent data-href:
  // GraphQL fallback should recover text, author, quotedText, reply, promoted, media.
  const stubArticle = {
    nodeType: 1,
    tagName: 'ARTICLE',
    parentElement: {
      getAttribute: (name) => (name === 'data-href' ? '/fallback_user/status/777888' : null)
    },
    getAttribute: () => null,
    hasAttribute: () => false,
    contains: () => false,
    querySelector: () => null,
    querySelectorAll: () => []
  };
  const facts = D.extractFacts(stubArticle, S, {
    text: 'Recovered text from GraphQL',
    quotedText: 'Quoted fallback',
    replyToId: '111222',
    authorHandle: 'fallback_user',
    authorVerified: true,
    isPromoted: true,
    hasMedia: true
  });
  assert.equal(facts.tweetId, '777888');
  assert.equal(facts.text, 'Recovered text from GraphQL');
  assert.equal(facts.quotedText, 'Quoted fallback');
  assert.equal(facts.authorHandle, 'fallback_user');
  assert.equal(facts.authorVerified, true);
  assert.equal(facts.isReply, true);
  assert.equal(facts.isQuote, true);
  assert.equal(facts.isPromoted, true);
  assert.equal(facts.hasMedia, true);

  // Media-only tweet whose GraphQL full_text is only a t.co URL must NOT pollute text.
  const mediaOnlyFacts = D.extractFacts(stubArticle, S, {
    text: 'https://t.co/abc123XYZ',
    hasMedia: true
  });
  assert.equal(mediaOnlyFacts.text, '');
  assert.equal(mediaOnlyFacts.hasMedia, true);
});

test('x-web UserByScreenName persisted queryId fallback and extraction patterns stay valid', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'interceptor.js'), 'utf8');

  // Hardcoded fallback must remain a valid queryId format; exact hash rotates
  // frequently and is discovered dynamically from live bundles at runtime.
  const qid = src.match(/const\s+XWEB_QUERY_ID\s*=\s*['"`]([A-Za-z0-9_-]{8,})['"`]/);
  assert.ok(qid, 'XWEB_QUERY_ID constant must be present and well-formed');
  assert.equal(qid[1], 'gFItwaarqCVk6mXBeVywRA', 'full profile query fallback must be preserved');

  // Synthetic startup-bundle Relay shape (no real user data):
  const snippet =
    "null,args:null,kind:`ScalarField`,name:`xpayments_enrolled`,storageKey:null}]}]}," +
    "params:{id:`AbCdEfGhIjKlMnOpQrStUv`,metadata:{},name:`UserByScreenName`,operationKind:`query`," +
    "text:null,providedVariables:{__relay_internal__pv__xclientsfeaturesappviewercansendmoneyrelayprovider:FK," +
    "__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider:Nf}}}})(),LK.hash=`0c7aa015d4a8b813baf0ba39e222288f`}";

  const xwebPatterns = [
    /params\s*:\s*\{\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`][\s\S]{0,160}?name\s*:\s*["'`]UserByScreenName["'`]/,
    /id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`](?:\s*,\s*metadata\s*:\s*\{[^}]*\})?\s*,\s*name\s*:\s*["'`]UserByScreenName["'`]/,
    /name\s*:\s*["'`]UserByScreenName["'`]\s*,\s*id\s*:\s*["'`]([A-Za-z0-9_-]{10,})["'`]/
  ];
  for (const pattern of xwebPatterns.slice(0, 2)) {
    const match = pattern.exec(snippet);
    assert.ok(match, 'x-web extraction pattern must still match the Relay bundle shape');
    assert.equal(match[1], 'AbCdEfGhIjKlMnOpQrStUv');
  }

  // Synthetic newer x-web descriptor shape: {id:`...`,name:`UserByScreenName`}
  const directSnippet =
    "en={id:`ZyXwVuTsRqPoNmLkJiHgFe`,name:`UserByScreenName`}," +
    "tn={id:`i2EKR2188nR4j0xHIkhoiw`,name:`SomeOtherQuery`}";
  const directMatch = xwebPatterns[1].exec(directSnippet);
  assert.ok(directMatch, 'x-web extraction pattern must match the direct descriptor shape');
  assert.equal(directMatch[1], 'ZyXwVuTsRqPoNmLkJiHgFe');

  const reversedSnippet = "{name:`UserByScreenName`,id:`ReVrSeDqId1234567890`}";
  const reversedMatch = xwebPatterns[2].exec(reversedSnippet);
  assert.ok(reversedMatch, 'x-web extraction pattern must match the reversed descriptor shape');
  assert.equal(reversedMatch[1], 'ReVrSeDqId1234567890');

  // The monitor must mirror the same extraction patterns as the interceptor.
  const monitorSrc = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'check-x-compat.mjs'), 'utf8');
  assert.ok(monitorSrc.includes('(?:\\s*,\\s*metadata\\s*:\\s*\\{[^}]*\\})?'), 'monitor supports optional metadata in direct descriptors');
  assert.ok(monitorSrc.includes('/name\\s*:\\s*["\'`]UserByScreenName["\'`]\\s*,\\s*id'), 'monitor supports reversed descriptor order');
});

