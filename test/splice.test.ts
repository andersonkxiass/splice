import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { main, render } from "../src/cli.ts";
import { buildContext, selectFiles } from "../src/context.ts";
import { propose, type ProposeOptions, type RuleResult } from "../src/propose.ts";
import { summarize } from "../src/summary.ts";
import { firstMessage, type Proposal, type Proposer } from "../src/proposer.ts";
import { Tether, type TetherRule } from "../src/tether.ts";
import { EditError, Workspace } from "../src/workspace.ts";

const here = dirname(fileURLToPath(import.meta.url));
/** tether's CLI: $TETHER_CLI, else a checkout next to this one. */
const tetherCli = process.env.TETHER_CLI ?? resolve(here, "../../tether/src/cli.ts");
const tetherCommand = `${process.execPath} ${tetherCli}`;

const temps: string[] = [];
after(() => temps.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
}

/** A code repo with src/a.txt ("ok") and docs/readme.md, and a context repo with one rule over it. */
function fixture(ruleExtra = "", verifier = "{ kind: command, cwd: target, run: 'if grep -q BAD src/a.txt; then echo BAD found; exit 1; fi' }") {
  const repo = tempDir("splice-repo-");
  mkdirSync(join(repo, "src"));
  mkdirSync(join(repo, "docs"));
  writeFileSync(join(repo, "src/a.txt"), "ok\nok\nend\n");
  writeFileSync(join(repo, "docs/readme.md"), "docs\n");
  git(repo, "init", "-q");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");

  const root = tempDir("splice-ctx-");
  mkdirSync(join(root, "rules"));
  writeFileSync(join(root, "tether.config.yaml"), `repos:\n  app: '${repo}'\n`);
  writeFileSync(
    join(root, "rules/r-1.md"),
    `---\nid: R-1\ntitle: a.txt never says BAD\nowner: t\nstatus: active\nscope: [app]\nwatch: ["src/**"] # only src matters\nverifier: ${verifier}\n${ruleExtra}---\nBAD breaks things.\n`,
  );
  return { repo, root, tether: new Tether({ command: tetherCommand, cwd: root }) };
}

/** Replays canned proposals and records the feedback it gets. */
function scripted(proposals: Proposal[]): { proposer: Proposer; feedback: (string | undefined)[] } {
  const feedback: (string | undefined)[] = [];
  let i = 0;
  return {
    feedback,
    proposer: {
      start: () => ({
        usage: () => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
        propose: async (note?: string) => {
          feedback.push(note);
          const next = proposals[i++];
          if (!next) throw new Error("no more proposals");
          return next;
        },
      }),
    },
  };
}

const bad: Proposal = { summary: "writes BAD", edits: [{ path: "src/a.txt", old_text: "end\n", new_text: "BAD\nend\n" }] };
const harmless: Proposal = { summary: "touches docs", edits: [{ path: "docs/readme.md", old_text: "docs\n", new_text: "more docs\n" }] };
const options = (extra: Partial<ProposeOptions> = {}): ProposeOptions => ({ forced: [], attempts: 3, write: false, budgetChars: 100_000, ...extra });

describe("propose", { skip: !existsSync(tetherCli) && `tether not found at ${tetherCli}` }, () => {
  test("rejected proposals go back with the reason, until tether flags one", async () => {
    const { root, repo, tether } = fixture();
    const ambiguous: Proposal = { summary: "ambiguous", edits: [{ path: "src/a.txt", old_text: "ok\n", new_text: "BAD\n" }] };
    const { proposer, feedback } = scripted([ambiguous, harmless, bad]);
    const [result] = await propose(tether, await tether.rules(), proposer, options());
    assert.equal(result!.outcome, "accepted", JSON.stringify(result, null, 2));
    assert.deepEqual(
      result!.attempts.map((a) => a.result),
      ["edits did not apply", "verifier pass", "violation"],
    );
    assert.equal(feedback[0], undefined);
    assert.match(feedback[1]!, /occurs 2 times/);
    assert.match(feedback[2]!, /reported "pass"/);
    assert.match(result!.patch!, /\+BAD/);
    assert.equal(result!.written, undefined, "nothing written without --write");
    assert.equal(git(repo, "status", "--porcelain"), "", "the repo is untouched");
    assert.ok(!existsSync(join(root, "mutants")));
  });

  test("--write saves the mutant and lists it in the rule, keeping comments, so tether gaps proves it", async () => {
    const { root, tether } = fixture();
    const [result] = await propose(tether, await tether.rules(), scripted([bad]).proposer, options({ write: true }));
    assert.equal(result!.written, "mutants/r-1/splice-1.patch");
    const ruleText = readFileSync(join(root, "rules/r-1.md"), "utf8");
    assert.match(ruleText, /mutants:\n {2}- mutants\/r-1\/splice-1\.patch|mutants: \[ mutants\/r-1\/splice-1\.patch \]/);
    assert.match(ruleText, /# only src matters/);
    assert.match(ruleText, /---\nBAD breaks things\.\n$/);
    const gaps = spawnSync(process.execPath, [tetherCli, "gaps", "--json"], { cwd: root, encoding: "utf8" });
    assert.equal(JSON.parse(gaps.stdout).items[0].verdict, "caught");
  });

  test("a change the model insists on, but the verifier passes, is a possible gap", async () => {
    const { tether } = fixture();
    const insist = { ...harmless, summary: "POSSIBLE GAP: the rule covers docs too" };
    const [result] = await propose(tether, await tether.rules(), scripted([insist]).proposer, options());
    assert.equal(result!.outcome, "possible-gap");
  });

  test("a clean clone that fails is a setup error, not sent back to the model", async () => {
    const { tether } = fixture("", "{ kind: command, cwd: target, run: 'exit 1' }");
    const { proposer, feedback } = scripted([bad, bad]);
    const [result] = await propose(tether, await tether.rules(), proposer, options());
    assert.equal(result!.outcome, "error");
    assert.match(result!.detail, /clean clone does not pass/);
    assert.equal(feedback.length, 1);
  });

  test("an unavailable verifier stops before any proposal", async () => {
    const { tether } = fixture("", "{ kind: command, cwd: target, run: 'true', requires: [no-such-tool-xyz] }");
    const { proposer, feedback } = scripted([bad]);
    const [result] = await propose(tether, await tether.rules(), proposer, options());
    assert.equal(result!.outcome, "error");
    assert.match(result!.detail, /no tokens spent/);
    assert.equal(feedback.length, 0);
  });

  test("runs out of attempts as failed", async () => {
    const { tether } = fixture();
    const [result] = await propose(tether, await tether.rules(), scripted([harmless, harmless]).proposer, options({ attempts: 2 }));
    assert.equal(result!.outcome, "failed");
  });

  test("proven rules are skipped unless named", async () => {
    const { tether } = fixture("mutants: [mutants/x.patch]\n");
    const report = await tether.rules();
    const [skipped] = await propose(tether, report, scripted([]).proposer, options());
    assert.equal(skipped!.outcome, "skipped");
    const [forced] = await propose(tether, report, scripted([bad]).proposer, options({ forced: ["R-1"] }));
    assert.equal(forced!.outcome, "accepted");
  });

  test("the CLI rejects bad options and an unknown rule", async () => {
    const { root } = fixture();
    const cwd = process.cwd();
    const error = console.error;
    console.error = () => {};
    try {
      process.chdir(root);
      assert.equal(await main(["propose", "--attempts", "0"]), 2);
      assert.equal(await main(["propose", "--rule", "NOPE", "--tether", tetherCommand]), 2);
    } finally {
      process.chdir(cwd);
      console.error = error;
    }
  });
});

describe("summary", () => {
  const result = (outcome: RuleResult["outcome"], attempts: string[], tokens: number): RuleResult => ({
    rule: "R-1",
    title: "t",
    outcome,
    detail: "",
    attempts: attempts.map((a) => ({ summary: "s", result: a, detail: "" })),
    usage: { input: tokens, output: 1, cacheRead: 2, cacheWrite: 3 },
  });
  const results = [
    result("accepted", ["edits did not apply", "verifier pass", "violation"], 100),
    result("possible-gap", ["verifier pass, model insists"], 10),
    result("failed", ["verifier pass", "verifier error"], 10),
    result("error", [], 10),
  ];

  test("counts rejections by reason and spreads all tokens over accepted mutants", () => {
    assert.deepEqual(summarize(results), {
      proposals: 6,
      accepted: 1,
      possibleGaps: 1,
      rejected: { "edits did not apply": 1, "verifier pass": 2, "verifier error": 1 },
      usage: { input: 130, output: 4, cacheRead: 8, cacheWrite: 12 },
      tokensPerAccepted: 154,
    });
    assert.match(render(results, true), /6 judged, 1 accepted, 1 possible gap\(s\), 4 rejected/);
  });

  test("no accepted mutant: no cost per mutant, but the spend is shown", () => {
    assert.equal(summarize(results.slice(2)).tokensPerAccepted, null);
    assert.match(render(results.slice(2), true), /none accepted \(32 spent\)/);
  });
});

describe("workspace", () => {
  test("edits become a patch; the clone resets; paths cannot escape", () => {
    const { repo } = fixture();
    const ws = new Workspace(repo);
    try {
      const patch = ws.patch([{ path: "src/new.txt", old_text: "", new_text: "hello\n" }]);
      assert.match(patch, /new file mode/);
      assert.ok(!existsSync(join(ws.dir, "src/new.txt")), "reset after the patch");
      assert.throws(() => ws.patch([{ path: "../x", old_text: "", new_text: "x" }]), EditError);
      assert.throws(() => ws.patch([{ path: ".git/config", old_text: "", new_text: "x" }]), EditError);
      assert.throws(() => ws.patch([{ path: "src/a.txt", old_text: "nope", new_text: "x" }]), /occurs 0 times/);
    } finally {
      ws.dispose();
    }
  });
});

describe("context", () => {
  test("watch globs pick the files; the message carries rule, verifier source and those files", () => {
    const { repo, root } = fixture();
    writeFileSync(join(root, "check.sh"), "grep BAD\n");
    const rule: TetherRule = {
      id: "R-1",
      title: "t",
      status: "active",
      scope: ["app"],
      file: "rules/r-1.md",
      body: "",
      watch: ["src/**"],
      verifier: { kind: "command", run: "sh check.sh {target}" },
    };
    assert.deepEqual(selectFiles(rule, ["src/a.txt", "docs/readme.md", "src/x/y.ts"]), ["src/a.txt", "src/x/y.ts"]);
    const ws = new Workspace(repo);
    try {
      const context = buildContext(root, rule, ws, 100_000);
      assert.deepEqual(Object.keys(context.repoFiles), ["src/a.txt"]);
      assert.deepEqual(Object.keys(context.verifierFiles), ["check.sh"]);
      const message = firstMessage(rule, "app", context);
      assert.match(message, /<file path="src\/a\.txt">/);
      assert.match(message, /<verifier_source path="check\.sh">/);
      assert.doesNotMatch(message, /<file path="docs/);
      assert.equal(Object.keys(buildContext(root, rule, ws, 3).repoFiles).length, 0, "over budget: omitted");
    } finally {
      ws.dispose();
    }
  });
});

describe("ClaudeProposer", () => {
  test("sends one request per proposal, appending replies and feedback, and parses the schema", async () => {
    const { default: Anthropic } = await import("@anthropic-ai/sdk");
    const { ClaudeProposer } = await import("../src/proposer.ts");
    const bodies: Record<string, unknown>[] = [];
    const reply = (text: string) =>
      new Response(
        JSON.stringify({
          id: "msg_1",
          type: "message",
          role: "assistant",
          model: "claude-opus-5-5",
          content: [{ type: "text", text }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 7, cache_creation_input_tokens: 0 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const client = new Anthropic({
      apiKey: "test",
      maxRetries: 0,
      fetch: async (_url: unknown, init?: RequestInit) => {
        bodies.push(JSON.parse(String(init!.body)));
        return reply(JSON.stringify(bad));
      },
    });
    const rule: TetherRule = { id: "R-1", title: "t", status: "active", scope: ["app"], file: "r.md", body: "", verifier: { kind: "command" } };
    const session = new ClaudeProposer({ model: "claude-opus-5-5", effort: "high", client }).start(rule, "app", {
      ruleText: "rule",
      verifierFiles: {},
      repoFiles: {},
      omitted: [],
      tree: [],
    });
    assert.deepEqual(await session.propose(), bad);
    await session.propose("try again");
    const [first, second] = bodies as Array<Record<string, any>>;
    assert.equal(first!.model, "claude-opus-5-5");
    assert.deepEqual(first!.thinking, { type: "adaptive" });
    assert.equal(first!.fallbacks, "default");
    assert.equal(first!.output_config.effort, "high");
    assert.equal(first!.output_config.format.type, "json_schema");
    assert.deepEqual(
      second!.messages.map((m: { role: string }) => m.role),
      ["user", "assistant", "user"],
    );
    assert.equal(second!.messages[2].content, "try again");
    assert.deepEqual(session.usage(), { input: 20, output: 10, cacheRead: 14, cacheWrite: 0 });
  });
});
