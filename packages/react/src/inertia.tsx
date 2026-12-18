import { router } from '@inertiajs/react';
import { type ReactNode, useEffect, useState } from 'react';
import { FlagsProvider, useFlagsRealtime } from './index.js';
import {
  DEFAULT_POLL_INTERVAL_MS,
  type FlagsRealtimeOptions,
  type InertiaFlagsRealtime,
} from './realtime.js';

type Values = Record<string, unknown>;

export interface InertiaFlagsProviderProps {
  /** The first page (`props.initialPage` in `createInertiaApp`'s `setup`). */
  initialPage: { props: Record<string, unknown> };
  /** The shared prop holding the flags. Default `flags`. */
  prop?: string;
  /**
   * Live updates, handled internally — `useFlags()` simply stays fresh:
   *
   * - omitted / `'poll'` / `{ transport: 'poll', intervalMs? }` — polls the flags prop through an
   *   Inertia partial reload every `pollMs` (default 30s);
   * - `{ transmit }` — subscribes to `@adonisjs/transmit` (`realtime: 'transmit'`/`true` on the server);
   * - `{ socket }` — subscribes to `@adonisjs/socket` (`realtime: 'socket'` on the server);
   * - `false` — disables live updates entirely.
   *
   * The injected client is used as-is; passing the server token/URL is the client's responsibility.
   */
  realtime?: InertiaFlagsRealtime;
  /** Polling interval (ms) when `realtime` is omitted or polling. Default 30000. */
  pollMs?: number;
  children: ReactNode;
}

function hookOptions(
  realtime: Exclude<InertiaFlagsRealtime, false>,
  pollMs: number,
  onChange: (version: string) => void,
): FlagsRealtimeOptions {
  const fallbackInterval = pollMs ?? DEFAULT_POLL_INTERVAL_MS;
  if (typeof realtime === 'string') {
    return realtime === 'poll'
      ? { transport: 'poll', intervalMs: fallbackInterval, onChange }
      : ({ transport: realtime, intervalMs: fallbackInterval, onChange } as FlagsRealtimeOptions);
  }
  const intervalMs = realtime.intervalMs ?? fallbackInterval;
  const channel = realtime.channel;
  const transport = realtime.transport;
  const transmitOptions = (
    transmit: NonNullable<typeof realtime.transmit>,
  ): FlagsRealtimeOptions => ({
    transport: 'transmit',
    transmit,
    ...(channel ? { channel } : {}),
    intervalMs,
    onChange,
  });
  const socketOptions = (socket: NonNullable<typeof realtime.socket>): FlagsRealtimeOptions => ({
    transport: 'socket',
    socket,
    ...(channel ? { channel } : {}),
    ...(realtime.event ? { event: realtime.event } : {}),
    intervalMs,
    onChange,
  });

  if (transport === 'poll' || transport === false) {
    return { transport: 'poll', intervalMs, onChange };
  }
  if (transport === 'transmit') {
    return realtime.transmit
      ? transmitOptions(realtime.transmit)
      : ({ transport: 'transmit', intervalMs, onChange } as FlagsRealtimeOptions);
  }
  if (transport === 'socket') {
    return realtime.socket
      ? socketOptions(realtime.socket)
      : ({ transport: 'socket', intervalMs, onChange } as FlagsRealtimeOptions);
  }
  if (realtime.transmit) return transmitOptions(realtime.transmit);
  if (realtime.socket) return socketOptions(realtime.socket);
  return { transport: 'poll', intervalMs, onChange };
}

function Realtime({
  realtime,
  pollMs,
  prop,
}: {
  realtime: Exclude<InertiaFlagsRealtime, false>;
  pollMs: number | undefined;
  prop: string;
}) {
  const interval = pollMs ?? DEFAULT_POLL_INTERVAL_MS;
  useFlagsRealtime(hookOptions(realtime, interval, () => router.reload({ only: [prop] })));
  return null;
}

/**
 * `FlagsProvider` for Inertia apps: starts from the first page's shared `flags` prop and follows it
 * on every Inertia response — visits, `router.reload()`, partial reloads such as
 * `router.reload({ only: ['flags'] })`.
 *
 * Live updates are built in: by default it polls the flags prop every 30s (Inertia partial
 * reload), and a single `realtime` prop switches to Transmit or Socket push. `useFlags()` and the
 * other hooks need no extra call. Pass `realtime={false}` to disable live updates.
 *
 * ```tsx
 * setup({ el, App, props }) {
 *   createRoot(el).render(
 *     <InertiaFlagsProvider initialPage={props.initialPage}>
 *       <App {...props} />
 *     </InertiaFlagsProvider>,
 *   )
 * }
 *
 * // Push over @adonisjs/socket (server config `realtime: 'socket'`):
 * <InertiaFlagsProvider initialPage={props.initialPage} realtime={{ socket }}>
 *   <App {...props} />
 * </InertiaFlagsProvider>
 * ```
 */
export function InertiaFlagsProvider({
  initialPage,
  prop = 'flags',
  realtime,
  pollMs,
  children,
}: InertiaFlagsProviderProps) {
  const [values, setValues] = useState<Values>(
    (initialPage.props[prop] as Values | undefined) ?? {},
  );
  useEffect(
    () =>
      // `success` fires for visits and reloads alike (`navigate` does not fire on reloads). A
      // partial reload that left the prop out keeps the current values.
      router.on('success', (event: { detail: { page: { props: Record<string, unknown> } } }) => {
        const next = event.detail.page.props[prop] as Values | undefined;
        if (next) setValues(next);
      }),
    [prop],
  );
  return (
    <FlagsProvider values={values}>
      {realtime === false ? null : (
        <Realtime realtime={realtime ?? 'poll'} pollMs={pollMs} prop={prop} />
      )}
      {children}
    </FlagsProvider>
  );
}
