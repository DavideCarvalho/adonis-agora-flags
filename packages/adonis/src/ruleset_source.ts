import { emptyRuleset, type Ruleset } from '@adonis-agora/flags-core';
import type { FlagsStore } from './stores/store.js';

export interface SourceStatus {
  version: string;
  loadedAt: Date | null;
  lastError: string | null;
  /** Serving a ruleset loaded before the latest failure (last known good). */
  stale: boolean;
  /** How the source learns about changes right now. */
  mode: 'notify' | 'poll' | 'stream';
}

/**
 * Where a process gets its ruleset. Every implementation keeps the last ruleset it loaded and serves
 * it when the backing store or the control-plane is unreachable — evaluation never waits on I/O.
 */
export interface RulesetSource {
  start(): Promise<void>;
  current(): Ruleset;
  /** Reloads if the version moved. Resolves `true` when a new ruleset was loaded. */
  refresh(): Promise<boolean>;
  onChange(listener: (ruleset: Ruleset) => void): () => void;
  status(): SourceStatus;
  stop(): Promise<void>;
}

/**
 * Stable view of the ruleset source across live config reloads: consumers (realtime broadcasts,
 * control-plane streams, the manager) keep this instance and its listeners while a reload swaps the
 * underlying source. When the new source carries a different ruleset version its listeners are
 * notified once, as for any ruleset change.
 */
export class ReloadableRulesetSource implements RulesetSource {
  #inner: RulesetSource | undefined;
  #unsubscribe: (() => void) | undefined;
  #listeners = new Set<(ruleset: Ruleset) => void>();

  /** Points the view at `inner`, forwarding future changes; replaces the previous subscription. */
  replace(inner: RulesetSource) {
    const before = this.#inner?.current();
    this.#unsubscribe?.();
    this.#inner = inner;
    this.#unsubscribe = inner.onChange((ruleset) => this.#emit(ruleset));
    const after = inner.current();
    if (before && after && before.version !== after.version) this.#emit(after);
  }

  #emit(ruleset: Ruleset) {
    for (const listener of this.#listeners) {
      try {
        listener(ruleset);
      } catch {
        // A listener must never break reloading.
      }
    }
  }

  start(): Promise<void> {
    return this.#inner?.start() ?? Promise.resolve();
  }

  current(): Ruleset {
    return this.#inner?.current() ?? emptyRuleset('0');
  }

  refresh(): Promise<boolean> {
    return this.#inner?.refresh() ?? Promise.resolve(false);
  }

  onChange(listener: (ruleset: Ruleset) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  status(): SourceStatus {
    return (
      this.#inner?.status() ?? {
        version: '0',
        loadedAt: null,
        lastError: null,
        stale: false,
        mode: 'poll',
      }
    );
  }

  async stop(): Promise<void> {
    this.#unsubscribe?.();
    this.#unsubscribe = undefined;
    await this.#inner?.stop();
  }
}

abstract class BaseSource implements RulesetSource {
  protected ruleset: Ruleset = emptyRuleset('0');
  protected loadedAt: Date | null = null;
  protected lastError: string | null = null;
  #listeners = new Set<(ruleset: Ruleset) => void>();

  abstract start(): Promise<void>;
  abstract refresh(): Promise<boolean>;
  abstract stop(): Promise<void>;
  abstract status(): SourceStatus;

  current(): Ruleset {
    return this.ruleset;
  }

  onChange(listener: (ruleset: Ruleset) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  protected set(ruleset: Ruleset) {
    this.ruleset = ruleset;
    this.loadedAt = new Date();
    this.lastError = null;
    for (const listener of this.#listeners) {
      try {
        listener(ruleset);
      } catch {
        // A listener must never break reloading.
      }
    }
  }
}

/** A ruleset the app sets by hand (tests, `flags.fake()`, static configs). */
export class StaticSource extends BaseSource {
  constructor(ruleset: Ruleset = emptyRuleset('0')) {
    super();
    this.ruleset = ruleset;
    this.loadedAt = new Date();
  }

  async start() {}
  async refresh() {
    return false;
  }
  async stop() {}
  replace(ruleset: Ruleset) {
    this.set(ruleset);
  }
  status(): SourceStatus {
    return {
      version: this.ruleset.version,
      loadedAt: this.loadedAt,
      lastError: null,
      stale: false,
      mode: 'poll',
    };
  }
}

export interface StoreSourceOptions {
  environment: string;
  /**
   * Version poll interval (ms). Default 5000 when notifications are unavailable. While
   * notifications (`LISTEN`) are active this timer is disabled by default; set it explicitly to
   * poll anyway.
   */
  intervalMs?: number;
  /**
   * Fallback version poll interval (ms) while notifications (`LISTEN`) are active. Default 0:
   * notifications are the only refresh trigger. Set a positive value to cover missed
   * notifications (for example after a database connection drop).
   */
  notifyPollIntervalMs?: number;
  /**
   * Subscribe to change notifications (Postgres `LISTEN`) for near-instant propagation. Holds one
   * pool connection per process. Default `true` when the store supports it.
   */
  notify?: boolean;
  onError?: (error: unknown) => void;
}

/** Store-backed source for `standalone` and `control-plane` processes. */
export class StoreSource extends BaseSource {
  #timer: NodeJS.Timeout | undefined;
  #unlisten: (() => Promise<void>) | undefined;
  #refreshing: Promise<boolean> | undefined;

  constructor(
    private readonly store: FlagsStore & {
      listen?(onMessage: (payload: string) => void): Promise<() => Promise<void>>;
      canListen?: boolean;
    },
    private readonly options: StoreSourceOptions,
  ) {
    super();
  }

  async start(): Promise<void> {
    try {
      this.set(await this.store.readRuleset(this.options.environment));
    } catch (error) {
      this.#fail(error);
    }
    if (this.options.notify !== false && this.store.listen && this.store.canListen !== false) {
      try {
        this.#unlisten = await this.store.listen((payload) => {
          if (payload.startsWith(`${this.options.environment}:`)) void this.refresh();
        });
      } catch (error) {
        this.#fail(error);
      }
    }
    const interval =
      this.options.intervalMs ?? (this.#unlisten ? (this.options.notifyPollIntervalMs ?? 0) : 5000);
    if (interval > 0) {
      this.#timer = setInterval(() => void this.refresh(), interval);
      this.#timer.unref();
    }
  }

  refresh(): Promise<boolean> {
    this.#refreshing ??= this.#refresh().finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #refresh(): Promise<boolean> {
    try {
      const version = await this.store.version(this.options.environment);
      if (version === this.ruleset.version && this.loadedAt) {
        this.lastError = null;
        return false;
      }
      this.set(await this.store.readRuleset(this.options.environment));
      return true;
    } catch (error) {
      this.#fail(error);
      return false;
    }
  }

  #fail(error: unknown) {
    this.lastError = error instanceof Error ? error.message : String(error);
    this.options.onError?.(error);
  }

  status(): SourceStatus {
    return {
      version: this.ruleset.version,
      loadedAt: this.loadedAt,
      lastError: this.lastError,
      stale: this.lastError !== null && this.loadedAt !== null,
      mode: this.#unlisten ? 'notify' : 'poll',
    };
  }

  async stop(): Promise<void> {
    if (this.#timer) clearInterval(this.#timer);
    this.#timer = undefined;
    await this.#unlisten?.().catch(() => {});
    this.#unlisten = undefined;
  }
}
