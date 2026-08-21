import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import { HerdrApiError } from "../dist/response.js";
import { OPERATION_FIELDS, registerHerdrWorktreeTools } from "../dist/tools.js";

const repositoryRoot = "/virtual/repository";
const worktreeRoot = "/virtual/worktrees/feature";
const baseCommit = "0123456789abcdef0123456789abcdef01234567";

const capability = {
  repository: { root: repositoryRoot, gitDir: `${repositoryRoot}/.git` },
  herdrVersion: "0.8.2",
  cache: "memory",
};

function worktreeInfo({ path, branch, workspace = null, linked = true, head = baseCommit }) {
  return {
    path,
    label: "repository",
    branch,
    head,
    open_workspace_id: workspace,
    is_bare: false,
    is_detached: branch === null,
    is_prunable: false,
    is_linked_worktree: linked,
  };
}

function envelope(result) {
  return JSON.stringify({ id: "cli:worktree", result });
}

/**
 * Stands in for both `git` and `herdr`. The Git side answers from `gitWorktrees` until a
 * mutating Herdr call runs and from `gitWorktreesAfter` afterwards, so a postcondition
 * check sees whatever the Herdr side really did, or did not do.
 */
function createRunner({
  worktrees = [
    worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
  ],
  gitWorktrees,
  gitWorktreesAfter,
  herdrResult,
  herdrError,
  herdrExitCode = 0,
  missingRevision = false,
  invalidBranchName = false,
  expandBranchTo,
  resolvedCommit = baseCommit,
} = {}) {
  const calls = [];
  let mutated = false;
  const runner = async (command, args) => {
    calls.push([command, ...args]);

    if (command === "git") {
      // Git echoes the branch name `--branch` resolved, which is not always the name asked for.
      if (args[0] === "check-ref-format") {
        return {
          command,
          args,
          exitCode: invalidBranchName ? 1 : 0,
          stdout: invalidBranchName ? "" : `${expandBranchTo ?? args[2]}\n`,
          stderr: "",
        };
      }
      if (args[0] === "rev-parse") {
        return {
          command,
          args,
          exitCode: missingRevision ? 1 : 0,
          stdout: missingRevision ? "" : `${resolvedCommit}\n`,
          stderr: "",
        };
      }
      if (args[0] === "worktree" && args[1] === "list") {
        assert.ok(args.includes("-z"), "the worktree list must be NUL separated");
        const listed = (mutated ? (gitWorktreesAfter ?? gitWorktrees) : gitWorktrees) ?? worktrees;
        const porcelain = listed
          .map((entry) =>
            [
              `worktree ${entry.path}`,
              `HEAD ${entry.head}`,
              entry.branch === null ? "detached" : `branch refs/heads/${entry.branch}`,
            ].join("\0"),
          )
          .join("\0\0");
        return { command, args, exitCode: 0, stdout: `${porcelain}\0\0`, stderr: "" };
      }
      throw new Error(`unexpected git call ${args.join(" ")}`);
    }

    if (command === "herdr") {
      if (args[1] !== "list") {
        mutated = true;
      }
      if (herdrError) {
        return {
          command,
          args,
          exitCode: herdrExitCode || 1,
          stdout: "",
          stderr: JSON.stringify({ error: herdrError, id: "cli:worktree" }),
        };
      }
      if (herdrExitCode === 2) {
        return { command, args, exitCode: 2, stdout: "", stderr: "unknown option: --nope" };
      }
      if (args[1] === "list") {
        return {
          command,
          args,
          exitCode: herdrExitCode,
          stdout: envelope({
            type: "worktree_list",
            source: {
              repo_key: `${repositoryRoot}/.git`,
              repo_name: "repository",
              repo_root: repositoryRoot,
              source_checkout_path: repositoryRoot,
              source_workspace_id: "w1",
            },
            worktrees,
          }),
          stderr: "",
        };
      }
      return { command, args, exitCode: herdrExitCode, stdout: envelope(herdrResult), stderr: "" };
    }

    throw new Error(`unexpected command ${command}`);
  };
  return { runner, calls };
}

function registerWith(runner, { confirm = async () => true } = {}) {
  const tools = new Map();
  registerHerdrWorktreeTools(
    {
      registerTool(definition) {
        tools.set(definition.name, definition);
      },
    },
    {
      runner,
      capabilities: {
        async ensure() {
          return capability;
        },
        forget() {},
      },
    },
  );
  const tool = tools.get("herdr_worktree");
  let callId = 0;
  const invoke = (parameters) =>
    tool.execute(`call-${++callId}`, parameters, undefined, undefined, {
      cwd: repositoryRoot,
      ui: { confirm },
    });
  return { tool, invoke };
}

function herdrCalls(calls) {
  return calls.filter(([command]) => command === "herdr").map(([, ...args]) => args);
}

const openedResult = {
  type: "worktree_opened",
  workspace: { workspace_id: "w9" },
  tab: { tab_id: "w9:t1" },
  root_pane: { pane_id: "w9:p1" },
  worktree: worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
  already_open: false,
};

const createdResult = {
  type: "worktree_created",
  workspace: { workspace_id: "w9" },
  tab: { tab_id: "w9:t1" },
  root_pane: { pane_id: "w9:p1" },
  worktree: worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
};

test("the schema accepts each operation and rejects unknown fields", () => {
  const { tool } = registerWith(createRunner().runner);
  const accepted = [
    { operation: "list" },
    { operation: "create", branch: "feature" },
    { operation: "create", branch: "feature", base: "main", path: "/tmp/wt", label: "Feature" },
    { operation: "open", branch: "feature" },
    { operation: "open", path: "/tmp/wt", focus: true },
    { operation: "remove", workspace_id: "w9" },
    { operation: "remove", workspace_id: "w9", force: true },
  ];
  for (const parameters of accepted) {
    assert.ok(Value.Check(tool.parameters, parameters), JSON.stringify(parameters));
  }

  const rejected = [
    {},
    { operation: "sync" },
    { operation: "list", branch: "feature" },
    { operation: "create" },
    { operation: "create", branch: "feature", workspace_id: "w9" },
    { operation: "remove" },
    { operation: "remove", workspace_id: "w9", branch: "feature" },
  ];
  for (const parameters of rejected) {
    assert.ok(!Value.Check(tool.parameters, parameters), JSON.stringify(parameters));
  }
});

test("list is a shared read and every mutation is an exclusive execute", () => {
  const { tool } = registerWith(createRunner().runner);

  assert.equal(tool.approval({ operation: "list" }), "read");
  assert.equal(tool.concurrency({ operation: "list" }), "shared");
  for (const operation of ["create", "open"]) {
    assert.equal(tool.approval({ operation }), "exec");
    assert.equal(tool.concurrency({ operation }), "exclusive");
  }
  assert.deepEqual(tool.approval({ operation: "remove", workspace_id: "w9" }), {
    tier: "exec",
    policy: "prompt",
    reason: "Removing a worktree deletes its checkout and closes its Herdr workspace.",
  });
  assert.deepEqual(tool.approval({ operation: "wat" }), {
    tier: "exec",
    policy: "deny",
    reason: "Unknown Herdr worktree operation.",
  });
});

test("list reports the worktrees Herdr knows about", async () => {
  const { runner, calls } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
  });
  const { invoke } = registerWith(runner);

  const result = await invoke({ operation: "list" });

  assert.deepEqual(herdrCalls(calls), [["worktree", "list", "--cwd", repositoryRoot]]);
  assert.equal(result.details.operation, "list");
  assert.equal(result.details.result.worktrees.length, 2);
  assert.match(result.content[0].text, /repository \(\/virtual\/repository\)/u);
  assert.match(
    result.content[0].text,
    /\/virtual\/worktrees\/feature \[feature\] in workspace w9/u,
  );
});

test("create passes every option as a separate argument and defaults to no focus", async () => {
  const { runner, calls } = createRunner({
    herdrResult: createdResult,
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    gitWorktreesAfter: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  const result = await invoke({
    operation: "create",
    branch: "feature",
    base: "main",
    path: worktreeRoot,
    label: "Feature work",
  });

  assert.deepEqual(herdrCalls(calls), [
    [
      "worktree",
      "create",
      "--cwd",
      repositoryRoot,
      "--branch",
      "feature",
      "--base",
      "main",
      "--path",
      worktreeRoot,
      "--label",
      "Feature work",
      "--no-focus",
    ],
  ]);
  assert.equal(result.details.result.workspaceId, "w9");
  assert.match(result.content[0].text, /Created \/virtual\/worktrees\/feature \[feature\]/u);
});

test("create asks Herdr to focus only when the caller says so", async () => {
  const { runner, calls } = createRunner({
    herdrResult: createdResult,
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    gitWorktreesAfter: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await invoke({ operation: "create", branch: "feature", focus: true });

  assert.ok(herdrCalls(calls)[0].includes("--focus"));
  assert.ok(!herdrCalls(calls)[0].includes("--no-focus"));
});

test("create refuses a branch that is already checked out in a worktree", async () => {
  const { runner, calls } = createRunner({
    gitWorktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(invoke({ operation: "create", branch: "feature" }), (error) => {
    assert.match(error.message, /already checked out in a worktree/u);
    return true;
  });
  assert.deepEqual(herdrCalls(calls), []);
});

test("create refuses a path that is already a worktree", async () => {
  const { runner, calls } = createRunner({
    gitWorktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "other" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature", path: worktreeRoot }),
    /is already a worktree of this repository/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("create fails when Git does not register the worktree Herdr reported", async () => {
  const { runner } = createRunner({
    herdrResult: createdResult,
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature" }),
    /Git does not list "\/virtual\/worktrees\/feature" as a worktree/u,
  );
});

test("create fails when Herdr reports a different branch", async () => {
  const { runner } = createRunner({
    herdrResult: {
      ...createdResult,
      worktree: worktreeInfo({ path: worktreeRoot, branch: "other", workspace: "w9" }),
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature" }),
    /created the worktree on branch "other" instead of "feature"/u,
  );
});

test("create fails when Herdr reports the main checkout", async () => {
  const { runner } = createRunner({
    herdrResult: {
      ...createdResult,
      worktree: worktreeInfo({
        path: worktreeRoot,
        branch: "feature",
        workspace: "w9",
        linked: false,
      }),
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature" }),
    /reported the main checkout instead of a new linked worktree/u,
  );
});

test("create rejects a base that does not resolve to a commit", async () => {
  const { runner, calls } = createRunner({ missingRevision: true });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature", base: "nope" }),
    /base does not resolve to a commit/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("create rejects a branch name Git does not accept", async () => {
  const { runner, calls } = createRunner({ invalidBranchName: true });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "bad..name" }),
    /is not a valid Git branch name/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("values that could become options are rejected before anything runs", async () => {
  const { runner, calls } = createRunner();
  const { invoke } = registerWith(runner);

  const rejected = [
    [{ operation: "create", branch: "--force" }, /not a safe branch name/u],
    [{ operation: "create", branch: "feature", base: "--all" }, /not a safe Git revision/u],
    [{ operation: "create", branch: "feature", path: "--cwd" }, /not a safe path/u],
    [{ operation: "create", branch: "feature", label: "-x" }, /must be single-line text/u],
    [
      { operation: "create", branch: "feature", path: "relative/path" },
      /must be an absolute path/u,
    ],
    [{ operation: "create", branch: "feature", label: "two\nlines" }, /must be single-line text/u],
    [{ operation: "remove", workspace_id: "--force" }, /not a Herdr workspace id/u],
    [{ operation: "remove", workspace_id: "notaworkspace" }, /not a Herdr workspace id/u],
  ];
  for (const [parameters, expected] of rejected) {
    await assert.rejects(invoke(parameters), expected, JSON.stringify(parameters));
  }
  assert.deepEqual(herdrCalls(calls), []);
});

test("open accepts exactly one of path and branch", async () => {
  const { runner, calls } = createRunner({ herdrResult: openedResult });
  const { invoke } = registerWith(runner);

  await assert.rejects(invoke({ operation: "open" }), /requires exactly one of path or branch/u);
  await assert.rejects(
    invoke({ operation: "open", path: worktreeRoot, branch: "feature" }),
    /requires exactly one of path or branch/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("open reports an already open workspace as such", async () => {
  const { runner, calls } = createRunner({
    herdrResult: { ...openedResult, already_open: true },
    gitWorktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  const result = await invoke({ operation: "open", branch: "feature" });

  assert.deepEqual(herdrCalls(calls), [
    ["worktree", "open", "--cwd", repositoryRoot, "--branch", "feature", "--no-focus"],
  ]);
  assert.equal(result.details.result.alreadyOpen, true);
  assert.match(result.content[0].text, /^Already open:/u);
});

test("open fails when Herdr answers with a created worktree", async () => {
  const { runner } = createRunner({ herdrResult: createdResult });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "open", branch: "feature" }),
    /answered an open request with "worktree_created"/u,
  );
});

test("remove verifies the workspace holds a linked worktree of this repository", async () => {
  const { runner, calls } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w9" }),
    /does not hold a worktree of "\/virtual\/repository"/u,
  );
  assert.deepEqual(herdrCalls(calls), [["worktree", "list", "--cwd", repositoryRoot]]);
});

test("remove refuses the main checkout", async () => {
  const { runner } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w1" }),
    /holds the main checkout at "\/virtual\/repository", which cannot be removed/u,
  );
});

test("remove needs explicit confirmation", async () => {
  const { runner, calls } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
  });
  const { invoke } = registerWith(runner, { confirm: async () => false });

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w9" }),
    /requires explicit user confirmation/u,
  );
  assert.deepEqual(herdrCalls(calls), [["worktree", "list", "--cwd", repositoryRoot]]);
});

test("a confirmed remove runs and is verified against Git", async () => {
  const { runner, calls } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    herdrResult: {
      type: "worktree_removed",
      workspace_id: "w9",
      path: worktreeRoot,
      forced: true,
    },
  });
  const { invoke } = registerWith(runner);

  const result = await invoke({ operation: "remove", workspace_id: "w9", force: true });

  assert.deepEqual(herdrCalls(calls), [
    ["worktree", "list", "--cwd", repositoryRoot],
    ["worktree", "remove", "--workspace", "w9", "--force"],
  ]);
  assert.equal(result.details.result.forced, true);
  assert.match(result.content[0].text, /Removed \/virtual\/worktrees\/feature .*\(forced\)/u);
});

test("remove fails when Git still lists the checkout afterwards", async () => {
  const { runner } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
    herdrResult: {
      type: "worktree_removed",
      workspace_id: "w9",
      path: worktreeRoot,
      forced: false,
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w9" }),
    /but Git still lists it as a worktree/u,
  );
});

test("a Herdr API error is reported with its code", async () => {
  const { runner } = createRunner({
    herdrError: { code: "not_git_worktree", message: "Herdr worktree actions require a work tree" },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(invoke({ operation: "list" }), (error) => {
    assert.ok(error instanceof HerdrApiError);
    assert.equal(error.code, "not_git_worktree");
    assert.match(error.message, /Herdr rejected the request \(not_git_worktree\)/u);
    return true;
  });
});

test("a CLI syntax error is reported as an unusable Herdr installation", async () => {
  const { runner } = createRunner({ herdrExitCode: 2 });
  const { invoke } = registerWith(runner);

  await assert.rejects(invoke({ operation: "list" }), (error) => {
    assert.equal(error.name, "HerdrUnavailableError");
    assert.match(error.message, /rejected the argument list/u);
    return true;
  });
});

test("approval details name the operation and every value it carries", () => {
  const { tool } = registerWith(createRunner().runner);

  assert.deepEqual(
    tool.formatApprovalDetails({
      operation: "create",
      branch: "feature",
      base: "main",
      label: "Feature",
    }),
    ["Operation: create", "branch: feature", "base: main", "label: Feature"],
  );
  assert.deepEqual(
    tool.formatApprovalDetails({ operation: "remove", workspace_id: "w9", force: true }),
    [
      "Operation: remove",
      "workspace_id: w9",
      "force: discards uncommitted changes in the checkout",
    ],
  );
  assert.equal(tool.formatApprovalDetails({ operation: "nope" }), undefined);
});

test("approval details keep every value on one line", () => {
  const { tool } = registerWith(createRunner().runner);

  assert.deepEqual(
    tool.formatApprovalDetails({
      operation: "create",
      branch: "feature",
      label: "harmless\nforce: discards uncommitted changes in the checkout",
    }),
    [
      "Operation: create",
      "branch: feature",
      "label: harmless force: discards uncommitted changes in the checkout",
    ],
  );

  const long = tool.formatApprovalDetails({ operation: "create", branch: "b".repeat(400) });
  assert.equal(long[1], `branch: ${"b".repeat(200)}...`);
});

test("a field inherited from the prototype is not read as a request field", async () => {
  const { invoke } = registerWith(createRunner().runner);
  const request = Object.create({ branch: "inherited" });
  request.operation = "create";

  await assert.rejects(invoke(request), (error) => {
    assert.match(error.message, /Operation create requires branch/u);
    return true;
  });
});

test("a branch shorthand is replaced by the branch Git resolved", async () => {
  const { runner, calls } = createRunner({
    expandBranchTo: "expanded",
    herdrResult: {
      ...createdResult,
      worktree: worktreeInfo({ path: worktreeRoot, branch: "expanded", workspace: "w9" }),
    },
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    gitWorktreesAfter: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "expanded" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await invoke({ operation: "create", branch: "@{-1}" });

  assert.deepEqual(herdrCalls(calls), [
    ["worktree", "create", "--cwd", repositoryRoot, "--branch", "expanded", "--no-focus"],
  ]);
});

test("a shorthand is checked against the worktrees under the branch it names", async () => {
  const { runner, calls } = createRunner({
    expandBranchTo: "feature",
    gitWorktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "@{-1}" }),
    /"feature" is already checked out in a worktree/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("a branch name Git does not print back is rejected", async () => {
  const { runner, calls } = createRunner({ expandBranchTo: "" });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature" }),
    /did not expand to a safe branch name/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("a value that could forge a line of Git output is rejected", async () => {
  const { runner, calls } = createRunner();
  const { invoke } = registerWith(runner);

  const rejected = [
    [
      { operation: "create", branch: "feature", path: "/virtual/wt\nbranch refs/heads/main" },
      /not a safe path/u,
    ],
    [{ operation: "create", branch: "feature\nbranch refs/heads/main" }, /not a safe branch name/u],
    [{ operation: "create", branch: "feature", label: "sidebar\u202etxt" }, /single-line text/u],
  ];
  for (const [parameters, expected] of rejected) {
    await assert.rejects(invoke(parameters), expected, JSON.stringify(parameters));
  }
  assert.deepEqual(herdrCalls(calls), []);
});

test("create fails when the base moved before Herdr made the worktree", async () => {
  const moved = "9999999999999999999999999999999999999999";
  const { runner } = createRunner({
    resolvedCommit: moved,
    herdrResult: createdResult,
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    gitWorktreesAfter: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature", base: "main" }),
    new RegExp(`base "main" was at ${moved}, but the new worktree is at "${baseCommit}"`, "u"),
  );
});

test("a nonzero exit with no error field is not read as a success", async () => {
  const { runner } = createRunner({ herdrExitCode: 1 });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "list" }),
    /unreadable response: a result with no error field and exit 1/u,
  );
});

test("create at a caller-chosen path asks the user first", () => {
  const { tool } = registerWith(createRunner().runner);

  assert.equal(tool.approval({ operation: "create", branch: "feature" }), "exec");
  assert.deepEqual(tool.approval({ operation: "create", branch: "feature", path: worktreeRoot }), {
    tier: "exec",
    policy: "prompt",
    reason: "Creating a worktree at an explicit path writes to a directory the caller chose.",
  });
});

test("create refuses a path inside the repository it comes from", async () => {
  const { runner, calls } = createRunner();
  const { invoke } = registerWith(runner);

  for (const path of [`${repositoryRoot}/nested`, `${repositoryRoot}/.git/wt`]) {
    await assert.rejects(
      invoke({ operation: "create", branch: "feature", path }),
      /is inside the (repository|Git directory)/u,
      path,
    );
  }
  assert.deepEqual(herdrCalls(calls), []);
});

test("create refuses a path that already holds files", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-herdr-worktree-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "file");
  await writeFile(file, "keep\n");

  const { runner, calls } = createRunner();
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature", path: directory }),
    /already exists and is not empty/u,
  );
  await assert.rejects(
    invoke({ operation: "create", branch: "feature", path: file }),
    /already exists and is not a directory/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("the parser accepts exactly the fields the schema declares", () => {
  const { tool } = registerWith(createRunner().runner);

  for (const variant of tool.parameters.anyOf) {
    const operation = variant.properties.operation.const;
    const fields = OPERATION_FIELDS[operation];
    assert.deepEqual(
      [...fields.required, ...fields.optional].sort(),
      Object.keys(variant.properties).sort(),
      operation,
    );
    assert.deepEqual([...fields.required].sort(), [...variant.required].sort(), operation);
  }
});

test("create accepts a path that is an empty directory", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "pi-herdr-worktree-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { runner, calls } = createRunner({
    herdrResult: {
      ...createdResult,
      worktree: worktreeInfo({ path: directory, branch: "feature", workspace: "w9" }),
    },
    gitWorktrees: [worktreeInfo({ path: repositoryRoot, branch: "main", linked: false })],
    gitWorktreesAfter: [
      worktreeInfo({ path: repositoryRoot, branch: "main", linked: false }),
      worktreeInfo({ path: directory, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await invoke({ operation: "create", branch: "feature", path: directory });

  assert.deepEqual(herdrCalls(calls), [
    [
      "worktree",
      "create",
      "--cwd",
      repositoryRoot,
      "--branch",
      "feature",
      "--path",
      directory,
      "--no-focus",
    ],
  ]);
});
