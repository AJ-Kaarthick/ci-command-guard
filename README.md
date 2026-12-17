# CI Command Guard

<p align="center">
  <img src="media/icon.png" alt="CI Command Guard Icon" width="128" height="128" />
</p>

**Catch broken GitHub Actions command, path, local action, and reusable workflow references before CI runs.**

A lightweight, deterministic developer tool for Visual Studio Code that statically validates package scripts, working directories, local file invocations in `run:` steps, and local `uses:` action/workflow references in `.github/workflows/**/*.{yml,yaml}` files against your repository.

---

## Overview

![Overview diagram comparing local validation against remote CI failure cycles](media/overview.png)
*Illustrative preview: Pre-commit local verification vs. remote CI failure loops.*

### The Problem

Developers frequently push commits only to wait several minutes for GitHub Actions runners to start, fail on a simple typo in an `npm run` script name, an uncommitted local helper script, or a mismatched `working-directory` path, and repeat the cycle.

While traditional YAML schema linters ensure syntactic validity of the workflow, they **do not check whether the referenced package scripts or local files actually exist in your repository**.

**CI Command Guard** bridges this gap by statically analyzing commands against your local repository filesystem and `package.json` files **before** you commit and push.

---

## 100% Local & Deterministic

- **Zero AI / External API calls**: Does not call any cloud service, LLM, backend, or external endpoint.
- **Zero Telemetry / Tracking**: Does not collect, log, or transmit any data.
- **No API Keys or Login Required**: Works out of the box offline.
- **Deterministic**: Consistent, reproducible diagnostics and safe corrections every time.

---

## Supported Checks

### 1. Package.json Script Verification
Validates that package manager script commands reference scripts declared in the applicable `package.json`:
- **Supported Package Managers**: `npm`, `pnpm`, `yarn`, `bun`.
- **Supported Syntax**:
  - `npm run <script>`
  - `pnpm run <script>` and `pnpm <script>`
  - `yarn run <script>` and `yarn <script>`
  - `bun run <script>` and `bun <script>`
  - Standard commands like `npm test` and `npm start`
- **Typo Correction**: Deterministic case-insensitive matching and single-typo Levenshtein distance matching ($\le 2$). If a typo unambiguously corresponds to an existing script, a safe Quick Fix is offered.
- **Ambiguity Guard**: If multiple declared scripts tie in similarity (e.g., `pest` matching `test`, `rest`, and `best`), no automatic fix is fabricated; manual correction is required.
- **Package Manager Reserved Subcommands**: Built-in commands such as `install`, `add`, `remove`, `update`, `exec`, `dlx`, `create`, `publish` are never falsely flagged as script names.

### 2. Static Working-Directory References
Checks explicit workflow `working-directory` declarations and `defaults.run.working-directory` settings:
- **Precedence**: Evaluates effective directory using GitHub Actions precedence:
  $$\text{Step } \texttt{working-directory} \succ \text{Job } \texttt{defaults.run.working-directory} \succ \text{Workflow } \texttt{defaults.run.working-directory} \succ \text{Repository root } (\texttt{.})$$
- **Verification**: Verifies that literal directory paths exist in the workspace.
- **Safe Correction**: Detects case-only mismatches (e.g. `packages/Frontend` vs `packages/frontend`) and offers an exact Quick Fix. Missing directories without a unique match require manual creation or correction.

### 3. Local Script and File References
Validates static local file invocations in `run:` steps:
- **Supported Launchers**:
  - `node <path>` (e.g., `node scripts/build.js`, `node ./scripts/generate.mjs`)
  - `bash <path>` (e.g., `bash ./scripts/release.sh`)
  - `sh <path>` (e.g., `sh scripts/check.sh`)
  - `python3 <path>` / `python <path>` (e.g., `python3 scripts/validate.py`)
  - Direct execution: `./<path>` (e.g., `./scripts/deploy.sh`)
- **Context Resolution**: Resolves paths relative to the step's effective working directory.
- **Case Correction**: Flags case-only mismatches and offers safe corrections.

### 4. Local Action and Reusable Workflow `uses:` References
Checks statically identifiable local references in both `jobs.<job_id>.steps[*].uses` and `jobs.<job_id>.uses` using `./` and `$/` syntax. See [Local GitHub Actions Reference Validation](#local-github-actions-reference-validation) below for full path-resolution semantics and restrictions.

### 5. Intentional Exclusions & Conservative Analysis
To preserve developer trust and maintain conservative, high-precision detection, CI Command Guard explicitly ignores:
- Remote action and reusable workflow references in `uses:` (e.g., `actions/checkout@v6`, `octo-org/example/.github/workflows/build.yml@main`).
- Docker image references (`docker://alpine:3.8`).
- GitHub Actions expressions (e.g., `${{ matrix.script }}`, `${{ matrix.action }}`, `${{ env.PATH }}`).
- Shell environment variables (e.g., `$CUSTOM_SCRIPT`, `${SCRIPT_NAME}`).
- Shell command substitutions (e.g., `$(find ...)` or backticks).
- Inline script evaluations (e.g., `node -e "..."` or `bash -c "..."`).
- Comments (full-line `# ...` and trailing `# ...`).
- Quoted string arguments inside `echo "..."` commands.
- Chained commands following dynamic directory changes (`cd <dir>`).
- Unrelated YAML keys named `uses` outside `jobs.<job_id>.uses` and `jobs.<job_id>.steps[*].uses`.

---

## Local GitHub Actions Reference Validation

CI Command Guard inspects local `uses:` declarations at the two official GitHub Actions schema locations without treating arbitrary `uses` fields or `run:` command strings as action references.

### Step-Level Local Actions (`jobs.<job_id>.steps[*].uses`)
- Recognizes local action directory references prefixed with `./` or `$/` (e.g., `uses: ./.github/actions/build-app` or `uses: $/.github/actions/build-app`).
- Verifies that the target directory exists, does not escape repository boundaries via `../`, and contains either `action.yml` or `action.yaml`.
- Flags directories missing metadata and metadata files with incorrect casing (e.g., `Action.yml`) without fabricating speculative YAML fixes.
- Keeps missing action metadata separate from ordinary directory-casing errors.

### Job-Level Reusable Workflows (`jobs.<job_id>.uses`)
- Recognizes local reusable workflow calls prefixed with `./` or `$/` (e.g., `uses: ./.github/workflows/reusable-build.yml` or `uses: $/.github/workflows/reusable-build.yml`).
- Validates `.yml` and `.yaml` file existence and exact directory/filename casing.
- Enforces GitHub Actions' restriction that reusable workflow files must reside **directly** inside `.github/workflows/`; nested subdirectories under `.github/workflows/` are rejected with an actionable diagnostic.

### `./` vs `$/` Path Resolution Semantics
The two local path prefixes have distinct runtime semantics in GitHub Actions and are not interchangeable:
- **`./path/to/target`**: Resolves relative to `github.workspace` (the default runner workspace / working tree after checkout) rather than the workflow YAML file's directory. At runtime, workflows using `./` require the repository to be checked out beforehand (e.g., via `actions/checkout`).
- **`$/path/to/target`**: Resolves directly from the same repository's root at the running commit without requiring a prior checkout step.

For local workspace analysis, CI Command Guard resolves both `./` and `$/` against the applicable workspace or repository root (supporting multi-root workspaces). Workspace-wide scans (`scanWorkspace`) inspect `<workspaceRoot>/.github/workflows/` in each workspace folder; workflows inside nested `.git` subdirectories are not auto-discovered during workspace scans and are only analyzed (with nested `.git` boundary resolution) when opened directly in the editor.

### Safe Casing Correction Examples
When a unique case-insensitive match exists on disk (and metadata is valid for actions), CI Command Guard offers an exact Quick Fix while preserving quotes, indentation, and trailing comments:
- Action directory casing mismatch: `uses: $/.github/actions/build-app` → `uses: $/.github/actions/Build-App`
- Reusable workflow casing mismatch: `uses: ./.github/workflows/deploy.yml` → `uses: ./.github/workflows/Deploy.yml`
- Multi-segment casing mismatch (e.g., `.GitHub/Workflows/...` → `.github/workflows/...`)

When multiple case-matching candidates exist on disk or a target is genuinely missing, no automatic fix is offered.

### Ignored `uses:` Forms & Static-Analysis Limitations
- **Ignored**: Remote references (`actions/checkout@v6`, `owner/repository/action@v1`, `octo-org/example/.github/workflows/build.yml@main`), Docker references (`docker://alpine:3.8`), expressions (`${{ matrix.action }}`, `${{ inputs.workflow }}`), and shell-variable tokens.
- **Custom checkout paths**: Static local analysis inspects the workspace/repository layout on disk and cannot infer arbitrary custom `actions/checkout` `path:` locations or dynamic runtime runner layouts.
- **GitHub Enterprise Server compatibility**: GitHub's `$/` repository-root syntax is not available on GitHub Enterprise Server; use `./` workflows there and test against your target GitHub environment.

---

## Known Limitations

- **Workspace scanning scope**: `scanWorkspace` only scans `<workspaceRoot>/.github/workflows/` per workspace folder. Workflows inside nested `.git` subdirectories are only analyzed when opened manually.
- **Shell parser scope (`run:` steps)**: Shell commands are tokenized line-by-line across `&&`, `||`, and `;` segments. Leading `ENV=val` assignments, `|` pipelines, and `\` line continuations are not parsed, and `bun test` is checked against `package.json` `scripts` (which flags projects relying on Bun's built-in test runner without a `"test"` script).
- **Activation scope**: In addition to `.github/workflows/**` and `github-actions-workflow`, `package.json` includes `onLanguage:yaml`, so opening any YAML file activates the extension (diagnostics still only run on `.github/workflows/` files).

---

## User Experience

![Illustrative preview of editor squiggles, diagnostic hover card, and Quick Fix options](media/quick-fix-preview.png)
*Illustrative preview: In-editor diagnostics, rich hover card, and Quick Fix menu.*

### Native Diagnostics
Findings appear natively in the **Problems panel** (`Ctrl+Shift+M` / `Cmd+Shift+M`) with squiggles highlighting the exact target token.

Each diagnostic explains:
1. **What**: The specific broken reference name.
2. **Where**: Where the extension looked for it (e.g. `package.json at ./packages/frontend/package.json`).
3. **Why**: Why the reference is considered broken.
4. **Action / Suggested Fix**: What can safely be done to correct it.

### Primary Fix Experience (`Ctrl+.`)
Placing the cursor on a diagnostic and pressing `Ctrl+.` (or `Cmd+.` on macOS) displays the Quick Fix menu:

1. **Fix this reference**: Replaces the selected, unambiguously fixable token with the safe correction. Leaves surrounding YAML indentation and comments untouched.
2. **Fix all safe issues in this workflow**: Batches all safe fixes in the active workflow file.
3. **Fix all safe issues in workspace**: Batches all safe fixes across all workflows in the workspace.

*Note: If an issue is ambiguous or requires manual file creation, no misleading automatic fix is offered for that specific finding, although wider bulk options remain available for other safe issues.*

### Bulk Fix Review & Safety Guarantee

![Illustrative preview of the bulk fix review confirmation modal](media/bulk-review-preview.png)
*Illustrative preview: Native modal review dialog detailing proposed modifications per file.*

Before any multi-edit or workspace-wide change is applied:
- A clean native modal review dialog presents an exact breakdown of proposed changes per file.
- Exactly one native **Cancel** button (or dismissing the modal via `Esc`) leaves every file completely unchanged.
- **Stale-Fix Protection**: Document versions, expected original text tokens, and character offsets are validated prior to execution. If any file was modified while the review was open, the entire operation safely aborts before applying changes, protecting against corrupted edits.
- All applied edits use native VS Code `WorkspaceEdit`, allowing full Undo (`Ctrl+Z`).

---

## Commands

Access via the VS Code Command Palette (`Ctrl+Shift+P` / `Cmd+Shift+P`):

| Command | Title | Description |
|---|---|---|
| `ci-command-guard.scanCurrentFile` | **CI Command Guard: Scan Current File** | Scans the active GitHub Actions workflow and reports status. |
| `ci-command-guard.scanWorkspace` | **CI Command Guard: Scan Workspace** | Scans all workflows under `<workspaceRoot>/.github/workflows/` across all workspace folders. |
| `ci-command-guard.fixAllInFile` | **CI Command Guard: Fix All Safe Issues in Current Workflow** | Opens review modal for all safe fixes in the current workflow. |
| `ci-command-guard.fixAllInWorkspace` | **CI Command Guard: Fix All Safe Issues in Workspace** | Opens review modal for all safe fixes across the workspace. |

---

## Development & Testing

### Prerequisites
- Node.js $\ge 18$
- npm $\ge 9$

### Setup
```bash
git clone https://github.com/AJ-Kaarthick/ci-command-guard.git
cd ci-command-guard
npm install
```

### Type Checking & Build
```bash
# Type check TypeScript files
npm run typecheck

# Production bundle via esbuild
npm run build
```

### Automated Tests & Production Smoke Verification
Run the comprehensive test suite (77 automated unit and integration tests covering YAML AST parsing, shell tokenization, package scripts, working directories, local files, local GitHub Actions `uses:` references, typo similarity, diagnostics, bulk engine, lifecycle watchers, and stale-fix regression protection):
```bash
npm test
```

Verify the standalone minified production bundle (`dist/extension.js`) and extracted `.vsix` package activate and run in an isolated Node process:
```bash
npm run smoke:bundle
npm run smoke:vsix
```

### Packaging
Package the production `.vsix` archive:
```bash
npm run package
```

### Manual QA Fixture
Run the self-contained QA setup script to prepare an isolated verification sandbox:
```bash
./test/fixtures/manual-test/setup-qa.sh
code /tmp/ci-command-guard-qa
```

---

## Support & Feedback

If you discover an issue, have a feature request, or need assistance:
- Check out the [Support Guide](SUPPORT.md).
- File an issue on our [GitHub Issues Tracker](https://github.com/AJ-Kaarthick/ci-command-guard/issues).

---

## License

[MIT](LICENSE) © 2026 AJ Kaarthick
