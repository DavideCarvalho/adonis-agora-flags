import { configProvider } from '@adonisjs/core';
import { IgnitorFactory } from '@adonisjs/core/factories';
import type { ApplicationService } from '@adonisjs/core/types';
import { afterEach, describe, expect, it } from 'vitest';
import { flag } from '../../src/declare.js';
import { defineConfig, stores, transports } from '../../src/define_config.js';
import type { FlagsManager } from '../../src/manager.js';
import { createRuntime, type FlagsRuntime, lucidContext } from '../../src/runtime.js';
import { quietLogger } from '../helpers.js';

const BASE_URL = new URL('./tmp/', import.meta.url);

function baseFlags(app = 'shop') {
  return {
    app,
    flags: {
      new_player: flag.boolean({ default: false, client: true }),
      beta_page: flag.boolean({ default: false }),
    },
    store: stores.memory({ production: { flags: {} }, staging: { flags: {} } }),
    transport: transports.memory(),
    dispatcher: 'in-process',
  } as const;
}

async function bootApp(flags: unknown) {
  const ignitor = new IgnitorFactory()
    .merge({
      rcFileContents: { providers: [() => import('../../providers/flags_provider.js')] },
      config: { flags },
    })
    .withCoreConfig()
    .withCoreProviders()
    .create(BASE_URL);
  const app = ignitor.createApp('web') as ApplicationService;
  await app.init();
  await app.boot();
  return app;
}

describe('live config reload', () => {
  let app: ApplicationService | undefined;

  afterEach(async () => {
    await app?.terminate();
    app = undefined;
  });

  it('keeps plain config objects working (no configProvider)', async () => {
    app = await bootApp(defineConfig(baseFlags('plain')));
    const manager = (await app.container.make('flags.manager')) as FlagsManager;
    const runtime = (await app.container.make('flags.runtime')) as FlagsRuntime;
    expect(manager.app).toBe('plain');
    expect(runtime.config.app).toBe('plain');
    await runtime.admin!.turnOn('beta_page', { id: 'test' });
    await manager.refresh();
    expect(await manager.for('u1').enabled('beta_page')).toBe(true);
  });

  it('boots with a configProvider and reload() re-resolves the source in place', async () => {
    let calls = 0;
    let current: Record<string, unknown> = baseFlags('shop-a');
    app = await bootApp(
      configProvider.create(async () => {
        calls += 1;
        return current;
      }),
    );
    const manager = (await app.container.make('flags.manager')) as FlagsManager;
    const runtime = (await app.container.make('flags.runtime')) as FlagsRuntime;
    const source = runtime.source;
    expect(calls).toBe(1);
    expect(manager.app).toBe('shop-a');
    expect(manager.environment).toBe('production');
    expect(await manager.for('u1').enabled('new_player')).toBe(false);

    current = {
      ...baseFlags('shop-b'),
      environment: 'staging',
      flags: {
        new_player: flag.boolean({ default: true, client: true }),
        beta_page: flag.boolean({ default: false }),
      },
    };
    const next = await manager.reload();

    expect(calls).toBe(2);
    expect(next).toBe(runtime.config);
    expect(runtime.config.app).toBe('shop-b');
    expect(manager.app).toBe('shop-b');
    expect(manager.environment).toBe('staging');
    expect(await manager.for('u1').enabled('new_player')).toBe(true);
    // The singleton instances and the source view stay the same across the reload.
    expect(await app.container.make('flags.manager')).toBe(manager);
    expect(await app.container.make('flags.runtime')).toBe(runtime);
    expect(runtime.source).toBe(source);
  });

  it('reload(config) applies a direct config and invalid configs keep the previous one', async () => {
    let current: Record<string, unknown> = baseFlags('shop-a');
    app = await bootApp(configProvider.create(async () => current));
    const manager = (await app.container.make('flags.manager')) as FlagsManager;
    const runtime = (await app.container.make('flags.runtime')) as FlagsRuntime;

    const direct = await runtime.reload(
      defineConfig({
        ...baseFlags('direct'),
        flags: {
          new_player: flag.boolean({ default: true, client: true }),
          beta_page: flag.boolean({ default: false }),
        },
      }),
    );
    expect(direct.app).toBe('direct');
    expect(manager.app).toBe('direct');
    expect(await manager.for('u1').enabled('new_player')).toBe(true);

    current = { topology: 'control-plane', flags: {} };
    await expect(manager.reload()).rejects.toThrow(/verifyTenant/);
    expect(manager.app).toBe('direct');
    expect(runtime.config.app).toBe('direct');
    expect(await manager.for('u1').enabled('new_player')).toBe(true);

    // A factory failure while building the next generation also leaves the previous one serving.
    current = {
      ...baseFlags('broken'),
      store: () => {
        throw new Error('store unavailable');
      },
    };
    await expect(manager.reload()).rejects.toThrow(/store unavailable/);
    expect(manager.app).toBe('direct');
    expect(manager.environment).toBe('production');
    expect(runtime.config.app).toBe('direct');
    expect(await manager.for('u1').enabled('new_player')).toBe(true);
  });

  it('rejects reloading the boot-only topology and keeps the previous config', async () => {
    app = await bootApp(defineConfig(baseFlags('shop')));
    const manager = (await app.container.make('flags.manager')) as FlagsManager;
    const runtime = (await app.container.make('flags.runtime')) as FlagsRuntime;

    await expect(
      runtime.reload(
        defineConfig({
          topology: 'tenant',
          flags: {},
          tenant: { auto: false, url: 'http://flags.local', token: 'token', partition: 'shop' },
        }),
      ),
    ).rejects.toThrow(/cannot switch topology/);
    expect(manager.app).toBe('shop');
    expect(runtime.config.topology).toBeUndefined();
  });
});

describe('createRuntime reload', () => {
  it('reloads a direct config in place and keeps the manager/source singletons', async () => {
    const runtime = await createRuntime(
      defineConfig(baseFlags('standalone-a')),
      lucidContext(undefined),
      { logger: quietLogger, start: false, runWorker: false },
    );
    const manager = runtime.manager;
    const source = runtime.source;
    expect(await manager.for('u1').enabled('new_player')).toBe(false);

    const next = await manager.reload(
      defineConfig({
        ...baseFlags('standalone-b'),
        environment: 'staging',
        flags: {
          new_player: flag.boolean({ default: true, client: true }),
          beta_page: flag.boolean({ default: false }),
        },
      }),
    );

    expect(next.app).toBe('standalone-b');
    expect(runtime.config.app).toBe('standalone-b');
    expect(runtime.manager).toBe(manager);
    expect(runtime.source).toBe(source);
    expect(manager.environment).toBe('staging');
    expect(await manager.for('u1').enabled('new_player')).toBe(true);
    await runtime.close();
  });

  it('reload() without a config re-resolves a supplied source', async () => {
    let current: Record<string, unknown> = baseFlags('source-a');
    const runtime = await createRuntime(
      defineConfig(baseFlags('source-a')),
      lucidContext(undefined),
      {
        logger: quietLogger,
        start: false,
        runWorker: false,
        source: async () => current as never,
      },
    );
    current = {
      ...baseFlags('source-b'),
      flags: {
        new_player: flag.boolean({ default: true, client: true }),
        beta_page: flag.boolean({ default: false }),
      },
    };
    await runtime.reload();
    expect(runtime.config.app).toBe('source-b');
    expect(await runtime.manager.for('u1').enabled('new_player')).toBe(true);
    await runtime.close();
  });

  it('reload() without a config rejects when there is no source, and invalid configs keep working', async () => {
    const runtime = await createRuntime(
      defineConfig(baseFlags('standalone')),
      lucidContext(undefined),
      {
        logger: quietLogger,
        start: false,
        runWorker: false,
      },
    );
    await expect(runtime.reload()).rejects.toThrow(/needs a config source/);
    await expect(runtime.reload({ topology: 'control-plane', flags: {} } as never)).rejects.toThrow(
      /verifyTenant/,
    );
    expect(runtime.config.app).toBe('standalone');
    expect(await runtime.manager.for('u1').enabled('new_player')).toBe(false);
    await runtime.close();
  });
});
