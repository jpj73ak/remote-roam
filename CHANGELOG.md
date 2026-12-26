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
