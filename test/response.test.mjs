import assert from "node:assert/strict";
import { test } from "node:test";
import {
  HerdrApiError,
  parseEnvelope,
  parseWorktreeList,
  parseWorktreeOpened,
  parseWorktreeRemoved,
} from "../dist/response.js";
import { HERDR_RESPONSES, missingPaths, REQUIRED_PATHS } from "./fixtures/herdr-responses.mjs";

const worktreePath = "/virtual/worktrees/feature";
const repositoryRoot = "/virtual/repository";

function output({ stdout = "", stderr = "", exitCode = 0 } = {}) {
  return { command: "herdr", args: ["worktree", "list"], exitCode, stdout, stderr };
}

function envelope(document, options) {
  return output({ ...options, stdout: JSON.stringify(document) });
}

function worktreeInfo(overrides = {}) {
  return {
    path: worktreePath,
    label: "repository",
    branch: "feature",
    open_workspace_id: "w9",
    is_bare: false,
    is_detached: false,
    is_prunable: false,
    is_linked_worktree: true,
    ...overrides,
  };
}

function listPayload(overrides = {}) {
  return {
    type: "worktree_list",
    source: {
      repo_name: "repository",
      repo_root: repositoryRoot,
      source_checkout_path: repositoryRoot,
      source_workspace_id: "w1",
    },
    worktrees: [worktreeInfo()],
    ...overrides,
  };
}

function openedPayload(overrides = {}) {
  return {
    type: "worktree_opened",
    workspace: { workspace_id: "w9" },
    tab: { tab_id: "w9:t1" },
    root_pane: { pane_id: "w9:p1" },
    worktree: worktreeInfo(),
    already_open: false,
    ...overrides,
  };
}

function removedPayload(overrides = {}) {
  return {
    type: "worktree_removed",
    workspace_id: "w9",
    path: worktreePath,
    forced: false,
    ...overrides,
  };
}

test("a success envelope yields the result it carries", () => {
  const payload = listPayload();

  assert.deepEqual(parseEnvelope(envelope({ id: "cli:worktree", result: payload })), payload);
});

test("an envelope printed on stderr is read when stdout is empty", () => {
  const payload = removedPayload();

  assert.deepEqual(
    parseEnvelope(output({ stderr: JSON.stringify({ id: "cli:worktree", result: payload }) })),
    payload,
  );
});

test("an error envelope becomes an API error that keeps its code", () => {
  const document = { id: "cli:worktree", error: { code: "workspace_not_found", message: "no w9" } };

  assert.throws(
    () => parseEnvelope(envelope(document, { exitCode: 1 })),
    (error) => {
      assert.ok(error instanceof HerdrApiError);
      assert.equal(error.code, "workspace_not_found");
      assert.match(error.message, /Herdr rejected the request \(workspace_not_found\): no w9/u);
      return true;
    },
  );
});

test("an error envelope on a zero exit is still a rejected request", () => {
  assert.throws(
    () => parseEnvelope(envelope({ error: { code: "busy", message: "try later" } })),
    HerdrApiError,
  );
});

test("output that is not an envelope is refused instead of guessed at", () => {
  const rejected = [
    ["no output at all", output({ exitCode: 1 }), /unreadable response: empty output \(exit 1\)/u],
    ["blank output", output({ stdout: "   \n" }), /unreadable response: empty output \(exit 0\)/u],
    ["plain text", output({ stdout: "herdr: command not found" }), /output that is not JSON/u],
    ["a truncated document", output({ stdout: '{"result":' }), /output that is not JSON/u],
    ["a JSON array", envelope([]), /the response is not an object/u],
    ["a JSON string", envelope("done"), /the response is not an object/u],
    ["a null result", envelope({ result: null }), /result is not an object/u],
    ["a missing result", envelope({ id: "cli:worktree" }), /result is not an object/u],
    ["an error that is not an object", envelope({ error: "boom" }), /error is not an object/u],
    [
      "an error with no code",
      envelope({ error: { message: "boom" } }),
      /error\.code is not a non-empty string/u,
    ],
    [
      "an error with no message",
      envelope({ error: { code: "boom" } }),
      /error\.message is not a non-empty string/u,
    ],
  ];

  for (const [scenario, result, expected] of rejected) {
    assert.throws(() => parseEnvelope(result), expected, scenario);
  }
});

test("a failed command with no error field is not read as a success", () => {
  assert.throws(
    () => parseEnvelope(envelope({ result: listPayload() }, { exitCode: 1 })),
    /a result with no error field and exit 1/u,
  );
});

test("the truncated output is quoted back when the response is not JSON", () => {
  assert.throws(
    () => parseEnvelope(output({ stdout: `not json ${"x".repeat(1000)}` })),
    (error) => {
      assert.ok(error.message.includes("not json"));
      assert.ok(error.message.length < 600);
      return true;
    },
  );
});

test("a worktree list keeps every field and reports an absent workspace as null", () => {
  const list = parseWorktreeList(
    listPayload({
      source: {
        repo_name: "repository",
        repo_root: repositoryRoot,
        source_checkout_path: repositoryRoot,
        source_workspace_id: null,
      },
      worktrees: [worktreeInfo({ branch: null, open_workspace_id: undefined, is_detached: true })],
    }),
  );

  assert.equal(list.source.sourceWorkspaceId, null);
  assert.deepEqual(list.worktrees, [
    {
      path: worktreePath,
      label: "repository",
      branch: null,
      openWorkspaceId: null,
      isBare: false,
      isDetached: true,
      isPrunable: false,
      isLinkedWorktree: true,
    },
  ]);
});

test("an empty worktree list is a valid answer", () => {
  assert.deepEqual(parseWorktreeList(listPayload({ worktrees: [] })).worktrees, []);
});

test("a list payload with a field of the wrong type is refused", () => {
  const rejected = [
    [listPayload({ type: "worktree_created" }), /result\.type is "worktree_created" instead of/u],
    [listPayload({ type: undefined }), /result\.type is not a non-empty string/u],
    [listPayload({ worktrees: {} }), /result\.worktrees is not an array/u],
    [listPayload({ source: undefined }), /result\.source is not an object/u],
    [
      listPayload({ source: { repo_root: repositoryRoot, source_checkout_path: repositoryRoot } }),
      /result\.source\.repo_name is not a non-empty string/u,
    ],
    [
      listPayload({ worktrees: [worktreeInfo(), worktreeInfo({ path: 42 })] }),
      /result\.worktrees\[1\]\.path is not a non-empty string/u,
    ],
    [
      listPayload({ worktrees: [worktreeInfo({ path: "" })] }),
      /result\.worktrees\[0\]\.path is not a non-empty string/u,
    ],
    [
      listPayload({ worktrees: [worktreeInfo({ branch: 7 })] }),
      /result\.worktrees\[0\]\.branch is not a non-empty string/u,
    ],
    [
      listPayload({ worktrees: [worktreeInfo({ is_linked_worktree: "yes" })] }),
      /result\.worktrees\[0\]\.is_linked_worktree is not a boolean/u,
    ],
    [
      listPayload({ worktrees: [worktreeInfo({ is_bare: undefined })] }),
      /result\.worktrees\[0\]\.is_bare is not a boolean/u,
    ],
    [listPayload({ worktrees: [null] }), /result\.worktrees\[0\] is not an object/u],
  ];

  for (const [payload, expected] of rejected) {
    assert.throws(() => parseWorktreeList(payload), expected, JSON.stringify(payload));
  }
});

test("an opened worktree reports whether the workspace was already open", () => {
  assert.equal(parseWorktreeOpened(openedPayload({ already_open: true })).alreadyOpen, true);
  assert.equal(parseWorktreeOpened(openedPayload()).alreadyOpen, false);
});

test("a created worktree has no already-open flag to report", () => {
  const created = parseWorktreeOpened(
    openedPayload({ type: "worktree_created", already_open: undefined }),
  );

  assert.equal(created.type, "worktree_created");
  assert.equal(created.alreadyOpen, false);
});

test("an opened worktree without the already-open flag is refused", () => {
  assert.throws(
    () => parseWorktreeOpened(openedPayload({ already_open: undefined })),
    /result\.already_open is not a boolean/u,
  );
});

test("an opened payload with a missing part of the workspace is refused", () => {
  const rejected = [
    [openedPayload({ type: "worktree_removed" }), /result\.type is "worktree_removed" instead of/u],
    [openedPayload({ workspace: {} }), /result\.workspace\.workspace_id is not a non-empty/u],
    [openedPayload({ tab: undefined }), /result\.tab is not an object/u],
    [openedPayload({ root_pane: { pane_id: null } }), /result\.root_pane\.pane_id is not a/u],
    [openedPayload({ worktree: undefined }), /result\.worktree is not an object/u],
    [openedPayload({ already_open: "true" }), /result\.already_open is not a boolean/u],
  ];

  for (const [payload, expected] of rejected) {
    assert.throws(() => parseWorktreeOpened(payload), expected, JSON.stringify(payload));
  }
});

test("a removed worktree reports the workspace, the path, and whether it was forced", () => {
  assert.deepEqual(parseWorktreeRemoved(removedPayload({ forced: true })), {
    type: "worktree_removed",
    workspaceId: "w9",
    path: worktreePath,
    forced: true,
  });
});

test("a removed payload with a missing field is refused", () => {
  const rejected = [
    [removedPayload({ type: "worktree_list" }), /result\.type is "worktree_list" instead of/u],
    [removedPayload({ workspace_id: undefined }), /result\.workspace_id is not a non-empty/u],
    [removedPayload({ path: "" }), /result\.path is not a non-empty string/u],
    [removedPayload({ forced: undefined }), /result\.forced is not a boolean/u],
  ];

  for (const [payload, expected] of rejected) {
    assert.throws(() => parseWorktreeRemoved(payload), expected, JSON.stringify(payload));
  }
});

test("every field the parsers read is present in the recorded Herdr responses", () => {
  for (const [operation, paths] of Object.entries(REQUIRED_PATHS)) {
    assert.deepEqual(missingPaths(HERDR_RESPONSES[operation], paths), [], operation);
  }
});

test("the recorded Herdr list response parses into the worktrees the tool reports", () => {
  const list = parseWorktreeList(
    parseEnvelope(output({ stdout: JSON.stringify(HERDR_RESPONSES.list) })),
  );

  assert.equal(list.source.repoName, "pi-herdr-worktree");
  assert.equal(list.source.sourceWorkspaceId, "wG");
  assert.deepEqual(
    list.worktrees.map((worktree) => [worktree.branch, worktree.isLinkedWorktree]),
    [
      ["main", false],
      ["herdr-contract-fixture", true],
    ],
  );
});

test("the recorded Herdr create response parses into a created worktree", () => {
  const created = parseWorktreeOpened(
    parseEnvelope(output({ stdout: JSON.stringify(HERDR_RESPONSES.create) })),
  );

  assert.equal(created.type, "worktree_created");
  assert.equal(created.workspaceId, "wH");
  assert.equal(created.tabId, "wH:t1");
  assert.equal(created.rootPaneId, "wH:p1");
  assert.equal(created.worktree.branch, "herdr-contract-fixture");
  assert.equal(created.worktree.isLinkedWorktree, true);
  assert.equal(created.alreadyOpen, false);
});

test("the recorded Herdr open response parses into an already open worktree", () => {
  const opened = parseWorktreeOpened(
    parseEnvelope(output({ stdout: JSON.stringify(HERDR_RESPONSES.open) })),
  );

  assert.equal(opened.type, "worktree_opened");
  assert.equal(opened.alreadyOpen, true);
  assert.equal(opened.workspaceId, "wH");
  assert.equal(
    opened.worktree.path,
    "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
  );
});

test("the recorded Herdr remove response parses into a removed worktree", () => {
  const removed = parseWorktreeRemoved(
    parseEnvelope(output({ stdout: JSON.stringify(HERDR_RESPONSES.remove) })),
  );

  assert.deepEqual(removed, {
    type: "worktree_removed",
    workspaceId: "wH",
    path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
    forced: false,
  });
});

test("a workspace id Herdr really issues carries letters, not only digits", () => {
  assert.equal(HERDR_RESPONSES.create.result.workspace.workspace_id, "wH");
  assert.match(HERDR_RESPONSES.list.result.source.source_workspace_id, /^w[0-9A-Za-z]{1,16}$/u);
});
