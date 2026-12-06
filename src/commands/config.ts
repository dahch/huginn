/**
 * `huginn config` command handler (Iteration 14, REQ-14 AC-14.3).
 *
 * `show` is a read-only view of the effective thinker/executor and the layer
 * each value came from; `set` is the runtime write path for the previously
 * unreachable `saveUserConfig` / `saveGlobalUserConfig` layer. The handler
 * never touches the real user home on its own: `--home` (and `--project`)
 * override the defaults, which the tests rely on.
 */
import { homedir } from "node:os";
import path from "node:path";
import chalk from "chalk";
import {
  describeModelSources,
  getProjectConfigPath,
  getUserConfigPath,
  loadConfigLayers,
  loadUserConfig,
  resolveModelsFromConfig,
  saveGlobalUserConfig,
  saveUserConfig,
  type UserConfig,
} from "../config.js";
import { describeRoleAgents } from "../engine/roles.js";
import {
  DEFAULT_PROFILE,
  isProfileName,
  PROFILE_NAMES,
  profileSpec,
  type ProfileName,
} from "../engine/profiles.js";
import { isAgentTarget, isRuntimeSelection } from "../engine/agent/registry.js";
import { AGENT_TARGETS, runtimeSelectionList } from "../agents/integrator.js";

export function printConfigUsage(): void {
  console.log(`huginn config — Persistent model, profile and runtime configuration

Usage:
  huginn config show [--project <path>] [--home <path>]
  huginn config set [--thinker <m>] [--executor <m>] [--judge <m>] [--profile <id>] [--agent <id>]
                    [--project <path>] [--home <path>] [--global]
  huginn config provider [--project <path>] [--home <path>] [--global]

Subcommands:
  show      Print the effective thinker/executor/judge, profile and runtime, with the layer each came from
  set       Persist them to the project config (or the user config with --global)
  provider  Add a provider to the native runtime with an interactive wizard

Options:
  --thinker <m>   Model string for the thinker (orchestrator) role (set)
  --executor <m>  Model string for the executor role (set)
  --judge <m>     Model string for the judge role, which runs REVIEW and SECURE_CHECK and
                  writes the correction plan; unset makes it follow the executor (set)
  --profile <id>  Methodology profile (set)
  --agent <id>    Runtime that executes the cycle (set); without it the runtime is
                  detected from PATH at launch
  --thinker-agent <id>, --executor-agent <id>, --judge-agent <id>
                  Runtime each role runs on (set); unset means the run's own agent
  --global        Write to <home>/.huginn/config.json instead of the project config
  --project <path> Project root whose .huginn/config.json is read/written (default: cwd)
  --home <path>   Home directory override for the user config (default: os.homedir())

Precedence (show):
  CLI flag → project config → user config → environment → defaults (models);
  flag → project config → user config → HUGINN_AGENT → first runtime detected on
  PATH, alphabetically (agent).
`);
}

function asFlagString(value: string | boolean | undefined): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export async function handleConfigCommand(
  subcommand: string | undefined,
  args: Record<string, string | boolean | undefined>,
): Promise<void> {
  const projectPath = path.resolve(asFlagString(args["--project"]) ?? process.cwd());
  const homeDir = asFlagString(args["--home"])
    ? path.resolve(asFlagString(args["--home"]) as string)
    : homedir();

  if (
    !subcommand ||
    args["--help"] ||
    args["-h"] ||
    subcommand === "help" ||
    subcommand === "--help" ||
    subcommand === "-h"
  ) {
    printConfigUsage();
    return;
  }

  if (subcommand === "show") {
    const flagThinker = asFlagString(args["--thinker"]);
    const flagExecutor = asFlagString(args["--executor"]);
    const layers = loadConfigLayers(projectPath, homeDir);
    const flagJudge = asFlagString(args["--judge"]);
    const effective = resolveModelsFromConfig({
      flagThinker,
      flagExecutor,
      flagJudge,
      projectConfig: layers.project,
      userConfig: layers.user,
    });
    const described = describeModelSources({
      flagThinker,
      flagExecutor,
      flagJudge,
      projectConfig: layers.project,
      userConfig: layers.user,
    });

    console.log(chalk.bold("[huginn] model resolution"));
    console.log(
      `  thinker  = ${chalk.cyan(effective.thinker)}  (source: ${described.thinker.source})`,
    );
    console.log(
      `  executor = ${chalk.cyan(effective.executor)}  (source: ${described.executor.source})`,
    );
    console.log(
      `  judge    = ${chalk.cyan(described.judge.value || `(follows executor: ${effective.executor})`)}` +
        `  (source: ${described.judge.source})`,
    );
    console.log(chalk.bold("[huginn] methodology"));
    console.log(
      `  profile  = ${chalk.cyan(layers.project.profile ?? layers.user.profile ?? DEFAULT_PROFILE)}` +
        `  (${profileSpec(layers.project.profile ?? layers.user.profile).name})`,
    );
    console.log(chalk.bold("[huginn] runtime"));
    // Only the *persisted* layers are described here; detection happens at launch
    // and needs PATH, so claiming a resolved runtime from this command would lie.
    const persistedAgent =
      (isRuntimeSelection(layers.project.agent ?? "") && layers.project.agent) ||
      (isRuntimeSelection(layers.user.agent ?? "") && layers.user.agent) ||
      undefined;
    const agentSource = persistedAgent
      ? layers.project.agent === persistedAgent
        ? "project"
        : "user"
      : undefined;
    console.log(
      persistedAgent
        ? `  agent    = ${chalk.cyan(persistedAgent)}  (source: ${agentSource})`
        : `  agent    = ${chalk.cyan("auto")}  (detected from PATH at launch)`,
    );
    // The per-role runtimes (ADR-80): a role that runs on an agent of its own is
    // the one fact a user cannot infer from the resolved models above.
    const roleAgents = describeRoleAgents({
      projectConfig: layers.project,
      userConfig: layers.user,
    });
    const perRole = (["thinker", "executor", "judge"] as const)
      .filter((role) => roleAgents[role].agent !== undefined)
      .map((role) => role + "=" + String(roleAgents[role].agent) + " (" + roleAgents[role].source + ")");
    console.log(
      perRole.length > 0
        ? "  roles    = " + chalk.cyan(perRole.join(", "))
        : "  roles    = " + chalk.cyan("all roles use the run's own agent"),
    );
    // Declared providers are part of the runtime story, and they live only in the
    // config files, so this is where a user finds out they are configured at all
    // (ADR-79). The keys are never printed: only the ids and the endpoint.
    const providers = {
      ...((layers.user.providers as Record<string, unknown> | undefined) ?? {}),
      ...((layers.project.providers as Record<string, unknown> | undefined) ?? {}),
    };
    const providerIds = Object.keys(providers).sort();
    if (providerIds.length > 0) {
      console.log(chalk.bold("[huginn] providers"));
      for (const id of providerIds) {
        const entry = providers[id];
        const baseUrl =
          entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).baseUrl === "string"
            ? String((entry as Record<string, unknown>).baseUrl)
            : "(no baseUrl)";
        const format =
          entry && typeof entry === "object" && typeof (entry as Record<string, unknown>).format === "string"
            ? String((entry as Record<string, unknown>).format)
            : "openai";
        console.log(`  ${id.padEnd(8)} = ${chalk.cyan(format)} at ${baseUrl}`);
      }
    }
    console.log(chalk.bold("[huginn] config files"));
    console.log(`  project: ${getProjectConfigPath(projectPath)}`);
    console.log(`  user:    ${getUserConfigPath(homeDir)}`);
    return;
  }

  if (subcommand === "set") {
    const rawFlags: Array<["thinker" | "executor" | "judge", string, unknown]> = [
      ["thinker", "--thinker", args["--thinker"]],
      ["executor", "--executor", args["--executor"]],
      // The judge is a role of its own (ADR-80); an empty value clears it so the
      // role follows the executor again.
      ["judge", "--judge", args["--judge"]],
    ];
    const updates: UserConfig = {};
    let provided = false;
    for (const [key, flag, raw] of rawFlags) {
      if (raw === undefined) continue;
      provided = true;
      if (typeof raw !== "string" || raw.trim() === "") {
        console.error(chalk.red(`Error: ${flag} requires a non-empty model string.`));
        printConfigUsage();
        process.exitCode = 1;
        return;
      }
      updates[key] = raw.trim();
    }
    // The per-role runtimes (ADR-80), written as one nested object so the config
    // keeps one role table instead of one key per role.
    const roleAgentFlags: Array<["thinker" | "executor" | "judge", string, unknown]> = [
      ["thinker", "--thinker-agent", args["--thinker-agent"]],
      ["executor", "--executor-agent", args["--executor-agent"]],
      ["judge", "--judge-agent", args["--judge-agent"]],
    ];
    const roleAgents: Record<string, string> = {};
    for (const [role, flag, raw] of roleAgentFlags) {
      if (raw === undefined) continue;
      provided = true;
      const candidate = typeof raw === "string" ? raw.trim().toLowerCase() : "";
      if (candidate === "") {
        console.error(chalk.red(`Error: ${flag} requires a runtime id (see huginn runtime list).`));
        printConfigUsage();
        process.exitCode = 1;
        return;
      }
      roleAgents[role] = candidate;
    }
    if (Object.keys(roleAgents).length > 0) {
      updates.agents = {
        ...((loadConfigLayers(projectPath, homeDir).project.agents as Record<string, string> | undefined) ?? {}),
        ...roleAgents,
      };
    }
    // Methodology profile (REQ-36 / AC-36.2): validated like every other enum.
    const rawProfile = args["--profile"];
    if (rawProfile !== undefined) {
      provided = true;
      const candidate = typeof rawProfile === "string" ? rawProfile.trim().toLowerCase() : "";
      if (!isProfileName(candidate)) {
        console.error(
          chalk.red(`Error: --profile must be one of [${PROFILE_NAMES.join(", ")}].`),
        );
        printConfigUsage();
        process.exitCode = 1;
        return;
      }
      updates.profile = candidate as ProfileName;
    }
    // The runtime that executes the cycle. Until now only the `--agent` flag and
    // a hand-edited config could set it, so a fixed choice never survived a
    // restart and PATH detection decided every launch.
    const rawAgent = args["--agent"];
    if (rawAgent !== undefined) {
      provided = true;
      const candidate = typeof rawAgent === "string" ? rawAgent.trim().toLowerCase() : "";
      if (!isRuntimeSelection(candidate)) {
        console.error(chalk.red(`Error: --agent must be one of [${runtimeSelectionList().join(", ")}].`));
        printConfigUsage();
        process.exitCode = 1;
        return;
      }
      updates.agent = candidate;
    }
    if (!provided) {
      console.error(
        chalk.red(
          "Error: at least one of --thinker, --executor, --profile or --agent is required.",
        ),
      );
      printConfigUsage();
      process.exitCode = 1;
      return;
    }

    const global = Boolean(args["--global"]);
    if (global) {
      saveGlobalUserConfig(updates, homeDir);
    } else {
      saveUserConfig(projectPath, updates);
    }
    const target = global ? getUserConfigPath(homeDir) : getProjectConfigPath(projectPath);
    console.log(
      `[huginn] wrote ${global ? "user" : "project"} config to ${chalk.cyan(target)}`,
    );
    if (updates.thinker !== undefined) console.log(`  thinker  = ${updates.thinker}`);
    if (updates.executor !== undefined) console.log(`  executor = ${updates.executor}`);
    if (updates.profile !== undefined) console.log(`  profile  = ${updates.profile}`);
    if (updates.agent !== undefined) console.log(`  agent    = ${updates.agent}`);
    return;
  }

  if (subcommand === "provider") {
    // The interactive alternative to hand-editing `providers` (ADR-80): the
    // wizard validates against the same rules the native loader applies, and the
    // write goes through the atomic, symlink-safe saver every other key uses.
    const { pickProviderInteractively } = await import("../tui/pickProvider.js");
    const existing = loadUserConfig(projectPath, homeDir);
    const result = await pickProviderInteractively({ existing });
    if (!result) {
      console.log("Provider not added (cancelled).");
      return;
    }
    try {
      if (args["--global"]) saveGlobalUserConfig(result.patch, homeDir);
      else saveUserConfig(projectPath, result.patch);
    } catch (err) {
      console.error(
        chalk.red(`Error: the provider could not be saved: ${(err as Error).message}`),
      );
      process.exitCode = 1;
      return;
    }
    console.log(
      chalk.green(
        `[huginn] added provider "${result.id}" to ${args["--global"] ? "the global config" : "the project config"}.`,
      ),
    );
    console.log(
      `  Use it as \`${result.id}/<model>\`; \`huginn doctor\` re-checks the declaration.`,
    );
    return;
  }

  console.error(chalk.red(`Unknown subcommand: ${subcommand}`));
  printConfigUsage();
  process.exitCode = 1;
}
