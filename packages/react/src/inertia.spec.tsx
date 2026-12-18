import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type SocketLike, useFlag } from './index.js';

type Listener = (event: { detail: { page: { props: Record<string, unknown> } } }) => void;
const listeners = new Set<Listener>();

const reloads: unknown[] = [];

vi.mock('@inertiajs/react', () => ({
  router: {
    reload: (options: unknown) => reloads.push(options),
    on: (_type: string, listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  },
}));

const { InertiaFlagsProvider } = await import('./inertia.js');

beforeEach(() => {
  reloads.length = 0;
});

afterEach(cleanup);

function Banner() {
  return <p>{String(useFlag('banner' as never, 'off' as never))}</p>;
}

const respond = (props: Record<string, unknown>) =>
  act(() => {
    for (const listener of listeners) listener({ detail: { page: { props } } });
  });

describe('InertiaFlagsProvider', () => {
  it('follows the flags prop on every Inertia response, not just the first page', async () => {
    render(
      <InertiaFlagsProvider initialPage={{ props: { flags: { banner: 'snow' } } }}>
        <Banner />
      </InertiaFlagsProvider>,
    );
    expect(screen.getByText('snow')).toBeTruthy();
    // router.reload({ only: ['flags'] }) after the flag changed
    await respond({ flags: { banner: 'lights' } });
    expect(screen.getByText('lights')).toBeTruthy();
    // a partial reload without the prop keeps the current values
    await respond({ user: {} });
    expect(screen.getByText('lights')).toBeTruthy();
  });

  it('stops listening when unmounted', () => {
    const { unmount } = render(
      <InertiaFlagsProvider initialPage={{ props: {} }}>
        <Banner />
      </InertiaFlagsProvider>,
    );
    expect(listeners.size).toBe(1);
    unmount();
    expect(listeners.size).toBe(0);
  });

  it('reloads the flags prop when the ruleset changes, with realtime', async () => {
    let deliver: ((message: { version: string }) => void) | undefined;
    const channels: string[] = [];
    const transmit = {
      subscription: (channel: string) => {
        channels.push(channel);
        return {
          create: async () => {},
          onMessage: <T,>(handler: (message: T) => void) => {
            deliver = handler as never;
            return () => {
              deliver = undefined;
            };
          },
          delete: async () => {},
        };
      },
    };
    const { unmount } = render(
      <InertiaFlagsProvider initialPage={{ props: {} }} prop="ff" realtime={{ transmit }}>
        <Banner />
      </InertiaFlagsProvider>,
    );
    await vi.waitFor(() => expect(deliver).toBeDefined());
    expect(channels).toEqual(['flags/ruleset']);
    deliver!({ version: '7' });
    expect(reloads).toEqual([{ only: ['ff'] }]);
    unmount();
    expect(deliver).toBeUndefined();
  });

  it('polls the flags prop by default and realtime={false} disables updates', () => {
    vi.useFakeTimers();
    try {
      const view = render(
        <InertiaFlagsProvider initialPage={{ props: { flags: { banner: 'snow' } } }}>
          <Banner />
        </InertiaFlagsProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(30_000);
      });
      expect(reloads).toEqual([{ only: ['flags'] }]);
      view.unmount();

      reloads.length = 0;
      const off = render(
        <InertiaFlagsProvider initialPage={{ props: {} }} realtime={false}>
          <Banner />
        </InertiaFlagsProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(60_000);
      });
      expect(reloads).toEqual([]);
      off.unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it('honours pollMs when polling', () => {
    vi.useFakeTimers();
    try {
      render(
        <InertiaFlagsProvider initialPage={{ props: {} }} pollMs={5000}>
          <Banner />
        </InertiaFlagsProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(5000);
      });
      expect(reloads).toEqual([{ only: ['flags'] }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns once and polls when a push transport is selected without its client', () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const view = render(
        <InertiaFlagsProvider initialPage={{ props: {} }} realtime="transmit" pollMs={1000}>
          <Banner />
        </InertiaFlagsProvider>,
      );
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(reloads.length).toBeGreaterThanOrEqual(2);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/^\[flags\].*transmit.*falling back to polling/);
      view.unmount();
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      const before = reloads.length;
      act(() => {
        vi.advanceTimersByTime(2000);
      });
      expect(reloads.length).toBe(before);
    } finally {
      warn.mockRestore();
      vi.useRealTimers();
    }
  });

  it('subscribes to a socket configured on the provider and reloads on ruleset events', async () => {
    let handler: ((message: unknown) => void) | undefined;
    const unsubscribe = vi.fn(async () => {});
    const socket: SocketLike = {
      connect: async () => {},
      channel: (name) => {
        expect(name).toBe('flags/ruleset');
        return {
          listen: (event, fn) => {
            expect(event).toBe('ruleset');
            handler = fn;
          },
          subscribe: async () => {},
          unsubscribe,
        };
      },
    };
    const { unmount } = render(
      <InertiaFlagsProvider initialPage={{ props: {} }} realtime={{ socket }}>
        <Banner />
      </InertiaFlagsProvider>,
    );
    await vi.waitFor(() => expect(handler).toBeDefined());
    act(() => handler!({ version: '9' }));
    expect(reloads).toEqual([{ only: ['flags'] }]);
    unmount();
    expect(unsubscribe).toHaveBeenCalled();
  });
});
