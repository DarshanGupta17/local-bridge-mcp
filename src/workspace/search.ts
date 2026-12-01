import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { WorkspaceFilesystem } from "./filesystem.js";
import { compileGlob } from "./glob.js";
import { isSensitivePath, normalizeRelativePath } from "./security.js";

const DEFAULT_IGNORE_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "coverage",
  ".next",
  "target",
  "vendor",
  ".venv",
  "__pycache__",
]);

export interface SearchMatch {
  file: string;
  line: number;
  text: string;
}

export interface SearchOptions {
  allowSensitiveTargets?: boolean;
  maxFileBytes?: number;
  isRegex?: boolean;
  caseSensitive?: boolean;
  include?: string;
  maxResults?: number;
}

export async function searchInWorkspace(
  fsApi: WorkspaceFilesystem,
  query: string,
  scopePath?: string,
  options?: SearchOptions
): Promise<SearchMatch[]> {
  if (!query.trim()) {
    return [];
  }

  const allowSensitive = options?.allowSensitiveTargets ?? false;
  const maxFileBytes = options?.maxFileBytes ?? 2 * 1024 * 1024;
  const maxMatches = Math.min(Math.max(options?.maxResults ?? 200, 1), 500);
  const caseSensitive = options?.caseSensitive ?? true;
  const includeMatcher = options?.include?.trim() ? compileGlob(options.include.trim()) : undefined;

  let regex: RegExp | undefined;
  if (options?.isRegex) {
    regex = new RegExp(query, caseSensitive ? "" : "i");
  } else if (!caseSensitive) {
    query = query.toLowerCase();
  }

  const matchLine = (line: string): boolean => {
    if (regex) {
      return regex.test(line);
    }
    return caseSensitive ? line.includes(query) : line.toLowerCase().includes(query);
  };

  /** Use real path so path.relative() is stable when /tmp vs /private/tmp differ (macOS CI). */
  const workspaceRoot = fsApi.rootReal;
  const matches: SearchMatch[] = [];

  if (scopePath) {
    const displayScope = normalizeRelativePath(scopePath);
    const abs = await fsApi.resolveRelativePath(displayScope);
    const stat = await fs.stat(abs);

    if (stat.isFile()) {
      if (isSensitivePath(displayScope) && !allowSensitive) {
        throw new Error("Sensitive file search requires user approval before reading.");
      }
      await searchFile(abs, workspaceRoot, matchLine, matches, maxMatches, allowSensitive, maxFileBytes, includeMatcher);
      return matches;
    }

    if (stat.isDirectory()) {
      await walkAndSearch(abs, workspaceRoot, matchLine, matches, maxMatches, allowSensitive, maxFileBytes, includeMatcher);
      return matches;
    }
  }

  await walkAndSearch(workspaceRoot, workspaceRoot, matchLine, matches, maxMatches, allowSensitive, maxFileBytes, includeMatcher);
  return matches;
}

async function walkAndSearch(
  startDir: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp
): Promise<void> {
  const dirQueue: string[] = [startDir];

  while (dirQueue.length > 0 && matches.length < maxMatches) {
    const dirs = dirQueue.splice(0, 16);
    const candidateFiles: string[] = [];

    await Promise.all(
      dirs.map(async (dir) => {
        if (matches.length >= maxMatches) {
          return;
        }
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }

        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            if (!DEFAULT_IGNORE_DIRS.has(entry.name)) {
              dirQueue.push(full);
            }
          } else if (entry.isFile()) {
            candidateFiles.push(full);
          }
        }
      })
    );

    for (let i = 0; i < candidateFiles.length && matches.length < maxMatches; i += 16) {
      const batch = candidateFiles.slice(i, i + 16);
      await Promise.all(
        batch.map((filePath) =>
          searchFile(
            filePath,
            workspaceRoot,
            matchLine,
            matches,
            maxMatches,
            allowSensitiveTargets,
            maxFileBytes,
            includeMatcher
          )
        )
      );
    }
  }
}

async function searchFile(
  filePath: string,
  workspaceRoot: string,
  matchLine: (line: string) => boolean,
  matches: SearchMatch[],
  maxMatches: number,
  allowSensitiveTargets: boolean,
  maxFileBytes: number,
  includeMatcher?: RegExp
): Promise<void> {
  if (matches.length >= maxMatches) {
    return;
  }

  const relativeFile = path.relative(workspaceRoot, filePath).replace(/\\/g, "/");
  if (isSensitivePath(relativeFile) && !allowSensitiveTargets) {
    return;
  }
  if (includeMatcher && !includeMatcher.test(relativeFile)) {
    return;
  }

  try {
    const stat = await fs.stat(filePath);
    if (stat.size > maxFileBytes || stat.size === 0) {
      return;
    }
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if (matches.length >= maxMatches) {
        return;
      }
      const line = lines[idx];
      if (matchLine(line)) {
        matches.push({
          file: relativeFile,
          line: idx + 1,
          text: line.trimEnd(),
        });
      }
    }
  } catch {
    // Skip unreadable files
  }
}
