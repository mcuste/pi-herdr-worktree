import assert from "node:assert/strict";
import { test } from "node:test";
import { HERDR_PROMPT_NOTE } from "../dist/guidance.js";
import { registerHerdrWorktreeTools } from "../dist/tools.js";

const capability = {
  repository: { root: "/virtual/repository", gitDir: "/virtual/repository/.git" },
  herdrVersion: "0.8.2",
  cache: "memory",
};

function registerWith(tryEnsure) {
  const calls = [];
  let handler;
  const tools = [];
  registerHerdrWorktreeTools(
    {
      registerTool(definition) {
        tools.push(definition.name);
      },
      on(event, registered) {
        assert.equal(event, "before_agent_start");
        handler = registered;
      },
    },
    {
      runner: async () => {
        throw new Error("the guidance handler must not run commands itself");
      },
      capabilities: {
        async tryEnsure(cwd, signal) {
          calls.push([cwd, signal]);
          return tryEnsure(cwd);
        },
      },
    },
  );
  assert.deepEqual(tools, ["herdr_worktree"]);
  assert.equal(typeof handler, "function");
  return { calls, handler };
}

test("a Herdr session appends the note once", async () => {
  const { calls, handler } = registerWith(() => capability);
  const signal = new AbortController().signal;

  const result = await handler({ systemPrompt: "Base prompt." }, { cwd: "/repo/sub", signal });
  assert.equal(result.systemPrompt, `Base prompt.\n\n${HERDR_PROMPT_NOTE}`);
  assert.deepEqual(calls, [["/repo/sub", signal]]);

  assert.equal(
    await handler({ systemPrompt: result.systemPrompt }, { cwd: "/repo/sub", signal }),
    undefined,
  );
  assert.equal(calls.length, 1);
});

test("a session without Herdr keeps the prompt unchanged", async () => {
  const { calls, handler } = registerWith(() => undefined);

  assert.equal(await handler({ systemPrompt: "Base prompt." }, { cwd: "/repo" }), undefined);
  assert.deepEqual(calls, [["/repo", undefined]]);
});

test("a missing context falls back to the process directory", async () => {
  const { calls, handler } = registerWith(() => undefined);

  assert.equal(await handler({ systemPrompt: "Base prompt." }), undefined);
  assert.deepEqual(calls, [[process.cwd(), undefined]]);
});

test("a prompt without text is left alone", async () => {
  const { calls, handler } = registerWith(() => capability);

  assert.equal(await handler({}, { cwd: "/repo" }), undefined);
  assert.equal(await handler(undefined, { cwd: "/repo" }), undefined);
  assert.deepEqual(calls, []);
});

test("the note names the tool and stays a single paragraph", () => {
  assert.match(HERDR_PROMPT_NOTE, /herdr_worktree/u);
  assert.ok(!HERDR_PROMPT_NOTE.includes("\n"));
});

test("a host without the event still registers the tool", () => {
  const tools = [];
  registerHerdrWorktreeTools(
    {
      registerTool(definition) {
        tools.push(definition.name);
      },
    },
    { capabilities: { async tryEnsure() {} } },
  );
  assert.deepEqual(tools, ["herdr_worktree"]);
});
