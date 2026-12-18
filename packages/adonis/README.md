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

## Realtime updates

Ruleset changes can be pushed with `realtime` in `config/flags.ts`:

- `realtime: 'transmit'` (or legacy `true`) uses `@adonisjs/transmit` — optional peer;
- `realtime: 'socket'` uses `@adonisjs/socket` v1 — optional peer;
- unset / `false` / `'poll'` polls over HTTP (default);
- `realtime: { transport, channel?, intervalMs?, middleware?, socket? }` configures the channel (default `flags/ruleset`) and polling fallback (default 30s).

If the selected transport is unavailable or not configured, the library warns once (`[flags] …`) and degrades to polling. On tenants, `realtime` chooses how they follow the control-plane (default: polling every 5s; legacy `tenant.stream: true` opts into `/v1/ruleset/stream` SSE; explicit `realtime` wins over legacy `stream`; `tenant.intervalMs` overrides `realtime.intervalMs`). See the central-server docs for setup, including the `@adonisjs/socket` channel manifest requirement.

Documentation: https://davidecarvalho.github.io/agora/docs/flags
