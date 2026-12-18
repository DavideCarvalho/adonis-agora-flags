import type { FlagKey, FlagValue } from '@adonis-agora/flags/types';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react';
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SOCKET_EVENT,
  type FlagsRealtimeOptions,
  resolveRealtimeTransport,
  type SocketChannelLike,
} from './realtime.js';
import type { RemoteFlags } from './remote.js';

export {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REALTIME_CHANNEL,
  DEFAULT_SOCKET_EVENT,
  type FlagsRealtimeBaseOptions,
  type FlagsRealtimeOptions,
  type InertiaFlagsRealtime,
  type NormalizedRemoteRealtime,
  normalizeRemoteRealtime,
  type PollRealtimeOptions,
  type RealtimeTransport,
  type RealtimeTransportChoice,
  resolveRealtimeTransport,
  type SocketChannelLike,
  type SocketLike,
  type SocketRealtimeOptions,
  type TransmitLike,
  type TransmitRealtimeOptions,
  type TransmitSubscriptionLike,
} from './realtime.js';
export {
  type BrowserToken,
  type EndpointOptions,
  RemoteFlags,
  type RemoteFlagsOptions,
  type RemoteRealtime,
  type RemoteRealtimeConfig,
  type RemoteState,
  remoteFlags,
  type TokenOptions,
} from './remote.js';

export const VERSION = '1.0.1';

/** The flag values available to the tree. */
export type FlagValues = Record<string, unknown>;

interface FlagsContextValue {
  values: FlagValues;
  ready: boolean;
  error: Error | null;
  expose(key: string): void;
  track(name: string, options?: { value?: number; props?: Record<string, unknown> }): void;
}

const FlagsContext = createContext<FlagsContextValue | null>(null);

const noop = () => {};
const subscribeNever = () => noop;

/**
 * Makes flags available to the tree, from one of two places:
 *
 * - `values` — what your Adonis backend evaluated for the page (Inertia):
 *   `sharedData: { flags: (ctx) => ctx.flags.all() }`, then `<FlagsProvider values={props.flags}>`.
 * - `source` — a flags server the browser talks to directly (SPAs, mobile, static sites):
 *   `<FlagsProvider source={remoteFlags({ endpoint: '/_flags/token' })}>`. Rendering an experiment flag records
 *   the exposure; `useTrack()` records conversions.
 *
 * Either way the browser receives values, never targeting rules, and only for flags declared
 * `client: true`.
 */
export function FlagsProvider({
  values,
  source,
  children,
}: {
  values?: FlagValues | undefined;
  source?: RemoteFlags;
  children: ReactNode;
}) {
  useEffect(() => {
    if (!source) return;
    source.start();
    return () => source.stop();
  }, [source]);
  const remote = useSyncExternalStore(
    source?.subscribe ?? subscribeNever,
    () => source?.getSnapshot() ?? null,
    () => source?.getSnapshot() ?? null,
  );
  const value = useMemo<FlagsContextValue>(() => {
    if (source && remote) {
      return {
        values: remote.values,
        ready: remote.ready,
        error: remote.error,
        expose: (key) => source.expose(key),
        track: (name, options) => source.track(name, options),
      };
    }
    return { values: values ?? {}, ready: true, error: null, expose: noop, track: noop };
  }, [source, remote, values]);
  return <FlagsContext.Provider value={value}>{children}</FlagsContext.Provider>;
}

function useFlagsContext(): FlagsContextValue {
  const context = useContext(FlagsContext);
  if (context === null) throw new Error('flags hooks must be used inside <FlagsProvider>');
  return context;
}

/** Records an exposure once the component rendering `key` mounts (remote sources only). */
function useExposure(key: string, active = true) {
  const { expose, ready } = useFlagsContext();
  useEffect(() => {
    if (active && ready) expose(key);
  }, [expose, key, ready, active]);
}

/** All flag values in context. */
export function useFlags(): FlagValues {
  return useFlagsContext().values;
}

/** Whether the first evaluation arrived (always `true` with `values`), and the last error. */
export function useFlagsStatus(): { ready: boolean; error: Error | null } {
  const { ready, error } = useFlagsContext();
  return { ready, error };
}

/**
 * One flag's value, typed from the app's flags. `fallback` is used until the value is known, or
 * when the server did not send the flag (not declared `client: true`).
 */
export function useFlag<K extends FlagKey>(key: K, fallback: FlagValue<K>): FlagValue<K> {
  const values = useFlags();
  useExposure(key);
  return (Object.hasOwn(values, key) ? values[key] : fallback) as FlagValue<K>;
}

/** Whether a boolean flag is on (`false` when absent). */
export function useFlagEnabled(key: FlagKey): boolean {
  const values = useFlags();
  useExposure(key);
  return values[key] === true;
}

/** Records conversions for the signed-in user (remote sources; a no-op with `values`). */
export function useTrack(): FlagsContextValue['track'] {
  return useFlagsContext().track;
}

/**
 * Renders `children` when a boolean flag is on, or when a multivariate flag serves one of `is`.
 *
 * ```tsx
 * <Flag name="new_player" fallback={<OldPlayer />}><NewPlayer /></Flag>
 * <Flag name="checkout" is="one_page"><OnePageCheckout /></Flag>
 * ```
 */
export function Flag({
  name,
  is,
  fallback = null,
  children,
}: {
  name: FlagKey;
  is?: string | string[];
  fallback?: ReactNode;
  children: ReactNode;
}) {
  const value = useFlags()[name];
  useExposure(name);
  const show =
    is === undefined ? value === true : (Array.isArray(is) ? is : [is]).includes(String(value));
  return <>{show ? children : fallback}</>;
}

/**
 * Low-level live-update helper kept for backward compatibility. Most apps should not call it:
 * `InertiaFlagsProvider` handles realtime internally from its single `realtime` prop, and
 * `remoteFlags(...)` with `realtime` updates its own store — plain `useFlags()` stays live.
 *
 * Supports a Transmit subscription, a `@adonisjs/socket/client`-like socket, or polling fallback
 * (the default when no push client is configured: `intervalMs` default 30000).
 *
 * ```tsx
 * useFlagsRealtime({ transmit, onChange: () => router.reload({ only: ['flags'] }) })
 * useFlagsRealtime({ socket, onChange: () => router.reload({ only: ['flags'] }) })
 * useFlagsRealtime({ onChange: () => router.reload({ only: ['flags'] }), intervalMs: 30_000 })
 * ```
 *
 * @deprecated Wire `realtime` on `InertiaFlagsProvider` or `remoteFlags(...)` and read with `useFlags()`.
 */
export function useFlagsRealtime(options: FlagsRealtimeOptions) {
  const onChange = useRef(options.onChange);
  onChange.current = options.onChange;
  const channel = options.channel ?? 'flags/ruleset';
  const intervalMs = options.intervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const transport = resolveRealtimeTransport(options);
  const transmit = 'transmit' in options ? options.transmit : undefined;
  const socket = 'socket' in options ? options.socket : undefined;
  const event =
    'event' in options && typeof options.event === 'string' ? options.event : DEFAULT_SOCKET_EVENT;
  const warned = useRef(new Set<string>());

  useEffect(() => {
    let cancelled = false;
    let pollTimer: ReturnType<typeof setInterval> | undefined;
    let stopPush: (() => void) | undefined;
    const emit = (version: string) => onChange.current(version);
    const startPolling = () => {
      if (cancelled || pollTimer) return;
      pollTimer = setInterval(() => emit(''), intervalMs);
    };
    const stopPolling = () => {
      if (!pollTimer) return;
      clearInterval(pollTimer);
      pollTimer = undefined;
    };
    const fallback = (name: string) => {
      if (cancelled) return;
      if (!warned.current.has(name)) {
        warned.current.add(name);
        console.warn(
          `[flags] realtime transport "${name}" is unavailable; falling back to polling`,
        );
      }
      startPolling();
    };

    if (transport === 'transmit' && transmit) {
      const subscription = transmit.subscription(channel);
      let stopListening: (() => void) | undefined;
      void Promise.resolve()
        .then(() => subscription.create())
        .then(() => {
          if (cancelled) return;
          stopListening = subscription.onMessage<{ version?: string }>((message) =>
            emit(message?.version ?? ''),
          );
        })
        .catch(() => fallback('transmit'));
      stopPush = () => {
        stopListening?.();
        try {
          void Promise.resolve(subscription.delete()).catch(() => {});
        } catch {
          // ignore
        }
      };
    } else if (transport === 'socket' && socket) {
      let channelInstance: SocketChannelLike | undefined;
      let handler: ((data: unknown) => void) | undefined;
      let offState: (() => void) | undefined;
      void Promise.resolve()
        .then(() => socket.connect?.())
        .then(() => {
          if (cancelled) return;
          channelInstance = socket.channel(channel);
          handler = (data: unknown) => {
            const version =
              data && typeof data === 'object' && 'version' in data
                ? String((data as { version?: unknown }).version ?? '')
                : '';
            emit(version);
          };
          channelInstance.listen(event, handler);
          return channelInstance.subscribe();
        })
        .catch(() => fallback('socket'));
      offState = socket.onStateChange?.((state) => {
        if (state === 'disconnected') startPolling();
        else if (state === 'connected') stopPolling();
      });
      stopPush = () => {
        if (channelInstance && handler) {
          try {
            channelInstance.stopListening?.(event, handler);
          } catch {
            // ignore
          }
        }
        if (channelInstance) {
          try {
            void Promise.resolve(channelInstance.unsubscribe?.()).catch(() => {});
          } catch {
            // ignore
          }
        }
        if (typeof offState === 'function') offState();
      };
    } else if (transport !== 'poll') {
      fallback(transport);
    } else {
      startPolling();
    }

    return () => {
      cancelled = true;
      stopPolling();
      stopPush?.();
    };
  }, [transport, transmit, socket, channel, event, intervalMs]);
}

/** A frozen copy of the values, for non-React code paths. */
export function useFlagSnapshot(): Readonly<FlagValues> {
  const values = useFlags();
  return useMemo(() => Object.freeze({ ...values }), [values]);
}
