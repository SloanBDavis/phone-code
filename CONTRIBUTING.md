# Contributing

Thanks for helping. Bug reports, fixes and agent compatibility reports (especially for Codex) are the most useful contributions right now. For anything bigger than a fix, open an issue first so we can agree on the shape.

Security problems: see [SECURITY.md](SECURITY.md), not the issue tracker.

## Setup

You need [Bun](https://bun.sh) (the version in `packageManager` in `package.json`), git, and for some tasks Java (TLA+) or Playwright's Chromium.

```sh
bun install
```

`bun install` also installs git hooks with [lefthook](https://lefthook.dev) (skipped when `CI` is set): a format check and lint on staged files before each commit, and `bun run test` (the checks and the end-to-end suite, about four minutes) before each push. That hook is the gate: CI only repeats it on main. Skip a hook once with `LEFTHOOK=0 git commit ...` or `LEFTHOOK=0 git push`.

## Layout

| Path                | What                                                                                               |
| ------------------- | -------------------------------------------------------------------------------------------------- |
| `packages/daemon`   | The `wandr` CLI and daemon (Bun). `src/cli.ts` is the entry point. Agents: `src/agents/README.md`. |
| `packages/web`      | The phone app (Preact, Vite). `TESTIDS.md` lists the `data-testid` hooks the e2e suite relies on.  |
| `packages/protocol` | WebSocket protocol types shared by both.                                                           |
| `e2e`               | Playwright suite against the real daemon, with scripted fake agents in `e2e/fakes`.                |
| `formal`            | TLA+ specs, checked by `formal/check.sh`.                                                          |
| `scripts`           | Release build, npm launcher, screenshots, protocol doc generator, binary smoke test.               |
| `docs`              | Protocol reference and README screenshots.                                                         |

## Day to day

```sh
bun run dev                              # daemon from source (port 7777)
bun run --filter @wandr/web build   # rebuild the app the daemon serves
bun run --filter @wandr/web dev     # Vite dev server; use /?demo=1
WANDR_ECHO_AGENT=1 bun run dev       # fake agent instead of claude/codex
WANDR_HOME=/tmp/pc bun run dev       # throwaway state directory
```

Without Tailscale the daemon only listens on this computer; open the URL it prints in a desktop browser (with mobile emulation in the dev tools), or use the demo.

## Before you push

```sh
bun run check   # oxfmt --check, oxlint --type-aware, typecheck, knip
bun run e2e     # Playwright (needs Chromium: cd e2e && bunx playwright install chromium)
bun run test    # both: what the pre-push hook runs
bash formal/check.sh   # if you touched chat sync or pairing logic (needs Java 11+)
```

CI runs these on every push and pull request, plus a build and a smoke test of the compiled binary.

- **Tests:** there are no unit tests. The suite is `bun run check` and the end-to-end tests in `e2e/tests`, which start real daemons (`e2e/lib/daemon.ts`) with scripted fake agents (`e2e/fakes`), plus the screenshots. A test of something the browser never sees can drive a daemon over its websocket (`e2e/lib/ws.ts`) or run the CLI with no daemon at all (`e2e/tests/update.spec.ts`).
- **Format:** `bun run format` (oxfmt) fixes it.
- **Lint:** oxlint with type-aware rules, configured in `.oxlintrc.json`. Warnings fail the build. Fix the code rather than disabling a rule inline; if a rule is wrong for the codebase, change the config in its own commit and say why.
- **Dead code:** knip (`knip.jsonc`) flags unused files and dependencies. Unused exports are not enforced yet; see them with `bunx knip --include exports,types`.
- **Dependencies:** versions are exact (`bunfig.toml` sets `exact = true`) and CI installs with `--frozen-lockfile`, so commit `bun.lock` with any dependency change.

## Protocol changes

`packages/protocol/src/index.ts` is the single source of truth for the wire protocol. If you change it:

1. Keep old clients working where you can (new fields optional), or bump `PROTOCOL_VERSION`.
2. Update both the daemon and the web app in the same change.
3. Regenerate the reference: `bun run docs:protocol`. `bun run check` fails while `docs/protocol.md` is out of date. The prose sections of that file are hand-written; update them if the behavior changed.

## Web app conventions

- Keep the first screen small: heavy modules (terminal, markdown, highlight.js, QR scanner) are loaded on demand. Check the initial gzip size reported by `vite build` before and after.
- Add a `data-testid` for anything a test needs to find, and list it in `packages/web/TESTIDS.md`.
- `bun run screenshots` regenerates `docs/screenshots` from the demo if you change how the main screens look.

## Releases

Maintainers only. There are two lanes: stable releases from `main` and tags, and beta releases from the `beta` branch.

### Beta

Every push to `beta` that changes something shipped (not only docs or tests) is a beta release: the [release workflow](.github/workflows/release.yml) builds, signs, smoke-tests and publishes `vX.Y.Z-beta.N` as a GitHub pre-release, numbering the betas of each version by itself. `X.Y.Z` is `packages/daemon/package.json` on `beta`, the next stable version, and it must be newer than the latest stable release (the workflow says so if it is not), or no one would be offered the beta. `scripts/stamp-version.ts` writes the full beta version into the build, so the binaries and the Mac app report it; it is never committed. Copies on the beta channel ([Beta versions](docs/guide.md#beta-versions)) get it the next time they check; stable copies never see it. Betas are not published to npm.

The usual flow:

1. Work on a branch; merge into `beta` (with the pre-push hook's tests passing) to ship it as a beta.
2. When `beta` is ready, merge it into `main` and release stable as below.
3. Bump `packages/daemon/package.json` on `beta` to the next version (and `MARKETING_VERSION` in `apple/project.yml`), so the next betas sort above the stable release.

### Stable

1. Bump `version` in `packages/daemon/package.json` and commit.
2. Tag and push: `git tag v0.2.0 && git push origin v0.2.0`.
3. The [release workflow](.github/workflows/release.yml) cross-compiles all three targets (macOS on Apple silicon, Linux x64 and arm64; Intel Macs are not supported) (`bun run release`), smoke-tests each on a native runner (install script, macOS code signature, pairing and a terminal round trip), then creates the GitHub release with the tarballs and `SHA256SUMS`. It fails if the tag does not match the package version.
4. Publish to npm by hand from the `npm-packages` artifact of that workflow run (or a local `bun run release`). Platform packages first, the launcher last, so `wandr` never points at versions that do not exist yet:

   ```sh
   for f in wandr-darwin-arm64 wandr-linux-arm64 wandr-linux-x64; do
     npm publish --access public "$f-0.2.0.tgz"
   done
   npm publish wandr-0.2.0.tgz
   ```

   The platform packages are scoped (`@wandr/<os>-<arch>`), so the publishing account needs the `wandr` npm organization. The launcher (`wandr`) lists all three as optional dependencies; npm installs only the one matching the user's OS and CPU, the same scheme esbuild and Biome use.

`bun run release` locally produces the same `release/` directory (git-ignored): `wandr-<os>-<arch>.tar.gz`, `SHA256SUMS`, and `npm/` with the package directories and their `npm pack` tarballs. `bun scripts/smoke-binary.ts <path to wandr>` checks a binary end to end.
