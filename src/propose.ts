import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseDocument } from "yaml";
import { buildContext } from "./context.ts";
import { ProposalError, type Proposer, type Usage } from "./proposer.ts";
import type { GapItem, RulesReport, Tether, TetherRule } from "./tether.ts";
import { EditError, Workspace } from "./workspace.ts";

/**
 * accepted: tether saw the clean clone pass and the mutant fail: proof the verifier works.
 * possible-gap: the model insists its change breaks the rule, but the verifier passed it.
 * failed: no proposal was judged a violation within the attempts.
 * skipped: nothing to do, or not supported yet.
 * error: the setup failed (clean clone, verifier unavailable, API), not the proposal.
 */
export type Outcome = "accepted" | "possible-gap" | "failed" | "skipped" | "error";

export interface Attempt {
  summary: string;
  /** What happened to it: why it was not accepted, or "violation". */
  result: string;
  detail: string;
}

export interface RuleResult {
  rule: string;
  title: string;
  outcome: Outcome;
  detail: string;
  attempts: Attempt[];
  summary?: string;
  patch?: string;
  /** Where the patch was written, relative to the context root. */
  written?: string;
  usage?: Usage;
}

export interface ProposeOptions {
  /** Rules named on the command line are worked on even if already proven. */
  forced: string[];
  attempts: number;
  write: boolean;
  budgetChars: number;
  onProgress?: (line: string) => void;
}

export async function propose(tether: Tether, report: RulesReport, proposer: Proposer, options: ProposeOptions): Promise<RuleResult[]> {
  const results: RuleResult[] = [];
  for (const rule of report.rules) {
    const skip = skipReason(rule, options.forced.includes(rule.id));
    if (skip) {
      results.push({ rule: rule.id, title: rule.title, outcome: "skipped", detail: skip, attempts: [] });
      continue;
    }
    options.onProgress?.(`${rule.id}: proposing`);
    results.push(await proposeForRule(tether, report, rule, proposer, options));
  }
  return results;
}

export function skipReason(rule: TetherRule, forced: boolean): string | undefined {
  if (rule.status !== "active") return `status ${rule.status}`;
  if (rule.verifier.kind === "manual") return "manual rule";
  if (rule.scope.length !== 1) return "mutants for rules over several repos are not supported yet";
  const proven = (rule.fixtures?.violating?.length ?? 0) + (rule.mutants?.length ?? 0) > 0;
  if (proven && !forced) return "already has a violating fixture or mutant (name it with --rule to add another)";
  return undefined;
}

async function proposeForRule(tether: Tether, report: RulesReport, rule: TetherRule, proposer: Proposer, options: ProposeOptions): Promise<RuleResult> {
  const base = { rule: rule.id, title: rule.title };
  const repo = rule.scope[0]!;
  const repoPath = report.repos[repo];
  if (!repoPath || !existsSync(repoPath)) return { ...base, outcome: "error", detail: `repo ${repo} is not checked out at ${repoPath}`, attempts: [] };

  // Before spending tokens: a verifier that cannot run here could never judge a proposal.
  const unavailable = (await tether.check(rule.id)).find((item) => item.outcome === "unavailable");
  if (unavailable) return { ...base, outcome: "error", detail: `the verifier is unavailable here (no tokens spent): ${unavailable.detail}`, attempts: [] };

  const workspace = new Workspace(repoPath);
  const scratch = mkdtempSync(join(tmpdir(), "splice-patch-"));
  const attempts: Attempt[] = [];
  let session: ReturnType<Proposer["start"]> | undefined;
  const finish = (outcome: Outcome, detail: string, extra: Partial<RuleResult> = {}): RuleResult => ({
    ...base,
    outcome,
    detail,
    attempts,
    usage: session?.usage(),
    ...extra,
  });
  try {
    session = proposer.start(rule, repo, buildContext(report.root, rule, workspace, options.budgetChars));
    let feedback: string | undefined;
    for (let n = 1; n <= options.attempts; n++) {
      const proposal = await session.propose(feedback);
      const note = (result: string, detail: string) => {
        attempts.push({ summary: proposal.summary, result, detail });
        options.onProgress?.(`${rule.id}: attempt ${n}: ${result}`);
      };

      let patch: string;
      try {
        patch = workspace.patch(proposal.edits);
      } catch (error) {
        if (!(error instanceof EditError)) throw error;
        note("edits did not apply", error.message);
        feedback = `Your edits could not be applied: ${error.message}. Copy old_text exactly from the file as shown, and make it unique.`;
        continue;
      }

      const patchFile = join(scratch, `attempt-${n}.patch`);
      writeFileSync(patchFile, patch);
      const verdict = await tether.judge(rule.id, patchFile);
      const baseline = verdict.cases.find((c) => c.kind === "baseline");
      const mutant = verdict.cases.find((c) => c.kind === "mutant");
      if (verdict.verdict === "unavailable") return finish("error", `the verifier is unavailable here: ${caseDetail(verdict)}`);
      if (!baseline?.ok) return finish("error", `the clean clone does not pass, so no mutant can be judged: ${baseline?.detail ?? caseDetail(verdict)}`);
      if (!mutant) return finish("error", `tether judged no mutant: ${caseDetail(verdict)}`);

      if (mutant.outcome === "violation") {
        note("violation", mutant.detail);
        const written = options.write ? registerMutant(report.root, rule, patch) : undefined;
        return finish("accepted", "the verifier flags the mutant", { summary: proposal.summary, patch, written });
      }
      if ((mutant.outcome === "pass" || mutant.outcome === "vacuous") && proposal.summary.startsWith("POSSIBLE GAP:")) {
        note(`verifier ${mutant.outcome}, model insists`, mutant.detail);
        const written = options.write ? writeProposal(report.root, rule, "possible-gap", patch) : undefined;
        return finish("possible-gap", "the model says this change breaks the rule, but the verifier passes it: review by hand", {
          summary: proposal.summary,
          patch,
          written,
        });
      }
      note(`verifier ${mutant.outcome}`, mutant.detail);
      feedback =
        mutant.outcome === "error"
          ? `The patch did not apply in tether's clone, or the verifier crashed on it (a crash is not a violation):\n${mutant.detail}`
          : `The verifier reported "${mutant.outcome}" on your change, not a violation.${mutant.detail ? `\nIts output:\n${mutant.detail}` : ""}`;
    }
    return finish("failed", `no proposal was flagged within ${options.attempts} attempt(s)`);
  } catch (error) {
    if (error instanceof ProposalError) return finish("error", error.message);
    return finish("error", (error as Error).message);
  } finally {
    workspace.dispose();
    rmSync(scratch, { recursive: true, force: true });
  }
}

function caseDetail(item: GapItem): string {
  return item.cases.map((c) => `${c.kind} ${c.outcome}${c.detail ? `: ${c.detail}` : ""}`).join("; ") || item.verdict;
}

/** Writes the patch under mutants/<rule>/ and lists it in the rule's frontmatter. */
export function registerMutant(root: string, rule: TetherRule, patch: string): string {
  const rel = writeProposal(root, rule, "splice", patch);
  const file = resolve(root, rule.file);
  const text = readFileSync(file, "utf8");
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text);
  if (!match) throw new Error(`${rule.file} has no frontmatter`);
  const doc = parseDocument(match[1]!);
  if (doc.has("mutants")) doc.addIn(["mutants"], rel);
  else doc.set("mutants", doc.createNode([rel], { flow: true }));
  writeFileSync(file, `---\n${String(doc)}---\n${text.slice(match[0].length)}`);
  return rel;
}

function writeProposal(root: string, rule: TetherRule, prefix: string, patch: string): string {
  const dir = `mutants/${rule.id.toLowerCase()}`;
  mkdirSync(resolve(root, dir), { recursive: true });
  let n = 1;
  while (existsSync(resolve(root, dir, `${prefix}-${n}.patch`))) n++;
  const rel = `${dir}/${prefix}-${n}.patch`;
  writeFileSync(resolve(root, rel), patch);
  return rel;
}
