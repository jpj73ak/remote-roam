# Publishing checklist

The repository is push-ready; these are the steps only you can do (they need your accounts).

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

## 1. GitHub — done at publish time

```sh
cd tailscale-roam
git init                                    # done, with the commits
gh repo create tailscale-roam --public --source . --push
gh repo edit --add-topic pi-roam-plugin     # how Pi Roam users and GitHub search find plugins
```

## 2. package.json — done

`"repository": "github:jpj73ak/tailscale-roam"` is set; the npm name is `tailscale-roam` (a scope
`@jpj73ak/…` is the alternative if more plugins follow; the npm name plays no role in Pi Roam itself).
No `"private"` (npm would refuse such a package).

## 3. npm — published through 0.2.2; 0.2.3 is committed and waiting on a publish

```sh
npm publish --otp=<code>    # source only: no build, "type": "module", exports naming the contract
```

Published so far: `0.0.0-stage` (the account's placeholder), `0.1.0`, `0.1.1` (the ranged-read fix, issue #1),
`0.1.2`, `0.2.0` (recovery links, remove person, the panel's redesign) and `0.2.2` — the current `latest`: the
unified panel, **Ways in** (with the tailcat bridge), **People** (who's who, sign-in links, remove person), the
link ledger and its edits, and the remove-person fix (through `AllPeople.removePerson`). The published `0.2.2`
tarball is 41 files, 78 kB — source only (`bridge.ts`, `ledger.ts`, `who.ts`, the three new test files: present).
`0.2.3` adds the OpenTunnel door (`opentunnel.ts`, `test/opentunnel.test.ts` — `npm publish --otp=<code>` as
usual). A stale package page (an npmjs.com render predating a readme) is fixed by re-adding the dist-tag:
`npm dist-tag add tailscale-roam@<version> latest --otp=<code>`.

If `npm publish` fails with `404 Not Found - PUT https://registry.npmjs.org/tailscale-roam`, check the token
first: `npm whoami` must name the owner (`jpj73`). A `401 Unauthorized` there means the token in `~/.npmrc` is
no longer valid (revoked or expired) — log in again (`npm login`) or replace the `_authToken` line with a fresh
token from npmjs.com (Access Tokens), then `npm publish` (with `--otp=<code>` if 2FA asks).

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
pi-roam plugin install npm:tailscale-roam   # or Add plugin on the Plugins page
```

Check: the plugin builds with npm-installed `node_modules` (no vendored tree), the panel seeds and reads, Serve
comes up, the funnel opens and closes itself after a short duration, and `pi-roam plugin check` stays clean.

## 6. Screenshots for the README — still pending

Two images sell it: the Settings panel (chips, addresses, Links & QR, recovery, peers) and the Share dialog's
"Tailscale guests" block. Drop them into `docs/` and reference them in README.md.

## Done

- GitHub: repository pushed, topics set, hooks enforced on every commit and push; commit authorship uses
  GitHub's noreply address (`123202432+jpj73ak@users.noreply.github.com`) — the history was rewritten once for
  that and force-pushed, so no personal email appears in any commit.
- npm: through `0.1.1` (`latest`).
- Clean-room proof: a scratch Pi installed the plugin from the registry, `plugin check` clean, tests 6/6 under
  Node 26, the PWA routes served — the scratch Pi was removed afterwards.
