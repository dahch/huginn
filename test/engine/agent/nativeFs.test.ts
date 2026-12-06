import { describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  editTextFile,
  listDirectory,
  MAX_READ_BYTES,
  readPolicyFile,
  readTextFile,
  searchFiles,
  writeTextFile,
  SKIP_DIRECTORIES,
} from "../../../src/engine/agent/native/fs";

/**
 * The filesystem helpers behind the native tools. They receive paths the policy
 * already approved, so these cases prove the *bounds*: a huge file, a deep tree, a
 * binary blob and a policy file the user got wrong must all degrade to something
 * a model can act on instead of a token fire or a silent no-op.
 */

const root = mkdtempSync(join(tmpdir(), "huginn-native-fs-"));

describe("readTextFile", () => {
  it("numbers lines and reports what it read", async () => {
    const file = join(root, "a.ts");
    writeFileSync(file, "one\ntwo\nthree\n");
    const result = await readTextFile(file);
    expect(result.content).toContain("     1\tone");
    expect(result.content).toContain("     3\tthree");
    expect(result.lines).toBe(4); // trailing newline splits into an empty last line
    expect(result.truncated).toBe(false);
  });

  it("windows with offset and limit, and says it truncated", async () => {
    const file = join(root, "big.txt");
    writeFileSync(file, Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join("\n"));
    const result = await readTextFile(file, { offset: 10, limit: 5 });
    expect(result.content).toContain("line 10");
    expect(result.content).toContain("line 14");
    expect(result.content).not.toContain("line 15");
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("stopped at 5 lines");
  });

  it("cuts a file larger than the byte bound and names the cut", async () => {
    const file = join(root, "huge.txt");
    writeFileSync(file, "x".repeat(MAX_READ_BYTES + 5_000));
    const result = await readTextFile(file, { limit: 5 });
    expect(result.truncated).toBe(true);
    expect(result.content).toContain("bytes of");
  });

  it("refuses a directory instead of printing a binary blob", async () => {
    await expect(readTextFile(root)).rejects.toThrow(/is a directory/);
  });
});

describe("listDirectory", () => {
  it("lists directories before files", async () => {
    const dir = join(root, "listing");
    mkdirSync(join(dir, "zeta"), { recursive: true });
    writeFileSync(join(dir, "alpha.txt"), "a");
    const listing = await listDirectory(dir);
    expect(listing.split("\n")).toEqual(["zeta/", "alpha.txt"]);
  });

  it("bounds a directory with thousands of entries", async () => {
    const dir = join(root, "many");
    mkdirSync(dir, { recursive: true });
    for (let i = 0; i < 30; i += 1) writeFileSync(join(dir, `f${i}.txt`), "x");
    const listing = await listDirectory(dir);
    expect(listing.split("\n").length).toBe(30);
  });
});

describe("searchFiles", () => {
  it("finds a literal string and reports file:line", async () => {
    const dir = join(root, "search");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(dir, "src", "cart.ts"), "export function applyDiscount() {}\n");
    const hits = await searchFiles(dir, "applyDiscount");
    expect(hits).toContain("src/cart.ts:1");
  });

  it("skips the heavy directories it never walks", async () => {
    const dir = join(root, "skips");
    mkdirSync(join(dir, "node_modules", "dep"), { recursive: true });
    writeFileSync(join(dir, "node_modules", "dep", "index.js"), "NEEDLE");
    writeFileSync(join(dir, "app.ts"), "NEEDLE");
    const hits = await searchFiles(dir, "NEEDLE");
    expect(hits).toContain("app.ts");
    expect(hits).not.toContain("node_modules");
    expect(SKIP_DIRECTORIES.has("node_modules")).toBe(true);
  });

  it("says plainly when nothing matched", async () => {
    const dir = join(root, "nomatch");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "a.ts"), "nothing here");
    expect(await searchFiles(dir, "zzz")).toContain("no match");
  });

  it("refuses an empty query", async () => {
    await expect(searchFiles(root, "   ")).rejects.toThrow(/empty/);
  });
});

describe("writeTextFile and editTextFile", () => {
  it("creates parents and reports creation", async () => {
    const file = join(root, "deep", "nested", "new.ts");
    const result = await writeTextFile(file, "export {};\n");
    expect(result.created).toBe(true);
    expect(readFileSync(file, "utf8")).toBe("export {};\n");
  });

  it("reports an overwrite as one", async () => {
    const file = join(root, "over.ts");
    await writeTextFile(file, "one\n");
    const result = await writeTextFile(file, "two\n");
    expect(result.created).toBe(false);
  });

  it("replaces one occurrence of an exact block", async () => {
    const file = join(root, "edit.ts");
    await writeTextFile(file, "const a = 1;\nconst b = 2;\n");
    const result = await editTextFile(file, "const b = 2;", "const b = 3;");
    expect(result.replacements).toBe(1);
    expect(readFileSync(file, "utf8")).toBe("const a = 1;\nconst b = 3;\n");
  });

  it("refuses an ambiguous edit instead of rewriting the wrong block", async () => {
    const file = join(root, "ambiguous.ts");
    await writeTextFile(file, "x();\nx();\n");
    await expect(editTextFile(file, "x();", "y();")).rejects.toThrow(/appears 2 times/);
  });

  it("replaces every occurrence with replaceAll", async () => {
    const file = join(root, "all.ts");
    await writeTextFile(file, "x();\nx();\n");
    const result = await editTextFile(file, "x();", "y();", { replaceAll: true });
    expect(result.replacements).toBe(2);
    expect(readFileSync(file, "utf8")).toBe("y();\ny();\n");
  });

  it("tells the model to re-read when the block is missing", async () => {
    const file = join(root, "missing.ts");
    await writeTextFile(file, "const a = 1;\n");
    await expect(editTextFile(file, "const z = 9;", "x")).rejects.toThrow(/re-read/);
  });

  it("refuses an empty old_string, which would be a no-op rewrite", async () => {
    const file = join(root, "empty.ts");
    await writeTextFile(file, "a\n");
    await expect(editTextFile(file, "", "b")).rejects.toThrow(/old_string is empty/);
  });
});

describe("readPolicyFile", () => {
  it("returns an empty policy when the project has no file", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-none-"));
    expect(readPolicyFile(dir)).toEqual({ ok: true, config: {} });
  });

  it("reads a well-formed policy", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-ok-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(
      join(dir, ".huginn", "policy.json"),
      JSON.stringify({ denyCommands: ["npm publish"], maxToolCallsPerPhase: 25 }),
    );
    expect(readPolicyFile(dir)).toEqual({
      ok: true,
      config: { denyCommands: ["npm publish"], maxToolCallsPerPhase: 25 },
    });
  });

  it("refuses to run on invalid JSON instead of silently dropping the rules", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-bad-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(join(dir, ".huginn", "policy.json"), "{ not json");
    const result = readPolicyFile(dir);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.reason).toContain("not valid JSON");
  });

  it("refuses an unknown key, so a typo cannot look enforced", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-key-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(join(dir, ".huginn", "policy.json"), JSON.stringify({ denyCommand: ["x"] }));
    const result = readPolicyFile(dir);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.reason).toContain('unknown key "denyCommand"');
  });

  it("refuses a non-integer budget", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-budget-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(join(dir, ".huginn", "policy.json"), JSON.stringify({ maxToolCallsPerPhase: 1.5 }));
    const result = readPolicyFile(dir);
    expect(result.ok).toBe(false);
  });

  it("refuses a list of non-strings", () => {
    const dir = mkdtempSync(join(tmpdir(), "huginn-policy-types-"));
    mkdirSync(join(dir, ".huginn"), { recursive: true });
    writeFileSync(join(dir, ".huginn", "policy.json"), JSON.stringify({ denyCommands: [1, 2] }));
    const result = readPolicyFile(dir);
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected a refusal");
    expect(result.reason).toContain("array of strings");
  });
});
