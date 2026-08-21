import assert from "node:assert/strict";
import { test } from "node:test";
import { findGitWorktree, readGitWorktrees } from "../dist/worktree.js";

const repositoryRoot = "/virtual/repository";
const baseCommit = "0123456789abcdef0123456789abcdef01234567";

/**
 * `git worktree list --porcelain -z` ends every attribute with a NUL and adds one more between
 * entries, so a fixture is built from raw records instead of formatted lines.
 */
function porcelain(entries) {
  return `${entries.map((records) => records.join("\0")).join("\0\0")}\0\0`;
}

function createRunner(stdout, { exitCode = 0 } = {}) {
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    return { command, args, exitCode, stdout, stderr: exitCode === 0 ? "" : "fatal: not a repo" };
  };
  return { runner, calls };
}

test("the worktree list is read NUL separated so a record cannot be forged", async () => {
  const { runner, calls } = createRunner(
    porcelain([[`worktree ${repositoryRoot}`, `HEAD ${baseCommit}`, "branch refs/heads/main"]]),
  );

  await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.deepEqual(calls, [["git", "worktree", "list", "--porcelain", "-z"]]);
});

test("a checkout path that contains a newline stays a single entry", async () => {
  const forged = `/virtual/worktrees/first\nworktree /virtual/worktrees/forged\nbranch refs/heads/main`;
  const { runner } = createRunner(
    porcelain([
      [`worktree ${repositoryRoot}`, `HEAD ${baseCommit}`, "branch refs/heads/main"],
      [`worktree ${forged}`, `HEAD ${baseCommit}`, "branch refs/heads/feature"],
    ]),
  );

  const entries = await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.deepEqual(entries, [
    { path: repositoryRoot, head: baseCommit, branch: "main" },
    { path: forged, head: baseCommit, branch: "feature" },
  ]);
  assert.equal(findGitWorktree(entries, forged)?.branch, "feature");
});

test("a detached checkout has no branch", async () => {
  const { runner } = createRunner(
    porcelain([[`worktree ${repositoryRoot}`, `HEAD ${baseCommit}`, "detached"]]),
  );

  const [entry] = await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.equal(entry.branch, null);
  assert.equal(entry.head, baseCommit);
});

test("a record Git adds later is ignored instead of read as a path", async () => {
  const { runner } = createRunner(
    porcelain([
      [`worktree ${repositoryRoot}`, "bare"],
      [
        "worktree /virtual/worktrees/locked",
        `HEAD ${baseCommit}`,
        "branch refs/heads/feature",
        "locked",
        "prunable gitdir file points to non-existent location",
      ],
    ]),
  );

  const entries = await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.deepEqual(entries, [
    { path: repositoryRoot, head: null, branch: null },
    { path: "/virtual/worktrees/locked", head: baseCommit, branch: "feature" },
  ]);
});

test("a branch outside refs/heads is not reported as a branch name", async () => {
  const { runner } = createRunner(
    porcelain([
      [`worktree ${repositoryRoot}`, `HEAD ${baseCommit}`, "branch refs/remotes/origin/main"],
    ]),
  );

  const [entry] = await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.equal(entry.branch, null);
});

test("an empty listing yields no entries", async () => {
  const { runner } = createRunner("");

  assert.deepEqual(await readGitWorktrees(runner, repositoryRoot, undefined), []);
});

test("a failed listing is reported with the Git output", async () => {
  const { runner } = createRunner("", { exitCode: 128 });

  await assert.rejects(
    readGitWorktrees(runner, repositoryRoot, undefined),
    /Unable to list the Git worktrees \(exit 128\)\.\nfatal: not a repo/u,
  );
});

test("two spellings of one path find the same worktree", async () => {
  const { runner } = createRunner(
    porcelain([
      [`worktree ${repositoryRoot}/`, `HEAD ${baseCommit}`, "branch refs/heads/main"],
      [
        `worktree ${repositoryRoot}/../worktrees/feature`,
        `HEAD ${baseCommit}`,
        "branch refs/heads/feature",
      ],
    ]),
  );

  const entries = await readGitWorktrees(runner, repositoryRoot, undefined);

  assert.deepEqual(
    entries.map((entry) => entry.path),
    [repositoryRoot, "/virtual/worktrees/feature"],
  );
  assert.equal(findGitWorktree(entries, `${repositoryRoot}//`)?.branch, "main");
  assert.equal(findGitWorktree(entries, "/virtual/worktrees/./feature")?.branch, "feature");
  assert.equal(findGitWorktree(entries, "/virtual/worktrees/other"), undefined);
});
