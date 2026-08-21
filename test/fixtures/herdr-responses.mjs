/**
 * The Herdr `worktree` responses the parsers are built against, recorded from herdr 0.8.2 on
 * 2026-08-21 in a pane where `HERDR_ENV` was 1. Re-record after a Herdr upgrade, so a renamed field
 * fails a test here instead of only failing in production:
 *
 *   herdr worktree list --cwd <repository>
 *   herdr worktree create --cwd <repository> --branch <branch> --no-focus
 *   herdr worktree open --cwd <repository> --branch <branch> --no-focus
 *   herdr worktree remove --workspace <id>
 *
 * Herdr sends more than the tool reads, and the extras vary between calls: `root_pane` carries
 * `terminal_title` only once the terminal has one. So `REQUIRED_PATHS` is what gets checked, not the
 * whole document.
 */
export const HERDR_RESPONSES = {
  list: {
    id: "cli:worktree:list",
    result: {
      source: {
        repo_key: "/Users/mcuste/Projects/oss/pi-herdr-worktree/.git",
        repo_name: "pi-herdr-worktree",
        repo_root: "/Users/mcuste/Projects/oss/pi-herdr-worktree",
        source_checkout_path: "/Users/mcuste/Projects/oss/pi-herdr-worktree",
        source_workspace_id: "wG",
      },
      type: "worktree_list",
      worktrees: [
        {
          branch: "main",
          is_bare: false,
          is_detached: false,
          is_linked_worktree: false,
          is_prunable: false,
          label: "pi-herdr-worktree",
          open_workspace_id: "wG",
          path: "/Users/mcuste/Projects/oss/pi-herdr-worktree",
        },
        {
          branch: "herdr-contract-fixture",
          is_bare: false,
          is_detached: false,
          is_linked_worktree: true,
          is_prunable: false,
          label: "pi-herdr-worktree",
          open_workspace_id: "wH",
          path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
        },
      ],
    },
  },
  create: {
    id: "cli:worktree:create",
    result: {
      root_pane: {
        agent_status: "unknown",
        cwd: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
        focused: false,
        foreground_cwd: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
        pane_id: "wH:p1",
        revision: 0,
        scroll: {
          max_offset_from_bottom: 0,
          offset_from_bottom: 0,
          viewport_rows: 68,
        },
        tab_id: "wH:t1",
        terminal_id: "term_65994bbd4265c2f",
        workspace_id: "wH",
      },
      tab: {
        agent_status: "unknown",
        focused: false,
        label: "1",
        number: 1,
        pane_count: 1,
        tab_id: "wH:t1",
        workspace_id: "wH",
      },
      type: "worktree_created",
      workspace: {
        active_tab_id: "wH:t1",
        agent_status: "unknown",
        focused: false,
        label: "herdr-contract-fixture",
        number: 8,
        pane_count: 1,
        tab_count: 1,
        workspace_id: "wH",
        worktree: {
          checkout_path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
          is_linked_worktree: true,
          repo_key: "/Users/mcuste/Projects/oss/pi-herdr-worktree/.git",
          repo_name: "pi-herdr-worktree",
          repo_root: "/Users/mcuste/Projects/oss/pi-herdr-worktree",
        },
      },
      worktree: {
        branch: "herdr-contract-fixture",
        is_bare: false,
        is_detached: false,
        is_linked_worktree: true,
        is_prunable: false,
        label: "pi-herdr-worktree",
        open_workspace_id: "wH",
        path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
      },
    },
  },
  open: {
    id: "cli:worktree:open",
    result: {
      already_open: true,
      root_pane: {
        agent_status: "unknown",
        cwd: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
        focused: false,
        foreground_cwd: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
        pane_id: "wH:p1",
        revision: 1,
        scroll: {
          max_offset_from_bottom: 0,
          offset_from_bottom: 0,
          viewport_rows: 66,
        },
        tab_id: "wH:t1",
        terminal_id: "term_65994bbd4265c2f",
        terminal_title: "~/.h/w/p/herdr-contract-fixture",
        terminal_title_stripped: "~/.h/w/p/herdr-contract-fixture",
        workspace_id: "wH",
      },
      tab: {
        agent_status: "unknown",
        focused: false,
        label: "1",
        number: 1,
        pane_count: 2,
        tab_id: "wH:t1",
        workspace_id: "wH",
      },
      type: "worktree_opened",
      workspace: {
        active_tab_id: "wH:t1",
        agent_status: "unknown",
        focused: false,
        label: "herdr-contract-fixture",
        number: 8,
        pane_count: 2,
        tab_count: 1,
        workspace_id: "wH",
        worktree: {
          checkout_path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
          is_linked_worktree: true,
          repo_key: "/Users/mcuste/Projects/oss/pi-herdr-worktree/.git",
          repo_name: "pi-herdr-worktree",
          repo_root: "/Users/mcuste/Projects/oss/pi-herdr-worktree",
        },
      },
      worktree: {
        branch: "herdr-contract-fixture",
        is_bare: false,
        is_detached: false,
        is_linked_worktree: true,
        is_prunable: false,
        label: "pi-herdr-worktree",
        open_workspace_id: "wH",
        path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
      },
    },
  },
  remove: {
    id: "cli:worktree:remove",
    result: {
      forced: false,
      path: "/Users/mcuste/.herdr/worktrees/pi-herdr-worktree/herdr-contract-fixture",
      type: "worktree_removed",
      workspace_id: "wH",
    },
  },
};

export const REQUIRED_PATHS = {
  list: [
    "result.type",
    "result.source.repo_name",
    "result.source.repo_root",
    "result.source.source_checkout_path",
    "result.source.source_workspace_id",
    "result.worktrees[].path",
    "result.worktrees[].label",
    "result.worktrees[].branch",
    "result.worktrees[].open_workspace_id",
    "result.worktrees[].is_bare",
    "result.worktrees[].is_detached",
    "result.worktrees[].is_prunable",
    "result.worktrees[].is_linked_worktree",
  ],
  create: [
    "result.type",
    "result.workspace.workspace_id",
    "result.tab.tab_id",
    "result.root_pane.pane_id",
    "result.worktree.path",
    "result.worktree.label",
    "result.worktree.branch",
    "result.worktree.open_workspace_id",
    "result.worktree.is_bare",
    "result.worktree.is_detached",
    "result.worktree.is_prunable",
    "result.worktree.is_linked_worktree",
  ],
  open: [
    "result.type",
    "result.workspace.workspace_id",
    "result.tab.tab_id",
    "result.root_pane.pane_id",
    "result.worktree.path",
    "result.worktree.label",
    "result.worktree.branch",
    "result.worktree.open_workspace_id",
    "result.worktree.is_bare",
    "result.worktree.is_detached",
    "result.worktree.is_prunable",
    "result.worktree.is_linked_worktree",
    "result.already_open",
  ],
  remove: ["result.type", "result.workspace_id", "result.path", "result.forced"],
};

function hasPath(value, segments) {
  if (segments.length === 0) {
    return value !== undefined;
  }
  const [head, ...rest] = segments;
  if (head.endsWith("[]")) {
    const array = value?.[head.slice(0, -2)];
    return Array.isArray(array) && array.length > 0 && array.every((entry) => hasPath(entry, rest));
  }
  if (!value || typeof value !== "object" || !(head in value)) {
    return false;
  }
  return hasPath(value[head], rest);
}

/** A null value counts as carried, an absent one does not. */
export function missingPaths(document, paths) {
  return paths.filter((path) => !hasPath(document, path.split(".")));
}
