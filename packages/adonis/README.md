# @adonis-agora/flags

Feature flags and A/B experiments for AdonisJS. Part of the [Agora](https://davidecarvalho.github.io/agora) ecosystem.

```sh
node ace add @adonis-agora/flags
```

```ts
async show({ flags, inertia }: HttpContext) {
  if (await flags.enabled('new_player')) return inertia.render('player/new')
  return inertia.render('player/classic')
}
```

Documentation: https://davidecarvalho.github.io/agora/docs/flags

## Live config reload

`config/flags.ts` can export a plain config object as before, or a `configProvider` from `@adonisjs/core` when the values come from a config server / `@adonis-agora/config`:

```ts
// config/flags.ts
import { configProvider } from '@adonisjs/core'
import { defineConfig, flag, stores, transports } from '@adonis-agora/flags'
import configService from '@adonis-agora/config/services/main'

export default configProvider.create(async () => {
  return defineConfig({
    flags: { new_player: flag.boolean({ default: false }) },
    store: stores.lucid(),
    transport: transports.db(),
    environment: configService.flags.environment ?? 'production',
    dispatcher: 'auto',
  })
})
```

The runtime and manager rebuild their config-dependent pieces in place (`store`, `transport`, `sinks`, tenant links/watch, realtime broadcast, background `dispatcher`, console command channel, browser token keys, declarations/environment). The service instance stays the same, so app code holding `flags` sees the new config. A provider wires a config change to it:

```ts
import config from '@adonis-agora/config/services/main'
import flags from '@adonis-agora/flags/services/main'

config.onChange('flags.*', () => flags.reload())
```

`flags.reload()` (also `manager.reload(nextConfig)` / `runtime.reload(nextConfig)` for a direct config, and `runtime.reload()` through the container's `flags.runtime`) re-resolves the config source without arguments, runs `defineConfig`/validation again, and swaps atomically: an invalid config or a failing store/transport factory throws and the previous config keeps working. `reload()` returns the applied config.

Boot-only shape changes are refused with an error and keep the old config: the topology (`standalone` ↔ `control-plane` ↔ `tenant`), `controlPlane.prefix`/`ofrep`/CORS route presence, and whether/where `browser` routes are mounted (`browser` presence, `tokenRoute`, `prefix`). In-flight evaluations finish on the old generation; pending buffered events are flushed before the old transport closes. Durable workflows read the current runtime's worker on each run, so the same registered workflow names keep working after a reload (schedules already registered with durable keep their original interval; restart to change a durable schedule interval).
