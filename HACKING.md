# Hacking on Remote Roam

## Where `node_modules` comes from

Two ways, both fine:

- **With npm** (this machine has one via nvm; the Pi's own Node ships none): `npm install` builds the normal
  tree. Note a build quirk some machines hit: `pi-roam plugin install npm:…` looks for an npm bundled where Pi's
  own Node lives (`<install>/node/lib/node_modules/npm`); a build that ships none refuses with "npm isn't
  available to this Pi" — link one there, or install a folder source by clone instead (the README's install
  section has the fallback).
- **Without npm** (the original state of this machine): `node_modules/@earendil-works/pi-roam` is a **symlink**
  to the running Pi's package (the peer dependency, the same instance the plugin runs against), and
  `node_modules/qrcode`, `dijkstrajs` and `pngjs` are **vendored** from the registry's tarballs (`qrcode`'s
  dependencies), matching the versions `package.json` declares. `package-lock.json` is tracked in the
  repository so CI can run `npm ci` reproducibly (npm does not include the lockfile in the published tarball);
  `npm install` restores the same tree for anyone who installs the package, and Pi Roam accepts a hand-managed
  `node_modules` without one. CI keeps that layout after `npm ci`: it copies `node_modules` aside and links
  `node_modules/@earendil-works/pi-roam` to the copy outside the repo, because the plugin build only copies the
  host app's published API files (such as the sign-in provider contract) when the host package lies outside the
  plugin root — as the symlink above, and a real Pi's peer-dependency link, do.

## Commands

`pi-roam` and `node` are not on the PATH; use the running install's own:

```sh
NODE=/home/<you>/.local/share/pi/install/pi-roam/<build>/node/bin/node
CLI=/home/<you>/.local/share/pi/install/pi-roam/<build>/node_modules/@earendil-works/pi-roam/dist/pi-roam.js

$NODE $CLI plugin check .
$NODE --disable-warning=ExperimentalWarning \
      --import @earendil-works/pi-roam/v1/testing/register --test "test/*.test.ts"
```

**The tests need Node ≥ 26** (the register uses test-runner APIs newer distributions lack — under Node 22 they
fail with `getTestContext is not a function`; that is the harness, not the plugin). `package.json`'s `engines`
says the same.

## Five contracts to respect

- **`kind: "bytes"` routes answer a ranged read.** The host calls `read(offset, length)` again and again,
  walking the body until a read comes back short — so `read` must cut from `offset` and `size` must declare how
  far the body goes. A stateless `read` that answers the whole body every call streams it forever (the #1
  crash: a browser assembling that worker script grew its buffer until it died). `swRoute()` and `iconRoute()`
  are the shapes to copy, and `test/pwa.test.ts` walks the loop so the bug cannot return silently.
- **`own.server.ts` binds to Pi Roam's own `DeviceLinks` store** by contract name, version and schema
  fingerprint (Chord resolves a `local` contract that way, so public `/v1` imports suffice). If a future Pi
  Roam changes `pi.sign-in`'s device-links contract, `pi-roam plugin check` and the tests are where the drift
  shows — update the reference's `members` to the new shape then, nothing else.
- **The tailcat bridge is a child process that must never outlive its welcome** (`bridge.ts`). `startBridge`
  runs `tailcat serve --json --key=new --log <port>` — the ephemeral key is not optional (a saved default key
  would make the address long-lived), the address comes from stdout's `{"listenAddr":"tc…"}` and never goes
  into a ledger row, its time is a timer, a marker file (`~/.cache/pi-remote-roam/bridge.json`, or the old
  `~/.cache/pi-tailscale-roam` where that is the cache dir — see `cache.ts`) lets
  `killStaleBridge` end a child left by a crash or a reload (pid + `/proc/<pid>/cmdline` checked first), and
  Pi Roam's shutdown hook stops it. Tests use a stand-in `tailcat` script through `$TAILCAT_BIN`
  (`test/bridge.test.ts`); for a live tryout the binary is looked for at `$TAILCAT_BIN`,
  `~/.cache/pi-remote-roam/tailcat`, then `PATH`.
- **The OpenTunnel door drives the `opentunnel` CLI in its own world** (`opentunnel.ts`). Every command runs
  with `XDG_CONFIG_HOME`/`XDG_DATA_HOME`/`XDG_STATE_HOME`/`XDG_RUNTIME_DIR` under
  `~/.cache/pi-remote-roam/opentunnel/` (0700 dirs, 0600 files) and a `PATH` naming one empty directory of
  ours — the CLI then finds no `systemctl`/`launchctl`, so `up` runs a plain detached `serve` and never
  registers a login service. Routes go in the plugin's own `config/opentunnel/pi.toml` (sorted, 0600) and the
  daemon is reloaded over `run/opentunnel/pi.sock` (`{"command":"reload"}\n` — `status`/`stop` likewise). The
  door's state is one document (`TunnelStore`: `get`/`set`/`hosts`); `hosts` derives the admitted host names
  from it and the plugin contributes them to `Http` while open (do not contribute them while closed). The
  dead-man's switch is a timer + minute guard + `onLive` reconcile (adopt an open door, end an expired or
  service-less one) + the shutdown hook's `stopTunnelSync`. The plugin never downloads `opentunnel`: it looks for a
  user-installed binary at `$OPENTUNNEL_BIN`, an existing copy at `~/.cache/pi-remote-roam/opentunnel/opentunnel`,
  or on `PATH` (tested against v0.7.0), and reports it missing when none is found. Tests use a stand-in CLI
  through `$OPENTUNNEL_BIN` and a temp cache through `$REMOTE_ROAM_CACHE` — or `$TAILSCALE_ROAM_CACHE`, still
  honoured — (`test/opentunnel.test.ts`).
- **The Headscale client speaks 0.30's Tailscale-compatible API** (`headscale.ts`): `/api/v2/tailnet/-/...` and
  `/api/v2/device/...` with the admin API key (`hskey-api-…`) kept in `headscale.json` (0600) beside the NetBird
  config — never in a row, an answer or a log. The server URL comes from the client's own prefs
  (`tailscale debug prefs`'s `ControlURL`), never typed; the funnel is refused when that says Headscale. Join
  keys are one-off, preapproved, described `Pi — <who>` (Headscale caps descriptions at 50 characters); the plain
  key and its command are answered once and the ledger keeps only the key id. Tests use a fake `tailscale` on
  PATH and a stand-in `/api/v2` server (`test/headscale.test.ts`, `test/headscale-api.test.ts`).

## Applying changes

```sh
$NODE $CLI apply    # or the Plugins page's Apply
```

A folder source is watched; an edit is pending until applied.
