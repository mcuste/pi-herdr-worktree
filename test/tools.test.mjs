import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Value } from "typebox/value";
import { HerdrCapabilityResolver } from "../dist/capability.js";
import { CommandCancelledError, CommandInvocationError } from "../dist/process.js";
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

function worktreeInfo({
  path,
  branch,
  workspace = null,
  linked = true,
  head = baseCommit,
  prunable = false,
  bare = false,
}) {
  return {
    path,
    label: "repository",
    branch,
    head,
    open_workspace_id: workspace,
    is_bare: bare,
    is_detached: branch === null,
    is_prunable: prunable,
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
  cancelGit,
  herdrUnspawnable = false,
  holdMutations,
} = {}) {
  const calls = [];
  let mutated = false;
  const runner = async (command, args) => {
    calls.push([command, ...args]);

    if (command === "git") {
      if (cancelGit === args[0]) {
        throw new CommandCancelledError("git");
      }
      // The capability resolver asks for both repository locations in one call.
      if (args[0] === "rev-parse" && args.includes("--show-toplevel")) {
        const stdout = `${repositoryRoot}\n${repositoryRoot}/.git\n`;
        return { command, args, exitCode: 0, stdout, stderr: "" };
      }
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
      if (args[0] === "--version") {
        return { command, args, exitCode: 0, stdout: "herdr 0.8.2\n", stderr: "" };
      }
      if (herdrUnspawnable) {
        throw new CommandInvocationError(
          "herdr",
          "Unable to execute herdr: spawn ENOENT",
          "ENOENT",
        );
      }
      if (args[1] !== "list") {
        // The repository only changes once the mutation finishes, so a held call is not yet done.
        if (holdMutations) {
          await holdMutations();
        }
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

function registerWith(runner, { confirm = async () => true, capabilities } = {}) {
  const tools = new Map();
  registerHerdrWorktreeTools(
    {
      registerTool(definition) {
        tools.set(definition.name, definition);
      },
    },
    {
      runner,
      capabilities: capabilities ?? {
        async ensure() {
          return capability;
        },
        forget() {},
      },
    },
  );
  const tool = tools.get("herdr_worktree");
  let callId = 0;
  const invoke = (parameters, signal) =>
    tool.execute(`call-${++callId}`, parameters, signal, undefined, {
      cwd: repositoryRoot,
      ui: { confirm },
    });
  return { tool, invoke };
}

/** Resolved by hand, so a held operation does not depend on real time. */
function gate() {
  const { promise, resolve } = Promise.withResolvers();
  return { promise, open: resolve };
}

/** Lets every pending continuation run, so a test can see how far an operation got on its own. */
async function settle() {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

function gitWorktreeListCount(calls) {
  return calls.filter(
    ([command, group, action]) => command === "git" && group === "worktree" && action === "list",
  ).length;
}

function schemaFor(tool, operation) {
  return tool.parameters.anyOf.find((variant) => variant.properties.operation.const === operation)
    .properties;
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

  const inside = [
    `${repositoryRoot}/nested`,
    `${repositoryRoot}/.git/wt`,
    // These only look outside the repository until the path is normalised.
    `${repositoryRoot}/../repository/nested`,
    `${repositoryRoot}/.git/../.git/wt`,
    `/virtual/worktrees/../repository/nested`,
  ];
  for (const path of inside) {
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

function mainCheckout() {
  return worktreeInfo({ path: repositoryRoot, branch: "main", linked: false });
}

/** The Git listing before a create, and after it landed `branch` at `worktreeRoot`. */
function gitBeforeAndAfter(branch) {
  return {
    gitWorktrees: [mainCheckout()],
    gitWorktreesAfter: [mainCheckout(), worktreeInfo({ path: worktreeRoot, branch })],
  };
}

test("a create waits for the create before it, so it sees the branch that one added", async () => {
  const inFlight = gate();
  const released = gate();
  const { runner, calls } = createRunner({
    herdrResult: createdResult,
    ...gitBeforeAndAfter("feature"),
    holdMutations: async () => {
      inFlight.open();
      await released.promise;
    },
  });
  const { invoke } = registerWith(runner);

  const first = invoke({ operation: "create", branch: "feature" });
  await inFlight.promise;
  const readsWhileHeld = gitWorktreeListCount(calls);
  const second = invoke({ operation: "create", branch: "feature" });
  await settle();

  // While the first create holds the repository, the second may not read Git yet.
  assert.equal(gitWorktreeListCount(calls), readsWhileHeld);
  released.open();
  await first;

  await assert.rejects(second, /already checked out in a worktree/u);
  assert.deepEqual(
    herdrCalls(calls).map((args) => args[1]),
    ["create"],
  );
});

test("a rejected mutation releases the repository lock for the next one", async () => {
  const taken = worktreeInfo({ path: "/virtual/worktrees/taken", branch: "taken" });
  const { runner } = createRunner({
    herdrResult: createdResult,
    gitWorktrees: [mainCheckout(), taken],
    gitWorktreesAfter: [
      mainCheckout(),
      taken,
      worktreeInfo({ path: worktreeRoot, branch: "feature" }),
    ],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "taken" }),
    /already checked out in a worktree/u,
  );

  const created = await invoke({ operation: "create", branch: "feature" });

  assert.equal(created.details.result.workspaceId, "w9");
});

test("an operation cancelled while it waits for the lock never reaches Herdr", async () => {
  const inFlight = gate();
  const released = gate();
  const controller = new AbortController();
  const { runner, calls } = createRunner({
    herdrResult: createdResult,
    ...gitBeforeAndAfter("feature"),
    holdMutations: async () => {
      inFlight.open();
      await released.promise;
    },
  });
  const { invoke } = registerWith(runner);

  const first = invoke({ operation: "create", branch: "feature" });
  await inFlight.promise;
  const second = invoke({ operation: "open", branch: "other" }, controller.signal);
  controller.abort();
  released.open();

  await first;
  await assert.rejects(second, CommandCancelledError);
  assert.deepEqual(
    herdrCalls(calls).map((args) => args[1]),
    ["create"],
  );
});

test("a cancelled branch check is reported as a cancellation, not an invalid name", async () => {
  const { runner, calls } = createRunner({ cancelGit: "check-ref-format" });
  const { invoke } = registerWith(runner);

  await assert.rejects(invoke({ operation: "create", branch: "feature" }), (error) => {
    assert.ok(error instanceof CommandCancelledError);
    assert.doesNotMatch(error.message, /not a valid Git branch name/u);
    return true;
  });
  assert.deepEqual(herdrCalls(calls), []);
});

test("a cancelled base check is reported as a cancellation, not a missing commit", async () => {
  const { runner, calls } = createRunner({ cancelGit: "rev-parse" });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature", base: "main" }),
    (error) => {
      assert.ok(error instanceof CommandCancelledError);
      assert.doesNotMatch(error.message, /does not resolve to a commit/u);
      return true;
    },
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("create fails when Git has another branch at the path Herdr reported", async () => {
  const { runner } = createRunner({
    herdrResult: createdResult,
    ...gitBeforeAndAfter("other"),
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "create", branch: "feature" }),
    /Herdr reports branch "feature", but Git has "other" checked out there/u,
  );
});

test("open fails when Herdr opens a different branch", async () => {
  const { runner } = createRunner({
    herdrResult: {
      ...openedResult,
      already_open: true,
      worktree: worktreeInfo({ path: worktreeRoot, branch: "other", workspace: "w9" }),
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "open", branch: "feature" }),
    /Herdr opened branch "other" instead of "feature"/u,
  );
});

test("open fails when Herdr opens a different path", async () => {
  const { runner } = createRunner({ herdrResult: { ...openedResult, already_open: true } });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "open", path: "/virtual/worktrees/elsewhere" }),
    /Herdr opened "\/virtual\/worktrees\/feature" instead of "\/virtual\/worktrees\/elsewhere"/u,
  );
});

test("open fails when Git has another branch at the path Herdr opened", async () => {
  const { runner } = createRunner({
    herdrResult: { ...openedResult, already_open: true },
    gitWorktrees: [mainCheckout(), worktreeInfo({ path: worktreeRoot, branch: "other" })],
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "open", path: worktreeRoot }),
    /Herdr reports branch "feature", but Git has "other" checked out there/u,
  );
});

test("remove fails when Herdr removes another workspace", async () => {
  const { runner } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
    gitWorktrees: [mainCheckout()],
    herdrResult: {
      type: "worktree_removed",
      workspace_id: "w8",
      path: worktreeRoot,
      forced: false,
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w9" }),
    /Herdr removed workspace "w8" instead of "w9"/u,
  );
});

test("remove fails when Herdr removes another path", async () => {
  const { runner } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
    ],
    gitWorktrees: [mainCheckout()],
    herdrResult: {
      type: "worktree_removed",
      workspace_id: "w9",
      path: "/virtual/worktrees/other",
      forced: false,
    },
  });
  const { invoke } = registerWith(runner);

  await assert.rejects(
    invoke({ operation: "remove", workspace_id: "w9" }),
    /Herdr removed "\/virtual\/worktrees\/other" instead of "\/virtual\/worktrees\/feature"/u,
  );
});

test("a Herdr that cannot be started is reported and the capability is looked up again", async () => {
  const { runner, calls } = createRunner({ herdrUnspawnable: true });
  const capabilities = new HerdrCapabilityResolver(runner, { HERDR_ENV: "1" });
  const { invoke } = registerWith(runner, { capabilities });
  const detections = () =>
    calls.filter(([command, first]) => command === "herdr" && first === "--version").length;

  await assert.rejects(invoke({ operation: "list" }), (error) => {
    assert.equal(error.name, "HerdrUnavailableError");
    assert.match(error.message, /could not be started/u);
    return true;
  });
  assert.equal(detections(), 1);

  await assert.rejects(invoke({ operation: "list" }), /could not be started/u);

  assert.equal(detections(), 2);
});

test("a field the operation does not declare is refused by the parser", async () => {
  const { runner, calls } = createRunner();
  const { invoke } = registerWith(runner);

  const rejected = [
    [
      { operation: "create", branch: "feature", workspace_id: "w9" },
      /Operation create does not accept workspace_id\. Allowed fields: operation, branch, base, path, label, focus\./u,
    ],
    [{ operation: "list", branch: "feature" }, /Operation list does not accept branch/u],
    [
      { operation: "remove", workspace_id: "w9", force: true, focus: true },
      /does not accept focus/u,
    ],
    [{ operation: "create", branch: "feature", focus: "yes" }, /focus must be a boolean/u],
    [{ operation: "remove", workspace_id: "w9", force: 1 }, /force must be a boolean/u],
    [{ operation: "create" }, /Operation create requires branch/u],
    ["not an object", /Unknown Herdr worktree operation/u],
  ];
  for (const [parameters, expected] of rejected) {
    await assert.rejects(invoke(parameters), expected, JSON.stringify(parameters));
  }
  assert.deepEqual(herdrCalls(calls), []);
});

test("the longest branch the schema allows is still accepted by the parser", async () => {
  const { tool } = registerWith(createRunner().runner);
  const longest = "b".repeat(schemaFor(tool, "create").branch.maxLength);
  const { runner, calls } = createRunner({
    gitWorktrees: [mainCheckout(), worktreeInfo({ path: worktreeRoot, branch: longest })],
  });
  const { invoke } = registerWith(runner);

  assert.ok(Value.Check(tool.parameters, { operation: "create", branch: longest }));
  // Reaching the precondition check proves the parser did not reject the length itself.
  await assert.rejects(
    invoke({ operation: "create", branch: longest }),
    /already checked out in a worktree/u,
  );
  assert.deepEqual(herdrCalls(calls), []);
});

test("the longest workspace id the schema allows is still accepted by the parser", async () => {
  const { tool, invoke } = registerWith(createRunner().runner);
  const longest = `w${"9".repeat(schemaFor(tool, "remove").workspace_id.maxLength - 1)}`;

  assert.ok(Value.Check(tool.parameters, { operation: "remove", workspace_id: longest }));
  await assert.rejects(
    invoke({ operation: "remove", workspace_id: longest }),
    /does not hold a worktree of/u,
  );
});

test("a value longer than the schema allows is refused by the schema and the parser", async () => {
  const { runner, calls } = createRunner();
  const { tool, invoke } = registerWith(runner);
  const create = schemaFor(tool, "create");
  const remove = schemaFor(tool, "remove");

  const rejected = [
    [
      { operation: "create", branch: "b".repeat(create.branch.maxLength + 1) },
      /not a safe branch name/u,
    ],
    [
      { operation: "create", branch: "feature", base: "c".repeat(create.base.maxLength + 1) },
      /not a safe Git revision/u,
    ],
    [
      { operation: "create", branch: "feature", path: `/${"d".repeat(create.path.maxLength)}` },
      /not a safe path/u,
    ],
    [
      { operation: "create", branch: "feature", label: "e".repeat(create.label.maxLength + 1) },
      /must be single-line text/u,
    ],
    [
      { operation: "remove", workspace_id: `w${"9".repeat(remove.workspace_id.maxLength)}` },
      /not a Herdr workspace id/u,
    ],
  ];
  for (const [parameters, expected] of rejected) {
    assert.ok(!Value.Check(tool.parameters, parameters), JSON.stringify(parameters).slice(0, 60));
    await assert.rejects(invoke(parameters), expected);
  }
  assert.deepEqual(herdrCalls(calls), []);
});

test("a path reaches Herdr in the form the parser normalised", async () => {
  const { runner, calls } = createRunner({
    herdrResult: createdResult,
    ...gitBeforeAndAfter("feature"),
  });
  const { invoke } = registerWith(runner);

  await invoke({
    operation: "create",
    branch: "feature",
    path: "/virtual/worktrees/./feature/",
  });

  assert.deepEqual(herdrCalls(calls), [
    [
      "worktree",
      "create",
      "--cwd",
      repositoryRoot,
      "--branch",
      "feature",
      "--path",
      worktreeRoot,
      "--no-focus",
    ],
  ]);
});

test("the list names the branch, the workspace, and the state of every worktree", async () => {
  const { runner } = createRunner({
    worktrees: [
      worktreeInfo({ path: repositoryRoot, branch: "main", workspace: "w1", linked: false }),
      worktreeInfo({ path: worktreeRoot, branch: "feature", workspace: "w9" }),
      worktreeInfo({ path: "/virtual/worktrees/detached", branch: null }),
      worktreeInfo({ path: "/virtual/worktrees/stale", branch: "stale", prunable: true }),
      worktreeInfo({ path: "/virtual/bare", branch: null, linked: false, bare: true }),
    ],
  });
  const { invoke } = registerWith(runner);

  const result = await invoke({ operation: "list" });

  assert.deepEqual(result.content[0].text.split("\n").slice(1), [
    `- ${repositoryRoot} [main] in workspace w1 (main checkout)`,
    `- ${worktreeRoot} [feature] in workspace w9 (linked)`,
    "- /virtual/worktrees/detached [detached HEAD] (linked)",
    "- /virtual/worktrees/stale [stale] (linked, prunable)",
    "- /virtual/bare [detached HEAD] (main checkout, bare)",
  ]);
});

test("an empty worktree list says so instead of printing nothing", async () => {
  const { runner } = createRunner({ worktrees: [] });
  const { invoke } = registerWith(runner);

  const result = await invoke({ operation: "list" });

  assert.equal(
    result.content[0].text,
    `repository (${repositoryRoot})\nNo worktrees are registered.`,
  );
});
