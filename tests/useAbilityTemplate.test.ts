/**
 * The four use-* dnd5e actions never enter the interactive template placement of
 * dnd5e, which resolves only on a canvas click. A caller that sends
 * `placeTemplate` with scene coordinates gets the MeasuredTemplate straight on
 * the scene instead. A caller that omits it keeps the suppressed behavior.
 * dnd5e 4 and later builds the template from the activity, dnd5e 3.x from the
 * item, thus the system version selects the factory.
 */
import { loggerMock } from './helpers/foundry';

jest.mock('../src/ts/utils/logger', () => loggerMock());

function setupGlobals() {
  (global as any).Hooks = {
    once: jest.fn((event: string, cb: any) => (event === 'init' || event === 'ready' ? cb() : 1)),
    on: jest.fn(() => 2),
    off: jest.fn(),
    callAll: jest.fn(),
  };
  (global as any).game = {
    system: { id: 'dnd5e', version: '5.0.0' },
    version: '13.345',
    user: { id: 'gm', targets: { forEach: jest.fn() } },
    scenes: { active: null },
    modules: { get: jest.fn(() => undefined) },
  };
  (global as any).ui = { notifications: { info: jest.fn(), warn: jest.fn(), error: jest.fn() } };
  (global as any).canvas = { tokens: null, scene: null };
  (global as any).CONFIG = { DND5E: { skills: {}, tools: {}, areaTargetTypes: {} } };
  (global as any).ChatMessage = { getSpeaker: jest.fn(() => ({ alias: 'Hero' })) };
  (global as any).fromUuid = jest.fn();
  (global as any).dnd5e = { canvas: {} };
}
setupGlobals();

/* eslint-disable @typescript-eslint/no-var-requires */
const { router: dnd5eRouter } = require('../src/ts/network/routers/dnd5e');
/* eslint-enable @typescript-eslint/no-var-requires */

function getHandler(actionType: string) {
  const route = dnd5eRouter.routes.find((r: any) => r.actionType === actionType);
  if (!route) throw new Error(`Route not registered: ${actionType}`);
  return route.handler;
}

/** A scene whose createEmbeddedDocuments hands back saved-looking documents. */
function makeScene() {
  return {
    id: 's1',
    createEmbeddedDocuments: jest.fn(async (_className: string, dataArray: any[]) =>
      dataArray.map((d, i) => ({ ...d, id: `tpl${i}`, uuid: `Scene.s1.MeasuredTemplate.tpl${i}` }))
    ),
  };
}

/** Stand-in for dnd5e.canvas.AbilityTemplate. It merges the options the way dnd5e does. */
function installTemplateClass({ count = 1, shape = 'circle' } = {}) {
  const base = { t: shape, x: 0, y: 0, direction: 0, distance: 20, _id: null, flags: { dnd5e: {} } };
  const build = (options: any) =>
    Array.from({ length: count }, () => ({
      document: { toObject: () => ({ ...base, ...options }) },
    }));
  const templateClass = {
    fromActivity: jest.fn((_activity: any, options: any) => build(options)),
    fromItem: jest.fn((_item: any, options: any) => build(options)[0]),
  };
  (global as any).dnd5e.canvas.AbilityTemplate = templateClass;
  return templateClass;
}

function makeAbility(activity: any | null, system: any = {}) {
  return {
    name: 'Fireball',
    use: jest.fn(async () => ({})),
    system: { activities: activity ? new Map([['a1', activity]]) : new Map(), ...system },
  };
}
const makeAoeActivity = () => ({
  type: 'utility',
  target: { template: { type: 'sphere', size: 20, count: 1 } },
  use: jest.fn(async () => ({})),
});

async function runUse(ability: any, data: Record<string, any>, actionType = 'use-ability') {
  const actor = { name: 'Hero', uuid: 'Actor.hero', documentName: 'Actor' };
  ability.parent = actor;
  (global as any).fromUuid = jest.fn(async (uuid: string) =>
    uuid === 'Actor.hero' ? actor : uuid === 'Item.thing' ? ability : null
  );
  const send = jest.fn();
  await getHandler(actionType)(
    // The relay stamps _scopes on every request. A test of the scope rule
    // itself passes its own list.
    { actorUuid: 'Actor.hero', abilityUuid: 'Item.thing', requestId: 'r1', _scopes: ['dnd5e:write', 'canvas:write'], ...data },
    { socketManager: { send } }
  );
  return (send as jest.Mock).mock.calls[0][0];
}

let scene: any;

beforeEach(() => {
  jest.clearAllMocks();
  (global as any).game.version = '13.345';
  (global as any).game.system.version = '5.0.0';
  (global as any).CONFIG.DND5E = {
    skills: {},
    tools: {},
    areaTargetTypes: { sphere: { template: 'circle' }, cone: { template: 'cone' } },
  };
  scene = makeScene();
  (global as any).canvas = { tokens: null, scene };
  (global as any).game.scenes = { active: scene };
  (global as any).dnd5e = { canvas: {} };
});

describe('use-* measured template — placement with explicit coordinates', () => {
  test('creates the template on the scene and returns its uuid', async () => {
    const templateClass = installTemplateClass();
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1500, y: 900 } });

    expect(result.error).toBeUndefined();
    expect(templateClass.fromActivity).toHaveBeenCalledWith(activity, expect.objectContaining({ x: 1500, y: 900 }));
    expect(scene.createEmbeddedDocuments).toHaveBeenCalledWith(
      'MeasuredTemplate',
      [expect.objectContaining({ t: 'circle', x: 1500, y: 900 })]
    );
    expect(result.data.templates).toEqual([
      expect.objectContaining({ uuid: 'Scene.s1.MeasuredTemplate.tpl0', id: 'tpl0', x: 1500, y: 900 }),
    ]);
  });

  test('the use itself still opts out of interactive placement', async () => {
    installTemplateClass();
    const activity = makeAoeActivity();
    await runUse(makeAbility(activity), { placeTemplate: { x: 10, y: 20 } });

    expect(activity.use).toHaveBeenCalledWith(
      expect.objectContaining({ create: { measuredTemplate: false } }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
  });

  test('direction and angle reach the created document', async () => {
    installTemplateClass({ shape: 'cone' });
    const activity = makeAoeActivity();
    activity.target.template.type = 'cone';
    await runUse(makeAbility(activity), { placeTemplate: { x: 100, y: 200, direction: 270, angle: 90 } });

    const [, dataArray] = scene.createEmbeddedDocuments.mock.calls[0];
    expect(dataArray[0]).toEqual(expect.objectContaining({ direction: 270, angle: 90 }));
  });

  test('the caller fields win over the shape rules dnd5e applies after the merge', async () => {
    // dnd5e overwrites angle for a cone and direction for a grid-aligned cube.
    const templateClass = installTemplateClass({ shape: 'cone' });
    templateClass.fromActivity.mockImplementation(() => [
      { document: { toObject: () => ({ t: 'cone', x: 0, y: 0, direction: 45, angle: 53.13, distance: 15 }) } },
    ]);
    const activity = makeAoeActivity();
    activity.target.template.type = 'cone';
    await runUse(makeAbility(activity), { placeTemplate: { x: 5, y: 6, direction: 180, angle: 60 } });

    const [, dataArray] = scene.createEmbeddedDocuments.mock.calls[0];
    expect(dataArray[0]).toEqual(expect.objectContaining({ x: 5, y: 6, direction: 180, angle: 60 }));
  });

  test('a multi-template activity returns every created template', async () => {
    installTemplateClass({ count: 2 });
    const result = await runUse(makeAbility(makeAoeActivity()), { placeTemplate: { x: 0, y: 0 } });

    expect(result.data.templates.map((t: any) => t.id)).toEqual(['tpl0', 'tpl1']);
  });

  test.each(['use-feature', 'use-spell', 'use-item'])('%s takes the same parameter', async (actionType) => {
    const templateClass = installTemplateClass();
    const result = await runUse(makeAbility(makeAoeActivity()), { placeTemplate: { x: 7, y: 8 } }, actionType);

    expect(templateClass.fromActivity).toHaveBeenCalled();
    expect(result.data.templates[0].uuid).toBe('Scene.s1.MeasuredTemplate.tpl0');
  });
});

describe('use-* measured template — omitted', () => {
  test('nothing is placed and the use still opts out', async () => {
    const templateClass = installTemplateClass();
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), {});

    expect(templateClass.fromActivity).not.toHaveBeenCalled();
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(result.data.templates).toBeUndefined();
    expect(activity.use).toHaveBeenCalledWith(
      expect.objectContaining({ create: { measuredTemplate: false } }),
      expect.objectContaining({ configure: false }),
      expect.anything()
    );
  });
});

describe('use-* measured template — version branch', () => {
  test('dnd5e 3.x builds from the item, not from an activity', async () => {
    (global as any).game.version = '12.331';
    (global as any).game.system.version = '3.3.1';
    const templateClass = installTemplateClass();
    const ability = makeAbility(null, { target: { type: 'cone', value: 15 } });
    const result = await runUse(ability, { placeTemplate: { x: 300, y: 400, direction: 90 } });

    expect(result.error).toBeUndefined();
    expect(templateClass.fromItem).toHaveBeenCalledWith(ability, expect.objectContaining({ x: 300, y: 400 }));
    expect(templateClass.fromActivity).not.toHaveBeenCalled();
    expect(result.data.templates[0].id).toBe('tpl0');
    expect(ability.use).toHaveBeenCalledWith(
      expect.objectContaining({ createMeasuredTemplate: false }),
      expect.objectContaining({ configure: false, configureDialog: false })
    );
  });

  test('dnd5e 3.x with no area target is refused', async () => {
    (global as any).game.version = '12.331';
    (global as any).game.system.version = '3.3.1';
    installTemplateClass();
    const ability = makeAbility(null, { target: {} });
    const result = await runUse(ability, { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toMatch(/defines no template area/);
    expect(ability.use).not.toHaveBeenCalled();
  });

  test('dnd5e 4+ builds from the activity', async () => {
    (global as any).game.system.version = '4.3.8';
    const templateClass = installTemplateClass();
    await runUse(makeAbility(makeAoeActivity()), { placeTemplate: { x: 11, y: 12 } });

    expect(templateClass.fromActivity).toHaveBeenCalled();
    expect(templateClass.fromItem).not.toHaveBeenCalled();
  });
});

describe('use-* measured template — refused before anything is consumed', () => {
  test('an ability with no template definition', async () => {
    installTemplateClass();
    const activity = { type: 'utility', target: {}, use: jest.fn(async () => ({})) };
    const ability = makeAbility(activity);
    const result = await runUse(ability, { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toBe("Cannot place a measured template: 'Fireball' defines no template area");
    expect(activity.use).not.toHaveBeenCalled();
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('a template shape the game does not define', async () => {
    installTemplateClass();
    const activity = makeAoeActivity();
    activity.target.template.type = 'wall';
    const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toMatch(/defines no template area/);
    expect(activity.use).not.toHaveBeenCalled();
  });

  test('no active scene', async () => {
    installTemplateClass();
    (global as any).canvas = { tokens: null, scene: null };
    (global as any).game.scenes = { active: null };
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toBe('Cannot place a measured template: there is no active scene');
    expect(activity.use).not.toHaveBeenCalled();
  });

  test('a GM client that shows a different scene, or no scene', async () => {
    installTemplateClass();
    const other = makeScene();
    other.id = 's2';
    for (const shown of [other, null]) {
      (global as any).canvas = { tokens: null, scene: shown };
      const activity = makeAoeActivity();
      const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1, y: 2 } });

      expect(result.error).toBe('Cannot place a measured template: the GM client does not show the active scene');
      expect(activity.use).not.toHaveBeenCalled();
    }
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
    expect(other.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('coordinates that are missing or not numbers', async () => {
    installTemplateClass();
    const missing = await runUse(makeAbility(makeAoeActivity()), { placeTemplate: { x: 10 } });
    expect(missing.error).toBe('placeTemplate must contain numeric x and y scene coordinates');

    const wrongType = await runUse(makeAbility(makeAoeActivity()), { placeTemplate: { x: 'left', y: 2 } });
    expect(wrongType.error).toBe('placeTemplate.x must be a number');

    const notAnObject = await runUse(makeAbility(makeAoeActivity()), { placeTemplate: 'here' });
    expect(notAnObject.error).toBe('placeTemplate must be an object that contains x and y');
  });

  test('a dnd5e build with no template factory', async () => {
    (global as any).dnd5e = { canvas: {} };
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toBe('Cannot place a measured template: dnd5e 5.0.0 gives no template factory');
    expect(activity.use).not.toHaveBeenCalled();
  });

  test('an ability with no activity', async () => {
    installTemplateClass();
    const ability = makeAbility(null);
    const result = await runUse(ability, { placeTemplate: { x: 1, y: 2 } });

    expect(result.error).toBe("Cannot place a measured template: 'Fireball' has no activity");
    expect(ability.use).not.toHaveBeenCalled();
  });
});

describe('use-* measured template — canvas:write', () => {
  /**
   * A MeasuredTemplate is a canvas document. placeTemplate thus needs canvas:write
   * on top of dnd5e:write. The relay holds the same rule, and this check catches a
   * path that reaches the module around it.
   */
  test('a key with dnd5e:write alone cannot place a template', async () => {
    installTemplateClass();
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), {
      placeTemplate: { x: 100, y: 200 },
      _scopes: ['dnd5e:write'],
    });

    expect(result.error).toBe(
      'Cannot place a measured template: placeTemplate needs the canvas:write scope in addition to dnd5e:write'
    );
    expect(activity.use).not.toHaveBeenCalled();
    expect(scene.createEmbeddedDocuments).not.toHaveBeenCalled();
  });

  test('a key with both scopes places the template', async () => {
    installTemplateClass();
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), {
      placeTemplate: { x: 100, y: 200 },
      _scopes: ['dnd5e:write', 'canvas:write'],
    });

    expect(result.error).toBeUndefined();
    expect(activity.use).toHaveBeenCalled();
    expect(result.data.templates[0].uuid).toBe('Scene.s1.MeasuredTemplate.tpl0');
  });

  test('the same key uses the ability without the parameter', async () => {
    installTemplateClass();
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), { _scopes: ['dnd5e:write'] });

    expect(result.error).toBeUndefined();
    expect(activity.use).toHaveBeenCalled();
    expect(result.data.templates).toBeUndefined();
  });
});

describe('use-* measured template — the factory refuses after the use', () => {
  test('a hook that vetoes the template reports it without hiding the use', async () => {
    const templateClass = installTemplateClass();
    templateClass.fromActivity.mockReturnValue(null as any);
    const activity = makeAoeActivity();
    const result = await runUse(makeAbility(activity), { placeTemplate: { x: 1, y: 2 } });

    expect(activity.use).toHaveBeenCalled();
    expect(result.error).toBe("The use completed, but dnd5e built no measured template for 'Fireball'");
  });
});
