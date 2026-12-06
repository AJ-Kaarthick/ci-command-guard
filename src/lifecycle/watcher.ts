import * as vscode from 'vscode';
import { isWorkflowUri, WorkflowScanner } from './scanner';

const EXCLUDED_DIR_SEGMENTS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.vscode-test'
]);

export function isExcludedWorkspacePath(uriPath: string): boolean {
  const segments = uriPath.replace(/\\/g, '/').split('/').filter(Boolean);
  return segments.some(seg => EXCLUDED_DIR_SEGMENTS.has(seg));
}

export function isActionMetadataUri(uri: vscode.Uri): boolean {
  const norm = uri.path.replace(/\\/g, '/');
  if (isExcludedWorkspacePath(norm)) return false;
  const lower = norm.toLowerCase();
  return lower.endsWith('/action.yml') || lower.endsWith('/action.yaml');
}

export function isLocalActionUri(uri: vscode.Uri): boolean {
  const norm = uri.path.replace(/\\/g, '/');
  if (isExcludedWorkspacePath(norm)) return false;
  return norm.includes('/.github/actions/') || isActionMetadataUri(uri);
}

export class LifecycleWatcher implements vscode.Disposable {
  private disposables: vscode.Disposable[] = [];
  private docChangeTimers = new Map<string, NodeJS.Timeout>();
  private workspaceDebounceTimer: NodeJS.Timeout | undefined;

  constructor(private scanner: WorkflowScanner) {
    this.registerListeners();
  }

  private registerListeners(): void {
    // 1. Text document changes (typing in open workflow) - debounced 300ms
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument(e => {
        if (!isWorkflowUri(e.document.uri) || isExcludedWorkspacePath(e.document.uri.path)) return;

        const key = e.document.uri.toString();
        const existing = this.docChangeTimers.get(key);
        if (existing) clearTimeout(existing);

        const timer = setTimeout(() => {
          this.scanner.scanDocument(e.document);
          this.docChangeTimers.delete(key);
        }, 300);

        this.docChangeTimers.set(key, timer);
      })
    );

    // 2. Document opened
    this.disposables.push(
      vscode.workspace.onDidOpenTextDocument(doc => {
        if (isWorkflowUri(doc.uri) && !isExcludedWorkspacePath(doc.uri.path)) {
          this.scanner.scanDocument(doc);
        }
      })
    );

    // 3. Document saved (workflows, reusable workflows, and action metadata)
    if (typeof (vscode.workspace as any).onDidSaveTextDocument === 'function') {
      this.disposables.push(
        vscode.workspace.onDidSaveTextDocument(doc => {
          if (isExcludedWorkspacePath(doc.uri.path)) return;
          if (isWorkflowUri(doc.uri)) {
            this.scanner.scanDocument(doc);
            this.debounceWorkspaceScan();
          } else if (isActionMetadataUri(doc.uri)) {
            this.debounceWorkspaceScan();
          }
        })
      );
    }

    // 4. Document closed (clear pending debounce timer)
    this.disposables.push(
      vscode.workspace.onDidCloseTextDocument(doc => {
        const key = doc.uri.toString();
        const existing = this.docChangeTimers.get(key);
        if (existing) {
          clearTimeout(existing);
          this.docChangeTimers.delete(key);
        }
      })
    );

    // 5. Workspace file/directory create, rename, and delete events
    if (typeof (vscode.workspace as any).onDidCreateFiles === 'function') {
      this.disposables.push(
        vscode.workspace.onDidCreateFiles(e => {
          if (e.files.some(uri => !isExcludedWorkspacePath(uri.path))) {
            this.debounceWorkspaceScan();
          }
        })
      );
    }

    if (typeof (vscode.workspace as any).onDidDeleteFiles === 'function') {
      this.disposables.push(
        vscode.workspace.onDidDeleteFiles(e => {
          let relevant = false;
          for (const uri of e.files) {
            if (isExcludedWorkspacePath(uri.path)) continue;
            relevant = true;
            if (isWorkflowUri(uri)) {
              this.scanner.clearFile(uri);
            }
          }
          if (relevant) {
            this.debounceWorkspaceScan();
          }
        })
      );
    }

    if (typeof (vscode.workspace as any).onDidRenameFiles === 'function') {
      this.disposables.push(
        vscode.workspace.onDidRenameFiles(e => {
          let relevant = false;
          for (const { oldUri, newUri } of e.files) {
            if (isExcludedWorkspacePath(oldUri.path) && isExcludedWorkspacePath(newUri.path)) {
              continue;
            }
            relevant = true;
            if (isWorkflowUri(oldUri)) {
              this.scanner.clearFile(oldUri);
            }
          }
          if (relevant) {
            this.debounceWorkspaceScan();
          }
        })
      );
    }

    this.watchPattern('**/.github/workflows/**/*.{yml,yaml}', {
      watchChange: true,
      onDeleteUri: uri => this.scanner.clearFile(uri)
    });
    this.watchPattern('**/.github/actions/**', { watchChange: true });
    this.watchPattern('**/action.{yml,yaml}', { watchChange: true });
    this.watchPattern('**/package.json', { watchChange: true });
    this.watchPattern('**/*.{js,mjs,cjs,ts,sh,bash,py}', { watchChange: false });
  }

  private watchPattern(
    glob: string,
    options: { watchChange: boolean; onDeleteUri?: (uri: vscode.Uri) => void }
  ): void {
    const watcher = vscode.workspace.createFileSystemWatcher(glob);
    watcher.onDidCreate(uri => {
      if (!isExcludedWorkspacePath(uri.path)) {
        this.debounceWorkspaceScan();
      }
    });
    if (options.watchChange) {
      watcher.onDidChange(uri => {
        if (!isExcludedWorkspacePath(uri.path)) {
          this.debounceWorkspaceScan();
        }
      });
    }
    watcher.onDidDelete(uri => {
      if (!isExcludedWorkspacePath(uri.path)) {
        if (options.onDeleteUri) {
          options.onDeleteUri(uri);
        }
        this.debounceWorkspaceScan();
      }
    });
    this.disposables.push(watcher);
  }

  private debounceWorkspaceScan(): void {
    if (this.workspaceDebounceTimer) {
      clearTimeout(this.workspaceDebounceTimer);
    }
    this.workspaceDebounceTimer = setTimeout(() => {
      this.scanner.scanWorkspace();
    }, 500);
  }

  dispose(): void {
    for (const timer of this.docChangeTimers.values()) {
      clearTimeout(timer);
    }
    this.docChangeTimers.clear();

    if (this.workspaceDebounceTimer) {
      clearTimeout(this.workspaceDebounceTimer);
    }

    for (const d of this.disposables) {
      d.dispose();
    }
    this.disposables = [];
  }
}
