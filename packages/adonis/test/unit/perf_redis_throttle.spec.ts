import { afterEach, describe, expect, it, vi } from 'vitest';
import { StoreSource } from '../../src/ruleset_source.js';
import { RedisControlPlaneLink, redisTransport } from '../../src/tenant_transports/redis.js';
import { RemoteSource } from '../../src/topology/remote_source.js';
import { type RedisStreamClient, RedisTransport } from '../../src/transports/redis_transport.js';
import { FakeRedis } from '../fake_brokers.js';

const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check: () => boolean, ms = 2000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await tick(5);
  }
  throw new Error('timed out');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('flags 1.x Redis command reductions', () => {
  it('sweeps XAUTOCLAIM at most once per lease, not on every consume', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
    const calls = { claim: 0, read: 0 };
    const redis = {
      async xadd() {},
      async xgroup() {},
      async xautoclaim() {
        calls.claim++;
        return ['0-0', []];
      },
      async xreadgroup() {
        calls.read++;
        return null;
      },
      async xack() {},
      async xinfo() {
        return [];
      },
      async xpending() {
        return [];
      },
    } as unknown as RedisStreamClient;
    const transport = new RedisTransport(redis, { stream: 'flags:throttle' });

    await transport.consume('s', { batchSize: 10, leaseMs: 60_000, owner: 'o' });
    await transport.consume('s', { batchSize: 10, leaseMs: 60_000, owner: 'o' });
    expect(calls).toEqual({ claim: 1, read: 2 });

    vi.setSystemTime(Date.now() + 60_000);
    await transport.consume('s', { batchSize: 10, leaseMs: 60_000, owner: 'o' });
    expect(calls).toEqual({ claim: 2, read: 3 });

    // Another sink has its own sweep clock.
    await transport.consume('other', { batchSize: 10, leaseMs: 60_000, owner: 'o' });
    expect(calls.claim).toBe(3);
  });

  it('stretches StoreSource polling while LISTEN is active, honoring explicit intervals', async () => {
    vi.useFakeTimers();
    const makeStore = (canListen: boolean) => {
      const version = vi.fn(async () => '1');
      const readRuleset = vi.fn(async () => ({
        schemaVersion: 1 as const,
        version: '1',
        flags: {},
        segments: {},
        layers: {},
      }));
      const listen = vi.fn(async () => async () => {});
      return { store: { version, readRuleset, listen, canListen }, version };
    };

    const notified = makeStore(true);
    const source = new StoreSource(notified.store as never, { environment: 'production' });
    await source.start();
    expect(source.status().mode).toBe('notify');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(notified.version).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(50_000);
    expect(notified.version).toHaveBeenCalledTimes(1);
    await source.stop();

    const polling = makeStore(false);
    const pollingSource = new StoreSource(polling.store as never, { environment: 'production' });
    await pollingSource.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(polling.version).toHaveBeenCalledTimes(2);
    await pollingSource.stop();

    const explicit = makeStore(true);
    const explicitSource = new StoreSource(explicit.store as never, {
      environment: 'production',
      intervalMs: 5000,
    });
    await explicitSource.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(explicit.version).toHaveBeenCalledTimes(2);
    await explicitSource.stop();
  });

  it('skips RemoteSource refresh when a change notification carries the current version', async () => {
    const ruleset = {
      schemaVersion: 1 as const,
      version: '1',
      flags: {},
      segments: {},
      layers: {},
    };
    const fetches: Array<string | undefined> = [];
    let listener: { changed(version?: string): void } | undefined;
    const channel = {
      driver: 'stub',
      async fetch(known: string | undefined) {
        fetches.push(known);
        return known === undefined ? ruleset : null;
      },
      subscribe(l: { changed(version?: string): void }) {
        listener = l;
        return () => {};
      },
    };
    const source = new RemoteSource({ channel, stream: true, intervalMs: 3_600_000 });
    await source.start();
    expect(fetches).toEqual([undefined]);

    listener!.changed('1');
    await tick(10);
    expect(fetches).toEqual([undefined]);

    listener!.changed('2');
    await vi.waitFor(() => expect(fetches).toHaveLength(2));
    await source.stop();
  });

  it('announces the known version so the control-plane does not rewrite and republish unchanged rulesets', async () => {
    const fake = new FakeRedis();
    const prefix = 'flags-perf';
    let current = {
      schemaVersion: 1 as const,
      version: '1',
      flags: {},
      segments: {},
      layers: {},
    };
    const watchers: Array<(ruleset: typeof current) => void> = [];
    const handler = {
      maxMessageBytes: 1024 * 1024,
      async handle(raw: unknown) {
        const message = (typeof raw === 'string' ? JSON.parse(raw) : raw) as {
          kind: string;
          body?: { version?: string };
        };
        if (message.kind === 'ruleset') {
          const known = message.body?.version;
          return {
            status: 'ok',
            message,
            verified: { partition: 'shop' },
            environment: 'production',
            ruleset: known === current.version ? null : current,
          };
        }
        return {
          status: 'ok',
          message,
          verified: { partition: 'shop' },
          environment: 'production',
        };
      },
      async deadLetter() {},
      watchEnvironment(_environment: string, listener: (ruleset: typeof current) => void) {
        watchers.push(listener);
        return () => {};
      },
      async ruleset() {
        return current;
      },
    };
    const ctx = {
      partition: 'shop',
      token: { get: async () => 't' },
      redis: async () => fake,
    };
    const link = new RedisControlPlaneLink(fake, { handler, redis: async () => fake } as never, {
      prefix,
      refreshMs: 30,
    });
    await link.start();
    const channel = await redisTransport({
      client: fake,
      prefix,
      refreshMs: 30,
    }).watch(ctx as never);
    const source = new RemoteSource({ channel, stream: true, intervalMs: 3_600_000 });
    await source.start();
    expect(source.current().version).toBe('1');
    await tick(40);

    const set = vi.spyOn(fake, 'set');
    const publish = vi.spyOn(fake, 'publish');
    const get = vi.spyOn(fake, 'get');
    const xadd = vi.spyOn(fake, 'xadd');
    await until(() => xadd.mock.calls.length >= 2);
    expect(set).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();

    // A real ruleset change still publishes and reaches the tenant.
    current = { ...current, version: '2' };
    for (const watcher of watchers) watcher(current);
    await until(() => source.current().version === '2');

    await source.stop();
    await link.close();
  });
});
