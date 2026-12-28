# Contributing to Remote Roam

Thanks for your interest in improving Remote Roam — the ways into a
[Pi Roam](https://github.com/earendil-works) server: Serve over the tailnet's MagicDNS hostname, a
dead-man's-switch Funnel for guests, the OpenTunnel door, the self-hosted NetBird mesh and its door, peer
status, and scannable login and invite QR codes.

## Getting started

Requirements:

- **Node ≥ 26** (see `package.json` → `engines`; the test harness needs the newer test-runner APIs).
- A running Pi Roam install to test against (the plugin's peer dependency is resolved from the
  running install or `npm install`).

`pi-roam` and `node` are not on the PATH; use the running install's own:

```sh
NODE=/home/<you>/.local/share/pi/install/pi-roam/<build>/node/bin/node
CLI=/home/<you>/.local/share/pi/install/pi-roam/<build>/node_modules/@earendil-works/pi-roam/dist/pi-roam.js
```

`HACKING.md` covers the two supported ways to build `node_modules` (with and without npm) and the
two contracts any change must respect.

## Making changes

1. Fork, then create a branch from `main`.
2. Make your change. Keep it small and focused; one pull request per concern.
3. Run the checks:

   ```sh
   $NODE $CLI plugin check .                                   # contract + manifest checks
   $NODE --disable-warning=ExperimentalWarning \
         --import @earendil-works/pi-roam/v1/testing/register --test "test/*.test.ts"
   ```

   or, with npm available: `npm run check` and `npm test`.

4. Format with Biome (`npm run format` / `biome check --write .`) — the repo's `check` script fails
   on warnings.
5. Commit with a short, present-tense message describing the *why*; see `git log` for the house
   style. Rebase onto `main` before opening the pull request if it has moved.

## Pull requests

- Use the pull request template. Describe what changed, why, and how you tested it.
- New behavior needs a test in `test/` — especially anything touching a `kind: "bytes"` route
  (ranged reads) or the `own.server.ts` store contract.
- Update `CHANGELOG.md` (keep an Unreleased section if the release is not cut yet).
- CI-less today: the checks above are the gate, run them locally.

## Reporting issues

- Bugs and ideas go through the issue templates (`Bug report`, `Feature request`).
- Security issues do **not** go into issues — see `SECURITY.md`.

## Licensing

By contributing, you agree that your contributions will be licensed under the repository's
[MIT license](LICENSE) (© Remote Roam contributors).
