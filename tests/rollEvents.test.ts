/**
 * The privacy fields on roll and chat events, and the roll visibility rule.
 *
 * Foundry stores no roll mode on a ChatMessage. The module derives `rollMode`
 * from `whisper` and `blind`, so that a consumer can skip private rolls.
 */
import {
  gmUser,
  playerUser,
  setupFoundryGlobals,
  docCollection,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { enableEventChannel, disableEventChannel } = require('../src/ts/network/eventChannels');
const { recentRolls } = require('../src/ts/constants');
const { rollVisibility, canUserSeeRoll } = require('../src/ts/utils/rollVisibility');
/* eslint-enable @typescript-eslint/no-var-requires */

const secondGm = { id: 'gm-2', name: 'SecondGM', isGM: true, role: 4, active: true };
const otherPlayer = { id: 'player-2', name: 'PlayerTwo', isGM: false, role: 1, active: true };

function rollMessage(author: { id: string; name: string }, whisper: string[], blind = false) {
  return {
    id: `msg-${Math.random().toString(36).slice(2)}`,
    author: { id: author.id, name: author.name },
    speaker: {},
    flavor: '',
    whisper,
    blind,
    isRoll: true,
    rolls: [{ total: 12, formula: '1d20', dice: [{ faces: 20, results: [{ result: 12, active: true }] }] }],
  };
}

function installModuleSocket() {
  const send = jest.fn();
  (global as any).game.modules = docCollection([
    { id: 'foundry-rest-api', socketManager: { isConnected: () => true, send } },
  ]);
  return send;
}

function chatHook(): (message: any) => void {
  return ((global as any).Hooks.on as jest.Mock).mock.calls
    .find(([name]: [string]) => name === 'createChatMessage')[1];
}

/** The roll-data event that one message makes. */
function rollEvent(message: any): any {
  const send = installModuleSocket();
  enableEventChannel('roll-events');
  chatHook()(message);
  return send.mock.calls.find((c: any[]) => c[0].type === 'roll-data')[0].data;
}

beforeEach(() => {
  jest.clearAllMocks();
  recentRolls.length = 0;
  disableEventChannel('roll-events');
  disableEventChannel('chat-events');
});

describe('the roll-data event', () => {
  test('a public roll', () => {
    const data = rollEvent(rollMessage(playerUser, []));
    expect(data).toMatchObject({ rollMode: 'public', whisper: [], blind: false });
  });

  test('a gm roll', () => {
    const data = rollEvent(rollMessage(playerUser, [gmUser.id, secondGm.id]));
    expect(data).toMatchObject({ rollMode: 'gm', whisper: [gmUser.id, secondGm.id], blind: false });
  });

  test('a blind roll', () => {
    const data = rollEvent(rollMessage(playerUser, [gmUser.id], true));
    expect(data).toMatchObject({ rollMode: 'blind', whisper: [gmUser.id], blind: true });
  });

  test('a self roll', () => {
    const data = rollEvent(rollMessage(playerUser, [playerUser.id]));
    expect(data).toMatchObject({ rollMode: 'self', whisper: [playerUser.id], blind: false });
  });

  test('a whisper to a player', () => {
    const data = rollEvent(rollMessage(gmUser, [playerUser.id]));
    expect(data).toMatchObject({ rollMode: 'gm', whisper: [playerUser.id] });
  });

  test('a gm roll by the only GM reads as self', () => {
    const data = rollEvent(rollMessage(gmUser, [gmUser.id]));
    expect(data.rollMode).toBe('self');
  });

  test('a v14 custom mode is read through its stored fields', () => {
    // A custom handler may whisper to any set of users.
    const data = rollEvent(rollMessage(playerUser, [playerUser.id, otherPlayer.id]));
    expect(data).toMatchObject({ rollMode: 'gm', whisper: [playerUser.id, otherPlayer.id], blind: false });
  });

  test('the recentRolls entry has the same fields', () => {
    const message = rollMessage(playerUser, [gmUser.id], true);
    rollEvent(message);
    expect(recentRolls[0]).toMatchObject({ id: message.id, rollMode: 'blind', whisper: [gmUser.id], blind: true });
  });
});

describe('the critical flags of the roll-data event', () => {
  const d20Message = (results: any[], extra: Record<string, any> = {}) => ({
    ...rollMessage(playerUser, []),
    rolls: [{ total: 1, formula: '2d20kh', dice: [{ faces: 20, results }], ...extra }],
  });

  // A 20 is the worst result in a roll-under system, thus the dice give no flag.
  test.each([20, 1])('a core roll with a kept %i has no flag', (result) => {
    const data = rollEvent(d20Message([{ result, active: true }]));
    expect(data).toMatchObject({ isCritical: false, isFumble: false });
  });

  test('the flag of a system roll class decides', () => {
    const data = rollEvent(d20Message([{ result: 19, active: true }], { isCritical: true, isFumble: false }));
    expect(data).toMatchObject({ isCritical: true, isFumble: false });
    const fumble = rollEvent(d20Message([{ result: 2, active: true }], { isCritical: false, isFumble: true }));
    expect(fumble).toMatchObject({ isCritical: false, isFumble: true });
  });
});

describe('the chat-event payload', () => {
  test('carries style, and no critical flag for a core roll', () => {
    const send = installModuleSocket();
    enableEventChannel('chat-events');
    const message: any = rollMessage(playerUser, []);
    message.style = 0;
    message.rolls[0].dice[0].results[0].result = 1;
    chatHook()(message);
    const event = send.mock.calls.find((c: any[]) => c[0].type === 'chat-event')[0];
    expect(event.data.data.style).toBe(0);
    expect(event.data.data.rolls[0]).toMatchObject({ isCritical: false, isFumble: false });
  });

  test('carries the critical flags of a system roll class', () => {
    const send = installModuleSocket();
    enableEventChannel('chat-events');
    const message: any = rollMessage(playerUser, []);
    Object.assign(message.rolls[0], { isCritical: true, isFumble: false });
    chatHook()(message);
    const event = send.mock.calls.find((c: any[]) => c[0].type === 'chat-event')[0];
    expect(event.data.data.rolls[0]).toMatchObject({ isCritical: true, isFumble: false });
  });

  test('carries whisper and blind', () => {
    const send = installModuleSocket();
    enableEventChannel('chat-events');
    chatHook()(rollMessage(playerUser, [gmUser.id], true));
    const event = send.mock.calls.find((c: any[]) => c[0].type === 'chat-event')[0];
    expect(event.data.data).toMatchObject({ whisper: [gmUser.id], blind: true });
  });

  test('a delete carries the fields that the relay filters on', () => {
    const send = installModuleSocket();
    enableEventChannel('chat-events');
    const deleteHook = ((global as any).Hooks.on as jest.Mock).mock.calls
      .find(([name]: [string]) => name === 'deleteChatMessage')[1];
    const message = rollMessage(playerUser, [gmUser.id], true);
    deleteHook(message);

    const event = send.mock.calls.find((c: any[]) => c[0].type === 'chat-event')[0];
    expect(event.data).toEqual({
      eventType: 'delete',
      data: { id: message.id, whisper: [gmUser.id], blind: true, author: { id: playerUser.id } },
    });
  });
});

describe('the roll visibility rule', () => {
  const roll = (author: any, whisper: string[], blind = false) => ({
    user: { id: author.id, name: author.name },
    ...rollVisibility(rollMessage(author, whisper, blind)),
  });

  test('a public roll goes to every user', () => {
    expect(canUserSeeRoll(roll(gmUser, []), otherPlayer.id)).toBe(true);
  });

  test('a whispered roll goes to its targets and its author', () => {
    const gmRoll = roll(playerUser, [gmUser.id]);
    expect(canUserSeeRoll(gmRoll, gmUser.id)).toBe(true);
    expect(canUserSeeRoll(gmRoll, playerUser.id)).toBe(true);
    expect(canUserSeeRoll(gmRoll, otherPlayer.id)).toBe(false);
  });

  test('a blind roll is hidden from its author', () => {
    const blindRoll = roll(playerUser, [gmUser.id], true);
    expect(canUserSeeRoll(blindRoll, playerUser.id)).toBe(false);
    expect(canUserSeeRoll(blindRoll, gmUser.id)).toBe(true);
  });

  test('a self roll goes to its author only', () => {
    const selfRoll = roll(playerUser, [playerUser.id]);
    expect(canUserSeeRoll(selfRoll, playerUser.id)).toBe(true);
    expect(canUserSeeRoll(selfRoll, otherPlayer.id)).toBe(false);
  });

  test('a roll with no rollMode is private', () => {
    expect(canUserSeeRoll({ user: { id: playerUser.id }, formula: '1d20' }, playerUser.id)).toBe(false);
  });
});
