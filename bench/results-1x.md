# Flags performance results (1.x, 2026-12)

Scope: idle control-plane and tenant-transport traffic for `@adonis-agora/flags` (evaluation itself is already in-memory and does 0 I/O).

Reproduce with real Redis 7 and Postgres 17 (`pg_stat_statements` enabled), after building both roots:

```sh
flock /tmp/perfaudit-bench.lock -c 'node bench/bench-flags.mjs \
  --redis redis://127.0.0.1:<port> \
  --pg postgres://postgres:<password>@127.0.0.1:<port>/flags \
  --baseline /path/to/origin-master-worktree \
  --branch /path/to/perf-1x-2026-12 --rounds 5'
```

Method: Redis commands come from `INFO commandstats` deltas (EVAL = 1 + each `redis.call`, MULTI/EXEC counted, PING/INFO/CONFIG/QUIT/AUTH/HELLO/SELECT/COMMAND free — the Upstash model). Postgres statements come from `pg_stat_statements` (`SUM(calls)` excluding the benchmark's own stats queries) across a reset window. Idle/storm windows are fixed (65 s / 30 s / 12 s); the 500-event relay drain is 5 interleaved baseline/branch rounds with alternating order, median [min–max]. The machine is shared, so wall-clock ranges are wide; command counts are deterministic.

## 1. Control-plane idle (LucidStore + StoreSource with LISTEN + FlagsWorker relay over RedisTransport, 1 sink)

| Metric | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Redis commands / s | 0.4 (26 in 65 s) | 0.215 (14 in 65 s) | -46.2% |
| Postgres statements / s | 0.262 (17 in 65 s) | 0.077 (5 in 65 s) | -70.6% |

Breakdown: Redis baseline = 13×`XAUTOCLAIM` + 13×`XREADGROUP`; branch = 1×`XAUTOCLAIM` + 13×`XREADGROUP` (the sweep runs once per `leaseMs`, default 60 s). Postgres baseline = 13×`SELECT version FROM flags_environments` + 4×schedules poll; branch = 1×version (60 s fallback while `LISTEN` is active) + 4×schedules poll (unchanged 15 s cadence).

## 2. Tenant Redis transport — control-plane link idle

| Metric | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Redis commands / s | 1.067 (32 in 30 s) | 0.033 (1 in 30 s) | -96.9% |

Breakdown: baseline = 29×`XREADGROUP` (1 s blocking loop) + 3×`XAUTOCLAIM` (every 10 s); branch = 1×`XREADGROUP` (30 s blocking loop, reclaim cadence = `claimIdleMs`, default 60 s). `close()` calls `disconnect()` on the reader so shutdown does not wait for the block.

## 3. Tenant Redis ruleset announce storm (1 control-plane link + 3 tenant replicas, `refreshMs = 1000`, 12 s)

| Metric | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Redis commands / s | 23.417 (281 in 12 s) | 8.25 (99 in 12 s) | -64.8% |

Breakdown: baseline = `GET` 111, `XACK` 37, `PUBLISH` 36, `SET` 36, `XADD` 34, `XREADGROUP` 26, `XAUTOCLAIM` 1. Branch = `XACK` 34, `XADD` 33, `XREADGROUP` 32 — no `SET`/`PUBLISH`/`GET`. Announcements now carry the tenant's known version, the control-plane answers unchanged versions with no write/broadcast, and `RemoteSource` ignores a `changed(version)` notification matching the version it already serves.

## 4. Relay drain of 500 events (RedisTransport + Relay + MemorySink)

| Metric | Baseline | Branch | Delta |
|---|---:|---:|---:|
| Billable Redis commands per drain | 6 | 5 | -16.7% |
| Wall-clock ops/s, median [min–max] | 30801 [19857–42232] | 31134 [8558–50013] | +1.1% |

Commands: baseline = `XGROUP CREATE` 1 + `XAUTOCLAIM` 2 + `XREADGROUP` 2 + `XACK` 1; branch = `XAUTOCLAIM` 1. Wall-clock throughput is unchanged within noise; the win is one fewer command per drain.

## Per-optimization notes

- **`transports/redis_transport.ts`**: `consume()` sweeps `XAUTOCLAIM` at most once per `claimIntervalMs ?? leaseMs` per sink (first call always sweeps). Additive `claimIntervalMs` option overrides the cadence.
- **`ruleset_source.ts`**: `StoreSource` uses a 60 s fallback poll while `LISTEN` is active (new additive `notifyPollIntervalMs`); an explicit `intervalMs` still wins, and non-notify stores keep the 5 s default.
- **`tenant_transports/redis.ts`**: `XREADGROUP BLOCK` default 1000 → 30000 ms (new additive `blockMs`); `XAUTOCLAIM` cadence 10 s → `claimIdleMs` (default 60 s); `close()` disconnects the blocked reader (optional `disconnect()` on `TenantRedisClient`); ruleset announcements include the tenant's known `version` (the control-plane handler already reads `body.version` and skips the write when equal); the control-plane still registers its environment watcher on version-matched announcements so later changes keep publishing; `RulesetChannelListener.changed(version?)` carries the published version (optional/additive) and `RemoteSource` skips a fetch when it already serves that version.

Non-breaking: all new options/interface members are additive, explicit config values keep their behavior, message body fields are additive (old control-planes ignore them; new control-planes already understand `body.version`), and the 30 s/60 s fallbacks preserve recovery from missed notifications.

