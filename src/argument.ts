import { isAbsolute, normalize } from "node:path";
import { CommandCancelledError, type CommandRunner, runChecked } from "./process.js";

export const MAX_BRANCH_NAME_LENGTH = 255;
export const MAX_PATH_LENGTH = 4096;
export const MAX_LABEL_LENGTH = 120;
export const MAX_WORKSPACE_ID_LENGTH = 32;

declare const branchNameBrand: unique symbol;
declare const revisionBrand: unique symbol;
declare const absolutePathBrand: unique symbol;
declare const labelBrand: unique symbol;
declare const workspaceIdBrand: unique symbol;

/** A branch name that passed syntax checks and `git check-ref-format --branch`. */
export type ParsedBranchName = string & { readonly [branchNameBrand]: true };

/** A revision that `git rev-parse --verify` resolved to a commit. */
export type ParsedRevision = string & { readonly [revisionBrand]: true };

export type ParsedAbsolutePath = string & { readonly [absolutePathBrand]: true };

export type ParsedLabel = string & { readonly [labelBrand]: true };

export type ParsedWorkspaceId = string & { readonly [workspaceIdBrand]: true };

/**
 * Every value that may become a command argument. A plain string is not a member, so unparsed
 * text cannot reach a spawned command.
 */
export type ParsedArgumentValue =
  | ParsedAbsolutePath
  | ParsedBranchName
  | ParsedLabel
  | ParsedRevision
  | ParsedWorkspaceId;

/**
 * Rejects values that could turn into a command-line option or split an argument before
 * Git or Herdr ever sees them.
 */
function hasSafeArgumentSyntax(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim() &&
    !value.startsWith("-") &&
    !value.includes("\0")
  );
}

function hasSafeBranchSyntax(value: unknown): value is string {
  return hasSafeArgumentSyntax(value, MAX_BRANCH_NAME_LENGTH);
}

export async function parseBranchName(
  runner: CommandRunner,
  value: unknown,
  label: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<ParsedBranchName> {
  if (!hasSafeBranchSyntax(value)) {
    throw new Error(`${label} is not a safe branch name: ${JSON.stringify(value)}.`);
  }

  try {
    await runChecked(
      runner,
      "git",
      ["check-ref-format", "--branch", value],
      { cwd, signal },
      `${label} is not a valid Git branch name`,
    );
  } catch (error) {
    if (error instanceof CommandCancelledError) {
      throw error;
    }
    throw new Error(`${label} is not a valid Git branch name: ${JSON.stringify(value)}.`, {
      cause: error,
    });
  }
  return value as ParsedBranchName;
}

/** A base for a new worktree only has to resolve to a commit, so tags and SHAs are allowed. */
export async function parseRevision(
  runner: CommandRunner,
  value: unknown,
  label: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<ParsedRevision> {
  if (!hasSafeArgumentSyntax(value, MAX_BRANCH_NAME_LENGTH)) {
    throw new Error(`${label} is not a safe Git revision: ${JSON.stringify(value)}.`);
  }

  try {
    await runChecked(
      runner,
      "git",
      ["rev-parse", "--verify", "--quiet", `${value}^{commit}`],
      { cwd, signal },
      `${label} does not resolve to a commit`,
    );
  } catch (error) {
    if (error instanceof CommandCancelledError) {
      throw error;
    }
    throw new Error(`${label} does not resolve to a commit: ${JSON.stringify(value)}.`, {
      cause: error,
    });
  }
  return value as ParsedRevision;
}

export function parseAbsolutePath(value: unknown, label: string): ParsedAbsolutePath {
  if (!hasSafeArgumentSyntax(value, MAX_PATH_LENGTH)) {
    throw new Error(`${label} is not a safe path: ${JSON.stringify(value)}.`);
  }
  if (!isAbsolute(value)) {
    throw new Error(`${label} must be an absolute path: ${JSON.stringify(value)}.`);
  }
  const normalized = normalize(value).replace(/\/+$/u, "");
  if (!normalized || !isAbsolute(normalized)) {
    throw new Error(`${label} does not normalise to an absolute path: ${JSON.stringify(value)}.`);
  }
  return normalized as ParsedAbsolutePath;
}

/** A label is display text, so it only has to stay a single argument on one line. */
export function parseLabel(value: unknown, label: string): ParsedLabel {
  if (!hasSafeArgumentSyntax(value, MAX_LABEL_LENGTH) || /[\n\r]/u.test(value)) {
    throw new Error(`${label} must be single-line text without leading options.`);
  }
  return value as ParsedLabel;
}

export function parseWorkspaceId(value: unknown, label: string): ParsedWorkspaceId {
  if (
    !hasSafeArgumentSyntax(value, MAX_WORKSPACE_ID_LENGTH) ||
    !/^w[0-9A-Za-z]{1,16}$/u.test(value)
  ) {
    throw new Error(`${label} is not a Herdr workspace id: ${JSON.stringify(value)}.`);
  }
  return value as ParsedWorkspaceId;
}
