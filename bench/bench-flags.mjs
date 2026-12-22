#!/usr/bin/env node
/**
 * Reproducible idle-command benchmark for adonis-flags.
 *
 * Measures against a real Redis 7 and a real Postgres:
 *  1. Control-plane idle: LucidStore + StoreSource with LISTEN + FlagsWorker relaying over
 *     RedisTransport to one sink. Counts Redis commands/s and Postgres statements/s over a window.
 *  2. Tenant Redis transport control-plane idle: RedisControlPlaneLink consuming its inbox over a
 *     fixed window. Counts Redis commands/s.
 *  3. Tenant Redis ruleset push storm: 1 control-plane link + 3 tenant RemoteSource replicas that
 *     re-announce every second (refreshMs=1000) over a fixed window. Counts Redis commands/s.
 *  4. Relay drain of 500 events: billable commands per drain and wall-clock ops/s, 5 interleaved
 *     baseline/branch rounds.
 *
 * Usage (from the branch worktree, after building both roots):
 *   node bench/bench-flags.mjs --redis redis://127.0.0.1:6379 \
 *     --pg postgres://postgres@127.0.0.1:5432/flags \
 *     --baseline /path/to/baseline --branch /path/to/branch
 * Run wall-clock rounds under `flock /tmp/perfaudit-bench.lock -c '...'`.
 */
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function cliArg(name, fallback) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : fallback;
}

const redisUrl = cliArg('--redis', 'redis://127.0.0.1:6379');
const pgUrl = cliArg('--pg', 'postgres://postgres@127.0.0.1:5432/flags');
const cpSeconds = Number(cliArg('--cp-seconds', '65'));
const cpLinkSeconds = Number(cliArg('--cp-link-seconds', '30'));
const stormSeconds = Number(cliArg('--storm-seconds', '12'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const FREE = new Set([
  'ping',
  'info',
  'config',
  'quit',
  'auth',
  'hello',
  'select',
  'command',
  'client',
]);

function parseStats(info) {
  const out = {};
  for (const line of info.split('\n')) {
    const m = /^cmdstat_([^:]+):calls=(\d+)/.exec(line.trim());
    if (m) out[m[1]] = Number(m[2]);
  }
  return out;
}

function billable(stats) {
  let total = 0;
  for (const [cmd, calls] of Object.entries(stats)) {
    if (!FREE.has(cmd.split('|')[0])) total += calls;
  }
  return total;
}

function breakdown(stats) {
  return Object.fromEntries(
    Object.entries(stats)
      .filter(([cmd]) => !FREE.has(cmd.split('|')[0]))
      .sort((a, b) => b[1] - a[1]),
  );
}

async function loadRoot(root) {
  const require = createRequire(path.join(root, 'packages/adonis/package.json'));
  const dep = async (spec) => {
    const resolved = require.resolve(spec);
    return import(pathToFileURL(resolved).href);
  };
  const mod = (rel) => import(pathToFileURL(path.join(root, 'packages/adonis/dist/src', rel)).href);
  return {
    require,
    dep,
    index: await mod('index.js'),
    rulesetSource: await mod('ruleset_source.js'),
    worker: await mod('relay/worker.js'),
    relay: await mod('relay/relay.js'),
    redisTransport: await mod('transports/redis_transport.js'),
    tenantRedis: await mod('tenant_transports/redis.js'),
    remoteSource: await mod('topology/remote_source.js'),
  };
}

const quietLogger = { info() {}, warn() {}, error() {} };

async function createPgClient(root) {
  const { dep } = await loadRoot(root);
  const pg = await dep('pg');
  const Client = pg.Client ?? pg.default?.Client;
  const client = new Client({ connectionString: pgUrl });
  await client.connect();
  return client;
}

async function createDatabase(root) {
  const { dep } = await loadRoot(root);
  const { Database } = await dep('@adonisjs/lucid/database');
  const { Emitter } = await dep('@adonisjs/core/events');
  const { AppFactory } = await dep('@adonisjs/core/factories/app');
  const { LoggerFactory } = await dep('@adonisjs/core/factories/logger');
  const app = new AppFactory().create(pathToFileURL(path.join(root, 'packages/adonis/')), () => {});
  await app.init();
  return new Database(
    {
      connection: 'pg',
      connections: {
        pg: {
          client: 'pg',
          connection: pgUrl,
          searchPath: ['perf_flags'],
          pool: { min: 0, max: 6 },
        },
      },
    },
    new LoggerFactory().create(),
    new Emitter(app),
  );
}

async function countRedis(redis, fn) {
  await redis.config('RESETSTAT');
  const result = await fn();
  const stats = parseStats(await redis.info('commandstats'));
  return { result, total: billable(stats), commands: breakdown(stats) };
}

async function countPg(pg, fn) {
  await pg.query('SELECT pg_stat_statements_reset()');
  const result = await fn();
  const { rows } = await pg.query(
    `SELECT COALESCE(SUM(calls), 0)::int AS calls
       FROM pg_stat_statements
      WHERE query NOT ILIKE '%pg_stat_statements%'`,
  );
  const top = await pg.query(
    `SELECT calls, left(query, 90) AS query
       FROM pg_stat_statements
      WHERE query NOT ILIKE '%pg_stat_statements%'
      ORDER BY calls DESC LIMIT 5`,
  );
  return { result, calls: Number(rows[0]?.calls ?? 0), top: top.rows };
}

async function runIdle(root) {
  const R = await loadRoot(root);
  const { require } = R;
  const { Redis } = require('ioredis');
  const redis = new Redis(redisUrl);
  const pg = await createPgClient(root);
  const out = { root };

  // 1. Control-plane idle: LucidStore + StoreSource LISTEN + worker relay over RedisTransport.
  {
    const database = await createDatabase(root);
    const schema = 'perf_flags';
    await database.rawQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await database.rawQuery(`CREATE SCHEMA "${schema}"`);
    const config = R.index.defineConfig({
      topology: 'control-plane',
      flags: { new_player: R.index.flag.boolean({ default: false }) },
      transport: R.index.transports.redis(),
      sinks: { mem: R.index.sinks.memory() },
      verifyTenant: R.index.sharedSecretVerifier({ partitions: { shop: 's3cret' } }),
    });
    const runtime = await R.index.createRuntime(
      config,
      R.index.lucidContext(database, { redis: async () => redis }),
      { runWorker: true, logger: quietLogger },
    );
    await sleep(1500); // first relay tick + LISTEN established
    const redisCount = await countRedis(redis, async () => {
      const pgCount = await countPg(pg, () => sleep(cpSeconds * 1000));
      return pgCount;
    });
    out.controlPlaneIdle = {
      seconds: cpSeconds,
      redisCommands: redisCount.total,
      redisPerSecond: Number((redisCount.total / cpSeconds).toFixed(3)),
      redisCommandsBreakdown: redisCount.commands,
      pgStatements: redisCount.result.calls,
      pgPerSecond: Number((redisCount.result.calls / cpSeconds).toFixed(3)),
      pgTop: redisCount.result.top,
      sourceMode: runtime.source.status().mode,
    };
    await runtime.close();
    await database.rawQuery(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await database.manager.closeAll();
  }

  // 2. Tenant Redis control-plane link idle.
  {
    await redis.flushall();
    const prefix = 'flags-bench-link';
    const handler = {
      maxMessageBytes: 1024 * 1024,
      async handle(raw) {
        const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
        return {
          status: 'ok',
          message,
          verified: { partition: 'shop' },
          environment: 'production',
        };
      },
      async deadLetter() {},
      watchEnvironment() {
        return () => {};
      },
      async ruleset() {
        return { schemaVersion: 1, version: '1', flags: {}, segments: {}, layers: {} };
      },
    };
    const link = new R.tenantRedis.RedisControlPlaneLink(
      redis,
      { handler, redis: async () => redis },
      { prefix },
    );
    await link.start();
    await sleep(1500);
    const counted = await countRedis(redis, () => sleep(cpLinkSeconds * 1000));
    out.tenantControlPlaneIdle = {
      seconds: cpLinkSeconds,
      redisCommands: counted.total,
      redisPerSecond: Number((counted.total / cpLinkSeconds).toFixed(3)),
      redisCommandsBreakdown: counted.commands,
    };
    await link.close();
  }

  // 3. Tenant Redis ruleset announce storm: 1 CP link + 3 tenant replicas, refreshMs = 1s.
  {
    await redis.flushall();
    const prefix = 'flags-bench-storm';
    const ruleset = { schemaVersion: 1, version: '1', flags: {}, segments: {}, layers: {} };
    const watchers = [];
    const handler = {
      maxMessageBytes: 1024 * 1024,
      async handle(raw) {
        const message = typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (message.kind === 'ruleset') {
          const known = message.body?.version;
          return {
            status: 'ok',
            message,
            verified: { partition: 'shop' },
            environment: 'production',
            ruleset: known === ruleset.version ? null : ruleset,
          };
        }
        return {
          status: 'ok',
          message,
          verified: { partition: 'shop' },
          environment: 'production',
        };
      },
      async deadLetter() {},
      watchEnvironment(_env, listener) {
        watchers.push(listener);
        return () => {};
      },
      async ruleset() {
        return ruleset;
      },
    };
    const link = new R.tenantRedis.RedisControlPlaneLink(
      redis,
      { handler, redis: async () => redis },
      { prefix },
    );
    await link.start();
    const transport = R.tenantRedis.redisTransport({ client: redis, prefix, refreshMs: 1000 });
    const sources = [];
    for (let i = 0; i < 3; i++) {
      const ctx = {
        partition: 'shop',
        token: { get: async () => 's3cret' },
        capabilities: [],
        redis: async () => redis,
      };
      const channel = await transport.watch(ctx);
      const source = new R.remoteSource.RemoteSource({
        channel,
        stream: true,
        intervalMs: 3_600_000,
      });
      await source.start();
      sources.push(source);
    }
    await sleep(1000);
    const counted = await countRedis(redis, () => sleep(stormSeconds * 1000));
    out.tenantAnnounceStorm = {
      seconds: stormSeconds,
      replicas: 3,
      refreshMs: 1000,
      versions: sources.map((s) => s.current().version),
      redisCommands: counted.total,
      redisPerSecond: Number((counted.total / stormSeconds).toFixed(3)),
      redisCommandsBreakdown: counted.commands,
    };
    for (const source of sources) await source.stop();
    await link.close();
  }

  await pg.end();
  await redis.quit();
  return out;
}

async function runOps(root) {
  const R = await loadRoot(root);
  const { Redis } = R.require('ioredis');
  const redis = new Redis(redisUrl);
  const stream = `flags-bench-relay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const transport = new R.redisTransport.RedisTransport(redis, { stream });
  const events = Array.from({ length: 500 }, (_, i) => ({
    id: `e${i}`,
    schemaVersion: 1,
    app: 'shop',
    environment: 'production',
    type: 'track',
    name: 'purchase',
    subject: `u${i}`,
    subjectType: 'user',
    ts: Date.now(),
  }));
  await transport.publish(events);
  const sink = new R.index.MemorySink();
  const relay = new R.relay.Relay(transport, new Map([['s', sink]]), { batchSize: 1000 });
  await redis.config('RESETSTAT');
  const start = process.hrtime.bigint();
  const result = await relay.drain('s');
  const ns = Number(process.hrtime.bigint() - start);
  const stats = parseStats(await redis.info('commandstats'));
  await redis.del(stream);
  await redis.quit();
  return {
    root,
    delivered: result.delivered,
    opsPerSec: Number(((500 / ns) * 1e9).toFixed(0)),
    commands: billable(stats),
    breakdown: breakdown(stats),
  };
}

function median(values) {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function aggregate(rounds, pick) {
  const values = rounds.map(pick);
  return {
    median: Number(median(values).toFixed(2)),
    min: Number(Math.min(...values).toFixed(2)),
    max: Number(Math.max(...values).toFixed(2)),
  };
}

async function main() {
  const args = process.argv.slice(2);
  const arg = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  if (args.includes('--child')) {
    const mode = arg('--mode');
    const root = arg('--root');
    const result = mode === 'ops' ? await runOps(root) : await runIdle(root);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return;
  }
  const baseline = arg('--baseline');
  const branch = arg('--branch');
  if (!baseline || !branch) {
    console.error(
      'usage: node bench/bench-flags.mjs --baseline <root> --branch <root> [--redis url] [--pg url]',
    );
    process.exit(1);
  }
  const self = fileURLToPath(import.meta.url);
  const run = (root, mode) => {
    const out = execFileSync(
      process.execPath,
      [
        self,
        '--child',
        '--mode',
        mode,
        '--root',
        root,
        '--redis',
        redisUrl,
        '--pg',
        pgUrl,
        '--cp-seconds',
        String(cpSeconds),
        '--cp-link-seconds',
        String(cpLinkSeconds),
        '--storm-seconds',
        String(stormSeconds),
      ],
      { encoding: 'utf8' },
    );
    return JSON.parse(out.trim().split('\n').at(-1));
  };
  const idle = { baseline: run(baseline, 'idle'), branch: run(branch, 'idle') };
  const rounds = Number(arg('--rounds') ?? 5);
  const ops = { baseline: [], branch: [] };
  for (let r = 0; r < rounds; r++) {
    if (r % 2 === 0) {
      ops.baseline.push(run(baseline, 'ops'));
      ops.branch.push(run(branch, 'ops'));
    } else {
      ops.branch.push(run(branch, 'ops'));
      ops.baseline.push(run(baseline, 'ops'));
    }
  }
  const summary = {
    rounds,
    idle,
    ops: {
      baseline: {
        commands: ops.baseline.at(-1).commands,
        breakdown: ops.baseline.at(-1).breakdown,
        opsPerSec: aggregate(ops.baseline, (r) => r.opsPerSec),
      },
      branch: {
        commands: ops.branch.at(-1).commands,
        breakdown: ops.branch.at(-1).breakdown,
        opsPerSec: aggregate(ops.branch, (r) => r.opsPerSec),
      },
    },
  };
  console.log(JSON.stringify(summary, null, 2));
}

await main();
