# Where Remote Roam is — 2026-12-30

A snapshot of where the project stands, what is verified, and what is left to do. `PUBLISH.md` has the
step-by-step release commands; `CHANGELOG.md` has the user-facing record.

## Identity

| | |
|---|---|
| Name | **Remote Roam** — the ways into a Pi Roam server: Tailscale (Serve / Funnel), Headscale (self-hosted control server, devices and join keys), the tailcat bridge, the OpenTunnel door, the self-hosted NetBird mesh and its door |
| npm | `remote-roam@0.2.3` — **published 2026-12-30** (`latest`; the old `tailscale-roam` was removed from npm on 2026-12-28) |
| Pi Roam plugin | `remote.roam` (was `tailscale.roam`); panel thing: **Remote Access** |
| GitHub | `jpj73ak/remote-roam` — renamed from `tailscale-roam` (old URLs redirect); `main` pushed; release `v0.2.3` published |
| Version | **0.2.3** — the current release as Remote Roam |
| Git | `main` is pushed to `origin/main` (`https://github.com/jpj73ak/remote-roam.git`) |

Remote Roam installs none of the external tools or servers it uses: Tailscale, Headscale, the NetBird stack and
client, `tailcat`, `opentunnel` and OpenSSL are user-installed prerequisites the plugin only talks to (CLI or
API). `README.md`'s Requirements lists each by feature and `NETBIRD.md` covers the NetBird side; the plugin
points at them when something is missing and installs nothing itself.

The rename is deliberate and complete: the package, plugin name, PWA routes, form field names, docs and the
worker tool namespace (`remote__roam__access__*`) all say Remote Roam / `remote.roam`. Pi Roam keys stored data
by plugin name, so the renamed plugin starts fresh (accepted): the old `tailscale.roam.*` rows stay in the
database unused. The cache directory still falls back to `~/.cache/pi-tailscale-roam` while it exists (new
installs get `~/.cache/pi-remote-roam`), so the NetBird config, the door CA and leaf certificates, the OpenTunnel
state and the tailcat binary need no move; `REMOTE_ROAM_CACHE` replaces `TAILSCALE_ROAM_CACHE` (still honoured).

## The panel today

- **Remote Access** — one Admin-only thing, one page with five tabs: **Tailscale** (address, Serve / Funnel /
  tailcat bridge, tailnet peers, and — on Headscale — the Headscale section with its devices and join keys),
  **OpenTunnel** (door, links, access log), **NetBird** (setup, peers, the
  NetBird door with its **Door certificate** / **Download CA certificate** row and **CA fingerprint**), **People** (who's who — alias,
  remove; **Add a person** — name + role + door → invite link + QR shown right there; and **Invited — not yet
  joined** — live invite rows of the ledger, **Revoke** on OpenTunnel invites, the Share pointer on tailnet/NetBird
  ones, which only Pi Roam's Share dialog can revoke) and **Links & QR** (the link maker — sign-in link, invite a
  new person, invite link from Share, NetBird setup key, each with its door choice, link and QR — and the **Link
  Ledger**: relabel, revoke, history, remove).
  Each of the three way-in tabs carries a state dot instead of the old header chips: Tailscale green while
  Serve, the funnel or the bridge is up; OpenTunnel green while the door is open (amber on a problem); NetBird
  green while its door is open (amber while the door reports an error or NetBird is unreachable). The dot is
  mirrored in the tab's accessible name ("Tailscale — up"). The People and Links & QR tabs have no dot.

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
- **OpenTunnel**: the user-installed `opentunnel` CLI (on `PATH`, at `$OPENTUNNEL_BIN`, or an existing cache copy;
  the plugin never downloads it) in its own sandboxed XDG dirs, per-link routes, dead-man's switch.
- **NetBird** (self-hosted only): the plugin talks to the management server's REST API through a **service
  user** token (Admin role; the service user is an API identity — the Pi itself is a separate peer joined with
  a setup key). When the Pi is a peer, the plugin opens the **NetBird door**: a TLS listener on the Pi's
  NetBird address, same port as loopback, behind a leaf certificate for that address signed by a plugin-local
  root CA (`netbird-door/` in the cache: directory 0700; `ca.pem`, `ca-key.pem` 0600; `cert.pem`, `key.pem`
  0600). The CA is reused across addresses and renewals; the leaf lasts 397 days and is reissued automatically
  with 30 days to spare. Browsers show a certificate warning until the CA is installed once per device: download
  it from the **NetBird** tab's **Download CA certificate** link or at `/_remote-roam/netbird-ca.pem` (404 before
  the first door certificate) and follow `NETBIRD.md`; the door box also shows the CA's SHA-256 fingerprint. The
  traffic rides the WireGuard tunnel. `NETBIRD.md` is the owner's guide for the stack (podman, Caddy, the loopback
  service address) and the CA install.

## Verified

- **Published**: `remote-roam@0.2.3` is the npm `latest` (published 2026-12-30), and GitHub release `v0.2.3`
  (tag `v0.2.3`) carries the notes and redacted screenshots. The old package
  `tailscale-roam` was removed from npm on 2026-12-28. `remote-roam@0.1.0` was installed clean from the registry
  into a scratch Pi on 2026-12-28 (`--pi npmcheck`): built, loaded, `plugin check` no findings; scratch removed.
  The clean-room check has not been repeated for 0.2.3.
- **Checks**: the full test suite passes under Node 26 — 85 tests (via Pi Roam's bundled node), including the 7
  Headscale Phase 2 tests against a stand-in Headscale `/api/v2` server, the new `test/signin-page.test.ts` (the
  served sign-in page run in happy-dom) and the OpenTunnel presence-check and reload-adoption tests. Headscale is
  **not yet tested against a live 0.30 server** (0.30.0-beta.1 as of 2026-12-28). `npm run check` (`tsc`, Biome, `pi-roam plugin check .`) is clean, and CI
  (`.github/workflows/ci.yml`) runs `npm ci`, `npm run check` and `npm test` on Node 26.15.1 for pushes to `main`
  and pull requests. TruffleHog hooks: clean.
- **README screenshots**: four redacted panel screenshots — Tailscale, OpenTunnel, Links & QR and People — are in
  `docs/` and referenced from `README.md`; hostnames, addresses, link routes, the door QR code and people's names
  are blurred.
- Installed on the owner's Pi: the Remote Access thing seeds; the NetBird config was re-entered; the netbird
  client on that Pi was rejoined with a fresh setup key after the earlier peer was gone (`netbird status` had said
  `NeedsLogin`); the NetBird door came up on the new peer address and a sign-in link opened through it (past the
  certificate warning; installing the downloadable CA once per device stops that warning).

## What is left (owner-gated)

1. Look the panel over — Remote Access (five tabs; dots on the three way-in tabs; the **Download CA certificate**
   row in the NetBird door box), the People tab (Add a person, invited list), the Links & QR tab.
2. Install the NetBird CA once per device if you want browsers to trust the door without the warning
   (`NETBIRD.md`).

## Known leftovers and follow-ups

- **NetBird door orphan adoption (M1)**: orphan adoption also covers same-process reloads cross-platform (any OS,
  IPv4 or IPv6) through the shared listener registry; the remaining limitation is the fallback OS probe, which
  reads Linux `/proc/net/tcp` and parses IPv4 only, so an orphan this host cannot probe over TLS and that is not in
  the shared registry is not adopted on macOS or on an IPv6 address (the bind error is reported).
- **Detached OpenTunnel daemon supervision**: the daemon outlives Pi Roam crashes by design; coverage is load-time
  reconcile plus the periodic 30-second daemon-presence check while the door is armed, not a host-level
  supervisor.

## Open ideas (nothing built)

The NetBird door certificate warning and the NetBird tab dot idea from the previous snapshot are done (the local
CA above; the dot now tracks the door).

- **Headscale live test**: Phase 2 is built against 0.30's `/api/v2` and tested only against a stand-in API
  server — stand up a live Headscale 0.30 (currently the 0.30.0-beta.1 line) to verify detection, device
  approval/removal and join keys end to end.

## Internal notes

- `server.ts` (about 1200 lines now) is split into per-door modules: `tunnel-door.ts` (OpenTunnel door runtime,
  lock, expiry timer, minute guard, 30-second daemon-presence check, visit tallies and door actions),
  `netbird-service.ts`, `headscale-service.ts`, `bridge-service.ts`, `qr.ts`, `pwa.ts` and `util.ts`. Door
  runtimes are shared across a plugin reload through `globalThis` `Symbol.for` keys and repaired field by field on
  adoption, so a reload adopts the running doors' timers, locks and armed times instead of double-arming or
  dropping them. `server.ts` keeps facet wiring, status refresh, the funnel dead-man switch, the shared
  link/ledger glue, the recovery remote and the PWA/CA routes.
