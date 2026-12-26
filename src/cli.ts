#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { propose, type RuleResult } from "./propose.ts";
import { summarize, totalTokens } from "./summary.ts";
import { ClaudeProposer, type ClaudeOptions, type Proposer } from "./proposer.ts";
import { Tether, TetherError } from "./tether.ts";

const VERSION = "0.1.0";
const EXIT = { ok: 0, findings: 1, usage: 2, error: 3 } as const;
const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const HELP = `splice ${VERSION}: propose mutants for tether rules; tether judges each one

Usage: splice propose [options]

For each active rule with no violating fixture or mutant, Claude proposes a small change to the
repo that breaks the rule. splice applies it in a scratch clone, and tether checks that a clean
clone passes and the changed one is flagged. Rejected proposals go back to Claude with tether's
verdict, up to --attempts times. Nothing in your repos changes; the context repo changes only
with --write.

The rule, its verifier sources and the repo files the rule watches are sent to the Claude API.

Options:
  --rule <id>             Only this rule, even if already proven (repeatable)
  --attempts <n>          Proposals per rule (default 3)
  --write                 Save accepted mutants under mutants/<rule>/ and list them in the rule
  --config <file>         tether.config.yaml (passed to tether)
  --repo-path <name=dir>  Where a repo is checked out (passed to tether, repeatable)
  --tether <command>      How to run tether (default: $TETHER, else "tether")
  --model <id>            Claude model (default claude-opus-5-5)
  --effort <level>        low, medium, high, xhigh or max (default high)
  --budget-chars <n>      Repo text sent per rule (default 200000, about 50k tokens)
  --json                  Machine-readable output
  -h, --help              Show this help
  -v, --version           Show the version`;

export async function main(argv: string[], makeProposer: (o: ClaudeOptions) => Proposer = (o) => new ClaudeProposer(o)): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        rule: { type: "string", multiple: true },
        attempts: { type: "string", default: "3" },
        write: { type: "boolean", default: false },
        config: { type: "string" },
        "repo-path": { type: "string", multiple: true },
        tether: { type: "string" },
        model: { type: "string", default: "claude-opus-5-5" },
        effort: { type: "string", default: "high" },
        "budget-chars": { type: "string", default: "200000" },
        json: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${HELP}`);
    return EXIT.usage;
  }
  const { values, positionals } = parsed;
  if (values.version) {
    console.log(VERSION);
    return EXIT.ok;
  }
  if (values.help || positionals[0] !== "propose") {
    console.log(HELP);
    return values.help ? EXIT.ok : EXIT.usage;
  }
  const attempts = Number(values.attempts);
  const budgetChars = Number(values["budget-chars"]);
  const effort = values.effort as ClaudeOptions["effort"];
  if (!Number.isInteger(attempts) || attempts < 1 || !Number.isInteger(budgetChars) || budgetChars < 1 || !EFFORTS.includes(effort)) {
    console.error(`splice: --attempts and --budget-chars take positive integers; --effort one of ${EFFORTS.join(", ")}`);
    return EXIT.usage;
  }

  const tether = new Tether({
    command: values.tether ?? process.env.TETHER,
    cwd: process.cwd(),
    config: values.config,
    repoPaths: values["repo-path"],
  });
  let results: RuleResult[];
  try {
    const report = await tether.rules(values.rule ?? []);
    results = await propose(tether, report, makeProposer({ model: values.model, effort }), {
      forced: values.rule ?? [],
      attempts,
      write: values.write,
      budgetChars,
      onProgress: values.json ? undefined : (line) => console.error(`splice: ${line}`),
    });
  } catch (error) {
    if (error instanceof TetherError) {
      console.error(`splice: ${error.message}`);
      return EXIT.usage;
    }
    throw error;
  }

  if (values.json) console.log(JSON.stringify({ schemaVersion: 1, results, summary: summarize(results) }, null, 2));
  else console.log(render(results, values.write));
  if (results.some((r) => r.outcome === "error")) return EXIT.error;
  if (results.some((r) => r.outcome === "failed" || r.outcome === "possible-gap")) return EXIT.findings;
  return EXIT.ok;
}

export function render(results: RuleResult[], write: boolean): string {
  const lines: string[] = [];
  for (const r of results) {
    if (r.outcome === "skipped") continue;
    lines.push(`${r.outcome.padEnd(12)} ${r.rule} ${r.title}`);
    if (r.summary) lines.push(`             ${r.summary}`);
    if (r.outcome !== "accepted") lines.push(`             ${r.detail}`);
    for (const [i, a] of r.attempts.entries()) lines.push(`             attempt ${i + 1}: ${a.result} (${a.summary})`);
    if (r.written) lines.push(`             written: ${r.written}`);
    else if (r.patch) lines.push(r.patch.replace(/^/gm, "             | ").trimEnd());
  }
  const skipped = results.filter((r) => r.outcome === "skipped");
  const byReason = new Map<string, RuleResult[]>();
  for (const r of skipped) byReason.set(r.detail, [...(byReason.get(r.detail) ?? []), r]);
  if (skipped.length) lines.push("");
  for (const [reason, rs] of byReason) lines.push(`skipped ${rs.map((r) => r.rule).join(", ")}: ${reason}`);
  if (results.some((r) => r.usage)) {
    const { proposals, accepted, possibleGaps, rejected, usage, tokensPerAccepted } = summarize(results);
    const rejections = Object.values(rejected).reduce((a, b) => a + b, 0);
    const reasons = Object.entries(rejected).map(([reason, n]) => `${n} ${reason}`);
    lines.push("", `proposals: ${proposals} judged, ${accepted} accepted, ${possibleGaps} possible gap(s), ${rejections} rejected${reasons.length ? ` (${reasons.join(", ")})` : ""}`);
    lines.push(`tokens: ${usage.input} input, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write, ${usage.output} output`);
    lines.push(`tokens per accepted mutant: ${tokensPerAccepted === null ? `none accepted (${totalTokens(usage)} spent)` : `${tokensPerAccepted}, rejected proposals and failed rules included`}`);
  }
  if (!write && results.some((r) => r.outcome === "accepted")) lines.push("run with --write to save the accepted mutants in the context repo");
  return lines.join("\n") || "nothing to propose";
}

// Run only as the entry point (tests import main). import.meta.main needs Node 24.2+.
const entry = process.argv[1] ? realpathSync(process.argv[1]) : "";
if (entry === realpathSync(fileURLToPath(import.meta.url))) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error) => {
      console.error(error);
      process.exitCode = EXIT.usage;
    },
  );
}
