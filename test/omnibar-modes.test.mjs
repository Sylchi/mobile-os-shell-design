import test from './harness.mjs';
import assert from 'node:assert/strict';
import {
  DEFAULT_MODE_ID,
  OMNIBAR_MODES,
  applyModeSigil,
  buildDirectory,
  modeById,
  modeBySigil,
  parseModeInput,
  searchAskHistory,
  searchConsoleHistory,
  searchHandleCandidates,
  searchPhoneCandidates,
} from '../client/lib/omnibar-modes.js';

const contacts = [
  {
    id: 'c-alice',
    name: 'Alice Example',
    phones: ['+372 5555 0101'],
    emails: ['alice@example.com', 'alice.work@example.com'],
    urls: ['https://twitter.com/AliceDev', 'alice.dev/about'],
    entityId: 'e-alice',
  },
  {
    id: 'c-bob',
    name: 'Bob Directory',
    phones: ['+1 (415) 555-0199'],
    emails: ['bob@example.com'],
    urls: [],
  },
  {
    id: 'c-carol',
    name: 'Carol Reachable',
    phones: ['555-0102'],
    emails: [],
    urls: [],
    entityId: 'e-carol',
  },
];

const entities = [
  {
    id: 'e-alice',
    name: 'Alice Device',
    kind: 'person',
    contactId: 'c-alice',
    endpoints: [
      {
        id: 'endpoint-alice-123456789',
        label: 'Alice Orbit Card',
        kind: 'orbit',
      },
    ],
  },
  {
    id: 'e-carol',
    name: 'Carol Phone',
    kind: 'device',
    contactId: 'c-carol',
    endpoints: [],
  },
];

test('parseModeInput recognises every sigil and falls back to the smart default', () => {
  assert.equal(DEFAULT_MODE_ID, 'orbit');
  const sigils = { '~': 'orbit', '!': 'console', '#': 'phone', '@': 'handle', '/': 'commands' };
  for (const [sigil, modeId] of Object.entries(sigils)) {
    const parsed = parseModeInput(`  ${sigil}  some query  `);
    assert.deepEqual(
      { explicit: parsed.explicit, modeId: parsed.modeId, sigil: parsed.sigil, query: parsed.query },
      { explicit: true, modeId, sigil, query: 'some query' },
    );
  }
  const plain = parseModeInput('  open settings ');
  assert.equal(plain.explicit, false);
  assert.equal(plain.modeId, 'orbit');
  assert.equal(plain.query, 'open settings');
  assert.equal(parseModeInput('').query, '');
  assert.equal(parseModeInput('?').explicit, false);
});

test('mode metadata covers all five controls with honest placeholders', () => {
  assert.deepEqual(
    OMNIBAR_MODES.map(mode => mode.sigil),
    ['~', '!', '#', '@', '/'],
  );
  for (const mode of OMNIBAR_MODES) {
    assert.equal(modeBySigil(mode.sigil), mode);
    assert.equal(modeById(mode.id), mode);
    assert.ok(mode.placeholder.length > 12);
    assert.ok(mode.source.length > 8);
  }
  assert.equal(modeById('missing'), null);
  assert.equal(modeBySigil('?'), null);
});

test('applyModeSigil inserts, replaces and toggles the prefix', () => {
  assert.equal(applyModeSigil('settings', '/'), '/settings');
  assert.equal(applyModeSigil('/settings', '@'), '@settings');
  assert.equal(applyModeSigil('@alice', '@'), 'alice');
  assert.equal(applyModeSigil('', '!'), '!');
  assert.equal(applyModeSigil('x', '?'), 'x');
});

test('buildDirectory merges linked contacts/entities and keeps standalone contacts', () => {
  const directory = buildDirectory({ contacts, entities });
  assert.equal(directory.length, 3);
  const alice = directory.find(entry => entry.entityId === 'e-alice');
  assert.equal(alice.type, 'entity');
  assert.equal(alice.contactId, 'c-alice');
  assert.equal(alice.callable, true);
  assert.ok(alice.handles.includes('AliceDev'));
  assert.ok(alice.emails.includes('alice@example.com'));
  const bob = directory.find(entry => entry.contactId === 'c-bob');
  assert.equal(bob.type, 'contact');
  assert.equal(bob.entity, null);
  assert.equal(bob.callable, false);
  const carol = directory.find(entry => entry.entityId === 'e-carol');
  assert.equal(carol.callable, false);
  assert.equal(carol.name, 'Carol Phone');
});

test('searchPhoneCandidates matches names and formatted phone digits', () => {
  const byName = searchPhoneCandidates({ contacts, entities, query: 'alice' });
  assert.equal(byName[0].entityId, 'e-alice');
  assert.equal(byName[0].callable, true);
  assert.match(byName[0].detail, /Orbit endpoint/);

  const byDigits = searchPhoneCandidates({ contacts, entities, query: '4155550199' });
  assert.equal(byDigits[0].contactId, 'c-bob');
  assert.equal(byDigits[0].callable, false);
  assert.match(byDigits[0].detail, /Directory contact/);

  const byPartial = searchPhoneCandidates({ contacts, entities, query: '0101' });
  assert.equal(byPartial[0].entityId, 'e-alice');

  const empty = searchPhoneCandidates({ contacts, entities, query: '' });
  assert.equal(empty.length, 3);
  const missing = searchPhoneCandidates({ contacts, entities, query: 'zzzz' });
  assert.deepEqual(missing, []);
});

test('searchHandleCandidates matches email, name, social URL and endpoint details', () => {
  const email = searchHandleCandidates({ contacts, entities, query: 'alice.work@example.com' });
  assert.equal(email[0].entityId, 'e-alice');
  assert.match(email[0].detail, /alice\.work@example\.com/);

  const name = searchHandleCandidates({ contacts, entities, query: 'Bob Directory' });
  assert.equal(name[0].contactId, 'c-bob');

  const social = searchHandleCandidates({ contacts, entities, query: 'AliceDev' });
  assert.equal(social[0].entityId, 'e-alice');

  const endpointId = searchHandleCandidates({ contacts, entities, query: 'endpoint-alice' });
  assert.equal(endpointId[0].entityId, 'e-alice');

  const label = searchHandleCandidates({ contacts, entities, query: 'Orbit Card' });
  assert.equal(label[0].entityId, 'e-alice');

  assert.deepEqual(searchHandleCandidates({ contacts, entities, query: 'nobody-nowhere' }), []);
});

test('searchConsoleHistory and searchAskHistory return newest matching entries', () => {
  const commands = ['document.title', '1 + 1', 'location.href', 'window.orbit'];
  assert.deepEqual(searchConsoleHistory(commands, '', 2), ['window.orbit', 'location.href']);
  assert.deepEqual(searchConsoleHistory(commands, 'location'), ['location.href']);
  assert.deepEqual(searchAskHistory(['new ask', 'old ask', 'other'], 'ask', 5), ['new ask', 'old ask']);
  assert.deepEqual(searchAskHistory(['newest', 'older'], '', 1), ['newest']);
});
