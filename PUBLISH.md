# Publishing checklist — Remote Roam 0.1.0

The repository is push-ready; these are the steps only you can do (they need your accounts).

## Where things stand (2026-12-28)

- **GitHub**: the repository is **`jpj73ak/remote-roam`** (renamed from `tailscale-roam`; the old URL redirects
  301), and `main` is pushed — the rename to **Remote Roam** (npm `remote-roam`, Pi Roam plugin `remote.roam`), the
  five-tab Remote Access page (Tailscale · OpenTunnel · NetBird · People · Links & QR), the tab state dots, the
  NetBird door's reload adoption, and **Headscale** (Phase 1 detection + Phase 2 devices and join keys over 0.30's
  `/api/v2`). 66 tests pass; `plugin check` clean.
- **npm**: **`remote-roam@0.1.0` is published** (2026-12-28) and is the `latest` dist-tag — first published as
  `remote-roam` at 0.1.0, with the npm `0.0.0-stage` entry npm makes while a first publish is being processed
  (harmless; `latest` is 0.1.0). The old package `tailscale-roam` was removed from the owner's npm account the
  same day. What remains below is the clean-room check and the README screenshots.

## 0. Secret scan (wired into the hooks)

The repo's `.githooks/` run TruffleHog on every commit (working tree) and every push (whole history), and fail
the git operation on any finding or on a failed scan. Enable them and install the binary:

```sh
git config core.hooksPath .githooks
mkdir -p ~/.local/bin && curl -sfL \
  https://github.com/trufflesecurity/trufflehog/releases/download/v3.101.0/trufflehog_3.101.0_linux_amd64.tar.gz \
  | tar -xz -C ~/.local/bin trufflehog
```

The hooks also pass on this machine's own sweep: no personal names, hostnames, tailnet ids, tokens or session
ids in any tracked file — the only such strings were two doc-comment examples in `contract.ts`, already
rewritten to `pi.example.ts.net` before the history was published anywhere.

## 1. GitHub — done

The repository was renamed to `jpj73ak/remote-roam` (GitHub redirects the old URL) and `main` was pushed; the
topics stay set. A fresh clone uses `https://github.com/jpj73ak/remote-roam.git`.

## 2. package.json — done

`name` is `remote-roam`, `version` `0.1.0`, `"repository"` is `github:jpj73ak/remote-roam`; `plugin.json`'s
`name` is `remote.roam`, title **Remote Roam**, version `0.1.0`, and its `description` is character-for-character
identical to `package.json`'s. No `"private"` (npm would refuse such a package); no `package-lock.json` ships.

## 3. npm — done (`remote-roam@0.1.0` published 2026-12-28)

`remote-roam@0.1.0` is on npm as `latest`; `tailscale-roam` was unpublished the same day. Future versions:
bump `package.json` and `plugin.json` together, then `npm publish --access public --otp=<code>` from the repo
root. If `npm whoami` answers **`401 Unauthorized`** — or `npm publish` fails with **`404 Not Found - PUT
https://registry.npmjs.org/remote-roam`** (npm's answer when the token cannot publish) — the token in
`~/.npmrc` is expired or lacks publish rights: `npm login` again, or make a fresh token at npmjs.com → Access
Tokens (an **Automation** token works without a per-publish OTP) and put it in `~/.npmrc` as
`//registry.npmjs.org/:_authToken=…` (`chmod 600`). A stale package page is fixed with
`npm dist-tag add remote-roam@<version> latest --otp=<code>`.

## 4. The "buy me a beer" links — done

The handle `jpj73ak` is already in all three spots:

- `.github/FUNDING.yml` — GitHub shows the **"Sponsor this project"** button in the repo sidebar.
- `package.json`'s `funding` field — npmjs.com shows a **"Fund"** button next to the package name.
- `README.md` — the 🍺 badge under the title and a short section near the bottom.

If you ever change handle, replace `jpj73ak` in those same three files. If you'd rather take recurring
sponsorships through GitHub itself, add a `sponsors:` line to `FUNDING.yml` (your GitHub username) — the repo
button then covers both.

## 5. Clean-room install — done (2026-12-28)

A scratch Pi (`pi-roam --pi npmcheck start --port 3999`) installed **`npm:remote-roam@0.1.0`** straight from the
registry: the plugin built with npm-installed dependencies (no vendored tree), loaded as `remote.roam`
(origin `installed`, state `loaded`), and `pi-roam plugin check` on the installed copy reported **no findings**;
the scratch Pi was stopped and removed. On the Pi that already loads this folder source the install is refused
by design (`"remote.roam" is also claimed by …/tailscale-roam`) — use `--pi <scratch>` or another Pi for this
check. Trying Serve/Funnel/doors for real is the remaining live check on a Pi where the plugin is installed from
npm (a Headscale network needs a live Headscale 0.30 server).

## 6. Screenshots for the README — still pending

Two images sell it: the Settings panel — the **Remote Access** page's five tabs (Tailscale, OpenTunnel, NetBird,
People, Links & QR), the first three with their state dots — and the Share dialog's "Tailscale guests" block.
Drop them into `docs/` and reference them in README.md.

## Done earlier (as tailscale-roam)

- GitHub: repository pushed (still named `tailscale-roam`), topics set, hooks enforced on every commit and push;
  commit authorship uses GitHub's noreply address (`123202432+jpj73ak@users.noreply.github.com`) — the history
  was rewritten once for that and force-pushed, so no personal email appears in any commit.
- npm: `tailscale-roam` through `0.2.2` (unpublished 2026-12-28); `remote-roam@0.1.0` published 2026-12-28.
- Clean-room proof: a scratch Pi installed `tailscale-roam` from the registry, `plugin check` clean, the tests
  passed under Node 26, the PWA routes served — the scratch Pi was removed afterwards.
