import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { RuleContext } from "./context.ts";
import type { TetherRule } from "./tether.ts";
import type { Edit } from "./workspace.ts";

export const proposalSchema = z.object({
  summary: z.string().describe("One line: what the change breaks, in the words of the rule."),
  edits: z
    .array(
      z.object({
        path: z.string().describe("Path relative to the repo root."),
        old_text: z.string().describe("Exact text to replace, occurring once in the file. Empty string to create a new file."),
        new_text: z.string(),
      }),
    )
    .describe("The smallest set of edits that violates the rule."),
});

export type Proposal = z.infer<typeof proposalSchema>;

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** One conversation per rule: the first call proposes, later calls get tether's verdict back. */
export interface Session {
  propose(feedback?: string): Promise<Proposal>;
  usage(): Usage;
}

export interface Proposer {
  start(rule: TetherRule, repo: string, context: RuleContext): Session;
}

export class ProposalError extends Error {}

const SYSTEM = `You write mutants for verifier rules. A context repo holds rules that engineering teams agreed on; each rule names a deterministic verifier (a script, a semgrep config, a measured count) that checks a code repo. A mutant is a small, realistic change to the code repo that breaks the rule, used to prove the verifier catches what the rule says.

Given a rule, its verifier and the relevant code, propose one mutant:
- Make the kind of change a developer could plausibly make by mistake or under time pressure, in real code paths. Prefer the violation the rule exists to prevent over an exotic one.
- Keep it small: usually one to three edits.
- Break the rule, not the build: the code must still parse, and the change must not just delete the files the verifier reads. The verifier has to run and report a violation; a crash counts as a failure.
- Do not edit the verifier, the rule, tests, fixtures or configuration that exists only to satisfy the verifier.
- Each edit replaces old_text, copied exactly from the file shown and occurring once in it, with new_text. To add a file, give an empty old_text and the whole file as new_text.

A separate tool applies your edits to a fresh clone and runs the verifier on it, and you get its verdict. When it says the verifier passed, either your change does not really break the rule, or the verifier has a gap: if you are sure the change breaks the rule as written, say so in the summary, starting with "POSSIBLE GAP:", and keep the same change; otherwise try a different change.`;

export interface ClaudeOptions {
  model: string;
  effort: "low" | "medium" | "high" | "xhigh" | "max";
  client?: Anthropic;
}

export class ClaudeProposer implements Proposer {
  private readonly client: Anthropic;
  private readonly options: ClaudeOptions;

  constructor(options: ClaudeOptions) {
    this.options = options;
    this.client = options.client ?? new Anthropic();
  }

  start(rule: TetherRule, repo: string, context: RuleContext): Session {
    const messages: Anthropic.Beta.BetaMessageParam[] = [{ role: "user", content: firstMessage(rule, repo, context) }];
    const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return {
      usage: () => ({ ...usage }),
      propose: async (feedback?: string) => {
        if (feedback) messages.push({ role: "user", content: feedback });
        const response = await this.client.beta.messages.parse({
          model: this.options.model,
          max_tokens: 16000,
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
          thinking: { type: "adaptive" },
          // Retries resend the same rule and code: caching makes them cheap.
          cache_control: { type: "ephemeral" },
          system: SYSTEM,
          messages,
          output_config: { effort: this.options.effort, format: betaZodOutputFormat(proposalSchema) },
        });
        usage.input += response.usage.input_tokens;
        usage.output += response.usage.output_tokens;
        usage.cacheRead += response.usage.cache_read_input_tokens ?? 0;
        usage.cacheWrite += response.usage.cache_creation_input_tokens ?? 0;
        // Append the whole reply, thinking included, so later turns keep the reasoning.
        messages.push({ role: "assistant", content: response.content });
        if (response.stop_reason === "refusal") {
          const details = response.stop_details;
          const category = details?.type === "refusal" ? details.category : undefined;
          throw new ProposalError(`the model declined (${category ?? "no category"})`);
        }
        if (response.stop_reason === "max_tokens") throw new ProposalError("the reply hit max_tokens before the proposal was complete");
        if (!response.parsed_output) throw new ProposalError("the reply did not match the proposal schema");
        return response.parsed_output;
      },
    };
  }
}

export function firstMessage(rule: TetherRule, repo: string, context: RuleContext): string {
  const block = (tag: string, attrs: string, text: string) => `<${tag} ${attrs}>\n${text}\n</${tag}>`;
  const parts = [
    block("rule", `id="${rule.id}" file="${rule.file}"`, context.ruleText),
    ...Object.entries(context.verifierFiles).map(([path, text]) => block("verifier_source", `path="${path}"`, text)),
    `<verifier_config>\n${JSON.stringify(rule.verifier, null, 2)}\n</verifier_config>`,
    `<repo name="${repo}">`,
    ...Object.entries(context.repoFiles).map(([path, text]) => block("file", `path="${path}"`, text)),
    context.omitted.length ? `<omitted reason="size budget">\n${context.omitted.join("\n")}\n</omitted>` : "",
    `<tree>\n${context.tree.join("\n")}\n</tree>`,
    `</repo>`,
    `Propose one mutant of the ${repo} repo that breaks ${rule.id}, so its verifier reports a violation.`,
  ];
  return parts.filter(Boolean).join("\n\n");
}

export type { Edit };
