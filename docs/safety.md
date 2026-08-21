# Safety model

The tool assumes the model may request anything the schema allows, including hostile values. Four
layers stand between a tool call and the repository.

## 1. Closed schema

Parameters are a TypeBox union with `additionalProperties: false` on every variant. Parsing happens
before anything runs and rejects unknown operations, unknown fields, missing fields, NUL bytes,
multi-line labels, relative paths, and an `open` that names both a path and a branch.

Branch names are length-bounded, must not start with `-`, and are validated with
`git check-ref-format --branch`. A `base` must resolve to a commit. A workspace id must match
Herdr's `w<number>` shape.

## 2. Fixed argument arrays

`git` and `herdr` are invoked with argument arrays. No shell command string is ever built, so there
is nothing to quote or escape.

Herdr's CLI does not accept `--flag=value`, so a value cannot be fused to its flag the way Graphite
allows. Every value is therefore its own argument, and the parser rejects any value that starts
with `-` before it is ever placed next to a flag.

Each parser returns a distinct branded type, and an argument array only accepts a fixed literal or
one of those branded types. A plain `string` does not fit, so unparsed text cannot reach a spawned
command. The repository root is parsed the same way when Git reports it.

A final check before spawning still walks the argument list: the subcommand and action must come
from a closed list, every flag must be a known switch or value option, and every value option must
be followed by a value that does not look like a flag. The types make this check redundant, so it
stays as a second line of defence.

## 3. Preconditions and postconditions

Herdr reports what it did. Git is asked independently whether the repository really changed that
way.

- `create` refuses a branch that is already checked out in a worktree and a path that is already a
  worktree. Afterwards the new checkout must appear in `git worktree list --porcelain`, on the
  requested branch, marked by Herdr as a linked worktree.
- `open` must return the worktree that was asked for, and Git must list that path.
- `remove` refuses a workspace that does not hold a linked worktree of this repository, refuses the
  main checkout, and requires user confirmation. Afterwards the path must be gone from
  `git worktree list --porcelain`.
- A result type that does not match the request, such as a `worktree_created` answer to an `open`,
  is treated as a failure.

If a check fails, the tool reports an uncertain result. It never retries a mutation.

Mutations are serialized per repository inside the extension process, so two calls cannot race on
the same worktree list.

## 4. Host approval and focus

Oh My Pi resolves approval and concurrency from the operation: `list` is a shared read, everything
else is an exclusive execute, and `remove` forces a prompt. Pi has no such mapping and uses its
conservative sequential fallback.

Focus is off by default. Every `create` and `open` passes `--no-focus` unless the caller sets
`focus: true`, so background work does not move the user's view.

The approval prompt is built before the request is parsed, so it shows raw values. Each value is
put on one line and truncated first, so a value cannot forge the lines around it.

## Session detection

The first tool call verifies that:

1. `HERDR_ENV` is `1`, which Herdr sets in every managed pane. Without it there is no session to
   talk to, and the tool must not reach into a session it is not part of.
2. The working directory belongs to a Git work tree with absolute repository paths.
3. `herdr --version` reports 0.8.2 or newer.

The result is held in memory for ten minutes and never written to disk. A Herdr session is a
property of the running process, not of the repository, so caching it in the repository would
outlive the fact it records. Nothing in the repository changes.

## Abort handling

Every child process receives the host's abort signal, so a cancelled tool call terminates `git` and
`herdr` instead of leaving them running. Output is capped at 2 MB per command, and passing the cap
is reported as a size limit rather than a missing executable.
