/**
 * Player prompts (player-prompt-create, player-prompt-status) on the shared
 * interactive-card base.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

// Fake timers drive the expiry deadline. Modern fake timers also pin Date.now.
jest.useFakeTimers();

const gmUser = { id: 'gm-id', name: 'GameMaster', isGM: true, role: 4 };
const mira = { id: 'mira-id', name: 'Mira', isGM: false, role: 1 };
const finn = { id: 'finn-id', name: 'Finn', isGM: false, role: 1 };
const mockUsers = [gmUser, mira, finn];

const callAll = jest.fn();
(global as any).Hooks = { once: jest.fn(), on: jest.fn(), callAll };
(global as any).game = {
  system: { id: 'dnd5e' },
  users: {
    get: (id: string) => mockUsers.find(u => u.id === id),
    find: (fn: any) => mockUsers.find(fn),
  },
  messages: { get: (id: string) => createdMessages.find(m => m.id === id) },
};

let createdMessages: any[];
(global as any).ChatMessage = {
  create: jest.fn(async (data: any) => {
    const msg = { id: `msg-${createdMessages.length}`, ...data };
    createdMessages.push(msg);
    return msg;
  }),
  getWhisperRecipients: jest.fn((role: string) => (role === 'GM' ? [gmUser] : [])),
};

/* eslint-disable @typescript-eslint/no-var-requires */
const { router, onPlayerPromptClick } = require('../src/ts/network/routers/playerPrompt');
// Registers the roll-request spec too, so the cross-kind test below is realistic.
require('../src/ts/network/routers/rollRequest');
const { cardTracker, handleInteractiveCardReply } = require('../src/ts/utils/interactiveCard');
/* eslint-enable @typescript-eslint/no-var-requires */

function handler(actionType: string) {
  return router.routes.find((r: any) => r.actionType === actionType).handler;
}
function makeSocket() {
  const send = jest.fn();
  return { socketManager: { send }, last: () => send.mock.calls[send.mock.calls.length - 1][0] };
}

/** Deliver an answer message through the base's one authenticity check. */
function deliverAnswer(promptId: string, authorId: string, response: Record<string, any>, timestamp = 111) {
  handleInteractiveCardReply({
    timestamp,
    author: { id: authorId },
    flags: { 'foundry-rest-api': { playerPromptResponse: { promptId, ...response } } },
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  createdMessages = [];
  cardTracker.clear();
});

describe('player-prompt-create', () => {
  test('creates a public options prompt by default', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({
      requestId: '1', users: ['Mira', 'finn-id'], question: 'Left or right?', options: ['Left', 'Right'],
    }, socket);

    const msg = socket.last();
    expect(msg.error).toBeUndefined();
    expect(msg.id).toMatch(/^prompt_/);
    expect(msg.visibility).toBe('public');
    expect(msg.timeoutSeconds).toBe(300);
    expect(msg.users).toEqual([{ id: 'mira-id', name: 'Mira' }, { id: 'finn-id', name: 'Finn' }]);

    const chat = createdMessages[0];
    expect(chat.whisper).toEqual([]);
    expect(chat.content).toContain('Left or right?');
    expect(chat.content).toContain('rest-api-player-prompt-button');
    expect(chat.content).toContain('data-answer="Left"');

    const entry = cardTracker.get(msg.id);
    expect(entry.kind).toBe('prompt');
    expect(entry.targets).toHaveLength(2);
    expect(entry.visibility).toBe('public');
  });

  test('gm-only prompts are whispered to targets plus the GM', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({
      requestId: '1b', users: ['Mira', 'Finn'], question: 'Secret?', options: ['A'], visibility: 'gm-only',
    }, socket);

    expect(createdMessages[0].whisper.sort()).toEqual(['finn-id', 'gm-id', 'mira-id']);
    expect(cardTracker.get(socket.last().id).visibility).toBe('gm-only');
  });

  test('omitting options yields a free-text prompt', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({ requestId: '2', users: ['Mira'], question: 'Your name?' }, socket);
    expect(socket.last().options).toBeNull();
    expect(createdMessages[0].content).toContain('rest-api-player-prompt-input');
  });

  test('validates option count, user list, and visibility', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({ requestId: '3', users: ['Mira'], question: 'q', options: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }, socket);
    expect(socket.last().error).toMatch(/at most 6/);

    await handler('player-prompt-create')({ requestId: '4', users: [], question: 'q' }, socket);
    expect(socket.last().error).toMatch(/'users' is required/);

    await handler('player-prompt-create')({ requestId: '5', users: ['Mira'], question: 'q', visibility: 'secret' }, socket);
    expect(socket.last().error).toMatch(/Invalid visibility/);
  });

  test('rejects a claimed non-GM', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({ requestId: '6', users: ['Mira'], question: 'q', userId: 'mira-id' }, socket);
    expect(socket.last().error).toMatch(/must be a GM/);
  });
});

describe('player-prompt-status and response recording', () => {
  async function createTwoTargetPrompt(visibility = 'gm-only') {
    const socket = makeSocket();
    await handler('player-prompt-create')({ requestId: 'c', users: ['Mira', 'Finn'], question: 'Pick', options: ['A', 'B'], visibility }, socket);
    return socket.last().id;
  }

  test('status goes from pending to answered as answers arrive', async () => {
    const promptId = await createTwoTargetPrompt();

    let socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's1', promptId }, socket);
    expect(socket.last()).toMatchObject({ id: promptId, kind: 'prompt', status: 'pending', requested: 2, responded: 0 });
    expect(socket.last().detail).toEqual({ question: 'Pick', options: ['A', 'B'] });

    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' }, 111);
    deliverAnswer(promptId, 'finn-id', { userId: 'finn-id', userName: 'Finn', answer: 'B' }, 222);

    socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's2', promptId }, socket);
    const msg = socket.last();
    expect(msg.status).toBe('answered');
    expect(msg.responded).toBe(2);
    expect(msg.responses.find((r: any) => r.targetId === 'mira-id')).toMatchObject({
      targetName: 'Mira', responded: true, respondedBy: 'Mira', respondedById: 'mira-id', respondedAt: 111, value: 'A',
    });
  });

  test('a GM answer for a target records the GM as respondedById', async () => {
    const promptId = await createTwoTargetPrompt('public');
    deliverAnswer(promptId, 'gm-id', { userId: 'mira-id', userName: 'Mira', answer: 'B' });

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's7', promptId }, socket);
    const responses = socket.last().responses;
    expect(responses.find((r: any) => r.targetId === 'mira-id')).toMatchObject({ respondedBy: 'GameMaster', respondedById: 'gm-id' });
    expect(responses.find((r: any) => r.targetId === 'finn-id')).toMatchObject({ responded: false, respondedById: null });
    expect(callAll).toHaveBeenCalledWith('prompt-response', expect.objectContaining({ userId: 'mira-id', respondedById: 'gm-id' }));
  });

  test.each([['a value that is no option', 'C'], ['an object', { not: 'an option' }], ['a number', 1]])(
    'a hand-made reply with %s is not recorded',
    async (_label, answer) => {
      const promptId = await createTwoTargetPrompt('public');
      deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer });

      const socket = makeSocket();
      await handler('player-prompt-status')({ requestId: 's8', promptId }, socket);
      expect(socket.last().responded).toBe(0);
      expect(callAll).not.toHaveBeenCalledWith('prompt-response', expect.anything());

      // The target can still give a real answer.
      deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' });
      expect(cardTracker.get(promptId).targets[0]).toMatchObject({ responded: true, value: 'A' });
    }
  );

  test('a free-text answer must be a string, and a long one is cut', async () => {
    const socket = makeSocket();
    await handler('player-prompt-create')({ requestId: 'c', users: ['Mira', 'Finn'], question: 'Why?' }, socket);
    const promptId = socket.last().id;

    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', answer: { text: 'x' } });
    expect(cardTracker.get(promptId).targets[0].responded).toBe(false);

    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', answer: 'y'.repeat(5000) });
    expect(cardTracker.get(promptId).targets[0].value).toBe('y'.repeat(2000));
    expect(callAll).toHaveBeenCalledWith('prompt-response', expect.objectContaining({ answer: 'y'.repeat(2000) }));
  });

  test('the hook event names the target, not the userName of the reply flag', async () => {
    const promptId = await createTwoTargetPrompt('public');
    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'GameMaster', answer: 'A' });

    expect(callAll).toHaveBeenCalledWith('prompt-response', expect.objectContaining({ userId: 'mira-id', userName: 'Mira' }));
  });

  test('recording an answer fires the prompt-response hook', async () => {
    const promptId = await createTwoTargetPrompt();
    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' });

    expect(callAll).toHaveBeenCalledWith('prompt-response', expect.objectContaining({ promptId, userId: 'mira-id', respondedById: 'mira-id', answer: 'A', complete: false }));
  });

  test('gm-only answers are redacted for a claimed non-GM viewer', async () => {
    const promptId = await createTwoTargetPrompt('gm-only');
    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' });

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's3', promptId, userId: 'finn-id' }, socket);
    const miraRow = socket.last().responses.find((r: any) => r.targetId === 'mira-id');
    expect(miraRow.responded).toBe(true);
    expect(miraRow.value).toBeNull();
    expect(miraRow.respondedBy).toBeNull();
    expect(miraRow.respondedById).toBeNull();

    // Redaction must not mutate the tracked entry.
    const target = cardTracker.get(promptId).targets.find((t: any) => t.targetId === 'mira-id');
    expect(target).toMatchObject({ value: 'A', respondedBy: 'Mira', respondedById: 'mira-id' });
  });

  test('ignores a forged answer whose author is not the claimed user', async () => {
    const promptId = await createTwoTargetPrompt();
    // Finn forges an answer claiming to be Mira.
    deliverAnswer(promptId, 'finn-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' });

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's5', promptId }, socket);
    expect(socket.last().responded).toBe(0);
  });

  test('the recorded responder is the message author, not the claimed name', async () => {
    const promptId = await createTwoTargetPrompt();
    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Impostor', answer: 'A' });

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's6', promptId }, socket);
    expect(socket.last().responses.find((r: any) => r.targetId === 'mira-id').respondedBy).toBe('Mira');
  });

  // Without a kind check, Mira could consume her own prompt slot with a forged
  // roll result and no answer.
  test('a roll result cannot answer a prompt', async () => {
    const promptId = await createTwoTargetPrompt();

    handleInteractiveCardReply({
      timestamp: 111,
      author: { id: 'mira-id' },
      flags: {
        'foundry-rest-api': {
          rollRequestResult: { requestId: promptId, actorUuid: 'mira-id', userId: 'mira-id' },
        },
      },
      rolls: [{ total: 99, formula: '1d20' }],
    });

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's7', promptId }, socket);
    expect(socket.last().responded).toBe(0);
  });

  test('an unknown promptId errors', async () => {
    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 's4', promptId: 'nope' }, socket);
    expect(socket.last().error).toMatch(/Prompt not found/);
  });
});

describe('player-prompt expiry', () => {
  async function createPrompt(timeoutSeconds: number) {
    const socket = makeSocket();
    await handler('player-prompt-create')({
      requestId: 'e', users: ['Mira'], question: 'q', options: ['A'], timeoutSeconds,
    }, socket);
    return socket.last().id;
  }

  function answerAsMira(promptId: string) {
    deliverAnswer(promptId, 'mira-id', { userId: 'mira-id', userName: 'Mira', answer: 'A' });
  }

  test('the deadline flips status to expired and disables the card buttons', async () => {
    const promptId = await createPrompt(5);
    const chat = createdMessages[0];
    chat.update = jest.fn(async (patch: any) => Object.assign(chat, patch));

    jest.advanceTimersByTime(5000);

    expect(chat.update).toHaveBeenCalled();
    expect(chat.update.mock.calls[0][0].content).toContain('<button type="button" disabled');

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 'es1', promptId }, socket);
    expect(socket.last().status).toBe('expired');
    expect(socket.last().expiresAt).toBe(socket.last().createdAt + 5000);
  });

  test('a reply after the deadline does not count', async () => {
    const promptId = await createPrompt(5);
    jest.advanceTimersByTime(5000);

    answerAsMira(promptId);

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 'es2', promptId }, socket);
    expect(socket.last().responded).toBe(0);
    expect(callAll).not.toHaveBeenCalledWith('prompt-response', expect.anything());
  });

  test('a prompt answered in time completes and does not expire', async () => {
    const promptId = await createPrompt(5);
    const chat = createdMessages[0];
    chat.update = jest.fn();
    answerAsMira(promptId);

    jest.advanceTimersByTime(5000);

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 'es3', promptId }, socket);
    expect(socket.last().status).toBe('answered');
    expect(chat.update).not.toHaveBeenCalled();
  });

  test('a GM client that lost the timer still reports expired', async () => {
    const promptId = await createPrompt(60);
    const entry = cardTracker.get(promptId);
    entry.createdAt = Date.now() - 61 * 1000;

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 'es4', promptId }, socket);
    expect(socket.last().status).toBe('expired');
  });

  test('timeoutSeconds 0 never expires', async () => {
    const promptId = await createPrompt(0);
    jest.advanceTimersByTime(3600 * 1000);

    const socket = makeSocket();
    await handler('player-prompt-status')({ requestId: 'es5', promptId }, socket);
    expect(socket.last().status).toBe('pending');
    expect(socket.last().expiresAt).toBeNull();
  });
});

/**
 * The click path runs on every client. Any player can post a chat message with
 * any content and any flags, thus the card counts only when a GM authored it.
 */
describe('the prompt card must come from a GM', () => {
  function makeClick(messageId: string, targets = 'mira-id') {
    const container = {
      dataset: { targets },
      closest: (sel: string) => (sel === '[data-message-id]' ? { dataset: { messageId } } : null),
      querySelectorAll: () => [],
    };
    return {
      dataset: { promptId: 'prompt_x', answer: 'Yes' },
      closest: (sel: string) => (sel === '.rest-api-player-prompt' ? container : null),
    };
  }

  function cardMessage(id: string, authorId: string, targetIds?: string[]) {
    return {
      id,
      author: { id: authorId },
      flags: { 'foundry-rest-api': { playerPrompt: { id: 'prompt_x', visibility: 'public', targetIds } } },
    };
  }

  beforeEach(() => {
    createdMessages = [];
    (global as any).game.user = mira;
    (global as any).ui = { notifications: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } };
  });

  test('a card a player authored posts no answer', async () => {
    createdMessages.push(cardMessage('msg-forged', finn.id));

    await onPlayerPromptClick(makeClick('msg-forged'));

    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.warn).toHaveBeenCalled();
  });

  test('the same card from a GM posts the answer', async () => {
    createdMessages.push(cardMessage('msg-real', gmUser.id));

    await onPlayerPromptClick(makeClick('msg-real'));

    const created = (global as any).ChatMessage.create.mock.calls.at(-1)[0];
    expect(created.flags['foundry-rest-api'].playerPromptResponse).toMatchObject({
      promptId: 'prompt_x', userId: 'mira-id', answer: 'Yes',
    });
  });

  test('a GM who is not a target answers for the one target', async () => {
    (global as any).game.user = gmUser;
    createdMessages.push(cardMessage('msg-one', gmUser.id, ['mira-id']));

    await onPlayerPromptClick(makeClick('msg-one'));

    const created = (global as any).ChatMessage.create.mock.calls.at(-1)[0];
    expect(created.flags['foundry-rest-api'].playerPromptResponse).toMatchObject({
      promptId: 'prompt_x', userId: 'mira-id', userName: 'Mira', answer: 'Yes',
    });
    expect(created.content).toContain('(for Mira)');
  });

  test('a GM who is not a target cannot answer for several targets', async () => {
    (global as any).game.user = gmUser;
    createdMessages.push(cardMessage('msg-two', gmUser.id, ['mira-id', 'finn-id']));

    await onPlayerPromptClick(makeClick('msg-two', 'mira-id,finn-id'));

    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
    expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
      'A GM cannot answer a prompt for several players'
    );
  });
});
