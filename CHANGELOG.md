## [0.2.0] — 2026-12-27

### Added

- **Remove person (owner only).** A two-step "Remove person…" in the recovery section calls Pi Roam's own
  `AllPeople.removePerson`: one commit takes the person's row, every role row and group membership naming them,
  and revokes the invite links they made; the sign-in plugin's removed-persons step then ends their sign-ins and
  closes their links. Owners are never removable, and the button hides for them.
- **The panel's look.** Status chips for Serve and Funnel (the funnel's closing time in the chip), a key–value
  block for the addresses with copy buttons, a Links & QR section, peer rows with an online dot, a path chip and
  traffic sizes, and the recovery section above the peers.

### Added Pi Roam mints a person's device sign-in link only from one of that
  person's own signed-in browsers, so a person locked out of all of them has no way back into their existing
  account. The panel's new **Recovery sign-in link** section (owner only, `admitOwner`-gated server remote,
  deliberately never an agent tool) mints a one-time, 10-minute device link through Pi Roam's own `DeviceLinks`
  store for an **existing** person's row — no duplicate person, all roles kept — at the Pi's configured public
  address (so it works over Serve with the funnel off), with a QR code to scan. An asked origin is accepted only
  when this Pi answers on it. See the README's "Where it fits" and "What it adds" for the honest caveat: the
  owner can sign a browser in as another person, and that is why the capability exists and why it stays
  owner-only.

## [0.1.2] — 2026-12-26

### Added

- Funding links: Ko-fi (`jpj73ak`) as npm's `funding` field (the "Fund" button on the package page), a sponsor
  button on GitHub (`.github/FUNDING.yml`), and a README badge and section.

## [0.1.0]

### Added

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

## [0.1.1] — 2026-12-26

### Fixed

- **The app-shell worker's route streamed forever.** A `kind: "bytes"` route answers a *ranged* read: the host walks
  `read(offset, length)` through the body until a short read, so a route that ignores `offset` and answers the whole
  body every call streams it without end. Chrome assembling that script grew its buffer to GiBs and crashed
  (`WorkerClassicScriptLoader`, SIGILL) — the app's pages registered the worker on every load, so each visit to Pi Roam
  brought the browser down. The route now declares its `size` and cuts each read from its offset (`swRoute()`,
  `iconRoute()`); a test walks the ranged loop and fails if a body doesn't end (issue #1).
