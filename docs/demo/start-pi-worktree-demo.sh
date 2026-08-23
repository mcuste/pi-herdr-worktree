#!/usr/bin/env bash
set -euo pipefail

project_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
fixture="/Users/mcuste/pi-herdr-worktree-demo"
if [[ -e "$fixture" ]]; then
  printf 'Demo fixture already exists: %s\n' "$fixture" >&2
  exit 1
fi
mkdir "$fixture"
fixture_root=$(cd -- "$fixture" && pwd -P)
cleanup() {
  local id path
  if [[ -d "$fixture/.git" ]]; then
    while IFS= read -r line; do
      case "$line" in
      "worktree "*) path=${line#worktree } ;;
      "branch refs/heads/demo/pi-worktree") git -C "$fixture" worktree remove --force "$path" >/dev/null 2>&1 || true ;;
      esac
    done < <(git -C "$fixture" worktree list --porcelain)
  fi
  while IFS= read -r id; do
    herdr workspace close "$id" >/dev/null 2>&1 || true
  done < <(herdr workspace list | node -e '
    const root = process.argv[1];
    const input = require("node:fs").readFileSync(0, "utf8");
    if (input) {
      for (const workspace of JSON.parse(input).result.workspaces) {
        if (workspace.worktree?.repo_root === root && !workspace.worktree.is_linked_worktree) {
          console.log(workspace.workspace_id);
        }
      }
    }
  ' "$fixture_root")
  rm -rf "$fixture"
}
trap cleanup EXIT
trap 'exit 130' INT HUP TERM

for command in git herdr pi; do
  command -v "$command" >/dev/null || {
    printf 'Missing required command: %s\n' "$command" >&2
    exit 1
  }
done

if [[ ${HERDR_ENV:-} != 1 ]]; then
  printf 'Run this demo inside a Herdr-managed pane.\n' >&2
  exit 1
fi

git -C "$fixture" init --initial-branch main --quiet
git -C "$fixture" config user.name "Pi demo"
git -C "$fixture" config user.email "pi-demo@example.invalid"
printf '# Pi worktree demo\n' >"$fixture/README.md"
git -C "$fixture" add README.md
git -C "$fixture" commit --quiet -m "Initial fixture"

printf '\n== Pi starts with only the Herdr worktree extension loaded ==\n\n'
cd "$fixture"
pi \
  --no-extensions \
  --extension "$project_root/src/index.ts" \
  --no-session
