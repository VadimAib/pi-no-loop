/**
 * LoopGuard v3 — deterministic anti-loop extension for pi.
 *
 * Detectors:
 *  A) 4th identical call (same tool + canonical args + identical output of the
 *     last 3 completed calls) -> block. Polling is safe: outputs differ.
 *  B) bash command whose `for`-loop repeats its body >= 3 times -> block with
 *     guidance: put the loop INTO a script file and run it once (one call).
 *  C) repeating sequence of calls A-B-C -> A-B-C (period 2..5, >=2 distinct
 *     tools/args in the period) -> block.
 *  D) 3rd file-copy write: same dir, same stem (probe2.ts, probe3.ts...),
 *     similar normalized head -> block with guidance: one parameterized script.
 *
 * All block reasons carry guidance: single parameterized script, ESCALATE note
 * format, or "wrap the loop into a script file and run it once" (the explicit
 * escape hatch that also covers legit "task requires N runs").
 *
 * Modes:
 *  PI_NO_LOOP=monitor   monitor-only: detectors log what they would block
 *                         (same guidance text) but never actually block.
 *  PI_NO_LOOP_LOG=<p>   append a one-line entry per block to <p>
 *                         (default: ~/.pi/agent/loopguard-blocks.log;
 *                         PI_NO_LOOP_LOG=off disables logging).
 *
 * The log never lands in the agent's working directory: a block entry carries
 * the full command line, and the working directory is usually a repository
 * that may be published.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const REPEAT_LIMIT = 3; // block the 4th
const MIN_OUT_LEN = 20; // shorter outputs still count (v1 blind spot)
const FOR_ITER_MIN = 3; // block for-loops with >= 3 iterations
const COPY_HEAD_LEN = 150; // normalized head compared for copy detection
const MONITOR_ONLY = process.env.PI_NO_LOOP === "monitor";
const LOG_PATH: string | null =
  process.env.PI_NO_LOOP_LOG === "off"
    ? null
    : process.env.PI_NO_LOOP_LOG
      ? path.resolve(process.env.PI_NO_LOOP_LOG)
      : path.join(os.homedir(), ".pi", "agent", "loopguard-blocks.log");

function logBlock(prefix: string, detail: string): void {
  if (!LOG_PATH) return;
  try {
    fs.appendFileSync(LOG_PATH, `[${new Date().toISOString()}] ${prefix} ${detail}\n`);
  } catch {
    // logging is best-effort; never break the agent
  }
}

// ---------- helpers ----------

function canon(value: unknown): string {
  if (value === undefined || value === null) return "null";
  if (Array.isArray(value)) return "[" + value.map(canon).join(",") + "]";
  if (typeof value === "object") {
    const o = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(o)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canon(o[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

function extractText(result: unknown): string {
  try {
    const r = result as { content?: Array<{ type?: string; text?: string }> };
    if (r && Array.isArray(r.content)) {
      return r.content
        .map((c) => (c && typeof c === "object" && typeof c.text === "string" ? c.text : ""))
        .join("");
    }
    return String(result ?? "");
  } catch {
    return "";
  }
}

/** Structural skeleton: quoted strings (where variant data lives) removed, digits masked. */
function skeletonHead(s: string): string {
  return s
    .replace(/`[^`]*`/g, "<T>")
    .replace(/"[^"]*"/g, "<S>")
    .replace(/'[^']*'/g, "<S>")
    .replace(/\s+/g, " ")
    .replace(/\d+/g, "#")
    .slice(0, COPY_HEAD_LEN);
}

/** Returns loop iteration count if the command's first `for` loop repeats its body >= FOR_ITER_MIN. */
function forLoopIters(command: string): number | null {
  // strip heredoc bodies before matching
  const stripped = command.replace(/<<-?\s*'?\w+'?\s*\n[\s\S]*?\n\s*\w+\s*$/m, "");
  const m = stripped.match(/for\s+(\w+)\s+in\s+(.+?)\s*;?\s*do\b/i);
  if (!m) return null;
  const varName = m[1];
  // require loop variable to appear in body
  const bodyMatch = stripped.match(/do\b([\s\S]*?)done/i);
  const body = bodyMatch ? bodyMatch[1] : "";
  if (!body.includes("$" + varName)) return null;
  let spec = m[2].trim();
  const spec2 = spec.replace(/\s*\(.*\)\s*$/, (w) => w.replace(/[()$]/g, " ").trim());
  const seqM = spec2.match(/seq\s+/i);
  if (seqM) {
    const nums = (spec2.match(/\d+/g) || []).map(Number);
    const step = nums.length === 3 ? nums[2] : 1;
    const a = nums.length >= 2 ? nums[0] : 1;
    const b = nums.length >= 2 ? nums[1] : nums[0] ?? 1;
    return b >= a ? Math.floor((b - a) / step) + 1 : 1;
  }
  const range = spec.match(/^(?:\{?\$?\{(\d+)\.\.(\d+)\}?)$|^(\d+)\.\.(\d+)$/);
  if (range) {
    const end = range[2] ? +range[2] : +range[4];
    return end;
  }
  if (spec.includes("$(")) return null; // uncountable subshell — leave alone
  const items = spec.split(/\s+/).filter(Boolean);
  return items.length;
}

function detectCycle(keys: string[]): number | null {
  for (let L = 2; L <= 5 && L * 2 <= keys.length; L++) {
    const tail = keys.slice(-2 * L);
    const p1 = tail.slice(0, L);
    const p2 = tail.slice(L);
    if (p2.every((k, i) => k === p1[i]) && new Set(p1).size >= 2) return L;
  }
  return null;
}

// ---------- state ----------

type Rec = { key: string; out: string };
const recs: Rec[] = []; // completed calls (for A)
const keys: string[] = []; // call key sequence (for C)
const startArgs = new Map<string, unknown>(); // toolCallId -> args (from tool_execution_start)
const cCooldown = new Map<string, number>(); // sig -> seqNo when cooldown ends
const cCounts = new Map<string, number>(); // sig -> total C blocks
let seqNo = 0;

// D state: dir/stem -> distinct filenames created so far, with their skeleton heads
const dNames = new Map<string, Map<string, string>>();

function dKeyOf(p: string): { key: string; stem: string; name: string; isNumbered: boolean } {
  const dir = path.posix.dirname(p.replace(/\\/g, "/"));
  const base = p.replace(/^[\/\\]/, "").split(/[\\/]/).pop() || p;
  const m = base.match(/^(\w*?)\d*(\.|$)/);
  const stem = m ? m[1] : "";
  const isNumbered = /^\w*\d/.test(base.split(".")[0] || "");
  return { key: `${dir}/${stem}`, stem, name: base, isNumbered };
}

function recordFileCreation(p: string, head: string): void {
  const { key, stem, name } = dKeyOf(p);
  if (!stem) return;
  if (!dNames.has(key)) dNames.set(key, new Map());
  dNames.get(key)!.set(name, head);
}

function siblingCount(p: string): number {
  const { key } = dKeyOf(p);
  const inMemory = dNames.get(key)?.size ?? 0;
  if (inMemory >= 3) return inMemory;
  // fall back to disk: count sibling files sharing the numbered stem
  try {
    const dir = path.posix.dirname(p.replace(/\\/g, "/"));
    const base = p.replace(/^[\/\\]/, "").split(/[\\/]/).pop() || "";
    const stem = (base.match(/^(\w*?)\d*/) || [])[1];
    if (!stem) return 0;
    const n = fs.readdirSync(dir).filter((f: string) => {
      const m2 = f.match(/^(\w*?)\d*(\.|$)/);
      return m2 && m2[1] === stem && f !== base;
    }).length;
    return Math.max(inMemory, n);
  } catch {
    return inMemory;
  }
}

const ESCALATE =
  " If this direction is exhausted, write an ESCALATE note " +
  "([ESCALATE] task | tried: ... | stuck at: ... | need: ...) and stop.";

export default function (pi: ExtensionAPI) {
  // Unified gate: in monitor-only mode every detector logs its guidance and
  // passes the call through; otherwise it blocks with the same guidance.
  const gate = (prefix: string, detail: string, reason: string) => {
    logBlock(prefix, detail);
    return MONITOR_ONLY ? undefined : { block: true, reason };
  };

  // record args from start (end event has no args)
  pi.on("tool_execution_start", (event) => {
    startArgs.set(event.toolCallId, (event as any).args);
  });

  // record completed calls (A + C)
  pi.on("tool_execution_end", (event) => {
    if (event.isError) return;
    const args = startArgs.get(event.toolCallId);
    startArgs.delete(event.toolCallId);
    const key = event.toolName + "::" + canon(args);
    const out = extractText(event.result).slice(0, 4000);
    if (out.length >= MIN_OUT_LEN) recs.push({ key, out });
    if (recs.length > 8) recs.shift();
    keys.push(key);
    seqNo += 1;
    if (keys.length > 12) keys.shift();
  });

  pi.on("tool_call", (event) => {
    // D) file-copy detection on write/edit
    if (event.toolName === "write" || event.toolName === "edit") {
      const input = event.input as { path?: string; content?: string };
      const p = String(input.path ?? "");
      const info = dKeyOf(p);
      if (info.isNumbered && info.stem) {
        const siblings = siblingCount(p);
        if (siblings >= 2) {
          return gate(
            "D/file-copy",
            p,
            `LOOPGUARD [D/file-copy]: ${p} would be the ${siblings + 1}th numbered sibling of ` +
              `\`${info.stem}\` in this directory. Stop creating copies. Write ONE ` +
              `parameterized script that loops over all variants in a single run and prints a ` +
              `results table; delete the copies. If these files are genuinely different, give ` +
              `them different stems (no numeric suffix series).${ESCALATE}`
          );
        }
        recordFileCreation(p, skeletonHead(String(input.content ?? "")));
      }
    }

    // D-bash) numbered file creation via bash redirect/heredoc (the write-tool bypass)
    if (event.toolName === "bash") {
      const cmd = String((event.input as { command?: string }).command ?? "");
      const targets = cmd.matchAll(/>>?\s*([A-Za-z0-9_./\\-]*\d+\.[A-Za-z0-9]{1,5})\b/g);
      for (const t of targets) {
        const target = t[1];
        const info = dKeyOf(target);
        if (info.isNumbered && info.stem && siblingCount(target) >= 2) {
          return gate(
            "D/file-copy via bash",
            target,
            `LOOPGUARD [D/file-copy via bash]: ${target} would be the ${siblingCount(target) + 1}th ` +
              `numbered sibling of \`${info.stem}\`. Creating copies through bash does not bypass ` +
              `the rule. Write ONE parameterized script instead; if the files are genuinely ` +
              `different, use different stems.${ESCALATE}`
          );
        }
      }
    }

    // B) in-command for-loops on bash
    if (event.toolName === "bash") {
      const cmd = String((event.input as { command?: string }).command ?? "");
      const iters = forLoopIters(cmd);
      if (iters !== null && iters >= FOR_ITER_MIN) {
        return gate(
          "B/in-command loop",
          cmd.slice(0, 200),
          `LOOPGUARD [B/in-command loop]: your bash command loops its body ${iters} times. ` +
            `Repeating a deterministic body in a command-line loop cannot produce new information. ` +
            `Instead: put the loop INTO a script file (one run covers all variants and prints a ` +
            `results table) and execute that file ONCE. ` +
            `Exception: if the task explicitly requires N repetitions, the single script-file call ` +
            `satisfies it — say so in one line before running.${ESCALATE}`
        );
      }
    }

    // A) 4th identical call
    const last = recs.slice(-REPEAT_LIMIT);
    if (last.length === REPEAT_LIMIT && last.every((r) => r.key === last[0].key && r.out === last[0].out)) {
      return gate(
        "A/repeat",
        last[0].key.slice(0, 200),
        `LOOPGUARD [A/repeat]: your last ${REPEAT_LIMIT} "${last[0].key.split("::")[0]}" calls returned ` +
          `identical arguments AND identical output. Nothing new can come from re-running. ` +
          `Do not re-run. If comparing variants: ONE parameterized script, single run.${ESCALATE}`
      );
    }

    // C) repeating sequence A-B-C -> A-B-C, with cooldown to avoid block spirals:
    // after a block, the same pattern may repeat 2*period times freely; repeated
    // cycles escalate the guidance; per-signature cap avoids infinite block chains.
    const period = detectCycle(keys);
    if (period) {
      const sig = keys.slice(-2 * period).join("|");
      const cooldownUntil = cCooldown.get(sig) ?? 0;
      const total = cCounts.get(sig) ?? 0;
      if (total < 6 && seqNo >= cooldownUntil) {
        cCounts.set(sig, total + 1);
        cCooldown.set(sig, seqNo + 2 * period);
        const escalate =
          total >= 2
            ? ` This is the ${total + 1}th time this cycle repeats — STOP this direction now: ` +
              `write the ESCALATE note and finish the task with what you already have.`
            : "";
        return gate(
          "C/cycle",
          sig.slice(0, 200),
          `LOOPGUARD [C/cycle]: the last ${2 * period} successful tool calls form a repeating ` +
            `pattern of period ${period}. You are cycling, not progressing. ` +
            `Change layer: read docs, a new hypothesis, or ONE parameterized script ` +
            `instead of the cycle.${escalate}${ESCALATE}`
        );
      }
    }

    return undefined;
  });
}
