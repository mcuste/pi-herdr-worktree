import { normalize } from "node:path";
import { type CommandRunner, runChecked } from "./process.js";

export interface GitWorktreeEntry {
  readonly path: string;
  readonly branch: string | null;
  readonly bare: boolean;
}

function comparablePath(value: string): string {
  return normalize(value).replace(/\/+$/u, "");
}

/**
 * Reads the worktrees Git itself knows about. Herdr reports what it did; this is the
 * independent check that the repository really changed the same way.
 */
export async function readGitWorktrees(
  runner: CommandRunner,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<readonly GitWorktreeEntry[]> {
  const result = await runChecked(
    runner,
    "git",
    ["worktree", "list", "--porcelain"],
    { cwd, signal },
    "Unable to list the Git worktrees",
  );

  const entries: GitWorktreeEntry[] = [];
  let path: string | undefined;
  let branch: string | null = null;
  let bare = false;

  const flush = () => {
    if (path) {
      entries.push({ path: comparablePath(path), branch, bare });
    }
    path = undefined;
    branch = null;
    bare = false;
  };

  for (const line of result.stdout.split(/\r?\n/u)) {
    if (line.startsWith("worktree ")) {
      flush();
      path = line.slice("worktree ".length);
    } else if (line === "bare") {
      bare = true;
    } else if (line.startsWith("branch refs/heads/")) {
      branch = line.slice("branch refs/heads/".length);
    }
  }
  flush();
  return entries;
}

export function findGitWorktree(
  entries: readonly GitWorktreeEntry[],
  path: string,
): GitWorktreeEntry | undefined {
  const wanted = comparablePath(path);
  return entries.find((entry) => entry.path === wanted);
}
