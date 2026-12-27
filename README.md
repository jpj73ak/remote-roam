# Tailscale Roam

[![Buy me a beer](https://img.shields.io/badge/🍺-Buy_me_a_beer-FF5E5B?logo=ko-fi&logoColor=white&labelColor=555555)](https://ko-fi.com/jpj73ak)

Tailscale access for [Pi Roam](https://pi.dev), in place of Radius Roaming: Pi Roam stays bound to loopback (its
DNS-rebinding guard intact) while Tailscale Serve answers for it at your machine's MagicDNS HTTPS address —
`https://<your-host>.ts.net` — for your tailnet, or the whole internet through a **self-expiring funnel**.

Install it, and your Pi is a QR code away from any device you own — and one link away from any guest you invite.

## Where it fits

Pi Roam names two unrelated things "Radius", and this plugin replaces neither one's job — only the door:

- **Radius the provider** (`@earendil-works/pi-radius`) is Earendil's optional package for their hosted models,
  web search and API access. It has nothing to do with how you reach your Pi, and you can keep whatever model
  provider you already use — this plugin is model-agnostic.
- **Radius Roaming** is Pi Roam's built-in sign-in flow (`pi-roam login --radius`), which turns on remote access
  through Earendil's service. **This is the piece the plugin replaces**: same capability — reach your Pi from
  anywhere, bring guests in — but the door is your own Tailscale tailnet, not someone else's service.

The two compose: a Pi signed in to a model provider of any kind keeps its models; this plugin only changes where
the browser goes. Nothing here installs, configures or replaces a model provider.

## What it adds

- **The Tailscale access panel** (Settings → Tailscale access): your `.ts.net` address, whether Serve and Funnel
  are on, when the funnel closes of itself, and every tailnet peer with its path kind — **direct WireGuard** or a
  **DERP relay**. Buttons refresh the state, turn Serve on or off, open or close the funnel, and make a login or
  invite link with its **QR code**.
- **The guest funnel, in the Share dialog.** Wherever you share a place or a thing, a "Tailscale guests" section
  opens the funnel for **15 min · 1 h · 8 h · 24 h** (or closes it now) — so "send someone a link" and "let them
  reach the Pi" are one screen apart. The funnel is a **dead-man's switch**: a timer closes it at the duration's
  end, Pi Roam's shutdown closes it, and after a restart the marker file closes it the moment its time is past. A
  funnel opened outside the plugin is never touched.
- **Rewritten links.** A login link (`pi-roam login --link`) is rewritten from `http://127.0.0.1:<port>/…` to
  `https://<your-host>.ts.net/…`. An invite link (made in a place's Share) opens at your Pi's public address —
  add the `.ts.net` host name in **Public address** once and Pi Roam rewrites invites and device links itself;
  the `invite-link` tool rewrites any localhost link you hand it.
- **QR codes everywhere a link is made**: terminal block characters for the transcript, SVG for the panel —
  scannable from a phone or tablet.
- **The PWA.** Every page's head gets a web app manifest, icons, a theme color and a service worker:
  "Add to Home Screen" on Android or iPad opens Pi Roam standalone, full-screen, at the `.ts.net` address.
- **The tools** (`api("tailscale__roam__access")`, behind code mode): `status`, `serve`, `funnel`, `login-link`,
  `invite-link` — the panel's buttons from a session's agents, each resolving the one access thing itself.
- **Recovery sign-in links (owner only).** Stock Pi Roam mints a person's device sign-in link only from one of
  that person's own signed-in browsers — so a person locked out of all of them (an incognito-only visit, a lost
  device) has no way back into their existing account, and an invite link signed in the wrong browser mints a
  duplicate person instead. The panel's **Recovery sign-in link** section lets the Pi's owner make a one-time,
  10-minute device link that signs the person back into their **existing** row with all its roles — with a QR
  code to scan. It mints through Pi Roam's own `DeviceLinks` store (no new person is ever created), works over
  Serve with the funnel off, and is gated `admitOwner` on the server: **never an agent tool**, so a guest
  session's agent cannot mint a person's sign-in link. It does give the owner the power to sign a browser in as
  another person — a capability stock Pi Roam withholds — which is why it exists and why it stays owner-only.
- **Remove person (owner only).** The same section's two-step **Remove person…** calls Pi Roam's own
  `AllPeople.removePerson`: one commit takes the person's row, every role row and group membership naming them,
  and revokes the invite links they made; the sign-in plugin then ends their sign-ins and closes their links.
  Owners are never removable, the button hides for them, and rows they set for others keep. The irreversible
  kind of goodbye — the softer one (end just their sign-ins, keep the account) stays in Pi Roam's own hands.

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

## Install

From the Plugins page: **Add plugin** → this package's npm name — or from a terminal:

```sh
pi-roam plugin install npm:tailscale-roam
```

Then, once:

1. Make sure `tailscale` is on the machine's PATH and logged in (`tailscale up`).
2. Open **Settings → Public address** and add your `<your-host>.ts.net` — the panel names it for you.
3. Run **Refresh** on the panel; Serve comes up and the address goes live.

Funneling needs Tailscale Funnel enabled for the tailnet (the first `funnel` names the page), and on Linux the
`tailscale` CLI needs operator rights for config writes: `sudo tailscale set --operator=$USER` once.

**If the install says `npm isn't available to this Pi`**: that Pi Roam build runs a Node that ships no npm, so it
can't unpack npm sources. Clone this repository into the Pi's family plugin folder instead (every Pi there loads
it), then start the Pi:

```sh
git clone https://github.com/jpj73ak/tailscale-roam.git ~/.config/pi/plugins/tailscale-roam
```

## Requirements

- Pi Roam 1.12 or newer, listening on loopback (the default).
- Tailscale installed and logged in on the machine (`tailscale` on the server's PATH).

## Buy me a beer

If the plugin saves you a config headache or two, a beer is always appreciated — [ko-fi.com/jpj73ak](https://ko-fi.com/jpj73ak) (any amount, no account needed on your side).

## Status

0.1.0, experimental: tested on one Linux machine against Tailscale 1.106, with one tailnet. The dead-man's
switch's paths (timer, marker file, shutdown hooks) are the parts a second machine would test best. Issues and
PRs welcome — see [CHANGELOG.md](CHANGELOG.md) for what changed.

## Developing

```sh
npm install --ignore-scripts
npm run format        # Biome
npm run check         # tsc, Biome, pi-roam plugin check
npm test              # the kind's server tests
```

Notes for machines without npm: [HACKING.md](HACKING.md).
