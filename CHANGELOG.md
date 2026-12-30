## [0.2.3] — 2026-12-30

### Added

- **A plugin-local root CA for the NetBird door, with a downloadable certificate.** The door now keeps its own root
  CA in the cache directory (0700), `ca.pem` with its key `ca-key.pem` (0600), and signs a per-address leaf
  certificate with it (`cert.pem`/`key.pem`, 0600): the leaf lasts 397 days and is renewed automatically with 30
  days to spare, the CA is reused across addresses and renewals, and an old self-signed or corrupt leaf is replaced.
  The CA is public to download once it exists: a new public route `GET /_remote-roam/netbird-ca.pem` serves it as
  the attachment `remote-roam-netbird-ca.pem` (404 before the first door certificate), the **NetBird** tab's door
  box gains a **Door certificate** row with **Download CA certificate**, and
  [NETBIRD.md](NETBIRD.md) / [README.md](README.md) explain installing it once per device to stop the browser
  warning. The door's own probe verifies the listener against that CA and the leaf's fingerprint (building on the
  0.2.1 TLS verification fix).
- **The NetBird door box shows its CA fingerprint.** The NetBird state carries the local root CA's SHA-256
  fingerprint (colon-separated uppercase hex, empty until a CA exists), and the door box shows it beside the
  **Download CA certificate** link so a device can confirm it has the same CA installed.

### Changed

- **The NetBird tab's dot now means “the NetBird door is open”.** Green while the door is open (mirroring
  **OpenTunnel**), amber while the door reports an error or NetBird is unreachable, and no dot otherwise. The
  accessible tab label follows the same state.
- **The Remote Access panel re-renders less.** The heavy row components — tailnet peer rows, NetBird peer rows,
  who lines, ledger rows and sections, the QR displays and the shared duration picker — are memoised with stable
  callbacks (`React.memo` with split arm/remove callbacks where needed); the NetBird door QR also uses the bounded
  module-level QR cache. No wholesale rewrite.
- **Fewer redundant NetBird/Headscale requests in the worker tools.** New `netbirdSnapshot` and
  `headscaleSnapshot` methods answer the fresh state part and the peers/devices list from one API round trip; the
  NetBird and Headscale worker tools use a snapshot for their reads and after setup-key/join-key minting, peer or
  device removal and device approval instead of fetching status and list separately.

### Removed

- **Remote Roam no longer downloads or installs OpenTunnel (or any external tool).** The panel's **Download**
  button, the `tunnelInstall` action and the `opentunnel` worker tool's `install` option are removed; install the
  `opentunnel` CLI yourself (on `PATH` or at `$OPENTUNNEL_BIN`, or use an existing cache copy), and if it is missing
  the panel says so and points to the README. [README.md](README.md)'s **Requirements** and
  [NETBIRD.md](NETBIRD.md) list every external dependency — the Tailscale CLI, a Headscale server, the NetBird stack
  and client, the OpenTunnel CLI, the tailcat binary and OpenSSL for the NetBird door — and point to installation
  guides. The plugin has no postinstall or self-install step.

### Fixed

- **The OpenTunnel door watches its detached daemon.** While a door session is armed, a lightweight 30-second
  check (unref'd, never overlapping, cancelled on close/expiry, generation-guarded against stale runs) verifies the
  `opentunnel` daemon still answers; if it is gone, the door runs the same cleanup as the load-time reconcile —
  recording visits, emptying routes, revoking the door's and links' ledger rows, clearing the stored state and
  disarming all timers.
- **Private cache directories and tighter bridge identity.** A shared `ensurePrivateDir` helper creates the plugin's
  cache directories (bridge/funnel, NetBird, Headscale) private to the server's user (0700). Clearing a bridge
  marker now removes it only when it names this run's pid (a marker with another pid, even 0, is left for that
  run).
- **The NetBird door adopts its orphaned listener across reloads and platforms.** A reloaded module instance now
  recognises the previous instance's listening socket from a shared same-process listener registry on any OS and
  for IPv4 or IPv6 addresses (with the Linux `/proc` scan as the fallback), instead of failing with `EADDRINUSE`;
  a listener presenting a foreign certificate is still never adopted.
- **The PWA manifest describes Remote Roam, not just Tailscale.** The web app manifest's description now names
  all of Remote Roam's doors — Tailscale, Headscale, OpenTunnel and NetBird — instead of “Pi Roam, over this
  machine's Tailscale.”
- **OpenTunnel visit tally and ledger lookup hardening.** Tunnel visit tallies write a ledger row only when that
  row's absolute count or last-use time moved, and a door read asks for the ledger rows of live links older than
  the newest 100 rows instead of leaving their names blank.
- **Ledger, bridge and person lookups cover more rows.** The bridge activity and revoked-row scans now look at up
  to 200 recent ledger rows (matching the current run's expiry); `funnelStart` reuses its control-server read
  instead of reading it twice; `listPeople` is capped at the contract's 1000 rows.

### Internal

- **CI and a tracked lockfile.** `.github/workflows/ci.yml` runs `npm ci`, `npm run check` and `npm test` on Node
  26.15.1 for pushes to `main` and pull requests, with read-only repository permissions. `package-lock.json` is
  now tracked for reproducible CI installs; npm still does not include it in the published tarball.
- **Frontend test dependencies and a sign-in page behaviour test.** React, `react-dom`, their types,
  `@earendil-works/elanor-react` and happy-dom are declared as direct devDependencies so `tsc` works from a clean
  install. The new `test/signin-page.test.ts` serves the longer-lived sign-in link page, parses it with happy-dom
  and runs its inline script with a stubbed `fetch`, covering the `data-` attribute wiring, fragment/path token
  reading, the bearer header and the 200, 403, still-signed-in and failed answers.
- **Per-door modules with reload-safe shared state.** `server.ts` (about 2600 lines) is split into per-door
  modules — `tunnel-door.ts` (the OpenTunnel door and its timers/presence check), `netbird-service.ts`,
  `headscale-service.ts`, `bridge-service.ts`, `qr.ts`, `pwa.ts` and `util.ts` — leaving `server.ts` as facet
  wiring, status refresh, the funnel dead-man switch and shared link/ledger glue. Door runtimes (tunnel lock,
  timers, armed time, last visit tally, NetBird last check, bridge lock, server runtime/funnel timers) are shared
  through `globalThis` `Symbol.for` keys and repaired field by field on adoption, so a plugin reload adopts the
  running doors instead of double-arming timers or dropping them; the OpenTunnel door's presence check and its
  reload adoption are covered by tests in `test/opentunnel.test.ts`.

## [0.2.1] — 2026-12-30

### Fixed

- **TLS verification for the NetBird door, and no code built into the sign-in link page.** The NetBird door's probe
  now verifies the listener's certificate against the door's own certificate (trusted as the only anchor, with its
  fingerprint as the identity check) instead of disabling certificate validation, and reports a certificate failure
  as a foreign listener; the NetBird door tests verify against the door's own certificate too. The longer-lived
  sign-in link page carries its route, storage key and failure lines as escaped `data-` attributes that a fixed
  script reads from the DOM, instead of interpolating values into the inline JavaScript. Addresses the GitHub
  code-scanning alerts.

## [0.2.0] — 2026-12-30

### Added

- **Per-link activity in the ledger, a cleaner bridge log, and a NetBird door connection log.** Ledger rows gain
  `uses` and `lastUsedAt` and show **used N times · last when** once used: OpenTunnel rows count connection-opened
  events on the door's or link's route (the tallies are idempotent, updated while the door is read, stopped,
  rotated, revoked or expires); Tailcat bridge rows count their access-log lines; longer-lived sign-in links note
  their redemption. The default 10-minute Pi Roam device link and Pi Roam's own invite links do not report
  redemptions back, so those stay uncounted. The Tailcat bridge's access log is now structured
  `{ at, kind, text }` with `peer`/`conn` parsing, a timestamp and the bridge's name, instead of raw lines. The
  NetBird door keeps its latest 40 connection events (timestamp, client address, open/close) in memory while open
  and shows them in its **Connection log**.

- **One “Valid for” picker on every door, up to 3 months.** The funnel, tailcat bridge and OpenTunnel door
  (open, extend, and the Share dialog's guest funnel) and sign-in links now share one time picker: 10 or 15
  minutes, 30 minutes, 1, 2, 4, 8, 12 or 16 hours, 1, 2, 5, 7 or 14 days, or 1, 2 or 3 months (30-day months; at
  most 90 days). Long timers re-arm in safe steps past Node's ~24.8-day timer limit, so a 90-day door or bridge
  stays open instead of closing at once. `durationMs` accepts up to `90d`; OpenTunnel extend caps at 90 days
  ahead. New and changed layout: each row shows **Valid for** + the same dropdown + one action button (or
  **Extend by** + dropdown + **Extend** on an open door), instead of separate per-duration buttons.

### Fixed

- **A NetBird setup-key row can be revoked after NetBird is not set up.** Clearing or losing the NetBird
  configuration used to leave a live setup key row in the ledger whose Revoke refused ("its setup key cannot be
  revoked without the configuration"), and live rows cannot be removed. Revoking now still calls NetBird when a
  configuration is saved; without one, the row is marked `revoked` locally so it moves to history and can be
  removed. Fixes #2.

### Added

- **A sign-in link's time is chosen.** Links & QR's **Sign-in link** gains a **Valid for** selector — 10 minutes
  (the default, Pi Roam's own one-use device link), 30 minutes, 1, 2, 8 or 24 hours; on an open OpenTunnel door
  the link never outlasts the door, and a note says when the door closes sooner. Longer or shorter times are
  the plugin's own one-use sign-in links (`/_pi-roam/sign-in/remote.roam.link/`, a `SignInProviders` provider
  redeeming through Pi Roam's `SignInFlow`, the secret kept only as its hash), recorded in the ledger and
  revocable as before; a newer link of either kind replaces the person's earlier one, and a removed person's
  links go with them. `signInLink` and `tunnelSignIn` (and the `signin-link` / `opentunnel-signin` tools) take
  an optional `duration`.

## [0.1.0] — 2026-12-28

### Changed

- **The first release as Remote Roam.** "Tailscale Roam" becomes **Remote Roam** — npm package
  `remote-roam`, Pi Roam plugin `remote.roam`, GitHub repo `jpj73ak/remote-roam` — because it does far more
  than Tailscale. The version is reset for the new name: the old npm name `tailscale-roam` (up to 0.2.2) is
  retired, and Remote Roam starts at 0.1.0. Pi Roam keys a plugin's stored data by its plugin name, so the
  renamed plugin starts fresh: the access thing is seeded anew and the old link ledger and who's-who notes are
  not carried over (the old rows stay in the database, unused). Everything outside the database keeps working —
  the old cache dir (`~/.cache/pi-tailscale-roam`) is still used as the cache fallback, so the NetBird
  configuration, the door certificate, the OpenTunnel state and the tailcat binary need no move; new installs
  use `~/.cache/pi-remote-roam`. The cache is set by `REMOTE_ROAM_CACHE`, with `TAILSCALE_ROAM_CACHE` still
  honoured. The access thing's old seed name "Tailscale access" becomes "Remote Access" on load (that part
  already shipped in the old 0.2.5 line, below).
- **Headscale (Phase 1).** The plugin reads which control server the Pi's `tailscale` client is joined to
  (`tailscale debug prefs`'s `ControlURL`): the **Tailscale** tab shows it — **Tailscale** or **Headscale** with
  its URL — via the new `controlServer` method (also carried as `control` on `Status` and the `status` agent
  tool). On a Headscale-joined Pi the **funnel** is not available (it rides Tailscale's hosted ingress): its row
  is replaced by a note pointing to the OpenTunnel or NetBird door, `funnelStart` refuses with a plain sentence
  before running any `tailscale funnel` command, and the tab notes that Serve's HTTPS needs Headscale 0.30+ with
  `dns.certificates` and a public base domain. Everything else — MagicDNS name, peers, Serve, links, tailcat —
  works as on Tailscale. 2 new tests (a stand-in `tailscale` CLI).
- **Headscale, Phase 2 - devices and join keys through the API (0.30 or newer).** When this Pi's control server
  is Headscale, the **Tailscale** tab gains a **Headscale** section over Headscale 0.30's Tailscale-compatible
  API at `/api/v2`. **Set up** pastes an admin API key (`hskey-api-…`) once — the server URL is never typed, it
  comes from the Pi's client (`ControlURL`) — made on the server with `headscale api keys create --user <you>`
  (a user-owned key is needed to mint untagged auth keys); the key is kept in one 0600 cache file
  (`headscale.json`), never shown again, and never in the ledger, the panel or the logs. The section shows a
  state chip (ready, with the device count / can't reach / not set up), **Test** and **Forget…**, the server
  URL, whether device approval is on, and whether HTTPS for Serve is enabled, plus the device list (name,
  address, user, online, last seen) with **Approve** / **Unapprove** (when approval is on) and a two-step
  **Remove…**. **Join a device** mints a one-off, preapproved auth key described "Pi - <who>" (capped at 50
  chars), lasting 1–90 days (7 by default; the joining device needs a Tailscale client 1.86+): the plain key
  (`hskey-auth-…`) and its `tailscale up --login-server <url> --authkey <key>` command are shown once and kept
  nowhere. Its ledger row reads purpose `headscale-key`, channel `headscale`, origin the Headscale URL's
  origin, key id `headscaleKey` — never the plain key — and is revocable from the ledger, which deletes the key
  on Headscale (a device that already joined stays until removed). New contract methods `headscaleCheck`,
  `headscaleDevices`, `headscaleJoinKey`, `headscaleRemoveDevice`, `headscaleAuthorizeDevice`,
  `headscaleConfigure`, `headscaleClear` (the two reads on the read tick, the rest on control), the
  `headscale` agent tool (`configure` / `clear` / `join-key` / `remove-device` / `authorize`; no options checks
  with the device list), and the ledger's links table at v3 (an additive optional `headscaleKey` column). 7 new
  tests against a stand-in Headscale `/api/v2` server — 66 in all; not yet tested against a live Headscale
  0.30 server (0.30.0-beta.1 as of 2026-12-28).
- **The Remote Access page has five tabs.** It keeps its name, **Remote Access**, and has five tabs —
  **Tailscale**, **OpenTunnel**, **NetBird**, **People** and **Links & QR**. The first three are the ways in.
  The **People** tab holds who's who (aliases and **Remove person…**), **Add a person** — a name, a role and
  which door the invite link opens on, making an invite link for a new person with the link and QR shown right
  there (once they open it and sign in, they appear in the people list) — and an **Invited — not yet joined**
  list taken from the live invite rows of the ledger (an OpenTunnel invite carries **Revoke**; a tailnet or
  NetBird invite, Pi Roam's own, points to Share instead). The **Links & QR** tab holds the link maker —
  sign-in link, invite a new person, invite an existing URL from Share, and a NetBird setup key, each with its
  door choice and its link and QR — and the **Link Ledger** (relabel, revoke, history and remove). The three
  way-in tabs carry a state dot in place of the row of chips beside the heading: **Tailscale** green while
  Serve, the funnel or the bridge is up; **OpenTunnel** green while the door is open (amber on a problem);
  **NetBird** green when ready (amber when unreachable). The People and Links & QR tabs have no dot.

## Before: as Tailscale Roam (0.1.0 – 0.2.5)

The entries below are the history under the old name. Their version numbers are the old `tailscale-roam`
line; the features they describe ship again in the 0.1.0 release above, under the new layout.

### [0.2.5] — 2026-12-28

#### Added

- **A fifth door: self-hosted NetBird.** [NetBird](https://github.com/netbirdio/netbird), the
  self-hostable WireGuard mesh, as a way in — **self-hosted only** (a NetBird Cloud account will not work): the
  plugin talks to *your* management server's REST API and never installs, starts or manages the stack.
  [NETBIRD.md](NETBIRD.md) is the owner's guide to standing the stack up in containers under its own user
  (podman-first, behind an existing Caddy, with nothing private in this repo). In the panel's **NetBird tab**: a
  **NetBird** line (state + **Set up** / **Test** / **Forget** — the token is pasted once, kept in one local 0600
  file, never shown again, never in the ledger), the network's peers (connected, address, last seen, user,
  per-peer **Remove**) and this Pi's own place on it, and — in **Links & QR** — a one-off
  **Setup key** for a device: the key's plain text is shown exactly once, copy-only, never stored; its ledger row
  (channel `netbird`, origin the management host only) is revocable like any link, and revoking stops new joins —
  a device that already joined stays until its peer is removed. New `netbird.ts` (the API client with friendly
  plain-English failures), contract methods `netbirdCheck/Peers/SetupKey/RemovePeer/Configure/Clear`, the
  `netbird` agent tool, and a ledger table that gains an optional `netbirdKey` column through a versioned,
  additive migration (old rows keep reading). 18 new tests — 46 in all.
- **The NetBird door — Pi Roam reachable over your NetBird mesh.** When this Pi is itself a NetBird peer (the
  official client installed on the host and joined with a setup key:
  `curl -fsSL https://pkgs.netbird.io/install.sh | sh`, then
  `sudo netbird up --management-url https://<your-netbird-host> --setup-key '<key minted in the panel>'`), the
  panel says "This Pi is on the network as <name> at <100.x address>" and the plugin opens the door by itself: a
  TLS listener on the Pi's NetBird address, on the same port number as Pi Roam's own loopback port, behind a
  **self-signed** certificate the plugin makes for that address with `openssl` (kept in the plugin's cache, the
  key 0600; a plugin reload adopts the listener already open instead of fighting it). Browsers show its certificate warning once per device — **Advanced → Proceed** — and the traffic
  itself rides the NetBird WireGuard tunnel. There is no NetBird config beyond the Pi having joined and, in
  **Remote Access → NetBird**, the state being ready (**Test** re-checks and opens or closes the door with the
  Pi's address). The door's address, `https://<100.x address>:<port>`, appears in the NetBird area with a **Copy**
  button (and a QR code), and Pi Roam admits its host only while the door is open. **Links & QR** → **Where it
  opens: NetBird** now makes a one-time, 10-minute **Sign-in link** (for the owner or a person), **Invite
  someone new** and **Invite link from Share** (a pasted Share invite rewritten onto the door: `inviteLink`
  gained an optional `via`) at that address while the door is open; while it is not open (the Pi is not a peer)
  those kinds are disabled with the reason, and **Setup key** stays (it joins devices to the mesh). Ledger rows for these
  sit on channel `netbird`: sign-in rows are revocable (the device link is forgotten, like tailnet and
  OpenTunnel ones) and setup-key rows revoke the key (a joined device stays until its peer is removed). It works
  the same whether the Pi hosts the NetBird stack itself on this machine or is just a client of someone else's
  NetBird network. New `netbird-door.ts` (the listener, its certificate and its admitted host), the door's state
  beside the NetBird part, `signin-link` / `invite-new` at `via: netbird`, and `inviteLink`'s `via`.

#### Changed

- **The panel is now "Remote Access", in tabs (as it stood then; see the five-tab layout in 0.1.0 above).**
  "Tailscale access" becomes **Remote Access** — the thing's default name and the page title, still one
  Admin-only thing on the Settings face at that time — and the page is organised into tabs, in order:
  **Tailscale** (the Pi's `.ts.net` address, *Checked…* / **Refresh** / last problem, Serve, the public funnel,
  the tailcat bridge, tailnet peers), **OpenTunnel** (the door line — open 30 min / 2 h / 8 h, +30m / +2h / +8h,
  **New address**, **Stop**, **Download** — and the OpenTunnel door box: its address and QR, links on their own
  addresses, the access log), **NetBird** (the NetBird line — **Set up**, **Test**, **Forget** — this Pi's
  place, the NetBird door's address, the peers with **Remove**) and a last tab holding the people and links
  sections (**People**: who's who, **Remove person…**; **Links & QR**; **Link ledger**) — People and Links & QR
  becoming tabs of their own, as described at the top of this file, came later.

### [0.2.3] — 2026-12-28

#### Added

- **Ways in — a fourth door: OpenTunnel.** A public HTTPS address for this Pi with **no Tailscale account and no
  guest software** ([`opentunnel`](https://github.com/anomalyco/opentunnel) v0.7.0: a **blind TLS tunnel** — the
  certificate's private key stays here, the relay only reads the hostname and forwards the still-encrypted bytes
  to this machine's `opentunnel` client, which terminates TLS and hands the request to Pi Roam's own loopback
  port). In **Ways in**: **30 min · 2 h · 8 h** (with an optional "who is this for?"); the door opens on a fresh
  **random 16-hex route** (`https://<route>.<id>.opentunnel.xyz`) with its QR code and closing time; **New address**
  rotates it (the old route dies at once), **Stop OpenTunnel** closes it now. It closes of itself at its time
  (timer + minute guard) and dies with Pi Roam's shutdown; on load an open door is adopted (its timer re-armed),
  one past its time or with its service gone is ended and its addresses revoked.
- **Sign-in at the door — the missing "Login" step.** The door shows Pi Roam's signed-out page until a browser is
  signed in at its address. The door's box now says so and makes the link: **Sign in as** *You (the owner)* or a
  person (by alias and name) → **Sign-in link & QR** — a one-time 10-minute link at the door's **own address**
  (same origin as the door), minted through Pi Roam's own `DeviceLinks` store (as recovery links are), with its QR
  code. Opening it on the device signs that browser in as them; the door page then shows their Pi. Ledger:
  `owner-login` for the owner, `recovery` for another person, channel `opentunnel`, origin the tunnel's host only
  (never the door's random route). New control-tick method `tunnelSignIn` and `opentunnel-signin` agent tool.
  Recovery links minted at an OpenTunnel address (the panel opened on the door, or `SignInRecovery.makeLink` with a
  door origin) now record the same `opentunnel` door and host-only origin; the recovery remote's admitted-host check
  now reads the composed router's `hosts` Set (it read an array/object shape, so on a live router it missed every
  admitted host). A newcomer joining through the door: copy the Share invite link (**Show link** on its row), paste
  it in **Links & QR**, press **OpenTunnel link & QR** — the door's link hint now says so.
- **Inviting someone new at the door (e.g. Guest).** The door's box gains **Someone new (not in this Pi yet)**: a
  name field (*Who is it for? e.g. Guest*) and a role (**Participant** default, **Viewer**, **Editor**, **Admin** —
  Admin reaches private places too) → **Invite link & QR**. It makes Pi Roam's own one-use invite link to this Pi
  (`Workspace.invite`, note = the name) and puts it on a **fresh random door route** of its own:
  `https://<route>.<id>.opentunnel.xyz/_pi-roam/invite/#…`. Whoever opens it answers the invite page (name offered
  from the note), joins with the role and is signed in at that address. The invite lasts the door's remaining time
  and expires with the door (as does its route; **Revoke** kills that address alone). Recorded in the ledger as
  `invite` on the `opentunnel` door, named for Guest, origin the tunnel's host only (never the route). New
  control-tick method `tunnelInvite` and `opentunnel-invite` agent tool.
- **The OpenTunnel access log, live in the panel.** Each visit from the daemon's log shows the time, how it came in
  — **Door**, or the link's owner-given name — the visitor's address as the relay saw it, and whether they came in
  or left, with the connections open right now. A visit is filtered to the current session.
- **Per-link OpenTunnel routes — one address per link, revocable alone.** In **Links & QR**, while the door is
  open, **OpenTunnel link & QR** puts the pasted link's path on a **fresh random route of its own**
  (`https://<route>.<id>.opentunnel.xyz/…`), answers it with a QR code and records a ledger row: invite, door
  **OpenTunnel**, who it is for, bound to the door's closing time. The door's panel lists every live link route
  with its URL, copy button and **Revoke** (that route leaves the routes file and the ledger row reads
  `revoked`); all of them also die with the door.
- **Ledger: the OpenTunnel door and `revoked`.** New ledger purpose **OpenTunnel door** (`door` — one row per door
  address; New address revokes the old row and opens a new one, carrying the name), new door **OpenTunnel**
  (`opentunnel`) for the door and its links, and a new state **`revoked`** — an address taken away before its time
  (a revoke, a rotation, a stop). A door's natural closing leaves its rows `expired`. **The ledger keeps the
  tunnel's own host as the origin, never the random route** (the route is the link's secret, as the tailcat
  address is its own).
- **Pi Roam's host admission, followed live.** Pi Roam refuses a `Host` no plugin admits: a plugin document
  (`TunnelStore`: the door's own state — hostname, routes, closing time, revocations) derives the admitted host
  names and the plugin contributes them to `Http` **only while the door is open** (the door's route + each live
  link route). No Settings → Public address step is needed for the door to work; add the host there only if you
  want Pi Roam's own copied invite links to open on it.
- **The `opentunnel` binary, installable from the panel.** **Download opentunnel (3 MB)** fetches the release
  (`v0.7.0`, platform-specific static build from GitHub releases) and verifies the archive's **SHA-256 against
  the release's `SHA256SUMS`** before unpacking it into `~/.cache/pi-tailscale-roam/opentunnel/opentunnel`. The
  lookup is `$OPENTUNNEL_BIN`, that copy, then `PATH`; `$OPENTUNNEL_API` is honoured for a self-hosted server.
- **Isolation and the shutdown path** (`opentunnel.ts`). Every `opentunnel` command runs against this plugin's
  own XDG directories under `~/.cache/pi-tailscale-roam/opentunnel/` (0700/0600) and with a `PATH` that names
  one empty directory of ours — so the CLI finds no `systemctl`/`launchctl`, `up` runs a plain detached
  `serve`, and the door never registers a login service. Routes are written to the plugin's own `pi.toml`
  (sorted, 0600) and the daemon is reloaded over its control socket (`$XDG_RUNTIME_DIR/opentunnel/pi.sock`);
  closing falls back from `opentunnel down` to the socket; Pi Roam's shutdown hook stops it synchronously.
- **New agent tools**: `opentunnel` (state; `on: true` with a `duration` and `intendedFor`; `on: false`; `rotate`;
  `install`), `opentunnel-link` (a link on its own OpenTunnel address, with its QR), `opentunnel-revoke` (revoke
  one link route), `opentunnel-signin` (a one-time sign-in link at the door's address) and `opentunnel-invite` (a
  new person's one-use invite on its own door route). New control-tick methods: `tunnel`, `tunnelStart`,
  `tunnelStop`, `tunnelRotate`, `tunnelLink`, `tunnelRevoke`, `tunnelSignIn`, `tunnelInvite`, `tunnelInstall`, plus
  `signInLink`, `inviteNewLink`, `revokeLink`; new contract shapes `TunnelState`, `TunnelLink`, `TunnelVisit`,
  `InviteRole`, `LinkVia`; new tools `signin-link`, `invite-new`, `revoke-link`.
- **Tests**: `test/opentunnel.test.ts` (6) on a whole test server with a stand-in `opentunnel` CLI (`$OPENTUNNEL_BIN`,
  `$TAILSCALE_ROAM_CACHE`): open (address, QR, routes file, door ledger row, visits), per-link route (path kept,
  ledger row, named visit, revoke alone, door row not revocable, unknown refused), rotate (new route, old revoked,
  time and name kept), stop (service stopped, routes gone, rows revoked), closing time (timer ends it, rows
  expired), failed start (closed, problem recorded, no row).

### [0.2.2] — 2026-12-27

#### Added

- **One unified panel.** Settings → Tailscale access is one designed flow of `Section`s: the address block (copy
  buttons, Refresh, last problem), **Ways in**, **People**, **Links & QR**, **Link ledger**, and the tailnet
  **peers** — one look throughout (heading, a line of what it is for, content).
- **Ways in — three doors.** The tailnet (**Serve**) and the public **Funnel** as two state-chip rows with their
  buttons, and the new **Tailcat bridge**: `tailcat serve` shares this Pi's own port behind one single-use `tc…`
  address — no account, no public door. **30 min · 2 h · 8 h**; a fresh ephemeral key every run (`--key=new`); the
  panel shows the address, the guest's one-liner (`tailcat forward --open-browser <address> 0:<port>`), its QR
  code and the `[peer]`/`[conn]` access log (who connected, by node key, via DERP or a direct path). It closes of
  itself at its time and dies with Pi Roam's shutdown; a stale child from a crash or reload is ended on load; a
  second start replaces the first (the old address dies). The ledger records a `bridge` row — never the address.
  New: `bridge` / `bridgeStart` / `bridgeStop` on the control tick, the `tailcat-bridge` agent tool, `bridge.ts`
  (the binary at `$TAILCAT_BIN`, `~/.cache/pi-tailscale-roam/tailcat`, or on `PATH`), `test/bridge.test.ts` with a
  stand-in `tailcat` (start, ledger, replace, stop, closing time).
- **People — one row per person (owner only).** Their own name, the owner's words for who they really are
  (**Who's who** — Member is Real Name: one alias per person, `who` / `aliasPerson`, the person's own name never
  touched); a one-time **Sign-in link** for their existing account — the recovery link, now minted beside the
  person and named for the ledger by their alias ("Real Name (Member)"); and **Remove person**. Viewers hold none of it.
- **The link ledger.** Every link and QR made through the panel or the tools is recorded: its purpose (owner
  login, invite, recovery, bridge), who the owner made it for (a typed name like "Real Name (Member)", or a person of
  this Pi it is bound to), the door it was made to travel (Tailnet, Funnel or Bridge), the origin it opens at
  (never its secret), when it was made, when it stops working of itself, and where it stands (`live`, `expired`,
  or `replaced`: a fresh owner login replaces the older one; a newer recovery link for the same person replaces the
  older one, as Pi Roam's device links do). A link made without a name is kept, listed apart under **Unnamed
  links**. New: `ledger` on the control tick and the `ledger` agent tool.
- **Mint-time recipient.** `inviteLink` takes `intendedFor` (a name) and `person` (bind to someone already in this
  Pi; their name stands in for an empty name); the recovery `makeLink` takes `intendedFor` too. In **Links & QR**,
  *who is this for?* comes first — type a name or pick a person (picking fills their name in) — then the invite
  link, then its QR.
- **Edit who a link is for, after the fact.** `relabel` on the control tick and the `relabel-link` agent tool put
  the owner's words on a ledger row again — "Member" becomes "Real Name (Member)"; an empty name sets it back to unnamed.
  Only the claim changes; the bound person and the link's other facts stay. Each ledger row has **Edit who it is
  for** (Save / Cancel).
- **New agent tools** beside the existing five: `ledger`, `relabel-link`, `who`, `alias-person`, `tailcat-bridge`.

#### Fixed

- **The door's link list copies without showing.** **Links on their own addresses** in the door's box shows who
  each link is for, a **Copy** button and **Revoke** — the link's address itself is never written on screen any
  more (it is the link's secret; the list remains the only place to copy it again later, for the ledger never
  keeps it). A note says what the list is: links with their own door address — sign-in links at the door's own
  address and tailnet links have no route of their own and are in the ledger only.
- **Extending the open door.** The door's **Ways in** row (between **New address** and **Stop OpenTunnel**) has
  **+30m · +2h · +8h**: the
  address, its routes and the access log keep as they stand, the closing time moves out (at most 30 days ahead),
  the timer re-arms, and the ledger rows that follow the door — its own `door` row and its live links — move with
  it. Refused when the door is not open. New control-tick `tunnelExtend({ duration })`, the `opentunnel` tool's
  `extend: true` (+ `duration`), and a ledger store `extend`.
- **The open door's detail moved below the ledger.** Ways in keeps one line per door (its state, and the door's
  buttons: start / **New address** / **Stop OpenTunnel**); the door's own box — its address and QR, the links on
  their own addresses, and the **Access log** — is now its own **OpenTunnel door** section after **Link ledger**
  (before the peers), so the page reads: the ways in, the people, making links, what stands, then the door's live
  detail.
- **The ledger's door row is never "unnamed", and old rows can be cleared.** A door started without a name is now
  recorded (and shown, for older blank rows too) as **Anyone with the door link** — the door has no single person it
  is for, so it no longer sits under *Unnamed links* (rotating keeps the name, or the same default). The ledger is
  split into **live links** and **History** (expired, replaced and revoked rows, behind a *Show history (N)* /
  *Hide history (N)* toggle): each history row has **Remove** and the list has **Clear history**, leaving live rows
  only. A live row is refused by the server (*revoke it first, or wait until it ends on its own*); removing a row
  never un-revokes anything (Pi's device links and the door's revocation list are untouched). New ledger store
  `remove`, control-tick `removeLink({ link }) -> null` and agent tool `remove-link`.
- **One builder for links & QR — the door is chosen, not implied.** **Links & QR** is now one builder: first
  **Where it opens** (two radio choices with the address spelled out — **Tailnet** `https://<hostname>` or
  **OpenTunnel** `https://<route>.<id>`; one is disabled with its reason while that door is off), then **What it
  is** — **Sign-in link** (a person: *You (the owner)* or any person, one use 10 minutes), **Invite someone new**
  (who it is for + role), or **Invite link from Share** (paste a Share invite link). The result is captioned with
  both: e.g. *Sign-in link for Member (Real Name) · opens on OpenTunnel*. So a Tailnet link/QR and an OpenTunnel
  link/QR are never confused, and you pick the door before pressing the button. The door box no longer has its
  own sign-in/invite controls (one hint points to Links & QR); **People** keeps who's who and **Remove person**
  (its per-row "Sign-in link" button is gone — sign-in links are made in Links & QR with their door picked).
  New control-tick methods `signInLink({ via, person? })` and `inviteNewLink({ via, intendedFor, role? })`, and
  agent tools `signin-link` and `invite-new`. `login-link` now makes the same device-link sign-in link at the
  tailnet address (revocable, replacing the old owner-provider link). New `LinkVia` contract value.
- **Revoke on the ledger rows.** Every live **Revoke**-able link has a **Revoke** button on its ledger row: an
  OpenTunnel link route (the route dies at once), a tailnet/funnel sign-in link (the person's unused device link
  is forgotten, owner included — its token stops working), or the tailcat bridge row (the bridge stops). Rows that
  are managed elsewhere say where: the open door's address (*stop or rotate it in Ways in*) and Share invites
  (*revoke it in Share*). New control-tick method `revokeLink({ link })` (answers the row as it stands,
  `revoked`) and agent tool `revoke-link`; the door's link list uses it too. Revoked non-tunnel links are kept in
  the door's revocation list (no document format change).
- **The access thing is Admin's alone.** Its `read` tick was `atLeast: viewer`, so any person with a role at the Pi
  — a Viewer or Participant who joined through the door, say — saw **Tailscale access** in their sidebar and could
  read its state: the MagicDNS name, the tailnet, the funnel state, the Public address and the whole **tailnet
  peers** list. `read` now has no rung, like `control`: only Admin (and an Admin's agents) gets a tick of the kind,
  and Pi Roam lists a thing only to those its role gives a tick of its kind — so a Viewer, Participant or Editor
  does not see it at all and cannot hold or read it. (An invite that gives **Admin** is Admin, of course: give a
  guest Viewer, Participant or Editor — e.g. Viewer at the Pi, Participant on the project — and they never see it.)
  Tests updated: Viewer/Participant/Editor hold nothing of it; Admin reads and controls it.
- **Remove person now completes.** The second press ("Really remove {name}?") called `removePerson` on the
  recovery remote's client, where it does not exist: it threw and left the row armed. It now goes through Pi
  Roam's own `AllPeople.removePerson` (held as Pi Roam's All-people page holds it), and a failed removal disarms
  the button and shows the error.
- **Recovery links minted beside their person** (People's **Sign-in link**) so the person, their alias and the
  link live on one row; the ledger row they add is named from the alias when there is one.

### [0.2.0] — 2026-12-27

#### Added

- **Remove person (owner only).** A two-step "Remove person…" in the recovery section calls Pi Roam's own
  `AllPeople.removePerson`: one commit takes the person's row, every role row and group membership naming them,
  and revokes the invite links they made; the sign-in plugin's removed-persons step then ends their sign-ins and
  closes their links. Owners are never removable, and the button hides for them.
- **The panel's look.** Status chips for Serve and Funnel (the funnel's closing time in the chip), a key–value
  block for the addresses with copy buttons, a Links & QR section, peer rows with an online dot, a path chip and
  traffic sizes, and the recovery section above the peers.

#### Added Pi Roam mints a person's device sign-in link only from one of that
  person's own signed-in browsers, so a person locked out of all of them has no way back into their existing
  account. The panel's new **Recovery sign-in link** section (owner only, `admitOwner`-gated server remote,
  deliberately never an agent tool) mints a one-time, 10-minute device link through Pi Roam's own `DeviceLinks`
  store for an **existing** person's row — no duplicate person, all roles kept — at the Pi's configured public
  address (so it works over Serve with the funnel off), with a QR code to scan. An asked origin is accepted only
  when this Pi answers on it. See the README's "Where it fits" and "What it adds" for the honest caveat: the
  owner can sign a browser in as another person, and that is why the capability exists and why it stays
  owner-only.

### [0.1.2] — 2026-12-26

#### Added

- Funding links: Ko-fi (`jpj73ak`) as npm's `funding` field (the "Fund" button on the package page), a sponsor
  button on GitHub (`.github/FUNDING.yml`), and a README badge and section.

### [0.1.0]

#### Added

- The Tailscale access panel: this Pi's MagicDNS address, Serve and Funnel state with the funnel's closing time,
  and the tailnet's peers with their path kinds (direct WireGuard or DERP relay).
- Serve and funnel controls, and the funnel's dead-man's switch: a timer closes it at the duration's end, Pi
  Roam's shutdown closes it, a marker file re-arms it across restarts and closes it if its time is past, and the
  tailnet's serve is put back after every close (this CLI's `funnel --bg off` drops it).
- The guest funnel in the Share dialog ("Tailscale guests": 15 min / 1 h / 8 h / 24 h / Off), atop every place's
  and thing's Share.
- Login and invite links rewritten to the `.ts.net` address, each with a terminal block-character and SVG QR code.
- The PWA: web app manifest, icons, theme color and service worker, linked into every page's head.
- The tools `status`, `serve`, `funnel`, `login-link` and `invite-link` for the session's agents.

### [0.1.1] — 2026-12-26

#### Fixed

- **The app-shell worker's route streamed forever.** A `kind: "bytes"` route answers a *ranged* read: the host walks
  `read(offset, length)` through the body until a short read, so a route that ignores `offset` and answers the whole
  body every call streams it without end. Chrome assembling that script grew its buffer to GiBs and crashed
  (`WorkerClassicScriptLoader`, SIGILL) — the app's pages registered the worker on every load, so each visit to Pi Roam
  brought the browser down. The route now declares its `size` and cuts each read from its offset (`swRoute()`,
  `iconRoute()`); a test walks the ranged loop and fails if a body doesn't end (issue #1).
