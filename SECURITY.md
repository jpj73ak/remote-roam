# Security Policy

## Supported versions

This plugin is young and self-published; only the latest release (the tip of `main` and the newest
tag / npm version) receives security fixes. Please update before reporting.

| Version | Supported |
| ------- | --------- |
| latest release | ✅ |
| older releases | ❌ |

## Reporting a vulnerability

**Please do not open a public issue for a security problem.**

Report it privately with GitHub's *Report a vulnerability* button on this repository's
**Security → Advisories** page:

<https://github.com/jpj73ak/tailscale-roam/security/advisories/new>

Include what you can of: affected versions or commit, a minimal reproduction (steps, config,
logs), your assessment of impact, and any suggested fix. You will get an acknowledgement,
typically within a few days.

## What matters most in this codebase

tailscale-roam sits on a security-sensitive path — it is how a Pi Roam server is reached — so
these areas deserve particular scrutiny:

- **The Funnel's dead-man's switch** (`funnel` tool and its expiry logic). A funnel that outlives
  its duration, or that survives a restart when it should not, publicly exposes the server. The
  marker + timer + shutdown-hook behaviour in `server.ts` and `tailscale.ts` is the contract; the
  note in the top-level `SETUP.md` about not touching a funnel opened outside the plugin is
  intentional.
- **Serve configuration** — routes that Pi Roam's DNS-rebinding guard expects to stay loopback-only
  must not be widened to the tailnet or funnel unintentionally.
- **Sign-in and invite links** (`own.server.ts`, the DeviceLinks store): link minting, expiry and
  revocation, and anything that could let a link outlive its person or grant more than it should.
- **The tailcat bridge** (`bridge.ts`): the address is a bearer capability — `--key=new` every run (never a
  saved key), never stored in the ledger, ending at its time and on shutdown, with a stale child killed on load.
  Anything that could let an address outlive its run, or be read by someone other than Admin, is a problem.
- **The link ledger and Who's who** (`ledger.ts`, `who.ts`): the control tick's alone (Admin). The ledger keeps
  origins only — never a token, path or hash — and the alias never renames a person.
- **The PWA service worker and asset routes** (`web.tsx`, `worker.ts`, `assets.ts`): caching and
  ranged-read (`kind: "bytes"`) behaviour must not serve stale or truncated content to a different
  person.

## Fixes and disclosure

Fixes land on `main` first and ship in the next release; the advisory is published once a fixed
version is out. Reporters are credited in the advisory (and `CHANGELOG.md`) unless they prefer to
stay anonymous.
