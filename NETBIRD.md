# NetBird, self-hosted on this server

[NetBird](https://github.com/netbirdio/netbird) is an open-source, WireGuard-based mesh VPN: peers find each other
through a control plane and then connect peer-to-peer, hole-punching where they can and falling back to a relay where
they can't — no inbound port on any client. NetBird offers a managed cloud, but this plugin supports **self-hosted
only**: your own NetBird stack, in containers, on this same server. A NetBird Cloud account will not work here.
(The rest of this guide stands up that stack; the plugin itself doesn't care which hosting you chose — a Pi that
hosts the stack on this machine and a Pi that is just a client of someone else's NetBird network reach the door
the same way, in "Join this Pi to the network" below.)

This is the owner's guide to standing that stack up and pointing the plugin at it. The bright line: **the stack is
yours to run; the plugin only talks to its management API.** The plugin never installs, starts, updates or manages
NetBird itself — if you already run Tailscale alongside it, think of this as the same arrangement: the plugin uses a
door you own, it doesn't build the house. Concretely, the plugin:

- **Reads** — the NetBird stack's status and its peers (their names, NetBird addresses, connection state).
- **Controls** — mints and revokes one-off setup keys (a key's plain text is shown exactly once, at mint time, to
  copy — never stored), and removes a peer.
- **Opens the NetBird door** — when this Pi itself is a peer on the network, a TLS listener on the Pi's NetBird
  address (see "Join this Pi to the network", below).
- **Configures** — the management URL and a service-user token you paste in once, from the panel.

All of it is Admin-only, like the rest of the access panel.

The walkthrough, in order:

1. **Prerequisites** — the packages, the user's subuid ranges, a DNS name for the stack.
2. **The other user** — create `netbird`, enable lingering, bring its podman socket up.
3. **Install** — NetBird's quickstart as that user, on the external-Caddy path; the stack's ports land on the
   host's loopback.
4. **Your Caddy** — adapt the generated snippet's upstream addresses, add it to your proxy's config, reload.
5. **First sign-in** — create the first admin in the dashboard, then a service user and its access token.
6. **Connect the plugin** — **Remote Access** panel → **NetBird tab** → **Set up**: paste the management URL
   and the token, Save (it checks at once); **Test** re-checks (and opens or closes the door, below).
7. **Aftermath** — the trusted-proxy address, a start-at-boot unit, and joining this Pi itself — that is what
   opens the NetBird door.

## Why a different user account

You asked for the NetBird stack to run under its own user account rather than the one your Pi agent runs as — and
that's exactly the right call. The stack's control plane holds its own secrets (databases, tokens, certificate
keys), and it listens on public ports, so it deserves a blast radius of its own: if anything in it is ever
compromised, the attacker lands in an account that owns NetBird and nothing else. The reverse holds too — the Pi
agent's account never holds the stack's files or its container project, so a plugin problem can't reach your VPN's
control plane.

Running the stack **rootless** under that account goes one step further, and it is why this guide is podman-first:
rootless podman has no daemon and touches no root — containers run in user namespaces owned by the plain `netbird`
user, so even a container escape lands in an unprivileged account that owns NetBird and nothing else. Least
privilege all the way down.

Not your existing containers' user, either. If you already run containers under another account — a web server, a
game — give NetBird its own rather than joining them: **one account per role.** An account that faces the internet
and runs application code sits at a different trust level than one holding your network's control plane, and two
rootless podman users cannot reach each other's containers, sockets or files at all. The one convenience of
sharing an account — proxying by container name on a single compose network — is replaced by the loopback bridge
the install path below builds, and that is NetBird's own recommended arrangement for a proxy on the same host. And the front door stays where it already is: your **Caddy** container (rootless, under
its own user) keeps 80 and 443; NetBird sits behind it like any other site you front.

## Prerequisites

### Plugin dependencies (none installed by Remote Roam)

The plugin installs none of these — not with `pi-roam plugin install`, not from the panel — and has no postinstall
or self-install step. They are yours to install, configure and get working:

- **The self-hosted NetBird stack** (management, signal, relay, dashboard, Caddy) — stood up and run by you as this
  guide describes below. The plugin only talks to its management REST API with your service-user token; it never
  installs, starts, updates or manages the stack.
- **The official `netbird` client on the Pi, installed and joined to that network** — see **Join this Pi to the
  network** later in this guide and NetBird's [Linux install
  guide](https://docs.netbird.io/get-started/install/linux). The plugin does not install or join the client; without
  it, peer management and setup keys still work, but the NetBird door does not open.
- **`openssl` on the Pi** — only the NetBird door needs it, to make the local root CA and per-address leaf
  certificate (`ca.pem`/`ca-key.pem`, `cert.pem`/`key.pem`). It is usually preinstalled on Linux and macOS (the
  `openssl` package otherwise); without it the door cannot make its certificate, while NetBird management and the
  other doors still work.

### The stack's prerequisites

- **podman**, plus what rootless podman needs and what NetBird's installer expects. On Debian, one line covers it:

  ```sh
  sudo apt install podman passt docker-compose podman-docker
  ```

  What each is for: `podman` runs the containers rootless; `passt` provides pasta, the user-mode networking rootless
  podman uses; `docker-compose` is a compose provider — `podman compose` is a thin wrapper around an external
  provider and prefers `docker-compose` when installed (podman's own docs say so); `podman-docker` installs a
  `docker` command that emulates the Docker CLI by executing podman commands, which is how NetBird's Docker-minded
  script finds what it looks for. Fedora/RHEL have the same packages under the same names.
- **Rootless podman needs the user's subuid/subgid ranges** (`uidmap` provides the helpers; most distros set ranges
  up with the account). Check with `grep netbird /etc/subuid /etc/subgid`, and if they're missing, add them:
  `sudo usermod --add-subuids 100000-165535 --add-subgids 100000-165535 netbird`.
- **A DNS hostname that resolves to this server's public IP** — e.g. `netbird.example.com`, pointing at the same
  machine your Caddy answers on. Caddy needs it for its own certificate, and NetBird's script warns if it doesn't
  resolve yet.
- **Ports.** With Caddy fronting, almost nothing changes at the front: Caddy already publishes 80 and 443 TCP (and
  443 UDP for HTTP/3), and it keeps them. The only new public opening NetBird needs is one more:

  | Port | Protocol | Who binds it | Must be public? |
  | --- | --- | --- | --- |
  | 443 | TCP | Caddy (already) | Yes — dashboard, management API/gRPC, signal, relay over WebSocket |
  | 80 | TCP | Caddy (already) | Yes — Caddy's redirects and its ACME fallback, as today |
  | 443 | UDP | Caddy (already, HTTP/3) | No change — see the QUIC note below |
  | 3478 | UDP | the NetBird stack | Yes — STUN/TURN; **cannot ride through an HTTP proxy** (NetBird's docs are explicit: STUN requires direct UDP) |
  | 8080, 8081 | TCP | the NetBird stack | No — bound to a host-local service address (see Install), for
  your proxy to reach |

  Peers themselves need no inbound ports anywhere — they dial out.

  **The QUIC note, stated carefully.** NetBird's relay can ride two transports: WebSocket over TCP 443, and QUIC
  over UDP 443. Your Caddy already spends UDP 443 on HTTP/3, so NetBird's QUIC transport is simply not available —
  and that is fine: NetBird's own ports page says clients try both and fall back to WebSocket, and "QUIC is an
  optimization, not a requirement." Relay over WebSocket (wss) behind a reverse proxy is the pattern NetBird's
  external-proxy documentation itself routes (`/relay*` as a WebSocket through the proxy). What we could not test
  from here is that fallback through *your* Caddy — it is documented, but it is on your first-peers checklist.
- **Ports below 1024 are not a concern on this path.** The `netbird` user's containers bind 8080, 8081 and 3478 —
  all above 1024 — and Caddy already handles 80/443 exactly as it does today. The `ip_unprivileged_port_start`
  sysctl that rootless podman otherwise needs for low ports comes up only in the bundled-Traefik alternative below.
- **Enough machine**: NetBird's docs ask for at least 1 CPU and 2 GB of RAM for the stack, and state no disk figure
  (we could not verify one). The container images plus the management database come to a few GB in a small network —
  keep headroom beyond that, and remember this stack shares the machine with your Pi.
- **Prefer Docker anyway?** Everything NetBird documents works on Docker exactly as written, and that is the
  lowest-friction path — the trade-off is the old one: a root daemon, and the `docker` group (if you use it for the
  `netbird` user) is [root-equivalent on the
  host](https://docs.docker.com/engine/security/#docker-daemon-attack-surface). Rootless podman avoids both; rootless
  Docker exists too if you want Docker's tooling with podman's privileges ([Docker's own
  docs](https://docs.docker.com/engine/security/rootless/)). The rest of this guide walks the podman path.

## The other user

Everything NetBird-related on this server runs as one account of its own — the same arrangement your Caddy already
has under its user. Create it once:

```sh
sudo useradd -m -s /bin/bash netbird   # or: sudo adduser netbird
```

Rootless podman needs no group and no daemon — but it does need the user's systemd session to exist when nobody is
logged in, and its socket up for compose (the `podman compose` wrapper — which the `docker compose` calls go through
via the shim — talks to the podman socket). Once, from your own account and then from the `netbird` user's shell:

```sh
sudo loginctl enable-linger netbird       # systemd starts the user's services at boot
sudo -iu netbird
systemctl --user enable --now podman.socket
```

The socket, at `unix:///run/user/<uid>/podman/podman.sock` by default, is the Docker-compatible API podman exposes
for the `netbird` user — compose speaks to it. Systemd starts user services at boot only for users with lingering
enabled; without it, the stack lives and dies with your login session.

From here on, do everything as that user — open a shell as it (`sudo -iu netbird`) or prefix single commands
(`sudo -u netbird …`). (Caddy's own user needs nothing new: it reaches the NetBird ports on the host's loopback,
as Install explains.)

## Install

One honest sentence first, because it shapes everything below: **NetBird documents and tests Docker Compose only.**
We checked every page of NetBird's self-hosting docs — podman appears nowhere in them. What *is* documented, and
what we verified against the script itself (a plain bash file, readable on GitHub), is the path for sitting behind
an existing proxy: the quickstart's reverse-proxy options `[1]`–`[5]`, and NetBird's
[external reverse proxy guide](https://docs.netbird.io/selfhosted/external-reverse-proxy). Nobody has run this exact
install under podman for you; the pieces below are verified requirements and known edges, and this path — unlike
the bundled-Traefik one — has no docker-socket mount in it at all, which was the one part we could not test.

### The primary path: you already run Caddy

Your Caddy container already owns 80/443, so NetBird's bundled Traefik is out (it wants those ports for itself);
the quickstart's option `[4] External Caddy` is made for exactly this: it generates a Caddyfile snippet and binds
the stack's HTTP ports to the host's loopback for your proxy to reach.

The script still needs a `docker` binary with a working `docker compose` subcommand (that is its first check, on
every path). Under the `podman-docker` shim, `docker …` becomes `podman …` verbatim, so `docker compose …` reaches
podman's compose wrapper. Check that much before anything else, as the `netbird` user:

```sh
docker compose version   # through the shim: podman compose → your compose provider
```

If that answers, the script's remaining Docker assumption is harmless here: it looks for the docker socket at
`/var/run/docker.sock` (or `$DOCKER_HOST`) and only warns when a socket exists but is not accessible — with podman
there is no such socket, and it proceeds. We verified that in the script.

Run it in a fresh directory of its own — the script writes its files into the directory you run it in, and refuses
to continue if it finds a `config.yaml` there already (a rerun never overwrites an installation):

```sh
sudo -iu netbird
mkdir -p ~/netbird && cd ~/netbird
curl -fsSL https://github.com/netbirdio/netbird/releases/latest/download/getting-started.sh | bash
```

The questions it asks on this path (verified against the script itself):

- **Your domain** — e.g. `netbird.example.com`.
- **The reverse proxy** — answer `4` (External Caddy). No Let's Encrypt email is asked on this path (that question
  belongs to the bundled Traefik only — verified in the script): **Caddy owns the certificate for the hostname,
  with its own ACME, exactly as it does for your other sites; the NetBird containers speak plain HTTP and h2c to
  it and never see TLS.**
- **"Is Caddy running in Docker? … Docker network (leave empty if not in Docker)"** — leave it empty. Your Caddy
  runs as another user's rootless podman container, and rootless podman's networks live inside each user's own
  podman: there is no shared network for the NetBird containers to join. Empty is also the script's cue to aim the
  generated Caddyfile at host addresses instead of container names.
- **"Bind to localhost only? [Y/n]"** — take the default, yes. This is the setting that makes the cross-user
  arrangement work: the containers publish `127.0.0.1:8080:80` (dashboard) and `127.0.0.1:8081:80` (the combined
  server) on the host's loopback, plus `3478:3478/udp` publicly — those publish lines are literally what the
  script generates, and NetBird's external-proxy guide recommends the 127.0.0.1 binding whenever the proxy runs on
  the same host. Loopback shields the ports from the network; know that it does not shield them from *other
  accounts on this machine* — that is fine here, because reaching them is exactly Caddy's job. The adaptation
  below then moves that binding from `127.0.0.1` to the host's **service address** — the one address a proxy
  running *in a container* can actually reach.

The script then prints its Caddyfile snippet (`caddyfile-netbird.txt`, also written to the directory) and pauses
with *Press Enter when your reverse proxy is configured*. The snippet, as NetBird generates it:

```caddyfile
netbird.example.com {
    # Native gRPC (needs HTTP/2 cleartext to backend)
    @grpc header Content-Type application/grpc*
    reverse_proxy @grpc h2c://127.0.0.1:8081

    # Combined server paths (relay, signal, management, OAuth2)
    @backend path /relay* /ws-proxy/* /api/* /oauth2/*
    reverse_proxy @backend 127.0.0.1:8081

    # Dashboard (everything else)
    reverse_proxy /* 127.0.0.1:8080
}
```

That is NetBird's own routing, and it matches the endpoint table in their external-proxy guide: the gRPC services
(`/signalexchange.SignalExchange/*`, `/management.ManagementService/*`, and `/management.ProxyService/*` if you ever
enable their proxy feature — the `Content-Type application/grpc*` matcher catches all of them) need **h2c** —
cleartext HTTP/2 to the backend, which Caddy's `h2c://` upstream scheme provides (Caddy's docs: it "sets the http
transport with HTTP versions … to allow cleartext HTTP/2"); `/relay*`, `/ws-proxy/*`, `/api/*` and `/oauth2/*` are
plain HTTP and WebSocket; everything else is the dashboard on 8080. WebSockets need no extra directive in Caddy —
its reverse proxy "supports WebSocket connections … performing the HTTP upgrade request then transitioning the
connection to a bidirectional tunnel" (its own docs), and it imposes no stream timeout by default, which suits
NetBird's long-lived connections (their Nginx templates set one-day timeouts; Caddy's default is *no* timeout).

**The one adaptation you must make: the upstream addresses.** `127.0.0.1` in the snippet means "the proxy runs on
the host itself" — but your Caddy runs *inside* a container, and `127.0.0.1` is per network-world: inside the
container it means the container, not the host. Two things that look like answers are not. A compose-created
network is a **bridge**, and on a bridge the default gateway is just the bridge's own address, with nothing
listening on it — connecting to it answers "connection refused" (this guide once recommended the gateway for
pasta-mode containers; a real setup proved a bridge does no such mapping, and the advice is retired).
`host.containers.internal` does not reach the host's loopback on a bridge either — connections simply hang.

The address that works, and leans on no container nicety, is one you give the **host** itself: an extra, private
address on the host's loopback **interface** — a service address that means *this machine* rather than *myself*,
so every network-world on the host can route to it, and nothing outside can (any RFC1918 address does;
`10.200.0.1` here). No firewall is needed, and a tiny systemd unit brings it back at boot:

```sh
sudo ip addr replace 10.200.0.1/32 dev lo      # 'replace', not 'add': no error when it already exists
sudo tee /etc/systemd/system/netbird-loopback.service <<'UNIT'
[Unit]
Description=Local service address for the NetBird stack (NETBIRD.md)
After=network.target

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/sbin/ip addr replace 10.200.0.1/32 dev lo
ExecStop=/usr/sbin/ip addr del 10.200.0.1/32 dev lo

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload && sudo systemctl enable --now netbird-loopback.service
ip addr show lo | grep 10.200                  # -> inet 10.200.0.1/32 scope global lo
```

Then point the stack's published ports at it instead of `127.0.0.1` — in the `docker-compose.yml` the script
wrote, change `'127.0.0.1:8080:80'` and `'127.0.0.1:8081:80'` to `'10.200.0.1:8080:80'` and
`'10.200.0.1:8081:80'`, and `podman compose up -d` to recreate both containers (the database volume is kept).
If the re-create trips over an old container (`rootless netns: kill network process: permission denied` — a
known rootless quirk while a container is running), stop and remove it by hand first
(`podman stop <name> && podman rm <name>`); if even that refuses, `sudo loginctl terminate-user netbird` clears
every stuck process in the account — re-enter, and `up -d` recreates the containers from storage, volumes
untouched.

Prove the route from inside your proxy's container before touching its config:

```sh
podman exec <caddy-container> wget -S -qO- http://10.200.0.1:8080 2>&1 | head -8
```

`HTTP/1.1 200` and the dashboard's HTML means it works — then use `10.200.0.1` in place of `127.0.0.1` for all
three upstreams in the snippet. If your machine already owns a private address you would rather use (a LAN address
on a real interface, or a VPN interface that is *not* a product you might one day remove), the same recipe works
with it — but never the public internet address (that offers the unencrypted management port to everyone), and
never an interface owned by a mesh you are running NetBird to replace.

One more setting NetBird's script itself flags on external-proxy paths: if `NETBIRD_TRUSTED_PEERS` is unset, the
server trusts forwarded client-IP headers from *any* source. Caddy's connections arrive through podman's port
forwarding, whose source address podman's rootless notes say is typically rewritten on same-host connections — so
the right value is whatever address the management service actually sees Caddy's connections coming from. Set it
on the first run if you know it (`NETBIRD_TRUSTED_PEERS=<addr>/32` in the environment), or check the server's logs
afterwards and put the address into `reverseProxy.trustedPeers` in `config.yaml` (the compose file mounts it into
the container; edit and `podman compose restart netbird-server`).

With the snippet added to your Caddyfile (as Caddy's user) and Caddy reloaded, press Enter: the script starts the
containers — two of them, `netbird-dashboard` and `netbird-server` (one container holding the management service,
signal, relay and STUN, with NetBird's **built-in identity provider**, an embedded Dex, so no external IdP to set
up) — and health-checks the server directly on the host loopback, which works unmodified under podman. Then:

```sh
podman compose ps
podman compose logs --tail=50 netbird-server
```

`https://netbird.example.com` through Caddy should answer with NetBird's setup page.

### The alternative: the bundled Traefik (only if nothing else holds 80/443)

On a machine with a free 80 and 443, the quickstart's default `[0] Traefik` stands up its own proxy with automatic
Let's Encrypt — everything NetBird documents, plus two rootless-podman edges this guide knows about but could not
test:

- **Ports below 1024**: rootless podman cannot bind 80/443 by default. The recommended fix, per pasta's own man
  page: `sudo sysctl net.ipv4.ip_unprivileged_port_start=80` (persist it in `/etc/sysctl.d/`; the alternative pasta
  documents, granting `CAP_NET_BIND_SERVICE`, is explicitly *not* recommended there). It is one system-wide number
  — every local process can then bind from 80 up — still a smaller door than a root daemon.
- **The docker socket mount**: the generated compose file mounts `/var/run/docker.sock` into Traefik, which does
  not exist under rootless podman, so the `traefik` container fails and the script's readiness wait spins forever.
  Press Ctrl+C, point that one mount at the podman socket (`/run/user/<uid>/podman/podman.sock`, its default
  rootless path, with `systemctl --user enable --now podman.socket` as the `netbird` user; on SELinux systems add
  `security_opt: ["label=disable"]` to the traefik service — podman's service man page says so), then
  `podman compose up -d` yourself.

On this server the Caddy path above is the one to use.

### After a reboot, on either path

Nothing starts rootless containers on its own. Compose's `restart: unless-stopped` brings containers back after a
crash while the user's systemd session is alive, but at boot you need systemd to do the starting: either a small
user unit that runs `podman compose up -d` in `~/netbird` (with lingering enabled, as above), or a translation of
the compose file to
[Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html), podman's own systemd generator.
NetBird documents neither — this part is yours to choose and test.

If you ever need single sign-on instead of local users, NetBird supports adding an external identity provider
afterwards (Zitadel, Keycloak, Authentik, Entra ID, Google, Okta and more — see the identity-providers guide). The
[advanced guide](https://docs.netbird.io/selfhosted/selfhosted-guide) — manual compose with a separate
`management.json` per container — is no more podman-native than the quickstart: it still drives Docker Compose, so
it saves you nothing here; we mention it because it is where NetBird's own port and IdP documentation lives.

## Where the files live — nothing private in this repo

This guide is public documentation in a public repository, and that is all the repo ever gets: no compose files, no
`.env` files, no overrides, no IdP configuration, no build info — and nothing about your actual deployment (real
hostnames, tokens, IPs) in any file in it. Keep every artifact the stack generates or you edit — the
`docker-compose.yml`, `config.yaml`, `dashboard.env`, the Caddyfile snippet with your real addresses, backups, all
of it — under the `netbird` user's home directory (`/home/netbird/netbird` here) or another private place, never
inside the plugin repo, and never in a folder anything else syncs or publishes. The Caddyfile itself stays with
Caddy, under Caddy's user. If you ever want the compose project under version control, use a private repository of
its own — an example in a public one is still a real hostname in a public place.

## First sign-in, and the service user's token

The script deploys NetBird **with no users**. Create the first one in a browser:

1. Open `https://netbird.example.com` — you are redirected to the setup page (`/setup`).
2. Enter your email, your name, a password, and click **Create Account**. You are then signed in.
   (`/setup` only answers while no user exists.)

Now make the account the plugin will use — a **service user** with a **personal access token** (the exact path,
verified in NetBird's docs):

1. In the dashboard sidebar, open **Users**, and select the **Service Users** tab.
2. Click **Create Service User** and give it a name and a role. The **User** role is read-only; the plugin needs
   **Admin**, because it mints and revokes setup keys and removes peers.
3. Open the service user from the **Service Users** tab — its **Access Tokens** section shows directly. Click
   **Create Access Token**, set its expiration, and copy the token (it starts with `nbp_`).
4. **The token is shown once.** NetBird stores only a hash; once you close the dialog there is no seeing it again.
   If you lose it, revoke it and mint another.

## Connecting the plugin

In Pi Roam's **Remote Access** panel — **NetBird tab**, the **NetBird** line, **Set up** — paste the
**management URL** (`https://netbird.example.com`, the dashboard's own address; the management API answers under
`/api` on the same host) and the token, then **Save**: the plugin writes them and calls the management API at
once, flipping the line to what it found (**N peers**, or the problem in a sentence). **Test** re-checks any
time — and opens or closes the NetBird door with this Pi's address, below; **Forget** removes the URL and token
(the stack itself keeps running).

Where the token lives after that: a **local file, mode 0600**, in this plugin's own directories under the account
Pi Roam runs as. It is never written to the ledger, never rendered in the panel after saving, never logged. If you
need to change it, paste a new one; the old file is replaced. Minting a setup key from the panel shows the key's
plain text exactly once, copy-only — it is never stored anywhere.

## Join this Pi to the network (this is what opens the door)

Joining this Pi is no longer merely optional — it is what turns the NetBird door on. The plugin manages the
NetBird network and opens the door by itself, but it does not join this Pi to it: installing the client and
joining are a machine-level change you make yourself, once:

1. Install the official NetBird client on this machine:

   ```sh
   curl -fsSL https://pkgs.netbird.io/install.sh | sh
   ```

   That is NetBird's own one-command script (their [Linux install
   guide](https://docs.netbird.io/get-started/install/linux) describes the apt/yum repository too).
2. Mint a one-off setup key in the panel — **Remote Access → Links & QR tab**, where it opens: **NetBird**,
   what it is: **Setup key** (**Mint setup key**) — or in the dashboard:
   **Settings → Setup Keys → Create Setup Key** (or **Peers → Add Peer → Generate Key**, which mints a one-off
   key that expires in 24 hours).
3. Join:

   ```sh
   sudo netbird up --management-url https://<your-netbird-host> --setup-key '<key minted in the panel>'
   ```

   The client needs root (run it with `sudo`) because it creates its tunnel device (`wt0`) and the firewall rules
   for it. Check with `sudo netbird status`.

4. The panel then shows this Pi among the peers — and, in the **NetBird tab**, "This Pi is on the network as
   <name> at <100.x address>" (peers get addresses in NetBird's own range, `100.64.0.0/10` by default): its name,
   its NetBird address, whether its connections are direct or relayed, and every other peer.
5. **The door opens by itself.** The plugin starts a TLS listener on the Pi's NetBird address, on the same port
   number as Pi Roam's own loopback port, behind a leaf certificate for that address signed by the plugin's own
   local root CA (kept in the plugin's cache under `~/.cache/pi-remote-roam/netbird-door/` — an existing
   `~/.cache/pi-tailscale-roam` keeps being used). `ca.pem` is the public root CA and `ca-key.pem` its key (0600);
   the leaf is `cert.pem` with its key `key.pem` (0600) beside them, all made with `openssl`. The CA is made once
   and reused across address changes and leaf renewals; the per-address leaf is valid about 13 months (397 days)
   and is reissued automatically when it is within 30 days of expiry or the address changes. The door's address —
   `https://<100.x address>:<port>` — appears in the NetBird area with a **Copy** button (and a QR code), beside a
   **Door certificate** row with a **Download CA certificate** link. Your browsers show a certificate warning until
   the CA is installed on the device: click through it (**Advanced → Proceed**) or install the CA once (below) —
   the traffic itself rides the NetBird WireGuard tunnel. There is no NetBird config beyond this: the Pi joined,
   and in **Remote Access → NetBird** the state is ready (**Test** re-checks and opens or closes the door with the
   Pi's address).
6. **Links over NetBird.** While the door is open, **Remote Access → Links & QR tab** → **Where it opens:
   NetBird** makes a **Sign-in link** (one-time, 10 minutes, for the owner or a person) and **Invite someone
   new** at the door's address. While the door is not open (the Pi is not a peer), those link kinds are disabled
   with the reason; **Setup key** stays — it joins devices to the mesh, it doesn't travel through the door.

None of this cares where the NetBird stack lives: the Pi can host the stack itself, on this same machine (the
rest of this guide), or be just a client of someone else's NetBird network. The panel, the door and the links
work the same either way — the plugin doesn't care which.

## Install the CA once per device

The door's leaf certificate is signed by the plugin's local root CA, so installing that one certificate on a device
makes its browser trust the door's address without the warning. While the door is open, download it in the panel
(**Remote Access → NetBird → Download CA certificate**) or from the address you open Pi Roam on:

```
https://<Pi Roam's host>:<port>/_remote-roam/netbird-ca.pem
```

(That is the same address you reach Pi Roam at — whichever door or loopback address your device uses; a phone has
to open it on Pi Roam's own address, not `127.0.0.1`.) It is saved as `remote-roam-netbird-ca.pem`; the PEM is
public (never the CA key). Install it as a trusted root in the device's settings:

- **Phones (Android)**: Settings → Security → Encryption & credentials → Install a certificate → CA certificate,
  after copying the file to the device.
- **Phones (iOS / iPadOS)**: open the downloaded file to add the profile, then enable full trust for the root in
  Settings → General → About → Certificate Trust Settings.
- **Desktops (Linux, macOS, Windows)**: import the file into the system trust store as a trusted root CA (on macOS,
  Keychain Access and mark it always trusted; on Windows, Trusted Root Certification Authorities) and restart the
  browser.

Each device needs this once. Leaf renewals and NetBird address changes reuse the same CA, so nothing has to be
redone; only if the CA files in the cache are lost or replaced do you download and install the new CA.

## Keeping it up

- **Updates**: back up first (below), then pull new images and recreate — `podman compose pull && podman compose
  up -d` — and read NetBird's [upgrade guide](https://docs.netbird.io/selfhosted/maintenance/upgrade) for breaking
  changes. Rerunning the quickstart script is **not** an upgrade path: it refuses to touch an existing install.
  Your Caddy is updated on its own schedule, under its own user, as always.
- **Backups**: copy the whole `~/netbird` directory (the `docker-compose.yml`, `config.yaml` and `dashboard.env`
  are the stack's configuration — with your edits in it), stop the stack, and copy the management database out of
  the container:

  ```sh
  cd ~/netbird
  podman compose stop
  podman compose cp -a netbird-server:/var/lib/netbird/ backup/
  podman compose start
  tar czf netbird-backup.tar.gz -C backup .
  ```

  Move the archive off the server — NetBird's own warning is the right one: it contains the encryption keys for
  your management database and every secret in the configuration, so treat it like a private key. The
  [backup guide](https://docs.netbird.io/selfhosted/maintenance/backup) has the full restore procedure (the
  restored server must keep the same domain, and peers reconnect once DNS points at it).
- **NetBird's own docs** — where these facts came from, and where to look next:
  - Self-hosted quickstart: https://docs.netbird.io/selfhosted/selfhosted-quickstart
  - Running behind an existing reverse proxy: https://docs.netbird.io/selfhosted/external-reverse-proxy
  - Advanced guide (custom identity provider, direct port exposure): https://docs.netbird.io/selfhosted/selfhosted-guide
  - Ports & firewalls: https://docs.netbird.io/about-netbird/ports-and-firewalls
  - Service users and access tokens: https://docs.netbird.io/manage/public-api
  - API authentication: https://docs.netbird.io/api/guides/authentication
  - Setup keys: https://docs.netbird.io/manage/peers/register-machines-using-setup-keys
  - Linux client install: https://docs.netbird.io/get-started/install/linux
  - Backup: https://docs.netbird.io/selfhosted/maintenance/backup
  - Upgrade: https://docs.netbird.io/selfhosted/maintenance/upgrade
  - Self-hosted troubleshooting: https://docs.netbird.io/selfhosted/troubleshooting
- **podman's own docs** — for everything NetBird doesn't say about the container side:
  - Rootless podman, known issues and the port rules: https://github.com/containers/podman/blob/main/rootless.md
  - Rootless podman tutorial: https://github.com/containers/podman/blob/main/docs/tutorials/rootless_tutorial.md
  - `podman compose` and its providers: https://docs.podman.io/en/latest/markdown/podman-compose.1.html
  - The podman API service and its socket: https://docs.podman.io/en/latest/markdown/podman-system-service.1.html
  - Quadlet (systemd units for containers): https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html
  - pasta (rootless networking), host-loopback mapping and low ports: https://passt.top/passt/plain/passt.1
  - Linger and user services: https://www.freedesktop.org/software/systemd/man/latest/loginctl.html
- **Caddy's own docs** — for the proxy side:
  - `reverse_proxy` (WebSockets, `h2c://` upstreams, stream timeouts):
    https://caddyserver.com/docs/caddyfile/directives/reverse_proxy

## Troubleshooting

- **Caddy answers the hostname but the dashboard or clients fail.** Work down the route table: the gRPC matcher
  (`@grpc header Content-Type application/grpc*`) must proxy to `h2c://<upstream>:8081` — plain `http://` there
  breaks the clients' gRPC (signal, management); `/relay*`, `/ws-proxy/*`, `/api/*`, `/oauth2/*` must reach
  `<upstream>:8081`; everything else the dashboard on `<upstream>:8080`. `<upstream>` is the host's **service
  address** from Install (an extra private address on the host's loopback — not `127.0.0.1`, and not the network
  bridge's gateway). Test it from inside the proxy's container:
  `podman exec <caddy-container> wget -S -qO- http://<upstream>:8080` should answer the dashboard's HTML. WebSockets need no extra Caddy directives — if relay connections drop, check that nothing in
  your Caddyfile imposes a stream timeout (`stream_timeout` is none by default), and know that **reloading Caddy
  closes open WebSocket streams by default** — Caddy's docs describe `stream_close_delay` to soften that on
  reloads. Finally `podman compose logs --tail=50 netbird-server` names what actually failed.
- **The panel's Test says 401.** The token is wrong, expired, or revoked — the plugin sends it as
  `Authorization: Bearer nbp_…` (NetBird's API accepts the `Token` spelling too), so a 401 is the token, not the
  URL. Mint a fresh access token for the service user (its **Access Tokens** section), revoke the old one, and
  paste the new one into **Remote Access** → **NetBird tab** → **Set up**.
- **The management URL doesn't answer at all.** Check, in order: the DNS record resolves from this server
  (`dig +short netbird.example.com`); Caddy is up and its certificate for the hostname is valid; the containers
  are up (`podman compose ps`) and their loopback ports are listening on the host (`ss -tlnp | grep -E '8080|8081'`);
  the server logs (`podman compose logs --tail=50 netbird-server`). NetBird's
  [certificate troubleshooting](https://docs.netbird.io/selfhosted/troubleshooting/certificates) page covers ACME
  cases — but on this path the certificate is Caddy's, so start with Caddy's own logs.
- **Peers register but never connect, or connect only relayed-and-slow.** Peers dial out — nothing to open
  inbound on their side — but the stack's STUN/TURN needs **UDP 3478** reachable on this server, published
  directly by the netbird-server container (it cannot ride through Caddy). Check from the peer with
  `sudo netbird status -d` (it shows whether the path is direct or relayed), and see NetBird's
  [relayed-connections troubleshooting](https://docs.netbird.io/help/troubleshooting-relayed-connections).
  If both peers sit behind strict NATs, a relayed path is normal and expected. Remember also that on this setup
  the relay rides WebSocket through Caddy (QUIC has no UDP 443 to use — Caddy's HTTP/3 has it), which is the
  documented fallback, not a failure.
- **The stack vanished after a reboot.** Rootless containers start at boot only if systemd starts them: check
  lingering (`loginctl show-user netbird` — `Linger=yes`), the user units (`systemctl --user …` as the `netbird`
  user), and the compose-up unit or Quadlet translation you chose in Install.
- **The script stopped: "Generated files already exist".** You ran it in a directory that already holds a NetBird
  install (`config.yaml` present). Run it in a fresh directory — it never overwrites an installation.
- **You lost the admin password.** NetBird's quickstart FAQ covers this: a new user can be created via the API
  with a PAT from an existing admin, or you reset the database to start fresh (which loses the network's
  configuration).
- **Only on the bundled-Traefik alternative** (not this server's path): a container failing to bind 80/443 is the
  rootless low-port floor (`sysctl net.ipv4.ip_unprivileged_port_start` at 80 or below); Traefik up but routing
  nothing is the docker-socket mount (see Install's alternative section).
