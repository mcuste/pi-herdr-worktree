import { type Static, type TSchema, Type } from "typebox";
import {
  type ParsedAbsolutePath,
  type ParsedBranchName,
  type ParsedLabel,
  type ParsedRevision,
  type ParsedWorkspaceId,
  parseAbsolutePath,
  parseBranchName,
  parseLabel,
  parseRevision,
  parseWorkspaceId,
} from "./argument.js";
import {
  type HerdrCapability,
  HerdrCapabilityResolver,
  HerdrUnavailableError,
} from "./capability.js";
import {
  CommandCancelledError,
  CommandInvocationError,
  type CommandResult,
  type CommandRunner,
  runCommand,
} from "./process.js";
import {
  parseEnvelope,
  parseWorktreeList,
  parseWorktreeOpened,
  parseWorktreeRemoved,
  type WorktreeInfo,
  type WorktreeListResult,
  type WorktreeOpenedResult,
  type WorktreeRemovedResult,
} from "./response.js";
import { findGitWorktree, readGitWorktrees } from "./worktree.js";

const BranchName = Type.String({
  minLength: 1,
  maxLength: 255,
  description: "Exact branch name. Leading options are rejected.",
});

const CheckoutPath = Type.String({
  minLength: 1,
  maxLength: 4096,
  description: "Absolute path of the worktree checkout.",
});

const WorkspaceLabel = Type.String({
  minLength: 1,
  maxLength: 120,
  description: "Single-line label shown for the workspace in the Herdr sidebar.",
});

const Focus = Type.Boolean({
  description: "Move the user's view to the new workspace. Defaults to false.",
});

const HerdrWorktreeParameters = Type.Union([
  Type.Object({ operation: Type.Literal("list") }, { additionalProperties: false }),
  Type.Object(
    {
      operation: Type.Literal("create"),
      branch: BranchName,
      base: Type.Optional(
        Type.String({
          minLength: 1,
          maxLength: 255,
          description: "Existing commit, branch, or tag the new branch starts from.",
        }),
      ),
      path: Type.Optional(CheckoutPath),
      label: Type.Optional(WorkspaceLabel),
      focus: Type.Optional(Focus),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("open"),
      path: Type.Optional(CheckoutPath),
      branch: Type.Optional(BranchName),
      label: Type.Optional(WorkspaceLabel),
      focus: Type.Optional(Focus),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      operation: Type.Literal("remove"),
      workspace_id: Type.String({
        minLength: 2,
        maxLength: 32,
        description: "Herdr workspace id of the worktree workspace to remove, such as `w4`.",
      }),
      force: Type.Optional(
        Type.Boolean({
          description: "Remove the checkout even when it holds uncommitted changes.",
        }),
      ),
    },
    { additionalProperties: false },
  ),
]);

type HerdrWorktreeParameters = Static<typeof HerdrWorktreeParameters>;
type HerdrWorktreeOperation = HerdrWorktreeParameters["operation"];

type ParsedOperation =
  | { readonly operation: "list" }
  | {
      readonly operation: "create";
      readonly branch: ParsedBranchName;
      readonly base: ParsedRevision | undefined;
      readonly path: ParsedAbsolutePath | undefined;
      readonly label: ParsedLabel | undefined;
      readonly focus: boolean;
    }
  | {
      readonly operation: "open";
      readonly path: ParsedAbsolutePath | undefined;
      readonly branch: ParsedBranchName | undefined;
      readonly label: ParsedLabel | undefined;
      readonly focus: boolean;
    }
  | {
      readonly operation: "remove";
      readonly workspaceId: ParsedWorkspaceId;
      readonly force: boolean;
    };

/** The complete set of `herdr` subcommands this extension is allowed to spawn. */
const HERDR_SUBCOMMANDS = ["worktree"] as const;

const HERDR_ACTIONS = ["list", "create", "open", "remove"] as const;

const HERDR_SWITCHES = ["--focus", "--no-focus", "--force"] as const;

const HERDR_VALUE_OPTIONS = [
  "--cwd",
  "--branch",
  "--base",
  "--path",
  "--label",
  "--workspace",
] as const;

declare const herdrValueBrand: unique symbol;

/** A value argument built from an already parsed value, never from raw caller text. */
type HerdrValue = string & { readonly [herdrValueBrand]: true };

type HerdrArgument =
  | (typeof HERDR_SUBCOMMANDS)[number]
  | (typeof HERDR_ACTIONS)[number]
  | (typeof HERDR_SWITCHES)[number]
  | (typeof HERDR_VALUE_OPTIONS)[number]
  | HerdrValue;

const subcommands: ReadonlySet<string> = new Set(HERDR_SUBCOMMANDS);
const actions: ReadonlySet<string> = new Set(HERDR_ACTIONS);
const switches: ReadonlySet<string> = new Set(HERDR_SWITCHES);
const valueOptions: ReadonlySet<string> = new Set(HERDR_VALUE_OPTIONS);

function value(parsed: string): HerdrValue {
  return parsed as HerdrValue;
}

interface TextContent {
  readonly type: "text";
  readonly text: string;
}

interface ToolResult<TDetails> {
  readonly content: readonly TextContent[];
  readonly details: TDetails;
}

interface ToolContext {
  readonly cwd: string;
  readonly ui?: {
    confirm(title: string, message: string): Promise<boolean>;
  };
}

type ToolTier = "read" | "write" | "exec";

type ToolApprovalDecision =
  | ToolTier
  | {
      readonly tier: ToolTier;
      readonly reason?: string;
      readonly policy?: "allow" | "deny" | "prompt";
    };

interface ToolDefinition<TParameters extends TSchema, TDetails> {
  readonly name: string;
  readonly label: string;
  readonly description: string;
  readonly parameters: TParameters;
  readonly approval: ToolApprovalDecision | ((args: unknown) => ToolApprovalDecision);
  readonly loadMode: "essential" | "discoverable";
  readonly concurrency?:
    | "shared"
    | "exclusive"
    | ((args: Partial<Static<TParameters>>) => "shared" | "exclusive");
  readonly executionMode?: "sequential" | "parallel";
  readonly formatApprovalDetails?: (args: unknown) => string | readonly string[] | undefined;
  execute(
    toolCallId: string,
    parameters: Static<TParameters>,
    signal: AbortSignal | undefined,
    onUpdate: unknown,
    context: ToolContext,
  ): Promise<ToolResult<TDetails>>;
}

export interface HerdrExtensionApi {
  registerTool<TParameters extends TSchema, TDetails>(
    definition: ToolDefinition<TParameters, TDetails>,
  ): void;
}

export interface HerdrExtensionDependencies {
  readonly runner?: CommandRunner;
  readonly capabilities?: HerdrCapabilityResolver;
}

interface CommandDetails {
  readonly executable: string;
  readonly args: readonly string[];
  readonly exitCode: number;
}

interface CapabilityDetails {
  readonly repositoryRoot: string;
  readonly herdrVersion: string;
  readonly cache: HerdrCapability["cache"];
}

interface ListDetails {
  readonly operation: "list";
  readonly capability: CapabilityDetails;
  readonly command: CommandDetails;
  readonly result: WorktreeListResult;
}

interface OpenDetails {
  readonly operation: "create" | "open";
  readonly capability: CapabilityDetails;
  readonly command: CommandDetails;
  readonly result: WorktreeOpenedResult;
}

interface RemoveDetails {
  readonly operation: "remove";
  readonly capability: CapabilityDetails;
  readonly command: CommandDetails;
  readonly result: WorktreeRemovedResult;
}

type HerdrWorktreeToolDetails = ListDetails | OpenDetails | RemoveDetails;

const repositoryQueues = new Map<string, Promise<void>>();

async function withRepositoryLock<T>(
  repositoryRoot: string,
  signal: AbortSignal | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const predecessor = repositoryQueues.get(repositoryRoot) ?? Promise.resolve();
  const { promise: releasePromise, resolve: release } = Promise.withResolvers<void>();
  const queueTail = predecessor.then(() => releasePromise);
  repositoryQueues.set(repositoryRoot, queueTail);

  await predecessor;
  try {
    if (signal?.aborted) {
      throw new CommandCancelledError("Herdr worktree operation");
    }
    return await operation();
  } finally {
    release();
    if (repositoryQueues.get(repositoryRoot) === queueTail) {
      repositoryQueues.delete(repositoryRoot);
    }
  }
}

function capabilityDetails(capability: HerdrCapability): CapabilityDetails {
  return {
    repositoryRoot: capability.repository.root,
    herdrVersion: capability.herdrVersion,
    cache: capability.cache,
  };
}

function commandDetails(result: CommandResult): CommandDetails {
  return { executable: result.command, args: result.args, exitCode: result.exitCode };
}

function parseOperationFrom(args: unknown): HerdrWorktreeOperation | undefined {
  if (!args || typeof args !== "object") {
    return undefined;
  }
  switch (Reflect.get(args, "operation")) {
    case "list":
      return "list";
    case "create":
      return "create";
    case "open":
      return "open";
    case "remove":
      return "remove";
    default:
      return undefined;
  }
}

function assertKnownFields(
  parameters: unknown,
  operation: HerdrWorktreeOperation,
  required: readonly string[],
  optional: readonly string[],
): asserts parameters is object {
  if (!parameters || typeof parameters !== "object" || Array.isArray(parameters)) {
    throw new Error(`Operation ${operation} requires an object request.`);
  }
  const present = Object.keys(parameters);
  const allowed = [...required, ...optional];
  const unexpected = present.filter((field) => !allowed.includes(field));
  if (unexpected.length > 0) {
    throw new Error(
      `Operation ${operation} does not accept ${unexpected.join(", ")}. Allowed fields: ${allowed.join(", ")}.`,
    );
  }
  const missing = required.filter((field) => !present.includes(field));
  if (missing.length > 0) {
    throw new Error(`Operation ${operation} requires ${missing.join(", ")}.`);
  }
}

function parseFocus(parameters: object): boolean {
  const focus = Reflect.get(parameters, "focus");
  if (focus === undefined || typeof focus === "boolean") {
    return focus === true;
  }
  throw new Error("focus must be a boolean.");
}

function parseForce(parameters: object): boolean {
  const force = Reflect.get(parameters, "force");
  if (force === undefined || typeof force === "boolean") {
    return force === true;
  }
  throw new Error("force must be a boolean.");
}

function optional<T>(parameters: object, field: string, parse: (raw: unknown) => T): T | undefined {
  const raw = Reflect.get(parameters, field);
  return raw === undefined ? undefined : parse(raw);
}

async function optionalAsync<T>(
  parameters: object,
  field: string,
  parse: (raw: unknown) => Promise<T>,
): Promise<T | undefined> {
  const raw = Reflect.get(parameters, field);
  return raw === undefined ? undefined : await parse(raw);
}

async function parseOperation(
  parameters: unknown,
  runner: CommandRunner,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<ParsedOperation> {
  const operation = parseOperationFrom(parameters);
  if (!operation) {
    throw new Error("Unknown Herdr worktree operation.");
  }

  switch (operation) {
    case "list":
      assertKnownFields(parameters, operation, ["operation"], []);
      return { operation };
    case "create": {
      assertKnownFields(
        parameters,
        operation,
        ["operation", "branch"],
        ["base", "path", "label", "focus"],
      );
      return {
        operation,
        branch: await parseBranchName(
          runner,
          Reflect.get(parameters, "branch"),
          "branch",
          cwd,
          signal,
        ),
        base: await optionalAsync(parameters, "base", (raw) =>
          parseRevision(runner, raw, "base", cwd, signal),
        ),
        path: optional(parameters, "path", (raw) => parseAbsolutePath(raw, "path")),
        label: optional(parameters, "label", (raw) => parseLabel(raw, "label")),
        focus: parseFocus(parameters),
      };
    }
    case "open": {
      assertKnownFields(parameters, operation, ["operation"], ["path", "branch", "label", "focus"]);
      const path = optional(parameters, "path", (raw) => parseAbsolutePath(raw, "path"));
      const branch = await optionalAsync(parameters, "branch", (raw) =>
        parseBranchName(runner, raw, "branch", cwd, signal),
      );
      if ((path === undefined) === (branch === undefined)) {
        throw new Error("Operation open requires exactly one of path or branch.");
      }
      return {
        operation,
        path,
        branch,
        label: optional(parameters, "label", (raw) => parseLabel(raw, "label")),
        focus: parseFocus(parameters),
      };
    }
    case "remove":
      assertKnownFields(parameters, operation, ["operation", "workspace_id"], ["force"]);
      return {
        operation,
        workspaceId: parseWorkspaceId(Reflect.get(parameters, "workspace_id"), "workspace_id"),
        force: parseForce(parameters),
      };
  }
}

function approvalFor(args: unknown): ToolApprovalDecision {
  const operation = parseOperationFrom(args);
  if (operation === "list") {
    return "read";
  }
  if (operation === "remove") {
    return {
      tier: "exec",
      policy: "prompt",
      reason: "Removing a worktree deletes its checkout and closes its Herdr workspace.",
    };
  }
  if (operation) {
    return "exec";
  }
  return { tier: "exec", policy: "deny", reason: "Unknown Herdr worktree operation." };
}

function concurrencyFor(args: Partial<HerdrWorktreeParameters>): "shared" | "exclusive" {
  return parseOperationFrom(args) === "list" ? "shared" : "exclusive";
}

function approvalDetails(args: unknown): readonly string[] | undefined {
  const operation = parseOperationFrom(args);
  if (!operation || !args || typeof args !== "object") {
    return undefined;
  }
  const lines = [`Operation: ${operation}`];
  for (const field of ["branch", "base", "path", "label", "workspace_id"]) {
    const raw = Reflect.get(args, field);
    if (raw !== undefined) {
      lines.push(`${field}: ${String(raw)}`);
    }
  }
  if (Reflect.get(args, "force") === true) {
    lines.push("force: discards uncommitted changes in the checkout");
  }
  return lines;
}

/**
 * Last line of defence before spawning `herdr`: the subcommand and action are fixed, every
 * option is from a closed list, and every value was parsed to reject a leading `-`. Herdr
 * does not accept `--flag=value`, so values travel as separate arguments.
 */
function assertFixedArguments(args: readonly HerdrArgument[]): void {
  const [subcommand, action] = args;
  if (!subcommand || !subcommands.has(subcommand)) {
    throw new Error(`Refusing to run an unknown Herdr subcommand: ${JSON.stringify(args[0])}.`);
  }
  if (!action || !actions.has(action)) {
    throw new Error(
      `Refusing to run an unknown Herdr worktree action: ${JSON.stringify(args[1])}.`,
    );
  }
  for (let index = 2; index < args.length; index += 1) {
    const argument = args[index];
    if (typeof argument !== "string" || !argument || argument.includes("\0")) {
      throw new Error(`Refusing to pass an unsafe Herdr argument: ${JSON.stringify(argument)}.`);
    }
    if (switches.has(argument)) {
      continue;
    }
    if (valueOptions.has(argument)) {
      const next = args[index + 1];
      if (typeof next !== "string" || !next || next.startsWith("-") || next.includes("\0")) {
        throw new Error(`Refusing to pass ${argument} without a safe value.`);
      }
      index += 1;
      continue;
    }
    throw new Error(`Refusing to pass ${JSON.stringify(argument)} to Herdr as an option.`);
  }
}

async function runHerdr(
  runner: CommandRunner,
  capabilities: HerdrCapabilityResolver,
  capability: HerdrCapability,
  args: readonly HerdrArgument[],
  signal: AbortSignal | undefined,
): Promise<{ result: CommandResult; payload: Record<string, unknown> }> {
  assertFixedArguments(args);
  let result: CommandResult;
  try {
    result = await runner("herdr", args, { cwd: capability.repository.root, signal });
  } catch (error) {
    if (error instanceof CommandInvocationError) {
      capabilities.forget(capability.repository.root);
      throw new HerdrUnavailableError(
        "The Herdr session was detected, but the `herdr` executable could not be started.",
        { cause: error },
      );
    }
    throw error;
  }

  // Exit 2 is a CLI syntax error: the argument vocabulary above and the installed CLI
  // disagree, which is a bug here rather than a rejected request.
  if (result.exitCode === 2) {
    capabilities.forget(capability.repository.root);
    throw new HerdrUnavailableError(
      `The installed Herdr CLI rejected the argument list: ${[result.stderr, result.stdout]
        .map((text) => text.trim())
        .filter(Boolean)
        .join("\n")}`,
    );
  }
  return { result, payload: parseEnvelope(result) };
}

function describeWorktree(worktree: WorktreeInfo): string {
  const branch = worktree.branch ?? "detached HEAD";
  const workspace = worktree.openWorkspaceId ? ` in workspace ${worktree.openWorkspaceId}` : "";
  const flags = [
    worktree.isLinkedWorktree ? "linked" : "main checkout",
    worktree.isPrunable ? "prunable" : undefined,
    worktree.isBare ? "bare" : undefined,
  ].filter(Boolean);
  return `${worktree.path} [${branch}]${workspace} (${flags.join(", ")})`;
}

function textResult<TDetails>(text: string, details: TDetails): ToolResult<TDetails> {
  return { content: [{ type: "text", text }], details };
}

async function assertGitWorktreeRegistered(
  runner: CommandRunner,
  cwd: string,
  signal: AbortSignal | undefined,
  path: string,
  branch: string | null,
  label: string,
): Promise<void> {
  const entries = await readGitWorktrees(runner, cwd, signal);
  const entry = findGitWorktree(entries, path);
  if (!entry) {
    throw new Error(`Git does not list ${JSON.stringify(path)} as a worktree of this repository.`);
  }
  if (branch !== null && entry.branch !== branch) {
    throw new Error(
      `${label} reports branch ${JSON.stringify(branch)}, but Git has ${JSON.stringify(entry.branch)} checked out there.`,
    );
  }
}

function focusSwitch(focus: boolean): HerdrArgument {
  return focus ? "--focus" : "--no-focus";
}

export function registerHerdrWorktreeTools(
  pi: HerdrExtensionApi,
  dependencies: HerdrExtensionDependencies = {},
): void {
  const runner = dependencies.runner ?? runCommand;
  const capabilities = dependencies.capabilities ?? new HerdrCapabilityResolver(runner);

  pi.registerTool<typeof HerdrWorktreeParameters, HerdrWorktreeToolDetails>({
    name: "herdr_worktree",
    label: "Herdr worktree",
    description:
      "List, create, open, and remove Herdr Git worktree workspaces for the current repository, with checked arguments and verified results.",
    parameters: HerdrWorktreeParameters,
    approval: approvalFor,
    formatApprovalDetails: approvalDetails,
    loadMode: "discoverable",
    concurrency: concurrencyFor,
    executionMode: "sequential",
    async execute(_toolCallId, parameters, signal, _onUpdate, context) {
      const capability = await capabilities.ensure(context.cwd, signal);
      const root = capability.repository.root;
      const operation = await parseOperation(parameters, runner, root, signal);

      switch (operation.operation) {
        case "list": {
          const { result, payload } = await runHerdr(
            runner,
            capabilities,
            capability,
            ["worktree", "list", "--cwd", value(root)],
            signal,
          );
          const list = parseWorktreeList(payload);
          const lines = list.worktrees.map((worktree) => `- ${describeWorktree(worktree)}`);
          const body = lines.length > 0 ? lines.join("\n") : "No worktrees are registered.";
          return textResult(`${list.source.repoName} (${list.source.repoRoot})\n${body}`, {
            operation: "list",
            capability: capabilityDetails(capability),
            command: commandDetails(result),
            result: list,
          });
        }
        case "create":
          return withRepositoryLock(root, signal, async () => {
            const existing = await readGitWorktrees(runner, root, signal);
            if (existing.some((entry) => entry.branch === operation.branch)) {
              throw new Error(
                `Branch ${JSON.stringify(operation.branch)} is already checked out in a worktree of this repository. Open it instead of creating it.`,
              );
            }
            if (operation.path && findGitWorktree(existing, operation.path)) {
              throw new Error(
                `${JSON.stringify(operation.path)} is already a worktree of this repository.`,
              );
            }

            const args: HerdrArgument[] = [
              "worktree",
              "create",
              "--cwd",
              value(root),
              "--branch",
              value(operation.branch),
            ];
            if (operation.base) {
              args.push("--base", value(operation.base));
            }
            if (operation.path) {
              args.push("--path", value(operation.path));
            }
            if (operation.label) {
              args.push("--label", value(operation.label));
            }
            args.push(focusSwitch(operation.focus));

            const { result, payload } = await runHerdr(
              runner,
              capabilities,
              capability,
              args,
              signal,
            );
            const created = parseWorktreeOpened(payload);
            if (created.type !== "worktree_created") {
              throw new Error(
                `Herdr answered a create request with ${JSON.stringify(created.type)}.`,
              );
            }
            if (created.worktree.branch !== operation.branch) {
              throw new Error(
                `Herdr created the worktree on branch ${JSON.stringify(created.worktree.branch)} instead of ${JSON.stringify(operation.branch)}.`,
              );
            }
            if (!created.worktree.isLinkedWorktree) {
              throw new Error("Herdr reported the main checkout instead of a new linked worktree.");
            }
            if (operation.path && created.worktree.path !== operation.path) {
              throw new Error(
                `Herdr created the worktree at ${JSON.stringify(created.worktree.path)} instead of ${JSON.stringify(operation.path)}.`,
              );
            }
            await assertGitWorktreeRegistered(
              runner,
              root,
              signal,
              created.worktree.path,
              created.worktree.branch,
              "Herdr",
            );
            return textResult(
              `Created ${describeWorktree(created.worktree)}\nWorkspace ${created.workspaceId}, tab ${created.tabId}, pane ${created.rootPaneId}`,
              {
                operation: "create",
                capability: capabilityDetails(capability),
                command: commandDetails(result),
                result: created,
              },
            );
          });
        case "open":
          return withRepositoryLock(root, signal, async () => {
            const args: HerdrArgument[] = ["worktree", "open", "--cwd", value(root)];
            if (operation.path) {
              args.push("--path", value(operation.path));
            }
            if (operation.branch) {
              args.push("--branch", value(operation.branch));
            }
            if (operation.label) {
              args.push("--label", value(operation.label));
            }
            args.push(focusSwitch(operation.focus));

            const { result, payload } = await runHerdr(
              runner,
              capabilities,
              capability,
              args,
              signal,
            );
            const opened = parseWorktreeOpened(payload);
            if (opened.type !== "worktree_opened") {
              throw new Error(
                `Herdr answered an open request with ${JSON.stringify(opened.type)}.`,
              );
            }
            if (operation.branch && opened.worktree.branch !== operation.branch) {
              throw new Error(
                `Herdr opened branch ${JSON.stringify(opened.worktree.branch)} instead of ${JSON.stringify(operation.branch)}.`,
              );
            }
            if (operation.path && opened.worktree.path !== operation.path) {
              throw new Error(
                `Herdr opened ${JSON.stringify(opened.worktree.path)} instead of ${JSON.stringify(operation.path)}.`,
              );
            }
            await assertGitWorktreeRegistered(
              runner,
              root,
              signal,
              opened.worktree.path,
              opened.worktree.branch,
              "Herdr",
            );
            const prefix = opened.alreadyOpen ? "Already open:" : "Opened";
            return textResult(
              `${prefix} ${describeWorktree(opened.worktree)}\nWorkspace ${opened.workspaceId}, tab ${opened.tabId}, pane ${opened.rootPaneId}`,
              {
                operation: "open",
                capability: capabilityDetails(capability),
                command: commandDetails(result),
                result: opened,
              },
            );
          });
        case "remove":
          return withRepositoryLock(root, signal, async () => {
            const { payload: listPayload } = await runHerdr(
              runner,
              capabilities,
              capability,
              ["worktree", "list", "--cwd", value(root)],
              signal,
            );
            const list = parseWorktreeList(listPayload);
            const target = list.worktrees.find(
              (worktree) => worktree.openWorkspaceId === operation.workspaceId,
            );
            if (!target) {
              throw new Error(
                `Workspace ${JSON.stringify(operation.workspaceId)} does not hold a worktree of ${JSON.stringify(list.source.repoRoot)}.`,
              );
            }
            if (!target.isLinkedWorktree) {
              throw new Error(
                `Workspace ${JSON.stringify(operation.workspaceId)} holds the main checkout at ${JSON.stringify(target.path)}, which cannot be removed.`,
              );
            }
            if (target.path === capability.repository.root) {
              throw new Error("remove cannot remove the repository the tool is running in.");
            }

            const confirmed = await context.ui?.confirm(
              `Remove Herdr worktree ${target.path}?`,
              operation.force
                ? "This deletes the checkout even if it holds uncommitted changes, and closes its Herdr workspace."
                : "This deletes the checkout and closes its Herdr workspace.",
            );
            if (!confirmed) {
              throw new Error("Removing a worktree requires explicit user confirmation.");
            }

            const args: HerdrArgument[] = [
              "worktree",
              "remove",
              "--workspace",
              value(operation.workspaceId),
            ];
            if (operation.force) {
              args.push("--force");
            }

            const { result, payload } = await runHerdr(
              runner,
              capabilities,
              capability,
              args,
              signal,
            );
            const removed = parseWorktreeRemoved(payload);
            if (removed.workspaceId !== operation.workspaceId) {
              throw new Error(
                `Herdr removed workspace ${JSON.stringify(removed.workspaceId)} instead of ${JSON.stringify(operation.workspaceId)}.`,
              );
            }
            if (removed.path !== target.path) {
              throw new Error(
                `Herdr removed ${JSON.stringify(removed.path)} instead of ${JSON.stringify(target.path)}.`,
              );
            }
            const remaining = await readGitWorktrees(runner, root, signal);
            if (findGitWorktree(remaining, removed.path)) {
              throw new Error(
                `Herdr reported ${JSON.stringify(removed.path)} removed, but Git still lists it as a worktree.`,
              );
            }
            return textResult(
              `Removed ${removed.path} and closed workspace ${removed.workspaceId}${removed.forced ? " (forced)" : ""}.`,
              {
                operation: "remove",
                capability: capabilityDetails(capability),
                command: commandDetails(result),
                result: removed,
              },
            );
          });
      }
    },
  });
}
