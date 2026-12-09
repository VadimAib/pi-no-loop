# pi-loop-guard

Deterministic anti-loop guard for the Pi coding agent: a zero-dependency extension that blocks the 4th identical tool call, hidden bash for-loops, repeating A-B-C call patterns, and numeric copy-file sprawl — before they burn tokens. Each block ships guidance ("write one parameterized script", "write an ESCALATE note") instead of a bare stop.

## Install

**Recommended (the pi way):** install the extension from this repo so pi loads it automatically:

```sh
# from a local clone of this repo
pi install .

# or straight from GitHub (pins a tag — recommended)
pi install git:github.com/VadimAib/pi-loop-guard@v0.1.0
```

`pi install` reads `package.json` (the `pi.extensions` field points at `./loopguard.ts`), copies the extension into your pi extensions dir, and adds it to settings. After that it loads in every session — no manual copying.

**Quick test without installing:**

```sh
pi -e ./loopguard.ts
# non-interactive:
pi -p -e ./loopguard.ts "your task"
```

**Per-project (without installing):** copy `loopguard.ts` to `<project>/.pi/extensions/loopguard.ts` — auto-discovered once the project is trusted, hot-reload via `/reload`.

**Global (all projects):** copy `loopguard.ts` to `~/.pi/agent/extensions/loopguard.ts`.

**As an npm package:** `pi install <your-scope>/pi-loop-guard` — see "Publishing to npm" below.

No config required. Tunables are constants at the top of `loopguard.ts` (see "Tuning").

## Usage

The guard is transparent and zero-config: it intercepts `tool_call` events before execution and blocks calls that match a detector. No setup, no flags, no state outside the running process.

**What a block looks like.** A blocked call is never executed. The model receives the block reason as the tool result, prefixed `LOOPGUARD [<detector>]:`:

```
LOOPGUARD [D/file-copy]: probe3.ts would be the 3rd numbered sibling of `probe` in this directory.
Stop creating copies. Write ONE parameterized script that loops over all variants in a single run
and prints a results table; delete the copies. If these files are genuinely different, give them
different stems (no numeric suffix series). If this direction is exhausted, write an ESCALATE note
([ESCALATE] task | tried: ... | stuck at: ... | need: ...) and stop.
```

Every reason carries guidance for the escape hatch (parameterized script, layer change, or ESCALATE note), so the model usually recovers on the next call instead of spiraling.

**Reading blocks.** Map the prefix to its detector:

| Prefix | Meaning |
|---|---|
| `LOOPGUARD [A/repeat]` | the last 3 calls were identical in args and output — stop re-running |
| `LOOPGUARD [B/in-command loop]` | a bash `for`-loop hides N iterations in one call — move the loop into a script file |
| `LOOPGUARD [C/cycle]` | the call sequence is repeating with a period — change layer instead of repeating |
| `LOOPGUARD [D/file-copy]` / `[D/file-copy via bash]` | a 3rd numbered sibling file — consolidate into one parameterized script |

In headless runs there is no human to unblock, so the final guidance on a repeated block is to write the ESCALATE note (format in the section above) and stop — one short note a human can act on, not a 50-call transcript.

## What it detects (pre-flight, on `tool_call`)

| ID | Detector | Fires on |
|----|----------|----------|
| A | repeat guard | 4th call with identical args (order-insensitive) AND identical output of the last 3 |
| B | in-command loop | a bash `for`-loop repeating its body ≥3 times (`1 2 3`, `{1..N}`, `$(seq …)`) |
| C | call cycle | repeating sequence A-B-C → A-B-C (period 2–5), with cooldown 2×period and a cap of 6 blocks per signature |
| D | copy-file guard | 3rd numbered sibling file in a directory (`probe1.ts … probe3.ts`), via `write`/`edit` **or** bash redirect (`printf > probe3.ts`) |

Legit polling is safe by design: A requires identical *output* (poll outputs differ), C has cooldown + cap (no block spirals).

## Escalation

When a direction is exhausted, blocks tell the agent to write:
`[ESCALATE] task | tried: … | stuck at: … | need: …` — a human returning to a session reads one note, not a 50-call transcript.

## Tuning

Constants at the top of `loopguard.ts`:

| Constant | Default | Meaning |
|---|---|---|
| `REPEAT_LIMIT` | 3 | calls allowed before A blocks the next |
| `MIN_OUT_LEN` | 20 | outputs shorter than this are ignored by A |
| `FOR_ITER_MIN` | 3 | min for-loop iterations before B blocks |
| `COPY_HEAD_LEN` | 150 | skeleton-head length compared by D |
| C cooldown / cap | 2×period / 6 | anti-spiral bounds |

Example — relax B so it only blocks loops of 5+ iterations:

```ts
const FOR_ITER_MIN = 5; // block for-loops with >= 5 iterations
```

Which knob for which symptom:

| Symptom | Knob |
|---|---|
| legit repeated reads get caught by A | raise `REPEAT_LIMIT` or `MIN_OUT_LEN` |
| legit "run N times" caught by B | raise `FOR_ITER_MIN`, or use the sanctioned bypass: one script-file run |
| C fires on legitimate repeated pairs | raise the cap (default 6) or the cooldown multiplier (default 2×) |
| D over-matches different files with similar heads | raise `COPY_HEAD_LEN`, or name genuinely different files with different stems |

### Modes (environment variables, no config file)

| Variable | Values | Effect |
|---|---|---|
| `PI_LOOPGUARD` | `monitor` | monitor-only: detectors log what they *would* block (same guidance text) but never block — measure a model's raw looping before turning enforcement on |
| | *(unset)* | default: full enforcement (blocking) |
| `PI_LOOPGUARD_LOG` | a path | append one line per block/would-block to that path |
| | `off` | disable block logging |
| | *(unset)* | default: `loopguard-blocks.log` in the agent's working directory |

Example — monitor-only run with its own log file:

```sh
PI_LOOPGUARD=monitor PI_LOOPGUARD_LOG=./guard.log pi -e ./loopguard.ts
```

The extension stays zero-dependency in all modes (only `node:fs`/`node:path`/env).

## Publishing to npm

The repo is zero-dependency and ships exactly 5 files (`loopguard.ts`, `README.md`, `LICENSE`, `package.json`, `.gitignore`); `docs-dev/` and `tests/` stay local (in `.gitignore` and in the npm `files` filter).

```sh
# 1. Log in to npm (once)
npm login

# 2. Scope the package. Edit package.json:
#    "name": "@your-scope/pi-loop-guard"
#    (keep `pi.extensions` → `./loopguard.ts`)

# 3. Publish
npm publish --access public

# 4. Users install it:
pi install @your-scope/pi-loop-guard
```

Only the `files` list from `package.json` is published, so dev-only folders never leave your machine.

## Known limitations (accepted)

1. B blocks explicit "run it N times" requirements — the sanctioned bypass is a single script-file run (one call).
2. D does not see "copies" with *different* stems (`probe_batch.ts` ≠ `probe.ts`) — different names = different entities, by design.
3. C occasionally fires on legit repeated pairs; bounded by cooldown and cap.
4. Outputs shorter than `MIN_OUT_LEN` are excluded from A's dedup (tested trade-off).

## License

MIT
