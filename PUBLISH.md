# Publishing checklist

The repository is push-ready; these are the steps only you can do (they need your accounts).

## 1. GitHub

```sh
cd tailscale-roam
git init                       # done, with the first commit
git remote add origin git@github.com:<you>/tailscale-roam.git
git push -u origin main
gh repo edit --add-topic pi-roam-plugin   # how Pi Roam users and GitHub search find plugins
```

## 2. package.json, once the remote exists

- Add `"repository": "github:<you>/tailscale-roam"` (the check asks for it once a remote exists).
- Decide the npm name: `tailscale-roam` is free to take; a scope (`@<you>/tailscale-roam`) is nicer if you may
  publish more plugins (the npm name plays no role in Pi Roam itself — the manifest's `name` does).
- Drop `"private"` — it must never appear (npm refuses to publish such a package; it isn't set).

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
