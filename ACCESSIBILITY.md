# Accessibility Statement

tailscale-roam adds Tailscale access to a [Pi Roam](https://github.com/earendil-works) server:
Serve over the tailnet's MagicDNS hostname, a dead-man's-switch Funnel for guests, peer status, and
scannable login and invite QR codes. This statement describes the accessibility of the parts this
plugin itself renders — its Settings panel and the pages' PWA additions.

## Our commitment

The plugin's interface should be usable by people using keyboards, screen readers, magnification,
reduced motion, and high-contrast modes. It inherits Pi Roam's rendering surface and follows the
conventions of the platform's built-in panels.

## What we aim for

- **Keyboard operability.** Every control in the Tailscale access panel (address and Serve/Funnel
  state, duration pickers, buttons, toggles) is reachable and activatable by keyboard, in a logical
  order.
- **Screen-reader friendliness.** Controls are real interactive elements with accessible names;
  status information (funnel closing time, peer connection kind, QR-code actions) is exposed as
  text, not colour or icon alone.
- **Not colour-dependent.** State is never conveyed by colour only; text labels accompany it.
- **Respects platform settings.** The interface uses Pi Roam's theme and does not hard-code colours
  or sizes that fight with system display settings.
- **No motion requirements.** Nothing in the plugin requires animation to use; there are no
  autoplaying or timed-out interactions.

## Known limitations

- **QR codes are inherently graphical.** Login and invite links are shown as QR codes for scanning
  by another device. Every QR code is accompanied by its plain URL as selectable text, so screen
  readers and keyboards can copy and share the link without scanning; the QR rendering itself is
  not described visually. If a code's alt text or accompanying label is missing or unhelpful,
  please tell us — that is a bug.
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
