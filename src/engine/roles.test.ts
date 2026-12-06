import { describe, expect, it } from "bun:test";
import {
  describeRoleAgents,
  resolveRoleAgents,
  roleAgentFromConfig,
  roleAgentProblems,
} from "./roles";

describe("role agents", () => {
  it("falls back to the run own agent when no layer names one", () => {
    const described = describeRoleAgents({});
    expect(described.thinker).toEqual({ source: "default" });
    expect(described.judge).toEqual({ source: "default" });
    expect(resolveRoleAgents({})).toEqual({});
  });

  it("prefers the flag, then project, then user", () => {
    const described = describeRoleAgents({
      flagJudgeAgent: "claude",
      projectConfig: { agents: { judge: "codex", thinker: "pi" } },
      userConfig: { agents: { judge: "qwen", executor: "codex" } },
    });
    expect(described.judge).toEqual({ agent: "claude", source: "flag" });
    expect(described.thinker).toEqual({ agent: "pi", source: "project" });
    expect(described.executor).toEqual({ agent: "codex", source: "user" });
  });

  it("ignores a runtime id it does not know instead of failing to start", () => {
    expect(roleAgentFromConfig({ agents: { judge: "not-a-runtime" } }, "judge")).toBeUndefined();
    expect(roleAgentFromConfig({ agents: { judge: "  CLAUDE  " } }, "judge")).toBe("claude");
    expect(roleAgentFromConfig({}, "judge")).toBeUndefined();
    expect(roleAgentFromConfig(undefined, "judge")).toBeUndefined();
  });

  it("only carries the roles that differ from the run", () => {
    const roles = resolveRoleAgents({ projectConfig: { agents: { judge: "claude" } } });
    expect(roles).toEqual({ judge: "claude" });
    expect(roles.thinker).toBeUndefined();
  });

  it("reports a malformed table with the role it belongs to", () => {
    expect(roleAgentProblems(undefined)).toEqual([]);
    expect(roleAgentProblems("claude")).toContain(
      '"agents" must be an object keyed by role (for example "judge": "claude")',
    );
    const problems = roleAgentProblems({ judge: "claude", bogus: "pi", thinker: 3 });
    expect(problems.some((problem) => problem.includes("bogus"))).toBe(true);
    expect(problems.some((problem) => problem.includes("agents.thinker"))).toBe(true);
    expect(
      roleAgentProblems({ judge: "nope" }).some((problem) => problem.includes("unknown runtime")),
    ).toBe(true);
  });
});
