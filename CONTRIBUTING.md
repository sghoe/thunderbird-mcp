# Contributing

Keep changes focused and follow the surrounding code. Search for existing helpers before adding one. Describe the problem, the resulting behavior, and how you checked it in your pull request.

## Build

Use Node.js 22 or newer for development. Run `node scripts/build-xpi.cjs` (or `bash scripts/build.sh`, which calls it) to produce the reproducible `dist/thunderbird-mcp.xpi` and `dist/SHA256SUMS`; commit both with the sources they were built from. `node scripts/build-xpi.cjs --verify` checks that they match the working tree (CI runs it). In a git checkout the build packs exactly the tracked files under `extension/` and refuses untracked ones (add or remove them first); it never modifies files under `extension/`; keep `extension/manifest.json` at the numeric form of the `package.json` version (`X.Y.Z-hardened.N` → `X.Y.Z.N`). Install the XPI from Thunderbird's Add-ons manager and restart Thunderbird to load the changes. After adding or changing error messages in `api.js`, run `node scripts/diagnostic-categories.cjs --write` (the diagnostic log's fixed error categories; a unit test fails when they are out of date) and rebuild.

## Test and lint

The Node test suite needs no installed dependencies. **When a live Thunderbird is running, tests must use an isolated `TMPDIR`** so their connection-file fixtures cannot disturb it. From the repository root, use a dedicated test directory:

```sh
mkdir -p /tmp/thunderbird-mcp-tests && TMPDIR=/tmp/thunderbird-mcp-tests npm test
```

Keep that directory separate from Thunderbird's temporary directory. For linting, install only the development dependencies without lifecycle scripts, then run ESLint:

```sh
npm install --no-package-lock --ignore-scripts
npx eslint .
node --test test/core-boundary.test.cjs   # includes one test that needs ESLint
```

For Experiment API changes, follow the existing marker + `node:vm` tests that execute production code with Thunderbird services stubbed. Note any manual Thunderbird checks and the version/channel used in your PR.

## Bugs and security

Use the bug report form for reproducible failures; remove tokens and private mail data from logs. Report security issues through [GitHub private vulnerability reporting](https://github.com/sghoe/thunderbird-mcp/security/advisories/new), as described in [SECURITY.md](SECURITY.md), rather than a public issue.
