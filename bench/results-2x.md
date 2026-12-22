# Flags performance results (2.x / next major, 2026-12)

Aggressive, breaking idle-traffic changes on top of `perf/1x-2026-12`. Same benchmark and method as `bench/results-1x.md` (real Redis 7 + Postgres 17 with `pg_stat_statements`; Redis counts from `INFO commandstats`, PG counts from `pg_stat_statements`; fixed idle/storm windows; 5 interleaved baseline/branch rounds for the relay drain). Reproduce with the committed script:

```sh
flock /tmp/perfaudit-bench.lock -c 'node bench/bench-flags.mjs \
  --redis redis://127.0.0.1:<port> \
  --pg postgres://postgres:<password>@127.0.0.1:<port>/flags \
  --baseline /path/to/origin-master-worktree \
  --branch /path/to/perf-next-major --rounds 5'
```

## Breaking changes and migration

1. **`StoreSource` no longer polls while Postgres `LISTEN` is active by default.** `notifyPollIntervalMs` now defaults to `0` (disabled) instead of 60 s (1.x) / 5 s (baseline). Notifications are the only refresh trigger while `LISTEN` is connected. Migration: set `notifyPollIntervalMs` (for example `60000`) or an explicit `intervalMs` to keep a fallback poll; otherwise call `refresh()` / restart after a database connection drop that could have missed notifications.

2. **Tenant Redis transport no longer runs a background re-announce timer.** `RedisRulesetChannel.subscribe` used to call `#announce(true)` every `refreshMs` (default 60 s), so every tenant replica re-announced itself even when nothing changed. Now `refreshMs` is the minimum interval between re-announcements triggered by `fetch` (boot and `RemoteSource` fallback polls, default 30 s), plus one announce when the pub/sub subscription comes up if stale. Migration: if you relied on `refreshMs` as a heartbeat to recover from a restarted control-plane without any polling, either keep `RemoteSource`'s fallback poll enabled or call `refresh()` on your own cadence. `blockMs` default also moves from 30 s to 300 s (a blocked `XREADGROUP` returns immediately when a message arrives; `close()` disconnects the reader so shutdown stays prompt).

3. **`FlagsWorker` relay drains back off exponentially while a sink is idle.** An empty drain doubles the next delay from the sink's interval (`relayIntervalMs`, default 5 s) up to `maxRelayIntervalMs` (new option, default 30 s); a drain that delivers events resets the delay to the base interval. New events after a long idle period can therefore wait up to 30 s before the relay picks them up (previously always 5 s). Migration: set `maxRelayIntervalMs: 0` to disable backoff, or lower the cap to bound idle latency.

4. **`Relay.drain` stops after a partial batch.** A batch smaller than the requested `batchSize` means the log is caught up, so drain no longer issues an extra empty `consume` at the end. Delivered events and ack semantics are unchanged; only the trailing empty read disappears.

## Results (baseline `origin/master` → 2.x)

### Control-plane idle (LucidStore + StoreSource LISTEN + worker relay over RedisTransport, 1 sink, 65 s)

| Metric | Baseline | 2.x | Delta |
|---|---:|---:|---:|
| Redis commands / s | 0.4 (26) | 0.062 (4) | -84.6% |
| Postgres statements / s | 0.262 (17) | 0.062 (4) | -76.5% |

Breakdown: baseline Redis = 13×`XAUTOCLAIM` + 13×`XREADGROUP`; 2.x = 1×`XAUTOCLAIM` + 3×`XREADGROUP` (relay drains back off 10 s → 20 s → 30 s cap). Baseline PG = 13×`SELECT version` + 4×schedules poll; 2.x = 4×schedules poll only (no fallback poll while `LISTEN` is active).

### Tenant Redis control-plane link idle (30 s)

| Metric | Baseline | 2.x | Delta |
|---|---:|---:|---:|
| Redis commands / s | 1.1 (33 in 30 s) | 0 (0 in 30 s) | -100.0% |

Breakdown: baseline = 30×`XREADGROUP` (1 s blocking loop) + 3×`XAUTOCLAIM` (every 10 s); 2.x = 0 commands in the 30 s window — the single `XREADGROUP BLOCK 300000` is issued at start (before the stats reset) and wakes immediately on a message, and reclaims run per `claimIdleMs` (60 s).

### Tenant ruleset announce storm (1 control-plane link + 3 replicas, `refreshMs = 1000`, 12 s)

| Metric | Baseline | 2.x | Delta |
|---|---:|---:|---:|
| Redis commands / s | 24.917 (299) | 0 (0) | -100.0% |

Breakdown: baseline = `GET` 117, `PUBLISH` 39, `XACK` 39, `SET` 38, `XADD` 35, `XREADGROUP` 30, `XAUTOCLAIM` 1 (every replica re-announced every second). 2.x = 0 commands in the 12 s window: boot announces happen before the stats reset, and with no background timer the unchanged replicas send nothing; a real version change still reaches the tenant through the pub/sub publish from the control-plane watcher.

### Relay drain of 500 events (RedisTransport + Relay + MemorySink)

| Metric | Baseline | 2.x | Delta |
|---|---:|---:|---:|
| Billable Redis commands per drain | 6 | 4 | -33.3% |
| Wall-clock ops/s, median [min–max] | 17959 [14291–77464] | 55413 [13694–86164] | +208.6% |

Commands: baseline = `XGROUP CREATE` 1 + `XAUTOCLAIM` 2 + `XREADGROUP` 2 + `XACK` 1; 2.x = `XGROUP CREATE` 1 + `XAUTOCLAIM` 1 + `XREADGROUP` 1 + `XACK` 1 (no trailing empty read after the partial batch). Wall-clock throughput is noisy on this shared host (wide min–max ranges); command counts are deterministic.

## Tests

- Updated `packages/adonis/test/unit/perf_redis_throttle.spec.ts` for the new defaults and added tests for partial-batch drain termination and idle relay backoff/reset.
- Full gate passed: `pnpm lint`, `pnpm typecheck`, `pnpm build`, `pnpm check:package`, `pnpm test` (427 unit tests), and `pnpm --filter @adonis-agora/flags test:integration` (real Postgres/Redis/ClickHouse).

