/** The dnd5e system adapter: named resources and filter criteria. */
import { dnd5e } from '../src/ts/systems/dnd5e';

const adapter = new dnd5e();

describe('addResourceOnActor', () => {
  test('an NPC, which has no primary, secondary or tertiary slot, is refused with no write', async () => {
    const update = jest.fn(async () => ({}));
    const npc = { name: 'Lich', system: { resources: { legact: { value: 3, max: 3 }, legres: {}, lair: {} } }, update };

    await expect(adapter.addResourceOnActor(npc, 'Ki', 2))
      .rejects.toThrow("Actor 'Lich' has no named resource slots (dnd5e gives them to characters only)");
    expect(update).not.toHaveBeenCalled();
  });

  test('an actor with no resources object is refused', async () => {
    const update = jest.fn();

    await expect(adapter.addResourceOnActor({ name: 'Cart', system: {}, update }, 'Ki', 2))
      .rejects.toThrow(/has no named resource slots/);
    expect(update).not.toHaveBeenCalled();
  });

  test('a character with empty slots still gets the first free slot', async () => {
    const update = jest.fn(async () => ({}));
    const resources = { primary: { label: '', value: 0, max: 0 }, secondary: { label: '' }, tertiary: { label: '' } };

    const result = await adapter.addResourceOnActor({ name: 'Monk', system: { resources }, update }, 'Ki', 2);

    expect(result).toEqual({ key: 'primary', label: 'Ki', value: 2, max: 2 });
    expect(update).toHaveBeenCalledTimes(1);
  });
});
