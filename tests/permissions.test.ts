import {
  resolveUser,
  hasPermission,
  toLimitedData,
  serializeWithPermission,
  filterByPermission,
  assertWritePermission,
  assertDocumentWriteAllowed,
  assertAttributeWriteAllowed,
  lacksScope,
  assertGM,
  assertUserCan,
  resolveRequestUser,
  isPrivilegedDocument,
  privilegedWriteScope,
  isGMSocketSender,
  isPackVisible
} from '../src/ts/utils/permissions';

jest.mock('../src/ts/utils/serialization', () => ({
  deepSerializeEntity: jest.fn((entity: any) => ({
    ...entity,
    _serialized: true
  }))
}));

const mockUsers = [
  { id: 'gm-id-123', name: 'GameMaster', isGM: true, can: jest.fn().mockReturnValue(true) },
  { id: 'player-id-456', name: 'PlayerOne', isGM: false, can: jest.fn().mockImplementation((perm: string) => perm === 'FILES_BROWSE') },
  { id: 'player-id-789', name: 'PlayerTwo', isGM: false, can: jest.fn().mockReturnValue(false) }
];

const settingsGet = jest.fn().mockReturnValue(true);

(global as any).game = {
  users: {
    get: jest.fn((id: string) => mockUsers.find(u => u.id === id) || undefined),
    find: jest.fn((fn: (u: any) => boolean) => mockUsers.find(fn) || undefined)
  },
  settings: { get: settingsGet }
};

describe('permissions utilities', () => {
  describe('resolveUser', () => {
    test('resolves by id', () => {
      const user = resolveUser('gm-id-123');
      expect(user).toBeTruthy();
      expect(user!.name).toBe('GameMaster');
    });

    test('falls back to name lookup (case-insensitive)', () => {
      const user = resolveUser('playerone');
      expect(user).toBeTruthy();
      expect(user!.id).toBe('player-id-456');
    });

    test('returns null for an unknown user', () => {
      const user = resolveUser('nonexistent');
      expect(user).toBeNull();
    });

    test('returns null for an empty string', () => {
      const user = resolveUser('');
      expect(user).toBeNull();
    });
  });

  describe('hasPermission', () => {
    const mockDoc = {
      testUserPermission: jest.fn()
    };

    beforeEach(() => {
      mockDoc.testUserPermission.mockReset();
    });

    test('returns true when the user has the permission', () => {
      mockDoc.testUserPermission.mockReturnValue(true);
      expect(hasPermission(mockDoc, mockUsers[0] as any, 'OBSERVER')).toBe(true);
      expect(mockDoc.testUserPermission).toHaveBeenCalledWith(mockUsers[0], 2);
    });

    test('returns false when the user lacks the permission', () => {
      mockDoc.testUserPermission.mockReturnValue(false);
      expect(hasPermission(mockDoc, mockUsers[1] as any, 'OWNER')).toBe(false);
      expect(mockDoc.testUserPermission).toHaveBeenCalledWith(mockUsers[1], 3);
    });

    test('checks LIMITED as level 1', () => {
      mockDoc.testUserPermission.mockReturnValue(true);
      hasPermission(mockDoc, mockUsers[0] as any, 'LIMITED');
      expect(mockDoc.testUserPermission).toHaveBeenCalledWith(mockUsers[0], 1);
    });

    test('returns false for a null document', () => {
      expect(hasPermission(null, mockUsers[0] as any, 'OBSERVER')).toBe(false);
    });

    test('returns false for a null user', () => {
      expect(hasPermission(mockDoc, null as any, 'OBSERVER')).toBe(false);
    });

    test('returns false when testUserPermission throws', () => {
      mockDoc.testUserPermission.mockImplementation(() => { throw new Error('fail'); });
      expect(hasPermission(mockDoc, mockUsers[0] as any, 'OBSERVER')).toBe(false);
    });
  });

  describe('toLimitedData', () => {
    test('returns the identity fields only', () => {
      const doc = { uuid: 'Actor.abc', name: 'Test', documentName: 'Actor', img: 'test.png', system: { hp: 10 } };
      const result = toLimitedData(doc);
      expect(result).toEqual({
        uuid: 'Actor.abc',
        name: 'Test',
        type: 'Actor',
        img: 'test.png'
      });
    });

    test('falls back to the type field when documentName is missing', () => {
      const doc = { uuid: 'Item.abc', name: 'Sword', type: 'weapon', img: null };
      const result = toLimitedData(doc);
      expect(result).toEqual({
        uuid: 'Item.abc',
        name: 'Sword',
        type: 'weapon',
        img: null
      });
    });
  });

  describe('serializeWithPermission', () => {
    const makeDoc = (observerPerm: boolean, limitedPerm: boolean) => ({
      uuid: 'Actor.test',
      name: 'TestDoc',
      documentName: 'Actor',
      img: 'test.png',
      testUserPermission: jest.fn((_user: any, level: number) => {
        if (level <= 1) return limitedPerm;
        if (level <= 2) return observerPerm;
        return false;
      })
    });

    test('returns the full serialization at OBSERVER or above', () => {
      const doc = makeDoc(true, true);
      const result = serializeWithPermission(doc, mockUsers[0] as any);
      expect(result).toHaveProperty('_serialized', true);
    });

    test('returns limited data at LIMITED', () => {
      const doc = makeDoc(false, true);
      const result = serializeWithPermission(doc, mockUsers[1] as any);
      expect(result).toEqual({
        uuid: 'Actor.test',
        name: 'TestDoc',
        type: 'Actor',
        img: 'test.png'
      });
    });

    test('returns null at NONE', () => {
      const doc = makeDoc(false, false);
      const result = serializeWithPermission(doc, mockUsers[2] as any);
      expect(result).toBeNull();
    });
  });

  describe('filterByPermission', () => {
    test('filters out documents with no permission', () => {
      const docs = [
        { uuid: 'a', name: 'A', documentName: 'Actor', img: null, testUserPermission: jest.fn().mockReturnValue(true) },
        { uuid: 'b', name: 'B', documentName: 'Actor', img: null, testUserPermission: jest.fn().mockReturnValue(false) },
        { uuid: 'c', name: 'C', documentName: 'Actor', img: null, testUserPermission: jest.fn().mockReturnValue(true) }
      ];

      const result = filterByPermission(docs, mockUsers[0] as any);
      expect(result.length).toBe(2);
    });
  });

  describe('assertWritePermission', () => {
    test('does not throw when the user has OWNER permission', () => {
      const doc = { name: 'Test', testUserPermission: jest.fn().mockReturnValue(true) };
      expect(() => assertWritePermission(doc, mockUsers[0] as any, 'update')).not.toThrow();
    });

    test('throws when the user lacks OWNER permission', () => {
      // The user cannot see the document, thus the text has the uuid and not the name.
      const doc = { name: 'Test', uuid: 'Actor.t1', testUserPermission: jest.fn().mockReturnValue(false) };
      expect(() => assertWritePermission(doc, mockUsers[1] as any, 'update'))
        .toThrow("User 'PlayerOne' does not have permission to update 'Actor.t1'");
    });

    // Foundry gives a player OWNER on their own User document, so OWNER alone
    // must not open a write that can raise a role or set a password.
    test('throws for a non-GM on a User document the user owns', () => {
      const doc = {
        documentName: 'User',
        name: 'PlayerOne',
        testUserPermission: jest.fn().mockReturnValue(true),
      };
      expect(() => assertWritePermission(doc, mockUsers[1] as any, 'patch'))
        .toThrow("User 'PlayerOne' must be a GM to patch User documents");
    });

    test('throws for a non-GM on a Setting document', () => {
      const doc = {
        documentName: 'Setting',
        name: 'core.time',
        testUserPermission: jest.fn().mockReturnValue(true),
      };
      expect(() => assertWritePermission(doc, mockUsers[1] as any, 'patch'))
        .toThrow(/must be a GM/);
    });

    test('a GM still writes a User document', () => {
      const doc = {
        documentName: 'User',
        name: 'PlayerOne',
        testUserPermission: jest.fn().mockReturnValue(true),
      };
      expect(() => assertWritePermission(doc, mockUsers[0] as any, 'patch')).not.toThrow();
    });
  });

  describe('privileged documents', () => {
    test('User and Setting are privileged, an Actor is not', () => {
      expect(isPrivilegedDocument({ documentName: 'User' })).toBe(true);
      expect(isPrivilegedDocument({ documentName: 'Setting' })).toBe(true);
      expect(isPrivilegedDocument({ documentName: 'Actor' })).toBe(false);
      expect(isPrivilegedDocument(null)).toBe(false);
    });

    test('an unclaimed request needs the scope of the document class', () => {
      expect(privilegedWriteScope({ documentName: 'User' })).toBe('user:write');
      expect(privilegedWriteScope({ documentName: 'Setting' })).toBe('world:control');
      expect(privilegedWriteScope({ documentName: 'Actor' })).toBeNull();
    });
  });

  describe('assertDocumentWriteAllowed', () => {
    beforeEach(() => settingsGet.mockReturnValue(true));

    test('the privileged-document scope rule applies with no claimed user', () => {
      expect(() => assertDocumentWriteAllowed({ documentName: 'User' }, { _scopes: ['entity:write'] }, 'increase'))
        .toThrow(/user:write scope is required to increase an attribute on User documents/);
      expect(() => assertDocumentWriteAllowed({ documentName: 'Setting' }, { _scopes: ['entity:write'] }, 'decrease'))
        .toThrow(/world:control scope is required/);
    });

    test('the right scope or an ordinary document passes, an absent list does not', () => {
      expect(() => assertDocumentWriteAllowed({ documentName: 'User' }, { _scopes: ['user:write'] }, 'update')).not.toThrow();
      expect(() => assertDocumentWriteAllowed({ documentName: 'User' }, {}, 'update')).toThrow(/user:write scope is required/);
      expect(() => assertDocumentWriteAllowed({ documentName: 'Actor' }, { _scopes: [] }, 'delete')).not.toThrow();
    });

    test('the Macro gate covers the setting and the scope', () => {
      settingsGet.mockReturnValue(false);
      expect(() => assertDocumentWriteAllowed({ documentName: 'Macro' }, {}, 'create'))
        .toThrow(/Macro creation is disabled/);

      settingsGet.mockReturnValue(true);
      expect(() => assertDocumentWriteAllowed({ documentName: 'Macro' }, { _scopes: ['entity:write'] }, 'patch'))
        .toThrow(/macro:write scope is required to update macros/);
      expect(() => assertDocumentWriteAllowed({ documentName: 'Macro' }, { _scopes: ['macro:write'] }, 'patch'))
        .not.toThrow();
    });
  });

  describe('assertAttributeWriteAllowed', () => {
    test('refuses a privilege-bearing path of a User', () => {
      for (const path of ['role', 'permissions.ACTOR_CREATE', 'password', 'passwordSalt', 'flags.x.role']) {
        expect(() => assertAttributeWriteAllowed({ documentName: 'User' }, path, 'increase'))
          .toThrow(/carries privilege/);
      }
    });

    test('refuses the top-level ownership on each document class', () => {
      for (const documentName of ['Actor', 'User', 'JournalEntry']) {
        for (const path of ['ownership', 'ownership.default', 'ownership.player-id-456']) {
          expect(() => assertAttributeWriteAllowed({ documentName }, path, 'increase'))
            .toThrow(/carries privilege/);
        }
      }
    });

    test('allows a system path with a user word or a nested ownership on a class that is not User', () => {
      for (const path of [
        'system.details.role.value', 'system.permissions.level', 'system.password', 'flags.x.passwordSalt',
        'role', 'system.ownership.share',
      ]) {
        expect(() => assertAttributeWriteAllowed({ documentName: 'Actor' }, path, 'decrease')).not.toThrow();
      }
      expect(() => assertAttributeWriteAllowed({ documentName: 'User' }, 'flags.x.ownership', 'increase'))
        .not.toThrow();
    });

    test('refuses a Setting value and allows an ordinary path', () => {
      expect(() => assertAttributeWriteAllowed({ documentName: 'Setting' }, 'value', 'decrease'))
        .toThrow(/cannot change a Setting value/);
      expect(() => assertAttributeWriteAllowed({ documentName: 'Actor' }, 'system.attributes.hp.value', 'increase'))
        .not.toThrow();
    });
  });

  describe('lacksScope', () => {
    test('fails closed: only an explicit list grants a scope', () => {
      expect(lacksScope(undefined, 'user:write')).toBe(true);
      expect(lacksScope(null as any, 'user:write')).toBe(true);
      expect(lacksScope('user:write' as any, 'user:write')).toBe(true);
      expect(lacksScope(['entity:write'], 'user:write')).toBe(true);
      expect(lacksScope(['user:write'], 'user:write')).toBe(false);
    });
  });

  describe('isGMSocketSender', () => {
    test('accepts a GM id stamped by the server', () => {
      expect(isGMSocketSender('gm-id-123')).toBe(true);
    });

    test('refuses a player id, an unknown id, and a missing id', () => {
      expect(isGMSocketSender('player-id-456')).toBe(false);
      expect(isGMSocketSender('no-such-user')).toBe(false);
      expect(isGMSocketSender(undefined)).toBe(false);
      expect(isGMSocketSender('')).toBe(false);
      expect(isGMSocketSender({ id: 'gm-id-123' })).toBe(false);
    });
  });

  describe('assertGM', () => {
    test('does not throw for a GM', () => {
      expect(() => assertGM(mockUsers[0] as any, 'execute JS')).not.toThrow();
    });

    test('throws for a non-GM', () => {
      expect(() => assertGM(mockUsers[1] as any, 'execute JS'))
        .toThrow("User 'PlayerOne' must be a GM to execute JS");
    });
  });

  describe('assertUserCan', () => {
    test('does not throw when the user has the permission', () => {
      expect(() => assertUserCan(mockUsers[1] as any, 'FILES_BROWSE', 'browse files')).not.toThrow();
    });

    test('throws when the user lacks the permission', () => {
      expect(() => assertUserCan(mockUsers[2] as any, 'FILES_BROWSE', 'browse files'))
        .toThrow("User 'PlayerTwo' needs the 'FILES_BROWSE' permission to browse files");
    });
  });

  describe('resolveRequestUser', () => {
    test('returns a null user when the data has no userId', () => {
      const result = resolveRequestUser({}, null, 'test-result');
      expect(result.user).toBeNull();
      expect(result.shouldReturn).toBe(false);
    });

    test('returns the user for a known userId', () => {
      const result = resolveRequestUser({ userId: 'gm-id-123' }, null, 'test-result');
      expect(result.user).toBeTruthy();
      expect(result.user!.name).toBe('GameMaster');
      expect(result.shouldReturn).toBe(false);
    });

    test('sends an error and sets shouldReturn for an unknown userId', () => {
      const mockSend = jest.fn();
      const socketManager = { send: mockSend };
      const result = resolveRequestUser(
        { userId: 'nonexistent', requestId: 'req-1' },
        socketManager,
        'test-result'
      );
      expect(result.user).toBeNull();
      expect(result.shouldReturn).toBe(true);
      expect(mockSend).toHaveBeenCalledWith({
        type: 'test-result',
        requestId: 'req-1',
        error: 'User not found: nonexistent',
        data: null
      });
    });
  });
});

describe('a refusal text does not name a document that the user cannot see', () => {
  const player = mockUsers[1] as any;
  const strahd = (level: number) => ({
    documentName: 'Actor',
    name: 'Strahd',
    uuid: 'Actor.s1',
    testUserPermission: jest.fn((_user: any, needed: number) => level >= needed),
  });

  test('a user with no permission gets the uuid', () => {
    expect(() => assertWritePermission(strahd(0), player, 'update'))
      .toThrow("User 'PlayerOne' does not have permission to update 'Actor.s1'");
  });

  test('a user with LIMITED permission gets the name', () => {
    expect(() => assertWritePermission(strahd(1), player, 'update'))
      .toThrow("User 'PlayerOne' does not have permission to update 'Strahd'");
  });
});

describe('isPackVisible', () => {
  const gm = mockUsers[0] as any;
  const player = mockUsers[1] as any;

  test('a GM and a request with no user see each pack', () => {
    expect(isPackVisible({}, gm)).toBe(true);
    expect(isPackVisible({}, null)).toBe(true);
  });

  test('a player needs OBSERVER on the pack', () => {
    expect(isPackVisible({ getUserLevel: () => 2 }, player)).toBe(true);
    expect(isPackVisible({ getUserLevel: () => 1 }, player)).toBe(false);
  });

  test('the visible flag, which is the answer for the GM, is no fallback for a player', () => {
    const broken = () => { throw new Error('no level'); };
    expect(isPackVisible({ getUserLevel: broken, visible: true }, player)).toBe(false);
    expect(isPackVisible({ visible: true }, player)).toBe(false);
  });

  test('a player does not get a pack that gives no answer', () => {
    const broken = () => { throw new Error('no level'); };
    expect(isPackVisible({ getUserLevel: broken }, player)).toBe(false);
    expect(isPackVisible({}, player)).toBe(false);
  });
});
