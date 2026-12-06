import { describe, expect, it } from "bun:test";
import {
  MAX_JUDGE_DIFF_CHARS,
  collectJudgeEvidence,
  formatJudgeEvidence,
} from "./judgeContext";

/** A fake git: answers by subcommand, so the test owns the fixture. */
function fakeGit(answers: Record<string, string>) {
  return (args: string[]) => answers[args.join(" ")] ?? "";
}

describe("judge evidence", () => {
  it("reads the worktree diff and the changed files", () => {
    const evidence = collectJudgeEvidence({
      projectPath: "/repo",
      run: fakeGit({
        diff: "diff --git a/src/a.ts b/src/a.ts\n+export const x = 1;\n",
        "status --porcelain": " M src/a.ts\n?? src/b.ts\n",
      }),
    });
    expect(evidence.changedFiles).toEqual(["src/a.ts", "src/b.ts"]);
    expect(evidence.worktreeDiff).toContain("export const x = 1");
    expect(evidence.truncated).toBe(false);
  });

  it("names the new side of a rename", () => {
    const evidence = collectJudgeEvidence({
      projectPath: "/repo",
      run: fakeGit({ "status --porcelain": " R old/a.ts -> new/a.ts\n" }),
    });
    expect(evidence.changedFiles).toEqual(["new/a.ts"]);
  });

  it("adds the committed part only when it differs from the worktree", () => {
    const same = "same diff";
    const withoutCommitted = collectJudgeEvidence({
      projectPath: "/repo",
      baseCommit: "abc123",
      run: fakeGit({ diff: same, "diff abc123": same }),
    });
    expect(withoutCommitted.committedDiff).toBeUndefined();

    const withCommitted = collectJudgeEvidence({
      projectPath: "/repo",
      baseCommit: "abc123",
      run: fakeGit({ diff: "worktree", "diff abc123": "worktree+committed" }),
    });
    expect(withCommitted.committedDiff).toContain("worktree+committed");
  });

  it("bounds a huge diff on a line boundary and says so", () => {
    const big = ("+line of code\n").repeat(20000);
    const evidence = collectJudgeEvidence({
      projectPath: "/repo",
      run: fakeGit({ diff: big }),
    });
    expect(evidence.truncated).toBe(true);
    expect(evidence.worktreeDiff.length).toBeLessThanOrEqual(MAX_JUDGE_DIFF_CHARS + 40);
    expect(evidence.worktreeDiff).toContain("[diff truncated]");
    const body = evidence.worktreeDiff.replace("\n...[diff truncated]", "");
    expect(body.endsWith("+line of code")).toBe(true);
  });

  it("never throws when git fails", () => {
    const evidence = collectJudgeEvidence({
      projectPath: "/repo",
      run: () => {
        throw new Error("not a repository");
      },
    });
    expect(evidence.changedFiles).toEqual([]);
    expect(evidence.worktreeDiff).toBe("");
  });

  it("formats the evidence as labelled, untrusted data", () => {
    const block = formatJudgeEvidence({
      changedFiles: ["src/a.ts"],
      worktreeDiff: "+export const x = 1;",
      truncated: true,
    });
    expect(block).toContain("read from the repository");
    expect(block).toContain("src/a.ts");
    expect(block).toContain("export const x = 1");
    expect(block).toContain("truncated");
  });

  it("renders nothing when there is nothing to show", () => {
    expect(formatJudgeEvidence({ changedFiles: [], worktreeDiff: "", truncated: false })).toBe("");
  });
});
