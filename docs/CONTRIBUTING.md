# Contributing to `olx-mcp-light`

Thank you for your interest in contributing to `olx-mcp-light`! We welcome contributions, bug fixes, documentation enhancements, and feature proposals from the open-source community.

Please take a few moments to review these guidelines before getting started.

---

## 📋 Prerequisites & Environment Setup

`olx-mcp-light` requires **Node.js version 24.0.0 or higher**.

```bash
# Verify Node.js version
node -v
# Must output >= v24.0.0 (e.g. v24.18.0)

# Clone repository
git clone https://github.com/Eithoo/olx-mcp-light.git
cd olx-mcp-light

# Install dependencies
npm install

# Build the project
npm run build

# Run automated test suite
npm test
```

> **Windows PowerShell Note**:  
> If PowerShell restricts `.ps1` script execution with `PSSecurityException`, invoke using `npm.cmd` (e.g., `npm.cmd install`, `npm.cmd test`).

---

## 🛠️ Development Workflow

- `npm run dev`: Starts `tsup` in watch mode, automatically rebuilding `dist/index.js` on file edits.
- `npm run build`: Compiles production ESM bundle (`dist/index.js`) and type declarations (`dist/index.d.ts`).
- `npm run typecheck`: Runs `tsc --noEmit` across the entire codebase.
- `npm test`: Runs Vitest across all unit and integration test suites.
- `npm run test:watch`: Runs Vitest in interactive watch mode for TDD.
- `npm run demo:scanner`: Runs a single live scanner cycle against `olx.pl`.

---

## 📐 Coding Guidelines & Standards

### 1. Modern Variable Declarations (`const` / `let`)
Use `const` by default and `let` when reassignment or pre-block declaration is needed. Avoid runtime `var`; reserve `var` strictly for rare JavaScript/TypeScript edge cases where `const`/`let` cannot express the semantics (such as `declare global { var ... }` ambient type augmentations, or an intentional scope edge case documented with `// var-ok: <reason>`). This is enforced by automated AST checks in `tests/unit/code-quality.test.ts`.

### 2. Standard I/O (Stdio) Transport Hygiene
In Model Context Protocol stdio servers, standard output (`stdout`) is strictly reserved for JSON-RPC protocol frames.
- **NEVER** use `console.log()` or `process.stdout.write()` in core server runtime code.
- All diagnostic and informational messages must use the centralized logger (`import { logger } from './utils/logger.js'`), which writes strictly to `process.stderr`.
- CLI commands like `--help` and `--version` write to `stdout` only during direct standalone execution before the server transport is attached.

### 3. Error Handling Hierarchy
Always use or extend the structured error classes in `src/http/errors.ts`:
- `OlxError`: Base domain error with `.toJSON()` serialization.
- `OlxApiError`: For upstream HTTP error statuses (4xx, 5xx).
- `OlxAuthError`: For OAuth token expiry, PKCE validation failure, or missing auth tokens.
- `OlxWafError`: For Cloudflare / Akamai WAF challenges (HTTP 403).
- `OlxGeoBlockError`: When Asian marketplaces block non-regional requests without a proxy.

### 4. Internationalization & Diacritic Insensitivity
OLX operates across 9 countries with multiple languages and writing systems (Polish, Romanian, Portuguese, Ukrainian Cyrillic, Kazakh, Uzbek). Always use `foldDiacritics()` and `normalizeSlug()` from `src/utils/formatters.ts` when processing search queries or filtering keywords.

---

## 🧪 Testing Requirements

Every bug fix or feature enhancement **must** include automated tests.

1. **Determinism**: Tests must be 100% deterministic, offline, and sub-second in execution. Use mock requesters (`HttpRequester`) and `InMemoryTransport` instead of making real external network sockets.
2. **Coverage**: New tools or schemas must include tests covering:
   - Happy path execution.
   - Boundary inputs (empty strings, maximum query bounds, null descriptions).
   - Error handling (network timeouts, HTTP 400/401/403/500).
   - Tool mode isolation (`basic` mode vs `full` mode).
3. **Verification**: All 894 tests (`892` offline + `2` opt-in live) across 32 test files must pass cleanly (`npm test` runs 100% offline by default; live smoke tests are opt-in via `OLX_RUN_LIVE_TESTS=1`):
   ```bash
   npm run typecheck
   npm test
   ```

---

## 🔀 Submitting Pull Requests

1. **Sync with Remote & Create a Topic Branch**:
   ```bash
   git fetch --all --prune
   git checkout -b feat/my-new-feature origin/main
   # or: git checkout -b fix/issue-description origin/main
   ```
2. **Keep Documentation in Sync with Your PR**:
   - Include any `README.md`, `docs/`, tool table, or test count updates caused by your change on the same topic branch so they ship inside the PR.
   - Keep new documentation organized under `docs/` rather than adding extra markdown files to the repository root.
3. **Make Atomic Commits**: Write clear, descriptive commit messages.
4. **Verify Pre-PR Quality**:
   ```bash
   npm run typecheck && npm test && npm run build
   ```
5. **Push & Review Readiness**:
   - Push your branch to GitHub and open a Pull Request against `main`.
   - Provide a clear explanation of what changed, why it changed, and how it was tested.
   - Ensure all GitHub Actions CI checks pass and address all feedback/review threads from maintainers or automated reviewers (e.g., CodeRabbit when active on the PR) so the PR is ready for maintainer merge.
