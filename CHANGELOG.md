# [1.2.0](https://github.com/drillcoder/ethers-rpc-pool/compare/v1.1.2...v1.2.0) (2026-12-22)

### Bug Fixes

* check executeOnEach budget before each request ([280be0b](https://github.com/drillcoder/ethers-rpc-pool/commit/280be0b81a45f47f929f16e5ea82d9ff8f694090))
* report operation deadline as OperationTimeoutError without cooldown ([6c9a88e](https://github.com/drillcoder/ethers-rpc-pool/commit/6c9a88e503bf37e16e14301811eeb7084dbdc641))

### Features

* add executeOnEach for per-endpoint results ([364e055](https://github.com/drillcoder/ethers-rpc-pool/commit/364e055a0ec5081fb1870831a4050d7881fda415))

## [1.1.2](https://github.com/drillcoder/ethers-rpc-pool/compare/v1.1.1...v1.1.2) (2026-12-22)


### Bug Fixes

* release long-lived abort signals after each operation ([3404826](https://github.com/drillcoder/ethers-rpc-pool/commit/3404826b4042a4e539606c86412b21b829943877))

## [1.1.1](https://github.com/drillcoder/ethers-rpc-pool/compare/v1.1.0...v1.1.1) (2026-11-10)


### Bug Fixes

* count concurrent failures of one incident as a single cooldown step ([e4398e0](https://github.com/drillcoder/ethers-rpc-pool/commit/e4398e086751d6ae2baa27bed6e50c1170f393b9))

# [1.1.0](https://github.com/drillcoder/ethers-rpc-pool/compare/v1.0.0...v1.1.0) (2026-10-13)


### Features

* add parallel transaction broadcast ([36d741d](https://github.com/drillcoder/ethers-rpc-pool/commit/36d741dcf6a5d9c0d1edf972edf0884b66bb2633))

# Changelog

All notable changes to this project are documented in this file. Releases are generated automatically from
Conventional Commits by semantic-release.

## 1.0.0 (2026-09-21)

Initial public release.

- Full ethers v6 `JsonRpcProvider` API with explicit `executeOnce` and `executeWithRetry` modes.
- Endpoint selection based on latency and active operations, with 5% exploration.
- Chain ID verification, failure classification, cooldown and recovery.
- Operation deadlines, cancellation, persistent subscriptions and structured observability.
- ESM and TypeScript declarations for Node.js 22 or newer.
