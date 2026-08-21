import assert from "node:assert/strict";
import { test } from "node:test";
import { HerdrCapabilityResolver, HerdrUnavailableError } from "../dist/capability.js";
import { CommandInvocationError } from "../dist/process.js";

const repositoryRoot = "/virtual/repository";
const managedSession = { HERDR_ENV: "1" };

function ok(command, args, stdout) {
  return { command, args, exitCode: 0, stdout, stderr: "" };
}

function createRunner({
  version = "herdr 0.8.2\n",
  topLevel,
  gitExitCode = 0,
  herdrUnspawnable = false,
} = {}) {
  const calls = [];
  // Mutable so a test can change the installation between two detections.
  const installed = { version };
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    if (command === "git") {
      if (gitExitCode !== 0) {
        return { command, args, exitCode: gitExitCode, stdout: "", stderr: "not a git repository" };
      }
      return ok(command, args, topLevel ?? `${repositoryRoot}\n${repositoryRoot}/.git\n`);
    }
    if (command === "herdr") {
      if (herdrUnspawnable) {
        throw new CommandInvocationError(
          "herdr",
          "Unable to execute herdr: spawn ENOENT",
          "ENOENT",
        );
      }
      return ok(command, args, installed.version);
    }
    throw new Error(`unexpected command ${command}`);
  };
  return { runner, calls, installed };
}

/** Moved by hand, so the cache lifetime does not depend on real time. */
function createClock(start = 1_700_000_000_000) {
  const clock = { now: start, advance: (milliseconds) => (clock.now += milliseconds) };
  return clock;
}

const CACHE_LIFETIME_MS = 10 * 60 * 1000;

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

test("forget drops every directory that resolved to the same repository", async () => {
  const { runner } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await resolver.ensure(`${repositoryRoot}/src`);
  await resolver.ensure(`${repositoryRoot}/docs`);
  assert.equal((await resolver.ensure(`${repositoryRoot}/src`)).cache, "memory");

  resolver.forget(`${repositoryRoot}/src`);

  assert.equal((await resolver.ensure(`${repositoryRoot}/docs`)).cache, "detected");
  assert.equal((await resolver.ensure(`${repositoryRoot}/src`)).cache, "detected");
});

test("forget by the repository root drops a subdirectory that was cached under it", async () => {
  const { runner } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await resolver.ensure(`${repositoryRoot}/src`);
  resolver.forget(repositoryRoot);

  assert.equal((await resolver.ensure(`${repositoryRoot}/src`)).cache, "detected");
});

test("a capability held past the cache lifetime is detected again", async () => {
  const { runner } = createRunner();
  const clock = createClock();
  const resolver = new HerdrCapabilityResolver(runner, managedSession, () => clock.now);

  await resolver.ensure(repositoryRoot);
  clock.advance(CACHE_LIFETIME_MS - 1);
  assert.equal((await resolver.ensure(repositoryRoot)).cache, "memory");

  clock.advance(2);

  assert.equal((await resolver.ensure(repositoryRoot)).cache, "detected");
});

test("a Herdr downgraded while the capability was cached is caught once it expires", async () => {
  const { runner, installed } = createRunner();
  const clock = createClock();
  const resolver = new HerdrCapabilityResolver(runner, managedSession, () => clock.now);

  await resolver.ensure(repositoryRoot);
  installed.version = "herdr 0.7.9\n";
  assert.equal((await resolver.ensure(repositoryRoot)).herdrVersion, "0.8.2");

  clock.advance(CACHE_LIFETIME_MS + 1);

  await assert.rejects(resolver.ensure(repositoryRoot), /0\.8\.2 or newer is required/u);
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

test("a herdr that cannot be started is reported as an unavailable CLI", async () => {
  const { runner } = createRunner({ herdrUnspawnable: true });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), (error) => {
    assert.ok(error instanceof HerdrUnavailableError);
    assert.match(error.message, /Install `herdr` and ensure it is on PATH/u);
    return true;
  });
});

test("a failed detection is not remembered, so the next call tries again", async () => {
  const { runner, calls } = createRunner({ herdrUnspawnable: true });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await assert.rejects(resolver.ensure(repositoryRoot), HerdrUnavailableError);
  await assert.rejects(resolver.ensure(repositoryRoot), HerdrUnavailableError);

  assert.equal(calls.filter(([command]) => command === "herdr").length, 2);
});

const UNAVAILABLE_RETRY_MS = 5 * 60 * 1000;

test("tryEnsure returns the capability inside a Herdr session", async () => {
  const { runner } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  const capability = await resolver.tryEnsure(repositoryRoot);

  assert.equal(capability.repository.root, repositoryRoot);
  assert.equal(capability.cache, "detected");
});

test("tryEnsure outside a Herdr session runs nothing and returns undefined", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, {});

  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  assert.equal(calls.length, 0);
});

test("tryEnsure holds a failure for the retry window", async () => {
  const { runner, calls } = createRunner({ gitExitCode: 128 });
  const clock = createClock();
  const resolver = new HerdrCapabilityResolver(runner, managedSession, () => clock.now);

  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  assert.equal(calls.length, 1);

  clock.advance(UNAVAILABLE_RETRY_MS - 1);
  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  assert.equal(calls.length, 1);

  clock.advance(2);
  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  assert.equal(calls.length, 2);
});

test("forget clears a held failure so the next tryEnsure detects again", async () => {
  const { runner, calls } = createRunner({ gitExitCode: 128 });
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);
  resolver.forget(repositoryRoot);
  assert.equal(await resolver.tryEnsure(repositoryRoot), undefined);

  assert.equal(calls.length, 2);
});

test("a capability detected by tryEnsure is served from memory afterwards", async () => {
  const { runner, calls } = createRunner();
  const resolver = new HerdrCapabilityResolver(runner, managedSession);

  await resolver.tryEnsure(`${repositoryRoot}/src`);
  const cached = await resolver.ensure(repositoryRoot);

  assert.equal(cached.cache, "memory");
  assert.equal(calls.length, 2);
});
