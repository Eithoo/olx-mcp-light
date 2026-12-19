# Agent Instructions for `olx-mcp-light`

Repository guidelines for AI coding agents. Human contributor setup and full coding standards live in [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).

## Repository & Docs Organization

- Keep project markdown documentation under `docs/` (and local/internal notes under gitignored `docs/private/`). Keep the repository root clean (`README.md`, `AGENTS.md`, `LICENSE`, `Dockerfile`, `server.json`, and standard build/project configs only).
- Do not change the 15-tool MCP surface (`--tool-mode basic` vs `full`) without explicit approval.
- Never place private notes or credentials in tracked files; `npm pack --dry-run` must only include the public allowlist in `package.json`.

## Coding & Verification Standards

- Follow [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md):
  - **Node.js `>=24.0.0`** and **modern `const`/`let` declarations**: prefer `const` by default and `let` for reassigned or block-scoped bindings. Reserve `var` strictly for justified edge cases where `const`/`let` cannot be used (such as TypeScript `declare global { var ... }` / ambient declarations, or rare hoisting/outer-scope cases explicitly annotated with `// var-ok: <reason>` — enforced via TypeScript AST checks in `tests/unit/code-quality.test.ts`).
  - **Stdio transport hygiene**: `stdout` is reserved exclusively for JSON-RPC frames; log via `logger` (`stderr`).
  - **Domain safety**: validate OLX HTTPS URLs upfront, use structured errors from `src/http/errors.ts`, and use `foldDiacritics()` / `normalizeSlug()` for multilingual search matching.
- On Windows PowerShell, invoke scripts via `npm.cmd` / `npx.cmd`.
- Before opening or updating a PR (or cutting a release), run `npm.cmd run typecheck`, `npm.cmd run build`, `npm.cmd test`, and `npm.cmd pack --dry-run`, and confirm zero unjustified `var` declarations.

## Release & MCP Registry Workflow

- **Version & manifest parity**: Every version bump must keep `package.json` (`version`, `mcpName`), `package-lock.json` (`version`), `server.json` (`version`, `npm` package `version`, `oci` image tag `:X.Y.Z`), and the annotated Git release tag `vX.Y.Z` in lockstep (enforced by `tests/unit/release-manifest.test.ts` and `.github/workflows/release.yml`).
- **Packaging & OCI invariants**: Keep `package.json` `bin` normalized without a leading `./` (`"olx-mcp-light": "dist/index.js"`), keep `server.json` excluded from `package.json` `files`, keep `server.json` `description <= 100` characters, and preserve the `org.opencontainers.image.source` and `io.modelcontextprotocol.server.name` labels in `Dockerfile`.
- **Tokenless OIDC publishing**: Pushing an annotated `v*.*.*` tag from synced `main` triggers `.github/workflows/release.yml` across **npm** (tokenless Trusted Publishing OIDC + `--provenance`; do not re-add long-lived `NPM_TOKEN` secrets), **GHCR**, the **Official MCP Registry** (GitHub OIDC with cosign-verified `mcp-publisher`), and **GitHub Releases** (`.tgz` asset). When changing release workflow or manifest logic, run `Release & Distribution` via `workflow_dispatch` with `dry_run: true` before tagging.

## Git & Pull Request Workflow

- **Remote sync first**: run `git fetch --all --prune` before auditing repository state, checking branch status, or creating topic branches.
- **Topic branches & PRs**: isolate features, refactors, release bumps, and multi-file bugfixes onto dedicated topic branches (`feat/...`, `fix/...`, `release/...`) with one PR per topic. Never dump large code changes directly onto `main`.
- **Bundle docs with their PR**: documentation updates caused by or describing a PR's changes (`README.md`, `docs/`, tool tables, test counts) belong on the PR's topic branch so they ship in the same PR—never as a post-merge follow-up commit on `main`. Direct `main` commits are only for standalone, non-breaking docs/housekeeping unrelated to any active PR.
- **PR readiness & reviewer feedback**: before marking a PR ready for maintainer review, ensure all GitHub Actions CI checks pass (`Node 24.x`, `Node 26.x`, Docker Alpine smoke test) and address all open comments/threads from human or automated reviewers when active on the PR. Verify every fix in code before resolving a review thread (never resolve blindly).
- **Maintainer merge gates** *(when acting with maintainer merge permissions)*: NEVER merge a PR or delete its branch until all CI check runs pass, active reviewers have no withheld approval, and all open review threads are verified resolved.
- **PowerShell Markdown quoting**: when running `gh` or `git` from Windows PowerShell with text containing backticks (PR/issue bodies, review comments, commit messages), NEVER pass inline double-quoted strings (`"`...`"` treats `` ` `` as the escape character, corrupting backticked identifiers). Write the text using a single-quoted here-string (`@'...'@`) to a temporary file and pass `--body-file` / `-F`, then re-read the result to verify zero stray control characters.
