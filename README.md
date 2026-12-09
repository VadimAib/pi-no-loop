# pi-loop-guard

Deterministic anti-loop guard for the Pi coding agent: a zero-dependency extension that blocks the 4th identical tool call, hidden bash for-loops, repeating A-B-C call patterns, and numeric copy-file sprawl — before they burn tokens. Each block ships guidance ("write one parameterized script", "write an ESCALATE note") instead of a bare stop.

## Install

- **Quick test:** `pi -e ./loopguard.ts`
- **Per-project:** copy `loopguard.ts` to `<project>/.pi/extensions/loopguard.ts` (auto-discovered, hot-reload via `/reload`)
- **As a pi package:** `pi install <your-scope>/pi-loop-guard` (manifest in `package.json`)

No config required. Tunables are constants at the top of `loopguard.ts` (see "Tuning").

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

## Known limitations (documented, accepted)

1. B blocks explicit "run it N times" requirements — the sanctioned bypass is a single script-file run (one call).
2. D does not see "copies" with *different* stems (`probe_batch.ts` ≠ `probe.ts`) — different names = different entities, by design.
3. C occasionally fires on legit repeated pairs; bounded by cooldown and cap.
4. Outputs shorter than `MIN_OUT_LEN` are excluded from A's dedup (tested trade-off).

## Evidence

End-to-end results across 8+ configurations (no-guard baseline, prompt-rules, dedup-only, this guard; two model families) are in the development journal: `docs-dev/test-journal.md` (development-only, not part of the shipped package).

## License

MIT
