---
"@adonis-agora/flags": minor
"@adonis-agora/flags-react": minor
---

Add configurable realtime transports (`@adonisjs/transmit` and `@adonisjs/socket`) with HTTP polling as the default and fallback. The single `realtime` option now drives server broadcasts, tenant rule-set subscriptions and browser updates; a missing or broken optional peer warns once and degrades to polling. `InertiaFlagsProvider` and `remoteFlags` own realtime updates via one `realtime` option while `useFlags()` stays unchanged; `useFlagsRealtime` remains as a deprecated escape hatch.
