/**
 * The generic /roll endpoint: the critical and the fumble flag, and the
 * privacy fields.
 *
 * A critical and a fumble belong to a d20. A formula without a d20 is neither,
 * and a die that the roll drops does not count.
 */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  setupFoundryGlobals,
  docCollection,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: rollRouter } = require('../src/ts/network/routers/roll');
const { recentRolls } = require('../src/ts/constants');
const { enableEventChannel, disableEventChannel } = require('../src/ts/network/eventChannels');
/* eslint-enable @typescript-eslint/no-var-requires */

type Face = { result: number; active?: boolean };

/** Stands in for an evaluated Foundry Roll with the given dice. */
function mockRoll(dice: Array<{ faces: number; results: Face[] }>) {
  const total = dice.reduce(
    (sum, d) => sum + d.results.filter(r => r.active !== false).reduce((s, r) => s + r.result, 0), 0);
  (global as any).Roll = class {
    formula: string;
    total = total;
    dice = dice.map(d => ({ faces: d.faces, results: d.results.map(r => ({ active: true, ...r })) }));
    terms = this.dice;
    constructor(formula: string) { this.formula = formula; }
    async evaluate() { return this; }
    async toMessage(messageData: any = {}, options: any = {}) {
      toMessageCalls.push({ messageData, options });
      // Like Foundry, no mode means the default mode of the client, and a gm
      // or blind mode puts every GM in the whisper list.
      const mode = options.rollMode ?? options.messageMode ?? defaultMode;
      const hidden = ['gmroll', 'gm', 'blindroll', 'blind'].includes(mode);
      const blind = mode === 'blindroll' || mode === 'blind';
      return { ...messageData, rolls: [this], whisper: hidden ? [gmUser.id] : [], blind };
    }
  };
}

/** The default roll mode of the GM client (`core.rollMode`, `core.messageMode` on v14). */
let defaultMode = 'publicroll';
let toMessageCalls: Array<{ messageData: any; options: any }> = [];
let createCalls: Array<{ data: any; options: any }> = [];
let onCreate: (message: any) => void = () => {};

/** ChatMessage.create stores the data as given and runs the create hook. */
function installChatMessage() {
  let next = 1;
  (global as any).ChatMessage = {
    create: jest.fn(async (data: any, options: any) => {
      createCalls.push({ data, options });
      const author = [gmUser, playerUser].find(u => u.id === (data.author ?? gmUser.id));
      const message = {
        id: `msg-${next++}`,
        ...data,
        author: { id: author!.id, name: author!.name },
        isRoll: true,
      };
      onCreate(message);
      return message;
    }),
  };
}

beforeEach(() => {
  defaultMode = 'publicroll';
  toMessageCalls = [];
  createCalls = [];
  onCreate = () => {};
  recentRolls.length = 0;
  (global as any).game.version = '12.331';
  installChatMessage();
});

async function roll(formula: string): Promise<any> {
  const socket = makeSocket();
  const handler = getHandler(rollRouter, 'roll');
  await handler({ requestId: 'req-1', formula, createChatMessage: false }, socket);
  const sent = socket.send.mock.calls.map((c: any[]) => c[0]).find((m: any) => m.type === 'roll-result');
  expect(sent?.success).toBe(true);
  return sent.data.roll;
}

describe('roll: the critical and the fumble flag', () => {
  it('reports neither for a formula without a d20', async () => {
    // A 6 on a d12 is no critical: the flag must compare each die against
    // its own face count, not the face count of the first term.
    mockRoll([
      { faces: 6, results: [{ result: 4 }, { result: 1 }] },
      { faces: 12, results: [{ result: 4 }, { result: 9 }, { result: 6 }, { result: 8 }] },
    ]);
    const result = await roll('2d6 + 4d12');
    expect(result.total).toBe(32);
    expect(result.isCritical).toBe(false);
    expect(result.isFumble).toBe(false);
  });

  it('reports a critical for a natural 20', async () => {
    mockRoll([{ faces: 20, results: [{ result: 20 }] }]);
    const result = await roll('1d20');
    expect(result.isCritical).toBe(true);
    expect(result.isFumble).toBe(false);
  });

  it('reports a fumble for a natural 1', async () => {
    mockRoll([{ faces: 20, results: [{ result: 1 }] }]);
    const result = await roll('1d20');
    expect(result.isCritical).toBe(false);
    expect(result.isFumble).toBe(true);
  });

  it('ignores a die that the roll drops', async () => {
    // Advantage that keeps the 20 and drops the 1 is a critical, not a fumble.
    mockRoll([{ faces: 20, results: [{ result: 20, active: true }, { result: 1, active: false }] }]);
    const result = await roll('2d20kh');
    expect(result.isCritical).toBe(true);
    expect(result.isFumble).toBe(false);
  });

  it('reads the d20 of a mixed formula', async () => {
    mockRoll([
      { faces: 6, results: [{ result: 6 }] },
      { faces: 20, results: [{ result: 1 }] },
    ]);
    const result = await roll('1d6 + 1d20');
    expect(result.isCritical).toBe(false);
    expect(result.isFumble).toBe(true);
  });
});

describe('roll: an Actor speaker', () => {
  class FakeActor { id = 'a1'; name = 'Hero'; }
  class FakeTokenDocument {}

  beforeEach(() => {
    (global as any).Actor = FakeActor;
    (global as any).TokenDocument = FakeTokenDocument;
    (global as any).fromUuid = jest.fn(async () => new FakeActor());
    mockRoll([{ faces: 20, results: [{ result: 12 }] }]);
  });

  async function speakerOfRoll(): Promise<any> {
    const socket = makeSocket();
    await getHandler(rollRouter, 'roll')(
      { requestId: 'req-s', formula: '1d20', createChatMessage: true, speaker: 'Actor.a1' }, socket);
    expect(socket.last().success).toBe(true);
    return toMessageCalls[0].messageData.speaker;
  }

  it('keeps the actor when no scene is active', async () => {
    (global as any).game.scenes = docCollection([]);
    expect(await speakerOfRoll()).toEqual({ actor: 'a1', alias: 'Hero' });
  });

  it('uses the token of the actor on the active scene', async () => {
    const tokens = [{ id: 't1', name: 'Hero token', actor: { id: 'a1' } }];
    (global as any).game.scenes = { active: { id: 's1', tokens: { filter: (fn: any) => tokens.filter(fn) } } };
    expect(await speakerOfRoll()).toEqual({ token: 't1', actor: 'a1', scene: 's1', alias: 'Hero token' });
  });
});

describe('roll: the privacy fields', () => {
  const d20 = [{ faces: 20, results: [{ result: 11 }] }];

  async function rollWith(data: any): Promise<any> {
    const socket = makeSocket();
    await getHandler(rollRouter, 'roll')({ requestId: 'req-2', formula: '1d20', ...data }, socket);
    return socket.send.mock.calls.map((c: any[]) => c[0]).find((m: any) => m.type === 'roll-result');
  }

  it('whispers by name and by id with the gm mode', async () => {
    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: true, whisper: ['playerone', gmUser.id] });

    expect(sent.success).toBe(true);
    expect(toMessageCalls[0].options).toMatchObject({ rollMode: 'gmroll', create: false });
    expect(toMessageCalls[0].messageData.rollMode).toBeUndefined();
    expect(createCalls[0].data.whisper).toEqual([playerUser.id, gmUser.id]);
    expect(createCalls[0].data.blind).toBe(false);
    expect(sent.data).toMatchObject({ rollMode: 'gm', whisper: [playerUser.id, gmUser.id], blind: false });
    expect(recentRolls[0]).toMatchObject({
      id: sent.data.id,
      messageId: sent.data.id,
      rollMode: 'gm',
      whisper: [playerUser.id, gmUser.id],
      blind: false,
    });
  });

  it('gives the gm mode for a whisper without a chat message', async () => {
    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: false, whisper: ['PlayerOne'] });

    expect(createCalls).toHaveLength(0);
    expect(sent.data).toMatchObject({ rollMode: 'gm', whisper: [playerUser.id], blind: false });
    expect(recentRolls[0]).toMatchObject({ messageId: null, rollMode: 'gm', whisper: [playerUser.id] });
  });

  it('rejects an unknown whisper target', async () => {
    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: true, whisper: ['nobody'] });

    expect(sent.success).toBe(false);
    expect(sent.error).toContain('nobody');
    expect(createCalls).toHaveLength(0);
    expect(recentRolls).toHaveLength(0);
  });

  // A gm roll of the only GM reads as "self" (rollVisibility).
  it.each([
    ['12.331', 'publicroll', { rollMode: 'public', whisper: [], blind: false }],
    ['12.331', 'gmroll', { rollMode: 'self', whisper: [gmUser.id], blind: false }],
    ['13.345', 'blindroll', { rollMode: 'blind', whisper: [gmUser.id], blind: true }],
    ['14.350', 'gm', { rollMode: 'self', whisper: [gmUser.id], blind: false }],
  ])('gives no mode without a whisper on %s, thus the default %s decides', async (version, mode, expected) => {
    (global as any).game.version = version;
    defaultMode = mode;
    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: true });

    expect(toMessageCalls[0].options).toEqual({ create: false });
    expect(createCalls[0].options).toBeUndefined();
    expect(createCalls[0].data).toMatchObject({ whisper: expected.whisper, blind: expected.blind });
    expect(sent.data).toMatchObject(expected);
    expect(recentRolls[0]).toMatchObject(expected);
  });

  it('uses messageMode on v14', async () => {
    (global as any).game.version = '14.350';
    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: true, whisper: [playerUser.id] });

    expect(toMessageCalls[0].options).toEqual({ messageMode: 'gm', create: false });
    expect(createCalls[0].options).toBeUndefined();
    expect(sent.data).toMatchObject({ rollMode: 'gm', whisper: [playerUser.id] });
  });

  it('records one entry for one roll while roll-events is on', async () => {
    const send = jest.fn();
    (global as any).game.modules = docCollection([
      { id: 'foundry-rest-api', socketManager: { isConnected: () => true, send } },
    ]);
    (global as any).Hooks.on.mockClear();
    enableEventChannel('roll-events');
    const hook = ((global as any).Hooks.on as jest.Mock).mock.calls
      .find(([name]: [string]) => name === 'createChatMessage')[1];
    onCreate = hook;

    mockRoll(d20);
    const sent = await rollWith({ createChatMessage: true, whisper: [playerUser.id] });
    disableEventChannel('roll-events');

    expect(send.mock.calls.filter((c: any[]) => c[0].type === 'roll-data')).toHaveLength(1);
    expect(recentRolls).toHaveLength(1);
    expect(recentRolls[0]).toMatchObject({ id: sent.data.id, messageId: sent.data.id, rollMode: 'gm' });
  });
});

describe('rolls and last-roll: private rolls and a player', () => {
  const recipient = { id: 'player-2', name: 'PlayerTwo', isGM: false, role: 1, active: true };
  const outsider = { id: 'player-3', name: 'PlayerThree', isGM: false, role: 1, active: true };

  /** A recentRolls entry by playerUser with the rollMode, whisper and blind fields. */
  function entry(id: string, rollMode: string, whisper: string[], blind = false) {
    return { id, messageId: id, user: { id: playerUser.id, name: playerUser.name }, rollMode, whisper, blind };
  }

  const publicRoll = entry('r-public', 'public', []);
  const gmRoll = entry('r-gm', 'gm', [gmUser.id, recipient.id]);
  const blindRoll = entry('r-blind', 'blind', [gmUser.id, recipient.id], true);
  const selfRoll = entry('r-self', 'self', [playerUser.id]);

  let savedUsers: any;
  beforeEach(() => {
    savedUsers = (global as any).game.users;
    (global as any).game.users = docCollection([gmUser, playerUser, recipient, outsider]);
    // Newest first, as the createChatMessage hook stores them.
    recentRolls.push(selfRoll, blindRoll, gmRoll, publicRoll);
  });
  afterEach(() => {
    (global as any).game.users = savedUsers;
  });

  async function rolls(data: any) {
    const sock = makeSocket();
    await getHandler(rollRouter, 'rolls')({ requestId: 'r1', ...data }, sock);
    return sock.last().data.map((r: any) => r.id);
  }

  async function lastRoll(data: any) {
    const sock = makeSocket();
    await getHandler(rollRouter, 'last-roll')({ requestId: 'r1', ...data }, sock);
    return sock.last().data;
  }

  it.each([
    ['the author', playerUser.id, ['r-self', 'r-gm', 'r-public']],
    ['a recipient', recipient.id, ['r-blind', 'r-gm', 'r-public']],
    ['another player', outsider.id, ['r-public']],
  ])('gives %s only the rolls that the user can see', async (_who, userId, expected) => {
    expect(await rolls({ userId })).toEqual(expected);
  });

  it('hides a blind roll from its author', async () => {
    expect(await rolls({ userId: playerUser.id })).not.toContain('r-blind');
  });

  it('gives a GM and an unbound request every roll', async () => {
    const all = ['r-self', 'r-blind', 'r-gm', 'r-public'];
    expect(await rolls({ userId: gmUser.id })).toEqual(all);
    expect(await rolls({})).toEqual(all);
  });

  it('applies limit after the filter', async () => {
    expect(await rolls({ userId: recipient.id, limit: 2 })).toEqual(['r-blind', 'r-gm']);
    expect(await rolls({ userId: outsider.id, limit: 2 })).toEqual(['r-public']);
  });

  it('uses the default limit for a limit that is no positive integer', async () => {
    const all = ['r-self', 'r-blind', 'r-gm', 'r-public'];
    expect(await rolls({ limit: 'abc' })).toEqual(all);
    expect(await rolls({ limit: -1 })).toEqual(all);
    expect(await rolls({ limit: '2' })).toEqual(['r-self', 'r-blind']);
  });

  it('hides a roll with no rollMode from a player', async () => {
    recentRolls.unshift({ id: 'r-old', user: { id: playerUser.id }, whisper: [] });
    expect(await rolls({ userId: outsider.id })).toEqual(['r-public']);
  });

  it('last-roll skips a newer roll that the user cannot see', async () => {
    expect((await lastRoll({ userId: playerUser.id })).id).toBe('r-self');
    expect((await lastRoll({ userId: recipient.id })).id).toBe('r-blind');
    expect((await lastRoll({ userId: outsider.id })).id).toBe('r-public');
    expect((await lastRoll({ userId: gmUser.id })).id).toBe('r-self');
  });

  it('last-roll gives null when the user can see no roll', async () => {
    recentRolls.splice(recentRolls.indexOf(publicRoll), 1);
    expect(await lastRoll({ userId: outsider.id })).toBeNull();
  });
});
