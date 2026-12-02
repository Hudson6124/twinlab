# Changelog

## 0.1.1

- Go: the package summary line (`ok  pkg  0.01s`) is no longer counted as a test.
- CI covers Go on macOS; the Docker test checks that a file outside the mounts is invisible.

## 0.1.0

First public release.

- `twinlab check`: what does this change do? Compares uncommitted work, a branch or a pull request (`--base/--head`, monorepo subfolders) against sandboxed runs of the base commit; regressions, fixes and other changes; markdown report; reuses the baseline for fast repeat checks.
- Changes that edit dependency manifests or lockfiles get their dependencies reinstalled in that copy before testing (npm/pnpm/yarn/bun, pip, bundler, composer, go, cargo, mix). Slowdowns are reported separately and never fail a check.
- GitHub Action (`uses: Hudson6124/twinlab@v0`): one self-updating comment per pull request, job summary, `fail-on`.
- Any language: Java/Scala, Ruby, PHP, .NET, Elixir, Deno, Swift, Zig, Dart/Flutter, Haskell, Clojure, R, C/C++, notebooks (`.ipynb`, `.Rmd`, `.qmd`), justfile/Taskfile; checks read from CI configs (GitHub Actions, GitLab, CircleCI, Bitbucket, Travis, Azure, Jenkins); more per-test parsers (dotnet, XCTest, ctest, Deno, PHPUnit testdox, ExUnit).
- Docker/Podman isolation (`--docker`): devcontainer image or a standard toolchain image; only the run folder is mounted.
- HTTP probes (`--serve "npm start" --http /path`): each response's status and normalized body is a tracked outcome.
- `doctor`, `suggest`, `connect`, `agents`, `serve` (local HTTP API), `env --from-example`; MCP tools `lab_check`, `lab_suggest`, `lab_env`.

- `init`, `learn`, `exec`, `try`, `sweep`, `bisect`, `promote`, `report`, `network`, `clean`, `rm`.
- MCP server with 18 tools (`twinlab mcp`).
- Sandbox: writes confined to the run folder; reads of keys, credentials, app data and `.env*` denied; network off by default; environment allowlist; `.env` files never copied.
- Noise-aware comparison against a learned baseline; per-test parsing for node:test, TAP, Jest, Vitest, Mocha, pytest, Go and cargo.
- Finds projects in subfolders (monorepos, folders of projects) and falls back to syntax checks when there are no tests.
- Private keys and stale `__pycache__` folders are left out of the copy; `twinlab env` / `lab_env` set test variables for a lab, and `learn` points out missing ones.
- Bisect reports the smallest cause and checks whether the remaining pieces cause the outcome on their own.
