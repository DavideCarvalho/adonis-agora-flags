import {
  DEFAULT_SOCKET_EVENT,
  DEFAULT_SOCKET_PATH,
  type NormalizedRealtime,
  type RealtimeMessage,
} from '../realtime.js';
import type { TokenSource } from '../topology/token.js';
import type { ControlPlaneAddress } from '../topology/url.js';
import type { RulesetChannel, RulesetChannelListener } from './types.js';

const SOCKET_CLIENT = '@adonisjs/socket/client';

/** The part of `@adonisjs/socket/client`'s Channel this module uses. */
export interface SocketChannelLike {
  listen(event: string, handler: (data: unknown) => void): unknown;
  subscribe(): Promise<unknown> | unknown;
  unsubscribe?(): Promise<unknown> | unknown;
  stopListening?(event: string, handler?: (data: unknown) => void): unknown;
}

/** The part of `@adonisjs/socket/client`'s Socket this module uses. */
export interface SocketClientLike {
  channel(name: string): SocketChannelLike;
  connect(): Promise<unknown> | unknown;
  disconnect?(): void;
  onStateChange?(handler: (state: string) => void): (() => void) | undefined;
}

export type SocketClientFactory = (options: {
  url: string;
  path: string;
}) => SocketClientLike | Promise<SocketClientLike>;

async function defaultSocketClientFactory(options: {
  url: string;
  path: string;
}): Promise<SocketClientLike> {
  let module: {
    Socket?: new (options: {
      url?: string;
      path?: string;
      autoReconnect?: boolean;
    }) => SocketClientLike;
  };
  try {
    module = (await import(SOCKET_CLIENT)) as typeof module;
  } catch {
    throw new Error('@adonisjs/socket is not installed or configured');
  }
  if (typeof module.Socket !== 'function') {
    throw new Error('@adonisjs/socket/client does not export Socket');
  }
  return new module.Socket({
    url: options.url,
    path: options.path,
    autoReconnect: false,
  });
}

export interface RealtimeChannelOptions {
  /** The control-plane base URL; its origin hosts `/__transmit/*` and `/socket`. */
  url?: ControlPlaneAddress | undefined;
  token: TokenSource;
  partition: string;
  /** Used to ignore broadcasts meant for another environment (multi-environment servers). */
  environment?: string | undefined;
  /** Override `fetch` (tests, proxies). */
  fetch?: typeof fetch | undefined;
  /** Socket client URL/path override (defaults: control-plane origin, `/socket`). */
  socket?: { url?: string; path?: string } | undefined;
  /** Injectable socket client factory (tests or custom clients). */
  createSocketClient?: SocketClientFactory | undefined;
}

function matchesEnvironment(value: unknown, environment?: string): boolean {
  if (!environment || !value || typeof value !== 'object') return true;
  const received = (value as RealtimeMessage).environment;
  return received === undefined || received === environment;
}

function sleep(ms: number, setWake?: (wake: (() => void) | undefined) => void): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      setWake?.(undefined);
      resolve();
    };
    const timer = setTimeout(done, ms);
    timer.unref?.();
    setWake?.(done);
  });
}

async function transmitHeaders(options: RealtimeChannelOptions): Promise<Record<string, string>> {
  return {
    authorization: `Bearer ${await options.token.get()}`,
    'x-flags-tenant': options.partition,
  };
}

async function transmitOrigin(options: RealtimeChannelOptions): Promise<string> {
  if (!options.url) throw new Error('[flags] realtime "transmit" needs tenant.url');
  return new URL(await options.url.get()).origin;
}

async function unsubscribeTransmit(
  uid: string,
  channel: string,
  options: RealtimeChannelOptions,
  doFetch: typeof fetch,
): Promise<void> {
  const origin = await transmitOrigin(options);
  const response = await doFetch(`${origin}/__transmit/unsubscribe`, {
    method: 'POST',
    headers: { ...(await transmitHeaders(options)), 'content-type': 'application/json' },
    body: JSON.stringify({ uid, channel }),
  });
  if (!response.ok) throw new Error(`transmit unsubscribe answered ${response.status}`);
}

async function readTransmitEvents(
  body: NonNullable<Response['body']>,
  channel: string,
  environment: string | undefined,
  listener: RulesetChannelListener,
): Promise<void> {
  const reader = body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += value;
    let boundary = buffer.indexOf('\n\n');
    while (boundary !== -1) {
      const block = buffer.slice(0, boundary);
      buffer = buffer.slice(boundary + 2);
      const data = block
        .split('\n')
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n');
      if (data) {
        try {
          const message = JSON.parse(data) as { channel?: unknown; payload?: unknown };
          if (message.channel === channel && matchesEnvironment(message.payload, environment)) {
            listener.changed();
          }
        } catch {
          // Ignore comments, keepalives and non-JSON frames.
        }
      }
      boundary = buffer.indexOf('\n\n');
    }
  }
}

function subscribeTransmit(
  listener: RulesetChannelListener,
  channel: string,
  options: RealtimeChannelOptions,
): () => void {
  const doFetch: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  let stopped = false;
  let controller: AbortController | undefined;
  let wake: (() => void) | undefined;
  let uid: string | undefined;
  let reportedError = false;
  const report = (error: unknown) => {
    if (reportedError) return;
    reportedError = true;
    listener.error(error);
  };

  void (async () => {
    let backoff = 1000;
    let subscribed = false;
    try {
      while (!stopped) {
        const current = new AbortController();
        controller = current;
        try {
          const origin = await transmitOrigin(options);
          uid ??= globalThis.crypto?.randomUUID?.() ?? `flags-${Date.now()}-${Math.random()}`;
          const subscribe = await doFetch(`${origin}/__transmit/subscribe`, {
            method: 'POST',
            headers: { ...(await transmitHeaders(options)), 'content-type': 'application/json' },
            body: JSON.stringify({ uid, channel }),
            signal: current.signal,
          });
          if (subscribe.status === 401) options.token.invalidate?.();
          if (!subscribe.ok) throw new Error(`transmit subscribe answered ${subscribe.status}`);
          subscribed = true;
          const response = await doFetch(
            `${origin}/__transmit/events?uid=${encodeURIComponent(uid)}`,
            {
              headers: { ...(await transmitHeaders(options)), accept: 'text/event-stream' },
              signal: current.signal,
            },
          );
          if (response.status === 401) options.token.invalidate?.();
          if (!response.ok || !response.body) {
            throw new Error(`transmit events answered ${response.status}`);
          }
          if (stopped) break;
          listener.connected(true);
          backoff = 1000;
          await readTransmitEvents(response.body, channel, options.environment, listener);
        } catch (error) {
          if (!stopped) report(error);
        } finally {
          controller = undefined;
          listener.connected(false);
        }
        if (stopped) break;
        if (subscribed && uid) {
          subscribed = false;
          await unsubscribeTransmit(uid, channel, options, doFetch).catch(() => {});
        }
        await sleep(backoff, (fn) => {
          wake = fn;
        });
        backoff = Math.min(backoff * 2, 30_000);
        if (!stopped) listener.changed();
      }
    } finally {
      controller?.abort();
      if (subscribed && uid) {
        await unsubscribeTransmit(uid, channel, options, doFetch).catch(() => {});
      }
    }
  })();

  return () => {
    stopped = true;
    controller?.abort();
    wake?.();
  };
}

function subscribeSocket(
  listener: RulesetChannelListener,
  channelName: string,
  normalized: NormalizedRealtime,
  options: RealtimeChannelOptions,
): () => void {
  const factory = options.createSocketClient ?? defaultSocketClientFactory;
  const eventName = DEFAULT_SOCKET_EVENT;
  let stopped = false;
  let wakeWait: (() => void) | undefined;
  let wakeSleep: (() => void) | undefined;
  let reportedError = false;
  const report = (error: unknown) => {
    if (reportedError) return;
    reportedError = true;
    listener.error(error);
  };
  const wake = () => {
    const resolve = wakeWait;
    wakeWait = undefined;
    resolve?.();
  };

  void (async () => {
    let backoff = 1000;
    while (!stopped) {
      let socket: SocketClientLike | undefined;
      let channel: SocketChannelLike | undefined;
      let handler: ((data: unknown) => void) | undefined;
      let offState: (() => void) | undefined;
      let nonRetryable = false;
      try {
        const baseUrl = options.socket?.url ?? normalized.socket?.url;
        let url: URL;
        if (baseUrl) {
          url = new URL(baseUrl);
        } else {
          if (!options.url) {
            throw new Error('[flags] realtime "socket" needs tenant.url or realtime.socket.url');
          }
          url = new URL(await options.url.get());
        }
        url.searchParams.set('token', await options.token.get());
        const path = options.socket?.path ?? normalized.socket?.path ?? DEFAULT_SOCKET_PATH;
        socket = await factory({ url: url.toString(), path });
        await socket.connect();
        if (stopped) break;
        channel = socket.channel(channelName);
        handler = (data: unknown) => {
          if (!matchesEnvironment(data, options.environment)) return;
          listener.changed();
        };
        channel.listen(eventName, handler);
        await channel.subscribe();
        if (stopped) break;
        listener.connected(true);
        backoff = 1000;
        await new Promise<void>((resolve) => {
          wakeWait = resolve;
          offState = socket?.onStateChange?.((state) => {
            if (state === 'disconnected') wake();
          });
          if (stopped) wake();
        });
      } catch (error) {
        if (!stopped) {
          if (error instanceof Error && /401|unauthorized/i.test(error.message)) {
            options.token.invalidate?.();
          }
          report(error);
          if (
            error instanceof Error &&
            /not installed|not configured|does not export/i.test(error.message)
          ) {
            nonRetryable = true;
          }
        }
      } finally {
        listener.connected(false);
        wakeWait = undefined;
        if (channel && handler) {
          try {
            channel.stopListening?.(eventName, handler);
          } catch {
            // ignore
          }
        }
        if (channel) {
          try {
            await channel.unsubscribe?.();
          } catch {
            // ignore
          }
        }
        try {
          socket?.disconnect?.();
        } catch {
          // ignore
        }
        offState?.();
      }
      if (stopped || nonRetryable) break;
      await sleep(backoff, (fn) => {
        wakeSleep = fn;
      });
      backoff = Math.min(backoff * 2, 30_000);
      if (!stopped) listener.changed();
    }
  })();

  return () => {
    stopped = true;
    wake();
    wakeSleep?.();
  };
}

/**
 * Wraps an HTTP ruleset channel with push notifications over `@adonisjs/transmit` or
 * `@adonisjs/socket`. `fetch` stays HTTP (conditional GET by ETag); only the subscription changes.
 * A missing/broken peer reports one error and leaves polling as the fallback.
 */
export function createRealtimeRulesetChannel(
  base: RulesetChannel,
  normalized: NormalizedRealtime,
  options: RealtimeChannelOptions,
): RulesetChannel {
  const transport = normalized.transport;
  if (!transport) return base;
  const channelName = normalized.channel;
  const stops = new Set<() => void>();
  return {
    driver: transport,
    fetch: (knownVersion) => base.fetch(knownVersion),
    ...(base.check ? { check: () => base.check!() } : {}),
    subscribe(listener) {
      const stop =
        transport === 'transmit'
          ? subscribeTransmit(listener, channelName, options)
          : subscribeSocket(listener, channelName, normalized, options);
      const wrapped = () => {
        stops.delete(wrapped);
        stop();
      };
      stops.add(wrapped);
      return wrapped;
    },
    async close() {
      for (const stop of [...stops]) stop();
      stops.clear();
      await base.close?.();
    },
  };
}
