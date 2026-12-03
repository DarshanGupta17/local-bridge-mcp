export interface SurgicalEditResult {
  newContent: string;
  replacements: number;
  additions: number;
  removals: number;
}

/**
 * Applies a surgical string replacement (adapted from OpenCode's edit tool).
 * Uses exact match first, then falls back to line-trimmed matching when
 * replaceAll is false and the trimmed block is unique.
 */
export function applySurgicalEdit(
  content: string,
  oldString: string,
  newString: string,
  replaceAll = false
): SurgicalEditResult {
  if (!oldString) {
    throw new Error("old_string must not be empty for edit_file. Use create_file for new files.");
  }
  if (oldString === newString) {
    throw new Error("old_string and new_string must be different.");
  }

  const normalizedContent = content.replace(/\r\n/g, "\n");
  const normalizedOld = oldString.replace(/\r\n/g, "\n");
  const normalizedNew = newString.replace(/\r\n/g, "\n");
  const useCrlf = content.includes("\r\n");

  const exactCount = countOccurrences(normalizedContent, normalizedOld);
  let updated: string;
  let replacements = 0;

  if (exactCount > 0) {
    if (!replaceAll && exactCount > 1) {
      throw new Error(
        `old_string matched ${exactCount} locations. Include more surrounding context or set replace_all: true.`
      );
    }
    if (replaceAll) {
      updated = normalizedContent.split(normalizedOld).join(normalizedNew);
      replacements = exactCount;
    } else {
      const idx = normalizedContent.indexOf(normalizedOld);
      updated =
        normalizedContent.slice(0, idx) +
        normalizedNew +
        normalizedContent.slice(idx + normalizedOld.length);
      replacements = 1;
    }
  } else {
    // Fallback: line-trimmed match for minor indentation drift (single match only)
    const matched = findLineTrimmedMatch(normalizedContent, normalizedOld);
    if (!matched) {
      throw new Error(
        "old_string not found in file. Read the relevant lines first and include exact surrounding context."
      );
    }
    updated =
      normalizedContent.slice(0, matched.start) +
      normalizedNew +
      normalizedContent.slice(matched.end);
    replacements = 1;
  }

  const finalContent = useCrlf ? updated.replace(/\n/g, "\r\n") : updated;
  const oldLines = normalizedOld.split("\n").length;
  const newLines = normalizedNew.split("\n").length;

  return {
    newContent: finalContent,
    replacements,
    additions: Math.max(0, newLines - oldLines) * replacements,
    removals: Math.max(0, oldLines - newLines) * replacements,
  };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let pos = 0;
  while (true) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) {
      break;
    }
    count++;
    pos = idx + needle.length;
  }
  return count;
}

function findLineTrimmedMatch(
  content: string,
  search: string
): { start: number; end: number } | undefined {
  const contentLines = content.split("\n");
  const searchLines = search.split("\n");
  if (searchLines.length === 0 || searchLines.length > contentLines.length) {
    return undefined;
  }

  const trimmedSearch = searchLines.map((l) => l.trim());
  const matches: Array<{ start: number; end: number }> = [];

  for (let i = 0; i <= contentLines.length - searchLines.length; i++) {
    let allMatch = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (contentLines[i + j].trim() !== trimmedSearch[j]) {
        allMatch = false;
        break;
      }
    }
    if (allMatch) {
      let start = 0;
      for (let k = 0; k < i; k++) {
        start += contentLines[k].length + 1;
      }
      let end = start;
      for (let k = 0; k < searchLines.length; k++) {
        end += contentLines[i + k].length + (k < searchLines.length - 1 ? 1 : 0);
      }
      matches.push({ start, end });
      if (matches.length > 1) {
        return undefined; // Ambiguous
      }
    }
  }

  return matches[0];
}

export type PatchOperation =
  | { type: "add"; path: string; content: string }
  | { type: "delete"; path: string }
  | { type: "update"; path: string; moveTo?: string; hunks: PatchHunk[] };

export interface PatchHunk {
  contextHeader?: string;
  lines: Array<{ kind: " " | "-" | "+"; text: string }>;
}

/**
 * Parses OpenCode's `*** Begin Patch` / `*** End Patch` format into structured operations.
 */
export function parseBeginPatch(patchText: string): PatchOperation[] {
  const rawLines = patchText.replace(/\r\n/g, "\n").split("\n");
  let i = 0;

  while (i < rawLines.length && rawLines[i].trim() === "") {
    i++;
  }
  if (i >= rawLines.length || !rawLines[i].startsWith("*** Begin Patch")) {
    throw new Error("Patch must start with '*** Begin Patch'.");
  }
  i++;

  const ops: PatchOperation[] = [];
  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line.startsWith("*** End Patch")) {
      return ops;
    }

    if (line.startsWith("*** Add File: ")) {
      const filePath = line.slice("*** Add File: ".length).trim();
      i++;
      const added: string[] = [];
      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("+")) {
          added.push(l.slice(1));
        } else if (l === "") {
          added.push("");
        } else {
          throw new Error(`Invalid line in Add File (${filePath}): expected '+' prefix.`);
        }
        i++;
      }
      ops.push({ type: "add", path: filePath, content: added.join("\n") });
      continue;
    }

    if (line.startsWith("*** Delete File: ")) {
      const filePath = line.slice("*** Delete File: ".length).trim();
      i++;
      ops.push({ type: "delete", path: filePath });
      continue;
    }

    if (line.startsWith("*** Update File: ")) {
      const filePath = line.slice("*** Update File: ".length).trim();
      i++;
      let moveTo: string | undefined;
      if (i < rawLines.length && rawLines[i].startsWith("*** Move to: ")) {
        moveTo = rawLines[i].slice("*** Move to: ".length).trim();
        i++;
      }

      const hunks: PatchHunk[] = [];
      let currentHunk: PatchHunk | undefined;

      while (i < rawLines.length && !rawLines[i].startsWith("*** ")) {
        const l = rawLines[i];
        if (l.startsWith("@@")) {
          currentHunk = {
            contextHeader: l.slice(2).trim() || undefined,
            lines: [],
          };
          hunks.push(currentHunk);
          i++;
          continue;
        }
        if (!currentHunk) {
          if (l.trim() === "") {
            i++;
            continue;
          }
          currentHunk = { lines: [] };
          hunks.push(currentHunk);
        }
        if (l.startsWith("+") || l.startsWith("-") || l.startsWith(" ")) {
          currentHunk.lines.push({ kind: l[0] as " " | "-" | "+", text: l.slice(1) });
        } else if (l === "\\ No newline at end of file") {
          // ignore marker
        } else {
          currentHunk.lines.push({ kind: " ", text: l });
        }
        i++;
      }

      ops.push({ type: "update", path: filePath, moveTo, hunks });
      continue;
    }

    if (line.trim() === "") {
      i++;
      continue;
    }

    throw new Error(`Unexpected patch directive: ${line}`);
  }

  throw new Error("Patch must end with '*** End Patch'.");
}

/**
 * Applies parsed Update File hunks to a file's text content.
 */
export function applyPatchHunks(content: string, hunks: PatchHunk[]): string {
  const useCrlf = content.includes("\r\n");
  let lines = content.replace(/\r\n/g, "\n").split("\n");

  for (const hunk of hunks) {
    const oldSeq = hunk.lines.filter((l) => l.kind !== "+").map((l) => l.text);
    const newSeq = hunk.lines.filter((l) => l.kind !== "-").map((l) => l.text);

    if (oldSeq.length === 0) {
      lines.push(...newSeq);
      continue;
    }

    let searchStart = 0;
    if (hunk.contextHeader) {
      const headerIdx = lines.findIndex((l) => l.includes(hunk.contextHeader!));
      if (headerIdx >= 0) {
        searchStart = headerIdx;
      }
    }

    let matchIdx = findSubsequence(lines, oldSeq, searchStart, false);
    if (matchIdx === -1 && searchStart > 0) {
      matchIdx = findSubsequence(lines, oldSeq, 0, false);
    }
    if (matchIdx === -1) {
      matchIdx = findSubsequence(lines, oldSeq, searchStart, true);
    }
    if (matchIdx === -1) {
      throw new Error(
        `Patch hunk failed to match${hunk.contextHeader ? ` near '${hunk.contextHeader}'` : ""}.`
      );
    }

    lines = [
      ...lines.slice(0, matchIdx),
      ...newSeq,
      ...lines.slice(matchIdx + oldSeq.length),
    ];
  }

  const joined = lines.join("\n");
  return useCrlf ? joined.replace(/\n/g, "\r\n") : joined;
}

function findSubsequence(
  lines: string[],
  seq: string[],
  startIndex: number,
  trimmed: boolean
): number {
  for (let i = startIndex; i <= lines.length - seq.length; i++) {
    let ok = true;
    for (let j = 0; j < seq.length; j++) {
      const a = trimmed ? lines[i + j].trim() : lines[i + j];
      const b = trimmed ? seq[j].trim() : seq[j];
      if (a !== b) {
        ok = false;
        break;
      }
    }
    if (ok) {
      return i;
    }
  }
  return -1;
}

export interface EditSnapshot {
  path: string;
  previousContent: string | null;
  existed: boolean;
  tool: string;
  timestamp: number;
}

export class EditHistoryStore {
  private readonly stack: EditSnapshot[] = [];
  private readonly maxEntries: number;
  private readonly listeners = new Set<() => void>();

  constructor(maxEntries = 30) {
    this.maxEntries = maxEntries;
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  record(snapshot: EditSnapshot): void {
    this.stack.push(snapshot);
    if (this.stack.length > this.maxEntries) {
      this.stack.shift();
    }
    this.notify();
  }

  peekLatest(): EditSnapshot | undefined {
    return this.stack[this.stack.length - 1];
  }

  get size(): number {
    return this.stack.length;
  }

  popLatest(targetPath?: string): EditSnapshot | undefined {
    if (!targetPath) {
      const popped = this.stack.pop();
      if (popped) {
        this.notify();
      }
      return popped;
    }
    for (let i = this.stack.length - 1; i >= 0; i--) {
      if (this.stack[i].path === targetPath) {
        const popped = this.stack.splice(i, 1)[0];
        this.notify();
        return popped;
      }
    }
    return undefined;
  }
}
