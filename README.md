# Remote Roam

[![Buy me a beer](https://img.shields.io/badge/🍺-Buy_me_a_beer-FF5E5B?logo=ko-fi&logoColor=white&labelColor=555555)](https://ko-fi.com/jpj73ak)

Remote access for [Pi Roam](https://pi.dev), in place of Radius Roaming. Pi Roam stays bound to loopback (its
DNS-rebinding guard intact) and Remote Roam opens the doors you choose:

- **Tailscale** — Serve at your machine's MagicDNS HTTPS address (`https://<your-host>.ts.net`) for your own
  devices, and a **self-expiring public funnel** for guests: a dead-man's switch (a timer, Pi Roam's shutdown,
  and a marker file after a restart close it) — never a port left public by accident.
- **Headscale** — the same over your own self-hosted control server: Serve with HTTPS (Headscale 0.30+),
  MagicDNS, peers, device approval and removal, and one-off **join keys** — with Funnel hidden and refused
  (it is Tailscale's hosted service).
- **Tailcat bridge** — one person, no account, no public door: a single-use `tc…` address from a `tailcat serve`
  child that closes at its time and dies with Pi Roam.
- **OpenTunnel** — a public HTTPS **blind-TLS door** with random per-link routes, a live access log, extension,
  rotation, and a dead-man's switch — no Tailscale account and no guest software.
- **NetBird** — your own self-hosted WireGuard mesh: the panel manages its peers and **setup keys**, and when
  the Pi is a peer it answers over the mesh at `https://<100.x address>:<port>` behind a TLS door whose leaf
  certificate is signed by the plugin's own local root CA (download and install it once per device from the
  panel's NetBird tab to stop the certificate warning).

And the invites and credentials that travel those doors — each a link and a QR code:

- **Sign-in links** — one-time, 10 minutes by default (or from 15 minutes to 3 months chosen beside it; at an
  open OpenTunnel door, never past the door's close), for **you** (owner login) or any existing person (a
  recovery link when they are locked out), at the tailnet address, the OpenTunnel door, or the NetBird door:
  opening it signs that browser in as them, with all their roles (no new person is ever made).
- **Invite links for a new person** — with a role (**Participant**, **Viewer**, **Editor** or **Admin**) and a
  door: a fresh random OpenTunnel route, the tailnet address, or the NetBird door; the person appears under
  **People** once they open it and sign in.
- **Share invites rewritten onto a door** — a pasted Pi Roam Share invite opened on an OpenTunnel route, the
  tailnet, or the NetBird door.
- **Device onboarding keys** — a one-off NetBird **setup key** or Headscale **join key**, shown once with its
  command (the ledger keeps only the key's id; revoking kills the key).
- **The link ledger** — every link and QR made here: what it is, who it is for, the door it travels, when it
  ends, and **Revoke** — plus **People** (who's who, aliases, **Add a person**, and **Invited — not yet
  joined**).

All of it behind one Admin-only **Remote Access** page with five tabs — **Tailscale** · **OpenTunnel** ·
**NetBird** · **People** · **Links & QR** — and the same actions as agent tools.

**Remote Roam installs nothing else.** Tailscale, Headscale, the NetBird stack and client, `tailcat`, `opentunnel`
and OpenSSL are yours to install, configure and keep working; the plugin only talks to them (their CLI or API) and
points to how to install them. See [Requirements](#requirements).

## Where it fits

Pi Roam names two unrelated things "Radius", and this plugin replaces neither one's job — only the door:

- **Radius the provider** (`@earendil-works/pi-radius`) is Earendil's optional package for their hosted models,
  web search and API access. It has nothing to do with how you reach your Pi, and you can keep whatever model
  provider you already use — this plugin is model-agnostic.
- **Radius Roaming** is Pi Roam's built-in sign-in flow (`pi-roam login --radius`), which turns on remote access
  through Earendil's service. **This is the piece the plugin replaces**: same capability — reach your Pi from
  anywhere, bring guests in — but the doors are your own (a Tailscale or self-hosted Headscale tailnet, the
  OpenTunnel relay, your self-hosted NetBird mesh, or a one-off tailcat bridge), not someone else's bundled
  service.

The two compose: a Pi signed in to a model provider of any kind keeps its models; this plugin only changes where
the browser goes. Nothing here installs, configures or replaces a model provider.

## Screenshots

Hostnames, tailnet and door addresses, link routes, the OpenTunnel door QR code and people's names are blurred.

| Tailscale | OpenTunnel |
| --- | --- |
| ![Remote Access — Tailscale tab](docs/remote-access-tailscale.png) | ![Remote Access — OpenTunnel tab](docs/remote-access-opentunnel.png) |
| **Tailscale** — address, Serve / Funnel / tailcat bridge, tailnet peers | **OpenTunnel** — the public blind-TLS door, its QR, and the access log |

| Links & QR | People |
| --- | --- |
| ![Remote Access — Links & QR tab](docs/remote-access-links.png) | ![Remote Access — People tab](docs/remote-access-people.png) |
| **Links & QR** — choose where a link opens and what it is; the link ledger | **People** — who's who, aliases, Add a person and Invited — not yet joined |

## What it adds

- **The Remote Access page** (Settings → Remote Access): one Admin-only page with five tabs — **Tailscale** ·
  **OpenTunnel** · **NetBird** · **People** · **Links & QR**. The first three tabs are the ways in, and carry a
  state dot; the People and Links & QR tabs have no dot.
  - **Tailscale tab** — your `.ts.net` address (copy button), MagicDNS name, tailnet, control server
    (**Tailscale**, or **Headscale** with its URL — see [Headscale](#headscale)) and public address,
    *Checked … ago* with **Refresh** and the last problem, if any; Serve, the public funnel and the tailcat
    bridge; the tailnet's **peers** with their path kind — **direct WireGuard** or a **DERP relay**; and, when
    the control server is Headscale, the **Headscale** section (its devices, device approval and join keys).
  - **OpenTunnel tab** — the door line (open for a chosen **Valid for** time from 10 minutes to 3 months, extend it by a chosen time, **New address**, **Stop**)
    and the **OpenTunnel door** box (its address and QR, links on their own addresses, access log).
  - **NetBird tab** — the NetBird line (**Set up**, **Test**, **Forget**), this Pi's own place on your network, the
    NetBird door's address, and the network's peers with per-peer **Remove**.
  - **People tab** — who's who and **Remove person…**; **Add a person** (a name, a role and which door the invite
    link opens on → an invite link for a new person, with the link and QR shown right there; once they open it
    and sign in they appear in the people list); and an **Invited — not yet joined** list from the live invite
    rows of the ledger (an OpenTunnel invite carries **Revoke**; a tailnet or NetBird invite, Pi Roam's own, is
    revoked in Share).
  - **Links & QR tab** — the link maker (sign-in link, invite a new person, invite an existing URL from Share,
    and a NetBird setup key — each with its door choice, its link and QR) and the **Link Ledger** (relabel,
    revoke, history and remove).
- **The doors — five ways in.**
  - **Tailnet** — `tailscale serve` (Serve on/off): your own devices only, at `https://<your-host>.ts.net`.
  - **Public funnel** — the whole internet, for a while: a shared **Valid for** picker (10 minutes up to 3 months) and the closing time shown. The funnel
    is a **dead-man's switch**: a timer closes it at the duration's end, Pi Roam's shutdown closes it, and after a
    restart the marker file closes it the moment its time is past. A funnel opened outside the plugin is never
    touched.
  - **Tailcat bridge** — one person, no account, no public door: [`tailcat`](https://github.com/tailscale/tailcat)
    `serve` shares this Pi's own port behind a single-use address (`tc…`), encrypted and hole-punched, a relay
    only as the fallback. A **Valid for** picker offers 10 minutes up to 3 months; a fresh ephemeral key every run (`--key=new`); the
    panel shows the address, the guest's one line (`tailcat forward --open-browser <address> 0:<port>`), its QR
    code and the access log under the bridge's name (each line timestamped and tagged `peer`/`connection`; node
    key, via DERP or direct). It closes of itself at its time and dies with Pi Roam's shutdown; a second start
    replaces the first. The ledger notes a bridge row — never the address. The
    binary is looked for at `$TAILCAT_BIN`, `~/.cache/pi-remote-roam/tailcat`, then `PATH` (static builds on
    tailcat's GitHub releases; the cache copy is the fallback).
  - **OpenTunnel** — a public HTTPS address with **no Tailscale account and no guest software**:
    [`opentunnel`](https://github.com/anomalyco/opentunnel) (v0.7.0) runs a **blind TLS tunnel** to this Pi — the
    certificate's private key stays here, the relay only reads the hostname you asked for and forwards the still
    encrypted bytes. A **Valid for** picker offers 10 minutes up to 3 months. The **OpenTunnel tab** keeps one line for the door (its state and
    its buttons); the door's detail — its fresh **random 16-hex route** (`https://<route>.<id>.opentunnel.xyz`), its
    QR code, the links on their own addresses, and a live **Access log** — is the **OpenTunnel door** box in the
    same tab: each visitor (the address the relay saw), whether they came in on the **Door** or on a link, and
    when they left, with the connections open now. The open door's row in the **OpenTunnel tab** has
    an **Extend by** picker to extend it (its address and links keep; the
    closing time moves out, at most 90 days ahead; the ledger rows follow). **New address** rotates the door (the
    old one dies at once); **Stop OpenTunnel** closes it now. It closes
    of itself at its time and dies with Pi Roam's shutdown. Remote Roam does not download `opentunnel`: install the
    `opentunnel` CLI yourself — a static build from
    [anomalyco/opentunnel releases](https://github.com/anomalyco/opentunnel/releases) (v0.7.0 is the pinned, tested
    release; Linux or macOS, x64 or arm64) — on `PATH`, at `$OPENTUNNEL_BIN`, or at the existing cache copy
    `~/.cache/pi-remote-roam/opentunnel/opentunnel`. If it is missing the panel says so and points at
    [Requirements](#requirements). It needs outbound HTTPS and a WebSocket to `opentunnel.xyz` (or a self-hosted
    server named by `OPENTUNNEL_API`). The plugin runs the binary against its own XDG directories under
    `~/.cache/pi-remote-roam/opentunnel/` (0700/0600) and with a `PATH` holding no service manager, so it never
    installs a login service. While the door is open Pi Roam admits its live route
    hosts (no Settings step); the host is in certificate transparency logs, the random route is not. The ledger
    keeps the tunnel's own host and **never the random route**.
  - **NetBird — the network you own, and the NetBird door.** Self-hosted NetBird only (no NetBird Cloud): the
    plugin talks to *your* management server's REST API and never installs, starts or manages the stack — your
    containers, your account; [NETBIRD.md](NETBIRD.md) is the owner's guide (podman-first, behind an existing
    Caddy, nothing private in this repo). The **NetBird tab** carries one line: state (**Not set up / Set up, not
    checked / Unreachable / N peers**), **Set up** (management URL + service-user token: pasted once, kept in one
    local 0600 file, never shown again), **Test** and **Forget**. It lists the network's peers (name, address,
    connected, last seen, user) with per-peer **Remove**, and says whether this Pi itself is on the network.
    - **The NetBird door.** If the Pi itself is a NetBird peer, Pi Roam is reachable over your NetBird mesh at
      `https://<100.x address>:<port>`. The precondition is the Pi's own membership of the network: the official
      NetBird client installed on the host and joined with a setup key —
      `curl -fsSL https://pkgs.netbird.io/install.sh | sh`, then
      `sudo netbird up --management-url https://<your-netbird-host> --setup-key '<key minted in the panel>'`.
      When the Pi has joined, the panel's NetBird tab says "This Pi is on the network as <name> at <100.x
      address>", and the plugin opens the door by itself: a TLS listener on the Pi's NetBird address, on the
      same port number as Pi Roam's own loopback port, behind a leaf certificate for that address signed by the
      plugin's own local root CA (`ca.pem`/`ca-key.pem` in the plugin's cache, the key 0600; the leaf is valid
      about 13 months and renewed automatically). Your browsers show a certificate warning until you install
      that CA once per device — download it from the panel's **NetBird** tab (**Download CA certificate**) or
      `/_remote-roam/netbird-ca.pem`, then click through it (**Advanced → Proceed**) if you would rather not; the
      traffic itself rides the NetBird WireGuard tunnel. There is no NetBird config beyond the Pi having joined
      and, in **Remote Access → NetBird**, the state being ready: **Test** re-checks and opens or closes the door
      with the Pi's address.
      The door's address appears in the NetBird area with a **Copy** button (and a QR code), beside a
      **Connection log** of the door's latest opens/closes (time, client address, connected/disconnected).
      **Links & QR** →
      **Where it opens: NetBird** then makes a **Sign-in link** (one-time, 10 minutes by default, or a time
      chosen beside it, for the owner or a person) and **Invite someone new** at that address, while the door is open — setup keys are still made there too
      (they join devices to the mesh). While the door is not open (the Pi is not a peer), those link kinds are
      disabled with the reason; **Setup key** stays. Its ledger rows sit on channel **NetBird**: a sign-in row
      is revocable (the device link is forgotten) like a tailnet or OpenTunnel one, and a setup-key row revokes
      the key (a joined device stays until its peer is removed). Either hosting works the same: the Pi can host
      the NetBird stack itself, on this machine, or be just a client of someone else's NetBird network — the
      plugin doesn't care which.
    - **Setup keys.** The **Links & QR** tab can mint a one-off **Setup key** for a device to join the mesh with:
      its plain text is shown exactly once, copy-only, never stored; its ledger row is revocable like any link
      (revoking stops new joins — a device that already joined stays until its peer is removed). Agent tool:
      `netbird` (read / `configure` / `setup-key` / `remove-peer` / `clear`).
  - **Signing in through the door.** The door shows Pi Roam's signed-out page until a browser is signed in at its
    address. Sign-in links and invites are made in the **Links & QR** tab (below), where **Where it opens** is
    chosen first:
    pick **OpenTunnel** to get a one-time **Sign-in link** (10 minutes by default; **Valid for** offers up to
    3 months, capped at the door's closing time) or **Invite someone new** at the door's **own address** — open
    it on the device and that browser is signed in there (ledger: `owner-login` or `recovery`, channel
    **OpenTunnel**, origin the tunnel's host only) — or **NetBird**, while the NetBird door
    is open, for the same at `https://<100.x address>:<port>` (channel **NetBird**).
- **The guest funnel, in the Share dialog.** Wherever you share a place or a thing, a "Tailscale guests" section
  opens the funnel for **15 min · 1 h · 8 h · 24 h** (or closes it now) — so "send someone a link" and "let them
  reach the Pi" are one screen apart.
- **People tab — one row per person (owner only).** **Who's who** — your own words for
  who the people here really are (**a nickname is their real name**): one alias per person, listed by their own name with a field
  to say who they are, and Save.
  The alias is your claim alone: the person's own name stays theirs (Pi Roam lets only the person rename
  themselves), and only Admin reads it. **Remove person…** — two-step, calling Pi Roam's own
  `AllPeople.removePerson`: one commit takes the person's row, every role row and group membership naming them, and
  revokes the invite links they made; the sign-in plugin then ends their sign-ins and closes their links. Owners
  are never removable, the button hides for them, and rows they set for others keep. The irreversible kind of
  goodbye — the softer one (end just their sign-ins, keep the account) stays in Pi Roam's own hands. **Add a
  person** — a name, a role and which door the invite link opens on — makes an invite link for a new person,
  with the link and QR shown right there in the People tab; once they open it and sign in they appear in the
  people list. Until then they are listed under **Invited — not yet joined** (from the live invite rows of the
  ledger) — an OpenTunnel invite with **Revoke**, a tailnet or NetBird invite (Pi Roam's own) with a pointer to
  revoke it in Share. Sign-in links for a person are made in the **Links & QR** tab (below), with their door
  chosen there.
- **Links & QR tab — one builder: where it opens, then what it is.**
  - **Where it opens** — pick the door as a radio choice that spells its address out: **Tailnet**
    (`https://<hostname>`, Serve), **OpenTunnel** (`https://<route>.<id>…`, the open door) or **NetBird**
    (`https://<100.x address>:<port>`, the open NetBird door). A door that is off is disabled with its reason
    (Serve off / OpenTunnel off / NetBird door not open). On NetBird, while the door is not open — the Pi is not
    a peer — the sign-in link and invite kinds are disabled with that reason, and **Setup key** stays: a setup
    key joins a device to your mesh, it doesn't travel through the door.
  - **What it is** — **Sign-in link** (a one-time link that signs a browser in as *You (the owner)* or any
    existing person with all their roles — no new person is ever created; **Valid for** picks 10 minutes
    (default: Pi Roam's own `DeviceLinks` link), 15 minutes to 3 months (1 month = 30 days), other times being the plugin's
    own one-use sign-in provider `/_pi-roam/sign-in/remote.roam.link/`, capped at an open OpenTunnel door's
    closing time); **Invite someone new** (a name and a role: **Participant** default, **Viewer**, **Editor**,
    **Admin** — Admin reaches private places too; Pi Roam's own one-use invite to this Pi, on the chosen door:
    on OpenTunnel a fresh random route `…/_pi-roam/invite/#…` lasting the door's remaining time, on the tailnet
    `https://<hostname>/_pi-roam/invite/#…` or at the NetBird door's address lasting 7 days); or **Setup key**
    (**Mint setup key**, on NetBird: a one-off key that joins a device to your mesh, shown once, copy-only,
    never stored); or **Invite link from Share** (paste a Share invite
    link — **Show link** on its row — say who it is for and optionally bind a person; on OpenTunnel it goes on a
    fresh random route of its own, on the tailnet it is rewritten to the tailnet address).
  - The result is captioned with both choices — e.g. *Sign-in link for Member (Real Name) · opens on OpenTunnel* — and
    shown as a URL with a copy button and a **QR code** (terminal block characters for the transcript, SVG for the
    panel).
  - The old `invite-link` tool rewrites a localhost link as before; `login-link` makes the same owner sign-in link
    at the tailnet address.
- **Per-link OpenTunnel addresses — one address per link.** An OpenTunnel link or invite gets a **fresh random
  route of its own** (`https://<route>.<id>.opentunnel.xyz/…`), a ledger row of its own and a place in the door's
  **Links on their own addresses** list. The list shows who each is for and two buttons — **Copy** (the address
  itself is never written on screen: it is the link's secret, and this list is the only place to copy it again
  later, for the ledger never keeps it) and **Revoke**, which kills that one address at once without touching the
  door or the other links. Sign-in links at the door's own address, and tailnet links, have no route of their own:
  they are in the ledger only.
- **The link ledger** (in the Links & QR tab). Every link and QR made through the panel or the tools is
  recorded: what it was for (owner
  login, invite, recovery, bridge, the OpenTunnel door, a NetBird setup key), **who you made it for** — a name
  you type (`Real Name (Member)`) or a person of this Pi it is bound to — the door it was made to travel (**Tailnet**,
  **Funnel**, **Bridge**, **OpenTunnel** or **NetBird**), the origin it opens at (never the link's secret; an
  OpenTunnel row keeps the tunnel host, not
  the random route), when it was made, when it stops working of itself, where it now stands (`live`, `expired`,
  `replaced` by a newer link of its kind — a fresh owner login, a newer recovery link for the same person — or
  `revoked`: an OpenTunnel address taken away before its time by a revoke, a rotation or a stop), and, once it has
  been used, its activity: **used N times · last when**. OpenTunnel rows count connections on the door's or the
  link's own route; a Tailcat bridge row counts its access-log lines; a longer-lived sign-in row notes its
  redemption. (The default 10-minute Pi Roam device link and Pi Roam's own invite links do not report redemptions
  back to this plugin, so those rows stay without a count.) A link made
  without a name is kept, listed apart under **Unnamed links**, so it is never lost and never mistaken for a named
  one (a door started without a name is not an unnamed link: its row reads **Anyone with the door link**). The
  ledger shows **live links** first, then a collapsed **History** of expired, replaced and revoked rows
  (*Show history (N)*): every history row has **Remove** and the list has **Clear history**; a live row cannot be
  removed (revoke it first), and removing a row never un-revokes anything. Who you thought a link was for stays editable — **Edit who it is for** on any ledger row, through
  `relabel` / `relabel-link` too; only that claim changes.
- **Revoking.** Every live link that can be ended here has a **Revoke** button on its ledger row (through
  `revokeLink` / `revoke-link`): an OpenTunnel link route (the route stops being served at once), a tailnet,
  funnel or NetBird-door sign-in link (the person's unused sign-in links are forgotten — Pi Roam's device link
  and the plugin's longer-lived link, owner included — so its token stops working), a NetBird setup key (revoked in NetBird when its configuration is saved; without it, marked revoked
  here so the row can be cleared — a device that already joined stays until its peer is removed), or the tailcat
  bridge row (the bridge stops). Rows managed elsewhere say where
  instead: the open OpenTunnel door's own address (*stop or rotate it in the OpenTunnel tab*) and Share invites
  (*revoke it in Share*). `tunnelRevoke` /
  `opentunnel-revoke` remain for one OpenTunnel route.
- **The PWA.** Every page's head gets a web app manifest, icons, a theme color and a service worker:
  "Add to Home Screen" on Android or iPad opens Pi Roam standalone, full-screen, at whichever door address you
  reached it on.
- **The tools** (`api("remote__roam__access")`, behind code mode): `status`, `serve`, `funnel`, `login-link`,
  `invite-link` (with `intendedFor` and `person` for the ledger), `ledger`, `relabel-link`, `who`,
  `alias-person`, `tailcat-bridge`, `opentunnel` (read / `on` / `on: false` / `rotate` / `extend`; no install
  action — the binary is user-installed, see [Requirements](#requirements)),
  `opentunnel-link` (a link on its own OpenTunnel address), `opentunnel-revoke` (revoke one),
  `opentunnel-signin` (a one-time sign-in link at the door's address, for the owner or a person, with optional
  `duration`), `opentunnel-invite` (a new person's one-use invite on its own door route), `signin-link` (the
  builder's sign-in link, `via` tailnet, opentunnel or netbird, with optional `duration`), `invite-new` (the builder's invite, `via` chosen —
  tailnet, OpenTunnel or NetBird), `headscale` (check with its device list / `configure` / `clear` / `join-key`
  with `for` and `days` / `remove-device` / `authorize`), `revoke-link`
  (revoke a live link by its ledger row) and `remove-link` (take a non-live row out of the ledger) — the panel's
  buttons from a session's agents, each resolving the one access thing itself.

## Headscale

[Headscale](https://github.com/juanfont/headscale) is the self-hosted implementation of Tailscale's control server:
the same `tailscale` client, joined with `tailscale up --login-server https://<your-headscale>`. Remote Roam reads
which control server the Pi's client is joined to (`tailscale debug prefs`'s `ControlURL`) and shows it on the
**Tailscale** tab — **Tailscale** or **Headscale** with its URL. On Headscale:

- **The tailnet, MagicDNS name, peers, sign-in links, invites and the tailcat bridge work as on Tailscale.**
- **Funnel is not available** — it rides Tailscale's hosted ingress. The funnel row is replaced by a note pointing
  to the OpenTunnel door or the NetBird door for guests, and `funnelStart` (panel, tools) refuses it.
- **Serve over HTTPS** needs the Pi's certificate from Headscale: **Headscale 0.30 or newer**, with
  `dns.certificates` enabled, `dns.base_domain` a public domain you control, and an ACME DNS-01 provider
  configured (cloudflare, hetzner, ovh and others are built in). The tab notes this when on Headscale; on older
  Headscale `tailscale serve` has no certificate to serve.

Nothing Headscale-specific is installed by the plugin, and it never installs, starts or manages your Headscale
server — the stack is yours to run. What it does, beyond reading the client's own prefs, is talk to Headscale's
API when you ask it to (next subsection).

### Managing a Headscale network from the panel (Phase 2)

**Headscale 0.30 or newer** serves a Tailscale-compatible API at `/api/v2`, and when this Pi's control server is
Headscale the **Tailscale** tab gains a **Headscale** section for managing that network through the API:

- **Set up** — paste an admin API key (`hskey-api-…`) once. The server URL is never typed: it comes from the Pi's
  `tailscale` client (`ControlURL`). The key is kept in one local 0600 cache file (`headscale.json`), never shown
  again, and never in the ledger, the panel or the logs. Make the key on the server with
  `headscale api keys create --user <you>` — a **user-owned** key is needed to mint untagged auth keys (the join
  keys below).
- **The section** — a state chip (ready, with the device count / can't reach / not set up), **Test** and
  **Forget…**, the server URL, whether device approval is on, and whether HTTPS for Serve is enabled; then the
  device list (name, address, user, online, last seen) with **Approve** / **Unapprove** (when approval is on) and
  a two-step **Remove…** per device.
- **Join a device** — mints a one-off, preapproved auth key described "Pi — \<who\>" (capped at 50 chars), lasting
  **1–90 days** (7 by default). The plain key (`hskey-auth-…`) and the command
  `tailscale up --login-server <url> --authkey <key>` are shown exactly once and kept nowhere. The joining device
  needs a Tailscale client **1.86+**.
- **The ledger** — a join key is recorded like any other link: purpose **headscale-key**, channel **Headscale**,
  origin the Headscale URL's origin, and the key's id (`headscaleKey`) — never the plain key. **Revoke** on its
  ledger row deletes the key on Headscale; a device that already joined stays until it is removed in the device
  list.

Agent tool: `headscale` (check with its device list / `configure` / `clear` / `join-key` with `for` and `days` /
`remove-device` / `authorize`).

## Secret scanning before GitHub

The repository ships its own git hooks (`.githooks/`): a **pre-commit** scan of the working tree and a
**pre-push** scan of the whole history, both [TruffleHog](https://github.com/trufflesecurity/trufflehog), failing
the git operation on any finding (and on a failed scan — never silently green). They expect `trufflehog` on the
`PATH` or in `~/.local/bin`, and run once you point git at them:

```sh
git config core.hooksPath .githooks
```

An override exists for a scanned false positive, knowingly, once: `TRUFFLEHOG=0 git commit …` — then fix the
finding and rewrite before pushing.

## The security model

- Pi Roam keeps listening on **loopback only**; the plugin never rebinds it. Reachability comes from
  `tailscale serve`, which Pi's own host-name admission gates.
- The funnel exposes **the front door, not the Pi**: an anonymous visitor sees only the sign-in page — no data,
  no sessions, no agents. Getting in takes a capability link you issued: one-use, expiring, revocable.
- The funnel's window is the attack surface, and the dead-man's switch keeps it short: default **1 h**, at most
  **30 d**, closed on expiry, on shutdown, and instantly by hand.
- For a guest with a Tailscale account, **node sharing** in the Tailscale admin console is tighter than the
  funnel (per-person reachability, no public exposure); the funnel is for everyone else.
- The **link ledger** keeps a link's origin only — never its token, path or hash — and is readable by Admin alone
  (its own tick): the owner sees who a link was made for and which door it was made to travel, nobody below.
  **Who's who** (the owner's alias per person) is the same tick's, and never changes a person's own name.
- **The Remote Access thing is Admin's alone — both ticks.** Its state names this Pi's addresses and every device
  on the tailnet, so a Viewer, Participant or Editor gets no tick of the kind and does not see **Remote Access**
  listed at all (a guest who joined through the door as Viewer at the Pi, say). Only Admin reads and controls it;
  an invite made with the Admin role is Admin, of course.
- The **tailcat bridge** exposes nothing publicly: like the rest of Tailscale's data plane it dials out to a DERP
  relay to meet its one guest, then hole-punches a direct path — there is no listening port to scan. Each run
  uses a fresh **ephemeral** key (`--key=new`, never a saved one), so the address is single-use and dies with the
  process; the address itself is never stored (not in the ledger), the bridge closes of itself at its time and on
  Pi Roam's shutdown, and a child left by a crash or reload is ended when the plugin loads.
- The **OpenTunnel door** is a public HTTPS listener by design: anyone with the door URL reaches Pi Roam's own
  sign-in page, and the door's host is in certificate transparency logs. The random route names (64 bits each)
  are the private part: not in CT, **never in the ledger**, and each one dies when revoked, rotated, stopped, at
  the door's closing time, or on shutdown. TLS terminates in this process with a key only it holds
  (`~/.cache/pi-remote-roam/opentunnel/data`, 0600): the relay sees the hostname, visitor addresses, volume and
  timing — not plaintext. The plugin runs `opentunnel` with its own XDG directories and a `PATH` without
  `systemctl`/`launchctl`, so no login service is registered; the door closes on its timer, Pi Roam's shutdown,
  and (after a crash or reload) when the plugin loads — past its time, or with its service gone, its addresses are
  revoked. Pi Roam admits the door's live route hosts only **while the door is open**, and the visitor's `Host`
  passes through verbatim (visitors can send `Host: localhost`, as with the funnel; Pi Roam's own sign-in still
  decides). Remote Roam does not download `opentunnel`: the binary is user-installed (see
  [Requirements](#requirements)), and the plugin runs it with those isolated XDG directories and `PATH`.
- The **NetBird door** listens only on this Pi's own NetBird address, and only on your mesh: the TLS listener
  terminates in this process with a leaf certificate for that address signed by the plugin's own local root CA
  (in its cache under `~/.cache/pi-remote-roam/netbird-door/`: `ca.pem`, `ca-key.pem` 0600, `cert.pem`, `key.pem`
  0600), then forwards to Pi Roam's loopback listener — Pi Roam itself still never rebinds. The CA is reused
  across addresses and leaf renewals; download it from the panel (**NetBird → Download CA certificate**) or at
  `/_remote-roam/netbird-ca.pem` and install it once per device to stop the browser warning (otherwise click
  through it, **Advanced → Proceed**); the traffic itself rides the NetBird WireGuard tunnel. Pi Roam admits the
  door's `<address>:<port>` host only **while the door is open**, and the door opens only when this Pi is a peer
  on your NetBird network and the panel's check says ready — **Test** re-checks and opens or closes it to match.

## Install

From the Plugins page: **Add plugin** → this package's npm name — or from a terminal:

```sh
pi-roam plugin install npm:remote-roam
```

Then, once:

1. Make sure `tailscale` is on the machine's PATH and logged in (`tailscale up`).
2. Open **Settings → Public address** and add your `<your-host>.ts.net` — the **Remote Access** page's
   **Tailscale** tab names it for you.
3. Run **Refresh** on the page's **Tailscale** tab; Serve comes up and the address goes live.

Funneling needs Tailscale Funnel enabled for the tailnet (the first `funnel` names the page), and on Linux the
`tailscale` CLI needs operator rights for config writes: `sudo tailscale set --operator=$USER` once.

**If the install says `npm isn't available to this Pi`**: that Pi Roam build runs a Node that ships no npm, so it
can't unpack npm sources. Clone this repository into the Pi's family plugin folder instead (every Pi there loads
it), then start the Pi:

```sh
git clone https://github.com/jpj73ak/remote-roam.git ~/.config/pi/plugins/remote-roam
```

**Upgrading from Tailscale Roam:** the Pi Roam plugin is now named `remote.roam` (was `tailscale.roam`). Pi Roam
keys a plugin's stored data by its plugin name, so the renamed plugin starts with fresh data — the access thing
is seeded anew, and the old link ledger and who's-who notes are not carried over (the old rows stay in the
database, unused). Everything outside the database keeps working: the old cache dir is still used, so the NetBird
configuration, the NetBird door's CA and leaf certificates, the OpenTunnel state and the tailcat binary need no
move. New installs use `~/.cache/pi-remote-roam`; the cache is set by `REMOTE_ROAM_CACHE`, with
`TAILSCALE_ROAM_CACHE` still honoured.

## Requirements

**Remote Roam installs nothing.** It does not install, download, start or manage Tailscale, Headscale, the NetBird
stack or client, the tailcat binary, the `opentunnel` binary, or OpenSSL — every one of them is yours to install,
configure and get working. The plugin only talks to them (their CLI or API) and points to how to install them.
Neither `pi-roam plugin install npm:remote-roam` nor the panel installs any of them, and the plugin has no
postinstall or self-install step.

### Dependencies by feature

- **Pi Roam 1.12 or newer — required for everything.** *You provide:* Pi Roam 1.12+ running on this machine and
  listening on loopback (the default). *Used for:* the host the plugin runs inside. *Without it:* Remote Roam
  cannot run. Install: <https://pi.dev>.
- **Tailscale CLI and daemon — required for the Tailscale tab and its doors.** *You provide:* `tailscale` on the
  server's `PATH`, the daemon running and the client logged in (`tailscale up`) to Tailscale's control server; on
  Linux, operator rights for Serve and Funnel (`sudo tailscale set --operator=$USER`); for the Funnel, Funnel
  enabled for your tailnet in the Tailscale admin console. *Used for:* the **Tailscale** tab's status, Serve and
  Funnel controls, and the tailnet address links open on; the plugin shells out to `tailscale`. *Without it:* the
  Tailscale tab cannot read or change anything (Serve, Funnel and tailnet links do not work); the other doors work
  on their own addresses when their prerequisites are present. Install: <https://tailscale.com/download> and
  <https://tailscale.com/kb/1017/install>.
- **Headscale server 0.30 or newer — optional, Headscale section only.** *You provide:* a self-hosted
  [Headscale](https://github.com/juanfont/headscale) server (0.30+ for the management API and Serve's HTTPS; see
  the [Headscale docs](https://headscale.net/stable/) and
  [releases](https://github.com/juanfont/headscale/releases)) that you run yourself, and the same `tailscale`
  client joined to it (`tailscale up --login-server https://<your-headscale>`). *Used for:* reading the client's
  control server and talking to Headscale's `/api/v2` with an admin API key (`hskey-api-…`) for devices, approval
  and join keys. *Without it:* the Headscale section does not appear (plain Tailscale works as above). Remote Roam
  does not install, start or manage Headscale.
- **NetBird stack and client — optional, NetBird tab and door only.** *You provide:* your own self-hosted NetBird
  management stack ([NETBIRD.md](NETBIRD.md) is the guide) and the official `netbird` client installed on the Pi
  and joined to that network ([NetBird Linux install
  guide](https://docs.netbird.io/get-started/install/linux)). *Used for:* the management REST API (peers, setup
  keys) with a service-user token, and the NetBird door the plugin opens itself on this Pi's NetBird address once
  the Pi is a peer. *Without it:* the **NetBird** tab can neither manage the network nor open the door; the other
  doors still work. Remote Roam never installs, starts or manages the stack or client.
- **OpenTunnel CLI (`opentunnel`) — optional, OpenTunnel door only.** *You provide:* the `opentunnel` binary
  yourself — a static build of v0.7.0 or compatible (Linux or macOS, x64 or arm64) from
  [anomalyco/opentunnel releases](https://github.com/anomalyco/opentunnel/releases) — on `PATH` or at
  `$OPENTUNNEL_BIN` (an existing copy at `~/.cache/pi-remote-roam/opentunnel/opentunnel` is also found); it needs
  outbound HTTPS and a WebSocket to `opentunnel.xyz` (or a self-hosted server named by `OPENTUNNEL_API`).
  *Used for:* the OpenTunnel door and its routes/access log; the plugin runs the binary in its own XDG directories
  and a `PATH` without service managers. *Without it:* the door cannot open — the panel says it is missing and points
  here. Remote Roam does not download it.
- **tailcat binary — optional, tailcat bridge only.** *You provide:* the `tailcat` binary — a static build from
  [tailscale/tailcat releases](https://github.com/tailscale/tailcat/releases) — on `PATH`, at `$TAILCAT_BIN`, or
  at `~/.cache/pi-remote-roam/tailcat`. *Used for:* the tailcat bridge (`tailcat serve …`); the plugin spawns it
  and stops it. *Without it:* the bridge cannot start; everything else works. Remote Roam does not download it.
- **OpenSSL CLI (`openssl`) — optional, NetBird door certificate only.** *You provide:* the `openssl` command on
  `PATH` (usually preinstalled on Linux and macOS; on Debian/Ubuntu and Fedora/RHEL the `openssl` package; see
  [openssl.org](https://www.openssl.org/)). *Used for:* making the NetBird door's local root CA and per-address
  leaf certificates (`ca.pem`/`ca-key.pem`, `cert.pem`/`key.pem`). *Without it:* the NetBird door cannot make its
  certificate or open; NetBird management and the other doors still work. Remote Roam does not install OpenSSL.

## Buy me a beer

If the plugin saves you a config headache or two, a beer is always appreciated — [ko-fi.com/jpj73ak](https://ko-fi.com/jpj73ak) (any amount, no account needed on your side).

## Status

0.2.3 (the current release as Remote Roam; npm `latest`, published 2026-12-30), experimental: tested on one
Linux machine against Tailscale 1.106, tailcat 0.8.0 and opentunnel 0.7.0, with one tailnet — the full test
suite passes. Headscale detection and the Funnel refusal are covered by tests with a stand-in `tailscale` CLI,
and Headscale Phase 2 by tests against a stand-in Headscale `/api/v2` server; neither has yet been run against a
live Headscale server (0.30+ needed for Serve's HTTPS; 0.30.0-beta.1 is the current 0.30 line as of 2026-12-28).
The dead-man's switch's paths (timer, marker file, document, shutdown hooks — the funnel's, the bridge's and the
OpenTunnel door's) are the parts a second machine would test best. CI runs `npm ci`, `npm run check` and
`npm test` on Node 26.15.1 for pushes to `main` and pull requests. Issues and PRs welcome — see
[CHANGELOG.md](CHANGELOG.md) for what changed.

## Developing

```sh
npm install --ignore-scripts
npm run format        # Biome
npm run check         # tsc, Biome, pi-roam plugin check
npm test              # the kind's server tests
```

Notes for machines without npm: [HACKING.md](HACKING.md).
