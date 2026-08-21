# Changelog

All notable changes to this project are documented in this file. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- One `herdr_worktree` tool with `list`, `create`, `open`, and `remove`, each with preconditions
  and postconditions that check the repository before and after Herdr runs.
- Session detection that requires a Herdr-managed pane, Herdr 0.8.2 or newer, and a Git work tree,
  cached in memory only because the session is not a property of the repository.
- Deterministic test suites and an integration suite that runs real Git worktree work behind a
  Herdr CLI stub.
- Operations, safety, and development documentation under `docs/`.
- Oh My Pi marketplace catalog at `.omp-plugin/marketplace.json`.
- Release workflow publishing through npm trusted publishing (OIDC), with no long-lived token,
  and Dependabot updates for GitHub Actions and development dependencies.
