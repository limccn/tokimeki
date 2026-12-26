/**
 * Commander wiring for the tokimeki CLI.
 *
 * Runtime options come from the environment; only a few top-level global flags
 * (`--interactive`, `--daemon`, `--config`, `--passcode`) and stateless
 * help/version flags are accepted. `claude`/`pi`/`run` arguments (and
 * everything after a hosted TUI command) are passed through untouched.
 */

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

import { Command, CommanderError } from "commander";

import { detectAcps, formatAcpList } from "./acp/detect.js";
import { runAttachSession } from "./attach/attach-session.js";
import { type CliMode, parseGlobalFlags, resolveCliMode } from "./cli-mode.js";
import { readCliVersion } from "./client-info.js";
import { runDoctor } from "./commands/doctor.js";
import { LoginError, runLogin } from "./commands/login.js";
import {
  runRelayCurrent,
  runRelayImport,
  runRelayList,
  runRelayPurge,
  runRelayRefresh,
  runRelayRemove,
  runRelayUse,
} from "./commands/relay.js";
import {
  type AttachConfig,
  ConfigError,
  type DoctorConfig,
  type HostConfig,
  loadAttachConfig,
  loadDoctorConfig,
  loadHostConfig,
  validatePasscodeValue,
} from "./config.js";
import { resolveConfigEnv } from "./config-file.js";
import { applyStoredHostCredential } from "./config-v1/apply.js";
import { purgeStoredCredentials } from "./config-v1/operations.js";
import { isExpired } from "./credential-lifecycle.js";
import { runDoctorGate } from "./doctor-gate.js";
import { type CliEventErrorCode, type CliEventWriter, createCliEventWriter } from "./events.js";
import {
  AGENT_HARNESS_HELP,
  ATTACH_HELP,
  EXAMPLES_HELP,
  GLOBAL_FLAGS_HELP,
  KEY_INPUTS_HELP,
  LOGIN_HELP,
} from "./help.js";
import { type HostCommandKind, runHostSession } from "./host/host-session.js";
import { buildLocalCommand, isLocalHelpPassthrough } from "./host/pty-command.js";
import type { ShareArtifact } from "./host/share-output.js";
import { formatHostHelp, resolveHostDispatch } from "./host-dispatch.js";
import { createRedactor, formatError, isLogLevel, Logger, type LogLevel } from "./logger.js";
import { parseAttachUrl } from "./onboarding/attach-url.js";
import {
  type AttachWizardDeps,
  type AttachWizardResult,
  runAttachWizard,
} from "./onboarding/attach-wizard.js";
import {
  type HostWizardDeps,
  type HostWizardResult,
  runHostWizard,
} from "./onboarding/host-wizard.js";
import { createPrompt, type PromptIO, UserAbortError } from "./onboarding/prompt.js";
import {
  DEFAULT_HOSTED_RELAY_URL,
  DEFAULT_TOKIAPI_ORIGIN,
  exchangeAttachCode,
  getPublicConfig,
  normalizeProviderOrigin,
  requestHostInvite,
  type TokiApiError,
  TokiApiError as TokiApiErrorClass,
  validateProviderRelayUrl,
} from "./onboarding/tokiapi.js";
import {
  clearHistory,
  clearLegacyHostIdentity,
  clearSessionState,
  looksLikeJwt,
  purgeHistory,
  purgeUserConfig,
  readHistory,
  removeHistoryEntry,
} from "./persist.js";
import { commandBasename, parseTuiCommandList } from "./window-policy.js";

export interface AttachRunHooks {
  readonly onWelcome: () => void;
  readonly mode: CliMode;
  readonly events: CliEventWriter;
}

export interface DoctorRunHooks {
  readonly onReport?: (report: {
    ok: boolean;
    checks: readonly { name: string; status: "ok" | "warn" | "fail"; message?: string }[];
  }) => void;
}

export interface CliDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly stdin?: NodeJS.ReadStream;
  readonly stdout?: NodeJS.WriteStream;
  readonly stderr?: NodeJS.WriteStream;
  readonly platform?: NodeJS.Platform;
  readonly cwd?: string;
  readonly hostname?: string;
  /** Override TTY detection (tests). */
  readonly isTTY?: boolean;
  /** Override the home directory used to locate `~/.tokimeki/`. */
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  /** TokiAPI provider base (`https://tokiapi.app` by default; tests/e2e only). */
  readonly tokiapiOrigin?: string;
  readonly createPrompt?: () => PromptIO;
  readonly runHost?: (
    config: HostConfig,
    command: string,
    args: readonly string[],
    kind: HostCommandKind,
    logger: Logger,
  ) => Promise<number>;
  readonly runAttach?: (
    config: AttachConfig,
    logger: Logger,
    hooks?: AttachRunHooks,
  ) => Promise<number>;
  readonly runDoctor?: (
    config: DoctorConfig,
    stdout: NodeJS.WriteStream,
    hooks?: DoctorRunHooks,
  ) => Promise<number>;
  readonly runLocal?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
    platform: NodeJS.Platform,
  ) => Promise<number>;
  /** Test seams for the interactive onboarding wizards. */
  readonly runHostWizard?: (deps: HostWizardDeps) => Promise<HostWizardResult>;
  readonly runAttachWizard?: (deps: AttachWizardDeps) => Promise<AttachWizardResult>;
}

function defaultRunLocal(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Promise<number> {
  const spec = buildLocalCommand(command, args, { env, platform });
  return new Promise<number>((resolve) => {
    const child = spawn(spec.command, [...spec.args], {
      stdio: "inherit",
      env,
      windowsHide: false,
    });
    child.on("error", (error) => {
      try {
        process.stderr.write(`[tokimeki] error: failed to run ${command}: ${error.message}\n`);
      } catch {
        // best effort
      }
      resolve(1);
    });
    child.on("exit", (code, signal) => {
      resolve(code ?? (signal === null ? 0 : 1));
    });
  });
}

function readLogLevel(env: NodeJS.ProcessEnv): LogLevel {
  const raw = env.TOKIMEKI_LOG_LEVEL;
  return raw !== undefined && isLogLevel(raw) ? raw : "info";
}

function mapTokiApiCode(error: TokiApiError): CliEventErrorCode {
  switch (error.kind) {
    case "rate_limited":
      return "rate_limited";
    case "unavailable":
      return "unavailable";
    case "invalid_invite":
      return "config_invalid";
    case "network":
    case "server":
      return "network";
    default:
      return "config_invalid";
  }
}

function isInformational(args: readonly string[]): boolean {
  const first = args[0];
  return first === "--help" || first === "-h" || first === "--version" || first === "-V";
}

async function readLineFromStdin(stdin: NodeJS.ReadStream): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const rl = createInterface({ input: stdin, terminal: false });
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      rl.close();
    };
    rl.once("line", (line) => {
      finish();
      resolve(line.trim());
    });
    rl.once("close", () => {
      if (!settled) {
        settled = true;
        resolve("");
      }
    });
    rl.once("error", (error) => {
      finish();
      reject(error);
    });
  });
}

export async function main(argv: string[] = process.argv, deps: CliDeps = {}): Promise<number> {
  const env = deps.env ?? process.env;
  const stdin = deps.stdin ?? process.stdin;
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const platform = deps.platform ?? process.platform;
  const cwd = deps.cwd ?? process.cwd();
  const runLocal = deps.runLocal ?? defaultRunLocal;
  const isTTY = deps.isTTY ?? stdin.isTTY === true;
  const providerOrigin = (() => {
    try {
      return normalizeProviderOrigin(
        deps.tokiapiOrigin ?? env.TOKIMEKI_TOKIAPI_URL ?? DEFAULT_TOKIAPI_ORIGIN,
      );
    } catch {
      return DEFAULT_TOKIAPI_ORIGIN;
    }
  })();

  const knownSecrets = new Set<string>(
    [
      env.TOKIMEKI_TOKEN,
      env.TOKIMEKI_MASTER_TOKEN,
      env.TOKIMEKI_SESSION_TOKEN,
      env.TOKIMEKI_TUNNEL_SECRET,
      env.TOKIMEKI_PASSCODE,
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  const redactAll = (text: string): string => createRedactor([...knownSecrets])(text);

  let mode: CliMode = "daemon";
  let globalFlags: ReturnType<typeof parseGlobalFlags>;
  const rawArgs = argv.slice(2);
  try {
    globalFlags = parseGlobalFlags(rawArgs);
    mode = isInformational(globalFlags.rest)
      ? "daemon"
      : resolveCliMode({
          isTTY,
          ...(globalFlags.interactive === undefined
            ? {}
            : { interactiveFlag: globalFlags.interactive }),
          ...(globalFlags.daemon === undefined ? {} : { daemonFlag: globalFlags.daemon }),
          ...(env.TOKIMEKI_MODE === undefined ? {} : { envMode: env.TOKIMEKI_MODE }),
        });
  } catch (error) {
    const rawInformational = rawArgs.some(
      (arg) => arg === "--help" || arg === "-h" || arg === "--version" || arg === "-V",
    );
    if (rawInformational) {
      globalFlags = { rest: rawArgs };
      mode = "daemon";
    } else {
      try {
        stderr.write(`[tokimeki] error: ${redactAll(formatError(error))}\n`);
      } catch {
        // stderr may be closed
      }
      return 2;
    }
  }
  if (globalFlags.passcode !== undefined) {
    knownSecrets.add(globalFlags.passcode);
  }
  const userArgs = [...globalFlags.rest];

  const events = createCliEventWriter({
    enabled: mode === "daemon",
    write: (line) => {
      try {
        stderr.write(`${line}\n`);
      } catch {
        // stderr may be closed
      }
    },
    redact: redactAll,
  });

  const printError = (error: unknown): void => {
    try {
      stderr.write(`[tokimeki] error: ${redactAll(formatError(error))}\n`);
    } catch {
      // stderr may be closed
    }
  };
  const fail = (
    error: unknown,
    exitCode: 0 | 1 | 2,
    code: CliEventErrorCode = "unknown",
  ): number => {
    const message = formatError(error);
    printError(error);
    events.error({ code, message, exitCode });
    return exitCode;
  };
  const makeLogger = (level: LogLevel, secrets: readonly string[]): Logger =>
    new Logger({
      level,
      write: (line) => {
        try {
          stderr.write(`${line}\n`);
        } catch {
          // stderr may be closed
        }
      },
      redact: createRedactor([...secrets, ...knownSecrets]),
    });
  const makePrompt = (): PromptIO => deps.createPrompt?.() ?? createPrompt({ stdin, stderr });

  // `claude|pi --help/-h/--version` runs locally with no relay configuration.
  // This is handled before Commander parses: its global `--version` option
  // would otherwise swallow `<command> --version` and print the tokimeki
  // version.
  const firstCommand = userArgs[0];
  if (
    (firstCommand === "claude" || firstCommand === "pi") &&
    isLocalHelpPassthrough(userArgs.slice(1))
  ) {
    try {
      return await runLocal(firstCommand, userArgs.slice(1), env, platform);
    } catch (error) {
      printError(error);
      return 1;
    }
  }

  // `--config` / TOKIMEKI_CONFIG_FILE are host-only configuration layers.
  const commandName = userArgs[0];
  const existingConfigFile =
    typeof env.TOKIMEKI_CONFIG_FILE === "string" && env.TOKIMEKI_CONFIG_FILE.length > 0
      ? { path: env.TOKIMEKI_CONFIG_FILE, source: "env" as const }
      : undefined;
  const flagConfigFile =
    globalFlags.configPath === undefined
      ? undefined
      : { path: globalFlags.configPath, source: "flag" as const };
  const configFile = flagConfigFile ?? existingConfigFile;
  const nonHostCommands = new Set([
    "attach",
    "doctor",
    "acp",
    "history",
    "config",
    "login",
    "relay",
  ]);
  if (configFile !== undefined && commandName !== undefined && nonHostCommands.has(commandName)) {
    return fail(
      new ConfigError(
        "--config / TOKIMEKI_CONFIG_FILE are only supported for host commands (claude, pi, run, or an ACP command)",
      ),
      2,
      "config_invalid",
    );
  }

  if (globalFlags.passcode !== undefined && userArgs.length === 0) {
    return fail(
      new ConfigError(
        "--passcode requires a command after the value (tokimeki --passcode <value> <command>)",
      ),
      2,
      "config_invalid",
    );
  }
  const classifySwitchCommand = (
    name: string | undefined,
  ): "host" | "attach" | "non-host" | "unknown" | "help" => {
    if (name === undefined || name === "help" || isInformational([name])) return "help";
    if (name === "claude" || name === "pi" || name === "run" || name === "host") return "host";
    if (name === "attach") return "attach";
    if (nonHostCommands.has(name)) return "non-host";
    if (
      !name.startsWith("-") &&
      parseTuiCommandList(env.TOKIMEKI_WINDOW_TUI).has(commandBasename(name, platform))
    ) {
      return "host";
    }
    return "unknown";
  };
  const switchCommand = classifySwitchCommand(commandName);
  if (globalFlags.passcode !== undefined && switchCommand === "non-host") {
    return fail(
      new ConfigError("--passcode is supported for host and attach commands"),
      2,
      "config_invalid",
    );
  }
  if (globalFlags.allowSpawn && switchCommand !== "host" && switchCommand !== "help") {
    return fail(
      new ConfigError(
        "--allow-spawn is only supported for host commands (claude, pi, run, host, or an ACP command)",
      ),
      2,
      "config_invalid",
    );
  }

  // The config file is read only inside real command actions: a broken file
  // never breaks local `claude|pi --help|--version` passthrough. Test-injected
  // env objects skip ~/.tokimeki/config.json unless a homeDir override opts in.
  const configEnvOptions = {
    homeDir: deps.homeDir,
    platform,
    enabled: deps.env === undefined || deps.homeDir !== undefined,
    ...(configFile === undefined ? {} : { configFile }),
  };

  const SECRET_ENV_KEYS = [
    "TOKIMEKI_TOKEN",
    "TOKIMEKI_MASTER_TOKEN",
    "TOKIMEKI_SESSION_TOKEN",
    "TOKIMEKI_TUNNEL_SECRET",
    "TOKIMEKI_PASSCODE",
  ] as const;
  const applyWizardEnv = (
    base: NodeJS.ProcessEnv,
    overlay: Record<string, string>,
  ): NodeJS.ProcessEnv => {
    for (const key of SECRET_ENV_KEYS) {
      const value = overlay[key];
      if (value !== undefined && value.length > 0) knownSecrets.add(value);
    }
    return { ...base, ...overlay };
  };

  const hostAction = async (
    kind: HostCommandKind,
    baseCommand: string,
    args: readonly string[],
  ): Promise<number> => {
    // claude|pi --help/-h/--version must work without relay configuration.
    if ((kind === "claude" || kind === "pi") && isLocalHelpPassthrough(args)) {
      try {
        return await runLocal(baseCommand, args, env, platform);
      } catch (error) {
        printError(error);
        return 1;
      }
    }

    let resolved: ReturnType<typeof resolveConfigEnv>;
    try {
      resolved = resolveConfigEnv(env, configEnvOptions);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    let applied: ReturnType<typeof applyStoredHostCredential>;
    try {
      applied = applyStoredHostCredential(resolved, env, {
        homeDir: deps.homeDir,
        platform,
        enabled: configEnvOptions.enabled,
      });
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    let effectiveEnv = applied.env;
    let shareArtifact: ShareArtifact | undefined;
    let wizardWarnings: readonly string[] = [];

    if (globalFlags.passcode !== undefined) {
      effectiveEnv = { ...effectiveEnv, TOKIMEKI_PASSCODE: globalFlags.passcode };
      knownSecrets.add(globalFlags.passcode);
    }
    if (globalFlags.allowSpawn === true) {
      effectiveEnv = { ...effectiveEnv, TOKIMEKI_ALLOW_SPAWN: "1" };
    }
    const effectivePasscode = effectiveEnv.TOKIMEKI_PASSCODE;
    if (effectivePasscode !== undefined && effectivePasscode.length > 0) {
      try {
        validatePasscodeValue(
          globalFlags.passcode === undefined ? "TOKIMEKI_PASSCODE" : "--passcode",
          effectivePasscode,
        );
      } catch (error) {
        return fail(error, 2, "config_invalid");
      }
    }

    const gate = runDoctorGate({ command: "host", env: effectiveEnv, mode });
    if (!gate.ok) {
      if (mode === "daemon") {
        const issue = gate.issues[0];
        const hasHostCredential =
          (effectiveEnv.TOKIMEKI_TOKEN !== undefined && effectiveEnv.TOKIMEKI_TOKEN.length > 0) ||
          (effectiveEnv.TOKIMEKI_MASTER_TOKEN !== undefined &&
            effectiveEnv.TOKIMEKI_MASTER_TOKEN.length > 0);
        if (!hasHostCredential) {
          return fail(
            new ConfigError(
              `${issue?.message ?? "host configuration is incomplete"}; daemon mode does not offer anonymous hosting. Set TOKIMEKI_TOKEN (with TOKIMEKI_NAMESPACE) or TOKIMEKI_MASTER_TOKEN, or run tokimeki login interactively.`,
            ),
            2,
            "config_invalid",
          );
        }
        return fail(
          new ConfigError(issue?.message ?? "host configuration is incomplete"),
          2,
          "config_invalid",
        );
      }
      const prompt = makePrompt();
      try {
        const wizard = deps.runHostWizard ?? runHostWizard;
        const result = await wizard({
          prompt,
          env: effectiveEnv,
          platform,
          ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
          ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
          providerOrigin,
        });
        if (result.stopped === true) {
          return 1;
        }
        effectiveEnv = applyWizardEnv(effectiveEnv, result.env);
        shareArtifact = result.shareArtifact;
        wizardWarnings = result.warnings;
      } catch (error) {
        if (error instanceof UserAbortError) {
          try {
            stderr.write("[tokimeki] onboarding cancelled\n");
          } catch {
            // best effort
          }
          return 1;
        }
        return fail(error, error instanceof ConfigError ? 2 : 1, "config_invalid");
      } finally {
        prompt.close();
      }
      const retryGate = runDoctorGate({ command: "host", env: effectiveEnv, mode });
      if (!retryGate.ok) {
        const issue = retryGate.issues[0];
        return fail(
          new ConfigError(issue?.message ?? "host configuration is incomplete"),
          2,
          "config_invalid",
        );
      }
    }

    let config: HostConfig;
    let logger: Logger;
    try {
      config = loadHostConfig({
        env: effectiveEnv,
        cwd,
        hostname: deps.hostname,
        ...(applied.credential?.metadata === undefined
          ? {}
          : {
              storedCredential: {
                ...(applied.credential.metadata.shareProvider === undefined
                  ? {}
                  : { shareProvider: applied.credential.metadata.shareProvider }),
                ...(applied.credential.metadata.tokiapiOrigin === undefined
                  ? {}
                  : { tokiapiOrigin: applied.credential.metadata.tokiapiOrigin }),
              },
            }),
      });
      logger = makeLogger(config.logLevel, config.secrets);
      for (const warning of applied.warnings) logger.warn(warning);
      for (const warning of wizardWarnings) logger.warn(warning);
      for (const warning of config.warnings) logger.warn(warning);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    if (
      shareArtifact === undefined &&
      mode === "interactive" &&
      stderr.isTTY === true &&
      config.shareProvider === "tokiapi" &&
      config.tokiapiOrigin !== null
    ) {
      let originBound = false;
      try {
        // relay.json is a non-secret, rebuildable index. Never send the Host
        // JWT to an origin that is not bound to the credential's relay.
        validateProviderRelayUrl(config.relayUrl, config.tokiapiOrigin);
        originBound = true;
      } catch {
        originBound = false;
      }
      if (!originBound) {
        logger.warn(
          "share invite skipped: stored TokiAPI origin is not bound to the credential relay",
        );
      } else if (!looksLikeJwt(config.hostToken)) {
        logger.warn("share invite skipped: the stored credential is not a Host JWT");
      } else {
        try {
          const grant = await requestHostInvite(
            config.tokiapiOrigin,
            config.hostToken,
            {
              session: config.session,
              passcodeRequired: config.passcode !== null,
            },
            deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl },
          );
          shareArtifact = {
            webUrl: grant.webUrl,
            attachPageUrl: grant.attachPageUrl,
          };
        } catch (error) {
          logger.warn(
            `share invite unavailable; hosting continues without a share URL (${formatError(error)})`,
          );
        }
      }
    }
    if (kind === "claude" && config.claudeBg) {
      logger.warn(
        "TOKIMEKI_CLAUDE_BG is experimental and is not implemented in v1; starting claude normally",
      );
    }
    const runHost =
      deps.runHost ??
      ((hostConfig, command, commandArgs, commandKind, hostLogger) =>
        runHostSession(hostConfig, command, commandArgs, commandKind, {
          logger: hostLogger,
          stdin,
          stdout,
          stderr,
          platform,
          cwd,
          env: effectiveEnv,
          mode,
          events,
          ...(shareArtifact === undefined ? {} : { shareArtifact }),
        }));
    try {
      return await runHost(config, baseCommand, args, kind, logger);
    } catch (error) {
      events.error({ code: "unknown", message: formatError(error), exitCode: 1 });
      logger.error(`host session failed: ${formatError(error)}`);
      return 1;
    }
  };

  interface PreparedAttach {
    readonly env: NodeJS.ProcessEnv;
    readonly listener: boolean;
    readonly wizard: AttachWizardResult | null;
  }

  const resolveAttachUrl = async (
    urlOrEnv: string,
    listenerFlag: boolean,
    baseEnv: NodeJS.ProcessEnv,
  ): Promise<PreparedAttach> => {
    let raw = urlOrEnv;
    if (raw === "-") {
      raw = await readLineFromStdin(stdin);
      if (raw.length === 0) {
        throw new ConfigError("no share URL was provided on stdin");
      }
    }
    const parsed = parseAttachUrl(raw);
    const tokiApiDeps = deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl };
    const publicConfig = await getPublicConfig(parsed.origin, tokiApiDeps);
    if (!publicConfig.tokimekiEnabled) {
      throw new TokiApiErrorClass(
        "unavailable",
        "TokiAPI hosting is disabled (tokimekiEnabled=false)",
      );
    }
    const grant = await exchangeAttachCode(parsed.origin, parsed.code, tokiApiDeps);
    let relayUrl: string;
    if (publicConfig.tokimekiRelayUrl !== null) {
      relayUrl = validateProviderRelayUrl(publicConfig.tokimekiRelayUrl, parsed.origin);
    } else if (new URL(parsed.origin).hostname.toLowerCase() === "tokiapi.app") {
      relayUrl = DEFAULT_HOSTED_RELAY_URL;
    } else {
      throw new TokiApiErrorClass(
        "schema",
        "the provider did not return tokimekiRelayUrl; refusing to guess a relay",
      );
    }
    let listener: boolean;
    if (grant.mode === "listener") {
      listener = true;
      if (!listenerFlag) {
        try {
          stderr.write("[tokimeki] this invite is read-only; attaching as a listener\n");
        } catch {
          // best effort
        }
      }
    } else {
      if (listenerFlag) {
        throw new ConfigError("this invite is a viewer invite; remove --listen");
      }
      listener = false;
    }
    let passcode = baseEnv.TOKIMEKI_PASSCODE;
    if (grant.passcodeRequired && (passcode === undefined || passcode.length === 0)) {
      if (mode === "daemon") {
        throw new ConfigError("TOKIMEKI_PASSCODE is required for this session");
      }
      const prompt = makePrompt();
      try {
        passcode = await prompt.secret({ message: "Session passcode (hidden): " });
      } finally {
        prompt.close();
      }
      if (passcode.length === 0) {
        throw new ConfigError("this session requires a passcode");
      }
    }
    const overlay: Record<string, string> = {
      TOKIMEKI_RELAY_URL: relayUrl,
      TOKIMEKI_SESSION: grant.session,
      TOKIMEKI_SESSION_TOKEN: grant.token,
      ...(passcode === undefined || passcode.length === 0 ? {} : { TOKIMEKI_PASSCODE: passcode }),
    };
    return {
      env: applyWizardEnv({ ...env, ...baseEnv }, overlay),
      listener,
      wizard: null,
    };
  };

  const attachAction = async (listenerFlag: boolean, urlArg?: string): Promise<number> => {
    let resolved: ReturnType<typeof resolveConfigEnv>;
    try {
      resolved = resolveConfigEnv(env, configEnvOptions);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    let effectiveEnv = resolved.env;
    let listener = listenerFlag;
    let wizard: AttachWizardResult | null = null;

    if (globalFlags.passcode !== undefined) {
      effectiveEnv = { ...effectiveEnv, TOKIMEKI_PASSCODE: globalFlags.passcode };
      knownSecrets.add(globalFlags.passcode);
    }

    const attachUrl = urlArg ?? effectiveEnv.TOKIMEKI_ATTACH_URL;
    if (attachUrl !== undefined && attachUrl.length > 0) {
      try {
        const prepared = await resolveAttachUrl(attachUrl, listenerFlag, effectiveEnv);
        effectiveEnv = prepared.env;
        listener = prepared.listener;
      } catch (error) {
        if (error instanceof TokiApiErrorClass) {
          return fail(error, 1, mapTokiApiCode(error));
        }
        return fail(error, error instanceof ConfigError ? 2 : 1, "config_invalid");
      }
    } else {
      const gate = runDoctorGate({ command: "attach", env: effectiveEnv, mode });
      if (!gate.ok) {
        if (mode === "daemon") {
          const issue = gate.issues[0];
          return fail(
            new ConfigError(issue?.message ?? "attach configuration is incomplete"),
            2,
            "config_invalid",
          );
        }
        const prompt = makePrompt();
        try {
          const wizardRunner = deps.runAttachWizard ?? runAttachWizard;
          wizard = await wizardRunner({
            prompt,
            env: effectiveEnv,
            listener: listenerFlag,
            homeDir: deps.homeDir,
            platform,
            ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
            providerOrigin,
          });
          effectiveEnv = applyWizardEnv(effectiveEnv, wizard.env);
          listener = wizard.listener;
        } catch (error) {
          if (error instanceof UserAbortError) {
            try {
              stderr.write("[tokimeki] onboarding cancelled\n");
            } catch {
              // best effort
            }
            return 1;
          }
          return fail(error, error instanceof ConfigError ? 2 : 1, "config_invalid");
        } finally {
          prompt.close();
        }
        const retryGate = runDoctorGate({ command: "attach", env: effectiveEnv, mode });
        if (!retryGate.ok) {
          const issue = retryGate.issues[0];
          return fail(
            new ConfigError(issue?.message ?? "attach configuration is incomplete"),
            2,
            "config_invalid",
          );
        }
      }
    }

    let config: AttachConfig;
    let logger: Logger;
    try {
      config = loadAttachConfig(effectiveEnv, { listener });
      logger = makeLogger(config.logLevel, config.secrets);
      for (const warning of resolved.warnings) logger.warn(warning);
      for (const warning of wizard?.warnings ?? []) logger.warn(warning);
      for (const warning of config.warnings) logger.warn(warning);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    const runAttach =
      deps.runAttach ??
      ((attachConfig, attachLogger, hooks) =>
        runAttachSession(attachConfig, {
          logger: attachLogger,
          stdin,
          stdout,
          stderr,
          platform,
          mode,
          events,
          ...(hooks === undefined ? {} : { onWelcome: hooks.onWelcome }),
        }));
    // Retry/re-enter is only an onboarding affordance. A complete env/config
    // attach (or share-URL attach) exits with the failure instead of prompting.
    const prompt =
      wizard !== null && mode === "interactive" && deps.runAttach === undefined
        ? makePrompt()
        : null;
    try {
      for (;;) {
        let welcomed = false;
        let code: number;
        try {
          code = await runAttach(config, logger, {
            onWelcome: () => {
              welcomed = true;
            },
            mode,
            events,
          });
        } catch (error) {
          events.error({ code: "unknown", message: formatError(error), exitCode: 1 });
          logger.error(`attach session failed: ${formatError(error)}`);
          return 1;
        }
        if (welcomed) {
          if (wizard !== null && wizard.finalize !== null) {
            const warnings = await wizard.finalize();
            for (const warning of warnings) logger.warn(warning);
          }
          return code;
        }
        if (code === 0) return 0;
        if (prompt === null) return code;
        const action = await prompt.select({
          message: "The connection test failed before the session was ready.",
          choices: [
            { label: "Retry with the same settings", value: "retry" },
            { label: "Re-enter the connection settings", value: "reenter" },
            { label: "Quit", value: "quit" },
          ],
          defaultIndex: 0,
        });
        if (action === "quit") return code;
        if (action === "reenter") {
          try {
            const wizardRunner = deps.runAttachWizard ?? runAttachWizard;
            const next = await wizardRunner({
              prompt,
              env: effectiveEnv,
              listener,
              homeDir: deps.homeDir,
              platform,
              ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
              providerOrigin,
            });
            wizard = next;
            effectiveEnv = applyWizardEnv(effectiveEnv, next.env);
            listener = next.listener;
            config = loadAttachConfig(effectiveEnv, { listener });
            logger = makeLogger(config.logLevel, config.secrets);
          } catch (error) {
            if (error instanceof UserAbortError) return 1;
            return fail(error, error instanceof ConfigError ? 2 : 1, "config_invalid");
          }
        }
      }
    } finally {
      prompt?.close();
    }
  };

  const doctorAction = async (): Promise<number> => {
    let config: DoctorConfig;
    let logger: Logger;
    try {
      const resolved = resolveConfigEnv(env, configEnvOptions);
      const applied = applyStoredHostCredential(resolved, env, {
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        platform,
        enabled: configEnvOptions.enabled,
      });
      config = loadDoctorConfig(applied.env, { configFile: resolved.file });
      logger = makeLogger(readLogLevel(resolved.env), config.secrets);
      for (const warning of applied.warnings) logger.warn(warning);
      for (const warning of config.warnings) logger.warn(warning);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    const runDoctorCommand =
      deps.runDoctor ??
      ((doctorConfig, reportStream, hooks) =>
        runDoctor(doctorConfig, {
          stdout: reportStream,
          ...(hooks?.onReport === undefined ? {} : { onReport: hooks.onReport }),
        }));
    try {
      return await runDoctorCommand(config, stdout, {
        onReport: (report) => {
          events.report(report);
        },
      });
    } catch (error) {
      events.error({ code: "unknown", message: formatError(error), exitCode: 1 });
      logger.error(`doctor failed: ${formatError(error)}`);
      return 1;
    }
  };

  const acpAction = async (detect: boolean): Promise<number> => {
    try {
      const detection = detectAcps({ env, platform, cwd });
      const output = formatAcpList(detection, { detect });
      stdout.write(`${output}\n`);
      return 0;
    } catch (error) {
      return fail(error, 1, "unknown");
    }
  };

  const historyAction = async (
    action: string | undefined,
    session: string | undefined,
    confirmed = false,
  ): Promise<number> => {
    try {
      if (action === "clear") {
        const result = clearHistory({ homeDir: deps.homeDir, platform });
        stdout.write(`cleared ${result.path}\n`);
        return 0;
      }
      if (action === "purge") {
        if (!confirmed) {
          printError(
            new ConfigError(
              "history purge removes expired entries and saved session tokens; rerun with --yes",
            ),
          );
          return 2;
        }
        const result = purgeHistory({ homeDir: deps.homeDir, platform });
        stdout.write(
          `purged ${result.path} (removed ${result.removedEntries}, stripped ${result.strippedTokens} tokens)\n`,
        );
        return 0;
      }
      if (action === "remove") {
        if (session === undefined || session.length === 0) {
          printError(new ConfigError("history remove requires a session name"));
          return 2;
        }
        const result = removeHistoryEntry(session, { homeDir: deps.homeDir, platform });
        stdout.write(`updated ${result.path}\n`);
        return 0;
      }
      if (action !== undefined && action !== "list") {
        printError(
          new ConfigError("history supports list, remove <session>, clear, or purge --yes"),
        );
        return 2;
      }
      const history = readHistory({ homeDir: deps.homeDir, platform });
      if (history.entries.length === 0) {
        stdout.write("no saved connections\n");
        return 0;
      }
      for (const entry of history.entries) {
        const when = new Date(entry.lastUsedAt).toISOString();
        const token = entry.sessionToken === undefined ? "no-token" : "token-saved";
        const expiry =
          entry.expiresAt === undefined
            ? ""
            : isExpired(entry.expiresAt)
              ? `  expired=${entry.expiresAt}`
              : `  expires=${entry.expiresAt}`;
        stdout.write(
          `${entry.session}  relay=${entry.relayUrl}  ${entry.namespace === undefined ? "" : `namespace=${entry.namespace}  `}lastUsedAt=${when}  ${token}${expiry}\n`,
        );
      }
      return 0;
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
  };

  const loginAction = async (): Promise<number> => {
    let resolved: ReturnType<typeof resolveConfigEnv>;
    try {
      resolved = resolveConfigEnv(env, configEnvOptions);
    } catch (error) {
      return fail(error, 2, "config_invalid");
    }
    const interactive = mode === "interactive";
    const prompt = interactive ? makePrompt() : undefined;
    try {
      await runLogin({
        env: resolved.env,
        explicitEnv: env,
        interactive,
        ...(prompt === undefined ? {} : { prompt }),
        print: (line) => {
          try {
            stderr.write(`${line}\n`);
          } catch {
            // stderr may be closed
          }
        },
        ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
        ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
        platform,
      });
      return 0;
    } catch (error) {
      if (error instanceof LoginError) {
        const code =
          error.kind === "invalid"
            ? "unauthorized"
            : error.kind === "unavailable"
              ? "unavailable"
              : "network";
        return fail(error, 1, code);
      }
      return fail(error, error instanceof ConfigError ? 2 : 1, "config_invalid");
    } finally {
      prompt?.close();
    }
  };

  // Dynamic TUI subcommands: any non-option first arg whose basename is in the
  // ACP allow-list (TOKIMEKI_WINDOW_TUI or the built-in ACP dispatch default) is
  // hosted directly. The list is also the allow-list: unknown commands never
  // spawn anything implicitly.
  const knownCommands = new Set([
    "claude",
    "pi",
    "run",
    "host",
    "attach",
    "login",
    "relay",
    "doctor",
    "acp",
    "history",
    "config",
    "help",
  ]);
  const dynamicCommand = userArgs[0];
  if (
    dynamicCommand !== undefined &&
    !dynamicCommand.startsWith("-") &&
    !knownCommands.has(dynamicCommand)
  ) {
    const tuiCommands = parseTuiCommandList(env.TOKIMEKI_WINDOW_TUI);
    const base = commandBasename(dynamicCommand, platform);
    if (tuiCommands.has(base)) {
      if (isLocalHelpPassthrough(userArgs.slice(1))) {
        try {
          return await runLocal(dynamicCommand, userArgs.slice(1), env, platform);
        } catch (error) {
          printError(error);
          return 1;
        }
      }
      return await hostAction("custom", dynamicCommand, userArgs.slice(1));
    }
    return fail(
      new Error(
        `unknown command: ${dynamicCommand}; use "tokimeki run -- ${dynamicCommand}" ` +
          `or add "${base}" to TOKIMEKI_WINDOW_TUI`,
      ),
      1,
      "unknown",
    );
  }

  const program = new Command();
  program
    .name("tokimeki")
    .description("Share TUI terminal sessions over Cloudflare relay, P2P, or TURN")
    .version(readCliVersion(), "-V, --version");
  program.exitOverride();
  program.configureOutput({
    writeOut: (text) => stdout.write(text),
    writeErr: (text) => stderr.write(text),
  });
  program.addHelpText(
    "after",
    [
      "",
      GLOBAL_FLAGS_HELP,
      "",
      AGENT_HARNESS_HELP,
      "",
      KEY_INPUTS_HELP,
      "",
      EXAMPLES_HELP,
      "",
      "Docs: docs/cli.md; ACP list: tokimeki acp list",
    ].join("\n"),
  );

  let exitCode = 0;

  program
    .command("claude")
    .description("Host the claude CLI in a PTY")
    .helpOption(false)
    .allowUnknownOption(true)
    .argument("[args...]")
    .action(async (args: string[] | undefined) => {
      exitCode = await hostAction("claude", "claude", args ?? []);
    });

  program
    .command("pi")
    .description("Host the pi CLI in a PTY")
    .helpOption(false)
    .allowUnknownOption(true)
    .argument("[args...]")
    .action(async (args: string[] | undefined) => {
      exitCode = await hostAction("pi", "pi", args ?? []);
    });

  program
    .command("run")
    .description("Host an arbitrary command in a PTY (use: run -- <cmd...>)")
    .helpOption(false)
    .allowUnknownOption(true)
    .argument("<cmd...>")
    .action(async (cmd: string[]) => {
      if (cmd.length === 0) {
        printError("run requires a command after --");
        exitCode = 2;
        return;
      }
      const [command, ...args] = cmd;
      if (command === undefined) {
        exitCode = 2;
        return;
      }
      exitCode = await hostAction("run", command, args);
    });

  program
    .command("host")
    .description("Host a TUI command (dispatches by the first argument)")
    .helpOption(false)
    .allowUnknownOption(true)
    .argument("[args...]")
    .action(async (args: string[] | undefined) => {
      const dispatch = resolveHostDispatch(
        args ?? [],
        parseTuiCommandList(env.TOKIMEKI_WINDOW_TUI),
      );
      if (dispatch.kind === "help") {
        stdout.write(`${formatHostHelp()}\n`);
        exitCode = 0;
        return;
      }
      if (dispatch.kind === "usage") {
        printError(new ConfigError(dispatch.message));
        exitCode = 2;
        return;
      }
      if (dispatch.kind === "custom" && isLocalHelpPassthrough(dispatch.args)) {
        try {
          exitCode = await runLocal(dispatch.command, dispatch.args, env, platform);
        } catch (error) {
          printError(error);
          exitCode = 1;
        }
        return;
      }
      exitCode = await hostAction(dispatch.kind, dispatch.command, dispatch.args);
    });

  program
    .command("attach")
    .description("Attach to a hosted session")
    .argument("[url]", "TokiAPI share URL (https://<origin>/#t-<code>)")
    .option("--listen", "attach as a read-only listener (snapshot-only)")
    .addHelpText("after", `\n${ATTACH_HELP}`)
    .action(async (url: string | undefined, options: { listen?: boolean }) => {
      exitCode = await attachAction(options.listen === true, url);
    });

  program
    .command("login")
    .description("Authenticate a host token and save it to ~/.tokimeki/credentials")
    .addHelpText("after", `\n${LOGIN_HELP}`)
    .action(async () => {
      exitCode = await loginAction();
    });

  const relayDeps = () => ({
    ...(deps.homeDir === undefined ? {} : { homeDir: deps.homeDir }),
    platform,
    env,
    stdout,
    stderr,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  });

  const relayProgram = program
    .command("relay")
    .description("Manage saved relay credentials (~/.tokimeki/credentials)");
  relayProgram
    .command("list")
    .description("List saved relay credentials without tokens")
    .action(() => {
      exitCode = runRelayList(relayDeps());
    });
  relayProgram
    .command("current")
    .description("Show the active relay credential")
    .action(() => {
      exitCode = runRelayCurrent(relayDeps());
    });
  relayProgram
    .command("use")
    .description("Select the active relay credential")
    .argument("<name>", "alias or namespace")
    .action((name: string) => {
      exitCode = runRelayUse(name, relayDeps());
    });
  relayProgram
    .command("refresh")
    .description("Refresh credential metadata with /auth/whoami")
    .argument("[name]", "alias or namespace (default: all)")
    .action(async (name: string | undefined) => {
      exitCode = await runRelayRefresh(name, relayDeps());
    });
  relayProgram
    .command("remove")
    .description("Remove one saved relay credential")
    .argument("<name>", "alias or namespace")
    .action((name: string) => {
      exitCode = runRelayRemove(name, relayDeps());
    });
  relayProgram
    .command("import")
    .description("Merge a downloaded credential line/file")
    .argument("<file>", "credential fragment")
    .option("--use <name>", "set the imported credential active")
    .option("--refresh", "refresh metadata with /auth/whoami")
    .option(
      "--provider <provider>",
      "share provider metadata for imported lines: none (default) or tokiapi",
    )
    .action(
      async (file: string, options: { use?: string; refresh?: boolean; provider?: string }) => {
        const providerRaw = options.provider?.toLowerCase();
        const provider =
          providerRaw === undefined
            ? undefined
            : providerRaw === "none" || providerRaw === "tokiapi"
              ? providerRaw
              : null;
        if (provider === null) {
          printError(new ConfigError("--provider must be none or tokiapi"));
          exitCode = 2;
          return;
        }
        exitCode = await runRelayImport(
          file,
          {
            ...(options.use === undefined ? {} : { use: options.use }),
            ...(options.refresh === true ? { refresh: true } : {}),
            ...(provider === undefined ? {} : { provider }),
          },
          relayDeps(),
        );
      },
    );
  relayProgram
    .command("purge")
    .description("Remove all saved relay credentials and session state")
    .option("--yes", "confirm removal")
    .action((options: { yes?: boolean }) => {
      exitCode = runRelayPurge(options.yes === true, relayDeps());
    });

  program
    .command("doctor")
    .description("Check configuration, PTY support, and relay reachability")
    .action(async () => {
      exitCode = await doctorAction();
    });

  const acpProgram = program.command("acp").description("ACP application catalog and detection");
  acpProgram
    .command("list")
    .description("List the built-in ACP catalog")
    .option("--detect", "read-only PATH detection (never executes a binary)")
    .action(async (options: { detect?: boolean }) => {
      exitCode = await acpAction(options.detect === true);
    });

  program
    .command("history")
    .description("Inspect, purge, or clear saved connection history")
    .argument("[action]", "list (default), remove, clear, or purge")
    .argument("[session]", "session name for `remove`")
    .option("--yes", "confirm history purge")
    .action(
      async (
        action: string | undefined,
        session: string | undefined,
        options: { yes?: boolean },
      ) => {
        exitCode = await historyAction(action, session, options.yes === true);
      },
    );

  program
    .command("config")
    .description("Manage saved tokimeki configuration")
    .command("purge")
    .description("Purge config.json credentials, stored relays, and saved session state")
    .option("--yes", "confirm credential removal")
    .action((options: { yes?: boolean }) => {
      if (options.yes !== true) {
        printError(new ConfigError("config purge removes saved credentials; rerun with --yes"));
        exitCode = 2;
        return;
      }
      try {
        // Remove the authoritative store first; a corrupt config.json must not
        // prevent host credentials from being purged.
        const persistOpts = { homeDir: deps.homeDir, platform };
        purgeStoredCredentials(persistOpts);
        const result = purgeUserConfig(persistOpts);
        clearSessionState(persistOpts);
        clearLegacyHostIdentity(persistOpts);
        stdout.write(`purged credentials in ${result.path}\n`);
        exitCode = 0;
      } catch (error) {
        exitCode = fail(error, 2, "config_invalid");
      }
    });

  try {
    await program.parseAsync([argv[0] ?? "node", argv[1] ?? "tokimeki", ...userArgs]);
  } catch (error) {
    if (error instanceof CommanderError) {
      return error.exitCode;
    }
    printError(error);
    return 1;
  }
  return exitCode;
}
