/** Shared realtime types and helpers for the React bindings. */

export type RealtimeTransport = 'transmit' | 'socket';
export type RealtimeTransportChoice = RealtimeTransport | 'poll';

export const DEFAULT_REALTIME_CHANNEL = 'flags/ruleset';
export const DEFAULT_POLL_INTERVAL_MS = 30_000;
export const DEFAULT_SOCKET_EVENT = 'ruleset';

/** The part of `@adonisjs/transmit-client` the package uses. */
export interface TransmitSubscriptionLike {
  create(): Promise<void>;
  onMessage<T>(handler: (message: T) => void): () => void;
  delete(): Promise<void>;
}

export interface TransmitLike {
  subscription(channel: string): TransmitSubscriptionLike;
}

/** The part of `@adonisjs/socket/client`'s Channel the package uses. */
export interface SocketChannelLike {
  listen(event: string, handler: (data: unknown) => void): unknown;
  subscribe(): Promise<unknown> | unknown;
  unsubscribe?(): Promise<unknown> | unknown;
  stopListening?(event: string, handler?: (data: unknown) => void): unknown;
}

/** The part of `@adonisjs/socket/client`'s Socket the package uses. */
export interface SocketLike {
  channel(name: string): SocketChannelLike;
  connect?(): Promise<unknown> | unknown;
  disconnect?(): void;
  onStateChange?(handler: (state: string) => void): (() => void) | undefined;
}

export interface RemoteRealtimeConfig {
  /** Push transport to use. `'poll'` / `false` disables push and keeps HTTP polling only. */
  transport?: RealtimeTransportChoice | false;
  /** Channel name. Default `flags/ruleset`. */
  channel?: string;
  /** Poll/fallback interval (ms). Default 30000. */
  intervalMs?: number;
  /** Socket event name. Default `ruleset`. */
  event?: string;
}

/** `realtime` option of `remoteFlags(...)`. */
export type RemoteRealtime = boolean | RealtimeTransportChoice | RemoteRealtimeConfig;

export interface NormalizedRemoteRealtime {
  transport: RealtimeTransport | null;
  channel: string;
  intervalMs: number;
  event: string;
}

export function normalizeRemoteRealtime(
  config: RemoteRealtime | undefined,
): NormalizedRemoteRealtime {
  const defaults: NormalizedRemoteRealtime = {
    transport: null,
    channel: DEFAULT_REALTIME_CHANNEL,
    intervalMs: DEFAULT_POLL_INTERVAL_MS,
    event: DEFAULT_SOCKET_EVENT,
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
      event: config.event || DEFAULT_SOCKET_EVENT,
    };
  }
  return defaults;
}

export interface FlagsRealtimeBaseOptions {
  /** Called when the ruleset changes. Polling passes `''` (the version is unknown). */
  onChange: (version: string) => void;
  /** Channel name. Default `flags/ruleset`. */
  channel?: string;
  /** Polling interval (ms), also the fallback interval when a push transport fails. Default 30000. */
  intervalMs?: number;
}

export interface TransmitRealtimeOptions extends FlagsRealtimeBaseOptions {
  transport?: 'transmit';
  transmit: TransmitLike;
  socket?: never;
  event?: never;
}

export interface SocketRealtimeOptions extends FlagsRealtimeBaseOptions {
  transport?: 'socket';
  socket: SocketLike;
  transmit?: never;
  /** Socket event name. Default `ruleset`. */
  event?: string;
}

export interface PollRealtimeOptions extends FlagsRealtimeBaseOptions {
  transport?: 'poll';
  transmit?: never;
  socket?: never;
  event?: never;
}

export type FlagsRealtimeOptions =
  | TransmitRealtimeOptions
  | SocketRealtimeOptions
  | PollRealtimeOptions;

export function resolveRealtimeTransport(options: FlagsRealtimeOptions): RealtimeTransportChoice {
  if ('transmit' in options && options.transmit) return 'transmit';
  if ('socket' in options && options.socket) return 'socket';
  const transport = (options as { transport?: RealtimeTransportChoice }).transport;
  if (transport === 'transmit' || transport === 'socket') return transport;
  return 'poll';
}

/** `realtime` prop of `InertiaFlagsProvider`: `false` disables it, omitted defaults to polling. */
export type InertiaFlagsRealtime =
  | false
  | RealtimeTransportChoice
  | {
      transport?: RealtimeTransportChoice | false;
      transmit?: TransmitLike;
      socket?: SocketLike;
      channel?: string;
      intervalMs?: number;
      event?: string;
    };
