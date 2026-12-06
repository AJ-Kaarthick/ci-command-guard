import * as path from 'node:path';
import {
  DiagnosticItem,
  ExtractedReference,
  IFileSystem,
  SafeFix,
  WorkflowParseResult
} from '../types';
import { normalizePath } from './fs';
import { PathResolver } from './pathResolver';
import { findUnambiguousScriptCorrection } from './similarity';

function fileUriToPath(fileUri: string): string {
  if (fileUri.startsWith('file://')) {
    try {
      const url = new URL(fileUri);
      let p = decodeURIComponent(url.pathname);
      if (/^\/[A-Za-z]:/.test(p)) {
        p = p.slice(1);
      }
      return normalizePath(p);
    } catch {
      return normalizePath(fileUri.replace(/^file:\/\//, ''));
    }
  }
  return normalizePath(fileUri);
}

export class ReferenceAnalyzer {
  private pathResolver: PathResolver;
  private packageJsonCache = new Map<string, { exists: boolean; valid: boolean; data?: any }>();

  constructor(private fs: IFileSystem, private rootDir: string) {
    this.pathResolver = new PathResolver(fs, rootDir);
  }

  /**
   * Resolves the applicable workspace/repository root for a workflow file.
   * Handles nested git repositories inside a workspace folder when `.git` is present.
   */
  private async resolveApplicableRoot(fileUri: string): Promise<PathResolver> {
    const workspaceRoot = this.pathResolver.getRootDir();
    const wfPath = fileUriToPath(fileUri);
    const rel = normalizePath(path.relative(workspaceRoot, wfPath));

    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return this.pathResolver;
    }

    let current = normalizePath(path.dirname(wfPath));
    while (current.length >= workspaceRoot.length) {
      const gitMarker = normalizePath(path.resolve(current, '.git'));
      if ((await this.fs.dirExists(gitMarker)) || (await this.fs.fileExists(gitMarker))) {
        return current === workspaceRoot ? this.pathResolver : new PathResolver(this.fs, current);
      }
      if (current === workspaceRoot) {
        break;
      }
      const parent = normalizePath(path.dirname(current));
      if (parent === current) {
        break;
      }
      current = parent;
    }

    return this.pathResolver;
  }

  async analyzeWorkflow(parseResult: WorkflowParseResult): Promise<DiagnosticItem[]> {
    const diagnostics: DiagnosticItem[] = [];
    const fileUri = parseResult.fileUri;
    const resolver = await this.resolveApplicableRoot(fileUri);

    // 1. Analyze Working Directory Scopes
    for (const scope of parseResult.workingDirScopes) {
      if (scope.isDynamic) continue;

      const check = await resolver.checkDirWithCase(scope.rawPath);
      if (check.exists && check.isExact) {
        continue; // Valid
      }

      const id = `working-dir-${scope.range.startLine}-${scope.range.startCol}`;

      if (check.exists && !check.isExact && check.actualRelativePath) {
        // Safe case-only correction
        const actual = check.actualRelativePath;
        diagnostics.push({
          id,
          type: 'working-directory',
          severity: 'error',
          fileUri,
          range: scope.range,
          message: [
            `Broken working-directory reference: '${scope.rawPath}'`,
            `• Looked in: ${scope.rawPath}`,
            `• Reason: Directory exists with different casing ('${actual}')`,
            `• Suggested fix: Replace with '${actual}'`
          ].join('\n'),
          explanation: {
            what: `Working directory '${scope.rawPath}'`,
            where: scope.rawPath,
            why: `Directory exists with different casing ('${actual}')`,
            safeAction: `Replace with '${actual}'`
          },
          safeFix: {
            title: `Fix this reference: Replace '${scope.rawPath}' with '${actual}'`,
            replacement: actual,
            expectedOriginalText: scope.rawPath,
            range: scope.range,
            isSafe: true,
            fileUri
          }
        });
      } else {
        // Missing directory (no safe fix)
        diagnostics.push({
          id,
          type: 'working-directory',
          severity: 'error',
          fileUri,
          range: scope.range,
          message: [
            `Broken working-directory reference: '${scope.rawPath}'`,
            `• Looked in: ${scope.rawPath}`,
            `• Reason: Directory does not exist in repository`,
            `• Action: Create directory '${scope.rawPath}' or update the working-directory path`
          ].join('\n'),
          explanation: {
            what: `Working directory '${scope.rawPath}'`,
            where: scope.rawPath,
            why: `Directory does not exist in repository`,
            safeAction: `Create directory '${scope.rawPath}' or update the working-directory path`
          }
        });
      }
    }

    // 2. Analyze References (Package Scripts, Local Files, Local Actions, Reusable Workflows)
    for (const ref of parseResult.references) {
      if (ref.isDynamic) continue;

      if (ref.type === 'package-script') {
        const diag = await this.analyzePackageScript(ref, fileUri, resolver);
        if (diag) diagnostics.push(diag);
      } else if (ref.type === 'local-file') {
        const diag = await this.analyzeLocalFile(ref, fileUri, resolver);
        if (diag) diagnostics.push(diag);
      } else if (ref.type === 'local-action') {
        const diag = await this.analyzeLocalAction(ref, fileUri, resolver);
        if (diag) diagnostics.push(diag);
      } else if (ref.type === 'reusable-workflow') {
        const diag = await this.analyzeReusableWorkflow(ref, fileUri, resolver);
        if (diag) diagnostics.push(diag);
      }
    }

    return diagnostics;
  }

  private async getPackageJsonData(workingDir: string, resolver: PathResolver): Promise<{
    exists: boolean;
    valid: boolean;
    relPath: string;
    fullPath: string;
    scripts: Record<string, string>;
  }> {
    const fullPath = resolver.resolvePath(workingDir, 'package.json');
    const relPath = resolver.toRelativePath(fullPath);

    if (this.packageJsonCache.has(fullPath)) {
      const cached = this.packageJsonCache.get(fullPath)!;
      return {
        exists: cached.exists,
        valid: cached.valid,
        relPath,
        fullPath,
        scripts: cached.data?.scripts || {}
      };
    }

    const exists = await this.fs.fileExists(fullPath);
    if (!exists) {
      this.packageJsonCache.set(fullPath, { exists: false, valid: false });
      return { exists: false, valid: false, relPath, fullPath, scripts: {} };
    }

    try {
      const content = await this.fs.readFile(fullPath);
      const parsed = JSON.parse(content);
      const scripts = typeof parsed.scripts === 'object' && parsed.scripts !== null ? parsed.scripts : {};
      this.packageJsonCache.set(fullPath, { exists: true, valid: true, data: { scripts } });
      return { exists: true, valid: true, relPath, fullPath, scripts };
    } catch {
      this.packageJsonCache.set(fullPath, { exists: true, valid: false });
      return { exists: true, valid: false, relPath, fullPath, scripts: {} };
    }
  }

  private async analyzePackageScript(
    ref: ExtractedReference,
    fileUri: string,
    resolver: PathResolver
  ): Promise<DiagnosticItem | null> {
    const pkg = await this.getPackageJsonData(ref.effectiveWorkingDir, resolver);
    const id = `pkg-script-${ref.range.startLine}-${ref.range.startCol}`;

    if (!pkg.exists) {
      return {
        id,
        type: 'package-script',
        severity: 'error',
        fileUri,
        range: ref.range,
        message: [
          `Broken package script reference: '${ref.target}'`,
          `• Looked in: ${pkg.relPath}`,
          `• Reason: package.json not found in working directory '${ref.effectiveWorkingDir}'`,
          `• Action: Ensure package.json exists or adjust working-directory`
        ].join('\n'),
        explanation: {
          what: `Package script '${ref.target}'`,
          where: pkg.relPath,
          why: `package.json not found in working directory '${ref.effectiveWorkingDir}'`,
          safeAction: `Ensure package.json exists or adjust working-directory`
        }
      };
    }

    if (!pkg.valid) {
      return {
        id,
        type: 'package-script',
        severity: 'error',
        fileUri,
        range: ref.range,
        message: [
          `Broken package script reference: '${ref.target}'`,
          `• Looked in: ${pkg.relPath}`,
          `• Reason: package.json contains invalid JSON syntax`,
          `• Action: Fix JSON syntax in ${pkg.relPath}`
        ].join('\n'),
        explanation: {
          what: `Package script '${ref.target}'`,
          where: pkg.relPath,
          why: `package.json contains invalid JSON syntax`,
          safeAction: `Fix JSON syntax in ${pkg.relPath}`
        }
      };
    }

    if (ref.target in pkg.scripts) {
      return null; // Valid script
    }

    // Script does not exist in package.json
    const scriptKeys = Object.keys(pkg.scripts);
    const safeCorrection = findUnambiguousScriptCorrection(ref.target, scriptKeys);

    if (safeCorrection) {
      return {
        id,
        type: 'package-script',
        severity: 'error',
        fileUri,
        range: ref.range,
        message: [
          `Broken package script reference: '${ref.target}'`,
          `• Looked in: ${pkg.relPath}`,
          `• Reason: Script '${ref.target}' is not declared in package.json scripts`,
          `• Suggested fix: Replace with '${safeCorrection}'`
        ].join('\n'),
        explanation: {
          what: `Package script '${ref.target}'`,
          where: pkg.relPath,
          why: `Script '${ref.target}' is not declared in package.json scripts`,
          safeAction: `Replace with '${safeCorrection}'`
        },
        safeFix: {
          title: `Fix this reference: Replace '${ref.target}' with '${safeCorrection}'`,
          replacement: safeCorrection,
          expectedOriginalText: ref.target,
          range: ref.range,
          isSafe: true,
          fileUri
        }
      };
    }

    // No unambiguous fix
    return {
      id,
      type: 'package-script',
      severity: 'error',
      fileUri,
      range: ref.range,
      message: [
        `Broken package script reference: '${ref.target}'`,
        `• Looked in: ${pkg.relPath}`,
        `• Reason: Script '${ref.target}' is not declared in package.json scripts`,
        `• Action: Declare script '${ref.target}' in ${pkg.relPath} or manually correct the script name`
      ].join('\n'),
      explanation: {
        what: `Package script '${ref.target}'`,
        where: pkg.relPath,
        why: `Script '${ref.target}' is not declared in package.json scripts`,
        safeAction: `Declare script '${ref.target}' in ${pkg.relPath} or manually correct the script name`
      }
    };
  }

  private async analyzeLocalFile(
    ref: ExtractedReference,
    fileUri: string,
    resolver: PathResolver
  ): Promise<DiagnosticItem | null> {
    const check = await resolver.checkFileWithCase(ref.effectiveWorkingDir, ref.target);
    if (check.exists && check.isExact) {
      return null; // File exists
    }

    const id = `local-file-${ref.range.startLine}-${ref.range.startCol}`;
    const cleanWd = ref.effectiveWorkingDir === '.' ? '' : ref.effectiveWorkingDir;
    const lookedIn = cleanWd ? `${cleanWd}/${ref.target}` : ref.target;

    if (check.exists && !check.isExact && check.actualRelativePath) {
      const actual = check.actualRelativePath;
      return {
        id,
        type: 'local-file',
        severity: 'error',
        fileUri,
        range: ref.range,
        message: [
          `Broken local file reference: '${ref.target}'`,
          `• Looked in: ${lookedIn}`,
          `• Reason: File exists with different casing ('${actual}')`,
          `• Suggested fix: Replace with '${actual}'`
        ].join('\n'),
        explanation: {
          what: `Local file reference '${ref.target}'`,
          where: lookedIn,
          why: `File exists with different casing ('${actual}')`,
          safeAction: `Replace with '${actual}'`
        },
        safeFix: {
          title: `Fix this reference: Replace '${ref.target}' with '${actual}'`,
          replacement: actual,
          expectedOriginalText: ref.target,
          range: ref.range,
          isSafe: true,
          fileUri
        }
      };
    }

    // File missing completely
    return {
      id,
      type: 'local-file',
      severity: 'error',
      fileUri,
      range: ref.range,
      message: [
        `Broken local file reference: '${ref.target}'`,
        `• Looked in: ${lookedIn}`,
        `• Reason: File does not exist at target location`,
        `• Action: Create the file or correct the path reference`
      ].join('\n'),
      explanation: {
        what: `Local file reference '${ref.target}'`,
        where: lookedIn,
        why: `File does not exist at target location`,
        safeAction: `Create the file or correct the path reference`
      }
    };
  }

  private describeUsesRoot(prefix?: './' | '$/'): { short: string; context: string } {
    if (prefix === '$/') {
      return { short: 'repository root', context: 'repository root via $/' };
    }
    return { short: 'workspace root', context: 'workspace root via ./ (requires checkout)' };
  }

  private buildUsesDiagnostic(params: {
    id: string;
    type: 'local-action' | 'reusable-workflow';
    fileUri: string;
    ref: ExtractedReference;
    what: string;
    where: string;
    why: string;
    actionText: string;
    safeReplacement?: string;
  }): DiagnosticItem {
    const canFix = Boolean(
      params.safeReplacement && params.ref.rawText === params.ref.target
    );
    const label = params.type === 'local-action' ? 'local action' : 'reusable workflow';
    const actionPrefix = canFix ? 'Suggested fix' : 'Action';
    const safeFix: SafeFix | undefined = canFix && params.safeReplacement
      ? {
          title: `Fix this reference: Replace '${params.ref.rawText}' with '${params.safeReplacement}'`,
          replacement: params.safeReplacement,
          expectedOriginalText: params.ref.rawText,
          range: params.ref.range,
          isSafe: true,
          fileUri: params.fileUri
        }
      : undefined;

    return {
      id: params.id,
      type: params.type,
      severity: 'error',
      fileUri: params.fileUri,
      range: params.ref.range,
      message: [
        `Broken ${label} reference: '${params.ref.target}'`,
        `• Looked in: ${params.where}`,
        `• Reason: ${params.why}`,
        `• ${actionPrefix}: ${params.actionText}`
      ].join('\n'),
      explanation: {
        what: params.what,
        where: params.where,
        why: params.why,
        safeAction: params.actionText
      },
      safeFix
    };
  }

  private async inspectActionMetadata(dirFullPath: string): Promise<{
    valid: boolean;
    wrongCaseFilename?: string;
  }> {
    const entries = await this.fs.readDir(dirFullPath);
    for (const candidate of ['action.yml', 'action.yaml']) {
      if (entries.includes(candidate)) {
        const full = normalizePath(path.resolve(dirFullPath, candidate));
        if (await this.fs.fileExists(full)) {
          return { valid: true };
        }
      }
    }

    for (const entry of entries) {
      const lower = entry.toLowerCase();
      if (lower === 'action.yml' || lower === 'action.yaml') {
        const full = normalizePath(path.resolve(dirFullPath, entry));
        if (await this.fs.fileExists(full)) {
          return { valid: false, wrongCaseFilename: entry };
        }
      }
    }

    return { valid: false };
  }

  private async analyzeLocalAction(
    ref: ExtractedReference,
    fileUri: string,
    resolver: PathResolver
  ): Promise<DiagnosticItem | null> {
    const rawTarget = ref.target;
    const prefix = ref.usesPrefix;
    const subPathRaw = prefix ? rawTarget.slice(2) : rawTarget;
    const subPathClean = normalizePath(subPathRaw).replace(/\/+$/, '');
    const displayDir = subPathClean || '.';
    const id = `local-action-${ref.range.startLine}-${ref.range.startCol}`;
    const rootDesc = this.describeUsesRoot(prefix);
    const what = `Local action reference '${rawTarget}'`;

    // 1. Protect repository / workspace boundaries against '../' escapes
    const boundary = resolver.isWithinRoot(subPathClean || '.');
    if (!prefix || !boundary.withinBoundary) {
      return this.buildUsesDiagnostic({
        id,
        type: 'local-action',
        fileUri,
        ref,
        what,
        where: `Outside ${rootDesc.short} (${boundary.normalizedRelative})`,
        why: `Path traverses outside the applicable ${rootDesc.short} boundary`,
        actionText: `Use a local action directory inside the ${rootDesc.short} (e.g. '${prefix || './'}.github/actions/<action>')`
      });
    }

    // 2. Reject references pointing directly to a file rather than an action directory
    if (subPathClean && (await this.fs.fileExists(resolver.resolvePath('.', subPathClean)))) {
      return this.buildUsesDiagnostic({
        id,
        type: 'local-action',
        fileUri,
        ref,
        what,
        where: `${displayDir} (${rootDesc.context})`,
        why: `Path resolves to a file, but local step 'uses:' must point to a directory containing 'action.yml' or 'action.yaml'`,
        actionText: `Reference the containing directory instead of the metadata file`
      });
    }

    // 3. Check directory existence and casing
    const dirCheck = await resolver.checkDirWithCase(displayDir);

    if (dirCheck.exists && dirCheck.isExact) {
      const actualDirFull = resolver.resolvePath('.', displayDir);
      const meta = await this.inspectActionMetadata(actualDirFull);
      if (meta.valid) {
        return null; // Valid local action directory with action.yml or action.yaml
      }

      if (meta.wrongCaseFilename) {
        return this.buildUsesDiagnostic({
          id,
          type: 'local-action',
          fileUri,
          ref,
          what,
          where: `${displayDir}/${meta.wrongCaseFilename} (${rootDesc.context})`,
          why: `Action directory exists, but metadata file '${meta.wrongCaseFilename}' has incorrect casing; GitHub Actions requires 'action.yml' or 'action.yaml'`,
          actionText: `Rename '${meta.wrongCaseFilename}' to '${meta.wrongCaseFilename.toLowerCase()}' inside '${displayDir}'`
        });
      }

      return this.buildUsesDiagnostic({
        id,
        type: 'local-action',
        fileUri,
        ref,
        what,
        where: `${displayDir}/action.yml or action.yaml (${rootDesc.context})`,
        why: `Directory '${displayDir}' exists, but does not contain 'action.yml' or 'action.yaml'`,
        actionText: `Add an 'action.yml' or 'action.yaml' metadata file in '${displayDir}'`
      });
    }

    if (dirCheck.exists && !dirCheck.isExact && dirCheck.actualRelativePath) {
      const actualDir = dirCheck.actualRelativePath;
      const actualDirFull = resolver.resolvePath('.', actualDir);
      const meta = await this.inspectActionMetadata(actualDirFull);

      if (!meta.valid) {
        if (meta.wrongCaseFilename) {
          return this.buildUsesDiagnostic({
            id,
            type: 'local-action',
            fileUri,
            ref,
            what,
            where: `${actualDir}/${meta.wrongCaseFilename} (${rootDesc.context})`,
            why: `Directory matches '${actualDir}' case-insensitively, and metadata file '${meta.wrongCaseFilename}' has incorrect casing`,
            actionText: `Rename '${meta.wrongCaseFilename}' to '${meta.wrongCaseFilename.toLowerCase()}' and update workflow path to '${prefix}${actualDir}'`
          });
        }

        return this.buildUsesDiagnostic({
          id,
          type: 'local-action',
          fileUri,
          ref,
          what,
          where: `${actualDir}/action.yml or action.yaml (${rootDesc.context})`,
          why: `Directory matches '${actualDir}' case-insensitively, but '${actualDir}' does not contain 'action.yml' or 'action.yaml'`,
          actionText: `Add 'action.yml' or 'action.yaml' inside '${actualDir}' before updating the workflow reference`
        });
      }

      const correctedTarget = `${prefix}${actualDir}`;
      return this.buildUsesDiagnostic({
        id,
        type: 'local-action',
        fileUri,
        ref,
        what,
        where: `${displayDir} (${rootDesc.context})`,
        why: `Action directory exists with different casing ('${actualDir}')`,
        actionText: `Replace with '${correctedTarget}'`,
        safeReplacement: correctedTarget
      });
    }

    if (dirCheck.isAmbiguous && dirCheck.ambiguousCandidates) {
      return this.buildUsesDiagnostic({
        id,
        type: 'local-action',
        fileUri,
        ref,
        what,
        where: `${displayDir} (${rootDesc.context})`,
        why: `Multiple directories match '${displayDir}' case-insensitively (${dirCheck.ambiguousCandidates.join(', ')})`,
        actionText: `Update 'uses:' manually to match the exact casing of the intended action directory`
      });
    }

    return this.buildUsesDiagnostic({
      id,
      type: 'local-action',
      fileUri,
      ref,
      what,
      where: `${displayDir} (${rootDesc.context})`,
      why: `Action directory does not exist at '${displayDir}'`,
      actionText: `Create directory '${displayDir}' with 'action.yml' or 'action.yaml', or correct the 'uses:' path`
    });
  }

  private async analyzeReusableWorkflow(
    ref: ExtractedReference,
    fileUri: string,
    resolver: PathResolver
  ): Promise<DiagnosticItem | null> {
    const rawTarget = ref.target;
    const prefix = ref.usesPrefix;
    const subPathRaw = prefix ? rawTarget.slice(2) : rawTarget;
    const subPathClean = normalizePath(subPathRaw).replace(/\/+$/, '');
    const id = `reusable-workflow-${ref.range.startLine}-${ref.range.startCol}`;
    const rootDesc = this.describeUsesRoot(prefix);
    const what = `Reusable workflow reference '${rawTarget}'`;

    // 1. Protect repository / workspace boundaries against '../' escapes
    const boundary = resolver.isWithinRoot(subPathClean || '.');
    if (!prefix || !boundary.withinBoundary) {
      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `Outside ${rootDesc.short} (${boundary.normalizedRelative})`,
        why: `Path traverses outside the applicable ${rootDesc.short} boundary`,
        actionText: `Reference a reusable workflow directly under '${prefix || './'}.github/workflows/'`
      });
    }

    // 2. Enforce GitHub Actions restriction: files must reside directly inside .github/workflows/
    const segments = subPathClean.split('/').filter(s => s && s !== '.');
    if (
      segments.length > 3 &&
      segments[0]?.toLowerCase() === '.github' &&
      segments[1]?.toLowerCase() === 'workflows'
    ) {
      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `${subPathClean} (${rootDesc.context})`,
        why: `Nested subdirectories under '.github/workflows/' are not supported for reusable workflow references`,
        actionText: `Move the reusable workflow file directly into '.github/workflows/' and update the reference`
      });
    }

    if (
      segments.length !== 3 ||
      segments[0]?.toLowerCase() !== '.github' ||
      segments[1]?.toLowerCase() !== 'workflows'
    ) {
      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `${subPathClean || '.'} (${rootDesc.context})`,
        why: `Reusable workflows must reside directly inside '.github/workflows/'`,
        actionText: `Reference a '.yml' or '.yaml' file directly under '${prefix}.github/workflows/'`
      });
    }

    const fileNameLower = segments[2].toLowerCase();
    if (!fileNameLower.endsWith('.yml') && !fileNameLower.endsWith('.yaml')) {
      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `${subPathClean} (${rootDesc.context})`,
        why: `Reusable workflow files must have a '.yml' or '.yaml' extension`,
        actionText: `Reference a valid '.yml' or '.yaml' file inside '${prefix}.github/workflows/'`
      });
    }

    // 3. Check exact file existence and case-only mismatches
    const check = await resolver.checkFileWithCase('.', subPathClean);
    if (check.exists && check.isExact) {
      return null; // Valid reusable workflow reference
    }

    if (check.exists && !check.isExact && check.actualRelativePath) {
      const actualPath = check.actualRelativePath;
      const lowerExtValid = actualPath.endsWith('.yml') || actualPath.endsWith('.yaml');
      if (actualPath.startsWith('.github/workflows/') && lowerExtValid) {
        const correctedTarget = `${prefix}${actualPath}`;
        return this.buildUsesDiagnostic({
          id,
          type: 'reusable-workflow',
          fileUri,
          ref,
          what,
          where: `${subPathClean} (${rootDesc.context})`,
          why: `Reusable workflow exists with different casing ('${actualPath}')`,
          actionText: `Replace with '${correctedTarget}'`,
          safeReplacement: correctedTarget
        });
      }

      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `${subPathClean} (${rootDesc.context})`,
        why: `Target file exists as '${actualPath}', which does not match required lowercase '.github/workflows/*.{yml,yaml}' convention`,
        actionText: `Ensure directory is '.github/workflows/' with lowercase '.yml' or '.yaml' extension`
      });
    }

    if (check.isAmbiguous && check.ambiguousCandidates) {
      return this.buildUsesDiagnostic({
        id,
        type: 'reusable-workflow',
        fileUri,
        ref,
        what,
        where: `${subPathClean} (${rootDesc.context})`,
        why: `Multiple workflow files match case-insensitively (${check.ambiguousCandidates.join(', ')})`,
        actionText: `Update 'uses:' manually to match the intended workflow filename's exact casing`
      });
    }

    return this.buildUsesDiagnostic({
      id,
      type: 'reusable-workflow',
      fileUri,
      ref,
      what,
      where: `${subPathClean} (${rootDesc.context})`,
      why: `Reusable workflow file does not exist at '${subPathClean}'`,
      actionText: `Create '${subPathClean}' or correct the reusable workflow path`
    });
  }
}
