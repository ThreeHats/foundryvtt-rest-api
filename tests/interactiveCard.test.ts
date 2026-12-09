/**
 * Shared interactive-chat-card machinery used by request-player-rolls and
 * player-prompt-create.
 */
import { setupFoundryGlobals, loggerMock, gmUser, playerUser } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

// No Foundry side effects at import time (registerInteractiveCard binds lazily),
// so this can be a real typed import.
import {
  CardTracker,
  makeCardId,
  isAuthenticReply,
  cardTracker,
  recordCardResponse,
  serializeCardStatus,
  isCardExpired,
  trackCard,
  registerInteractiveCard,
  InteractiveCardEntry,
} from '../src/ts/utils/interactiveCard';

describe('CardTracker', () => {
  test('stores and retrieves entries by id', () => {
    const tracker = new CardTracker<{ n: number }>(10);
    tracker.set('a', { n: 1 });
    expect(tracker.get('a')).toEqual({ n: 1 });
    expect(tracker.get('missing')).toBeUndefined();
  });

  test('evicts the oldest entries past the cap so memory stays bounded', () => {
    const tracker = new CardTracker<number>(3);
    for (const id of ['a', 'b', 'c', 'd', 'e']) tracker.set(id, 1);

    expect(tracker.size).toBe(3);
    expect(tracker.get('a')).toBeUndefined();
    expect(tracker.get('b')).toBeUndefined();
    expect(tracker.get('e')).toBe(1);
  });

  test('re-setting an existing id does not grow the tracker', () => {
    const tracker = new CardTracker<number>(2);
    tracker.set('a', 1);
    tracker.set('a', 2);
    expect(tracker.size).toBe(1);
    expect(tracker.get('a')).toBe(2);
  });

  test('clear removes every entry', () => {
    const tracker = new CardTracker<number>(5);
    tracker.set('a', 1);
    tracker.clear();
    expect(tracker.size).toBe(0);
  });
});

describe('makeCardId', () => {
  test('is prefixed and unique across calls', () => {
    const a = makeCardId('rollreq');
    const b = makeCardId('rollreq');
    expect(a).toMatch(/^rollreq_\d+_[a-z0-9]+$/);
    expect(a).not.toBe(b);
  });
});

describe('isAuthenticReply', () => {
  beforeEach(() => {
    (global as any).game.users = {
      get: jest.fn((id: string) => [gmUser, playerUser].find(u => u.id === id)),
    };
  });

  test('a player may only submit a reply naming themselves', () => {
    const message = { author: { id: 'player-id' } };
    expect(isAuthenticReply(message, 'player-id')).toBe(true);
    // Claiming to be someone else: the author id is stamped server-side.
    expect(isAuthenticReply(message, 'gm-id')).toBe(false);
  });

  test('a GM may submit on behalf of anyone', () => {
    const message = { author: { id: 'gm-id' } };
    expect(isAuthenticReply(message, 'player-id')).toBe(true);
  });

  test('falls back to the legacy user field for older messages', () => {
    expect(isAuthenticReply({ user: { id: 'player-id' } }, 'player-id')).toBe(true);
    expect(isAuthenticReply({ user: { id: 'player-id' } }, 'gm-id')).toBe(false);
  });

  test('an author that does not resolve fails', () => {
    // Without a resolvable author, nothing binds the reply to a real user.
    expect(isAuthenticReply({ author: { id: 'unknown' } }, 'anyone')).toBe(false);
    expect(isAuthenticReply({ flags: {} }, 'player-id')).toBe(false);
  });

  test('accepts an author stamped as a bare id string', () => {
    expect(isAuthenticReply({ author: 'player-id' }, 'player-id')).toBe(true);
    expect(isAuthenticReply({ author: 'player-id' }, 'gm-id')).toBe(false);
  });
});

function makeEntry(overrides: Partial<InteractiveCardEntry> = {}): InteractiveCardEntry {
  return {
    id: 'prompt_1',
    kind: 'prompt',
    visibility: 'public',
    timeoutSeconds: 0,
    createdAt: Date.now(),
    expired: false,
    messageId: 'msg-1',
    detail: { question: 'q', options: null },
    targets: [
      { targetId: 'u1', targetName: 'One', allowedResponders: ['player-id'], responded: false, respondedBy: null, respondedById: null, respondedAt: null, value: null },
      { targetId: 'u2', targetName: 'Two', allowedResponders: ['gm-id'], responded: false, respondedBy: null, respondedById: null, respondedAt: null, value: null },
    ],
    ...overrides,
  };
}

/** A reply from PlayerOne, the allowed responder for target u1. */
function reply(overrides: Record<string, any> = {}) {
  return { authorId: 'player-id', respondedBy: 'One', respondedAt: 1, value: 'A', ...overrides };
}

describe('recordCardResponse + serializeCardStatus', () => {
  beforeEach(() => cardTracker.clear());

  test('derives pending then answered as targets respond', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    expect(serializeCardStatus(entry, false).status).toBe('pending');

    recordCardResponse(entry.id, 'prompt', 'u1', reply());
    expect(serializeCardStatus(entry, false)).toMatchObject({ status: 'pending', responded: 1, requested: 2 });

    recordCardResponse(entry.id, 'prompt', 'u2', reply({ authorId: 'gm-id', respondedBy: 'Two', respondedAt: 2, value: 'B' }));
    const status = serializeCardStatus(entry, false);
    expect(status.status).toBe('answered');
    expect(status.responses[0]).toMatchObject({ targetId: 'u1', responded: true, respondedBy: 'One', respondedById: 'player-id', value: 'A' });
    expect(status.responses[1]).toMatchObject({ targetId: 'u2', respondedById: 'gm-id' });
  });

  test('respondedById is null for an unanswered target', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    recordCardResponse(entry.id, 'prompt', 'u1', reply());
    expect(serializeCardStatus(entry, false).responses[1]).toMatchObject({ responded: false, respondedBy: null, respondedById: null });
  });

  test('respondedById is the GM when a GM answers for a target', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    recordCardResponse(entry.id, 'prompt', 'u1', reply({ authorId: 'gm-id', respondedBy: 'GM' }));
    expect(serializeCardStatus(entry, false).responses[0]).toMatchObject({ targetId: 'u1', respondedById: 'gm-id' });
  });

  test('first reply wins and unknown targets are refused', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply())).toBe(entry);
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply({ respondedAt: 2, value: 'B' }))).toBeNull();
    expect(recordCardResponse(entry.id, 'prompt', 'nope', reply({ value: 'x' }))).toBeNull();
    expect(entry.targets[0].value).toBe('A');
  });

  // A reply flag names its own card id. Without a kind check, a roll-request
  // reply could answer a prompt target, and the reverse.
  test('a reply for another card kind is refused', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    expect(recordCardResponse(entry.id, 'roll-request', 'u1', reply())).toBeNull();
    expect(entry.targets[0].responded).toBe(false);
  });

  test('only an allowed responder or a GM may answer for a target', () => {
    const entry = makeEntry();
    cardTracker.set(entry.id, entry);
    // PlayerOne is not an allowed responder for u2.
    expect(recordCardResponse(entry.id, 'prompt', 'u2', reply())).toBeNull();
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply({ authorId: 'ghost-id' }))).toBeNull();
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply({ authorId: null }))).toBeNull();
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply({ authorId: 'gm-id' }))).toBe(entry);
  });

  test('an expired card refuses replies and reports expired', () => {
    const entry = makeEntry({ timeoutSeconds: 60, createdAt: Date.now() - 61 * 1000 });
    cardTracker.set(entry.id, entry);
    expect(isCardExpired(entry)).toBe(true);
    expect(recordCardResponse(entry.id, 'prompt', 'u1', reply())).toBeNull();
    const status = serializeCardStatus(entry, false);
    expect(status.status).toBe('expired');
    expect(status.expiresAt).toBe(entry.createdAt + 60 * 1000);
  });

  test('timeoutSeconds 0 never expires and expiresAt is null', () => {
    const entry = makeEntry({ timeoutSeconds: 0, createdAt: 1 });
    expect(isCardExpired(entry)).toBe(false);
    expect(serializeCardStatus(entry, false).expiresAt).toBeNull();
  });

  test('redaction nulls value, respondedBy and respondedById but keeps progress', () => {
    const entry = makeEntry({ visibility: 'gm-only' });
    cardTracker.set(entry.id, entry);
    recordCardResponse(entry.id, 'prompt', 'u1', reply());
    const status = serializeCardStatus(entry, true);
    expect(status.responses[0]).toMatchObject({ responded: true, respondedBy: null, respondedById: null, value: null, respondedAt: 1 });
    // Redaction must not mutate the tracked entry.
    expect(entry.targets[0]).toMatchObject({ respondedBy: 'One', respondedById: 'player-id', value: 'A' });
  });
});

describe('the buttons of a tracked card', () => {
  const BUTTON = '<button type="button" class="rest-api-test-card-button" data-prompt-id="x">A</button>';
  let messages: Record<string, any>;

  function cardMessage(id: string) {
    messages[id] = { id, content: BUTTON, update: jest.fn(async () => undefined) };
    return messages[id];
  }

  beforeAll(() => {
    registerInteractiveCard({
      kind: 'prompt',
      buttonSelector: '.rest-api-test-card-button',
      onClick: () => undefined,
      replyFlag: 'testCardReply',
      onReply: () => undefined,
    });
  });

  beforeEach(() => {
    cardTracker.clear();
    messages = {};
    (global as any).game.messages = { get: (id: string) => messages[id] };
  });

  test('a timeout above the timer range does not expire the card at once', async () => {
    const message = cardMessage('msg-long');
    // 30 days. setTimeout fires at once for a delay above 2^31-1 ms.
    const entry = makeEntry({ id: 'prompt_long', messageId: message.id, timeoutSeconds: 2592000 });
    trackCard(entry);
    await new Promise(resolve => setTimeout(resolve, 30));

    expect(entry.expired).toBe(false);
    expect(isCardExpired(entry)).toBe(false);
    expect(message.update).not.toHaveBeenCalled();
  });

  test('a card that the tracker evicts gets disabled buttons', async () => {
    const message = cardMessage('msg-old');
    const oldest = makeEntry({ id: 'prompt_old', messageId: message.id });
    trackCard(oldest);
    for (let i = 0; i < 100; i++) trackCard(makeEntry({ id: `prompt_${i}`, messageId: null }));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(cardTracker.get('prompt_old')).toBeUndefined();
    expect(oldest.expired).toBe(true);
    expect(message.update).toHaveBeenCalledWith({ content: expect.stringContaining('disabled class="rest-api-test-card-button"') });
  });

  test('an evicted card with all its answers keeps its content', async () => {
    const message = cardMessage('msg-done');
    const done = makeEntry({ id: 'prompt_done', messageId: message.id });
    done.targets.forEach(t => { t.responded = true; });
    trackCard(done);
    for (let i = 0; i < 100; i++) trackCard(makeEntry({ id: `prompt_${i}`, messageId: null }));
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(message.update).not.toHaveBeenCalled();
  });
});
