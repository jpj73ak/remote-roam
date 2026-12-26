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
