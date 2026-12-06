import * as path from 'node:path';
import { IFileSystem } from '../types';
import { normalizePath } from './fs';

export interface CaseCheckResult {
  exists: boolean;
  isExact: boolean;
  actualRelativePath?: string;
  isAmbiguous?: boolean;
  ambiguousCandidates?: string[];
}

export class PathResolver {
  private baseDir: string;

  constructor(private fs: IFileSystem, rootDir: string) {
    this.baseDir = normalizePath(path.resolve(rootDir));
  }

  getRootDir(): string {
    return this.baseDir;
  }

  /**
   * Checks whether a relative path remains inside this resolver's root directory.
   */
  isWithinRoot(targetPath: string): { withinBoundary: boolean; normalizedRelative: string } {
    const norm = normalizePath(targetPath);
    if (path.isAbsolute(norm)) {
      return { withinBoundary: false, normalizedRelative: norm };
    }
    const resolved = normalizePath(path.resolve(this.baseDir, norm));
    const rel = normalizePath(path.relative(this.baseDir, resolved));
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return { withinBoundary: false, normalizedRelative: rel };
    }
    return { withinBoundary: true, normalizedRelative: rel || '.' };
  }

  /**
   * Resolves a path relative to workspace root and working directory.
   */
  resolvePath(workingDir: string, relativeOrAbsolutePath: string): string {
    const norm = normalizePath(relativeOrAbsolutePath);
    if (path.isAbsolute(norm)) {
      return norm;
    }
    const cleanWd = workingDir === '.' ? '' : workingDir;
    const combined = cleanWd ? path.posix.join(cleanWd, norm) : norm;
    return normalizePath(path.resolve(this.baseDir, combined));
  }

  /**
   * Returns path relative to workspace root.
   */
  toRelativePath(fullPath: string): string {
    const rel = normalizePath(path.relative(this.baseDir, fullPath));
    return rel || '.';
  }

  private async resolveCaseSegments(
    startBase: string,
    segments: string[],
    finalKind: 'file' | 'dir',
    preserveLeadingDotSlash: boolean
  ): Promise<CaseCheckResult> {
    let currentDir = startBase;
    const correctedSegments: string[] = [];

    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg === '..') {
        return { exists: false, isExact: false };
      }

      const isFinalFile = finalKind === 'file' && i === segments.length - 1;
      const entries = await this.fs.readDir(currentDir);

      const exact = entries.find(e => e === seg);
      if (exact) {
        const exactPath = normalizePath(path.resolve(currentDir, exact));
        const exactOk = isFinalFile
          ? await this.fs.fileExists(exactPath)
          : await this.fs.dirExists(exactPath);
        if (exactOk) {
          correctedSegments.push(exact);
          currentDir = exactPath;
          continue;
        }
      }

      const rawCaseMatches = entries.filter(e => e.toLowerCase() === seg.toLowerCase());
      const validMatches: string[] = [];
      for (const candidate of rawCaseMatches) {
        const candidatePath = normalizePath(path.resolve(currentDir, candidate));
        const ok = isFinalFile
          ? await this.fs.fileExists(candidatePath)
          : await this.fs.dirExists(candidatePath);
        if (ok) {
          validMatches.push(candidate);
        }
      }

      if (validMatches.length === 1) {
        const match = validMatches[0];
        correctedSegments.push(match);
        currentDir = normalizePath(path.resolve(currentDir, match));
      } else if (validMatches.length > 1) {
        return {
          exists: false,
          isExact: false,
          isAmbiguous: true,
          ambiguousCandidates: validMatches
        };
      } else {
        return { exists: false, isExact: false };
      }
    }

    const correctedPath = (preserveLeadingDotSlash ? './' : '') + correctedSegments.join('/');
    const finalFullPath = normalizePath(path.resolve(startBase, correctedSegments.join('/')));
    const existsFinal = finalKind === 'file'
      ? await this.fs.fileExists(finalFullPath)
      : await this.fs.dirExists(finalFullPath);

    if (existsFinal) {
      return {
        exists: true,
        isExact: false,
        actualRelativePath: correctedPath
      };
    }

    return { exists: false, isExact: false };
  }

  /**
   * Checks if a file exists, or if there is a unique case-only mismatch.
   */
  async checkFileWithCase(workingDir: string, targetPath: string): Promise<CaseCheckResult> {
    const fullPath = this.resolvePath(workingDir, targetPath);
    if (await this.fs.fileExists(fullPath)) {
      return { exists: true, isExact: true };
    }

    const cleanTarget = normalizePath(targetPath);
    const startBase = workingDir === '.' ? this.baseDir : normalizePath(path.resolve(this.baseDir, workingDir));
    const segments = cleanTarget.split('/').filter(s => s && s !== '.');
    return this.resolveCaseSegments(startBase, segments, 'file', targetPath.startsWith('./'));
  }

  /**
   * Checks if a directory exists, or if there is a unique case-only mismatch.
   */
  async checkDirWithCase(dirPath: string): Promise<CaseCheckResult> {
    const cleanDir = normalizePath(dirPath).replace(/\/+$/, '') || '.';
    const fullPath = this.resolvePath('.', cleanDir);
    if (await this.fs.dirExists(fullPath)) {
      return { exists: true, isExact: true };
    }

    const segments = cleanDir.split('/').filter(s => s && s !== '.');
    return this.resolveCaseSegments(this.baseDir, segments, 'dir', dirPath.startsWith('./'));
  }
}
