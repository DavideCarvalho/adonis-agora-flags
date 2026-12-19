import { FlagsAdmin } from './admin.js';
import type { AnalyticsBackend } from './analytics/backend.js';
import { LucidBackend } from './analytics/lucid_backend.js';
import { serializeDeclarations } from './declare.js';
import type {
  ControlPlaneConfig,
  FactoryContext,
  FlagsConfig,
  ResolvedTenant,
  StandaloneConfig,
} from './define_config.js';
import {
  analytics as analyticsFactories,
  defineConfig,
  sinks as sinkFactories,
  validateConfig,
} from './define_config.js';
import { enrichers as builtInEnrichers, type Enricher, runEnrichers } from './enrichers.js';
import { EventBuffer } from './events/buffer.js';
import type { BrowserTokens } from './http/browser_tokens.js';
import { FlagsManager, type ManagerDeps } from './manager.js';
import { Relay } from './relay/relay.js';
import { LucidResultsCache, MemoryResultsCache, type ResultsCache } from './relay/results_cache.js';
import { FlagsWorker } from './relay/worker.js';
import { ReloadableRulesetSource, type RulesetSource, StoreSource } from './ruleset_source.js';
import { LucidSink } from './sinks/lucid_sink.js';
import type { Sink } from './sinks/sink.js';
import { assertSchemaName, inSchema, query, type SqlDatabase } from './sql.js';
import { LucidStore } from './stores/lucid_store.js';
import { MemoryStore } from './stores/memory_store.js';
import type { FlagsStore } from './stores/store.js';
import { PushEventTransport, tenantTransports } from './tenant_transports/index.js';
import type { RulesetChannel, TenantLinkContext, TenantPush } from './tenant_transports/types.js';
import { resolveTenantFields, type TenantSources } from './topology/authkit_tenant.js';
import { RemoteSource } from './topology/remote_source.js';
import { resolveTenantToken, type TokenSource } from './topology/token.js';
import { ControlPlaneAddress } from './topology/url.js';
import { DbTransport } from './transports/db_transport.js';
import { MemoryTransport } from './transports/memory_transport.js';
import type { Transport } from './transports/transport.js';
import { UsageCounter } from './usage.js';

export interface Logger {
  info?(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export type Topology = 'standalone' | 'control-plane' | 'tenant';
export type Role = 'all' | 'api' | 'worker';

/** Everything a flags deployment is made of, built from `config/flags.ts`. */
export interface FlagsRuntime {
  config: FlagsConfig;
  topology: Topology;
  role: Role;
  manager: FlagsManager;
  source: RulesetSource;
  admin?: FlagsAdmin;
  store?: FlagsStore;
  transport?: Transport;
  sinks: Map<string, Sink>;
  relay?: Relay;
  analytics?: AnalyticsBackend;
  resultsCache?: ResultsCache;
  worker?: FlagsWorker;
  buffer?: EventBuffer;
  usage?: UsageCounter;
  enrichers: Enricher[];
  /** Tenant only: how it authenticates to the control-plane. */
  token?: TokenSource;
  /** Control-plane only: tenant ingestion (HTTP routes and brokers), set by the provider. */
  controlPlane?: { readonly links: ReadonlyArray<{ driver: string; check?(): Promise<void> }> };
  /** Tenant only: `tenant.url`, resolved on first use (shared by every channel). */
  controlPlaneUrl?: ControlPlaneAddress;
  /** Tenant only: its push and watch channels to the control-plane. */
  tenantLinks?: { push: TenantPush; watch: RulesetChannel };
  /** Tenant only: where `tenant.url`/`token`/`partition` came from (explicit, or authkit-client). */
  tenantSources?: TenantSources;
  /** Issues browser tokens, when `browser` is configured (set by the provider). */
  browser?: BrowserTokens | undefined;
  /**
   * Reloads `config/flags.ts` in place: the runtime and manager instances stay the same. Without
   * an argument the config source is resolved again; pass a config to apply one directly. Invalid
   * configs throw and the current config keeps working.
   */
  reload(nextConfig?: FlagsConfig): Promise<FlagsConfig>;
  close(): Promise<void>;
}

export interface RuntimeOptions {
  logger?: Logger;
  /** Called after a ruleset change applied in this process (to notify browsers, etc.). */
  onApplied?: (environment: string, version: string) => void;
  /** Start timers (source polling, buffer, usage, in-process worker). Default `true`. */
  start?: boolean;
  /** Whether this process runs the in-process worker loop. Decided by the provider. */
  runWorker?: boolean;
  /**
   * Hold a connection for Postgres `LISTEN` (instant ruleset changes). Default `true`; the provider
   * turns it off in ace commands and the REPL: a held connection keeps Lucid from closing its
   * pool, so `node ace migration:run` and friends would never exit.
   */
  listen?: boolean;
  /**
   * The app's container. On a tenant, `@adonis-agora/authkit-client`'s `'authkit.client'` binding
   * (its `tenantOf`) fills the `tenant` fields config/flags.ts leaves out.
   */
  container?: unknown;
  /**
   * Resolves the config source again when `reload()` is called without an argument (the provider
   * passes the `config/flags.ts` source, so a configProvider is resolved again).
   */
  source?: () => FlagsConfig | Promise<FlagsConfig>;
  /**
   * Provider-owned reload entry point. When set, `runtime.reload()` and `manager.reload()`
   * delegate here so background work, realtime, the control plane and console commands are
   * rewired around the swap. Direct `createRuntime()` callers get the default reload below.
   */
  reload?: (runtime: FlagsRuntime, nextConfig?: FlagsConfig) => Promise<FlagsConfig>;
}

/** The config-dependent resources of one runtime generation (replaced atomically on reload). */
export interface RuntimeGeneration {
  config: FlagsConfig;
  topology: Topology;
  role: Role;
  source: RulesetSource;
  managerDeps: ManagerDeps;
  admin?: FlagsAdmin;
  store?: FlagsStore;
  transport?: Transport;
  sinks: Map<string, Sink>;
  relay?: Relay;
  analytics?: AnalyticsBackend;
  resultsCache?: ResultsCache;
  worker?: FlagsWorker;
  buffer?: EventBuffer;
  usage?: UsageCounter;
  enrichers: Enricher[];
  token?: TokenSource;
  controlPlaneUrl?: ControlPlaneAddress;
  tenantLinks?: { push: TenantPush; watch: RulesetChannel };
  tenantSources?: TenantSources;
  /** Starts this generation's timers/source (if the runtime was built with `start !== false`). */
  start(): Promise<void>;
  /** Stops timers and closes this generation's clients; safe to call more than once. */
  close(): Promise<void>;
}

interface RuntimeState {
  proxy: ReloadableRulesetSource;
  manager: FlagsManager;
  ctx: FactoryContext;
  options: RuntimeOptions;
  current: RuntimeGeneration;
  closed: boolean;
}

const runtimeStates = new WeakMap<FlagsRuntime, RuntimeState>();

/** Resolves defaults that depend on what is installed (`lucid` when available, else memory). */
async function lucidAvailable(ctx: FactoryContext): Promise<boolean> {
  try {
    await ctx.db();
    return true;
  } catch (error) {
    // A misconfiguration (a `schema` the database cannot honour) must not fall back to memory.
    if ((error as { flagsConfigError?: boolean }).flagsConfigError) throw error;
    return false;
  }
}

/** Opens a tenant's push and watch channels from `tenant.transport` / `tenant.watch`. */
async function openTenantLinks(
  tenant: ResolvedTenant,
  url: ControlPlaneAddress | undefined,
  token: TokenSource,
  ctx: FactoryContext,
  logger: Logger | undefined,
): Promise<{ push: TenantPush; watch: RulesetChannel }> {
  const pushDriver = tenant.transport ?? tenantTransports.http();
  const watchDriver =
    tenant.watch ??
    (pushDriver.canWatch && pushDriver.watch ? pushDriver : tenantTransports.http());
  if (!watchDriver.canWatch || !watchDriver.watch) {
    throw new Error(
      `[flags] tenant.watch: the "${watchDriver.driver}" transport cannot carry the ruleset`,
    );
  }
  const linkCtx: TenantLinkContext = {
    app: ctx.app,
    url,
    partition: tenant.partition,
    token,
    capabilities: tenant.capabilities,
    logger,
    redis: (connection) => ctx.redis(connection),
  };
  const push = await pushDriver.push(linkCtx);
  const watch = await watchDriver.watch(linkCtx);
  return { push, watch };
}

/**
 * Builds (but does not start) one config-dependent generation of the runtime. Used by
 * `createRuntime` and by `reload()`/the provider: building a reloaded generation first means an
 * invalid config or a factory failure can be discarded without touching the current one.
 */
export async function buildRuntimeGeneration(
  configInput: FlagsConfig,
  ctx: FactoryContext,
  options: RuntimeOptions,
  managerSource: RulesetSource,
): Promise<RuntimeGeneration> {
  validateConfig(configInput);
  // A tenant's url/token/partition: explicit, else authkit-client's `tenantOf` (field by field).
  let config = configInput;
  let tenantSources: TenantSources | undefined;
  if (config.topology === 'tenant') {
    const resolved = await resolveTenantFields(config.tenant, {
      container: options.container,
      browser: !!config.browser,
    });
    tenantSources = resolved.sources;
    config = { ...config, tenant: resolved.tenant };
  }
  const topology: Topology = config.topology ?? 'standalone';
  const schema = (config as { schema?: string }).schema;
  if (schema) {
    assertSchemaName(schema);
    // Every factory (store, transport, sinks, analytics) gets clients bound to the schema. A client
    // that cannot honour it (SQLite) fails here, loudly, not later as "no database".
    const db = ctx.db.bind(ctx);
    ctx = {
      ...ctx,
      db: async (connection) => {
        const client = await db(connection);
        try {
          return inSchema(client, schema);
        } catch (error) {
          throw Object.assign(error as Error, { flagsConfigError: true });
        }
      },
    };
  }
  const role: Role = config.role ?? 'all';
  const environment = config.environment ?? 'production';
  const app =
    config.topology === 'tenant'
      ? (config.tenant as ResolvedTenant).partition
      : (config.app ?? ctx.appName ?? 'app');
  const logger = options.logger;
  const declarations = config.flags;
  // A tenant's exposures and tracks reach the control plane, which emits them (with `app`): by
  // default the tenant leaves them to it, so nothing is recorded twice.
  const diagnostics =
    config.topology === 'tenant'
      ? builtInEnrichers.diagnostics({
          app,
          ...(config.diagnostics === 'local' ? {} : { skip: ['exposure', 'track'] }),
        })
      : builtInEnrichers.diagnostics();
  const enricherList = [diagnostics, ...(config.enrichers ?? [])];
  for (const enricher of enricherList) await enricher.setup?.();

  if (config.topology === 'tenant') {
    const tenant = config.tenant as ResolvedTenant;
    const token = resolveTenantToken(tenant.token);
    const controlPlaneUrl =
      tenant.url !== undefined ? new ControlPlaneAddress(tenant.url) : undefined;
    const links = await openTenantLinks(tenant, controlPlaneUrl, token, ctx, logger);
    const source = new RemoteSource({
      channel: links.watch,
      ...(tenant.snapshotPath ? { snapshotPath: tenant.snapshotPath } : {}),
      // The ruleset stream (or a broker subscription) is held only by processes that serve: an
      // ace command, the REPL or a console app fetches the ruleset once and polls (unref'd), so it
      // exits on its own (§12).
      ...(options.listen === false
        ? { stream: false }
        : tenant.stream !== undefined
          ? { stream: tenant.stream }
          : {}),
      ...(tenant.intervalMs !== undefined ? { intervalMs: tenant.intervalMs } : {}),
      onError: (error) => logger?.warn(`[flags] control-plane: ${(error as Error).message}`),
    });
    const transport = new PushEventTransport(links.push);
    const buffer = new EventBuffer(transport, {
      ...config.events?.buffer,
      onError: (error) =>
        logger?.warn(`[flags] sending events failed: ${(error as Error).message}`),
    });
    const post = (kind: 'usage' | 'declarations', body: unknown) => links.push.send(kind, body);
    const usage =
      config.usage === false
        ? undefined
        : new UsageCounter(
            environment,
            (rows) => post('usage', { rows }),
            (error) => logger?.warn(`[flags] usage flush failed: ${(error as Error).message}`),
          );
    let closed = false;
    let started = false;
    let retry: NodeJS.Timeout | undefined;
    const publish = (delay: number) => {
      if (closed) return;
      void post('declarations', { declarations: serializeDeclarations(declarations) }).catch(
        (error) => {
          if (closed) return;
          if (delay === 1000) {
            logger?.warn(
              `[flags] publishing declarations failed (retrying): ${(error as Error).message}`,
            );
          }
          retry = setTimeout(() => publish(Math.min(delay * 2, 60_000)), delay);
          retry.unref?.();
        },
      );
    };
    const start = async () => {
      if (started || closed) return;
      started = true;
      await source.start();
      buffer.start();
      usage?.start();
      // Tell the control-plane what this app declares, so its console knows the flags exist (and
      // which flags this app's browsers may see). Retried with a backoff until it lands: a tenant
      // that boots before its control plane must not stay undeclared.
      publish(1000);
    };
    const close = async () => {
      if (closed) return;
      closed = true;
      if (retry) clearTimeout(retry);
      retry = undefined;
      await source.stop();
      await buffer.close();
      await usage?.close();
      await links.push.close?.();
    };
    const managerDeps: ManagerDeps = {
      app,
      environment,
      declarations,
      source: managerSource,
      buffer,
      transport,
      enrichers: enricherList,
      ...(usage ? { usage } : {}),
      ...(config.attributes ? { attributes: config.attributes } : {}),
      ...(logger ? { logger } : {}),
    };
    return {
      config,
      topology,
      role,
      source,
      managerDeps,
      transport,
      sinks: new Map(),
      buffer,
      ...(usage ? { usage } : {}),
      enrichers: enricherList,
      token,
      ...(controlPlaneUrl ? { controlPlaneUrl } : {}),
      tenantLinks: links,
      ...(tenantSources ? { tenantSources } : {}),
      start,
      close,
    };
  }

  const owned = config as
    | StandaloneConfig<Record<string, never>>
    | ControlPlaneConfig<Record<string, never>>;
  const hasLucid = await lucidAvailable(ctx);
  const sinkMap = new Map<string, Sink>();
  let transport: Transport | undefined;
  let analyticsBackend: AnalyticsBackend | undefined;
  try {
    const store: FlagsStore = owned.store
      ? await owned.store(ctx)
      : hasLucid
        ? await (async () =>
            new LucidStore(await ctx.db(), {
              autoCreateSchema: ctx.autoCreateSchema,
              partitionEvents: ctx.partitionEvents,
            }))()
        : new MemoryStore();
    if (!owned.store && !hasLucid) {
      logger?.warn(
        '[flags] @adonisjs/lucid is not configured: flags live in memory and reset on restart',
      );
    }
    await store.setup?.();

    const usesLucidStore = store instanceof LucidStore;
    transport = owned.transport
      ? await owned.transport(ctx)
      : usesLucidStore
        ? new DbTransport((store as LucidStore).db, {
            autoCreateSchema: ctx.autoCreateSchema,
            partitionEvents: ctx.partitionEvents,
          })
        : new MemoryTransport();
    await transport.setup?.();
    if (!transport.capabilities.durable) {
      logger?.warn(
        `[flags] the "${transport.name}" transport is not durable: undelivered events are lost on restart`,
      );
    }

    const sinkFactories_ =
      owned.sinks ?? (usesLucidStore ? { warehouse: sinkFactories.lucid() } : {});
    for (const [name, factory] of Object.entries(sinkFactories_)) {
      const sink = await factory(ctx);
      await sink.setup?.();
      sinkMap.set(name, sink);
    }
    transport.attachSinks?.(sinkMap);

    const lucidSink = [...sinkMap.values()].find(
      (sink): sink is LucidSink => sink instanceof LucidSink,
    );
    analyticsBackend = owned.analytics
      ? await owned.analytics(ctx)
      : lucidSink
        ? new LucidBackend(lucidSink.db)
        : undefined;
    void analyticsFactories;

    const resultsCache: ResultsCache = usesLucidStore
      ? new LucidResultsCache((store as LucidStore).db)
      : new MemoryResultsCache();

    const source = new StoreSource(store, {
      environment,
      ...(owned.refresh?.intervalMs !== undefined ? { intervalMs: owned.refresh.intervalMs } : {}),
      ...(options.listen === false
        ? { notify: false }
        : owned.refresh?.notify !== undefined
          ? { notify: owned.refresh.notify }
          : {}),
      onError: (error) =>
        logger?.warn(`[flags] reloading the ruleset failed: ${(error as Error).message}`),
    });

    const buffer = new EventBuffer(transport, {
      ...config.events?.buffer,
      onError: (error) =>
        logger?.warn(`[flags] publishing events failed: ${(error as Error).message}`),
    });
    const usage =
      config.usage === false
        ? undefined
        : new UsageCounter(
            environment,
            (rows) => store.recordUsage(rows),
            (error) => logger?.warn(`[flags] usage flush failed: ${(error as Error).message}`),
            app,
          );

    const admin = new FlagsAdmin(store, {
      environment,
      declarations,
      metrics: Object.keys(owned.metrics ?? {}),
      ...(owned.approvals ? { approvals: owned.approvals } : {}),
      ...(owned.authorize
        ? { authorize: owned.authorize }
        : config.identity?.can
          ? { authorize: config.identity.can.bind(config.identity) }
          : {}),
      onApplied: (env, version, applied) => {
        if (env === environment) void managerSource.refresh();
        const { change, actor, changeRequestId } = applied;
        runEnrichers(enricherList, (e) =>
          e.onChange?.({
            environment: env,
            version,
            entity: change.entity,
            ...(change.key !== undefined ? { key: change.key } : {}),
            deleted: change.value === null,
            actor,
            ...(changeRequestId ? { changeRequestId } : {}),
          }),
        );
        options.onApplied?.(env, version);
      },
    });

    const sticky =
      owned.sticky && lucidSink
        ? async (subject: string) => {
            const rows = await query<{ flag: string; variant: string }>(
              lucidSink.db,
              "SELECT flag, variant FROM flags_exposures WHERE environment = ? AND subject = ? AND variant <> '__holdout__'",
              [environment, subject],
            );
            return Object.fromEntries(rows.map((row) => [row.flag, row.variant]));
          }
        : undefined;
    if (owned.sticky && !lucidSink)
      logger?.warn('[flags] sticky assignments need the lucid sink; they are off');

    const relay =
      transport.consume && sinkMap.size > 0
        ? new Relay(transport, sinkMap, {
            ...(owned.relay?.batchSize !== undefined ? { batchSize: owned.relay.batchSize } : {}),
            ...(owned.relay?.leaseMs !== undefined ? { leaseMs: owned.relay.leaseMs } : {}),
          })
        : undefined;

    const worker = new FlagsWorker({
      ...(relay ? { relay } : {}),
      ...(owned.relay?.intervalMs !== undefined ? { relayIntervalMs: owned.relay.intervalMs } : {}),
      admin,
      source,
      environment,
      ...(owned.resultsEnvironments ? { resultsEnvironments: owned.resultsEnvironments } : {}),
      ...(analyticsBackend ? { analytics: analyticsBackend } : {}),
      resultsCache,
      ...(owned.metrics ? { metrics: owned.metrics } : {}),
      ...(owned.experiments ? { experiments: owned.experiments } : {}),
      ...(owned.resultsIntervalMs !== undefined
        ? { resultsIntervalMs: owned.resultsIntervalMs }
        : {}),
      transport,
      ...(transport instanceof DbTransport ? { eventsDb: transport.db } : {}),
      ...(owned.retentionDays !== undefined ? { retentionDays: owned.retentionDays } : {}),
      ...(logger ? { logger } : {}),
    });

    const managerDeps: ManagerDeps = {
      app,
      environment,
      declarations,
      source: managerSource,
      buffer,
      transport,
      enrichers: enricherList,
      ...(usage ? { usage } : {}),
      ...(sticky ? { sticky } : {}),
      ...(config.attributes ? { attributes: config.attributes } : {}),
      admin,
      results: (experiment, env) => resultsCache.get(env ?? environment, experiment),
      forget: async (subject) => {
        for (const sink of sinkMap.values()) await sink.forget?.(subject);
        if (transport instanceof DbTransport) {
          await transport.db.rawQuery('DELETE FROM flags_events WHERE subject = ?', [subject]);
        }
      },
      ...(logger ? { logger } : {}),
    };

    let closed = false;
    let started = false;
    const start = async () => {
      if (started || closed) return;
      started = true;
      await source.start();
      buffer.start();
      usage?.start();
      if (options.runWorker) worker.start();
    };
    const close = async () => {
      if (closed) return;
      closed = true;
      await worker.stop();
      await source.stop();
      await buffer.close();
      await usage?.close();
      for (const sink of sinkMap.values()) await sink.close?.();
      await analyticsBackend?.close?.();
      await transport!.close?.();
    };

    return {
      config,
      topology,
      role,
      source,
      managerDeps,
      admin,
      store,
      transport,
      sinks: sinkMap,
      ...(relay ? { relay } : {}),
      ...(analyticsBackend ? { analytics: analyticsBackend } : {}),
      resultsCache,
      worker,
      buffer,
      ...(usage ? { usage } : {}),
      enrichers: enricherList,
      start,
      close,
    };
  } catch (error) {
    for (const sink of sinkMap.values()) await sink.close?.().catch(() => {});
    await analyticsBackend?.close?.().catch(() => {});
    await transport?.close?.().catch(() => {});
    throw error;
  }
}

/** Fields of the runtime replaced together whenever a new generation is swapped in. */
const GENERATION_KEYS = [
  'config',
  'topology',
  'role',
  'admin',
  'store',
  'transport',
  'sinks',
  'relay',
  'analytics',
  'resultsCache',
  'worker',
  'buffer',
  'usage',
  'enrichers',
  'token',
  'controlPlaneUrl',
  'tenantLinks',
  'tenantSources',
] as const;

function assignGeneration(runtime: FlagsRuntime, generation: RuntimeGeneration) {
  const target = runtime as unknown as Record<string, unknown>;
  const source = generation as unknown as Record<string, unknown>;
  for (const key of GENERATION_KEYS) {
    if (source[key] === undefined) delete target[key];
    else target[key] = source[key];
  }
}

function swapGeneration(runtime: FlagsRuntime, generation: RuntimeGeneration): RuntimeGeneration {
  const state = runtimeStates.get(runtime);
  if (!state) throw new Error('[flags] this runtime cannot be reloaded');
  const previous = state.current;
  state.current = generation;
  assignGeneration(runtime, generation);
  state.manager.deps = generation.managerDeps;
  // Replace the source view last: its first notification (if the ruleset version moved) reaches
  // listeners that already see the new config fields.
  state.proxy.replace(generation.source);
  return previous;
}

/**
 * Builds (but does not start) a new generation for an existing runtime, using the same factory
 * context/options unless `ctx` overrides it (the provider passes a context derived from the new
 * config). Nothing on the live runtime changes: callers may start the generation, then
 * {@link swapRuntimeGeneration}; if anything throws, close the generation and the old one is
 * untouched.
 */
export function stageRuntimeGeneration(
  runtime: FlagsRuntime,
  config: FlagsConfig,
  ctx?: FactoryContext,
): Promise<RuntimeGeneration> {
  const state = runtimeStates.get(runtime);
  if (!state) throw new Error('[flags] this runtime cannot be reloaded');
  if (state.closed)
    throw new Error('[@adonis-agora/flags] cannot reload a runtime that has been closed');
  return buildRuntimeGeneration(config, ctx ?? state.ctx, state.options, state.proxy);
}

/**
 * Makes `generation` the live one in place: runtime fields, manager deps and the stable source view
 * point at it; the previous generation is returned so the caller can close it after rewiring.
 * Synchronous, so readers either see the whole old config or the whole new one.
 */
export function swapRuntimeGeneration(
  runtime: FlagsRuntime,
  generation: RuntimeGeneration,
): RuntimeGeneration {
  return swapGeneration(runtime, generation);
}

/** Builds (and starts) the runtime. Shared by the provider, the commands and the tests. */
export async function createRuntime(
  config: FlagsConfig,
  ctx: FactoryContext,
  options: RuntimeOptions = {},
): Promise<FlagsRuntime> {
  const proxy = new ReloadableRulesetSource();
  const generation = await buildRuntimeGeneration(config, ctx, options, proxy);
  proxy.replace(generation.source);

  const runtime = {} as FlagsRuntime;
  assignGeneration(runtime, generation);
  runtime.source = proxy;

  const manager = new FlagsManager(generation.managerDeps);
  runtime.manager = manager;

  const state: RuntimeState = {
    proxy,
    manager,
    ctx,
    options,
    current: generation,
    closed: false,
  };
  runtimeStates.set(runtime, state);

  runtime.reload = async (nextConfig?: FlagsConfig): Promise<FlagsConfig> => {
    if (options.reload) return options.reload(runtime, nextConfig);
    if (state.closed)
      throw new Error('[@adonis-agora/flags] cannot reload a runtime that has been closed');
    let input = nextConfig;
    if (input === undefined) {
      if (!options.source) {
        throw new Error(
          '[flags] reload() without a config needs a config source: export a configProvider from config/flags.ts or pass the next config',
        );
      }
      input = await options.source();
    }
    const next = defineConfig(input as FlagsConfig);
    const staged = await stageRuntimeGeneration(runtime, next);
    try {
      if (options.start !== false) await staged.start();
    } catch (error) {
      await staged.close().catch(() => {});
      throw error;
    }
    const previous = swapRuntimeGeneration(runtime, staged);
    await previous.close().catch((error) => {
      options.logger?.warn(
        `[flags] closing the previous runtime generation failed: ${(error as Error).message}`,
      );
    });
    return staged.config;
  };

  runtime.close = async () => {
    if (state.closed) return;
    state.closed = true;
    await state.current.close();
  };

  manager.bindReload((nextConfig) => runtime.reload(nextConfig));

  if (options.start !== false) await generation.start();
  return runtime;
}

/** A database for factories, from a Lucid `Database` (or anything with `connection()`). */
export function lucidContext(
  db: { connection(name?: string): SqlDatabase } | undefined,
  options: Partial<
    Pick<FactoryContext, 'autoCreateSchema' | 'partitionEvents' | 'redis' | 'app'>
  > = {},
): FactoryContext {
  return {
    async db(connection?: string) {
      if (!db) throw new Error('@adonisjs/lucid is not available');
      return db.connection(connection);
    },
    redis:
      options.redis ??
      (async () => {
        throw new Error('no redis connection available');
      }),
    autoCreateSchema: options.autoCreateSchema ?? true,
    partitionEvents: options.partitionEvents ?? false,
    ...(options.app ? { app: options.app } : {}),
  };
}
