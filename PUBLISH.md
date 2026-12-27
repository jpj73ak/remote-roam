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

## 3. npm

```sh
npm publish        # source only: no build, "type": "module", exports naming the contract
```

## 3. The "buy me a beer" links — done once you have a Ko-fi page

Create a free page at [ko-fi.com](https://ko-fi.com), pick your handle, then put that handle in place of
`YOUR-KO-FI-NAME` in the three spots that already wait for it:

- `.github/FUNDING.yml` — GitHub shows a **"♥ Sponsor this project"** button in the repo sidebar.
- `package.json`'s `funding` field — npmjs.com shows a **"Fund"** button next to the package name.
- `README.md` — the 🍺 badge under the title and a short section near the bottom.

One search-and-replace covers all three. If you'd rather take recurring sponsorships through GitHub itself, add a
`sponsors:` line to `FUNDING.yml` (your GitHub username) — the repo button then covers both.

Note: the Ko-fi handle is a public username, and the pre-push TruffleHog hook scans for secrets, not usernames —
no conflict. But pick a handle you're happy to have tied to this repository.

## 4. Verify a clean-room install

On any machine with npm and a spare Pi (or a second Pi of your own):

```sh
pi-roam plugin install npm:tailscale-roam   # or Add plugin on the Plugins page
```

Check: the plugin builds with npm-installed `node_modules` (no vendored tree), the panel seeds and reads, Serve
comes up, the funnel opens and closes itself after a short duration, and `pi-roam plugin check` stays clean.

## 5. Screenshots for the README

Two images sell it: the Settings panel (address, peers, Serve/Funnel, QR) and the Share dialog's "Tailscale
guests" block. Drop them into `docs/` and reference them in README.md.
