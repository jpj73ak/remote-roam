# Accessibility Statement

tailscale-roam adds ways in to a [Pi Roam](https://github.com/earendil-works) server: Serve over the
tailnet's MagicDNS hostname, a dead-man's-switch Funnel for guests, a tailcat bridge, an OpenTunnel
door (public HTTPS with per-link addresses), a self-hosted NetBird network (status, peers, one-off
setup keys), the people here with the owner's names for them, a link
ledger, recovery sign-in links, peer status, and scannable QR codes. This statement describes the
accessibility of the parts this plugin itself renders — its Settings panel and the pages' PWA
additions.

## Our commitment

The plugin's interface should be usable by people using keyboards, screen readers, magnification,
reduced motion, and high-contrast modes. It inherits Pi Roam's rendering surface and follows the
conventions of the platform's built-in panels.

## What we aim for

- **Keyboard operability.** Every control in the Tailscale access panel (address, **Ways in** — Serve,
  Funnel, the tailcat bridge and OpenTunnel's start buttons, **Download opentunnel**, **New address**,
  **Stop OpenTunnel**, the door's **+30m / +2h / +8h** extend buttons, the door's per-link **Copy** and
  **Revoke** buttons, NetBird's **Set up** (with its management URL field and service-user token
  field, **Save** and **Cancel**), **Test** and **Forget…** (which asks once more — **Really forget?** —
  before the plugin forgets the URL and token) — the **People** fields and buttons, **Links & QR**'s radio
  groups for **Where it opens** (Tailnet / OpenTunnel / NetBird, each labelled with its address or,
  when it is off, the plain reason) and **What it is**
  (Sign-in link / Invite someone new / Invite link from Share / Setup key, a choice that cannot be
  taken shows its reason as text) with their person, name and role fields, NetBird's **Mint setup
  key** with its who-for field and the key's **Copy** button, the ledger's **Edit who it is for**,
  **Revoke** (on a NetBird setup-key row it also carries a tooltip saying it kills the key), the
  **Show history / Hide history** toggle (with
  `aria-expanded`), **Remove** on history rows and **Clear history**, the NetBird section's per-peer
  **Remove…** with its **Really remove {name}?** confirm, **Refresh**) is reachable and activatable by
  keyboard, in a logical order — every radio group and text field has an accessible name.
- **Screen-reader friendliness.** Controls are real interactive elements with accessible names;
  status information (funnel closing time, peer connection kind, QR-code actions, NetBird peer
  connected/offline state) is exposed as text, not colour or icon alone. The NetBird service-user
  token field is a password field: what is pasted there is masked while typing and never shown
  again after saving; a freshly minted NetBird setup key is plain text with a copy button and a bold
  “shown once — copy it now; it is never kept” line, and no QR code accompanies it (nothing scans
  it).
- **Not colour-dependent.** State is never conveyed by colour only; text labels accompany it.
- **Respects platform settings.** The interface uses Pi Roam's theme and does not hard-code colours
  or sizes that fight with system display settings.
- **No motion requirements.** Nothing in the plugin requires animation to use; there are no
  autoplaying or timed-out interactions.

## Known limitations

- **QR codes are inherently graphical.** Login and invite links, the tailcat bridge's address and the
  OpenTunnel door's address are shown as QR codes for scanning by another device. Every QR code is
  accompanied by its plain text — the URL, the tailcat address and the guest's command, the OpenTunnel
  address — as selectable text with a copy button, so screen readers and keyboards can copy and share
  it without scanning; the QR rendering itself is not described visually. The OpenTunnel access log
  is text: each visit's time, who (the door, or the link's name), visitor address and came in / left.
  If a code's alt text or accompanying label is missing or unhelpful, please tell us — that is a bug.
- **Platform inheritance.** The plugin renders inside Pi Roam's app shell; the surrounding shell's
  accessibility (focus management between pages, dialog semantics, zoom behaviour of the app as a
  whole) is Pi Roam's, not this plugin's.
- **Manual review only.** There is no automated accessibility test suite for the panel yet; the
  checks above are done by hand per change. (The plugin's own tests cover behavior, not
  presentation.)

## Supported environments

- Current versions of the plugin on current Pi Roam builds, in the browsers Pi Roam supports
  (evergreen Chromium and Firefox; the PWA manifest targets Add-to-Home-Screen on Android and
  iOS/iPadOS).
- The `tailscale` CLI and this plugin's tools are text-based by nature, so their output is
  inherently screen-reader compatible.

## Reporting barriers

If something in this plugin's panel or PWA additions is hard or impossible to use with your
assistive technology, please open a bug report
(<https://github.com/jpj73ak/tailscale-roam/issues/new?template=bug_report.md>) and say what you
were trying to do, the assistive technology and browser you use, and what happened instead.

Security-sensitive accessibility problems can be reported privately per `SECURITY.md`. Fixes for
barriers are treated as bugs, prioritised alongside functional defects, and tracked in this
repository.
