# @adonis-agora/flags-react

React and Inertia bindings for `@adonis-agora/flags`: `FlagsProvider`, `useFlag`, `useFlagEnabled`, `<Flag>`, `InertiaFlagsProvider`, `remoteFlags` and `useFlagsRealtime`.

Realtime updates are owned by the provider: configure `realtime` on `InertiaFlagsProvider` or `remoteFlags(...)` (HTTP polling by default; `{ transmit }` for `@adonisjs/transmit`, `{ socket }` for `@adonisjs/socket`, `false` to disable). Read flags with `useFlags()` — `useFlagsRealtime` remains exported for compatibility only and is deprecated.

Documentation: https://davidecarvalho.github.io/agora/docs/flags/react
