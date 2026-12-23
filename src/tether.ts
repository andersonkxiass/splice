import { spawn } from "node:child_process";

/** The tether --json shape splice was written against. */
export const TETHER_SCHEMA = 1;

export interface TetherRule {
  id: string;
  title: string;
  status: string;
  scope: string[];
  /** Path of the rule document, relative to the context root. */
  file: string;
  body: string;
  watch?: string[];
  verifier: { kind: string; run?: string; measure?: string; config?: string; paths?: string[]; [key: string]: unknown };
  fixtures?: { violating?: string[]; conforming?: string[] };
  mutants?: string[];
}

export interface RulesReport {
  root: string;
  repos: Record<string, string>;
  rules: TetherRule[];
}

export interface GapCase {
  kind: "fixture" | "baseline" | "mutant";
  expect: "violation" | "pass";
  source: string;
  repo?: string;
  outcome: string;
  ok: boolean;
  detail: string;
}

export interface GapItem {
  rule: string;
  verdict: string;
  cases: GapCase[];
}

export class TetherError extends Error {}

/**
 * Talks to tether only through its CLI and --json output, so splice works with any tether
 * build that speaks the same schemaVersion.
 */
export class Tether {
  readonly command: string[];
  readonly cwd: string;
  readonly baseArgs: string[];

  constructor(options: { command?: string; cwd: string; config?: string; repoPaths?: string[] }) {
    this.command = (options.command ?? "tether").split(" ").filter(Boolean);
    this.cwd = options.cwd;
    this.baseArgs = [
      ...(options.config ? ["--config", options.config] : []),
      ...(options.repoPaths ?? []).flatMap((p) => ["--repo-path", p]),
    ];
  }

  async rules(ruleIds: string[] = []): Promise<RulesReport> {
    const { data } = await this.json(["rules", ...ruleIds.flatMap((id) => ["--rule", id])], [0]);
    return data as unknown as RulesReport;
  }

  /** Outcomes of the rule's verifier on the checked-out repos, by repo. */
  async check(ruleId: string): Promise<Array<{ repo: string; outcome: string; detail: string }>> {
    // check exits 1 on a violation and 3 when a verifier could not run: both are answers.
    const { data } = await this.json(["check", "--rule", ruleId], [0, 1, 3]);
    return (data as { items: Array<{ repo: string; outcome: string; detail: string }> }).items;
  }

  /** Judges one candidate patch for one rule: a clean clone must pass and the patched one fail. */
  async judge(ruleId: string, patchFile: string): Promise<GapItem> {
    // gaps exits 1 on a gap and 3 when a verifier could not run: both are answers, not failures.
    const { data } = await this.json(["gaps", "--rule", ruleId, "--mutant", patchFile], [0, 1, 3]);
    const items = (data as { items: GapItem[] }).items;
    if (items.length !== 1) throw new TetherError(`tether gaps returned ${items.length} items for ${ruleId}`);
    return items[0]!;
  }

  private async json(args: string[], okCodes: number[]): Promise<{ data: Record<string, unknown> }> {
    const [bin, ...pre] = this.command;
    const full = [...pre, ...args, ...this.baseArgs, "--json"];
    const { code, stdout, stderr } = await run(bin!, full, this.cwd);
    if (code === null || !okCodes.includes(code)) {
      throw new TetherError(`tether ${args[0]} exited ${code}: ${stderr.trim() || stdout.trim()}`);
    }
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(stdout);
    } catch {
      throw new TetherError(`tether ${args[0]} did not print JSON: ${stdout.slice(0, 200)}`);
    }
    if (data.schemaVersion !== TETHER_SCHEMA) {
      throw new TetherError(`tether speaks schemaVersion ${String(data.schemaVersion)}; splice needs ${TETHER_SCHEMA}`);
    }
    return { data };
  }
}

function run(bin: string, args: string[], cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(bin, args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => reject(new TetherError(`cannot run ${bin}: ${error.message}`)));
    child.on("close", (code) => resolvePromise({ code, stdout: Buffer.concat(out).toString(), stderr: Buffer.concat(err).toString() }));
  });
}
