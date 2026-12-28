# splice

> **Preview.** Early and changing: the config, rule format and CLI may break between 0.x versions.
> Feedback and issues are welcome.
> splice calls the Claude API: a run sends the rule and the files it reads to Anthropic, and costs tokens.

Proposes mutants for [tether](https://github.com/andersonkxiass/tether) rules with Claude, and
keeps only the ones tether proves.

tether ties the rules in a context repo to deterministic verifiers, and `tether gaps` proves each
verifier against fixtures and mutants. A rule with neither is *untested*: nothing shows its
verifier catches anything. splice fills that gap. The model proposes; tether judges.

```
splice propose            # every untested rule
splice propose --rule X   # one rule, even if it already has mutants
splice propose --write    # save what tether accepted
```

## How it works

For each active rule with no violating fixture or mutant:

1. `tether check --rule X` runs first. If the verifier cannot run here (a missing tool or
   service), splice stops before spending any tokens.
2. Claude gets the rule document, the verifier's source files from the context repo, and the
   repo files the rule `watch`es, read from a scratch clone at HEAD. It answers with
   structured edits: replace this exact text in this file. It does not write a diff.
3. splice applies the edits in the scratch clone and turns them into a patch with `git diff`.
4. `tether gaps --rule X --mutant <patch>` judges the patch. A clean clone must pass, and the
   patched clone must be reported as a violation.
5. If the patch is rejected, the reason goes back to Claude in the same conversation, up to
   `--attempts` times. The reason can be: the edits did not apply, the verifier passed, or the
   verifier crashed.

Results:

| outcome | meaning |
| --- | --- |
| `accepted` | tether flagged the mutant; with `--write` it is saved as `mutants/<rule>/splice-N.patch` and listed in the rule's frontmatter |
| `possible-gap` | the model insists its change breaks the rule, but the verifier passes it: review it, it may be a verifier bug (saved as `possible-gap-N.patch`, not listed) |
| `failed` | no proposal was flagged within the attempts |
| `error` | the setup failed (clean clone, unavailable verifier, API), not the proposal |
| `skipped` | proven already, manual, inactive, or over several repos (not supported yet) |

Your repos are never changed. The context repo changes only with `--write`, and `tether gaps`
proves every saved mutant again on each run, as with any other mutant. Review the
diff before committing: a mutant that tether accepts is a real violation, but it may not be the
most useful one.

Exit codes: 0 all accepted or skipped, 1 something failed or is a possible gap, 2 usage, 3 error.

## Setup

Node 22.18 or later. splice runs tether, so install both:

```sh
npm install -g @andersonk/tether @andersonk/splice     # the commands are `tether` and `splice`
```

If tether is not on the `PATH`, name it with `--tether "<command>"` or `$TETHER`.

splice calls the Claude API (`claude-opus-5-5` by default, adaptive thinking, effort `high`)
with the server-side refusal fallback on. Credentials come from the environment:

```
ant auth login   # or set ANTHROPIC_API_KEY
```

**What leaves your machine:** for each rule, the rule document, its verifier sources and up to
`--budget-chars` (200 000 by default) of the repo files the rule watches. These are sent to the
Claude API. Run it only on code you may send there.

Cost: one request per attempt. Retries reuse the cached rule and code. The run ends with the token
totals, the tokens spent per accepted mutant (rejected proposals and failed rules included) and how
many proposals were rejected, by reason; `--json` has the same in `summary`. Token kinds are priced
differently, so use the split, not the sum, to work out money.

## License

MIT

## Related

- [tether](https://github.com/andersonkxiass/tether): rules tied to deterministic verifiers, proven by fixtures and mutants.
- splice (this repo): proposes mutants for untested rules with Claude; tether judges each one.
- [docket](https://github.com/andersonkxiass/docket): keeps issue-tracker tickets in step with tether findings.
