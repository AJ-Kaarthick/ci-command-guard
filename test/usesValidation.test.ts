import assert from 'assert';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { MemoryFileSystem, NodeFileSystem } from '../src/core/fs';
import { parseWorkflowYaml } from '../src/core/parser';
import { ReferenceAnalyzer } from '../src/core/analyzer';
import { computeBulkEditPlan } from '../src/bulk/bulkEngine';
import {
  executeApplySingleFix,
  executeFixAllInFile,
  executeFixAllInWorkspace
} from '../src/bulk/bulkActions';
import { CiCommandGuardCodeActionProvider } from '../src/providers/codeActionProvider';
import { toVsCodeDiagnostic } from '../src/providers/diagnostics';
import { DiagnosticState } from '../src/lifecycle/state';
import { WorkflowScanner } from '../src/lifecycle/scanner';
import {
  isActionMetadataUri,
  isExcludedWorkspacePath,
  isLocalActionUri,
  LifecycleWatcher
} from '../src/lifecycle/watcher';
import { activate, deactivate } from '../src/extension';

describe('Local GitHub Actions uses: Validation', () => {
  describe('Local Action References (jobs.<id>.steps[*].uses)', () => {
    it('accepts valid ./ action directory with action.yml and $/ action directory with action.yaml', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/build-app/action.yml', 'name: Build App\nruns:\n  using: composite\n  steps: []\n');
      mfs.addFile('.github/actions/deploy-app/action.yaml', 'name: Deploy App\nruns:\n  using: composite\n  steps: []\n');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/build-app
      - uses: $/.github/actions/deploy-app
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(parsed.references.length, 2);
      assert.strictEqual(parsed.references[0].usesPrefix, './');
      assert.strictEqual(parsed.references[1].usesPrefix, '$/');
      assert.strictEqual(diags.length, 0);
    });

    it('reports missing local action directory without inventing a safeFix', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/does-not-exist
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].type, 'local-action');
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes('./.github/actions/does-not-exist'));
      assert(diags[0].message.includes('Action directory does not exist'));
    });

    it('reports existing directory without action.yml or action.yaml without fabricating a fix', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/incomplete/README.md', '# incomplete');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/incomplete
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].type, 'local-action');
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes("does not contain 'action.yml' or 'action.yaml'"));
    });

    it('reports incorrect casing of action metadata file inside existing directory without offering YAML path rewrite', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/custom/Action.yml', 'name: Custom');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/custom
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].type, 'local-action');
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes("metadata file 'Action.yml' has incorrect casing"));
    });

    it('detects unique single-segment and multi-segment directory casing mismatches and provides exact safeFixes', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/Build-App/action.yml', 'name: Build App');
      mfs.addFile('packages/tools/Check-Action/action.yaml', 'name: Check');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: $/.github/actions/build-app
      - uses: ./Packages/Tools/check-action
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 2);

      assert.strictEqual(diags[0].safeFix?.expectedOriginalText, '$/.github/actions/build-app');
      assert.strictEqual(diags[0].safeFix?.replacement, '$/.github/actions/Build-App');

      assert.strictEqual(diags[1].safeFix?.expectedOriginalText, './Packages/Tools/check-action');
      assert.strictEqual(diags[1].safeFix?.replacement, './packages/tools/Check-Action');
    });

    it('does not confuse directory casing mismatch with missing metadata on candidate directory', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/Empty-Action/notes.txt', 'not metadata');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/empty-action
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes("does not contain 'action.yml' or 'action.yaml'"));
    });

    it('suppresses automatic fixes when multiple case-matching action directories exist', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/Build-App/action.yml', 'name: Variant 1');
      mfs.addFile('.github/actions/BUILD-APP/action.yml', 'name: Variant 2');

      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/build-app
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes('Multiple directories match'));
    });

    it('rejects local action paths escaping repository boundaries', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const yaml = `name: CI
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: ./../outside-action
      - uses: $/.github/actions/../../../outside
      - uses: ../outside-direct
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 3);
      for (const diag of diags) {
        assert.strictEqual(diag.type, 'local-action');
        assert.strictEqual(diag.safeFix, undefined);
        assert(diag.message.includes('traverses outside'));
      }
    });
  });

  describe('Reusable Workflow References (jobs.<id>.uses)', () => {
    it('accepts valid ./ and $/ reusable workflows with .yml and .yaml extensions', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/workflows/reusable-build.yml', 'on: workflow_call\njobs: {}\n');
      mfs.addFile('.github/workflows/reusable-deploy.yaml', 'on: workflow_call\njobs: {}\n');

      const yaml = `name: Main
jobs:
  build:
    uses: ./.github/workflows/reusable-build.yml
  deploy:
    uses: $/.github/workflows/reusable-deploy.yaml
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(parsed.references.length, 2);
      assert.strictEqual(parsed.references[0].type, 'reusable-workflow');
      assert.strictEqual(parsed.references[1].type, 'reusable-workflow');
      assert.strictEqual(diags.length, 0);
    });

    it('reports missing reusable workflow without fabricating a fix', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const yaml = `name: Main
jobs:
  build:
    uses: ./.github/workflows/missing.yml
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].type, 'reusable-workflow');
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes('Reusable workflow file does not exist'));
    });

    it('detects unique case-only mismatch in filename and in .github/workflows directory', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/workflows/Deploy.yml', 'on: workflow_call');
      mfs.addFile('.github/workflows/Release.yaml', 'on: workflow_call');

      const yaml = `name: Main
jobs:
  deploy:
    uses: ./.github/workflows/deploy.yml
  release:
    uses: $/.GitHub/Workflows/release.yaml
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 2);
      assert.strictEqual(diags[0].safeFix?.replacement, './.github/workflows/Deploy.yml');
      assert.strictEqual(diags[0].safeFix?.expectedOriginalText, './.github/workflows/deploy.yml');
      assert.strictEqual(diags[1].safeFix?.replacement, '$/.github/workflows/Release.yaml');
      assert.strictEqual(diags[1].safeFix?.expectedOriginalText, '$/.GitHub/Workflows/release.yaml');
    });

    it('rejects unsupported nested subdirectories under .github/workflows even if file exists', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/workflows/nested/reusable.yml', 'on: workflow_call');

      const yaml = `name: Main
jobs:
  nested_call:
    uses: ./.github/workflows/nested/reusable.yml
  nested_dollar:
    uses: $/.github/workflows/nested/reusable.yml
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 2);
      for (const diag of diags) {
        assert.strictEqual(diag.type, 'reusable-workflow');
        assert.strictEqual(diag.safeFix, undefined);
        assert(diag.message.includes('Nested subdirectories under'));
      }
    });

    it('suppresses automatic fixes when ambiguous filename candidates exist', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/workflows/Deploy.yml', 'on: workflow_call');
      mfs.addFile('.github/workflows/DEPLOY.yml', 'on: workflow_call');

      const yaml = `name: Main
jobs:
  deploy:
    uses: ./.github/workflows/deploy.yml
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes('Multiple workflow files match'));
    });

    it('ignores remote reusable workflows and remote actions', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const yaml = `name: Main
jobs:
  remote_wf:
    uses: octo-org/example/.github/workflows/build.yml@main
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
      - uses: owner/repository/action@v1
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/main.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(parsed.references.length, 0);
      assert.strictEqual(diags.length, 0);
    });
  });

  describe('YAML Structure, Exclusions, and Formatting Preservation', () => {
    it('ignores arbitrary unrelated uses fields, run shell text containing uses, expressions, and Docker refs', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const yaml = `name: Exclusions
uses: ./.github/actions/not-a-job-or-step
jobs:
  test:
    runs-on: ubuntu-latest
    strategy:
      uses: ./.github/actions/in-strategy
    steps:
      - uses: docker://alpine:3.8
      - uses: \${{ matrix.action }}
      - uses: ./\${{ inputs.action }}
      - uses: ./$RUNTIME_DIR/action
      - uses: actions/checkout@v4
        with:
          uses: ./.github/actions/inside-with
      - run: |
          echo "uses: ./.github/actions/fake"
          # uses: ./.github/actions/comment
          echo "ok"
  call_dynamic:
    uses: \${{ inputs.workflow }}
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/exclusions.yml');
      assert.strictEqual(parsed.references.length, 0);

      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);
      assert.strictEqual(diags.length, 0);
    });

    it('preserves quoted YAML scalars, indentation, and trailing comments with exact ranges', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/Build-App/action.yml', 'name: Build');
      mfs.addFile('.github/workflows/Deploy.yml', 'on: workflow_call');

      const yaml = [
        'name: Formatting',
        'jobs:',
        '  call_it:',
        '    uses: "./.github/workflows/deploy.yml" # inline comment 1',
        '  run_it:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        "      - uses: '$/" + ".github/actions/build-app' # inline comment 2",
        ''
      ].join('\n');

      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/fmt.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 2);
      const fixes = diags.map(d => d.safeFix!);

      for (const fix of fixes) {
        assert.strictEqual(
          yaml.slice(fix.range.offsetStart, fix.range.offsetEnd),
          fix.expectedOriginalText
        );
      }

      const plan = computeBulkEditPlan(
        [{ fileUri: 'file:///repo/.github/workflows/fmt.yml', content: yaml, version: 1 }],
        fixes
      );
      assert.strictEqual(plan.valid, true);
      const updated = plan.affectedFiles[0].newContent;

      assert(updated.includes('    uses: "./.github/workflows/Deploy.yml" # inline comment 1'));
      assert(updated.includes("      - uses: '$/.github/actions/Build-App' # inline comment 2"));
    });

    it('handles malformed YAML safely without crashing', async () => {
      const mfs = new MemoryFileSystem('/repo');
      const badYaml = `jobs:
  build:
    uses: ./.github/workflows/missing.yml
    steps:
      - uses: [broken
`;
      const parsed = parseWorkflowYaml(badYaml, 'file:///repo/.github/workflows/bad.yml');
      assert.strictEqual(parsed.hasSyntaxErrors, true);

      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);
      assert(Array.isArray(diags));
    });
  });

  describe('Path Resolution Semantics, Nested Repositories, Multi-Root, and Watchers', () => {
    it('resolves ./ relative to workspace root rather than workflow directory, and $/ relative to repository root', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/actions/root-action/action.yml', 'name: Root Action');
      mfs.addFile('.github/workflows/reusable.yml', 'on: workflow_call');

      const yaml = `name: Nested File Location
jobs:
  call_wf:
    uses: ./.github/workflows/reusable.yml
  run_steps:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/root-action
      - uses: $/.github/actions/root-action
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///repo/.github/workflows/sub/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 0);
    });

    it('enforces nested repository boundaries when a nested .git repository exists inside a workspace', async () => {
      const mfs = new MemoryFileSystem('/ws');
      mfs.addFile('.github/actions/parent-action/action.yml', 'name: Parent');
      mfs.addDir('services/api/.git');
      mfs.addFile('services/api/.github/actions/api-action/action.yml', 'name: API Action');

      const yaml = `name: Nested Repo
jobs:
  api:
    runs-on: ubuntu-latest
    steps:
      - uses: ./.github/actions/api-action
      - uses: $/.github/actions/api-action
      - uses: ./../../.github/actions/parent-action
`;
      const parsed = parseWorkflowYaml(yaml, 'file:///ws/services/api/.github/workflows/ci.yml');
      const analyzer = new ReferenceAnalyzer(mfs, '/ws');
      const diags = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(diags.length, 1);
      assert.strictEqual(diags[0].safeFix, undefined);
      assert(diags[0].message.includes('traverses outside'));
    });

    it('scans multi-root workspaces and excludes generated directories on real filesystem', async () => {
      const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'ccg-multiroot-'));
      const origFolders = vscode.workspace.workspaceFolders;
      const origGetFolder = vscode.workspace.getWorkspaceFolder;

      try {
        const rootA = path.join(tmpRoot, 'repo-a');
        const rootB = path.join(tmpRoot, 'repo-b');

        await fs.mkdir(path.join(rootA, '.github', 'workflows'), { recursive: true });
        await fs.mkdir(path.join(rootA, '.github', 'actions', 'Build-A'), { recursive: true });
        await fs.writeFile(path.join(rootA, '.github', 'actions', 'Build-A', 'action.yml'), 'name: A');
        await fs.writeFile(
          path.join(rootA, '.github', 'workflows', 'ci.yml'),
          'jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ./.github/actions/build-a\n'
        );

        await fs.mkdir(path.join(rootB, '.github', 'workflows'), { recursive: true });
        await fs.writeFile(path.join(rootB, '.github', 'workflows', 'Target.yml'), 'on: workflow_call');
        await fs.writeFile(
          path.join(rootB, '.github', 'workflows', 'caller.yml'),
          'jobs:\n  b:\n    uses: $/.github/workflows/target.yml\n'
        );
        await fs.mkdir(path.join(rootB, 'node_modules', '.github', 'workflows'), { recursive: true });
        await fs.writeFile(
          path.join(rootB, 'node_modules', '.github', 'workflows', 'ignored.yml'),
          'jobs:\n  x:\n    uses: ./.github/workflows/nope.yml\n'
        );

        const nfsB = new NodeFileSystem(rootB);
        const foundInB = await nfsB.findFiles('**/*.yml');
        assert(foundInB.every(f => !f.includes('node_modules')), 'node_modules must be excluded');

        (vscode.workspace as any).workspaceFolders = [
          { uri: vscode.Uri.file(rootA), name: 'repo-a', index: 0 },
          { uri: vscode.Uri.file(rootB), name: 'repo-b', index: 1 }
        ];
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
          (vscode.workspace.workspaceFolders || []).find(f => u.fsPath.startsWith(f.uri.fsPath));

        const collection = vscode.languages.createDiagnosticCollection('multiroot-test');
        const state = new DiagnosticState();
        const scanner = new WorkflowScanner(collection, state);

        const scannedCount = await scanner.scanWorkspace();
        assert.strictEqual(scannedCount, 3);

        const diags = state.getAllDiagnostics();
        assert.strictEqual(diags.length, 2);
        assert.strictEqual(diags[0].safeFix?.replacement, './.github/actions/Build-A');
        assert.strictEqual(diags[1].safeFix?.replacement, '$/.github/workflows/Target.yml');
      } finally {
        (vscode.workspace as any).workspaceFolders = origFolders;
        (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
        await fs.rm(tmpRoot, { recursive: true, force: true });
      }
    });

    it('registers action/workflow watchers, excludes generated paths, and triggers debounced scans on create/rename/delete', async () => {
      assert.strictEqual(isExcludedWorkspacePath('/repo/node_modules/pkg/action.yml'), true);
      assert.strictEqual(isExcludedWorkspacePath('/repo/.git/hooks/action.yml'), true);
      assert.strictEqual(isExcludedWorkspacePath('/repo/dist/action.yml'), true);
      assert.strictEqual(isExcludedWorkspacePath('/repo/.github/actions/build/action.yml'), false);

      assert.strictEqual(isActionMetadataUri(vscode.Uri.file('/repo/.github/actions/foo/action.yml')), true);
      assert.strictEqual(isActionMetadataUri(vscode.Uri.file('/repo/.github/actions/foo/action.yaml')), true);
      assert.strictEqual(isActionMetadataUri(vscode.Uri.file('/repo/node_modules/x/action.yml')), false);
      assert.strictEqual(isLocalActionUri(vscode.Uri.file('/repo/.github/actions/my-dir')), true);

      const origCreateWatcher = vscode.workspace.createFileSystemWatcher;
      const origOnRenameFiles = (vscode.workspace as any).onDidRenameFiles;

      const watcherPatterns: string[] = [];
      let actionMetadataCreateHandler: ((u: vscode.Uri) => void) | undefined;
      let renameFilesHandler: ((e: { files: { oldUri: vscode.Uri; newUri: vscode.Uri }[] }) => void) | undefined;

      (vscode.workspace as any).createFileSystemWatcher = (glob: string) => {
        watcherPatterns.push(glob);
        return {
          onDidCreate: (cb: (u: vscode.Uri) => void) => {
            if (glob === '**/action.{yml,yaml}') {
              actionMetadataCreateHandler = cb;
            }
            return { dispose: () => {} };
          },
          onDidChange: () => ({ dispose: () => {} }),
          onDidDelete: () => ({ dispose: () => {} }),
          dispose: () => {}
        };
      };

      (vscode.workspace as any).onDidRenameFiles = (cb: any) => {
        renameFilesHandler = cb;
        return { dispose: () => {} };
      };

      let scanWorkspaceCalls = 0;
      const clearedUris: string[] = [];
      const mockScanner = {
        scanDocument: async () => {},
        scanWorkspace: async () => {
          scanWorkspaceCalls++;
          return 0;
        },
        clearFile: (u: vscode.Uri) => {
          clearedUris.push(u.toString());
        }
      } as unknown as WorkflowScanner;

      const watcher = new LifecycleWatcher(mockScanner);
      try {
        assert(watcherPatterns.includes('**/.github/actions/**'));
        assert(watcherPatterns.includes('**/action.{yml,yaml}'));
        assert(watcherPatterns.includes('**/.github/workflows/**/*.{yml,yaml}'));

        actionMetadataCreateHandler?.(vscode.Uri.file('/repo/node_modules/foo/action.yml'));
        await new Promise(r => setTimeout(r, 600));
        assert.strictEqual(scanWorkspaceCalls, 0);

        actionMetadataCreateHandler?.(vscode.Uri.file('/repo/.github/actions/foo/action.yml'));
        await new Promise(r => setTimeout(r, 600));
        assert.strictEqual(scanWorkspaceCalls, 1);

        const oldWf = vscode.Uri.file('/repo/.github/workflows/old.yml');
        const newWf = vscode.Uri.file('/repo/.github/workflows/new.yml');
        renameFilesHandler?.({ files: [{ oldUri: oldWf, newUri: newWf }] });
        assert.strictEqual(clearedUris.includes(oldWf.toString()), true);
        await new Promise(r => setTimeout(r, 600));
        assert.strictEqual(scanWorkspaceCalls, 2);
      } finally {
        watcher.dispose();
        (vscode.workspace as any).createFileSystemWatcher = origCreateWatcher;
        (vscode.workspace as any).onDidRenameFiles = origOnRenameFiles;
      }
    });
  });

  describe('Quick Fix, Bulk Actions, Stale Protection, and Commands Compatibility', () => {
    let origShowInfo: any;
    let origShowWarn: any;
    let origOpenDoc: any;
    let origApplyEdit: any;

    beforeEach(() => {
      origShowInfo = vscode.window.showInformationMessage;
      origShowWarn = vscode.window.showWarningMessage;
      origOpenDoc = vscode.workspace.openTextDocument;
      origApplyEdit = vscode.workspace.applyEdit;
    });

    afterEach(() => {
      (vscode.window as any).showInformationMessage = origShowInfo;
      (vscode.window as any).showWarningMessage = origShowWarn;
      (vscode.workspace as any).openTextDocument = origOpenDoc;
      (vscode.workspace as any).applyEdit = origApplyEdit;
    });

    it('combines new uses: findings with existing run: findings cleanly in Quick Fix and bulk scopes', async () => {
      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('package.json', JSON.stringify({ scripts: { build: 'tsc', test: 'mocha', rest: 'echo' } }));
      mfs.addFile('.github/actions/Build-App/action.yml', 'name: Build');
      mfs.addFile('.github/workflows/Deploy.yml', 'on: workflow_call');

      const yaml = `name: Mixed
jobs:
  deploy:
    uses: ./.github/workflows/deploy.yml
  ci:
    runs-on: ubuntu-latest
    steps:
      - uses: $/.github/actions/build-app
      - run: npm run buid
      - run: npm run pest
`;
      const uri = vscode.Uri.parse('file:///repo/.github/workflows/mixed.yml');
      const parsed = parseWorkflowYaml(yaml, uri.toString());
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');
      const items = await analyzer.analyzeWorkflow(parsed);

      assert.strictEqual(items.length, 4);
      const state = new DiagnosticState();
      state.setFileDiagnostics(uri.toString(), items);
      assert.strictEqual(state.getSafeFixesForFile(uri.toString()).length, 3);

      const actionDiagItem = items.find(i => i.type === 'local-action')!;
      const vsDiag = toVsCodeDiagnostic(actionDiagItem);
      const doc = {
        uri,
        version: 1,
        getText: (r?: vscode.Range) => {
          if (!r) return yaml;
          const lines = yaml.split('\n');
          return lines[r.start.line].slice(r.start.character, r.end.character);
        }
      } as unknown as vscode.TextDocument;

      const provider = new CiCommandGuardCodeActionProvider(state);
      const actions = provider.provideCodeActions(
        doc,
        vsDiag.range,
        { diagnostics: [vsDiag], triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined }
      );
      assert.strictEqual(actions.length, 3);
      assert(actions[0].title.includes('$/' + '.github/actions/Build-App'));

      const pestDiag = toVsCodeDiagnostic(items.find(i => i.message.includes('pest'))!);
      const pestActions = provider.provideCodeActions(
        doc,
        pestDiag.range,
        { diagnostics: [pestDiag], triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined }
      );
      assert.strictEqual(pestActions.filter(a => a.title.startsWith('Fix this reference')).length, 0);

      let docContent = yaml;
      (vscode.workspace as any).openTextDocument = async () => ({
        uri,
        version: 1,
        getText: (r?: vscode.Range) => {
          if (!r) return docContent;
          return docContent.split('\n')[r.start.line].slice(r.start.character, r.end.character);
        }
      });
      (vscode.workspace as any).applyEdit = async (edit: vscode.WorkspaceEdit) => {
        for (const [, edits] of edit.entries()) {
          for (const e of edits) {
            const lines = docContent.split('\n');
            const line = lines[e.range.start.line];
            lines[e.range.start.line] =
              line.slice(0, e.range.start.character) + e.newText + line.slice(e.range.end.character);
            docContent = lines.join('\n');
          }
        }
        return true;
      };

      const appliedSingle = await executeApplySingleFix(uri, actionDiagItem.safeFix!);
      assert.strictEqual(appliedSingle, true);
      assert(docContent.includes('uses: $/.github/actions/Build-App'));
    });

    it('leaves all files unchanged on Cancel and aborts batch on stale document version', async () => {
      const state = new DiagnosticState();
      const uri1 = vscode.Uri.parse('file:///repo/.github/workflows/a.yml');
      const uri2 = vscode.Uri.parse('file:///repo/.github/workflows/b.yml');

      const yaml1 = 'jobs:\n  a:\n    uses: ./.github/workflows/deploy.yml\n';
      const yaml2 = 'jobs:\n  b:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: $/.github/actions/build-app\n';

      const mfs = new MemoryFileSystem('/repo');
      mfs.addFile('.github/workflows/Deploy.yml', 'on: workflow_call');
      mfs.addFile('.github/actions/Build-App/action.yml', 'name: Build');
      const analyzer = new ReferenceAnalyzer(mfs, '/repo');

      state.setFileDiagnostics(uri1.toString(), await analyzer.analyzeWorkflow(parseWorkflowYaml(yaml1, uri1.toString())));
      state.setFileDiagnostics(uri2.toString(), await analyzer.analyzeWorkflow(parseWorkflowYaml(yaml2, uri2.toString())));

      let docVersion1 = 1;
      const docs = new Map<string, string>([
        [uri1.toString(), yaml1],
        [uri2.toString(), yaml2]
      ]);

      (vscode.workspace as any).openTextDocument = async (u: vscode.Uri) => ({
        uri: u,
        version: u.toString() === uri1.toString() ? docVersion1 : 1,
        getText: () => docs.get(u.toString()) || ''
      });

      let applyEditCalls = 0;
      (vscode.workspace as any).applyEdit = async (edit: vscode.WorkspaceEdit) => {
        applyEditCalls++;
        for (const [u, edits] of edit.entries()) {
          let content = docs.get(u.toString())!;
          const sorted = [...edits].sort((a, b) => b.range.start.line - a.range.start.line);
          for (const e of sorted) {
            const lines = content.split('\n');
            const line = lines[e.range.start.line];
            lines[e.range.start.line] =
              line.slice(0, e.range.start.character) + e.newText + line.slice(e.range.end.character);
            content = lines.join('\n');
          }
          docs.set(u.toString(), content);
        }
        return true;
      };

      (vscode.window as any).showInformationMessage = async () => undefined;
      const fileCancelRes = await executeFixAllInFile(uri1, state);
      assert.strictEqual(fileCancelRes, false);
      assert.strictEqual(applyEditCalls, 0);
      assert.strictEqual(docs.get(uri1.toString()), yaml1);

      (vscode.window as any).showInformationMessage = async () => {
        docVersion1 = 2;
        return 'Apply Changes';
      };
      const staleWsRes = await executeFixAllInWorkspace(state);
      assert.strictEqual(staleWsRes, false);
      assert.strictEqual(applyEditCalls, 0);
      assert.strictEqual(docs.get(uri2.toString()), yaml2);

      docVersion1 = 1;
      (vscode.window as any).showInformationMessage = async () => 'Apply Changes';
      const validWsRes = await executeFixAllInWorkspace(state);
      assert.strictEqual(validWsRes, true);
      assert.strictEqual(applyEditCalls, 1);
      assert(docs.get(uri1.toString())!.includes('Deploy.yml'));
      assert(docs.get(uri2.toString())!.includes('Build-App'));
    });

    it('registers all existing commands cleanly on activation', async () => {
      const origRegisterCmd = vscode.commands.registerCommand;
      const registered: string[] = [];
      (vscode.commands as any).registerCommand = (cmd: string) => {
        registered.push(cmd);
        return { dispose: () => {} };
      };

      try {
        const ctx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        await activate(ctx);
        assert(registered.includes('ci-command-guard.scanCurrentFile'));
        assert(registered.includes('ci-command-guard.scanWorkspace'));
        assert(registered.includes('ci-command-guard.fixAllInFile'));
        assert(registered.includes('ci-command-guard.fixAllInWorkspace'));
        assert(registered.includes('ci-command-guard.applySingleFix'));
        deactivate();
      } finally {
        (vscode.commands as any).registerCommand = origRegisterCmd;
      }
    });
  });
});
