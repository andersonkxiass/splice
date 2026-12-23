import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";

export interface Edit {
  /** Path relative to the repo root. */
  path: string;
  /** Text to replace; it must occur exactly once. Empty creates a new file. */
  old_text: string;
  new_text: string;
}

export class EditError extends Error {}

/**
 * A scratch clone of a repo at HEAD. Proposals are applied here and turned into a patch with
 * git diff, so the model never has to write a diff by hand, and the user's checkout is never touched.
 */
export class Workspace {
  readonly dir: string;

  constructor(source: string) {
    this.dir = mkdtempSync(join(tmpdir(), "splice-"));
    git(["clone", "-q", "--local", "--no-hardlinks", source, this.dir], tmpdir());
  }

  /** Tracked files at HEAD. */
  files(): string[] {
    return git(["ls-files", "-z"], this.dir).split("\0").filter(Boolean);
  }

  read(path: string): string {
    return readFileSync(this.inside(path), "utf8");
  }

  /** Applies the edits and returns the resulting patch; the clone is reset either way. */
  patch(edits: Edit[]): string {
    try {
      if (edits.length === 0) throw new EditError("no edits");
      for (const edit of edits) this.apply(edit);
      git(["add", "-A", "-N"], this.dir);
      const diff = git(["diff"], this.dir);
      if (!diff.trim()) throw new EditError("the edits change nothing");
      return diff;
    } finally {
      git(["reset", "-q", "--hard"], this.dir);
      git(["clean", "-qfd"], this.dir);
    }
  }

  dispose(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  private apply(edit: Edit): void {
    const file = this.inside(edit.path);
    if (edit.old_text === "") {
      if (existsSync(file)) throw new EditError(`${edit.path} already exists; give old_text to change it`);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, edit.new_text);
      return;
    }
    if (!existsSync(file)) throw new EditError(`${edit.path} does not exist`);
    const text = readFileSync(file, "utf8");
    const count = text.split(edit.old_text).length - 1;
    if (count !== 1) throw new EditError(`old_text occurs ${count} times in ${edit.path}; it must occur exactly once`);
    writeFileSync(file, text.replace(edit.old_text, () => edit.new_text));
  }

  private inside(path: string): string {
    const file = resolve(this.dir, path);
    const rel = relative(this.dir, file);
    if (rel.startsWith("..") || rel === "" || rel.split(sep)[0] === ".git") throw new EditError(`path outside the repo: ${path}`);
    return file;
  }
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 256 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
