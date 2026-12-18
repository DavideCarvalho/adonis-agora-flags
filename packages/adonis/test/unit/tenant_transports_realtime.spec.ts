import { describe, expect, it, vi } from 'vitest';
import { normalizeRealtime } from '../../src/realtime.js';
import { createRealtimeRulesetChannel } from '../../src/tenant_transports/realtime.js';
import type { RulesetChannel, RulesetChannelListener } from '../../src/tenant_transports/types.js';
import { ControlPlaneAddress } from '../../src/topology/url.js';

const fakeBase = (): RulesetChannel => ({
  driver: 'http',
  fetch: vi.fn(async () => null),
});

function controllableStream(signal?: AbortSignal | null) {
  const encoder = new TextEncoder();
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
      signal?.addEventListener('abort', () => {
        try {
          c.error(new DOMException('Aborted', 'AbortError'));
        } catch {
          // closed
        }
      });
    },
  });
  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    send(data: string) {
      controller?.enqueue(encoder.encode(data));
    },
  };
}

function listenerSpies(): {
  listener: RulesetChannelListener;
  changed: ReturnType<typeof vi.fn>;
  connected: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
} {
  const changed = vi.fn();
  const connected = vi.fn();
  const error = vi.fn();
  return { listener: { changed, connected, error }, changed, connected, error };
}

describe('realtime ruleset channels', () => {
  it('subscribes through the transmit HTTP protocol with tenant auth and unsubscribes', async () => {
    const subscribeBodies: Array<{ uid: string; channel: string }> = [];
    const unsubscribeBodies: Array<{ uid: string; channel: string }> = [];
    const headers: Record<string, string>[] = [];
    let stream: ReturnType<typeof controllableStream> | undefined;
    const mockFetch = vi.fn(async (url: string, init: RequestInit = {}) => {
      if (url.endsWith('/__transmit/subscribe')) {
        headers.push(init.headers as Record<string, string>);
        subscribeBodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/__transmit/unsubscribe')) {
        unsubscribeBodies.push(JSON.parse(String(init.body)));
        return new Response(null, { status: 204 });
      }
      if (url.includes('/__transmit/events')) {
        headers.push(init.headers as Record<string, string>);
        stream = controllableStream(init.signal);
        return stream.response;
      }
      throw new Error(`unexpected ${url}`);
    });
    const { listener, changed, connected, error } = listenerSpies();
    const channel = createRealtimeRulesetChannel(fakeBase(), normalizeRealtime('transmit'), {
      url: new ControlPlaneAddress('http://cp.test/_flags'),
      token: { get: async () => 'tok' },
      partition: 'shop',
      environment: 'production',
      fetch: mockFetch as unknown as typeof fetch,
    });
    expect(channel.driver).toBe('transmit');
    const stop = channel.subscribe!(listener);
    await vi.waitFor(() => expect(stream).toBeDefined());
    expect(subscribeBodies).toHaveLength(1);
    expect(subscribeBodies[0]!.channel).toBe('flags/ruleset');
    expect(typeof subscribeBodies[0]!.uid).toBe('string');
    expect(headers[0]!.authorization).toBe('Bearer tok');
    expect(headers[0]!['x-flags-tenant']).toBe('shop');
    await vi.waitFor(() => expect(connected).toHaveBeenCalledWith(true));
    expect(error).not.toHaveBeenCalled();

    stream!.send('data: {"channel":"other/channel","payload":{"version":"2"}}\n\n');
    stream!.send(
      'data: {"channel":"flags/ruleset","payload":{"version":"2","environment":"staging"}}\n\n',
    );
    stream!.send(
      'data: {"channel":"flags/ruleset","payload":{"version":"2","environment":"production"}}\n\n',
    );
    await vi.waitFor(() => expect(changed).toHaveBeenCalledTimes(1));

    stop();
    await vi.waitFor(() => expect(unsubscribeBodies).toHaveLength(1));
    expect(unsubscribeBodies[0]).toEqual({
      uid: subscribeBodies[0]!.uid,
      channel: 'flags/ruleset',
    });
  });

  it('connects to the socket endpoint with the tenant token, subscribes and cleans up', async () => {
    const created: Array<{ url: string; path: string }> = [];
    const listened: Array<[string, string]> = [];
    let handler: ((data: unknown) => void) | undefined;
    let stateHandler: ((state: string) => void) | undefined;
    const unsubscribe = vi.fn(async () => {});
    const stopListening = vi.fn();
    const disconnect = vi.fn();
    const { listener, changed, connected, error } = listenerSpies();
    const channel = createRealtimeRulesetChannel(
      fakeBase(),
      normalizeRealtime({ transport: 'socket', channel: 'flags/custom', socket: { path: '/ws' } }),
      {
        url: new ControlPlaneAddress('https://cp.test/_flags'),
        token: { get: async () => 'tok-abc' },
        partition: 'shop',
        environment: 'production',
        createSocketClient: (options) => {
          created.push(options);
          return {
            connect: vi.fn(async () => {
              stateHandler?.('connected');
            }),
            disconnect,
            onStateChange: (fn) => {
              stateHandler = fn;
              return () => {
                stateHandler = undefined;
              };
            },
            channel: (name) => ({
              listen: (event, fn) => {
                listened.push([name, event]);
                handler = fn;
              },
              subscribe: vi.fn(async () => {}),
              unsubscribe,
              stopListening,
            }),
          };
        },
      },
    );
    expect(channel.driver).toBe('socket');
    const stop = channel.subscribe!(listener);
    await vi.waitFor(() => expect(listened).toEqual([['flags/custom', 'ruleset']]));
    expect(created).toHaveLength(1);
    expect(created[0]!.path).toBe('/ws');
    const url = new URL(created[0]!.url);
    expect(url.protocol).toBe('https:');
    expect(url.host).toBe('cp.test');
    expect(url.searchParams.get('token')).toBe('tok-abc');
    await vi.waitFor(() => expect(connected).toHaveBeenCalledWith(true));

    handler!({ version: '2', environment: 'staging' });
    expect(changed).not.toHaveBeenCalled();
    handler!({ version: '2', environment: 'production' });
    expect(changed).toHaveBeenCalledTimes(1);
    handler!({ version: '3' });
    expect(changed).toHaveBeenCalledTimes(2);
    expect(error).not.toHaveBeenCalled();

    stop();
    await vi.waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
    expect(stopListening).toHaveBeenCalledWith('ruleset', expect.any(Function));
    expect(disconnect).toHaveBeenCalled();
  });

  it('warns once and degrades to polling when the socket peer is unavailable', async () => {
    const { listener, changed, error } = listenerSpies();
    const channel = createRealtimeRulesetChannel(fakeBase(), normalizeRealtime('socket'), {
      url: new ControlPlaneAddress('https://cp.test/_flags'),
      token: { get: async () => 'tok' },
      partition: 'shop',
      createSocketClient: async () => {
        throw new Error('@adonisjs/socket is not installed or configured');
      },
    });
    const stop = channel.subscribe!(listener);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(String(error.mock.calls[0]?.[0])).toMatch(/@adonisjs\/socket/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(error).toHaveBeenCalledTimes(1);
    expect(changed).not.toHaveBeenCalled();
    stop();
  });

  it('reports a failed transmit subscription once and keeps polling', async () => {
    const mockFetch = vi.fn(async (url: string) => {
      if (url.endsWith('/__transmit/subscribe')) return new Response('nope', { status: 404 });
      throw new Error(`unexpected ${url}`);
    });
    const { listener, error } = listenerSpies();
    const channel = createRealtimeRulesetChannel(fakeBase(), normalizeRealtime('transmit'), {
      url: new ControlPlaneAddress('http://cp.test/_flags'),
      token: { get: async () => 'tok' },
      partition: 'shop',
      fetch: mockFetch as unknown as typeof fetch,
    });
    const stop = channel.subscribe!(listener);
    await vi.waitFor(() => expect(error).toHaveBeenCalledTimes(1));
    expect(String(error.mock.calls[0]?.[0])).toMatch(/transmit subscribe answered 404/);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(error).toHaveBeenCalledTimes(1);
    stop();
  });
});
