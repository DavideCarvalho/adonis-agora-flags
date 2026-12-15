# @adonis-agora/flags-react

## 1.0.1

### Patch Changes

- [#49](https://github.com/DavideCarvalho/adonis-agora-flags/pull/49) [`7105f92`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/7105f92c8ba2555968b617c11ae5817a8bd2cecd) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - chore(deps): refresh dependency versions within patch/minor ranges.

## 1.0.0

### Major Changes

- [#34](https://github.com/DavideCarvalho/adonis-agora-flags/pull/34) [`698c07c`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/698c07cbd1d8ca6557cedeba91b19aa007936c70) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - 1.0 release candidate: flags joins the rest of the Agora libraries on the 1.x line. No API changes from 0.15.

## 1.0.0-rc.0

### Major Changes

- [#34](https://github.com/DavideCarvalho/adonis-agora-flags/pull/34) [`698c07c`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/698c07cbd1d8ca6557cedeba91b19aa007936c70) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - 1.0 release candidate: flags joins the rest of the Agora libraries on the 1.x line. No API changes from 0.15.

## 0.1.2

### Patch Changes

- [#2](https://github.com/DavideCarvalho/adonis-agora-flags/pull/2) [`6a28271`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/6a28271c96f51c0ff33882ee85191c517ccfdbe7) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - Mark the flags packages as an independent release line (`agora.versioning: 'independent'`), so `agora:doctor` no longer warns that 0.x flags is mixed with the 1.x Agora libs.

## 0.1.1

### Patch Changes

- [`0a0f152`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/0a0f1529205895820d3d8372aed936c5db46ee2a) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - `InertiaFlagsProvider` takes `realtime={{ transmit }}`: it reloads the flags prop whenever the ruleset changes, so a kill switch reaches an open page without a visit.

## 0.1.0

### Minor Changes

- [`c39f892`](https://github.com/DavideCarvalho/adonis-agora-flags/commit/c39f892efba4efbb13a296978619939a6911adf5) Thanks [@DavideCarvalho](https://github.com/DavideCarvalho)! - First release: typed feature flags with targeting, percentage rollouts and a kill switch; experiments with exposures, conversions, SRM, CUPED and sequential tests; transports (db, Redis), sinks (Lucid, Parquet/DuckDB, ClickHouse, PostHog); flags created and edited from the console; a central control-plane with tenant apps, authkit tokens, a browser API and OFREP; authkit identities as subjects; an OpenFeature provider; React bindings that read from the Adonis backend or straight from the flags server.
