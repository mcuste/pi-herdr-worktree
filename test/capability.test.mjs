import assert from "node:assert/strict";
import { test } from "node:test";
import { HerdrCapabilityResolver, HerdrUnavailableError } from "../dist/capability.js";

const repositoryRoot = "/virtual/repository";
const managedSession = { HERDR_ENV: "1" };

function ok(command, args, stdout) {
  return { command, args, exitCode: 0, stdout, stderr: "" };
}

function createRunner({ version = "herdr 0.8.2\n", topLevel, gitExitCode = 0 } = {}) {
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") {
      if (gitExitCode !== 0) {
        return { command, args, exitCode: gitExitCode, stdout: "", stderr: "not a git repository" };
      }
      return ok(command, args, topLevel ?? `${repositoryRoot}\n${repositoryRoot}/.git\n`);
    }
    if (command === "herdr") {
      return ok(command, args, version);
    }
    throw new Error(`unexpected command ${command}`);
  };
  return { runner, calls };
}

test("a managed session inside a Git repository resolves the capability", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  const capability = await resolver.ensure(repositoryRoot);

  assert.equal(capability.repository.root, repositoryRoot);
  assert.equal(capability.repository.gitDir, `${repositoryRoot}/.git`);
  assert.equal(capability.herdrVersion, "0.8.2");
  assert.equal(capability.cache, "detected");
  assert.deepEqual(calls[0], ["git", "rev-parse", "--show-toplevel", "--absolute-git-dir"]);
  assert.deepEqual(calls[1], ["herdr", "--version"]);
});

test("a second call inside the same repository is served from memory", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await resolver.ensure(repositoryRoot);
  const cached = await resolver.ensure(repositoryRoot);

  assert.equal(cached.cache, "memory");
  assert.equal(calls.length, 2);
});

test("forget drops every entry for the repository", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await resolver.ensure(`${repositoryRoot}/src`);
  resolver.forget(`${repositoryRoot}/src`);
  await resolver.ensure(`${repositoryRoot}/src`);

  assert.equal(calls.length, 4);
});

test("a session outside Herdr is rejected before anything runs", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, {});

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.ok(error instanceof HerdrUnavailableError);
    assert.match(error.message, /only run inside a Herdr-managed pane/u);
    return true;
  });
  assert.equal(calls.length, 0);
});

test("HERDR_ENV set to anything other than 1 is not a managed session", async () => {
  const { runner } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, { HERDR_ENV: "0" });

  await assert.rejects(resolver.ensure(repositoryRoot), HerdrUnavailableError);
});

test("a directory outside a Git work tree is rejected", async () => {
  const { runner } = createRunner({ gitExitCode: 128 });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.ok(error instanceof HerdrUnavailableError);
    assert.match(error.message, /require a Git work tree/u);
    return true;
  });
});

test("a relative repository path is rejected", async () => {
  const { runner } = createRunner({ topLevel: "relative/root\nrelative/root/.git\n" });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.match(error.message, /invalid repository location/u);
    return true;
  });
});

test("a relative Git directory is rejected", async () => {
  const { runner } = createRunner({ topLevel: `${repositoryRoot}\n.git\n` });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.match(error.message, /invalid repository location/u);
    return true;
  });
});

test("a Herdr older than the supported minimum is rejected", async () => {
  const { runner } = createRunner({ version: "herdr 0.8.1\n" });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.ok(error instanceof HerdrUnavailableError);
    assert.match(error.message, /0\.8\.2 or newer is required, but 0\.8\.1 is installed/u);
    return true;
  });
});

test("a newer Herdr is accepted", async () => {
  for (const version of ["herdr 0.8.3", "herdr 0.9.0", "1.0.0"]) {
    const { runner } = createRunner({ version: `${version}\n` });
    const resolver = new HerdrCapabilityResolver(runner, managedSession);
    const capability = await resolver.ensure(repositoryRoot);
    assert.equal(capability.herdrVersion, version.replace("herdr ", ""));
  }
});

test("unreadable version output is rejected", async () => {
  const { runner } = createRunner({ version: "not a version\n" });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.match(error.message, /Unable to read the Herdr version/u);
    return true;
  });
});
