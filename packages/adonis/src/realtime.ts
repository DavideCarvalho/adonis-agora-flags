/**
 * Push transport for ruleset changes.
 *
 * The library supports two optional peers:
 *
 * - `transmit` — `@adonisjs/transmit` (server-sent events to browsers and tenants);
 * - `socket` — `@adonisjs/socket` (WebSocket channels).
 *
 * Both are loaded lazily so neither package is required to install or test `@adonis-agora/flags`.
 * When no transport is configured (or the selected one is unavailable) the library degrades to
 * HTTP polling.
 */

export type RealtimeTransport = 'transmit' | 'socket';
export type RealtimeTransportChoice = RealtimeTransport | 'poll';

export interface RealtimeConfigObject {
  /** Which push transport to use. `'poll'` or `false` disables push updates. */
  transport?: RealtimeTransportChoice | false;
  /** Channel name. Default `flags/ruleset`. */
  channel?: string;
  /** Polling interval (ms). Default 30000. */
  intervalMs?: number;
  /** Socket only: middleware applied to the library's channel subscription. */
  middleware?: unknown[];
  /** Socket client options (tenants connecting to the control-plane). */
  socket?: { url?: string; path?: string };
}

export type RealtimeConfig = boolean | RealtimeTransportChoice | RealtimeConfigObject;

export interface NormalizedRealtime {
  /** `null` means HTTP polling only. */
  transport: RealtimeTransport | null;
  channel: string;
  intervalMs: number;
  middleware: unknown[];
  socket?: { url?: string; path?: string };
}

export const DEFAULT_REALTIME_CHANNEL = 'flags/ruleset';
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_SOCKET_EVENT = 'ruleset';
export const DEFAULT_SOCKET_PATH = '/socket';

export interface RealtimeMessage {
  version: string;
  /** Set by multi-environment servers so subscribers can ignore other environments' changes. */
  environment?: string;
}

const SOCKET_PACKAGE = '@adonisjs/socket';
const TRANSMIT_SERVICE = '@adonisjs/transmit/services/main';

/**
 * Normalizes every accepted `realtime` shape:
 *
 * - `true` → legacy transmit; `false`/`undefined` → polling; `'transmit'`/`'socket'` → that peer;
 * - `'poll'` → polling;
 * - `{ transport, channel, intervalMs, middleware, socket }` → the object's values.
 */
export function normalizeRealtime(config: RealtimeConfig | undefined): NormalizedRealtime {
  const defaults: NormalizedRealtime = {
    transport: null,
    channel: DEFAULT_REALTIME_CHANNEL,
    intervalMs: DEFAULT_POLL_INTERVAL_MS,
    middleware: [],
  };
  if (config === undefined || config === false || config === 'poll') return defaults;
  if (config === true) return { ...defaults, transport: 'transmit' };
  if (typeof config === 'string') {
    return config === 'transmit' || config === 'socket'
      ? { ...defaults, transport: config }
      : defaults;
  }
  if (typeof config === 'object' && config !== null) {
    const transport =
      config.transport === 'transmit' || config.transport === 'socket' ? config.transport : null;
    return {
      transport,
      channel: config.channel || DEFAULT_REALTIME_CHANNEL,
      intervalMs: config.intervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      middleware: config.middleware ?? [],
      ...(config.socket ? { socket: config.socket } : {}),
    };
  }
  return defaults;
}

export interface TransmitServiceLike {
  broadcast(channel: string, payload: RealtimeMessage): void;
}

export interface SocketServiceLike {
  to(channel: string): { emit(event: string, data: unknown): void };
}

export interface SocketRouterLike {
  register(channel: unknown): void;
  list(): Array<{ pattern: string }>;
}

export type SocketBaseChannel = new (...args: never[]) => object;

export interface SocketRealtimeDeps {
  socket: SocketServiceLike;
  router?: SocketRouterLike;
  BaseChannel?: SocketBaseChannel;
}

export interface ContainerLike {
  hasBinding(name: string): boolean;
  make(name: string): Promise<unknown>;
}

export interface RealtimeDeps {
  logger?: { warn(message: string): void };
  /** Container used to resolve `socket`, `socket.router` and `@adonisjs/socket`'s `BaseChannel`. */
  container?: ContainerLike;
  /** Override the transmit service loader (tests). */
  loadTransmit?: () => Promise<TransmitServiceLike>;
  /** Override socket resolution (tests). */
  loadSocket?: () => Promise<SocketRealtimeDeps>;
}

export interface RealtimeBroadcaster {
  readonly transport: RealtimeTransport;
  readonly channel: string;
  publish(message: RealtimeMessage): void;
}

/** Loads `@adonisjs/transmit`'s singleton service. Fails when the package is not installed. */
export async function loadTransmitService(): Promise<TransmitServiceLike> {
  type TransmitModule = { default?: TransmitServiceLike } & Partial<TransmitServiceLike>;
  let module: TransmitModule;
  try {
    module = (await import(TRANSMIT_SERVICE)) as TransmitModule;
  } catch {
    throw new Error('@adonisjs/transmit is not installed or configured');
  }
  if (module.default && typeof module.default.broadcast === 'function') return module.default;
  if (typeof module.broadcast === 'function') return module as TransmitServiceLike;
  throw new Error('@adonisjs/transmit service is not configured');
}

async function loadTransmitFromContainer(container: ContainerLike): Promise<TransmitServiceLike> {
  const service = (await container.make('transmit')) as TransmitServiceLike | undefined;
  if (!service || typeof service.broadcast !== 'function') {
    throw new Error('@adonisjs/transmit service is not configured');
  }
  return service;
}

/**
 * Registers the flags channel class in a socket channel router, unless a channel with the same
 * pattern is already registered (e.g. an app's generated channel or a second runtime). The class
 * directly extends `@adonisjs/socket`'s `BaseChannel`, which the router requires.
 */
export function ensureSocketChannel(
  router: SocketRouterLike,
  BaseChannel: SocketBaseChannel,
  channelPattern: string,
  middleware: unknown[] = [],
): boolean {
  let existing: Array<{ pattern: string }> = [];
  try {
    existing = router.list?.() ?? [];
  } catch {
    existing = [];
  }
  if (existing.some((channel) => channel.pattern === channelPattern)) return false;

  class FlagsRealtimeChannel extends BaseChannel {
    static pattern = channelPattern;
    static middlewares = middleware;
  }
  Object.defineProperty(FlagsRealtimeChannel, 'name', { value: 'FlagsRealtimeChannel' });
  router.register(FlagsRealtimeChannel);
  return true;
}

async function loadSocketFromContainer(container: ContainerLike): Promise<SocketRealtimeDeps> {
  if (!container.hasBinding('socket') || !container.hasBinding('socket.router')) {
    throw new Error('@adonisjs/socket is not installed or its provider is not registered');
  }
  const socket = (await container.make('socket')) as SocketServiceLike;
  const router = (await container.make('socket.router')) as SocketRouterLike;
  let module: { BaseChannel?: SocketBaseChannel };
  try {
    module = (await import(SOCKET_PACKAGE)) as { BaseChannel?: SocketBaseChannel };
  } catch {
    throw new Error('@adonisjs/socket is not installed or configured');
  }
  if (typeof module.BaseChannel !== 'function') {
    throw new Error('@adonisjs/socket does not export BaseChannel');
  }
  return { socket, router, BaseChannel: module.BaseChannel };
}

function payloadOf(message: RealtimeMessage): RealtimeMessage {
  return message.environment
    ? { version: message.version, environment: message.environment }
    : { version: message.version };
}

/**
 * Builds a broadcaster for the configured transport. Returns `null` for polling, and warns once
 * (through `deps.logger`) and returns `null` when the selected peer is unavailable, so callers can
 * keep polling without crashing.
 */
export async function createRealtimeBroadcaster(
  normalized: NormalizedRealtime,
  deps: RealtimeDeps = {},
): Promise<RealtimeBroadcaster | null> {
  const { transport, channel } = normalized;
  if (!transport) return null;
  try {
    if (transport === 'transmit') {
      const service = deps.loadTransmit
        ? await deps.loadTransmit()
        : deps.container?.hasBinding('transmit')
          ? await loadTransmitFromContainer(deps.container)
          : await loadTransmitService();
      return {
        transport,
        channel,
        publish(message) {
          service.broadcast(channel, payloadOf(message));
        },
      };
    }

    const socketDeps = deps.loadSocket
      ? await deps.loadSocket()
      : deps.container
        ? await loadSocketFromContainer(deps.container)
        : (() => {
            throw new Error('@adonisjs/socket is not installed or its provider is not registered');
          })();
    if (socketDeps.router && socketDeps.BaseChannel) {
      ensureSocketChannel(
        socketDeps.router,
        socketDeps.BaseChannel,
        channel,
        normalized.middleware,
      );
    }
    const { socket } = socketDeps;
    if (!socket || typeof socket.to !== 'function') {
      throw new Error('@adonisjs/socket service is not configured');
    }
    return {
      transport,
      channel,
      publish(message) {
        socket.to(channel).emit(DEFAULT_SOCKET_EVENT, payloadOf(message));
      },
    };
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    deps.logger?.warn(
      `[flags] realtime transport "${transport}" is unavailable (${reason}); falling back to polling`,
    );
    return null;
  }
}

/** Subscribes a runtime's ruleset changes to a broadcaster. Returns an unsubscribe function. */
export function bridgeRealtime(
  source: { onChange(listener: (ruleset: { version: string }) => void): () => void },
  broadcaster: RealtimeBroadcaster,
  environment?: string,
): () => void {
  return source.onChange((ruleset) =>
    broadcaster.publish({
      version: ruleset.version,
      ...(environment ? { environment } : {}),
    }),
  );
}
