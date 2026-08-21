import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { registerHerdrWorktreeTools } from "../dist/tools.js";

const fixtureRoot = dirname(fileURLToPath(import.meta.url));
const SANDBOX_PREFIX = ".integration-";
const SCENARIO_TIMEOUT_MS = 120_000;

// An interrupted run leaves a whole Git repository and its worktrees behind, so clear stale
// sandboxes before starting instead of trusting the previous run's teardown.
for (const entry of await readdir(fixtureRoot)) {
  if (entry.startsWith(SANDBOX_PREFIX)) {
    await rm(join(fixtureRoot, entry), { recursive: true, force: true });
  }
}

/**
 * A stand-in `herdr` on PATH. Herdr's session layer needs a running server and a terminal,
 * which CI cannot provide, so the stub answers the socket API contract while doing the Git
 * work for real. That keeps the argument vocabulary, the JSON envelope, and every
 * postcondition check running against a real repository.
 */
const HERDR_STUB = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = process.env.HERDR_STUB_STATE;
const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) : { next: 1, workspaces: {} };

function save() {
  writeFileSync(statePath, JSON.stringify(state));
}

function fail(code, message) {
  process.stderr.write(JSON.stringify({ error: { code, message }, id: "stub" }));
  process.exit(1);
}

function succeed(result) {
  process.stdout.write(JSON.stringify({ id: "stub", result }));
  process.exit(0);
}

function option(name) {
  const index = args.indexOf(name);
  return index === -1 ? undefined : args[index + 1];
}

if (args[0] === "--version") {
  process.stdout.write("herdr " + (process.env.HERDR_STUB_VERSION ?? "0.8.2") + "\\n");
  process.exit(0);
}
if (args[0] !== "worktree") {
  process.stderr.write("unknown subcommand\\n");
  process.exit(2);
}

const git = (gitArgs, cwd) =>
  execFileSync("git", gitArgs, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

function repoRoot(cwd) {
  try {
    return git(["rev-parse", "--show-toplevel"], cwd).trim();
  } catch {
    fail("not_git_worktree", "Herdr worktree actions require a path inside a Git work tree");
  }
}

function info(root, path) {
  const porcelain = git(["worktree", "list", "--porcelain"], root).split("\\n\\n");
  for (const block of porcelain) {
    const lines = block.split("\\n").filter(Boolean);
    const entry = lines[0]?.slice("worktree ".length);
    if (entry !== path) {
      continue;
    }
    const branchLine = lines.find((line) => line.startsWith("branch refs/heads/"));
    return {
      path,
      label: root.split("/").pop(),
      branch: branchLine ? branchLine.slice("branch refs/heads/".length) : null,
      open_workspace_id: state.workspaces[path]?.id ?? null,
      is_bare: lines.includes("bare"),
      is_detached: !branchLine,
      is_prunable: lines.some((line) => line.startsWith("prunable")),
      is_linked_worktree: path !== root,
    };
  }
  return undefined;
}

function allPaths(root) {
  return git(["worktree", "list", "--porcelain"], root)
    .split("\\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length));
}

function claim(root, path) {
  if (!state.workspaces[path]) {
    state.workspaces[path] = { id: "w" + state.next++, root };
    save();
  }
  return state.workspaces[path].id;
}

function opened(type, root, path, extra) {
  const workspaceId = claim(root, path);
  succeed({
    type,
    workspace: { workspace_id: workspaceId, label: path.split("/").pop() },
    tab: { tab_id: workspaceId + ":t1" },
    root_pane: { pane_id: workspaceId + ":p1" },
    worktree: info(root, path),
    ...extra,
  });
}

const cwd = option("--cwd") ?? process.cwd();

if (args[1] === "list") {
  const root = repoRoot(cwd);
  claim(root, root);
  succeed({
    type: "worktree_list",
    source: {
      repo_key: root + "/.git",
      repo_name: root.split("/").pop(),
      repo_root: root,
      source_checkout_path: root,
      source_workspace_id: state.workspaces[root].id,
    },
    worktrees: allPaths(root).map((path) => info(root, path)),
  });
}

if (args[1] === "create") {
  const root = repoRoot(cwd);
  const branch = option("--branch");
  const base = option("--base");
  const path = option("--path") ?? process.env.HERDR_STUB_WORKTREE_HOME + "/" + branch;
  try {
    git(["worktree", "add", "-b", branch, path, ...(base ? [base] : [])], root);
  } catch (error) {
    fail("worktree_create_failed", String(error.stderr ?? error.message).trim());
  }
  opened("worktree_created", root, path, {});
}

if (args[1] === "open") {
  const root = repoRoot(cwd);
  const branch = option("--branch");
  const wanted = option("--path") ?? allPaths(root).find((path) => info(root, path)?.branch === branch);
  if (!wanted || !info(root, wanted)) {
    fail("worktree_not_found", "no worktree matches the request");
  }
  const alreadyOpen = Boolean(state.workspaces[wanted]);
  opened("worktree_opened", root, wanted, { already_open: alreadyOpen });
}

if (args[1] === "remove") {
  const workspaceId = option("--workspace");
  const path = Object.keys(state.workspaces).find((key) => state.workspaces[key].id === workspaceId);
  if (!path) {
    fail("workspace_not_found", "workspace " + workspaceId + " not found");
  }
  const forced = args.includes("--force");
  try {
    git(["worktree", "remove", ...(forced ? ["--force"] : []), path], state.workspaces[path].root);
  } catch (error) {
    fail("worktree_remove_failed", String(error.stderr ?? error.message).trim());
  }
  delete state.workspaces[path];
  save();
  succeed({ type: "worktree_removed", workspace_id: workspaceId, path, forced });
}

process.stderr.write("unknown worktree action\\n");
process.exit(2);
`;

function run(command, args, cwd) {
  return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
    .toString()
    .trim();
}

function registerInvoker(sandbox, confirm = async () => true) {
  const tools = new Map();
  registerHerdrWorktreeTools({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
  });
  const tool = tools.get("herdr_worktree");
  const context = { cwd: sandbox, ui: { confirm } };
  let callId = 0;
  return (parameters) =>
    tool.execute(`herdr-${++callId}`, parameters, undefined, undefined, context);
}

async function createSandbox(t, { confirm } = {}) {
  const sandbox = await mkdtemp(join(fixtureRoot, SANDBOX_PREFIX));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const repository = join(sandbox, "repository");
  const worktreeHome = join(sandbox, "worktrees");
  const binDirectory = join(sandbox, "bin");
  await mkdir(repository);
  await mkdir(worktreeHome);
  await mkdir(binDirectory);
  await writeFile(join(binDirectory, "herdr"), HERDR_STUB);
  await chmod(join(binDirectory, "herdr"), 0o755);

  run("git", ["init", "--initial-branch=main"], repository);
  run("git", ["config", "user.name", "Pi Herdr Worktree Test"], repository);
  run("git", ["config", "user.email", "pi-herdr-worktree@example.invalid"], repository);
  await writeFile(join(repository, "base.txt"), "base\n");
  run("git", ["add", "base.txt"], repository);
  run("git", ["commit", "-m", "Initial commit"], repository);

  const previous = {
    PATH: process.env.PATH,
    HERDR_ENV: process.env.HERDR_ENV,
    HERDR_STUB_STATE: process.env.HERDR_STUB_STATE,
    HERDR_STUB_WORKTREE_HOME: process.env.HERDR_STUB_WORKTREE_HOME,
  };
  process.env.PATH = `${binDirectory}:${previous.PATH}`;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_STUB_STATE = join(sandbox, "state.json");
  process.env.HERDR_STUB_WORKTREE_HOME = worktreeHome;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  return { sandbox: repository, worktreeHome, invoke: registerInvoker(repository, confirm) };
}

test("a worktree is created, listed, opened, and removed", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, worktreeHome, invoke } = await createSandbox(t);

  const before = await invoke({ operation: "list" });
  assert.equal(before.details.result.worktrees.length, 1);
  assert.equal(before.details.result.worktrees[0].isLinkedWorktree, false);
  assert.equal(before.details.result.source.repoRoot, sandbox);

  const created = await invoke({ operation: "create", branch: "feature", label: "Feature" });
  assert.equal(created.details.result.type, "worktree_created");
  assert.equal(created.details.result.worktree.branch, "feature");
  assert.equal(created.details.result.worktree.path, join(worktreeHome, "feature"));
  assert.equal(created.details.result.worktree.isLinkedWorktree, true);
  assert.match(run("git", ["worktree", "list"], sandbox), /feature/u);

  const listed = await invoke({ operation: "list" });
  assert.deepEqual(listed.details.result.worktrees.map((worktree) => worktree.branch).sort(), [
    "feature",
    "main",
  ]);

  const opened = await invoke({ operation: "open", branch: "feature" });
  assert.equal(opened.details.result.type, "worktree_opened");
  assert.equal(opened.details.result.alreadyOpen, true);
  assert.equal(opened.details.result.worktree.path, join(worktreeHome, "feature"));

  const removed = await invoke({
    operation: "remove",
    workspace_id: created.details.result.workspaceId,
  });
  assert.equal(removed.details.result.path, join(worktreeHome, "feature"));
  assert.doesNotMatch(run("git", ["worktree", "list"], sandbox), /feature/u);
});

test("a worktree can be created at an explicit path from an explicit base", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);
  const firstCommit = run("git", ["rev-parse", "HEAD"], sandbox);
  await writeFile(join(sandbox, "second.txt"), "second\n");
  run("git", ["add", "second.txt"], sandbox);
  run("git", ["commit", "-m", "Second commit"], sandbox);

  const target = join(sandbox, "..", "explicit-worktree");
  const created = await invoke({
    operation: "create",
    branch: "from-first",
    base: firstCommit,
    path: target,
  });

  assert.equal(created.details.result.worktree.branch, "from-first");
  assert.equal(
    run("git", ["rev-parse", "HEAD"], created.details.result.worktree.path),
    firstCommit,
  );
});

test("preconditions reject unsafe requests", { timeout: SCENARIO_TIMEOUT_MS }, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);

  await invoke({ operation: "create", branch: "taken" });
  const listed = await invoke({ operation: "list" });
  const mainCheckout = listed.details.result.worktrees.find(
    (worktree) => !worktree.isLinkedWorktree,
  );
  const worktreesBefore = run("git", ["worktree", "list", "--porcelain"], sandbox);

  await assert.rejects(
    invoke({ operation: "create", branch: "taken" }),
    /already checked out in a worktree/u,
  );
  await assert.rejects(invoke({ operation: "create", branch: "-x" }), /not a safe branch name/u);
  await assert.rejects(
    invoke({ operation: "create", branch: "ok", base: "does-not-exist" }),
    /does not resolve to a commit/u,
  );
  await assert.rejects(
    invoke({ operation: "create", branch: "ok", path: "relative" }),
    /must be an absolute path/u,
  );
  await assert.rejects(
    invoke({ operation: "create", branch: "ok", path: join(sandbox, "nested") }),
    /is inside the repository/u,
  );
  const occupied = join(sandbox, "..", "occupied");
  await mkdir(occupied);
  await writeFile(join(occupied, "keep.txt"), "keep\n");
  await assert.rejects(
    invoke({ operation: "create", branch: "ok", path: occupied }),
    /already exists and is not empty/u,
  );
  await assert.rejects(
    invoke({
      operation: "create",
      branch: "ok",
      path: `${join(sandbox, "..", "forged")}\nbranch refs/heads/main`,
    }),
    /is not a safe path/u,
  );
  await assert.rejects(invoke({ operation: "open" }), /exactly one of path or branch/u);
  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w99" }),
    /does not hold a worktree of/u,
  );
  await assert.rejects(
    invoke({ operation: "remove", workspace_id: mainCheckout.openWorkspaceId }),
    /holds the main checkout/u,
  );

  assert.equal(run("git", ["worktree", "list", "--porcelain"], sandbox), worktreesBefore);
});

test("a declined confirmation leaves the worktree in place", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t, { confirm: async () => false });

  const created = await invoke({ operation: "create", branch: "keep" });

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: created.details.result.workspaceId }),
    /requires explicit user confirmation/u,
  );
  assert.match(run("git", ["worktree", "list"], sandbox), /keep/u);
});

test("an unsupported Herdr version stops every operation", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { invoke } = await createSandbox(t);
  process.env.HERDR_STUB_VERSION = "0.7.9";
  t.after(() => {
    delete process.env.HERDR_STUB_VERSION;
  });

  await assert.rejects(invoke({ operation: "list" }), /0\.8\.2 or newer is required/u);
});

test("a session outside Herdr stops every operation", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { invoke } = await createSandbox(t);
  delete process.env.HERDR_ENV;

  await assert.rejects(invoke({ operation: "list" }), /only run inside a Herdr-managed pane/u);
});
