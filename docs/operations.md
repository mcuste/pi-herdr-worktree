# Operations reference

The extension registers one tool, `herdr_worktree`. Its parameters are a closed union: the
`operation` field picks a variant, and each variant accepts only its own fields. Unknown
operations, unknown fields, and missing fields are rejected before any command runs.

Every command runs with the repository root as its working directory, and every operation that
opens a workspace passes `--no-focus` unless `focus` is `true`.

## `list`

No fields. Runs `herdr worktree list --cwd <repository root>`.

Reports every worktree of the current repository: its checkout path, its branch, the Herdr
workspace holding it, and whether it is the main checkout or a linked worktree. Read-only. Oh My Pi
treats it as a `read` operation and allows it to run concurrently with other reads.

## `create`

| Field | Type | Required |
| --- | --- | --- |
| `branch` | New branch name | yes |
| `base` | Commit, branch, or tag the branch starts from | no |
| `path` | Absolute path for the checkout | no |
| `label` | Single-line workspace label | no |
| `focus` | Move the user's view to the new workspace | no, defaults to `false` |

Runs `herdr worktree create` with each value as a separate argument. Without `path`, Herdr places
the checkout under its own worktree directory.

Before running, the tool reads `git worktree list --porcelain` and refuses a `branch` that is
already checked out in a worktree, or a `path` that is already a worktree of this repository.

After running, it requires that Herdr reported a `worktree_created` result, on the requested branch
and at the requested path, marked as a linked worktree, and that Git lists that path as a worktree
with that branch checked out.

## `open`

| Field | Type | Required |
| --- | --- | --- |
| `path` | Absolute path of an existing checkout | exactly one of `path` or `branch` |
| `branch` | Branch of an existing worktree | exactly one of `path` or `branch` |
| `label` | Single-line workspace label | no |
| `focus` | Move the user's view to the workspace | no, defaults to `false` |

Runs `herdr worktree open`. Passing both `path` and `branch`, or neither, is rejected.

After running, it requires that Herdr reported a `worktree_opened` result matching the requested
path or branch, and that Git lists that path as a worktree. A worktree that already had a workspace
is reported as already open.

## `remove`

| Field | Type | Required |
| --- | --- | --- |
| `workspace_id` | Herdr workspace id, such as `w4` | yes |
| `force` | Remove the checkout even with uncommitted changes | no, defaults to `false` |

Runs `herdr worktree remove --workspace <id>`, adding `--force` only when asked.

Before running, the tool lists the repository's worktrees and requires that `workspace_id` holds a
linked worktree of this repository. It refuses the main checkout and the repository it is running
in. It then asks the user to confirm, and stops if they decline.

After running, it requires that Herdr removed the workspace and path it was asked about, and that
Git no longer lists that path as a worktree.

## Limits

- Branch names: 1 to 255 characters, validated with `git check-ref-format --branch`, cannot start
  with `-`.
- A `base` must resolve to a commit, checked with `git rev-parse --verify <base>^{commit}`.
- Paths: absolute, 1 to 4096 characters, normalised, cannot start with `-`.
- Labels: 1 to 120 characters, single line, cannot start with `-`.
- Workspace ids: `w` followed by 1 to 16 letters or digits.
- NUL bytes and untrimmed values are rejected everywhere.

## Excluded commands

| Command group | Why it is not exposed |
| --- | --- |
| `herdr workspace`, `herdr tab`, `herdr pane`, `herdr agent` | Terminal layout and agent control, not worktree management |
| `herdr session`, `herdr server`, `herdr update` | Can stop the user's session and every process running in it |
| `herdr config`, `herdr channel`, `herdr integration` | Change the user's installation, not the repository |

The model handles these through the normal Herdr workflow, with whatever approval the user
requires.
