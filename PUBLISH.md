# Publishing checklist — Remote Roam (0.2.3)

The repository is push-ready; these are the steps only you can do (they need your accounts).

## Where things stand (2026-12-30)

- **GitHub**: the repository is **`jpj73ak/remote-roam`** (renamed from `tailscale-roam`; the old URL redirects
  301), and `main` is pushed. Release **`v0.2.3`** is published
  (<https://github.com/jpj73ak/remote-roam/releases/tag/v0.2.3>) with the release notes and redacted screenshots.
  `.github/workflows/ci.yml` runs `npm ci`, `npm run check` and `npm test` on Node 26.15.1 for pushes to `main`
  and pull requests. `package-lock.json` is tracked for the CI install.
- **npm**: **`remote-roam@0.2.3` is published** (2026-12-30) and is the `latest` dist-tag. The old package
  `tailscale-roam` was removed from the owner's npm account on 2026-12-28. The 0.1.0 clean-room install was done on
  2026-12-28; the clean-room check has not been repeated for 0.2.3. What remains below is the clean-room check for
  a future release and the optional screenshots still worth taking.
- **In `npm run check` / CI**: `tsc`, Biome and `pi-roam plugin check .` are clean; the full test suite passes
  (85 tests). 0.2.3's changes (the NetBird local CA with fingerprint and download, the NetBird tab dot, the
  OpenTunnel daemon-presence check, CI, frontend devDependencies and the sign-in page test, the backend audit
  close-out, the per-door server split, user-installed external dependencies only, and the docs) are recorded in
  `CHANGELOG.md` and `STATUS.md`.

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
topics stay set. A fresh clone uses `https://github.com/jpj73ak/remote-roam.git`. CI runs on every push to `main`
and every pull request. Release **`v0.2.3`** is published at
<https://github.com/jpj73ak/remote-roam/releases/tag/v0.2.3> (tag `v0.2.3`), with notes and the redacted panel
screenshots.

## 2. package.json — done (0.2.3)

`name` is `remote-roam`, `version` `0.2.3`, `"repository"` is `github:jpj73ak/remote-roam`; `plugin.json`'s
`name` is `remote.roam`, title **Remote Roam**, version `0.2.3`, and its `description` is character-for-character
identical to `package.json`'s. No `"private"` (npm would refuse such a package). `package-lock.json` is tracked in
git so CI can use `npm ci` reproducibly; npm does not include it in the published tarball.

## 3. npm — done (`remote-roam@0.2.3` published 2026-12-30)

`remote-roam@0.2.3` is on npm as `latest`; `tailscale-roam` was unpublished 2026-12-28. For the next release:
bump `package.json` and `plugin.json` together, move the changelog's `[Unreleased]` entries under the new version
with its date, make sure CI is green on the pushed commit, then run `npm publish --access public --otp=<code>` from
the repo root. If `npm whoami` answers **`401 Unauthorized`** — or `npm publish` fails with **`404 Not Found - PUT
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

## 5. Clean-room install — done for 0.1.0 (2026-12-28); repeat after the next publish if wanted

A scratch Pi (`pi-roam --pi npmcheck start --port 3999`) installed **`npm:remote-roam@0.1.0`** straight from the
registry: the plugin built with npm-installed dependencies (no vendored tree), loaded as `remote.roam`
(origin `installed`, state `loaded`), and `pi-roam plugin check` on the installed copy reported **no findings**;
the scratch Pi was stopped and removed. On the Pi that already loads this folder source the install is refused
by design (`"remote.roam" is also claimed by …/tailscale-roam`) — use `--pi <scratch>` or another Pi for this
check. Trying Serve/Funnel/doors for real is the remaining live check on a Pi where the plugin is installed from
npm (a Headscale network needs a live Headscale 0.30 server).

## 6. Screenshots for the README — four added (2026-12-30); two optional more still welcome

Four redacted panel screenshots are in `docs/` and referenced from `README.md`: **Tailscale**, **OpenTunnel**,
**Links & QR** and **People**. Hostnames, addresses, link routes, the OpenTunnel door QR code and people's names
were mosaicked before committing. Still optional if wanted later: the **NetBird** tab with the **Download CA
certificate** row, and the Share dialog's "Tailscale guests" block.

## Done earlier (as tailscale-roam)

- GitHub: repository pushed (still named `tailscale-roam`), topics set, hooks enforced on every commit and push;
  commit authorship uses GitHub's noreply address (`123202432+jpj73ak@users.noreply.github.com`) — the history
  was rewritten once for that and force-pushed, so no personal email appears in any commit.
- npm: `tailscale-roam` through `0.2.2` (unpublished 2026-12-28); `remote-roam@0.1.0` published 2026-12-28;
  `remote-roam@0.2.1` published 2026-12-30; `remote-roam@0.2.3` published 2026-12-30.
- Clean-room proof: a scratch Pi installed `tailscale-roam` from the registry, `plugin check` clean, the tests
  passed under Node 26, the PWA routes served — the scratch Pi was removed afterwards.
