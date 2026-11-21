# Agent Instructions for `olx-mcp-light`

Repository guidelines for AI coding agents. Human contributor setup and full coding standards live in [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md).

## Repository & Docs Organization

- Keep project markdown documentation under `docs/` (and local/internal notes under gitignored `docs/private/`). Keep the repository root clean (`README.md` and `AGENTS.md` only).
- Do not change the 15-tool MCP surface (`--tool-mode basic` vs `full`) without explicit approval.
- Never place private notes or credentials in tracked files; `npm pack --dry-run` must only include the public allowlist in `package.json`.

## Coding & Verification Standards

- Follow [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md):
  - **Node.js `>=24.0.0`** and **modern `const`/`let` declarations**: prefer `const` by default and `let` for reassigned or block-scoped bindings. Reserve `var` strictly for justified edge cases where `const`/`let` cannot be used (such as TypeScript `declare global { var ... }` / ambient declarations, or rare hoisting/outer-scope cases explicitly annotated with `// var-ok: <reason>` — enforced via TypeScript AST checks in `tests/unit/code-quality.test.ts`).
  - **Stdio transport hygiene**: `stdout` is reserved exclusively for JSON-RPC frames; log via `logger` (`stderr`).
  - **Domain safety**: validate OLX HTTPS URLs upfront, use structured errors from `src/http/errors.ts`, and use `foldDiacritics()` / `normalizeSlug()` for multilingual search matching.
- On Windows PowerShell, invoke scripts via `npm.cmd` / `npx.cmd`.
- Before opening or updating a PR, run `npm run typecheck`, `npm run build`, and `npm test`, and confirm zero unjustified `var` declarations.

## Git & Pull Request Workflow

- **Remote sync first**: run `git fetch --all --prune` before auditing repository state, checking branch status, or creating topic branches.
- **Topic branches & PRs**: isolate features, refactors, and multi-file bugfixes onto dedicated topic branches (`feat/...`, `fix/...`) with one PR per topic. Never dump large code changes directly onto `main`.
- **Bundle docs with their PR**: documentation updates caused by or describing a PR's changes (`README.md`, `docs/`, tool tables, test counts) belong on the PR's topic branch so they ship in the same PR—never as a post-merge follow-up commit on `main`. Direct `main` commits are only for standalone, non-breaking docs/housekeeping unrelated to any active PR.
- **PR readiness & reviewer feedback**: before marking a PR ready for maintainer review, ensure all GitHub Actions CI checks pass (`Node 24.x`, `Node 26.x`, Docker Alpine smoke test) and address all open comments/threads from human or automated reviewers (e.g., CodeRabbit when active on the PR). Verify every fix in code before resolving a review thread (never resolve blindly).
- **Maintainer merge gates** *(when acting with maintainer merge permissions)*: NEVER merge a PR or delete its branch until all CI check runs pass, active reviewers have no withheld approval, and all open review threads are verified resolved.
- **PowerShell Markdown quoting**: when running `gh` or `git` from Windows PowerShell with text containing backticks (PR/issue bodies, review comments, commit messages), NEVER pass inline double-quoted strings (`"`...`"` treats `` ` `` as the escape character, corrupting backticked identifiers). Write the text using a single-quoted here-string (`@'...'@`) to a temporary file and pass `--body-file` / `-F`, then re-read the result to verify zero stray control characters.
