import type * as Inference from '../inference/index.js';

/**
 * Every slot answers with `model` (called per slotModel), with the real slot's settings:
 *
 *     vi.mock('../inference/index.js', async (orig) => (await import('../testing/models.js')).mockSlots(await orig(), () => h.model));
 */
export function mockSlots(real: typeof Inference, model: () => unknown, id = 'mock'): typeof Inference {
  return {
    ...real,
    slotModel: (slot) => ({ model: model() as Inference.SlotModel['model'], options: real.slotModel(slot).options, id, servedId: id, fallbackName: null }),
    slotInfo: () => ({ id, name: id, standIns: [] }),
  };
}
