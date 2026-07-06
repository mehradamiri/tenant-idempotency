# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0] - 2026-07-06

### Added

- `createIdempotencyStore` with `execute` and low-level `reserve` / `complete` / `release` primitives
- Tenant scoping: the same key in different scopes is treated as independent operations
- Atomic reservation with in-flight TTL (crash recovery) and token fencing
- Storage adapters: `MemoryAdapter`, `RedisAdapter` (ioredis-compatible), `PostgresAdapter` (pg-compatible)
- `httpIdempotency` Express-style middleware (`Idempotency-Key` header, replay with `Idempotency-Replayed: true`, 409 on concurrent duplicates)
- `cleanup()` for purging expired records on backends without native TTL

[Unreleased]: https://github.com/mehradamiri/tenant-idempotency/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/mehradamiri/tenant-idempotency/releases/tag/v0.1.0
