# @goopil/clusterkit-otlp-meter

## 1.5.0

### Minor Changes

- [#290](https://github.com/Goopil/clusterkit/pull/290) [`459c952`](https://github.com/Goopil/clusterkit/commit/459c952d874c9d164ed575e448a8b6520b9a18fc) Thanks [@Goopil](https://github.com/Goopil)! - Support OpenTelemetry SDK 3.x: widen the `@opentelemetry/resources` and `@opentelemetry/sdk-metrics` peer ranges to `^2.0.0 || ^3.0.0` and develop against 3.x.

## 1.4.1

### Patch Changes

- [#220](https://github.com/Goopil/clusterkit/pull/220) [`bedc9a8`](https://github.com/Goopil/clusterkit/commit/bedc9a885a1a24efc3f723c979ef70b98934ce2c) Thanks [@Goopil](https://github.com/Goopil)! - Relicense from LGPL-3.0-or-later to MIT. No code change — use it freely in any project, proprietary included.

## 1.4.0

### Minor Changes

- [#172](https://github.com/Goopil/clusterkit/pull/172) [`8dfabbb`](https://github.com/Goopil/clusterkit/commit/8dfabbbb079a714ff488f3b49a8abaa42d46424d) Thanks [@Goopil](https://github.com/Goopil)! - fix: no longer collects host metrics in the primary at count 1 — system metrics were double-counted once count 1 forked (requires clusterkit 2.0)

### Patch Changes

- Updated dependencies [[`8dfabbb`](https://github.com/Goopil/clusterkit/commit/8dfabbbb079a714ff488f3b49a8abaa42d46424d)]:
  - @goopil/clusterkit@2.0.0

## 1.3.0

### Minor Changes

- [#167](https://github.com/Goopil/clusterkit/pull/167) [`cdddebb`](https://github.com/Goopil/clusterkit/commit/cdddebb77249da1fc0a8e3fe48d4322cfb05bacf) Thanks [@Goopil](https://github.com/Goopil)! - feat: health, fleet and recovery metrics — per-worker rss/heap/eventloop lag/heartbeat age gauges from health heartbeats, recycle counts by reason, wedged kills, live fleet gauges (active/target/quarantined) and recovery.duration_seconds, matching the Prometheus plugin's metric set

## 1.2.0

### Minor Changes

- [#153](https://github.com/Goopil/clusterkit/pull/153) [`9ff2d16`](https://github.com/Goopil/clusterkit/commit/9ff2d16653471b67edb5e1c6407ab2698394844a) Thanks [@Goopil](https://github.com/Goopil)! - Add a `headers` option forwarded to the OTLP/HTTP exporter (e.g. `Authorization` for authenticated collectors). Headers apply to `protocol: 'http'` only — with `protocol: 'grpc'` the gRPC exporter does not support them, so they are ignored and a warning is logged (configure exporter `metadata` or switch to HTTP). Also release the global meter provider registration on `uninstall()` when the plugin set it, so application code no longer resolves meters from a shut-down provider.

## 1.1.3

### Patch Changes

- [#128](https://github.com/Goopil/clusterkit/pull/128) [`6832b32`](https://github.com/Goopil/clusterkit/commit/6832b325d750cd8e75f298a54fcda8aefb97d665) Thanks [@Goopil](https://github.com/Goopil)! - Do not clobber a pre-existing OpenTelemetry global meter provider: when the host app has already registered one, the plugin logs a warning and keeps its own provider for the `clusterkit.*` metrics instead of registering over it.

## 1.1.2

### Patch Changes

- [#114](https://github.com/Goopil/clusterkit/pull/114) [`e1991cb`](https://github.com/Goopil/clusterkit/commit/e1991cbce92dd47595afdb7c61f10bba50ce8c9e) Thanks [@Goopil](https://github.com/Goopil)! - Reset the shutdown latch on reinstall so a plugin instance can be reinstalled: the previous provider is shut down first and the new one can flush.

## 1.1.1

### Patch Changes

- [#107](https://github.com/Goopil/clusterkit/pull/107) [`7e71a94`](https://github.com/Goopil/clusterkit/commit/7e71a946657e05adffd8f7a226acd7bbd2a71ec4) Thanks [@Goopil](https://github.com/Goopil)! - Flush the OTLP exporter when the plugin is uninstalled (idempotent via the existing shutdown latch).

## 1.1.0

### Minor Changes

- [#70](https://github.com/Goopil/clusterkit/pull/70) [`ccca20b`](https://github.com/Goopil/clusterkit/commit/ccca20be1e456e6968bd6bdde709023cf7aefdbc) Thanks [@Goopil](https://github.com/Goopil)! - Precise missing-module error detection, floor of 1000ms on exportIntervalMs, sync embedded version constant with the package version.

- [#73](https://github.com/Goopil/clusterkit/pull/73) [`4c8061d`](https://github.com/Goopil/clusterkit/commit/4c8061d4167607ad26cda2f310a0eea03d994180) Thanks [@Goopil](https://github.com/Goopil)! - Relax the `@goopil/clusterkit` peer dependency from an exact version pin to a caret range (`^1.2.0`). Plugins now remain installable with newer core minor releases without requiring a matching plugin upgrade.

## 1.0.2

### Patch Changes

- [#56](https://github.com/Goopil/clusterkit/pull/56) [`ce7df52`](https://github.com/Goopil/clusterkit/commit/ce7df522b8a9844f2e5de314e8013b95b12b5c0b) Thanks [@Goopil](https://github.com/Goopil)! - Add `lcov` coverage reporter to align with other packages and enable SonarCloud coverage ingestion.

- Updated dependencies [[`ce7df52`](https://github.com/Goopil/clusterkit/commit/ce7df522b8a9844f2e5de314e8013b95b12b5c0b)]:
  - @goopil/clusterkit@1.1.1

## 1.0.1

### Patch Changes

- [#54](https://github.com/Goopil/clusterkit/pull/54) [`957635c`](https://github.com/Goopil/clusterkit/commit/957635c642121b88ff0c56dff6518d99f5571c31) Thanks [@Goopil](https://github.com/Goopil)! - Add `lcov` coverage reporter to align with other packages and enable SonarCloud coverage ingestion.

## 1.0.0

### Patch Changes

- Updated dependencies [[`7c3a622`](https://github.com/Goopil/clusterkit/commit/7c3a6225729f3d2e1a0e569ce363e00326419921)]:
  - @goopil/clusterkit@1.1.0

## 0.2.0

### Minor Changes

- [#44](https://github.com/Goopil/clusterkit/pull/44) [`93353e3`](https://github.com/Goopil/clusterkit/commit/93353e3ee1629e35dc7f30ff5dcf801242d068b3) Thanks [@Goopil](https://github.com/Goopil)! - Add OpenTelemetry OTLP metrics plugin

### Patch Changes

- Updated dependencies [[`3094a47`](https://github.com/Goopil/clusterkit/commit/3094a470c5dc3d91592c72ce025caa7092841650)]:
  - @goopil/clusterkit@1.0.4
