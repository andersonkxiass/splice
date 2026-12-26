import type { RuleResult } from "./propose.ts";
import type { Usage } from "./proposer.ts";

export interface Summary {
  /** Proposals that got a verdict. One lost to a setup error (a clean clone that fails) is not counted. */
  proposals: number;
  accepted: number;
  possibleGaps: number;
  /** Rejected proposals by reason, as in each attempt's `result`. */
  rejected: Record<string, number>;
  /** Everything spent, on rules that ended in an error too. */
  usage: Usage;
  /** All tokens spent divided by accepted mutants; null when none was accepted. */
  tokensPerAccepted: number | null;
}

/** What the run cost, and how often tether turned a proposal down. */
export function summarize(results: RuleResult[]): Summary {
  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const rejected: Record<string, number> = {};
  let proposals = 0;
  for (const result of results) {
    for (const key of Object.keys(usage) as (keyof Usage)[]) usage[key] += result.usage?.[key] ?? 0;
    proposals += result.attempts.length;
    // The last attempt of these two outcomes is the one that was kept, not a rejection.
    const kept = result.outcome === "accepted" || result.outcome === "possible-gap" ? 1 : 0;
    for (const attempt of result.attempts.slice(0, result.attempts.length - kept)) rejected[attempt.result] = (rejected[attempt.result] ?? 0) + 1;
  }
  const accepted = results.filter((r) => r.outcome === "accepted").length;
  return {
    proposals,
    accepted,
    possibleGaps: results.filter((r) => r.outcome === "possible-gap").length,
    rejected,
    usage,
    tokensPerAccepted: accepted > 0 ? Math.round(totalTokens(usage) / accepted) : null,
  };
}

/** Input, cache and output tokens added up. They are priced differently, so this measures volume, not money. */
export function totalTokens(usage: Usage): number {
  return usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}
