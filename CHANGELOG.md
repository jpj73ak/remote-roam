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
