import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import type { PolicyConfig } from "../../policy";

/**
 * The filesystem half of the tool set the native driver owns.
 *
 * Every function here receives paths that the policy has **already** approved —
 * `resolveInsideWorkspace` ran and returned an absolute path — so these helpers
 * never re-decide containment. They do bound everything that could otherwise hurt:
 * file size, line count, listing depth, and how much of a command's output reaches
 * the model. A tool that returns 40 MB of `node_modules` is a token fire, not a
 * read.
 */

/** The largest file `read_file` will return. */
export const MAX_READ_BYTES = 256 * 1024;
/** Lines a `read_file` result may carry at once. */
export const MAX_READ_LINES = 2_000;
/** Entries `list_dir` will name. */
export const MAX_LIST_ENTRIES = 400;
/** Files `search_files` will name. */
export const MAX_SEARCH_FILES = 1_000;
/** Directories `search_files` will descend into. */
export const MAX_SEARCH_DIRS = 2_000;
/** The longest single line a listing keeps. */
const MAX_LINE_CHARS = 2_000;

/** Directories never worth walking on a code task. */
export const SKIP_DIRECTORIES = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".harness",
  ".huginn",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  ".turbo",
  ".cache",
  "target",
  ".gradle",
  ".idea",
  ".vscode",
]);

export interface ReadResult {
  content: string;
  /** True when the file was cut at a bound; the caller must say so. */
  truncated: boolean;
  bytes: number;
  lines: number;
}

/** Read a text file, bounded, with an explicit truncation marker. */
export async function readTextFile(
  absolute: string,
  options: { offset?: number; limit?: number } = {},
): Promise<ReadResult> {
  const info = await stat(absolute);
  if (info.isDirectory()) {
    throw new Error(`${path.basename(absolute)} is a directory; use list_dir`);
  }
  const bytesToRead = Math.min(info.size, MAX_READ_BYTES);
  const handle = await readFile(absolute);
  const slice = handle.byteLength > bytesToRead ? handle.subarray(0, bytesToRead) : handle;
  const text = slice.toString("utf8");

  const allLines = text.split(/\r?\n/);
  const offset = Math.max(0, (options.offset ?? 1) - 1);
  const limit = Math.max(1, Math.min(options.limit ?? MAX_READ_LINES, MAX_READ_LINES));
  const window = allLines.slice(offset, offset + limit);
  const truncatedByLines = allLines.length > offset + limit;
  const truncatedByBytes = handle.byteLength > bytesToRead;

  const numbered = window
    .map((line, i) => {
      const lineNo = offset + i + 1;
      const clipped = line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}…` : line;
      return `${String(lineNo).padStart(6, " ")}\t${clipped}`;
    })
    .join("\n");

  const notes: string[] = [];
  if (truncatedByBytes) notes.push(`stopped at ${MAX_READ_BYTES} bytes of ${info.size}`);
  if (truncatedByLines) notes.push(`stopped at ${limit} lines; ${allLines.length} total`);

  return {
    content: notes.length > 0 ? `${numbered}\n\n[truncated: ${notes.join("; ")}]` : numbered,
    truncated: notes.length > 0,
    bytes: slice.byteLength,
    lines: window.length,
  };
}

/** One directory listing, sorted, bounded, with sizes. */
export async function listDirectory(absolute: string): Promise<string> {
  const entries = await readdir(absolute, { withFileTypes: true });
  const sorted = entries
    .map((entry) => ({
      name: entry.name,
      dir: entry.isDirectory(),
    }))
    .sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name) : a.dir ? -1 : 1));

  const shown = sorted.slice(0, MAX_LIST_ENTRIES);
  const lines = shown.map((entry) => (entry.dir ? `${entry.name}/` : entry.name));
  if (sorted.length > shown.length) {
    lines.push(`… ${sorted.length - shown.length} more entries omitted`);
  }
  return lines.length > 0 ? lines.join("\n") : "(empty directory)";
}

/**
 * Walk the workspace for a plain substring match and return relative paths.
 *
 * Deliberately not a ripgrep wrapper: the native driver must work on a machine
 * where huginn is installed and nothing else is, and a `rg` dependency would make
 * a read tool fail for a reason the user cannot see. The walk is bounded in both
 * directories visited and files returned, skips {@link SKIP_DIRECTORIES}, and
 * only looks inside files under `MAX_READ_BYTES`.
 */
export async function searchFiles(
  root: string,
  query: string,
  options: { maxResults?: number } = {},
): Promise<string> {
  const needle = query.trim();
  if (needle === "") throw new Error("the search query is empty");
  const maxResults = Math.max(1, Math.min(options.maxResults ?? 100, MAX_SEARCH_FILES));

  const hits: string[] = [];
  let dirsSeen = 0;
  const queue: string[] = [root];

  while (queue.length > 0 && hits.length < maxResults && dirsSeen < MAX_SEARCH_DIRS) {
    const dir = queue.shift()!;
    dirsSeen += 1;
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (hits.length >= maxResults) break;
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue;
        queue.push(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const info = await stat(full);
        if (info.size > MAX_READ_BYTES) continue;
        const text = await readFile(full, "utf8");
        const index = text.indexOf(needle);
        if (index === -1) continue;
        const lineNo = text.slice(0, index).split(/\r?\n/).length;
        const line = text.split(/\r?\n/)[lineNo - 1] ?? "";
        const clipped = line.length > 200 ? `${line.slice(0, 200)}…` : line;
        hits.push(`${path.relative(root, full)}:${lineNo}: ${clipped.trim()}`);
      } catch {
        // A binary or unreadable file is a miss, never a failure of the search.
      }
    }
  }

  if (hits.length === 0) return `no match for "${needle}" in ${dirsSeen} directories`;
  const trailer =
    hits.length >= maxResults ? `\n\n[stopped at ${maxResults} matches; narrow the query]` : "";
  return hits.join("\n") + trailer;
}

/** Write a file, creating parents, and report what the write did. */
export async function writeTextFile(
  absolute: string,
  content: string,
): Promise<{ created: boolean; bytes: number }> {
  const created = !existsSync(absolute);
  await mkdir(path.dirname(absolute), { recursive: true });
  await writeFile(absolute, content, "utf8");
  return { created, bytes: Buffer.byteLength(content, "utf8") };
}

/**
 * Replace an exact string in a file.
 *
 * The contract is exact-match-once by default: `old_string` must appear exactly
 * once unless `replaceAll` is set, so an edit cannot silently rewrite the wrong
 * block of a large file. A zero-match edit returns the file's current content
 * hint rather than throwing, because the model's next move is to re-read.
 */
export async function editTextFile(
  absolute: string,
  oldString: string,
  newString: string,
  options: { replaceAll?: boolean } = {},
): Promise<{ replacements: number }> {
  if (oldString === "") throw new Error("old_string is empty; use write_file to create the file");
  const current = await readFile(absolute, "utf8");
  if (!current.includes(oldString)) {
    throw new Error(
      `old_string was not found in ${path.basename(absolute)}; re-read the file and copy the exact text`,
    );
  }
  const occurrences = current.split(oldString).length - 1;
  if (occurrences > 1 && !options.replaceAll) {
    throw new Error(
      `old_string appears ${occurrences} times in ${path.basename(absolute)}; ` +
        "include more surrounding context, or pass replace_all",
    );
  }
  const next = options.replaceAll
    ? current.split(oldString).join(newString)
    : current.replace(oldString, () => newString);
  await writeFile(absolute, next, "utf8");
  return { replacements: options.replaceAll ? occurrences : 1 };
}

/**
 * Read `.huginn/policy.json`, if the project has one.
 *
 * A malformed policy file is reported as a reason instead of silently ignored:
 * a user who wrote a deny rule believes it is enforced, so "your rule could not
 * be read" must reach them. The driver refuses to run rather than run with fewer
 * rules than the user wrote.
 */
export function readPolicyFile(
  projectPath: string,
): { ok: true; config: PolicyConfig } | { ok: false; reason: string } {
  const file = path.join(projectPath, ".huginn", "policy.json");
  if (!existsSync(file)) return { ok: true, config: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    return { ok: false, reason: `${file} is not valid JSON: ${(err as Error).message}` };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `${file} must contain a JSON object` };
  }
  const raw = parsed as Record<string, unknown>;
  const allowed = new Set(["denyCommands", "denySubstrings", "maxToolCallsPerPhase"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      return {
        ok: false,
        reason: `${file} has an unknown key "${key}"; supported keys are ${[...allowed].join(", ")}`,
      };
    }
  }
  const strings = (value: unknown, key: string): readonly string[] | undefined => {
    if (value === undefined) return undefined;
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
      throw new Error(`${key} must be an array of strings`);
    }
    return value as string[];
  };
  try {
    const config: PolicyConfig = {
      ...(raw.denyCommands !== undefined ? { denyCommands: strings(raw.denyCommands, "denyCommands")! } : {}),
      ...(raw.denySubstrings !== undefined
        ? { denySubstrings: strings(raw.denySubstrings, "denySubstrings")! }
        : {}),
      ...(raw.maxToolCallsPerPhase !== undefined
        ? {
            maxToolCallsPerPhase: (() => {
              const value = raw.maxToolCallsPerPhase;
              if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
                throw new Error("maxToolCallsPerPhase must be a non-negative integer");
              }
              return value;
            })(),
          }
        : {}),
    };
    return { ok: true, config };
  } catch (err) {
    return { ok: false, reason: `${file}: ${(err as Error).message}` };
  }
}
