# Hacking on tailscale-roam without npm

This repository was built on a machine that ships no `npm`, so its `node_modules` are managed by hand:

- `node_modules/@earendil-works/pi-roam` is a **symlink** to the running Pi's package (the peer dependency, the
  same instance the plugin runs against).
- `node_modules/qrcode`, `dijkstrajs` and `pngjs` are **vendored** from the npm registry's tarballs (`qrcode`'s
  dependencies), matching the versions `package.json` declares.

Anything installing this package from npm never sees this: `npm install` restores the same tree normally, and no
`package-lock.json` is shipped (Pi Roam accepts a hand-managed `node_modules` without one).

## Commands on such a machine

`pi-roam` and `node` are not on the PATH; use the running install's own:

```sh
NODE=/home/<you>/.local/share/pi/install/pi-roam/<build>/node/bin/node
CLI=/home/<you>/.local/share/pi/install/pi-roam/<build>/node_modules/@earendil-works/pi-roam/dist/pi-roam.js

$NODE $CLI plugin check .
cd tailscale-roam && $NODE --import @earendil-works/pi-roam/v1/testing/register --test "test/*.test.ts"
```

Vendoring a package by hand (the registry tarballs carry read-only directory modes; unpack with Python's
`tarfile` and fix the modes afterwards, or extract and `chmod -R u+rwX`).

## Applying changes

```sh
$NODE $CLI apply    # or the Plugins page's Apply
```

A folder source is watched; an edit is pending until applied.
