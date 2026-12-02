import * as path from "node:path";
import * as vscode from "vscode";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { LocalBridgeError } from "../core/errors.js";
import { isSensitivePath } from "../security/sensitivePathDetector.js";
import { runTool, type ToolHandlersContext } from "./tools.js";

function toWorkspaceRelative(ctx: ToolHandlersContext, fsPath: string): string | undefined {
  for (const root of ctx.workspace.roots) {
    const rel = path.relative(root.path, fsPath);
    if (!rel.startsWith("..") && !path.isAbsolute(rel)) {
      const normalized = rel.replace(/\\/g, "/");
      return ctx.workspace.roots.length > 1 ? `${root.name}/${normalized}` : normalized;
    }
  }
  return undefined;
}

function symbolKindName(kind: vscode.SymbolKind): string {
  return vscode.SymbolKind[kind] ?? String(kind);
}

function flattenSymbols(
  symbols: Array<vscode.DocumentSymbol | vscode.SymbolInformation>,
  depth = 0
): Array<{ name: string; kind: string; line: number; endLine: number; depth: number }> {
  const out: Array<{ name: string; kind: string; line: number; endLine: number; depth: number }> = [];
  for (const sym of symbols) {
    if ("range" in sym) {
      out.push({
        name: sym.name,
        kind: symbolKindName(sym.kind),
        line: sym.range.start.line + 1,
        endLine: sym.range.end.line + 1,
        depth,
      });
      if (sym.children?.length && out.length < 300) {
        out.push(...flattenSymbols(sym.children, depth + 1));
      }
    } else {
      out.push({
        name: sym.name,
        kind: symbolKindName(sym.kind),
        line: sym.location.range.start.line + 1,
        endLine: sym.location.range.end.line + 1,
        depth,
      });
    }
    if (out.length >= 300) {
      break;
    }
  }
  return out;
}

function formatLocationList(
  ctx: ToolHandlersContext,
  locations: Array<vscode.Location | vscode.LocationLink>
): Array<{ path: string; line: number; character: number }> {
  const results: Array<{ path: string; line: number; character: number }> = [];
  for (const loc of locations) {
    const uri = "targetUri" in loc ? loc.targetUri : loc.uri;
    const range = "targetRange" in loc ? loc.targetRange : loc.range;
    const rel = toWorkspaceRelative(ctx, uri.fsPath);
    if (!rel || isSensitivePath(rel)) {
      continue;
    }
    results.push({
      path: rel,
      line: range.start.line + 1,
      character: range.start.character + 1,
    });
    if (results.length >= 100) {
      break;
    }
  }
  return results;
}

async function resolveUriForWorkspacePath(
  ctx: ToolHandlersContext,
  filePath: string
): Promise<{ uri: vscode.Uri; displayPath: string }> {
  const resolved = await ctx.services.security.validateRead(filePath);
  const classification = ctx.services.security.classify(resolved.displayPath);
  if (classification.requiresReadPrompt) {
    const decision = await ctx.permissions.requestReadPermission(resolved.displayPath);
    if (decision === "deny") {
      throw new LocalBridgeError("USER_PERMISSION_DENIED", "Access denied by the user.");
    }
  }
  return {
    uri: vscode.Uri.file(resolved.fs.absolutePathForRelative(resolved.relativePath)),
    displayPath: resolved.displayPath,
  };
}

export function registerLspTools(server: McpServer, ctx: ToolHandlersContext): void {
  server.registerTool(
    "lsp_document_symbols",
    {
      description:
        "List functions, classes, methods, and symbols with line numbers in a workspace file via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
      },
    },
    async ({ path: filePath }) => {
      return runTool(ctx, "lsp_document_symbols", filePath, async () => {
        const { uri, displayPath } = await resolveUriForWorkspacePath(ctx, filePath);
        const raw = await vscode.commands.executeCommand<
          Array<vscode.DocumentSymbol | vscode.SymbolInformation>
        >("vscode.executeDocumentSymbolProvider", uri);
        const symbols = raw ? flattenSymbols(raw) : [];
        return okJson({ path: displayPath, count: symbols.length, symbols });
      });
    }
  );

  server.registerTool(
    "lsp_go_to_definition",
    {
      description:
        "Find the definition location of a symbol at a 1-based line and character position via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_go_to_definition", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const raw = await vscode.commands.executeCommand<Array<vscode.Location | vscode.LocationLink>>(
          "vscode.executeDefinitionProvider",
          uri,
          pos
        );
        const definitions = raw ? formatLocationList(ctx, raw) : [];
        return okJson({ definitions });
      });
    }
  );

  server.registerTool(
    "lsp_find_references",
    {
      description:
        "Find all workspace references to a symbol at a 1-based line and character position via VS Code's language server.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_find_references", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const raw = await vscode.commands.executeCommand<vscode.Location[]>(
          "vscode.executeReferenceProvider",
          uri,
          pos
        );
        const references = raw ? formatLocationList(ctx, raw) : [];
        return okJson({ count: references.length, references });
      });
    }
  );

  server.registerTool(
    "lsp_hover",
    {
      description:
        "Get type signature and documentation hover info for a symbol at a 1-based line and character position.",
      inputSchema: {
        path: z.string().describe("Workspace-relative file path"),
        line: z.number().int().positive().describe("1-based line number"),
        character: z.number().int().positive().describe("1-based column number"),
      },
    },
    async ({ path: filePath, line, character }) => {
      return runTool(ctx, "lsp_hover", `${filePath}:${line}:${character}`, async () => {
        const { uri } = await resolveUriForWorkspacePath(ctx, filePath);
        const pos = new vscode.Position(line - 1, character - 1);
        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
          "vscode.executeHoverProvider",
          uri,
          pos
        );
        const contents = (hovers ?? [])
          .flatMap((h) => h.contents)
          .map((c) => (typeof c === "string" ? c : c.value))
          .filter(Boolean);
        return okJson({ contents });
      });
    }
  );
}

function okJson(data: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(data) }] };
}
