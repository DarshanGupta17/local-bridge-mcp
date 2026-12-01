import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { WorkspaceFilesystem } from "./filesystem.js";
import { compileGlob, globWorkspaceFiles } from "./glob.js";

describe("compileGlob & globWorkspaceFiles", () => {
  it("matches recursive and brace patterns", () => {
    const re = compileGlob("src/**/*.{ts,tsx}");
    assert.equal(re.test("src/index.ts"), true);
    assert.equal(re.test("src/a/b/comp.tsx"), true);
    assert.equal(re.test("src/a/b/comp.js"), false);
  });

  it("finds files while skipping node_modules and .env", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "lb-glob-"));
    try {
      await fs.mkdir(path.join(tmp, "src"), { recursive: true });
      await fs.mkdir(path.join(tmp, "node_modules", "pkg"), { recursive: true });
      await fs.writeFile(path.join(tmp, "src", "app.ts"), "export {};\n");
      await fs.writeFile(path.join(tmp, "node_modules", "pkg", "index.ts"), "export {};\n");
      await fs.writeFile(path.join(tmp, ".env"), "SECRET=1\n");

      const ws = await WorkspaceFilesystem.create(tmp);
      const res = await globWorkspaceFiles(ws, "**/*.ts");
      assert.deepEqual(res.files, ["src/app.ts"]);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
