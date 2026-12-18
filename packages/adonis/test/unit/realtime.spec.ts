import { describe, expect, it, vi } from 'vitest';
import {
  bridgeRealtime,
  createRealtimeBroadcaster,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REALTIME_CHANNEL,
  ensureSocketChannel,
  normalizeRealtime,
  type SocketBaseChannel,
  type SocketRouterLike,
} from '../../src/realtime.js';

class FakeBaseChannel {
  $setContext() {}
}

class FakeRouter implements SocketRouterLike {
  channels = new Map<string, { pattern: string; name: string; middlewares?: unknown[] }>();

  register(channel: unknown): void {
    const c = channel as { pattern: string; name: string; middlewares?: unknown[] };
    if (this.channels.has(c.pattern)) throw new Error(`duplicate ${c.pattern}`);
    this.channels.set(c.pattern, c);
  }

  list() {
    return [...this.channels.values()].map((c) => ({
      pattern: c.pattern,
      name: c.name,
      options: undefined,
    }));
  }
}

describe('realtime config normalization', () => {
  it('maps every accepted shape to a transport, channel and interval', () => {
    expect(normalizeRealtime(undefined)).toMatchObject({
      transport: null,
      channel: DEFAULT_REALTIME_CHANNEL,
      intervalMs: DEFAULT_POLL_INTERVAL_MS,
    });
    expect(normalizeRealtime(false).transport).toBeNull();
    expect(normalizeRealtime('poll').transport).toBeNull();
    expect(normalizeRealtime(true).transport).toBe('transmit');
    expect(normalizeRealtime('transmit').transport).toBe('transmit');
    expect(normalizeRealtime('socket').transport).toBe('socket');
    expect(
      normalizeRealtime({
        transport: 'socket',
        channel: 'my/flags',
        intervalMs: 5000,
        middleware: ['auth'],
        socket: { url: 'ws://example.test', path: '/ws' },
      }),
    ).toEqual({
      transport: 'socket',
      channel: 'my/flags',
      intervalMs: 5000,
      middleware: ['auth'],
      socket: { url: 'ws://example.test', path: '/ws' },
    });
    expect(normalizeRealtime({ transport: false }).transport).toBeNull();
    expect(normalizeRealtime({ transport: 'poll' }).transport).toBeNull();
  });
});

describe('realtime broadcasters', () => {
  it('broadcasts through an injected transmit service', async () => {
    const broadcast = vi.fn();
    const broadcaster = await createRealtimeBroadcaster(normalizeRealtime('transmit'), {
      loadTransmit: async () => ({ broadcast }),
    });
    expect(broadcaster).not.toBeNull();
    broadcaster!.publish({ version: '7' });
    expect(broadcast).toHaveBeenCalledWith('flags/ruleset', { version: '7' });
    broadcaster!.publish({ version: '8', environment: 'staging' });
    expect(broadcast).toHaveBeenLastCalledWith('flags/ruleset', {
      version: '8',
      environment: 'staging',
    });
  });

  it('resolves the transmit service from the container when bound', async () => {
    const broadcast = vi.fn();
    const make = vi.fn(async (name: string) => {
      expect(name).toBe('transmit');
      return { broadcast };
    });
    const broadcaster = await createRealtimeBroadcaster(normalizeRealtime('transmit'), {
      container: {
        hasBinding: (name) => name === 'transmit',
        make,
      },
    });
    expect(broadcaster).not.toBeNull();
    broadcaster!.publish({ version: '5' });
    expect(broadcast).toHaveBeenCalledWith('flags/ruleset', { version: '5' });
  });

  it('registers the socket channel once and emits the ruleset event', async () => {
    const router = new FakeRouter();
    const emit = vi.fn();
    const to = vi.fn(() => ({ emit }));
    const socket = { to };
    const loadSocket = async () => ({
      socket,
      router,
      BaseChannel: FakeBaseChannel as unknown as SocketBaseChannel,
    });
    const normalized = normalizeRealtime({
      transport: 'socket',
      channel: 'flags/custom',
      middleware: ['auth'],
    });
    const broadcaster = await createRealtimeBroadcaster(normalized, { loadSocket });
    expect(broadcaster).not.toBeNull();
    expect(router.channels.has('flags/custom')).toBe(true);
    const registered = router.channels.get('flags/custom')!;
    expect(Object.getPrototypeOf(registered)).toBe(FakeBaseChannel);
    expect(registered.middlewares).toEqual(['auth']);

    broadcaster!.publish({ version: '3' });
    expect(to).toHaveBeenCalledWith('flags/custom');
    expect(emit).toHaveBeenCalledWith('ruleset', { version: '3' });

    // A second broadcaster on the same router must not throw a duplicate registration.
    const second = await createRealtimeBroadcaster(normalized, { loadSocket });
    expect(second).not.toBeNull();
    expect(router.list()).toHaveLength(1);
  });

  it('refuses duplicate channel patterns through the helper too', () => {
    const router = new FakeRouter();
    const Base = FakeBaseChannel as unknown as SocketBaseChannel;
    expect(ensureSocketChannel(router, Base, 'flags/ruleset')).toBe(true);
    expect(ensureSocketChannel(router, Base, 'flags/ruleset')).toBe(false);
    expect(router.list()).toHaveLength(1);
  });

  it('warns once and returns null when the selected peer is unavailable', async () => {
    const warn = vi.fn();
    const transmit = await createRealtimeBroadcaster(normalizeRealtime('transmit'), {
      logger: { warn },
      loadTransmit: async () => {
        throw new Error('@adonisjs/transmit is not installed or configured');
      },
    });
    expect(transmit).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[0]).toMatch(/^\[flags\].*transmit.*falling back to polling/);

    const socketWarn = vi.fn();
    const socket = await createRealtimeBroadcaster(normalizeRealtime('socket'), {
      logger: { warn: socketWarn },
    });
    expect(socket).toBeNull();
    expect(socketWarn).toHaveBeenCalledTimes(1);
    expect(socketWarn.mock.calls[0]?.[0]).toMatch(/^\[flags\].*socket.*falling back to polling/);
  });

  it('returns null without warning for polling configs', async () => {
    const warn = vi.fn();
    const broadcaster = await createRealtimeBroadcaster(normalizeRealtime(false), {
      logger: { warn },
    });
    expect(broadcaster).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('bridges source changes into the broadcaster', async () => {
    const broadcast = vi.fn();
    const broadcaster = await createRealtimeBroadcaster(normalizeRealtime('transmit'), {
      loadTransmit: async () => ({ broadcast }),
    });
    let listener: ((ruleset: { version: string }) => void) | undefined;
    const source = {
      onChange(fn: (ruleset: { version: string }) => void) {
        listener = fn;
        return () => {
          listener = undefined;
        };
      },
    };
    const unsubscribe = bridgeRealtime(source, broadcaster!, 'production');
    listener!({ version: '9' });
    expect(broadcast).toHaveBeenCalledWith('flags/ruleset', {
      version: '9',
      environment: 'production',
    });
    unsubscribe();
    expect(listener).toBeUndefined();
  });
});
