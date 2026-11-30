import type { NeonQueryFunction } from '@neondatabase/serverless';
import { describe, expect, it, vi } from 'vitest';
import { HomeBridge } from '../src/home_bridge.js';

const id = 'b63195a7-64ff-4a35-8d93-53c00b5a17ae';
const environment = {
  SAOIRSE_HOME_BRIDGE_TOKEN: 'A'.repeat(48),
  SAOIRSE_HOME_ASSISTANT_DEVICES: JSON.stringify([{ id: 'light.bulb', name: 'Desk bulb' }]),
};
const command = { action: 'on', id: 'light.bulb' };
const handoffKey = 'saoirse:home-bridge:handoff';

function setup() {
  const query = vi.fn<(strings: TemplateStringsArray, ...params: unknown[]) => Promise<Record<string, unknown>[]>>();
  const cache = { get: vi.fn(async (_key: string): Promise<number | undefined> => undefined), set: vi.fn(async () => {}) };
  const bridge = HomeBridge.fromEnvironment(query as unknown as NeonQueryFunction<false, false>, environment, cache)!;
  return { query, bridge, cache };
}

describe('home bridge handoff with an existing worker', () => {
  it('claims a follow-up in the same poll when the worker has just reported a result', async () => {
    const { query, cache, bridge } = setup();
    const job = { id, command, expiresAt: Date.now() + 13_000 };
    query.mockResolvedValueOnce([]).mockResolvedValueOnce([job]);
    cache.get.mockImplementation(async key => key === handoffKey ? 1 : undefined);

    await expect(bridge.claim()).resolves.toEqual(job);
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1][0].join('')).toContain("state = 'queued'");
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('ends a waiting poll without claiming a follow-up after a disconnect', async () => {
    const { query, cache, bridge } = setup();
    const controller = new AbortController();
    query.mockResolvedValue([]);
    cache.get.mockImplementation(async key => {
      if (key === handoffKey) {
        controller.abort();
        return 1;
      }
    });

    await expect(bridge.claim(controller.signal)).resolves.toBeUndefined();
    expect(query).toHaveBeenCalledOnce();
  });

  it('sets the short handoff window only when a result was stored', async () => {
    const { query, cache, bridge } = setup();
    query.mockResolvedValueOnce([{ command }]).mockResolvedValueOnce([{ id }]);
    await bridge.finish({ id, ok: true, states: [{ id: command.id, state: 'on' }] });
    expect(cache.set).toHaveBeenCalledOnce();
    expect(cache.set).toHaveBeenCalledWith(handoffKey, 1, { ttl: 3 });

    query.mockResolvedValueOnce([{ command }]).mockResolvedValueOnce([]);
    await bridge.finish({ id, ok: true, states: [{ id: command.id, state: 'on' }] });
    expect(cache.set).toHaveBeenCalledTimes(1);
  });
});
