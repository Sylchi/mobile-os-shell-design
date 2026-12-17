import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  scoreMatch,
  highlightParts,
  inlineParts,
  parseBlocks,
  replyText,
} from '../client/lib/omnibar-text.js';
import {
  applyTimelineEvent,
  restoreTimeline,
  settleTimeline,
  toolPresentation,
  trimTimeline,
} from '../client/lib/omnibar-timeline.js';

test('scoreMatch ranks exact, prefix, word-start and substring matches', () => {
  assert.equal(scoreMatch('Settings', ''), 0);
  assert.equal(scoreMatch('', 'set'), -1);
  assert.equal(scoreMatch('settings', 'settings'), 1000);
  assert.ok(scoreMatch('settings', 'set') > scoreMatch('quick settings', 'set'));
  assert.ok(scoreMatch('quick settings', 'set') > scoreMatch('presets', 'set'));
  assert.ok(scoreMatch('presets', 'set') > scoreMatch('messages', 'set'));
  assert.equal(scoreMatch('settings', 'zzz'), -1);
});

test('scoreMatch tolerates typos with a subsequence fallback', () => {
  assert.ok(scoreMatch('settings', 'settngs') > 0);
  assert.ok(scoreMatch('calendar', 'calenar') > 0);
  assert.equal(scoreMatch('settings', 'xyz'), -1);
});

test('highlightParts marks the whole query or falls back to query words', () => {
  assert.deepEqual(highlightParts('Calendar', ''), [{ text: 'Calendar', hit: false }]);
  assert.deepEqual(highlightParts('Calendar', 'cal'), [
    { text: 'Cal', hit: true },
    { text: 'endar', hit: false },
  ]);
  const words = highlightParts('Quick settings', 'settings quick');
  assert.ok(words.some(part => part.hit && part.text === 'Quick'));
  assert.ok(words.some(part => part.hit && part.text === 'settings'));
  assert.deepEqual(highlightParts('Quick settings', 'zzz'), [
    { text: 'Quick settings', hit: false },
  ]);
});

test('inlineParts splits code, bold, links and bare URLs safely', () => {
  const parts = inlineParts(
    'Use `npm test` with **care** and [docs](https://example.com/a) or https://example.com/b.',
  );
  assert.deepEqual(parts, [
    { type: 'text', text: 'Use ' },
    { type: 'code', text: 'npm test' },
    { type: 'text', text: ' with ' },
    { type: 'bold', text: 'care' },
    { type: 'text', text: ' and ' },
    { type: 'link', text: 'docs', href: 'https://example.com/a' },
    { type: 'text', text: ' or ' },
    { type: 'link', text: 'https://example.com/b', href: 'https://example.com/b' },
    { type: 'text', text: '.' },
  ]);
});

test('parseBlocks handles paragraphs, lists, headings and fenced code', () => {
  const blocks = parseBlocks(
    [
      '# Title',
      '',
      'First paragraph',
      'continues here.',
      '',
      '- one',
      '2. two',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      'Tail.',
    ].join('\n'),
  );
  assert.deepEqual(blocks, [
    { type: 'heading', text: 'Title' },
    { type: 'para', text: 'First paragraph\ncontinues here.' },
    { type: 'list', items: ['one', 'two'] },
    { type: 'code', lang: 'js', text: 'const x = 1;' },
    { type: 'para', text: 'Tail.' },
  ]);
});

test('parseBlocks tolerates an unclosed fence while streaming', () => {
  const blocks = parseBlocks('Before\n```sh\necho hi\n\necho still code');
  assert.deepEqual(blocks, [
    { type: 'para', text: 'Before' },
    { type: 'code', lang: 'sh', text: 'echo hi\n\necho still code' },
  ]);
  assert.deepEqual(parseBlocks(''), []);
});

test('replyText flattens text and bullets for copying', () => {
  assert.equal(replyText({ text: '  Hello  ', bullets: ['a', '', 'b'] }), 'Hello\n\n- a\n- b');
  assert.equal(replyText({ bullets: ['only'] }), '- only');
  assert.equal(replyText(null), '');
});


test('replyText falls back to timeline text segments when message text is empty', () => {
  assert.equal(
    replyText({
      text: '',
      timeline: [
        { id: 'a:reasoning:0', kind: 'reasoning', text: 'thinking' },
        { id: 'a:text:0', kind: 'text', text: 'Hello' },
        { id: 'a:text:1', kind: 'text', text: 'world' },
      ],
    }),
    'Hello\n\nworld',
  );
});

test('applyTimelineEvent streams reasoning, tools and text in order without mutating input', () => {
  const start = [];
  const withReasoning = applyTimelineEvent(start, {
    id: 'm:reasoning:0',
    kind: 'reasoning',
    status: 'streaming',
  });
  const withDelta = applyTimelineEvent(withReasoning, {
    id: 'm:reasoning:0',
    kind: 'reasoning',
    append: 'First ',
  });
  const withMore = applyTimelineEvent(withDelta, {
    id: 'm:reasoning:0',
    kind: 'reasoning',
    append: 'second.',
  });
  const withTool = applyTimelineEvent(withMore, {
    id: 'tool:c1',
    kind: 'tool',
    name: 'bash',
    status: 'running',
    detail: 'npm test',
    input: '{"command":"npm test"}',
  });
  const withResult = applyTimelineEvent(withTool, {
    id: 'tool:c1',
    kind: 'tool',
    status: 'success',
    output: 'ok',
  });
  const withText = applyTimelineEvent(withResult, {
    id: 'm:text:0',
    kind: 'text',
    status: 'streaming',
  });
  const withTextDelta = applyTimelineEvent(withText, {
    id: 'm:text:0',
    kind: 'text',
    append: 'Done.',
  });
  const done = applyTimelineEvent(withTextDelta, {
    id: 'm:text:0',
    kind: 'text',
    status: 'done',
    text: 'Done.',
  });

  assert.deepEqual(start, []);
  assert.equal(withReasoning.length, 1);
  assert.equal(withReasoning[0].status, 'streaming');
  assert.equal(withReasoning[0].text, '');
  assert.equal(withMore[0].text, 'First second.');
  assert.equal(withMore[1], undefined);
  assert.equal(withResult[1].name, 'bash');
  assert.equal(withResult[1].detail, 'npm test');
  assert.equal(withResult[1].status, 'success');
  assert.equal(withResult[1].output, 'ok');
  assert.equal(withResult[1].text, undefined);
  assert.equal(done.length, 3);
  assert.equal(done[2].status, 'done');
  assert.equal(done[2].text, 'Done.');
  assert.equal(withTextDelta[2].text, 'Done.');
});

test('applyTimelineEvent ignores empty updates and preserves unchanged references', () => {
  const initial = [
    { id: 'tool:1', kind: 'tool', name: 'read', status: 'running', detail: 'a.js', input: '{}' },
  ];
  assert.equal(applyTimelineEvent(initial, null), initial);
  assert.equal(applyTimelineEvent(initial, { kind: 'tool', status: 'success' }), initial);
  assert.equal(
    applyTimelineEvent(initial, { id: 'tool:1', kind: 'tool', status: 'running' }),
    initial,
  );
  const updated = applyTimelineEvent(initial, { id: 'tool:1', kind: 'tool', status: 'success' });
  assert.notEqual(updated, initial);
  assert.equal(initial[0].status, 'running');
  assert.equal(updated[0].status, 'success');
});

test('trimTimeline and restoreTimeline bound persisted entries and settle running work', () => {
  const original = [
    { id: 'm:reasoning:0', kind: 'reasoning', status: 'streaming', text: 'a'.repeat(9000) },
    {
      id: 'tool:1',
      kind: 'tool',
      name: 'read',
      status: 'running',
      detail: 'x'.repeat(400),
      input: 'i'.repeat(5000),
      output: 'o'.repeat(9000),
    },
  ];
  const trimmed = trimTimeline(original);
  assert.equal(trimmed[0].text.length, 8001);
  assert.equal(trimmed[0].text.endsWith('…'), true);
  assert.equal(trimmed[1].detail.length, 181);
  assert.equal(trimmed[1].input.length, 2001);
  assert.equal(trimmed[1].output.length, 4001);

  const restored = restoreTimeline(original);
  assert.equal(restored[0].status, 'done');
  assert.equal(restored[1].status, 'stopped');
  assert.equal(restored[1].error, 'Interrupted when the page reloaded.');
  assert.equal(original[0].status, 'streaming');

  const stopped = settleTimeline(original, 'stopped');
  assert.equal(stopped[0].status, 'done');
  assert.equal(stopped[1].status, 'stopped');
  assert.equal(stopped[1].error, 'Stopped before this step finished.');
});

test('toolPresentation labels common OpenCode tools with sprite icons', () => {
  assert.deepEqual(toolPresentation('bash'), { label: 'Run command', icon: 'terminal' });
  assert.deepEqual(toolPresentation('read_file'), { label: 'Read file', icon: 'file-text' });
  assert.deepEqual(toolPresentation('websearch'), { label: 'Web search', icon: 'globe' });
  assert.equal(toolPresentation('custom_tool').label, 'Custom tool');
  assert.equal(toolPresentation('').label, 'Tool');
});
