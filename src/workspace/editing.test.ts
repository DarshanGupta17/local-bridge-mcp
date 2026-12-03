import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { applyPatchHunks, applySurgicalEdit, EditHistoryStore, parseBeginPatch } from "./editing.js";

describe("applySurgicalEdit", () => {
  it("replaces a unique exact match", () => {
    const res = applySurgicalEdit("const a = 1;\nconst b = 2;\n", "const a = 1;", "const a = 10;");
    assert.equal(res.newContent, "const a = 10;\nconst b = 2;\n");
    assert.equal(res.replacements, 1);
  });

  it("rejects ambiguous matches unless replaceAll is true", () => {
    assert.throws(
      () => applySurgicalEdit("foo\nbar\nfoo\n", "foo", "baz", false),
      /matched 2 locations/
    );
    const res = applySurgicalEdit("foo\nbar\nfoo\n", "foo", "baz", true);
    assert.equal(res.newContent, "baz\nbar\nbaz\n");
    assert.equal(res.replacements, 2);
  });

  it("falls back to line-trimmed match when indentation drifts", () => {
    const res = applySurgicalEdit("  function hi() {\n    return 1;\n  }\n", "function hi() {\nreturn 1;\n}", "  function hi() {\n    return 2;\n  }");
    assert.equal(res.newContent, "  function hi() {\n    return 2;\n  }\n");
  });
});

describe("parseBeginPatch & applyPatchHunks", () => {
  it("parses and applies update, add, and delete directives", () => {
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/a.ts",
      "@@ export function sum",
      " export function sum(a: number, b: number) {",
      "-  return a - b;",
      "+  return a + b;",
      " }",
      "*** Add File: src/b.ts",
      "+export const ok = true;",
      "*** Delete File: src/old.ts",
      "*** End Patch",
    ].join("\n");

    const ops = parseBeginPatch(patch);
    assert.equal(ops.length, 3);
    assert.equal(ops[0].type, "update");
    assert.equal(ops[1].type, "add");
    assert.equal(ops[2].type, "delete");

    if (ops[0].type === "update") {
      const updated = applyPatchHunks(
        "export function sum(a: number, b: number) {\n  return a - b;\n}\n",
        ops[0].hunks
      );
      assert.equal(updated, "export function sum(a: number, b: number) {\n  return a + b;\n}\n");
    }
  });
});

describe("EditHistoryStore", () => {
  it("pops latest or path-specific snapshots and notifies listeners", () => {
    const store = new EditHistoryStore();
    let changes = 0;
    const sub = store.onDidChange(() => changes++);
    store.record({ path: "a.ts", previousContent: "1", existed: true, tool: "edit_file", timestamp: 1 });
    store.record({ path: "b.ts", previousContent: "2", existed: true, tool: "edit_file", timestamp: 2 });

    assert.equal(store.size, 2);
    assert.equal(store.peekLatest()?.path, "b.ts");

    const poppedA = store.popLatest("a.ts");
    assert.equal(poppedA?.previousContent, "1");
    const poppedB = store.popLatest();
    assert.equal(poppedB?.path, "b.ts");
    assert.equal(store.size, 0);
    assert.equal(changes, 4);
    sub.dispose();
  });
});
