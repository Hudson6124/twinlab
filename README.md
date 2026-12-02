# TwinLab

**See what a change does before it touches the real thing.**

TwinLab runs your project in disposable, sandboxed copies. It learns what "normal" looks like, applies a change (yours, an AI agent's, or a pull request's) to a fresh copy, and tells you exactly what moved. That includes which tests flipped, which files changed, which HTTP responses differ and what got slower, with run-to-run noise filtered out.

It works with any language, connects to any AI agent, runs in CI, and is free (MIT, zero dependencies, Node 20+).

```
$ twinlab check
◎ building a lab from HEAD (cb48b8c)
◎ baseline run 1/2
◎ baseline run 2/2

TwinLab check  cb48b8c → working tree · 2 file(s) changed
  ✗ 2 regression(s) · 0 fixed · 2 other

Regressions
  ● test › exit  0 → 1  changed
  ● test › test: totals round to cents  pass → fail  changed

Other changes
  ● build › writes dist/catalog.json  #d99722 → #f3e898  changed
```

## Three ways to use it

### 1. Check your work, locally

```sh
npx github:Hudson6124/twinlab check
```

TwinLab compares your uncommitted changes (or your branch against `main`) with sandboxed runs of the base commit. The first run learns the baseline. Later checks against the same commit reuse it and take about a second for a small project.

Exit code 1 means a regression (a test or command that passed now fails), so it also works as a pre-push hook. Slowdowns are listed but never fail the check, because shared CI machines are too noisy for timing to block a merge. If the change edits `package.json`, a lockfile, `requirements.txt`, `Gemfile`, `go.mod`, `Cargo.toml` and so on, TwinLab reinstalls dependencies in that copy before testing it. A pull request that adds a package is tested with the package installed.

### 2. Check every pull request

```yaml
# .github/workflows/twinlab.yml
name: TwinLab
on: pull_request
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
        with: { fetch-depth: 0 }
      - uses: actions/setup-node@v4        # plus whatever your project needs (setup-python, setup-go…)
        with: { node-version: 22 }
      - uses: Hudson6124/twinlab@v0
        with:
          fail-on: regressions             # or: any, never
          # env: |                         # test-only variables (.env files are never copied)
          #   DATABASE_URL=sqlite:///tmp/test.db
          # working-directory: apps/web    # monorepos
          # isolation: docker              # run inside your devcontainer / toolchain image
```

Every pull request gets one comment, updated on each push:

> ## 🧪 TwinLab check
> ❌ **2 regressions** · 0 fixed · 2 other changes — `cb48b8c` → `9f1e2d4`, 2 files changed
>
> | Outcome | Before | After |
> |---|---|---|
> | test › exit | `0` | `1` |
> | test › test: totals round to cents | `pass` | `fail` |

This works no matter who wrote the code: a person, Copilot, Devin, Codex, or code pasted from a chat. The AI doesn't need to know TwinLab exists.

### 3. Give your AI agent a lab

```sh
twinlab connect            # prints the setup for every client below
```

| Client | Setup |
|---|---|
| Claude Code | `claude mcp add twinlab -- npx -y github:Hudson6124/twinlab mcp` |
| Cursor, Gemini CLI, Windsurf, Claude Desktop | `{"mcpServers":{"twinlab":{"command":"npx","args":["-y","github:Hudson6124/twinlab","mcp"]}}}` |
| VS Code (Copilot agent mode) | `.vscode/mcp.json`: `{"servers":{"twinlab":{"type":"stdio","command":"npx","args":["-y","github:Hudson6124/twinlab","mcp"]}}}` |
| OpenAI Codex CLI | `~/.codex/config.toml`: `[mcp_servers.twinlab]` `command = "npx"` `args = ["-y","github:Hudson6124/twinlab","mcp"]` |
| Anything else | `twinlab serve` (local HTTP API, same tools), or any `twinlab` command with `--json` |

Then paste `twinlab agents` into your `AGENTS.md` or `CLAUDE.md`, so agents run `lab_check` before handing in their work.

Agents get 18 tools: `lab_check`, `lab_init`, `lab_learn`, `lab_exec`, `lab_read`, `lab_experiment`, `lab_sweep`, `lab_bisect`, `lab_suggest`, `lab_probes`, `lab_env`, `lab_runs`, `lab_show`, `lab_diff`, `lab_promote`, `lab_report`, `lab_info`, `lab_list`. A few things are deliberately left out. Agents can't apply changes to your real files (`lab_promote` only writes a patch), can't turn the network on, and can't delete labs. Those stay human commands.

## Experiments: find out *why*, not just *whether*

`check` answers "what did this change do?" Labs let you, or an agent, study a system you don't know yet:

```sh
twinlab doctor ./pricing-service      # what will get in the way, and how to fix it
twinlab init ./pricing-service        # sandboxed copy, dependencies installed, checks detected
twinlab learn                         # run it 3× untouched: normal behavior + what's just noise
twinlab exec "node cli.js --help"     # poke at it safely; see output and every file written
twinlab try --set config.json:discountThreshold=50
twinlab sweep factors.json            # each factor alone and in pairs → which causes what
twinlab bisect big-refactor.diff      # the smallest part of a patch that causes the failure
twinlab promote <run>                 # the winning change as a patch for a person to apply
```

```
$ twinlab sweep factors.json
  threshold $50
    → test › test: free shipping for an $80 cart: pass → fail
  20% discount
    → test › test: large order gets 10% off, taxed after discount: pass → fail
Interactions (combined behavior ≠ sum of parts)
  threshold $50 + 20% discount
    ✦ test › test: free shipping for a $90 cart: pass → fail (only happens when combined)

$ twinlab bisect big-refactor.diff
Smallest cause (1 of 5 pieces, found in 6 experiments)
  src/price.js  edits · @@ -5,4 +5,5 @@
-  return cfg.rounding === 'cents' ? Math.round(x * 100) / 100 : x;
+  return cfg.rounding === 'cents' ? Math.floor(x * 100) / 100 : x;
The other 4 piece(s) are not needed to reproduce this outcome, and do not cause it on their own.
```

A lab can be a folder, a git URL, a command-line program (`cmd:ffmpeg`) or a macOS `.app`.

## Works with any language

TwinLab finds what to observe in this order, and stops at the first that gives it something:

1. **Project files it knows**:

   | Ecosystem | Detected from | Notes |
   |---|---|---|
   | Node / TypeScript | `package.json` | npm, pnpm, yarn, bun; per-test results for node:test, Jest, Vitest, Mocha |
   | Python | `pyproject.toml`, `requirements.txt`, `tests/` | creates a venv; per-test results from pytest |
   | Go, Rust | `go.mod`, `Cargo.toml` | per-test results |
   | Java, Scala | `pom.xml`, `build.gradle`, `build.sbt` | Maven, Gradle (wrappers too), sbt |
   | Ruby, PHP | `Gemfile`, `composer.json` | RSpec / Rake, PHPUnit (per-test with testdox) |
   | .NET | `*.sln`, `*.csproj` | per-test results |
   | Elixir, Deno, Swift, Zig, Dart / Flutter, Haskell, Clojure, R, C / C++ | `mix.exs`, `deno.json`, `Package.swift`, `build.zig`, `pubspec.yaml`, `stack.yaml`, `project.clj`, `DESCRIPTION`, `CMakeLists.txt` | per-test results for Deno, XCTest, ctest, ExUnit |
   | Notebooks and reports | `*.ipynb`, `*.Rmd`, `*.qmd` | executes them, so a changed result shows up as a changed output |
   | Task runners | `Makefile`, `justfile`, `Taskfile.yml` | `test` targets |

2. **Your CI config.** It reads the commands that GitHub Actions, GitLab CI, CircleCI, Bitbucket, Travis, Azure Pipelines or a Jenkinsfile already run (skipping deploys and anything that uses secrets). If CI can check it, TwinLab can.
3. **Subfolders.** It finds projects in monorepos and in folders of projects.
4. **Syntax checks** for Python, JavaScript, shell, Ruby, PHP, R and JSON. Even a folder of loose scripts gets something.

Anything else is one command away. `twinlab suggest` lists the commands your package scripts, Makefile, CI and README use. `twinlab probe add <id> "<command>"` watches any command. HTTP probes start your app and track each response:

```sh
twinlab probe add api --serve "npm start" --http / --http /api/items --http "POST /api/cart {\"sku\":1}"
```

```
LIMIT=2 · run x-mk8zkc7c4
  ● api › writes .twinlab-http/GET_api_items.txt  #aa5279 → #493a21  changed
  ● api › output  changed
      - #   {"items":[1,2,3],"at":"<TS>"}
      + #   {"items":[1,2],"at":"<TS>"}
```

Timestamps, ids, durations and memory addresses are normalized away, so only real changes show up.

**Missing a toolchain?** Run experiments in a container instead: `twinlab init . --docker`. TwinLab uses your `.devcontainer` (its image, or it builds its Dockerfile) and otherwise a standard image for the stack (`--image` to choose). This also gives Windows users real isolation.

## How it works

1. **Copy.** Copy-on-write on APFS and btrfs, so a 1.5 GB project copies in seconds. `.env` files and private keys are left out, and dependencies are installed inside the sandbox.
2. **Learn.** Every check runs several times on untouched copies. TwinLab records:
   - exit codes
   - each test's result
   - each file written (content hash)
   - normalized output
   - HTTP responses
   - timing

   Anything that differs between identical runs goes into a **noise model** and is never blamed on a change.
3. **Experiment.** Each change gets a fresh copy, and every outcome is compared against the baseline. **Sweep** runs many experiments in parallel and separates single causes from interactions. **Bisect** shrinks a patch with delta debugging, then checks whether the rest causes the outcome on its own.
4. **Hand back.** You get a normal patch. Nothing reaches your real files unless a person runs `promote --apply`.

## Safety model

TwinLab runs code you may not trust: the project's own scripts, and whatever an agent asks for.

| | macOS (Seatbelt) | Linux (bubblewrap) | Docker / Podman |
|---|---|---|---|
| Writes | Only the run's own folder | Only the run's own folder | Only the run's own folder (the only mount) |
| Reads denied | The original project; `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.docker`, gcloud / gh configs, Keychains, `~/Library/Application Support`, `.netrc`, `.npmrc`, `.git-credentials`, shell history; any `.env*` file anywhere (except `.env.example` and similar) | The original project and the same home folders and files. `.env` files elsewhere are **not** hidden (bubblewrap can't match file names). | Everything not mounted, so the whole host |
| Network | Off (localhost only) | Off (`--unshare-net`) | Off (`--network none`) |
| Environment | A short allowlist (`PATH`, `LANG`, …); tokens and keys in your shell are dropped | Same | Same |

- **Network is off by default.** Only dependency installs get network access. If a build needs the network, `learn` and `doctor` say so, and `twinlab network on` turns it on for that lab.
- **The copy never includes `.env` files or private keys** (`id_rsa`, `.pem`/`.key` files containing a private key, `.p12`/`.pfx`). If the app needs variables to start, `learn` says so. Fill them with `twinlab env --from-example` or `twinlab env NAME=value`.
- **Changes can't escape the copy.** Absolute paths, `..` and paths through symlinks are refused, and patches are applied inside the sandbox. Lab names and run ids are validated.
- **The HTTP API** listens on 127.0.0.1 only, needs a bearer token, and refuses browser requests.

**Limits, honestly:**

- **Weak isolation without a sandbox.** Without Seatbelt, bubblewrap or Docker (for example on Windows without Docker), commands run unconfined, with only HOME and the environment scrubbed. TwinLab warns when this happens.
- **Reads outside the deny list are allowed** with Seatbelt and bubblewrap. For hostile code, use `--docker` or a VM.
- **Seatbelt is deprecated by Apple.** `sandbox-exec` still works on current macOS. Mach services such as the Keychain API aren't file paths, so the deny list doesn't cover them.
- **Labs don't start services.** TwinLab doesn't start databases or docker-compose services. Tests that need them fail the same way in every run (`doctor` points this out). Point them at a throwaway instance with `twinlab env`.
- **"No change" only means your checks noticed nothing.** It's not proof a change is safe, and weak tests mean weak answers.
- **Desktop apps** are run with probes you define. TwinLab doesn't observe GUI state.

## Describing changes

| CLI | JSON (sweeps, MCP, HTTP API) |
|---|---|
| `--set config.json:limits.max=5` | `{"type":"json","path":"config.json","set":{"limits.max":5}}` |
| `--replace src/a.js::old::new` | `{"type":"replace","path":"src/a.js","find":"old","replace":"new"}` |
| `--env RETRIES=0` | `{"type":"env","vars":{"RETRIES":"0"}}` |
| `--patch fix.diff` | `{"type":"patch","diff":"..."}` |
| `--write path::content` / `--delete path` | `{"type":"write",...}` / `{"type":"delete",...}` |
| `--run "npm i lodash@4.17.20"` | `{"type":"run","cmd":"..."}` |

A sweep file is `{"factors":[{"name":"...","changes":[...]}, ...]}`. See [examples/pricing-service/factors.json](examples/pricing-service/factors.json).

## Housekeeping

Labs live in `~/.twinlab/labs/<name>/` (set `TWINLAB_HOME` to move them):

- `base/` is the pristine copy.
- `baseline.json` is the learned behavior.
- `runs/<id>/` holds each experiment.
- `sweeps/`, `patches/` and `report.html` hold the rest.

`twinlab clean` removes kept experiment copies, and `twinlab rm <lab>` deletes a lab. The source is never touched.

## Tests

`npm test` runs unit tests and an end-to-end suite that drives the real CLI, MCP server and HTTP API. It covers:

- every command and change type, and every MCP tool
- the sandbox guarantees
- noise, flakiness and timeouts
- `check`, including monorepo subfolders and pull-request ranges
- HTTP probes and CI-config detection
- fixtures for Node, Python, Go, Rust, Ruby, Deno, R Markdown, Make, shell, git URLs, `cmd:` programs and `.app` bundles

Fixtures whose toolchain is missing are skipped. CI runs on macOS and on Ubuntu 22.04/24.04 with bubblewrap, plus a Docker job and a job that runs the GitHub Action on this repository.

## Tested on

macOS 15+ (Apple Silicon) with Node 20–26, on real Node/TypeScript/Next.js, Python, R and multi-project folders up to 1.5 GB. Linux and Docker isolation are exercised in CI. Bug reports from other setups are very welcome.

## Hosted version (coming)

TwinLab will always be free and open source. I'm considering a hosted GitHub App: install it, and every pull request gets checked with no CI setup, plus history, flaky-test tracking and private runners for teams. If your team would use that, [add yourself to the waitlist](https://github.com/Hudson6124/twinlab/issues/1). A 👍 or a comment with what you'd need is enough.

## Support the project

If TwinLab saves you time, [sponsoring it](https://github.com/sponsors/Hudson6124) keeps it maintained. Stars, bug reports and "it worked on my stack" reports help too.

## License

MIT
