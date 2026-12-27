# Contributing

## Set up

You need [Node.js](https://nodejs.org/) 24.15 or newer (with npm 11), [Rust](https://www.rust-lang.org/tools/install)
1.91 or newer, and the [Tauri prerequisites](https://tauri.app/start/prerequisites/) for your
platform.

```
npm ci
```

Use npm only: `package-lock.json` is the one lockfile. On Windows, development builds also need
the player files: `./scripts/fetch-windows-deps.ps1` puts mpv, ffmpeg and yt-dlp in the
git-ignored `src-tauri/deps`.

## Run

```
npm run tauri dev      # the app, with live reload
npm run build          # packages for this platform, in src-tauri/target/release/bundle
npm run build:windows  # Windows installers with the player files included
```

The app uses your real library and contacts your IPTV providers. Frontend tests fake the
backend with `mockTauri()` from `src/testing/test-setup.ts`.

To try a change without touching your library, on Windows:

```
pwsh -File scripts/verify/start.ps1 -Fresh
```

It keeps the database, logs and settings in a temporary folder (through the `LUBATV_HOME`
environment variable), serves a made-up playlist at `http://127.0.0.1:8765/playlist.m3u` and
can run while the installed LubaTV is open. `scripts/verify/drive.mjs` clicks, types and takes
screenshots in that window, and reports what mpv is playing; coding agents use it through the
`verify` skill in `.claude/skills/verify`.

## Test

Run these before opening a pull request. CI runs them too.

```
npm run test:ci        # frontend tests, in jsdom, no browser needed

cd src-tauri
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test             # add -- --ignored for the tests that start mpv or download files
```

Tests never use real IPTV accounts or playlists: use made-up addresses and fixtures.

## Verify

Before opening a pull request, run the change as a user would and write what you ran and saw
in **Checks**. For agents this is the `verify` skill in `.claude/skills/verify/`. The scripts
in `.claude/hooks/` install dependencies when an agent session starts (`setup.sh`), format each
Rust file the agent edits (`format-rust.mjs`), and run the tests and other fast checks whenever
the agent finishes with uncommitted changes or commits it hasn't pushed, sending it back to fix
failures (`run-checks.sh`). CI checks what is pushed, once it has a pull request. Claude Code
runs the scripts from `.claude/settings.json` and Codex from `.codex/hooks.json`. Codex asks you
to trust the project's hooks the first time, and again after they change (`/hooks`). On Windows
both run the shell scripts with Git Bash, which must be installed.
`bash .claude/hooks/test-hooks.sh` and `node --test .claude/hooks/format-rust.test.mjs` test the
scripts; CI runs both. Reviews follow [REVIEW.md](REVIEW.md); change it, CI or hooks in their own
pull request. Tests for a change go in the same pull request as the change.

## Branches and pull requests

- Branch from `main`: `feature/<name>`, `fix/<name>`, `chore/<name>` or `docs/<name>`,
  lowercase and hyphenated. One focused change per branch.
- Open a pull request against `main` of `LuisBadal0/LubaTV`. This repository is a fork, so pass
  `-R LuisBadal0/LubaTV --base main` to `gh pr create`.
- Fill in the template: **Changes**, **Checks** (including the risk and how to undo the
  change) and **Version**. CI must pass: `main` only accepts a merge once **Check version**,
  **Unit tests**, **Format, lint and test** and both **build** jobs succeed. Pull requests are
  squash-merged.
- [REVIEW.md](REVIEW.md) lists what reviewers look for here, such as credentials in logs and
  SQL built from values.
- If users will notice the change, add a bullet under **Unreleased** in
  [CHANGELOG.md](CHANGELOG.md), written for them, under **Added**, **Changed**, **Fixed** or
  **Removed**. Leave the version alone.

## Versions and releases

LubaTV uses [semantic versioning](https://semver.org). The version is in `package.json`,
`package-lock.json`, `src-tauri/Cargo.toml`, `src-tauri/Cargo.lock` (the `lubatv` entry) and
`src-tauri/tauri.conf.json`. CI fails if `package.json`, `Cargo.toml` and `tauri.conf.json`
disagree.

Releases are batched. When the maintainer decides to release, a separate pull request on
`chore/release-x.y.z`, titled `Release x.y.z (vx.y.z)`:

1. Picks MAJOR, MINOR or PATCH from everything under **Unreleased**.
2. Bumps the version in all five places.
3. Renames **Unreleased** to `[x.y.z] - YYYY-MM-DD` and adds a new, empty **Unreleased**
   above it.

That section is all the release notes there are. The app shows it in two places:

- **Update prompt and Settings:** CI writes the section into `latest.json`, so these show
  it before updating.
- **What's new** window after updating: `CHANGELOG.md` ships with the app, and the window
  reads it from there.

When it merges, CI publishes:

- GitHub release `vx.y.z` with the Windows installers and Linux packages. Its notes are the
  version's `CHANGELOG.md` section, the install instructions and GitHub's list of merged pull
  requests.
- The Windows update installers, their signatures and `latest.json`, for the in-app updater.
- The Docker image `ghcr.io/luisbadal0/lubatv:<version>`.

CI's **Check version** job fails when the current version has no dated `CHANGELOG.md` section
with at least one bullet (`.github/scripts/release-notes.sh`). Only the push that changes the
version publishes it, and a version that is already released is not published again: pull
requests merged while a release waits for approval don't ask for another one. If the release
run fails, re-run it. If it can no longer be re-run, run **Build and Release** by hand on `main`
(Actions → Run workflow): it publishes the current version if it has no release yet, after the
same approval. For an urgent fix, open the release pull request right after the fix merges.
Don't create tags or releases by hand.

Until the version is released, CI compresses the full Windows installer as small as it goes
(LZMA), which takes about two minutes. Builds of a version that is already released are only
checks, so they use zlib (`src-tauri/tauri.windows-check.conf.json`) and finish sooner.

Merging the release pull request builds everything, then waits for the maintainer to approve the
`release` environment run, which signs the update installers and publishes. The update installers
are signed with the `TAURI_SIGNING_PRIVATE_KEY` secret of that environment, which only `main` can
use; no build or pull request run can read it. The matching public key is in `src-tauri/tauri.conf.json`; changing it stops installed copies from updating.

## Player files on Windows

mpv, ffmpeg and yt-dlp are pinned by checksum in `src-tauri/player-files.json`. To update them,
run the **Refresh player files** workflow, open a pull request from the branch it pushes and add
a line under **Unreleased**. Don't edit `player-files.json` by hand. The README has the details.

## What not to commit

Databases, logs and playlists (they hold provider credentials), credentials, tokens, keys,
`.env` files, personal screenshots and build output. Installers belong on GitHub Releases.

Keep real credentials outside the project folder. `.claude/settings.json` denies Claude Code
the obvious ways of reading secret files (its file tools and commands like `cat`), but a
script or a search can still open them, and Codex has no such rules. On macOS, Linux and WSL2,
Claude Code's sandbox can enforce this for every command (`sandbox.filesystem.denyRead`); on
native Windows it doesn't run.
