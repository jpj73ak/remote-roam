<!--
Thank you for a pull request! Keep it focused; one concern per PR.
-->

### What and why

<!-- What does this change, and why is it needed? Link the issue it fixes ("Fixes #12"). -->

### How it was tested

<!-- Which commands ran, and on what? Paste the relevant output. -->

- [ ] `plugin check .` passes (`$NODE $CLI plugin check .`)
- [ ] `test/*.test.ts` pass (`npm test` or the node register command in CONTRIBUTING.md)
- [ ] Biome clean (`npm run format` / `biome check --error-on-warnings .`)
- [ ] New behavior has a test, especially for `kind: "bytes"` ranged reads or the `own.server.ts` store contract

### Checklist

- [ ] `CHANGELOG.md` updated
- [ ] Docs touched if behavior or setup changed (`README.md`, `HACKING.md`, `SETUP.md` where relevant)
- [ ] Rebased on current `main`
