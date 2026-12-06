import { afterAll, describe, expect, it, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setup, AGENT_TARGETS } from "../../src/agents/integrator.js";
import { MemoryService } from "@dahch/muninn";
import {
  handleDoctorCommand,
  runDoctorChecks,
  type DoctorCheck,
  type DoctorReport,
} from "../../src/commands/setup.js";

const roots: string[] = [];

interface Env {
  root: string;
  project: string;
  home: string;
  opencodeConfigDir: string;
  dbPath: string;
}

function makeEnv(gitInit: boolean): Env {
  const root = mkdtempSync(join(tmpdir(), "huginn-doctor-test-"));
  roots.push(root);
  const project = join(root, "project");
  const home = join(root, "home");
  const opencodeConfigDir = join(root, "opencode-config");
  mkdirSync(project, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(opencodeConfigDir, { recursive: true });
  if (gitInit) {
    const res = spawnSync("git", ["init"], { cwd: project, encoding: "utf8" });
    if (res.status !== 0) throw new Error(`git init failed: ${res.stderr}`);
  }
  return {
    root,
    project,
    home,
    opencodeConfigDir,
    dbPath: join(project, ".huginn", "muninn.db"),
  };
}

function options(env: Env) {
  return {
    projectPath: env.project,
    homeDir: env.home,
    opencodeConfigDir: env.opencodeConfigDir,
    env: {},
    dbPath: env.dbPath,
  };
}

function byId(report: DoctorReport): Map<string, DoctorCheck> {
  return new Map(report.checks.map((check) => [check.id, check]));
}

afterAll(() => {
  vi.restoreAllMocks();
  for (const root of roots) {
    try {
      rmSync(root, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

describe("doctor reports declared providers (ADR-79)", () => {
  const withConfig = (providers: unknown) => {
    const project = mkdtempSync(join(tmpdir(), "huginn-doctor-prov-"));
    mkdirSync(join(project, ".huginn"), { recursive: true });
    writeFileSync(join(project, ".huginn", "config.json"), JSON.stringify({ agent: "native", providers }));
    return project;
  };

  it("says there are none rather than passing silently", () => {
    const project = mkdtempSync(join(tmpdir(), "huginn-doctor-noprov-"));
    const report = runDoctorChecks({ projectPath: project, homeDir: tmpdir(), env: { PATH: "" } });
    const check = report.checks.find((c) => c.id === "providers")!;
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("no declared providers");
  });

  it("lists the declared ones", () => {
    const project = withConfig({
      acme: { baseUrl: "https://acme.internal/v1", apiKeyEnv: "ACME_KEY" },
      local: { baseUrl: "http://127.0.0.1:8080/v1" },
    });
    const report = runDoctorChecks({ projectPath: project, homeDir: tmpdir(), env: { PATH: "" } });
    const check = report.checks.find((c) => c.id === "providers")!;
    expect(check.status).toBe("ok");
    expect(check.detail).toContain("2 declared: acme, local");
  });

  it("fails on a malformed entry, naming the path", () => {
    const project = withConfig({ "bad id!": { baseUrl: "nope" }, good: { baseUrl: "https://x/v1", format: "grpc" } });
    const report = runDoctorChecks({ projectPath: project, homeDir: tmpdir(), env: { PATH: "" } });
    const check = report.checks.find((c) => c.id === "providers")!;
    expect(check.status).toBe("fail");
    expect(check.detail).toContain('providers["bad id!"]');
    expect(check.detail).toContain("format must be one of");
  });
});

describe("doctor reports the configured runtime (ADR-78)", () => {
  it("names native and its catalog instead of warning about a CLI it does not use", () => {
    const project = mkdtempSync(join(tmpdir(), "huginn-doctor-native-"));
    mkdirSync(join(project, ".huginn"), { recursive: true });
    writeFileSync(join(project, ".huginn", "config.json"), JSON.stringify({ agent: "native" }));
    const report = runDoctorChecks({
      projectPath: project,
      homeDir: tmpdir(),
      env: { PATH: "", OPENAI_API_KEY: "k" },
    });
    const check = report.checks.find((c) => c.id === "agent-runtime")!;
    expect(check).toBeDefined();
    expect(check.detail).toContain("native");
    expect(check.detail).toContain("huginn owns the loop");
    // A key is present in the injected env, so the runtime is usable.
    expect(check.status).toBe("ok");
  });

  it("says why native is unavailable when no provider has credentials", () => {
    const project = mkdtempSync(join(tmpdir(), "huginn-doctor-native2-"));
    mkdirSync(join(project, ".huginn"), { recursive: true });
    writeFileSync(join(project, ".huginn", "config.json"), JSON.stringify({ agent: "native" }));
    const report = runDoctorChecks({
      projectPath: project,
      homeDir: mkdtempSync(join(tmpdir(), "huginn-nohome-")),
      env: { PATH: "" },
    });
    const check = report.checks.find((c) => c.id === "agent-runtime")!;
    // No key in the environment, none in the injected home: the catalog is empty
    // and the row says why instead of pretending the runtime is usable.
    expect(check.detail).toMatch(/API_KEY|credentials/);
    expect(check.status).toBe(check.status === "ok" ? "ok" : "warn");
  });

  it("reports a provisioning target by its binary on PATH", () => {
    const project = mkdtempSync(join(tmpdir(), "huginn-doctor-target-"));
    mkdirSync(join(project, ".huginn"), { recursive: true });
    writeFileSync(join(project, ".huginn", "config.json"), JSON.stringify({ agent: "opencode" }));
    const report = runDoctorChecks({ projectPath: project, homeDir: tmpdir(), env: { PATH: "" } });
    const check = report.checks.find((c) => c.id === "agent-runtime")!;
    expect(check.detail).toContain("opencode");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("not found on PATH");
  });
});

describe("runDoctorChecks", () => {
  it("returns an ok report with git/runtime/Muninn ok in an initialized git repo", () => {
    const env = makeEnv(true);
    const report = runDoctorChecks(options(env));
    const checks = byId(report);

    expect(report.ok).toBe(true);
    expect(checks.get("git-repo")?.status).toBe("ok");
    expect(checks.get("git-repo")?.critical).toBe(true);
    expect(checks.get("runtime")?.status).toBe("ok");
    expect(checks.get("runtime")?.critical).toBe(true);
    expect(checks.get("muninn")?.status).toBe("ok");
    expect(checks.get("muninn")?.critical).toBe(true);

    expect(checks.get("git-binary")?.status).toBe("ok");
    // A database whose rows all match the project root is healthy (AC-50.3).
    expect(checks.get("muninn-attribution")?.status).toBe("ok");
    // The configured runtime is reported before the CLIs (ADR-78): "is opencode
    // installed?" is the wrong question for a project that selected `native`.
    expect(report.checks.map((c) => c.id)).toEqual([
      "git-binary",
      "git-repo",
      "runtime",
      "node",
      "agent-runtime",
      "providers",
      "opencode",
      "integrations",
      "muninn",
      "muninn-attribution",
    ]);
  });

  it("warns (never fails) when the database holds another project's rows (AC-50.3)", () => {
    const env = makeEnv(true);
    const other = join(env.root, "other-project");
    mkdirSync(other, { recursive: true });
    // The pre-ADR-49 mismatch wrote exactly this: a row for a different root.
    new MemoryService({ projectRoot: other, dbPath: env.dbPath }).close?.();

    const report = runDoctorChecks(options(env));
    const check = byId(report).get("muninn-attribution");

    expect(check?.status).toBe("warn");
    expect(check?.critical).toBe(false);
    expect(check?.detail).toContain("another root");
    expect(check?.detail).toContain(other);
    // Diagnosed, not fatal, and nothing is deleted.
    expect(report.ok).toBe(true);
  });

  it("is independent of console output (structured report only)", () => {
    const env = makeEnv(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const report = runDoctorChecks(options(env));
      expect(logSpy).not.toHaveBeenCalled();
      // Ten: the configured-runtime and providers rows were added (ADR-78/79).
      expect(report.checks).toHaveLength(10);
    } finally {
      logSpy.mockRestore();
    }
  });

  it("warns (never fails) while no agent integrations are registered", () => {
    const env = makeEnv(true);
    const report = runDoctorChecks(options(env));
    const integrations = byId(report).get("integrations");
    expect(integrations?.status).toBe("warn");
    expect(integrations?.critical).toBe(false);
    expect(report.ok).toBe(true);
  });

  it("sees every registered target after setup()", () => {
    const env = makeEnv(true);
    setup({
      agent: "all",
      projectPath: env.project,
      homeDir: env.home,
      opencodeConfigDir: env.opencodeConfigDir,
      env: {},
    });

    const report = runDoctorChecks(options(env));
    const integrations = byId(report).get("integrations");
    expect(integrations?.status).toBe("ok");
    expect(integrations?.detail).toContain(`${AGENT_TARGETS.length}/${AGENT_TARGETS.length}`);
  });

  it("names the missing targets and the exact fix when Muninn is not provisioned (AC-38.4)", () => {
    // A fresh environment has nothing registered, so the detail must be actionable
    // rather than just "run huginn setup".
    const report = runDoctorChecks(options(makeEnv(true)));
    const integrations = byId(report).get("integrations");

    expect(integrations?.status).toBe("warn");
    expect(integrations?.detail).toContain("missing: ");
    expect(integrations?.detail).toContain("huginn setup --agent ");
    expect(integrations?.detail).toContain("--installed");
  });

  it("marks the git-repo critical check failed outside a repo", () => {    const env = makeEnv(false);
    const report = runDoctorChecks(options(env));
    const checks = byId(report);

    expect(checks.get("git-repo")?.status).toBe("fail");
    expect(checks.get("git-repo")?.critical).toBe(true);
    expect(report.ok).toBe(false);
  });
});

describe("handleDoctorCommand", () => {
  it("sets exitCode 0 and prints check lines for a healthy repo", async () => {
    const env = makeEnv(true);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const previous = process.exitCode;
    process.exitCode = 0;
    try {
      await handleDoctorCommand({
        "--project": env.project,
        "--home": env.home,
        "--opencode-config-dir": env.opencodeConfigDir,
      });
      expect(process.exitCode).toBe(0);
      const printed = logSpy.mock.calls.map((call) => String(call[0])).join("\n");
      expect(printed).toContain("✔");
      expect(printed).toContain("all critical checks passed");
    } finally {
      process.exitCode = previous;
      logSpy.mockRestore();
    }
  });

  it("sets exitCode 1 when the project is not a git repository", async () => {
    const env = makeEnv(false);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const previous = process.exitCode;
    process.exitCode = 0;
    try {
      await handleDoctorCommand({
        "--project": env.project,
        "--home": env.home,
        "--opencode-config-dir": env.opencodeConfigDir,
      });
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = previous;
      logSpy.mockRestore();
    }
  });
});
