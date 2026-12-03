import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LocalBridgeError } from "../core/errors.js";
import { toolErrorFromLocalBridge, toolErrorMessage } from "../core/errors.js";
import type { AppServices } from "../core/appServices.js";
import { contentSha256, fileStatFingerprint } from "../filesystem/contentHash.js";
import {
  buildDirectoryDeletePreview,
  directoryExists,
  missingDirectoryChain,
  pathIsExistingFile,
} from "../workspace/directories.js";
import { searchInWorkspace } from "../workspace/search.js";
import { globWorkspaceFiles } from "../workspace/glob.js";
import {
  applyPatchHunks,
  applySurgicalEdit,
  parseBeginPatch,
} from "../workspace/editing.js";
import {
  isSensitiveDirectoryPath,
  isSensitivePath,
  normalizeRelativePath,
} from "../security/sensitivePathDetector.js";
import { PermissionManager } from "../security/permissionManager.js";
import type { WorkspaceManager } from "../security/workspaceManager.js";
import type { Logger } from "../logger.js";
import { registerExecutionTools } from "./executionTools.js";
import { registerLspTools } from "./lspTools.js";

export interface ToolHandlersContext {
  services: AppServices;
  workspace: WorkspaceManager;
  log: Logger;
  permissions: PermissionManager;
  getClientLabel: () => string;
  onToolCall?: (name: string) => void;
}

export function registerMcpTools(server: McpServer, ctx: ToolHandlersContext): void {
  const security = () => ctx.services.security;
  const editHistory = ctx.services.editHistory;

  server.registerTool(
    "read_file",
    {
      description:
        "Read a file from the connected workspace. Supports optional 1-based line offset and limit for fast partial reads.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        offset: z.number().int().positive().optional().describe("Optional 1-based start line number"),
        limit: z.number().int().positive().optional().describe("Optional maximum number of lines to return"),
      },
    },
    async ({ path: filePath, offset, limit }) => {
      return runTool(ctx, "read_file", filePath, async () => {
        const resolved = await security().validateRead(filePath);
        const classification = security().classify(resolved.displayPath);
        if (classification.requiresReadPrompt) {
          const decision = await ctx.permissions.requestReadPermission(resolved.displayPath);
          if (decision === "deny") {
            throw new LocalBridgeError("USER_PERMISSION_DENIED", "Access denied by the user.");
          }
        }
        const payload = await security().readTextOrBinaryMetadata(resolved.displayPath);
        if (payload.kind === "binary") {
          return ok(payload.meta);
        }
        if (offset !== undefined || limit !== undefined) {
          const lines = payload.content.split(/\r?\n/);
          const startIdx = Math.max(0, (offset ?? 1) - 1);
          const count = limit ?? 500;
          const endIdx = Math.min(lines.length, startIdx + count);
          const numbered = lines
            .slice(startIdx, endIdx)
            .map((line, idx) => `${startIdx + idx + 1}: ${line}`)
            .join("\n");
          return ok(
            `File: ${resolved.displayPath} (lines ${startIdx + 1}-${endIdx} of ${lines.length})\n\n${numbered}`
          );
        }
        return ok(`File: ${resolved.displayPath}\n\n${payload.content}`);
      });
    }
  );

  server.registerTool(
    "glob_files",
    {
      description:
        "Find workspace files matching a glob pattern (e.g. 'src/**/*.ts'), sorted by most recently modified.",
      inputSchema: {
        pattern: z.string().describe("Glob pattern (e.g. '**/*.ts', 'src/**/*.{ts,tsx}')"),
        path: z.string().optional().describe("Optional workspace-relative directory scope"),
        maxResults: z.number().int().positive().optional().describe("Maximum files to return (default 200)"),
      },
    },
    async ({ pattern, path: scopePath, maxResults }) => {
      return runTool(ctx, "glob_files", scopePath ?? pattern, async () => {
        const results: string[] = [];
        let truncated = false;
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          const res = await globWorkspaceFiles(picked.fs, pattern, {
            scopePath: picked.relativePath,
            maxResults,
          });
          results.push(...res.files);
          truncated = res.truncated;
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            const res = await globWorkspaceFiles(fsApi, pattern, { maxResults });
            results.push(...res.files);
            truncated = truncated || res.truncated;
          }
        }
        if (results.length === 0) {
          return ok("No matching files found.");
        }
        return ok(
          `${results.join("\n")}${truncated ? "\n\n(Results truncated. Narrow your pattern or scope.)" : ""}`
        );
      });
    }
  );

  server.registerTool(
    "search_file",
    {
      description:
        "Search files in the workspace. Supports regex, case-insensitive search, and glob include filters.",
      inputSchema: {
        query: z.string().describe("Text or regex pattern to search for"),
        path: z.string().optional().describe("Optional workspace-relative file or directory scope"),
        isRegex: z.boolean().optional().describe("Treat query as a regular expression"),
        caseSensitive: z.boolean().optional().describe("Case-sensitive match (default true)"),
        include: z.string().optional().describe("Optional glob filter (e.g. '*.ts', 'src/**/*.tsx')"),
        maxResults: z.number().int().positive().optional().describe("Maximum matches to return (default 200)"),
      },
    },
    async ({ query, path: scopePath, isRegex, caseSensitive, include, maxResults }) => {
      return runTool(ctx, "search_file", scopePath ?? "(workspace)", async () => {
        let allowSensitive = false;
        if (scopePath) {
          const displayScope = normalizeRelativePath(scopePath);
          await security().resolvePath(displayScope);
          if (isSensitivePath(displayScope) || isSensitiveDirectoryPath(displayScope)) {
            const decision = await ctx.permissions.requestSensitiveSearchPermission(displayScope);
            if (decision === "deny") {
              throw new LocalBridgeError("USER_PERMISSION_DENIED", "Search denied by the user.");
            }
            allowSensitive = true;
          }
        }

        const searchOpts = {
          allowSensitiveTargets: allowSensitive,
          maxFileBytes: ctx.services.security.limits.maxSearchFileSize,
          isRegex,
          caseSensitive,
          include,
          maxResults,
        };

        const matches: Awaited<ReturnType<typeof searchInWorkspace>> = [];
        if (scopePath) {
          const picked = ctx.workspace.pickRootForRelative(scopePath);
          matches.push(...(await searchInWorkspace(picked.fs, query, picked.relativePath, searchOpts)));
        } else {
          for (const fsApi of ctx.workspace.allFilesystems()) {
            matches.push(
              ...(await searchInWorkspace(fsApi, query, undefined, {
                ...searchOpts,
                allowSensitiveTargets: false,
              }))
            );
          }
        }

        if (matches.length === 0) {
          return ok("No matches found.");
        }
        const lines = matches.map((m) => `${m.file}:${m.line}\n${m.text}`);
        return ok(lines.join("\n\n"));
      });
    }
  );

  server.registerTool(
    "write_file",
    {
      description:
        "Modify an existing file. User approval is required before any change is applied.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full new file content"),
      },
    },
    async ({ path: filePath, content }) => {
      return runTool(ctx, "write_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new LocalBridgeError("FILE_NOT_FOUND", "File not found. Use create_file to create new files.");
        }
        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          content
        );
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "Write denied by the user.");
        }
        await resolved.fs.writeFileAtomic(resolved.relativePath, content, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "write_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} modified`);
        return ok(`Successfully wrote ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "edit_file",
    {
      description:
        "Surgically edit an existing file by replacing old_string with new_string (faster and safer than write_file). Include 3+ lines of context so old_string is unique, or set replace_all: true.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        old_string: z.string().describe("Exact text block to replace"),
        new_string: z.string().describe("Replacement text"),
        replace_all: z.boolean().optional().describe("Replace all occurrences (default false)"),
      },
    },
    async ({ path: filePath, old_string, new_string, replace_all }) => {
      return runTool(ctx, "edit_file", filePath, async () => {
        const resolved = await security().resolvePath(filePath);
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
        if (snapshot === undefined) {
          throw new LocalBridgeError("FILE_NOT_FOUND", "File not found. Use create_file to create new files.");
        }
        const edited = applySurgicalEdit(snapshot, old_string, new_string, replace_all ?? false);
        security().assertWriteSize(edited.newContent);

        const contentHashBefore = contentSha256(snapshot);
        const decision = await ctx.permissions.requestWritePermission(
          resolved.displayPath,
          snapshot,
          edited.newContent,
          "edit_file"
        );
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "Edit denied by the user.");
        }

        await resolved.fs.writeFileAtomic(resolved.relativePath, edited.newContent, {
          expectedContentHash: contentHashBefore,
        });
        editHistory.record({
          path: resolved.displayPath,
          previousContent: snapshot,
          existed: true,
          tool: "edit_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} edited`);
        return ok(
          `Edited ${resolved.displayPath} (${edited.replacements} replacement(s), +${edited.additions}/-${edited.removals} lines)`
        );
      });
    }
  );

  server.registerTool(
    "apply_patch",
    {
      description:
        "Apply a multi-file patch in '*** Begin Patch' / '*** End Patch' format (supports '*** Update File:', '*** Add File:', '*** Delete File:').",
      inputSchema: {
        patch_text: z.string().describe("Full patch text in Begin/End Patch format"),
      },
    },
    async ({ patch_text }) => {
      return runTool(ctx, "apply_patch", "(patch)", async () => {
        const ops = parseBeginPatch(patch_text);
        if (ops.length === 0) {
          return ok("Patch contained no operations.");
        }

        // Phase 1: Validate all paths, compute new contents, and request permissions before mutating
        const planned: Array<
          | {
              kind: "update";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
              newContent: string;
              hash: string;
            }
          | {
              kind: "add";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              content: string;
            }
          | {
              kind: "delete";
              displayPath: string;
              resolved: Awaited<ReturnType<ReturnType<typeof security>["resolvePath"]>>;
              snapshot: string;
            }
        > = [];

        for (const op of ops) {
          if (op.type === "update") {
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new LocalBridgeError("FILE_NOT_FOUND", `Patch target not found: ${op.path}`);
            }
            const newContent = applyPatchHunks(snapshot, op.hunks);
            security().assertWriteSize(newContent);
            const decision = await ctx.permissions.requestWritePermission(
              resolved.displayPath,
              snapshot,
              newContent,
              "apply_patch"
            );
            if (decision === "deny") {
              throw new LocalBridgeError("USER_PERMISSION_DENIED", `Patch denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "update",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
              newContent,
              hash: contentSha256(snapshot),
            });
          } else if (op.type === "add") {
            security().assertWriteSize(op.content);
            const resolved = await security().resolvePath(op.path);
            if (await resolved.fs.fileExists(resolved.relativePath)) {
              throw new LocalBridgeError("FILE_ALREADY_EXISTS", `File already exists: ${op.path}`);
            }
            const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new LocalBridgeError("USER_PERMISSION_DENIED", `Patch add denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "add",
              displayPath: resolved.displayPath,
              resolved,
              content: op.content,
            });
          } else if (op.type === "delete") {
            security().assertNotProtected(op.path, "delete");
            const resolved = await security().resolvePath(op.path);
            const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath);
            if (snapshot === undefined) {
              throw new LocalBridgeError("FILE_NOT_FOUND", `Delete target not found: ${op.path}`);
            }
            const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
            if (decision === "deny") {
              throw new LocalBridgeError("USER_PERMISSION_DENIED", `Patch delete denied for ${resolved.displayPath}.`);
            }
            planned.push({
              kind: "delete",
              displayPath: resolved.displayPath,
              resolved,
              snapshot,
            });
          }
        }

        // Phase 2: Apply planned operations
        const summary: string[] = [];
        for (const item of planned) {
          if (item.kind === "update") {
            await item.resolved.fs.writeFileAtomic(item.resolved.relativePath, item.newContent, {
              expectedContentHash: item.hash,
            });
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`M ${item.displayPath}`);
          } else if (item.kind === "add") {
            const parentDir = parentDirectoryOf(item.resolved.relativePath);
            const parents =
              parentDir && parentDir !== "." ? await missingDirectoryChain(item.resolved.fs, parentDir) : [];
            await item.resolved.fs.createFileWithParentsAtomic(
              item.resolved.relativePath,
              item.content,
              parents
            );
            editHistory.record({
              path: item.displayPath,
              previousContent: null,
              existed: false,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`A ${item.displayPath}`);
          } else if (item.kind === "delete") {
            await item.resolved.fs.deleteFile(item.resolved.relativePath);
            editHistory.record({
              path: item.displayPath,
              previousContent: item.snapshot,
              existed: true,
              tool: "apply_patch",
              timestamp: Date.now(),
            });
            summary.push(`D ${item.displayPath}`);
          }
        }

        ctx.services.context.recordAutomaticFact(`Patch applied (${summary.length} file(s))`);
        return ok(`Patch applied:\n${summary.join("\n")}`);
      });
    }
  );

  server.registerTool(
    "undo_edit",
    {
      description:
        "Revert the most recent file edit made by LocalBridge (optionally scoped to a specific file path).",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative file path to undo"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "undo_edit", filePath ?? "(latest)", async () => {
        const target = filePath ? (await security().resolvePath(filePath)).displayPath : undefined;
        const snap = editHistory.popLatest(target);
        if (!snap) {
          return ok(target ? `No edit history found for ${target}.` : "No edit history available to undo.");
        }
        const resolved = await security().resolvePath(snap.path);
        if (snap.existed && snap.previousContent !== null) {
          const current = (await resolved.fs.readFileIfExists(resolved.relativePath)) ?? "";
          const decision = await ctx.permissions.requestWritePermission(
            resolved.displayPath,
            current,
            snap.previousContent,
            "undo_edit"
          );
          if (decision === "deny") {
            editHistory.record(snap);
            throw new LocalBridgeError("USER_PERMISSION_DENIED", "Undo denied by the user.");
          }
          await resolved.fs.writeFileAtomic(resolved.relativePath, snap.previousContent, {});
          return ok(`Reverted ${resolved.displayPath} (from ${snap.tool})`);
        }

        if (await resolved.fs.fileExists(resolved.relativePath)) {
          const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
          if (decision === "deny") {
            editHistory.record(snap);
            throw new LocalBridgeError("USER_PERMISSION_DENIED", "Undo delete denied by the user.");
          }
          await resolved.fs.deleteFile(resolved.relativePath);
          return ok(`Removed newly created ${resolved.displayPath} (from ${snap.tool})`);
        }
        return ok(`Nothing to revert for ${resolved.displayPath}.`);
      });
    }
  );

  server.registerTool(
    "create_file",
    {
      description: "Create a new file. User approval is required before the file is created.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        content: z.string().describe("Full file content"),
      },
    },
    async ({ path: filePath, content }) => {
      return runTool(ctx, "create_file", filePath, async () => {
        security().assertWriteSize(content);
        const resolved = await security().resolvePath(filePath);
        if (await resolved.fs.fileExists(resolved.relativePath)) {
          throw new LocalBridgeError("FILE_ALREADY_EXISTS", "File already exists. Use write_file to modify it.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          throw new LocalBridgeError("FILE_IS_DIRECTORY", "Cannot create file because the target path is an existing directory.");
        }
        const decision = await ctx.permissions.requestCreatePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "Create denied by the user.");
        }
        const parentDir = parentDirectoryOf(resolved.relativePath);
        const parentDirsToCreate =
          parentDir && parentDir !== "." ? await missingDirectoryChain(resolved.fs, parentDir) : [];
        await resolved.fs.createFileWithParentsAtomic(resolved.relativePath, content, parentDirsToCreate);
        editHistory.record({
          path: resolved.displayPath,
          previousContent: null,
          existed: false,
          tool: "create_file",
          timestamp: Date.now(),
        });
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} created`);
        return ok(`Successfully created ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_file",
    {
      description: "Delete a file. Always requires explicit user approval before deletion.",
      inputSchema: { path: z.string().describe("Workspace-relative file path") },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "delete_file", filePath, async () => {
        security().assertNotProtected(filePath, "delete");
        const resolved = await security().resolvePath(filePath);
        const stat = await resolved.fs.statRelative(resolved.relativePath);
        if (stat.isDirectory()) {
          throw new LocalBridgeError("FILE_IS_DIRECTORY", "delete_file cannot delete directories. Use delete_directory.");
        }
        const fingerprintBefore = fileStatFingerprint(stat);
        const decision = await ctx.permissions.requestDeletePermission(resolved.displayPath);
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "File deletion was denied by the user.");
        }
        const statAfter = await resolved.fs.statRelative(resolved.relativePath).catch(() => undefined);
        if (!statAfter) {
          throw new LocalBridgeError("FILE_NOT_FOUND", "File no longer exists.");
        }
        if (fileStatFingerprint(statAfter) !== fingerprintBefore) {
          throw new LocalBridgeError(
            "FILE_CHANGED_DURING_APPROVAL",
            "File changed while the operation was awaiting approval. Deletion was not applied."
          );
        }
        const snapshot = await resolved.fs.readFileIfExists(resolved.relativePath).catch(() => undefined);
        await resolved.fs.deleteFile(resolved.relativePath);
        if (snapshot !== undefined) {
          editHistory.record({
            path: resolved.displayPath,
            previousContent: snapshot,
            existed: true,
            tool: "delete_file",
            timestamp: Date.now(),
          });
        }
        ctx.services.context.recordAutomaticFact(`${resolved.displayPath} deleted`);
        return ok(`Successfully deleted ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "create_directory",
    {
      description: "Create a directory. User approval is required before any directory is created.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "create_directory", dirPath, async () => {
        const resolved = await security().resolvePath(dirPath);
        if (await pathIsExistingFile(resolved.fs, resolved.relativePath)) {
          throw new LocalBridgeError("PATH_IS_FILE", "Cannot create directory because the target path is an existing file.");
        }
        if (await directoryExists(resolved.fs, resolved.relativePath)) {
          return ok("Directory already exists.");
        }
        const decision = await ctx.permissions.requestCreateDirectoryPermission(resolved.displayPath);
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "Directory creation was denied by the user.");
        }
        const directoriesToCreate = await missingDirectoryChain(resolved.fs, resolved.relativePath);
        if (directoriesToCreate.length === 0) {
          return ok("Directory already exists.");
        }
        await resolved.fs.createDirectoriesAtomic(directoriesToCreate);
        return ok(`Successfully created directory ${resolved.displayPath}`);
      });
    }
  );

  server.registerTool(
    "delete_directory",
    {
      description:
        "Delete a directory and its contents. Always requires explicit high-risk user approval.",
      inputSchema: { path: z.string().describe("Workspace-relative directory path") },
    },
    async ({ path: dirPath }) => {
      return runTool(ctx, "delete_directory", dirPath, async () => {
        security().assertNotProtected(dirPath, "delete_directory");
        const resolved = await security().resolvePath(dirPath);
        const preview = await buildDirectoryDeletePreview(resolved.fs, resolved.relativePath);
        preview.relativePath = resolved.displayPath;
        const decision = await ctx.permissions.requestDeleteDirectoryPermission(preview);
        if (decision === "deny") {
          throw new LocalBridgeError("USER_PERMISSION_DENIED", "Directory deletion was denied by the user.");
        }
        await resolved.fs.deleteDirectoryRecursive(resolved.relativePath);
        return ok(`Successfully deleted directory ${resolved.displayPath}`);
      });
    }
  );

  registerGitTools(server, ctx);
  registerContextTools(server, ctx);

  registerExecutionTools(server, ctx);
  registerLspTools(server, ctx);
}

function registerGitTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "git_status",
    { description: "Read-only git status for the primary workspace root.", inputSchema: {} },
    async () =>
      runTool(ctx, "git_status", undefined, async () => ok(await ctx.services.git.status()))
  );

  server.registerTool(
    "git_branch",
    { description: "Read-only current git branch metadata.", inputSchema: {} },
    async () =>
      runTool(ctx, "git_branch", undefined, async () => ok(await ctx.services.git.branch()))
  );

  server.registerTool(
    "git_diff",
    {
      description: "Read-only bounded git diff. Sensitive paths require read approval.",
      inputSchema: {
        path: z.string().optional().describe("Optional workspace-relative path scope"),
      },
    },
    async ({ path: scope }) => {
      return runTool(ctx, "git_diff", scope, async () => {
        let includeSensitive = false;
        if (scope && isSensitivePath(normalizeRelativePath(scope))) {
          const decision = await ctx.permissions.requestReadPermission(
            normalizeRelativePath(scope),
            "git_diff"
          );
          if (decision === "deny") {
            throw new LocalBridgeError("USER_PERMISSION_DENIED", "Diff denied by the user.");
          }
          includeSensitive = true;
        }
        const text = await ctx.services.git.diff(scope, includeSensitive);
        return ok(text);
      });
    }
  );
}

function registerContextTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "get_project_context",
    {
      description:
        "Retrieve the shared LocalBridge project context so the agent can continue work performed by another AI coding agent.",
      inputSchema: {},
    },
    async () =>
      runTool(ctx, "get_project_context", undefined, async () => {
        const project = await ctx.services.context.getContext();
        return ok(JSON.stringify(project, null, 2));
      })
  );

  server.registerTool(
    "update_project_context",
    {
      description:
        "Update shared project context so future AI coding agents can continue the work.",
      inputSchema: {
        projectSummary: z.string().optional(),
        currentObjective: z.string().optional(),
        activeTask: z.string().optional(),
        taskStatus: z.enum(["pending", "in_progress", "done"]).optional(),
        knownIssues: z.array(z.string()).optional(),
        todos: z.array(z.string()).optional(),
        architectureNotes: z.string().optional(),
        conventions: z.string().optional(),
      },
    },
    async (patch) =>
      runTool(ctx, "update_project_context", undefined, async () => {
        const updated = await ctx.services.context.updateContext(patch, ctx.getClientLabel());
        return ok(JSON.stringify(updated, null, 2));
      })
  );
}

export async function runTool(
  ctx: ToolHandlersContext,
  operation: string,
  pathLabel: string | undefined,
  fn: () => Promise<{ content: { type: "text"; text: string }[] }>
) {
  ctx.onToolCall?.(operation);
  ctx.log.info(`MCP request: ${operation}`);
  if (ctx.permissions.isToolBlocked(operation)) {
    throw new LocalBridgeError(
      "USER_PERMISSION_DENIED",
      `${operation} is blocked in LocalBridge Configure Permissions. Open Configure Permissions from the LocalBridge sidebar.`
    );
  }
  const client = ctx.getClientLabel();
  const started = Date.now();
  try {
    const result = await fn();
    await ctx.services.audit.record({
      operation,
      path: pathLabel,
      client,
      result: "ALLOWED",
      durationMs: Date.now() - started,
    });
    return result;
  } catch (err: unknown) {
    const denied =
      err instanceof LocalBridgeError && err.code === "USER_PERMISSION_DENIED" ? "DENIED" : "ERROR";
    await ctx.services.audit.record({
      operation,
      path: pathLabel,
      client,
      result: denied,
      durationMs: Date.now() - started,
      detail: err instanceof LocalBridgeError ? err.code : undefined,
    });
    if (err instanceof LocalBridgeError) {
      return toolErrorFromLocalBridge(err);
    }
    return { content: [{ type: "text" as const, text: toolErrorMessage(err) }], isError: true as const };
  }
}

function ok(text: string) {
  return { content: [{ type: "text" as const, text }] };
}

export function okJson(value: unknown) {
  return ok(JSON.stringify(value, null, 2));
}

function parentDirectoryOf(relativeFilePath: string): string {
  const normalized = normalizeRelativePath(relativeFilePath);
  const slash = normalized.lastIndexOf("/");
  if (slash <= 0) {
    return ".";
  }
  return normalized.slice(0, slash);
}
