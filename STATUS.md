# Where Remote Roam is — 2026-12-28

A snapshot of where the project stands, what is verified, and what is left to do. `PUBLISH.md` has the
step-by-step release commands; `CHANGELOG.md` has the user-facing record.

## Identity

| | |
|---|---|
| Name | **Remote Roam** — the ways into a Pi Roam server: Tailscale (Serve / Funnel), Headscale (self-hosted control server, devices and join keys), the tailcat bridge, the OpenTunnel door, the self-hosted NetBird mesh and its door |
| npm | `remote-roam@0.1.0` — **published 2026-12-28** (`latest`; the old `tailscale-roam` was removed from npm the same day) |
| Pi Roam plugin | `remote.roam` (was `tailscale.roam`); panel thing: **Remote Access** |
| GitHub | `jpj73ak/remote-roam` — renamed from `tailscale-roam` (old URLs redirect); `main` pushed |
| Version | **0.1.0** — reset from 0.3.0 for the new name; the first release as Remote Roam |
| Git | `main` is pushed to `origin/main` (`https://github.com/jpj73ak/remote-roam.git`) |

The rename is deliberate and complete: the package, plugin name, PWA routes, form field names, docs and the
worker tool namespace (`remote__roam__access__*`) all say Remote Roam / `remote.roam`. Pi Roam keys stored data
by plugin name, so the renamed plugin starts fresh (accepted): the old `tailscale.roam.*` rows stay in the
database unused. The cache directory still falls back to `~/.cache/pi-tailscale-roam` while it exists (new
installs get `~/.cache/pi-remote-roam`), so the NetBird config, the door certificate, the OpenTunnel state and
the tailcat binary need no move; `REMOTE_ROAM_CACHE` replaces `TAILSCALE_ROAM_CACHE` (still honoured).

## The panel today

- **Remote Access** — one Admin-only thing, one page with five tabs: **Tailscale** (address, Serve / Funnel /
  tailcat bridge, tailnet peers, and — on Headscale — the Headscale section with its devices and join keys),
  **OpenTunnel** (door, links, access log), **NetBird** (setup, peers, the
  NetBird door), **People** (who's who — alias, remove; **Add a person** — name + role + door → invite link +
  QR shown right there; and **Invited — not yet joined** — live invite rows of the ledger, **Revoke** on
  OpenTunnel invites, the Share pointer on tailnet/NetBird ones, which only Pi Roam's Share dialog can revoke)
  and **Links & QR** (the link maker — sign-in link, invite a new person, invite link from Share, NetBird setup
  key, each with its door choice, link and QR — and the **Link Ledger**: relabel, revoke, history, remove).
  Each of the three way-in tabs carries a state dot instead of the old header chips: Tailscale green while
  Serve, the funnel or the bridge is up; OpenTunnel green while the door is open (amber on a problem); NetBird
  green when ready (amber when unreachable). The dot is mirrored in the tab's accessible name
  ("Tailscale — up"). The People and Links & QR tabs have no dot.

## The doors

- **Tailscale**: Serve (`tailscale serve`), the dead-man's-switch Funnel (self-closing, marker + timer +
  shutdown hook), the tailcat bridge (ephemeral child process). **Headscale** (Phase 1 + 2): the tab reads the
  client's `ControlURL` and shows the control server (Tailscale or Headscale + URL); on Headscale the funnel
  row is replaced by a note and `funnelStart` refuses (Tailscale-hosted only), and the tab notes Serve's HTTPS
  needs Headscale 0.30+ with `dns.certificates` and a public base domain — everything else works as on
  Tailscale. Phase 2 adds management over Headscale 0.30's `/api/v2`: an admin API key pasted once into the
  Tailscale tab's Headscale section (held in one 0600 cache file, `headscale.json`, never shown again; the
  server URL comes from the client), the device list with Approve/Unapprove and two-step Remove, and one-off
  preapproved join keys (shown once with their `tailscale up` command, 1–90 days, ledger-recorded by key id
  only, revocable — which deletes the key on Headscale).
- **OpenTunnel**: the `opentunnel` CLI in its own sandboxed XDG dirs, per-link routes, dead-man's switch.
- **NetBird** (self-hosted only): the plugin talks to the management server's REST API through a **service
  user** token (Admin role; the service user is an API identity — the Pi itself is a separate peer joined with
  a setup key). When the Pi is a peer, the plugin opens the **NetBird door**: a TLS listener on the Pi's
  NetBird address, same port as loopback, with a self-signed certificate the plugin generates per address
  (`netbird-door/` in the cache, key 0600). Browsers show the one-time certificate warning; the traffic rides
  the WireGuard tunnel. `NETBIRD.md` is the owner's guide for the stack (podman, Caddy, the loopback service
  address).

## Verified

- **Published**: `remote-roam@0.1.0` on npm (`latest`, 2026-12-28; tarball 55 files, no `node_modules`, plugin
  `remote.roam` 0.1.0) and installed clean from the registry into a scratch Pi (`--pi npmcheck`): built, loaded,
  `plugin check` no findings; scratch removed. `tailscale-roam` was removed from npm the same day.
- **Tests: 66/66** (`test/*.test.ts`, Node 26 via Pi Roam's bundled node) — including the 7 new Phase 2 tests
  against a stand-in Headscale `/api/v2` server; Headscale is **not yet tested against a live 0.30 server**
  (0.30.0-beta.1 as of 2026-12-28). `pi-roam plugin check .`: no findings. Biome: clean apart from the
  pre-existing findings in `web.tsx` (QR `noDangerouslySetInnerHtml` ×4, `noArrayIndexKey` ×2). TruffleHog
  hooks: clean.
- Installed on the owner's Pi: the Remote Access thing seeds; the NetBird config
  was re-entered; the netbird client on that Pi was rejoined with a fresh setup key after the earlier peer was
  gone (`netbird status` had said `NeedsLogin`); the NetBird door came up on the new peer address and a sign-in
  link opened through it (past the one-time certificate warning, as designed).

## What is left (owner-gated)

1. Look the panel over — Remote Access (five tabs; dots on the three way-in tabs), the People tab (Add a
   person, invited list), the Links & QR tab.
2. README screenshots (`PUBLISH.md` §6) whenever you like.

## Open ideas (nothing built)

- **NetBird door certificate warning** — two options were discussed, neither chosen:
  - *A. Public certificate for a hostname*: a DNS name (e.g. under the owner's domain) whose A record points at
    the Pi's NetBird address, a Let's Encrypt cert via DNS-01, the plugin accepting an owner-supplied cert and
    door hostname, plus a renewal hook and A-record upkeep if the peer address changes.
  - *B. Plugin-local CA*: one root CA kept in the door's cache signing per-address leaf certs; the owner
    installs the CA once per device; no public DNS, no renewal, keeps `https://<100.x>:<port>` links.
- **NetBird tab dot** currently means "NetBird ready"; it could instead mean "the door is open" — a one-line
  change if wanted.
- **Headscale live test**: Phase 2 is built against 0.30's `/api/v2` and tested only against a stand-in API
  server — stand up a live Headscale 0.30 (currently the 0.30.0-beta.1 line) to verify detection, device
  approval/removal and join keys end to end.
- README screenshots (see `PUBLISH.md` §6).
