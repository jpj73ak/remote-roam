# Publishing checklist — Remote Roam 0.1.0

The repository is push-ready; these are the steps only you can do (they need your accounts).

## Where things stand (2026-12-28)

- **Local `main`** holds the 0.1.0 code — the rename to **Remote Roam** (npm `remote-roam`, Pi Roam plugin
  `remote.roam`, repo `jpj73ak/remote-roam`), the five-tab Remote Access page (Tailscale · OpenTunnel · NetBird ·
  People · Links & QR) and the tab state dots. All committed locally; **not pushed, not published**.
- **GitHub**: the repository is still `jpj73ak/tailscale-roam` (public). Rename it to `remote-roam` (Settings →
  Repository name); GitHub redirects the old URL. Then point this clone at the new URL:

  ```sh
  git remote set-url origin https://github.com/jpj73ak/remote-roam.git
  git push origin main
  ```

- **npm**: the old package `tailscale-roam` has `0.0.0-stage` and `0.1.0`–`0.2.2` (created 2026-12-26 22:37 UTC).
  `remote-roam` does not exist yet.
  - While inside npm's 72-hour window (until 2026-12-29 22:37 UTC) the old package can be removed whole:
    `npm unpublish tailscale-roam --force` (one maintainer, no dependents). If npm refuses, leave it and
    `npm deprecate tailscale-roam "renamed — use remote-roam"` instead.
  - `remote-roam` starts fresh at **0.1.0** (`package.json` and `plugin.json` both say `0.1.0`). Its first
    publish must name the package as `latest`: `npm publish --access public --otp=<code>`.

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

## 1. GitHub — rename the repo, then push

```sh
# once, on github.com: Settings -> Repository name -> remote-roam
git remote set-url origin https://github.com/jpj73ak/remote-roam.git
git push origin main
gh repo edit --add-topic pi-roam-plugin     # already set; harmless to repeat
```

## 2. package.json — done

`name` is `remote-roam`, `version` `0.1.0`, `"repository"` is `github:jpj73ak/remote-roam`; `plugin.json`'s
`name` is `remote.roam`, title **Remote Roam**, version `0.1.0`, and its `description` is character-for-character
identical to `package.json`'s. No `"private"` (npm would refuse such a package); no `package-lock.json` ships.

## 3. npm — retire `tailscale-roam`, publish `remote-roam` 0.1.0

```sh
npm unpublish tailscale-roam --force    # only inside the 72 h window (until 2026-12-29 22:37 UTC)
npm publish --access public --otp=<code>   # from the repo root, as jpj73ak, remote-roam@0.1.0
```

`npm whoami` must name `jpj73`. If `npm publish` fails with `404 Not Found - PUT
https://registry.npmjs.org/remote-roam`, or `401 Unauthorized` appears, check the token in `~/.npmrc` (log in
again or replace the `_authToken` line with a fresh token from npmjs.com), then `npm publish` again (with
`--otp=<code>` if 2FA asks). A stale package page (an npmjs.com render predating a readme) is fixed by
re-adding the dist-tag: `npm dist-tag add remote-roam@<version> latest --otp=<code>`.

If the old package was left in place instead of unpublished: `npm deprecate tailscale-roam "renamed — install
remote-roam"`.

## 4. The "buy me a beer" links — done once you have a Ko-fi page

Create a free page at [ko-fi.com](https://ko-fi.com), pick your handle, then put that handle in place of
`YOUR-KO-FI-NAME` in the three spots that already wait for it:

- `.github/FUNDING.yml` — GitHub shows a **"♥ Sponsor this project"** button in the repo sidebar.
- `package.json`'s `funding` field — npmjs.com shows a **"Fund"** button next to the package name.
- `README.md` — the 🍺 badge under the title and a short section near the bottom.

One search-and-replace covers all three. If you'd rather take recurring sponsorships through GitHub itself, add a
`sponsors:` line to `FUNDING.yml` (your GitHub username) — the repo button then covers both.

Note: the Ko-fi handle is a public username, and the pre-push TruffleHog hook scans for secrets, not usernames —
no conflict. But pick a handle you're happy to have tied to this repository.

## 5. Verify a clean-room install

On any machine with npm and a spare Pi (or a second Pi of your own):

```sh
pi-roam plugin install npm:remote-roam   # or Add plugin on the Plugins page
```

Check: the plugin builds with npm-installed `node_modules` (no vendored tree), the Remote Access page seeds on
the Settings face, with its five tabs (Tailscale, OpenTunnel, NetBird, People, Links & QR), Serve comes up, the
funnel opens and closes itself after a short duration, and `pi-roam plugin check` stays clean.

## 6. Screenshots for the README — still pending

Two images sell it: the Settings panel — the **Remote Access** page's five tabs (Tailscale, OpenTunnel, NetBird,
People, Links & QR), the first three with their state dots — and the Share dialog's "Tailscale guests" block.
Drop them into `docs/` and reference them in README.md.

## Done earlier (as tailscale-roam)

- GitHub: repository pushed (still named `tailscale-roam`), topics set, hooks enforced on every commit and push;
  commit authorship uses GitHub's noreply address (`123202432+jpj73ak@users.noreply.github.com`) — the history
  was rewritten once for that and force-pushed, so no personal email appears in any commit.
- npm: `tailscale-roam` through `0.2.2` (`latest`).
- Clean-room proof: a scratch Pi installed `tailscale-roam` from the registry, `plugin check` clean, the tests
  passed under Node 26, the PWA routes served — the scratch Pi was removed afterwards.
