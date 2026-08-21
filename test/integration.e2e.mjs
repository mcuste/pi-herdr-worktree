import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { HerdrApiError } from "../dist/response.js";
import { registerHerdrWorktreeTools } from "../dist/tools.js";
import { missingPaths, REQUIRED_PATHS } from "./fixtures/herdr-responses.mjs";

const fixtureRoot = dirname(fileURLToPath(import.meta.url));
const SANDBOX_PREFIX = ".integration-";
const SANDBOX_OWNER = `${SANDBOX_PREFIX}${process.pid}-`;
const SCENARIO_TIMEOUT_MS = 120_000;

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// An interrupted run leaves a whole Git repository behind, so stale sandboxes are cleared before
// starting instead of only in teardown. Test files run in parallel processes, so a sandbox is only
// cleared once the process that owns it is gone.
for (const entry of await readdir(fixtureRoot)) {
  if (!entry.startsWith(SANDBOX_PREFIX)) {
    continue;
  }
  const owner = Number.parseInt(entry.slice(SANDBOX_PREFIX.length), 10);
  if (Number.isInteger(owner) && isRunning(owner)) {
    continue;
  }
  await rm(join(fixtureRoot, entry), { recursive: true, force: true });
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

const responseId = "cli:worktree:" + (args[1] ?? "unknown");

function fail(code, message) {
  process.stderr.write(JSON.stringify({ error: { code, message }, id: responseId }));
  process.exit(1);
}

function succeed(result) {
  process.stdout.write(JSON.stringify({ id: responseId, result }));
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

/**
 * The option vocabulary, written out again on purpose. The real CLI exits 2 for anything outside it,
 * so an option the tool must not send fails the suite instead of being ignored.
 */
const ALLOWED = {
  list: { options: ["--cwd"], switches: [] },
  create: {
    options: ["--cwd", "--branch", "--base", "--path", "--label"],
    switches: ["--focus", "--no-focus"],
  },
  open: {
    options: ["--cwd", "--branch", "--path", "--label"],
    switches: ["--focus", "--no-focus"],
  },
  remove: { options: ["--workspace"], switches: ["--force"] },
};

function syntax(detail) {
  process.stderr.write("herdr worktree: " + detail + "\\n");
  process.exit(2);
}

function checkArguments(action) {
  const allowed = ALLOWED[action];
  if (!allowed) {
    syntax("unknown action " + action);
  }
  const seen = new Set();
  for (let index = 2; index < args.length; index += 1) {
    const argument = args[index];
    if (seen.has(argument)) {
      syntax(argument + " given twice");
    }
    seen.add(argument);
    if (allowed.options.includes(argument)) {
      index += 1;
      if (index >= args.length) {
        syntax(argument + " needs a value");
      }
    } else if (!allowed.switches.includes(argument)) {
      syntax("unknown option " + argument + " for " + action);
    }
  }
  if (seen.has("--focus") && seen.has("--no-focus")) {
    syntax("--focus and --no-focus together");
  }
}

checkArguments(args[1]);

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

/**
 * The tool reads three ids out of this, but Herdr sends whole workspace, tab, and pane objects, so
 * the stub does too and the parsers see a realistic payload.
 */
function opened(type, root, path, extra) {
  const workspaceId = claim(root, path);
  state.workspaces[path].requested = {
    label: option("--label") ?? null,
    focus: args.includes("--focus"),
  };
  save();
  const worktree = info(root, path);
  succeed({
    type,
    workspace: {
      active_tab_id: workspaceId + ":t1",
      agent_status: "unknown",
      focused: args.includes("--focus"),
      label: path.split("/").pop(),
      number: state.next - 1,
      pane_count: 1,
      tab_count: 1,
      workspace_id: workspaceId,
      worktree: {
        checkout_path: path,
        is_linked_worktree: worktree.is_linked_worktree,
        repo_key: root + "/.git",
        repo_name: root.split("/").pop(),
        repo_root: root,
      },
    },
    tab: {
      agent_status: "unknown",
      focused: args.includes("--focus"),
      label: "1",
      number: 1,
      pane_count: 1,
      tab_id: workspaceId + ":t1",
      workspace_id: workspaceId,
    },
    root_pane: {
      agent_status: "unknown",
      cwd: path,
      focused: args.includes("--focus"),
      foreground_cwd: path,
      pane_id: workspaceId + ":p1",
      revision: 0,
      scroll: { max_offset_from_bottom: 0, offset_from_bottom: 0, viewport_rows: 40 },
      tab_id: workspaceId + ":t1",
      terminal_id: "term_stub_" + workspaceId,
      workspace_id: workspaceId,
    },
    worktree,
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

function registerInvoker(cwd, confirm = async () => true) {
  const tools = new Map();
  registerHerdrWorktreeTools({
    registerTool(definition) {
      tools.set(definition.name, definition);
    },
  });
  const tool = tools.get("herdr_worktree");
  const context = { cwd, ui: { confirm } };
  let callId = 0;
  return (parameters, signal) =>
    tool.execute(`herdr-${++callId}`, parameters, signal, undefined, context);
}

async function createSandbox(t, { confirm, herdrVersion } = {}) {
  const sandbox = await mkdtemp(join(fixtureRoot, SANDBOX_OWNER));
  t.after(() => rm(sandbox, { recursive: true, force: true }));

  const repository = join(sandbox, "repository");
  const worktreeHome = join(sandbox, "worktrees");
  const binDirectory = join(sandbox, "bin");
  await mkdir(repository);
  await mkdir(worktreeHome);
  await mkdir(binDirectory);
  // Always executable and always first on PATH, so no scenario can reach a real Herdr session.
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
    HERDR_STUB_VERSION: process.env.HERDR_STUB_VERSION,
  };
  const statePath = join(sandbox, "state.json");
  process.env.PATH = `${binDirectory}:${previous.PATH}`;
  process.env.HERDR_ENV = "1";
  process.env.HERDR_STUB_STATE = statePath;
  process.env.HERDR_STUB_WORKTREE_HOME = worktreeHome;
  // Set before the first call, so no scenario depends on the capability cache being cold.
  if (herdrVersion === undefined) {
    delete process.env.HERDR_STUB_VERSION;
  } else {
    process.env.HERDR_STUB_VERSION = herdrVersion;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  return {
    sandbox: repository,
    worktreeHome,
    readState: async () => JSON.parse(await readFile(statePath, "utf8")),
    invoke: registerInvoker(repository, confirm),
    // A fresh registration, so a call from another directory starts with no capability remembered.
    invokeFrom: (cwd) => registerInvoker(cwd, confirm),
  };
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
  const occupied = join(sandbox, "..", "occupied");
  await mkdir(occupied);
  await writeFile(join(occupied, "keep.txt"), "keep\n");
  const worktreesBefore = run("git", ["worktree", "list", "--porcelain"], sandbox);

  const rejected = [
    [{ operation: "create", branch: "taken" }, /already checked out in a worktree/u],
    [{ operation: "create", branch: "-x" }, /not a safe branch name/u],
    [
      { operation: "create", branch: "ok", base: "does-not-exist" },
      /does not resolve to a commit/u,
    ],
    [{ operation: "create", branch: "ok", path: "relative" }, /must be an absolute path/u],
    [{ operation: "create", branch: "ok", path: join(sandbox, "nested") }, /is inside the/u],
    [{ operation: "create", branch: "ok", path: occupied }, /already exists and is not empty/u],
    [
      {
        operation: "create",
        branch: "ok",
        path: `${join(sandbox, "..", "forged")}\nbranch refs/heads/main`,
      },
      /is not a safe path/u,
    ],
    [{ operation: "open" }, /exactly one of path or branch/u],
    [{ operation: "remove", workspace_id: "w99" }, /does not hold a worktree of/u],
    [
      { operation: "remove", workspace_id: mainCheckout.openWorkspaceId },
      /holds the main checkout/u,
    ],
  ];

  // Every case is attempted, so one wrong message cannot hide the state check below or the rest.
  const unexpected = [];
  for (const [parameters, expected] of rejected) {
    try {
      await assert.rejects(invoke(parameters), expected);
    } catch (error) {
      unexpected.push(`${JSON.stringify(parameters)}: ${error.message}`);
    }
  }

  assert.equal(run("git", ["worktree", "list", "--porcelain"], sandbox), worktreesBefore);
  assert.deepEqual(unexpected, []);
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
  const { invoke } = await createSandbox(t, { herdrVersion: "0.7.9" });

  await assert.rejects(invoke({ operation: "list" }), /0\.8\.2 or newer is required/u);
});

test("a session outside Herdr stops every operation", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { invoke } = await createSandbox(t);
  delete process.env.HERDR_ENV;

  await assert.rejects(invoke({ operation: "list" }), /only run inside a Herdr-managed pane/u);
});

test("a worktree path that contains a newline cannot forge a listing record", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);
  // Git accepts a newline in a path, and this one spells out a record for a second worktree.
  const decoy = join(sandbox, "..", "decoy");
  const forged = `${join(sandbox, "..", "forged")}\nworktree ${decoy}`;
  run("git", ["worktree", "add", "-b", "smuggled", forged], sandbox);

  // Git holds one worktree here, not two, so the decoy path is still free to use.
  const created = await invoke({ operation: "create", branch: "clean", path: decoy });

  assert.equal(created.details.result.worktree.path, decoy);
  assert.equal(created.details.result.worktree.branch, "clean");
});

test("a dirty checkout is only removed when force is given", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);
  const created = await invoke({ operation: "create", branch: "dirty" });
  const { workspaceId } = created.details.result;
  const checkout = created.details.result.worktree.path;
  await writeFile(join(checkout, "unsaved.txt"), "work in progress\n");

  await assert.rejects(invoke({ operation: "remove", workspace_id: workspaceId }), (error) => {
    assert.ok(error instanceof HerdrApiError);
    assert.match(error.message, /modified or untracked files/u);
    return true;
  });

  // The refused remove must leave the uncommitted work where it was.
  assert.match(run("git", ["worktree", "list"], sandbox), /dirty/u);
  assert.equal(await readFile(join(checkout, "unsaved.txt"), "utf8"), "work in progress\n");

  const removed = await invoke({ operation: "remove", workspace_id: workspaceId, force: true });

  assert.equal(removed.details.result.forced, true);
  assert.doesNotMatch(run("git", ["worktree", "list"], sandbox), /dirty/u);
});

test("the tool works when it is called from a subdirectory of the repository", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invokeFrom } = await createSandbox(t);
  const nested = join(sandbox, "nested", "deeper");
  await mkdir(nested, { recursive: true });

  const created = await invokeFrom(nested)({ operation: "create", branch: "from-subdirectory" });

  assert.equal(created.details.capability.repositoryRoot, sandbox);
  assert.equal(created.details.result.worktree.branch, "from-subdirectory");
  assert.match(run("git", ["worktree", "list"], sandbox), /from-subdirectory/u);
});

test("a create from inside a linked worktree refuses a path in any checkout", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke, invokeFrom } = await createSandbox(t);
  const created = await invoke({ operation: "create", branch: "workspace" });
  const linked = created.details.result.worktree.path;
  const fromLinked = invokeFrom(linked);

  // Git reports the linked checkout as the repository root here, not the main checkout.
  const listed = await fromLinked({ operation: "list" });
  assert.equal(listed.details.capability.repositoryRoot, linked);

  await assert.rejects(
    fromLinked({ operation: "create", branch: "nested", path: join(linked, "inside-linked") }),
    /is inside the repository/u,
  );
  await assert.rejects(
    fromLinked({ operation: "create", branch: "nested", path: join(sandbox, "inside-main") }),
    /is inside the worktree/u,
  );
  assert.doesNotMatch(run("git", ["worktree", "list"], sandbox), /nested/u);
});

test("a checkout with no workspace is opened by path and then reported as already open", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, worktreeHome, invoke } = await createSandbox(t);
  const checkout = join(worktreeHome, "existing");
  run("git", ["worktree", "add", "-b", "existing", checkout], sandbox);

  const opened = await invoke({ operation: "open", path: checkout });

  assert.equal(opened.details.result.alreadyOpen, false);
  assert.equal(opened.details.result.worktree.branch, "existing");

  const again = await invoke({ operation: "open", branch: "existing" });

  assert.equal(again.details.result.alreadyOpen, true);
  assert.equal(again.details.result.workspaceId, opened.details.result.workspaceId);
});

test("two creates of one branch at once leave exactly one worktree", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);

  const results = await Promise.allSettled([
    invoke({ operation: "create", branch: "contested" }),
    invoke({ operation: "create", branch: "contested" }),
  ]);

  assert.deepEqual(results.map((result) => result.status).sort(), ["fulfilled", "rejected"]);
  const refused = results.find((result) => result.status === "rejected");
  assert.match(refused.reason.message, /already checked out in a worktree/u);
  const listed = run("git", ["worktree", "list", "--porcelain"], sandbox);
  assert.equal(listed.match(/branch refs\/heads\/contested/gu).length, 1);
});

test("an aborted call stops before it changes the repository", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox, invoke } = await createSandbox(t);
  const controller = new AbortController();
  controller.abort();
  const before = run("git", ["worktree", "list", "--porcelain"], sandbox);

  await assert.rejects(
    invoke({ operation: "create", branch: "cancelled" }, controller.signal),
    (error) => {
      assert.equal(error.name, "CommandCancelledError");
      return true;
    },
  );

  assert.equal(run("git", ["worktree", "list", "--porcelain"], sandbox), before);
});

test("the label and the focus choice reach Herdr", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { invoke, readState } = await createSandbox(t);

  const focused = await invoke({
    operation: "create",
    branch: "labelled",
    label: "Feature work",
    focus: true,
  });
  const quiet = await invoke({ operation: "create", branch: "quiet" });

  const state = await readState();
  assert.deepEqual(state.workspaces[focused.details.result.worktree.path].requested, {
    label: "Feature work",
    focus: true,
  });
  // Focus is off unless the caller asks for it, so an unattended create cannot move the view.
  assert.deepEqual(state.workspaces[quiet.details.result.worktree.path].requested, {
    label: null,
    focus: false,
  });
});

test("the stub answers with every field the parsers read from Herdr", {
  timeout: SCENARIO_TIMEOUT_MS,
}, async (t) => {
  const { sandbox } = await createSandbox(t);
  const herdr = (...args) => JSON.parse(run("herdr", ["worktree", ...args], sandbox));

  const listed = herdr("list", "--cwd", sandbox);
  const created = herdr("create", "--cwd", sandbox, "--branch", "shape", "--no-focus");
  const opened = herdr("open", "--cwd", sandbox, "--branch", "shape", "--no-focus");
  const removed = herdr("remove", "--workspace", created.result.workspace.workspace_id);

  assert.deepEqual(missingPaths(listed, REQUIRED_PATHS.list), []);
  assert.deepEqual(missingPaths(created, REQUIRED_PATHS.create), []);
  assert.deepEqual(missingPaths(opened, REQUIRED_PATHS.open), []);
  assert.deepEqual(missingPaths(removed, REQUIRED_PATHS.remove), []);
});
