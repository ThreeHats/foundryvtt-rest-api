/**
 * Interactive player roll requests: roll-request-create, roll-request-status,
 * button-click execution, and result correlation on the shared card base.
 */
import {
  gmUser,
  playerUser,
  getHandler,
  makeSocket,
  permFor,
  setupFoundryGlobals,
  loggerMock,
} from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

setupFoundryGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: rollRequestRouter, onRollRequestClick } = require('../src/ts/network/routers/rollRequest');
// Registers the prompt spec too, so the cross-kind tests below are realistic.
require('../src/ts/network/routers/playerPrompt');
const { cardTracker, handleInteractiveCardReply } = require('../src/ts/utils/interactiveCard');
/* eslint-enable @typescript-eslint/no-var-requires */

function makeActor(overrides: Record<string, any> = {}) {
  return {
    id: 'actor-1',
    uuid: 'Actor.actor-1',
    name: 'Hero',
    type: 'character',
    prototypeToken: { disposition: 1 },
    ownership: { default: 0, 'player-id': 3 },
    testUserPermission: permFor({ 'gm-id': 3, 'player-id': 3 }),
    update: jest.fn().mockResolvedValue({}),
    ...overrides,
  };
}

function setActors(actors: any[]) {
  (global as any).game.actors = {
    get: jest.fn((id: string) => actors.find(a => a.id === id)),
    find: jest.fn((fn: (a: any) => boolean) => actors.find(fn)),
    filter: jest.fn((fn: (a: any) => boolean) => actors.filter(fn)),
    contents: actors,
  };
}

/** A result message for Hero, deliverable through the base's authenticity check. */
function heroResultMessage(requestId: string, overrides: Record<string, any> = {}) {
  return {
    author: { id: 'player-id' },
    flags: {
      'foundry-rest-api': {
        rollRequestResult: {
          requestId,
          actorUuid: 'Actor.actor-1',
          userId: 'player-id',
          userName: 'PlayerOne',
          ...overrides,
        },
      },
    },
    rolls: [{ total: 17, formula: '1d20+2' }],
    timestamp: 12345,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.user = { ...gmUser };
  setActors([]);
});

describe('roll request router', () => {
  const requestHandler = () => getHandler(rollRequestRouter, 'roll-request-create');
  const statusHandler = () => getHandler(rollRequestRouter, 'roll-request-status');

  beforeEach(() => {
    cardTracker.clear();
    (global as any).ChatMessage = {
      create: jest.fn().mockResolvedValue({ id: 'chat-1' }),
      getSpeaker: jest.fn().mockReturnValue({ alias: 'Hero' }),
    };
    (global as any).ui = { notifications: { warn: jest.fn(), error: jest.fn(), info: jest.fn() } };
    (global as any).fromUuid = jest.fn().mockResolvedValue(null);
    (global as any).Roll = { validate: jest.fn((formula: string) => formula !== '1d20+') };
    (global as any).game.version = '12.331';
  });

  test('refuses a formula that Foundry cannot parse', async () => {
    const socket = makeSocket();
    await createRequest(socket, { formula: '1d20+' });

    expect(socket.last().error).toBe("Invalid roll formula: '1d20+'");
    expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
  });

  async function createRequest(socket: any, extra: Record<string, any> = {}) {
    const hero = makeActor({ id: 'actor-1', uuid: 'Actor.actor-1', name: 'Hero' });
    const villain = makeActor({ id: 'actor-2', uuid: 'Actor.actor-2', name: 'Villain' });
    setActors([hero, villain]);

    await requestHandler()(
      {
        requestId: 'req-1',
        characters: ['actor-1', 'Villain'],
        formula: '1d20+2',
        label: 'Perception Check',
        ...extra,
      },
      socket
    );
    return socket.last();
  }

  describe('roll-request-create', () => {
    test('creates a chat message with one button per character', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      expect(msg.type).toBe('roll-request-create-result');
      expect(msg.error).toBeUndefined();
      expect(msg.id).toMatch(/^rollreq_/);
      expect(msg.messageId).toBe('chat-1');
      expect(msg.timeoutSeconds).toBe(300);
      expect(msg.characters).toEqual([
        { uuid: 'Actor.actor-1', id: 'actor-1', name: 'Hero' },
        { uuid: 'Actor.actor-2', id: 'actor-2', name: 'Villain' },
      ]);
      expect(msg.failed).toEqual([]);

      const created = ((global as any).ChatMessage.create as jest.Mock).mock.calls[0][0];
      expect(created.content).toContain('rest-api-roll-request-button');
      expect(created.content).toContain(`data-request-id="${msg.id}"`);
      expect(created.content).toContain('data-actor-uuid="Actor.actor-1"');
      expect(created.content).toContain('data-actor-uuid="Actor.actor-2"');
      // The formula and the visibility stay out of the DOM (buildRollRequestContent).
      expect(created.content).not.toContain('data-formula');
      expect(created.content).not.toContain('data-visibility');
      expect(created.content).toContain('Perception Check');
      expect(created.flags['foundry-rest-api'].rollRequest.id).toBe(msg.id);

      const entry = cardTracker.get(msg.id);
      expect(entry).toBeDefined();
      expect(entry.kind).toBe('roll-request');
      expect(entry.targets.every((t: any) => !t.responded)).toBe(true);
    });

    test('escapes HTML in labels and names', async () => {
      const socket = makeSocket();
      const sneaky = makeActor({ id: 'actor-1', uuid: 'Actor.actor-1', name: '<img src=x>' });
      setActors([sneaky]);

      await requestHandler()(
        { requestId: 'r1', characters: ['actor-1'], formula: '1d20', label: '<script>alert(1)</script>' },
        socket
      );

      const created = ((global as any).ChatMessage.create as jest.Mock).mock.calls[0][0];
      expect(created.content).not.toContain('<script>');
      expect(created.content).not.toContain('<img src=x>');
      expect(created.content).toContain('&lt;script&gt;');
    });

    test('reports unresolved characters in failed', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket, { characters: ['actor-1', 'ghost-actor'] });

      expect(msg.characters).toHaveLength(1);
      expect(msg.failed).toEqual([
        { identifier: 'ghost-actor', error: 'Character not found: ghost-actor' },
      ]);
    });

    test('errors when nothing resolves, formula missing, or visibility invalid', async () => {
      const socket = makeSocket();
      setActors([]);
      const handler = requestHandler();

      await handler({ requestId: 'r1', characters: ['nope'], formula: '1d20' }, socket);
      expect(socket.last().error).toMatch(/No characters resolved/);

      await handler({ requestId: 'r2', characters: ['nope'] }, socket);
      expect(socket.last().error).toMatch(/'formula' is required/);

      await handler({ requestId: 'r3', characters: [], formula: '1d20' }, socket);
      expect(socket.last().error).toMatch(/'characters' is required/);

      await handler(
        { requestId: 'r4', characters: ['x'], formula: '1d20', visibility: 'secret' },
        socket
      );
      expect(socket.last().error).toMatch(/Invalid visibility/);
    });

    test('requires GM when a non-GM userId is claimed', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket, { userId: 'player-id' });
      expect(msg.error).toMatch(/must be a GM/);
      expect((global as any).ChatMessage.create).not.toHaveBeenCalled();
    });
  });

  describe('button click execution (player context)', () => {
    function makeButton(dataset: Record<string, string>) {
      return { dataset, disabled: false };
    }

    /**
     * Seed a tracked request. The click handler takes formula/label/visibility
     * from here (or the message flag), never from the button's dataset.
     */
    function seedRequest(id: string, overrides: Record<string, any> = {}) {
      cardTracker.set(id, {
        id,
        kind: 'roll-request',
        visibility: 'public',
        timeoutSeconds: 0,
        createdAt: Date.now(),
        expired: false,
        messageId: 'chat-1',
        detail: { formula: '1d20+2', label: 'Perception Check' },
        targets: [
          { targetId: 'Actor.actor-1', targetName: 'Hero', responded: false, respondedBy: null, respondedById: null, respondedAt: null, value: null },
        ],
        ...overrides,
      } as any);
    }

    beforeEach(() => {
      (global as any).Roll = jest.fn().mockImplementation(() => ({
        evaluate: jest.fn().mockResolvedValue({}),
        total: 17,
        toMessage: jest.fn().mockResolvedValue({ id: 'result-msg' }),
      }));
    });

    test('rolls in the clicking player context and tags the result message', async () => {
      const actor = {
        uuid: 'Actor.actor-1',
        name: 'Hero',
        isOwner: true,
        getRollData: jest.fn().mockReturnValue({ abilities: {} }),
      };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_1');

      const button = makeButton({ requestId: 'rollreq_test_1', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      expect((global as any).Roll).toHaveBeenCalledWith('1d20+2', { abilities: {} });
      const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
      expect(rollInstance.evaluate).toHaveBeenCalled();
      const [messageData, options] = rollInstance.toMessage.mock.calls[0];
      expect(messageData.flags['foundry-rest-api'].rollRequestResult).toMatchObject({
        requestId: 'rollreq_test_1',
        actorUuid: 'Actor.actor-1',
        userId: 'player-id',
      });
      expect(options.rollMode).toBe('publicroll');
      expect(button.disabled).toBe(true);
    });

    test('gm-only visibility rolls gmroll', async () => {
      const actor = { uuid: 'Actor.actor-1', name: 'Hero', isOwner: true, getRollData: () => ({}) };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_2', { detail: { formula: '1d20', label: 'Stealth' }, visibility: 'gm-only' });

      const button = makeButton({ requestId: 'rollreq_test_2', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
      expect(rollInstance.toMessage.mock.calls[0][1].rollMode).toBe('gmroll');
    });

    test.each([['gm-only', 'gm'], ['public', 'public']])(
      'on v14 a %s request uses the messageMode option',
      async (visibility, mode) => {
        (global as any).game.version = '14.360';
        const actor = { uuid: 'Actor.actor-1', name: 'Hero', isOwner: true, getRollData: () => ({}) };
        (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
        (global as any).game.user = { ...playerUser };
        seedRequest('rollreq_test_v14', { visibility });

        await onRollRequestClick(makeButton({ requestId: 'rollreq_test_v14', actorUuid: 'Actor.actor-1' }));

        const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
        expect(rollInstance.toMessage.mock.calls[0][1]).toEqual({ messageMode: mode });
      }
    );

    test('escapes the label and the actor name in the flavor', async () => {
      const actor = { uuid: 'Actor.actor-1', name: '<img src=x onerror=alert(2)>', isOwner: true, getRollData: () => ({}) };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_6', { detail: { formula: '1d20', label: '<img src=x onerror=alert(1)>' } });

      const button = makeButton({ requestId: 'rollreq_test_6', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
      const { flavor } = rollInstance.toMessage.mock.calls[0][0];
      expect(flavor).toBe('&lt;img src=x onerror=alert(1)&gt; — &lt;img src=x onerror=alert(2)&gt;');
    });

    test('escapes the actor name in the flavor when there is no label', async () => {
      const actor = { uuid: 'Actor.actor-1', name: '<b>Hero</b>', isOwner: true, getRollData: () => ({}) };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_7', { detail: { formula: '1d20' } });

      const button = makeButton({ requestId: 'rollreq_test_7', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
      expect(rollInstance.toMessage.mock.calls[0][0].flavor).toBe('Roll request — &lt;b&gt;Hero&lt;/b&gt;');
    });

    test('a tampered dataset cannot change the formula or the roll mode', async () => {
      const actor = { uuid: 'Actor.actor-1', name: 'Hero', isOwner: true, getRollData: () => ({}) };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_4', { detail: { formula: '1d20', label: 'Perception Check' }, visibility: 'gm-only' });

      // A player edits the rendered button (or forges their own chat card).
      const button = makeButton({
        requestId: 'rollreq_test_4',
        actorUuid: 'Actor.actor-1',
        formula: '999d20+1000',
        visibility: 'public',
      });
      await onRollRequestClick(button);

      expect((global as any).Roll).toHaveBeenCalledWith('1d20', {});
      const rollInstance = ((global as any).Roll as jest.Mock).mock.results[0].value;
      expect(rollInstance.toMessage.mock.calls[0][1].rollMode).toBe('gmroll');
    });

    test('refuses an actor that is not part of the request', async () => {
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_5');

      const button = makeButton({ requestId: 'rollreq_test_5', actorUuid: 'Actor.someone-else' });
      await onRollRequestClick(button);

      expect((global as any).Roll).not.toHaveBeenCalled();
      expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
        expect.stringContaining('not part of this roll request')
      );
    });

    test('refuses a click on an unknown request', async () => {
      (global as any).game.user = { ...playerUser };

      const button = makeButton({ requestId: 'rollreq_gone', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      expect((global as any).Roll).not.toHaveBeenCalled();
      expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
        expect.stringContaining('no longer available')
      );
    });

    test('refuses when the clicking user does not own the actor', async () => {
      const actor = { uuid: 'Actor.actor-1', name: 'Hero', isOwner: false, getRollData: () => ({}) };
      (global as any).fromUuid = jest.fn().mockResolvedValue(actor);
      (global as any).game.user = { ...playerUser };
      seedRequest('rollreq_test_3', { detail: { formula: '1d20', label: 'Perception Check' } });

      const button = makeButton({ requestId: 'rollreq_test_3', actorUuid: 'Actor.actor-1' });
      await onRollRequestClick(button);

      expect((global as any).Roll).not.toHaveBeenCalled();
      expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
        expect.stringContaining('You do not own')
      );
      expect(button.disabled).toBe(false);
    });

    test('ignores a button without request identifiers', async () => {
      await onRollRequestClick({ dataset: {} });
      expect((global as any).Roll).not.toHaveBeenCalled();
      expect((global as any).ui.notifications.warn).not.toHaveBeenCalled();
    });

    // Any player can post a chat message with any content and any flags. The
    // card is real only when a GM authored the message that holds the flag.
    describe('the card must come from a GM', () => {
      /** A button inside a card, inside the chat message `messageId`. */
      function makeCardButton(dataset: Record<string, string>, messageId: string) {
        const container = {
          closest: (sel: string) => (sel === '[data-message-id]' ? { dataset: { messageId } } : null),
        };
        return {
          dataset,
          disabled: false,
          closest: (sel: string) => (sel === '.rest-api-roll-request' ? container : null),
        };
      }

      function setMessage(id: string, message: any) {
        (global as any).game.messages = { get: jest.fn((mid: string) => (mid === id ? message : null)) };
      }

      function cardMessage(authorId: string, formula: string) {
        return {
          author: { id: authorId },
          flags: {
            'foundry-rest-api': {
              rollRequest: {
                id: 'rollreq_forged',
                formula,
                label: 'Initiative',
                visibility: 'public',
                actorUuids: ['Actor.actor-1'],
              },
            },
          },
        };
      }

      beforeEach(() => {
        cardTracker.delete('rollreq_forged');
        (global as any).fromUuid = jest.fn().mockResolvedValue({
          uuid: 'Actor.actor-1', name: 'Hero', isOwner: true, getRollData: () => ({}),
        });
        (global as any).game.user = { ...gmUser };
      });

      test('a card a player authored rolls nothing', async () => {
        setMessage('chat-forged', cardMessage('player-id', '999d20 + attacker'));

        await onRollRequestClick(makeCardButton(
          { requestId: 'rollreq_forged', actorUuid: 'Actor.actor-1' }, 'chat-forged'
        ));

        expect((global as any).Roll).not.toHaveBeenCalled();
        expect((global as any).ui.notifications.warn).toHaveBeenCalledWith(
          expect.stringContaining('no longer available')
        );
      });

      test('the same card from a GM rolls the formula of the flag', async () => {
        setMessage('chat-real', cardMessage('gm-id', '1d20+5'));

        await onRollRequestClick(makeCardButton(
          { requestId: 'rollreq_forged', actorUuid: 'Actor.actor-1' }, 'chat-real'
        ));

        expect((global as any).Roll).toHaveBeenCalledWith('1d20+5', {});
      });
    });
  });

  describe('result correlation + roll-request-status', () => {
    test('records results and reports completion', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);
      const rollRequestId = msg.id;

      await statusHandler()({ requestId: 's1', rollRequestId }, socket);
      let status = socket.last();
      expect(status).toMatchObject({ id: rollRequestId, kind: 'roll-request', status: 'pending', requested: 2, responded: 0 });
      expect(status.detail).toEqual({ formula: '1d20+2', label: 'Perception Check' });

      // The reply arrives through the createChatMessage hook path.
      handleInteractiveCardReply(heroResultMessage(rollRequestId));

      await statusHandler()({ requestId: 's2', rollRequestId }, socket);
      status = socket.last();
      expect(status).toMatchObject({ status: 'pending', responded: 1 });
      const hero = status.responses.find((r: any) => r.targetId === 'Actor.actor-1');
      expect(hero).toMatchObject({
        targetName: 'Hero',
        responded: true,
        respondedBy: 'PlayerOne',
        respondedById: 'player-id',
        respondedAt: 12345,
        value: { total: 17, formula: '1d20+2' },
      });

      // The GM rolls for the second character, which answers the request.
      handleInteractiveCardReply({
        author: { id: 'gm-id' },
        flags: {
          'foundry-rest-api': {
            rollRequestResult: { requestId: rollRequestId, actorUuid: 'Actor.actor-2', userName: 'GameMaster' },
          },
        },
        rolls: [{ total: 4, formula: '1d20+2' }],
        timestamp: 12350,
      });

      await statusHandler()({ requestId: 's3', rollRequestId }, socket);
      expect(socket.last()).toMatchObject({ status: 'answered', responded: 2 });
      expect(socket.last().responses.find((r: any) => r.targetId === 'Actor.actor-2')).toMatchObject({ respondedById: 'gm-id' });
    });

    test('ignores unrelated messages and unknown request ids', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      handleInteractiveCardReply({ flags: {}, rolls: [] });
      handleInteractiveCardReply({
        flags: { 'foundry-rest-api': { rollRequestResult: { requestId: 'rollreq_other', actorUuid: 'Actor.actor-1' } } },
        rolls: [{ total: 1 }],
      });

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      expect(socket.last().responded).toBe(0);
    });

    test('errors for unknown roll request id', async () => {
      const socket = makeSocket();
      await statusHandler()({ requestId: 's1', rollRequestId: 'rollreq_missing' }, socket);
      expect(socket.last().error).toMatch(/Roll request not found/);
    });

    test('ignores a forged result whose author is not the claimed user', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      // A non-GM stamps their own author but claims to be someone else.
      handleInteractiveCardReply(heroResultMessage(msg.id, { userId: 'gm-id', userName: 'GameMaster' }));

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      expect(socket.last().responded).toBe(0);
    });

    // The clicking client writes the reply flag, so actorUuid, userId and userName
    // are all attacker-controlled. Only the message author is not.
    test('a player cannot roll for a character they do not own', async () => {
      const socket = makeSocket();
      const warden = makeActor({
        id: 'actor-3',
        uuid: 'Actor.actor-3',
        name: 'Warden',
        testUserPermission: permFor({ 'gm-id': 3 }),
      });
      setActors([warden]);
      await requestHandler()({ requestId: 'req-x', characters: ['actor-3'], formula: '1d20' }, socket);
      const rollRequestId = socket.last().id;

      handleInteractiveCardReply({
        author: { id: 'player-id' },
        flags: {
          'foundry-rest-api': {
            rollRequestResult: {
              requestId: rollRequestId,
              actorUuid: 'Actor.actor-3',
              userId: 'player-id',
              userName: 'PlayerOne',
            },
          },
        },
        rolls: [{ total: 20, formula: '1d20' }],
        timestamp: 1,
      });

      await statusHandler()({ requestId: 's1', rollRequestId }, socket);
      expect(socket.last().responded).toBe(0);
    });

    test('the recorded responder is the message author, not the claimed name', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      handleInteractiveCardReply(heroResultMessage(msg.id, { userName: 'Impostor' }));

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      const hero = socket.last().responses.find((r: any) => r.targetId === 'Actor.actor-1');
      expect(hero).toMatchObject({ responded: true, respondedBy: 'PlayerOne' });
    });

    test('a result whose author does not resolve is refused', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      handleInteractiveCardReply(heroResultMessage(msg.id));
      // Same message, but the author is not a user of this world.
      const ghost = heroResultMessage(msg.id);
      ghost.author = { id: 'ghost-id' };
      ghost.flags['foundry-rest-api'].rollRequestResult.actorUuid = 'Actor.actor-2';
      handleInteractiveCardReply(ghost);

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      expect(socket.last().responded).toBe(1);
    });

    // Both card kinds share one tracker. A reply must name its own kind, or a
    // prompt answer could close a roll-request target.
    test('a player-prompt answer cannot answer a roll request', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);

      handleInteractiveCardReply({
        author: { id: 'gm-id' },
        flags: {
          'foundry-rest-api': {
            playerPromptResponse: {
              promptId: msg.id,
              userId: 'Actor.actor-1',
              userName: 'GameMaster',
              answer: 'A',
            },
          },
        },
        timestamp: 1,
      });

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      expect(socket.last().responded).toBe(0);
    });

    test('gm-only: claimed non-GM user sees progress but roll values are redacted', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket, { visibility: 'gm-only' });
      handleInteractiveCardReply(heroResultMessage(msg.id));

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id, userId: 'player-id' }, socket);

      const status = socket.last();
      expect(status).toMatchObject({ status: 'pending', responded: 1 });
      const hero = status.responses.find((r: any) => r.targetId === 'Actor.actor-1');
      expect(hero).toMatchObject({ responded: true, value: null, respondedBy: null, respondedById: null });

      // Redaction must not mutate the tracked entry
      const entry = cardTracker.get(msg.id);
      expect(entry.targets[0]).toMatchObject({
        respondedBy: 'PlayerOne',
        value: { total: 17, formula: '1d20+2' },
      });
    });

    test('gm-only: GM user still sees roll values', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket, { visibility: 'gm-only' });
      handleInteractiveCardReply(heroResultMessage(msg.id));

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id, userId: 'gm-id' }, socket);

      const hero = socket.last().responses.find((r: any) => r.targetId === 'Actor.actor-1');
      expect(hero).toMatchObject({ responded: true, respondedBy: 'PlayerOne', value: { total: 17, formula: '1d20+2' } });
    });

    test('public: claimed non-GM user sees roll values', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket);
      handleInteractiveCardReply(heroResultMessage(msg.id));

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id, userId: 'player-id' }, socket);

      const hero = socket.last().responses.find((r: any) => r.targetId === 'Actor.actor-1');
      expect(hero).toMatchObject({ responded: true, value: { total: 17 } });
    });

    test('a request past its deadline reports expired and rejects late results', async () => {
      const socket = makeSocket();
      const msg = await createRequest(socket, { timeoutSeconds: 60 });
      expect(msg.timeoutSeconds).toBe(60);
      const entry = cardTracker.get(msg.id);
      entry.createdAt = Date.now() - 61 * 1000;

      await statusHandler()({ requestId: 's1', rollRequestId: msg.id }, socket);
      expect(socket.last().status).toBe('expired');
      expect(socket.last().expiresAt).toBe(entry.createdAt + 60 * 1000);

      handleInteractiveCardReply(heroResultMessage(msg.id));
      await statusHandler()({ requestId: 's2', rollRequestId: msg.id }, socket);
      expect(socket.last().responded).toBe(0);
    });
  });
});
