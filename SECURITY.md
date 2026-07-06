# Security Policy

This library sits in front of payment and billing flows, so correctness and
security reports are taken seriously.

## Supported versions

| Version | Supported |
|---|---|
| latest 0.x release | ✅ |
| older releases | ❌ — please upgrade |

## Reporting a vulnerability

**Please do not open a public issue for security vulnerabilities.**

Instead, report privately via
[GitHub Security Advisories](https://github.com/mehradamiri/tenant-idempotency/security/advisories/new)
("Report a vulnerability" on the repo's Security tab).

Include as much of the following as you can:

- A description of the issue and its impact (e.g. "duplicate execution is
  possible when...", "cached responses can leak across tenants when...")
- A minimal reproduction
- The storage adapter and versions involved

You can expect an acknowledgment within a few days. Fixes for confirmed
vulnerabilities will be released as soon as practical, with credit to the
reporter unless you prefer otherwise.

## Scope notes

Reports of particular interest for this library:

- **Cross-tenant leakage** — any way one scope can read or replay another
  scope's cached results
- **Duplicate execution** — races or crash-recovery sequences that let a
  handler run more than once per `(scope, key)`
- **Token fencing bypass** — a stale owner overwriting a newer reservation's
  state
