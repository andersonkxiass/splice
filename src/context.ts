import { existsSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";
import type { TetherRule } from "./tether.ts";
import type { Workspace } from "./workspace.ts";

export interface RuleContext {
  /** The rule document as written, frontmatter included. */
  ruleText: string;
  /** Verifier sources found in the context repo, by path relative to its root. */
  verifierFiles: Record<string, string>;
  /** Repo files the rule watches, by path, within the size budget. */
  repoFiles: Record<string, string>;
  /** Watched files left out to stay within the budget. */
  omitted: string[];
  /** Every tracked path, for orientation (capped). */
  tree: string[];
}

const MAX_FILE_CHARS = 60_000;
const MAX_TREE = 4000;
const SKIP = /(^|\/)(package-lock\.json|bun\.lockb?|yarn\.lock|pnpm-lock\.yaml)$|\.(png|jpe?g|gif|webp|ico|pdf|zip|gz|woff2?|ttf|mp4|mp3|wasm|lockb)$/i;

export function buildContext(root: string, rule: TetherRule, workspace: Workspace, budgetChars: number): RuleContext {
  const ruleText = readFileSync(resolve(root, rule.file), "utf8");
  const files = workspace.files();
  const relevant = selectFiles(rule, files);

  const repoFiles: Record<string, string> = {};
  const omitted: string[] = [];
  let used = 0;
  for (const path of relevant) {
    if (SKIP.test(path)) continue;
    let text: string;
    try {
      text = workspace.read(path);
    } catch {
      continue;
    }
    if (text.includes("\0") || text.length > MAX_FILE_CHARS || used + text.length > budgetChars) {
      omitted.push(path);
      continue;
    }
    repoFiles[path] = text;
    used += text.length;
  }
  return { ruleText, verifierFiles: verifierSources(root, rule), repoFiles, omitted, tree: files.slice(0, MAX_TREE) };
}

/** `watch` globs win; then the verifier's `paths` as prefixes; then the whole repo. */
export function selectFiles(rule: TetherRule, files: string[]): string[] {
  if (rule.watch?.length) {
    const patterns = rule.watch.map(globToRegExp);
    return files.filter((f) => patterns.some((p) => p.test(f)));
  }
  const paths = rule.verifier.paths;
  if (!paths || paths.some((p) => p === "." || p === "./")) return files;
  const prefixes = paths.map((p) => p.replace(/^\.\//, "").replace(/\/$/, ""));
  return files.filter((f) => prefixes.some((prefix) => f === prefix || f.startsWith(`${prefix}/`)));
}

/** Files of the context repo named in the verifier's command or config, such as a checker script. */
export function verifierSources(root: string, rule: TetherRule): Record<string, string> {
  const strings = [rule.verifier.run, rule.verifier.measure, rule.verifier.config].filter((s): s is string => typeof s === "string");
  const out: Record<string, string> = {};
  for (const token of strings.flatMap((s) => s.split(/[\s'"=]+/))) {
    if (!token || token.includes("{")) continue;
    const file = resolve(root, token);
    const rel = relative(root, file);
    if (rel.startsWith("..") || !existsSync(file) || !statSync(file).isFile()) continue;
    const text = readFileSync(file, "utf8");
    if (text.length <= MAX_FILE_CHARS) out[rel] = text;
  }
  return out;
}

/** Same glob dialect as tether: `**` crosses folders, `*` and `?` stay inside one. */
export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:.*/)?";
      } else source += ".*";
    } else if (c === "*") source += "[^/]*";
    else if (c === "?") source += "[^/]";
    else source += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}
