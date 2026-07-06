# Contributing to tenant-idempotency

Thanks for your interest in contributing! Bug reports, feature requests, docs fixes, and pull requests are all welcome.

## Getting started

```bash
git clone https://github.com/mehradamiri/tenant-idempotency.git
cd tenant-idempotency
npm ci
```

Requires Node.js >= 18.

## Development workflow

| Command | What it does |
|---|---|
| `npm test` | Run the test suite once (vitest) |
| `npm run test:watch` | Run tests in watch mode |
| `npm run typecheck` | Type-check without emitting |
| `npm run build` | Build ESM + CJS + type declarations into `dist/` |

CI runs typecheck, tests, and build on Node 18, 20, and 22 — please make sure all three pass locally (`npm run typecheck && npm test && npm run build`) before opening a PR.

## Reporting bugs

Open an issue using the bug report template. The most useful reports include:

- A minimal reproduction (a few lines of code is ideal)
- Which storage adapter you're using (memory, Redis, Postgres, or custom)
- Node.js version and library version

## Proposing features

Open an issue first for anything non-trivial so we can discuss the design before you invest time in an implementation. Small, obvious improvements can go straight to a PR.

A note on scope: this library intentionally has **zero runtime dependencies** and a small, focused API. Features that require adding a dependency, or that belong in application code rather than the library, will likely be declined — but adapters for new storage backends are very welcome, as long as they follow the existing pattern (structural client interface, no driver import).

## Pull requests

1. Fork the repo and create a branch from `main`.
2. Add or update tests for any behavior change — the test suite is the spec.
3. Keep the public API surface documented: update the README's API reference if you change it.
4. Make sure `npm run typecheck && npm test && npm run build` passes.
5. Open the PR with a clear description of the problem and the approach.

### Writing a storage adapter

If you're contributing a new adapter:

- Implement the four-method `StorageAdapter` interface (`reserve`, `complete`, `release`, optional `cleanup`).
- `reserve` **must** be atomic under concurrency — this is the core correctness guarantee.
- `complete`/`release` must be token-fenced: return `false` and change nothing when the token no longer owns the key.
- Don't import the driver — accept any client matching a minimal structural interface, like `RedisAdapter` and `PostgresAdapter` do.
- Port the concurrency tests from `test/store.test.ts` to your adapter where possible.

## Code style

Match the existing code: TypeScript strict mode, small modules, no comments that restate the code. There's no linter configured yet — consistency with surrounding code is the rule.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
