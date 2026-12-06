#!/usr/bin/env node
'use strict';

const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const BUNDLE_PATH = path.join(REPO_ROOT, 'dist', 'extension.js');

/**
 * Runs an isolated child Node process against a standalone copy (or extracted VSIX)
 * of extension.js with NO access to the workspace node_modules directory.
 */
function runIsolatedBundleActivationSmoke(bundleFilePath, label) {
  assert(fs.existsSync(bundleFilePath), `${label}: Bundle not found at ${bundleFilePath}`);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-smoke-exec-'));
  const workspaceFixture = path.join(tempDir, 'workspace');

  try {
    // Copy bundle into a directory completely isolated from workspace node_modules
    const isolatedBundle = path.join(tempDir, 'isolated-bundle.js');
    fs.copyFileSync(bundleFilePath, isolatedBundle);

    // Create a minimal realistic workflow repository fixture on disk
    fs.mkdirSync(path.join(workspaceFixture, '.github', 'workflows'), { recursive: true });
    fs.mkdirSync(path.join(workspaceFixture, '.github', 'actions', 'Build-App'), { recursive: true });
    fs.writeFileSync(
      path.join(workspaceFixture, '.github', 'actions', 'Build-App', 'action.yml'),
      'name: Build App\nruns:\n  using: composite\n  steps: []\n'
    );
    fs.writeFileSync(
      path.join(workspaceFixture, 'package.json'),
      JSON.stringify({ name: 'smoke-fixture', scripts: { build: 'echo build', test: 'echo test' } }, null, 2)
    );
    fs.writeFileSync(
      path.join(workspaceFixture, '.github', 'workflows', 'ci.yml'),
      [
        'name: Smoke CI',
        'jobs:',
        '  caller:',
        '    uses: $/.github/workflows/missing.yml',
        '  main:',
        '    runs-on: ubuntu-latest',
        '    steps:',
        '      - uses: ./.github/actions/build-app',
        '      - run: npm run buid',
        ''
      ].join('\n')
    );

    // Child script executed inside an isolated Node runtime with zero repo dependencies
    const childScript = `
const assert = require('node:assert');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');

const bundlePath = process.env.CCG_BUNDLE_PATH;
const workspaceRoot = process.env.CCG_WORKSPACE_ROOT;

const registeredCommands = new Map();
const diagnosticCollections = [];
const codeActionProviders = [];
const warnings = [];
const infos = [];

class Position {
  constructor(line, character) {
    this.line = line;
    this.character = character;
  }
}

class Range {
  constructor(startLine, startChar, endLine, endChar) {
    this.start = new Position(startLine, startChar);
    this.end = new Position(endLine, endChar);
  }
}

class Uri {
  constructor(scheme, fsPath) {
    this.scheme = scheme;
    this.path = fsPath.replace(/\\\\/g, '/');
    this.fsPath = fsPath;
  }
  toString() {
    return this.scheme + '://' + this.path;
  }
  static file(p) {
    return new Uri('file', path.resolve(p));
  }
  static parse(val) {
    const idx = val.indexOf('://');
    if (idx !== -1) {
      return new Uri(val.slice(0, idx), val.slice(idx + 3));
    }
    return Uri.file(val);
  }
}

class Diagnostic {
  constructor(range, message, severity) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}

class CodeActionKind {
  constructor(value) { this.value = value; }
}
CodeActionKind.QuickFix = new CodeActionKind('quickfix');

class CodeAction {
  constructor(title, kind) {
    this.title = title;
    this.kind = kind;
  }
}

class WorkspaceEdit {
  replace() {}
}

class DiagnosticCollection {
  constructor(name) {
    this.name = name;
    this.entries = new Map();
  }
  set(uri, diags) {
    this.entries.set(uri.toString(), diags);
  }
  get(uri) {
    return this.entries.get(uri.toString());
  }
  delete(uri) {
    this.entries.delete(uri.toString());
  }
  clear() {
    this.entries.clear();
  }
  dispose() {
    this.clear();
  }
}

const folderUri = Uri.file(workspaceRoot);
const vscodeMock = {
  Position,
  Range,
  Uri,
  Diagnostic,
  DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
  CodeActionKind,
  CodeAction,
  WorkspaceEdit,
  languages: {
    createDiagnosticCollection(name) {
      const col = new DiagnosticCollection(name);
      diagnosticCollections.push(col);
      return col;
    },
    registerCodeActionsProvider(selector, provider, meta) {
      codeActionProviders.push({ selector, provider, meta });
      return { dispose() {} };
    }
  },
  commands: {
    registerCommand(cmd, handler) {
      registeredCommands.set(cmd, handler);
      return { dispose() {} };
    }
  },
  window: {
    activeTextEditor: undefined,
    showInformationMessage: async (msg) => { infos.push(msg); return undefined; },
    showWarningMessage: async (msg) => { warnings.push(msg); return undefined; },
    showErrorMessage: async (msg) => { warnings.push(msg); return undefined; }
  },
  workspace: {
    workspaceFolders: [{ uri: folderUri, name: 'smoke-ws', index: 0 }],
    getWorkspaceFolder: () => ({ uri: folderUri, name: 'smoke-ws', index: 0 }),
    openTextDocument: async (u) => {
      const text = fs.readFileSync(u.fsPath, 'utf8');
      return { uri: u, version: 1, getText: () => text };
    },
    applyEdit: async () => true,
    onDidChangeTextDocument: () => ({ dispose() {} }),
    onDidOpenTextDocument: () => ({ dispose() {} }),
    onDidSaveTextDocument: () => ({ dispose() {} }),
    onDidCloseTextDocument: () => ({ dispose() {} }),
    onDidCreateFiles: () => ({ dispose() {} }),
    onDidDeleteFiles: () => ({ dispose() {} }),
    onDidRenameFiles: () => ({ dispose() {} }),
    createFileSystemWatcher: () => ({
      onDidCreate: () => ({ dispose() {} }),
      onDidChange: () => ({ dispose() {} }),
      onDidDelete: () => ({ dispose() {} }),
      dispose() {}
    })
  }
};

const origResolve = Module._resolveFilename;
Module._resolveFilename = function(request, parent, isMain, options) {
  if (request === 'vscode') return 'vscode';
  return origResolve.apply(this, arguments);
};
require.cache['vscode'] = {
  id: 'vscode',
  filename: 'vscode',
  loaded: true,
  exports: vscodeMock
};

(async () => {
  const ext = require(bundlePath);
  assert.strictEqual(typeof ext.activate, 'function', 'Bundle must export activate()');
  assert.strictEqual(typeof ext.deactivate, 'function', 'Bundle must export deactivate()');

  const context = { subscriptions: [] };
  await ext.activate(context);

  const expectedCommands = [
    'ci-command-guard.scanCurrentFile',
    'ci-command-guard.scanWorkspace',
    'ci-command-guard.fixAllInFile',
    'ci-command-guard.fixAllInWorkspace',
    'ci-command-guard.applySingleFix'
  ];
  for (const cmd of expectedCommands) {
    assert(registeredCommands.has(cmd), 'Missing registered command: ' + cmd);
  }
  assert.strictEqual(codeActionProviders.length, 1, 'Expected 1 CodeActionProvider registered');
  assert.strictEqual(diagnosticCollections.length, 1, 'Expected 1 DiagnosticCollection registered');

  // Execute registered scanWorkspace command against temp fixture
  await registeredCommands.get('ci-command-guard.scanWorkspace')();

  const col = diagnosticCollections[0];
  const ciUri = Uri.file(path.join(workspaceRoot, '.github', 'workflows', 'ci.yml'));
  const foundDiags = col.get(ciUri) || [];
  assert.strictEqual(
    foundDiags.length,
    3,
    'Expected 3 diagnostics (missing reusable workflow, local action case mismatch, npm script typo), got ' + foundDiags.length
  );

  // Verify graceful deactivation
  ext.deactivate();
  assert.strictEqual(col.entries.size, 0, 'DiagnosticCollection should be cleared on deactivate()');
  for (const sub of context.subscriptions) {
    if (sub && typeof sub.dispose === 'function') sub.dispose();
  }

  console.log('ISOLATED_SMOKE_OK diagnostics=' + foundDiags.length + ' commands=' + registeredCommands.size);
})().catch((err) => {
  console.error(err);
  process.exit(1);
});
`;

    const res = spawnSync(process.execPath, ['-e', childScript], {
      cwd: tempDir,
      env: {
        ...process.env,
        NODE_PATH: '',
        CCG_BUNDLE_PATH: isolatedBundle,
        CCG_WORKSPACE_ROOT: workspaceFixture
      },
      encoding: 'utf8'
    });

    if (res.status !== 0) {
      throw new Error(
        `${label} isolated activation smoke failed (exit ${res.status}):\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`
      );
    }

    assert(res.stdout.includes('ISOLATED_SMOKE_OK'), `${label} unexpected stdout: ${res.stdout}`);
    console.log(`[PASS] ${label}: ${res.stdout.trim()}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function collectAllFilesRecursive(rootDir) {
  const results = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        results.push(path.relative(rootDir, full).replace(/\\/g, '/'));
      }
    }
  }
  walk(rootDir);
  return results;
}

function runVsixSmokeTest() {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const vsixPath = path.join(REPO_ROOT, `${pkg.name}-${pkg.version}.vsix`);
  assert(fs.existsSync(vsixPath), `Packaged VSIX not found at ${vsixPath}`);

  const extractDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ccg-vsix-extract-'));

  try {
    // Extract VSIX archive using unzip (with python3 zipfile fallback)
    let extracted = false;
    const unzipRes = spawnSync('unzip', ['-q', vsixPath, '-d', extractDir], { encoding: 'utf8' });
    if (unzipRes.status === 0) {
      extracted = true;
    } else {
      const pyRes = spawnSync(
        'python3',
        ['-m', 'zipfile', '-e', vsixPath, extractDir],
        { encoding: 'utf8' }
      );
      if (pyRes.status === 0) {
        extracted = true;
      } else {
        throw new Error(`Failed to extract VSIX:\nunzip: ${unzipRes.stderr}\npython3: ${pyRes.stderr}`);
      }
    }
    assert(extracted);

    const files = collectAllFilesRecursive(extractDir);
    const lowerMap = new Map(files.map(f => [f.toLowerCase(), f]));

    // 1. Required files inside VSIX
    const requiredLowerPaths = [
      'extension/package.json',
      'extension/dist/extension.js',
      'extension/readme.md',
      'extension/changelog.md',
      'extension/support.md',
      'extension/license.txt',
      'extension/media/icon.png',
      'extension/media/overview.png',
      'extension/media/quick-fix-preview.png',
      'extension/media/bulk-review-preview.png'
    ];

    for (const reqPath of requiredLowerPaths) {
      assert(lowerMap.has(reqPath), `VSIX missing required file: ${reqPath}. Found: ${files.join(', ')}`);
    }

    // Verify packaged manifest metadata
    const packagedPkg = JSON.parse(fs.readFileSync(path.join(extractDir, 'extension', 'package.json'), 'utf8'));
    assert.strictEqual(packagedPkg.version, pkg.version);
    assert.strictEqual(packagedPkg.main, './dist/extension.js');
    assert.strictEqual(packagedPkg.icon, 'media/icon.png');
    assert.strictEqual(packagedPkg.publisher, 'ajkaarthick');
    assert.strictEqual(packagedPkg.name, 'ci-command-guard');

    // 2. Excluded development/source/generator files must NOT be packaged
    const forbiddenChecks = [
      { label: 'src/', test: f => f.startsWith('extension/src/') },
      { label: 'test/', test: f => f.startsWith('extension/test/') },
      { label: 'scripts/', test: f => f.startsWith('extension/scripts/') },
      { label: 'node_modules/', test: f => f.includes('node_modules/') },
      { label: '*.ts files', test: f => f.endsWith('.ts') && !f.endsWith('.d.ts') },
      { label: 'tsconfig.json', test: f => f === 'extension/tsconfig.json' },
      { label: '*.map source maps', test: f => f.endsWith('.map') },
      { label: 'media/*.py generators', test: f => f.startsWith('extension/media/') && f.endsWith('.py') },
      { label: 'package-lock.json', test: f => f === 'extension/package-lock.json' }
    ];

    for (const rule of forbiddenChecks) {
      const bad = files.filter(rule.test);
      assert.strictEqual(bad.length, 0, `VSIX must exclude ${rule.label}, found: ${bad.join(', ')}`);
    }

    console.log(`[PASS] VSIX archive structure verified (${files.length} files, size=${fs.statSync(vsixPath).size} bytes)`);

    // 3. Load and activate extracted production bundle in isolated Node process
    const extractedBundle = path.join(extractDir, 'extension', 'dist', 'extension.js');
    runIsolatedBundleActivationSmoke(extractedBundle, `Extracted VSIX Bundle (${path.basename(vsixPath)})`);
  } finally {
    fs.rmSync(extractDir, { recursive: true, force: true });
  }
}

const args = new Set(process.argv.slice(2));
if (args.size === 0 || args.has('--bundle')) {
  runIsolatedBundleActivationSmoke(BUNDLE_PATH, 'Production Bundle (dist/extension.js)');
}
if (args.has('--vsix')) {
  runVsixSmokeTest();
}
