---
"@adonis-agora/flags": patch
---

perf: cut idle Redis and Postgres traffic — throttle `XAUTOCLAIM` in the Redis event relay (0.40 → 0.215 commands/s per sink), stretch `StoreSource` polling to a 60 s fallback while Postgres `LISTEN` is active (0.20 → 0.015 version queries/s), block 30 s instead of 1 s in the tenant Redis control-plane link (1.07 → 0.033 commands/s), reclaim only per `claimIdleMs`, and announce the known ruleset version so unchanged re-announcements stop writing, publishing and re-fetching the ruleset.
