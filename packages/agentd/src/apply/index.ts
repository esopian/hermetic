/**
 * `hermeticd apply` — §6.4. Four primitives and nothing else:
 *
 *   packages  apt (plus the manifest's own sources), skipping what dpkg has;
 *             Hermes from a git checkout of the manifest's ref, `uv` editable
 *   files     write only when the SHA-256 differs; honour the rendered mode
 *   units     daemon-reload, enable the listed units, restart ONLY the units
 *             whose own file changed
 *   commands  the manifest's short list of idempotent post-steps
 *
 * Templating is deliberately not among them: hermetic renders final files on the
 * laptop (`packages/core/src/render.ts`), so the box never sees a variable.
 *
 * Every side effect goes through `Host`, which is why the whole of this file is
 * testable without root, systemd or a network (§11.5).
 */
import type { AgentConfig, RenderedFile } from "@hermetic/core/schema";
import {
  HERMES_DASHBOARD_UNIT,
  HERMES_GATEWAY_UNIT,
  HERMES_LEGACY_DASHBOARD_UNIT,
  MEMORY_LLM_ENV_PATH,
  MEMORY_SERVICE_UNIT,
  MEMORY_SERVICE_UNITS,
  MEMORY_WORKER_UNIT,
  PROVIDERS,
} from "@hermetic/core/shared";
import { ensureChromeBuild, pruneSupersededBuilds } from "../browser-source.ts";
import { ensureBrowserProfileRoot } from "../account-dirs.ts";
import { must } from "../host.ts";
import { AgentdError } from "../errors.ts";
import { opEvent } from "../events.ts";
import {
  clearApplyPending,
  dropApplyPendingUnit,
  plannedRestarts,
  readApplyPending,
  writeApplyPending,
} from "../apply-pending.ts";
import { recordAppliedConfig } from "../manifest.ts";
import type { ApplyOptions, ApplyResult } from "./shared.ts";
import { UNIT_DIR, sha256 } from "./shared.ts";
import {
  SUDOERS_DIR,
  ensureKeyring,
  installPackages,
  missingPackages,
  sourceListContent,
  sourceListPath,
  writeSudoers,
} from "./apt.ts";
import {
  HERMES_USER,
  ensureAccounts,
  ensureGatewayUnit,
  ensureHermesHomeOwnership,
  ensureOwnership,
  removeLegacyBrowserUnits,
  removeLegacyDashboardUnit,
  requireKnownUnit,
} from "./accounts.ts";
import { ensureAgentVenv } from "./agent-python.ts";
import {
  HERMES_PLUGIN_DIR,
  HERMES_PLUGIN_FILES,
  HERMES_PLUGIN_NAME,
  ensureBundledPlugin,
} from "./plugins.ts";
import {
  checkoutPython,
  ensureGitSafeDirectory,
  ensureHermes,
  ensureHermesRevision,
  gateStartedSwap,
  rollBackPendingSwap,
  syncsLocked,
} from "./hermes.ts";
import {
  HERMES_HOLD_PATH,
  countHeldResume,
  holdDropIn,
  readSwapGate,
  releaseHold,
  verifySwap,
} from "./hermes-upgrade.ts";
import { ensureNode, ensureWebUi } from "./node-web.ts";
import { ensureMemoryDeps } from "./memory.ts";
import { checkHermesPlugins } from "./hermes-plugins.ts";
import {
  assertMemoryPin,
  awaitMemoryServer,
  ensureMemoryService,
  removeMemoryService,
} from "./memory-service.ts";
import {
  SECRETS_DEPENDENTS,
  SECRETS_ENV_PATH,
  SECRETS_UNIT,
  materialiseMemoryLlm,
  memoryLlmFor,
  settleLegacySecretsEnv,
} from "./secrets.ts";
import { syncSecrets } from "../secrets-sync.ts";
import { materialiseAllFileSecrets, type FileSecretDeps } from "../files/secrets.ts";
import { ensureShellIntegration } from "./shell.ts";

/**
 * The phases live in their own modules; everything callers and tests reached
 * through `apply.ts` is re-exported here so the import site does not move.
 */
export type { ApplyOptions, ApplyResult } from "./shared.ts";
export { sha256 } from "./shared.ts";
export { APT_OPTIONS, parseDpkgQuery, resetAptIndexState } from "./apt.ts";
export {
  DOCKER_GROUP,
  HERMES_USER,
  HERMETIC_RENDERED_MARKER,
  LEGACY_BROWSER_UNITS,
  asHermes,
  BROWSER_PROFILE_ROOT,
  ensureAccounts,
  ensureBrowserProfileRoot,
  ensureGatewayUnit,
  ensureOwnership,
  installAccountDir,
  ownershipOf,
  removeLegacyBrowserUnits,
  removeLegacyDashboardUnit,
} from "./accounts.ts";
export {
  HERMES_BIN,
  HERMES_INSTALL_DIR,
  HERMES_REPO,
  PROVIDER_EXTRAS,
  reportsHermesVersion,
} from "./hermes.ts";
export {
  HERMES_WEB_DIR,
  NODE_INSTALL_ROOT,
  NODE_VERSION,
  nodeArch,
  nodeDir,
  shasumFor,
} from "./node-web.ts";
export {
  SECRETS_DEPENDENTS,
  SECRETS_ENV_DIR,
  SECRETS_ENV_DIR_MODE,
  SECRETS_ENV_PATH,
  SECRETS_UNIT,
  envLine,
  managedBlockOf,
  managedEnvLines,
  materialiseMemoryLlm,
  memoryLlmFor,
  outsideManagedBlock,
  settleLegacySecretsEnv,
  spliceManagedBlock,
  writeManagedEnv,
} from "./secrets.ts";
export { distributionOf, ensureMemoryDeps, importNameOf } from "./memory.ts";
export {
  MEMORY_PIN_MARKER,
  MEMORY_READY_POLL_MS,
  MEMORY_READY_TIMEOUT_MS,
  MEMORY_SERVICE_UNIT_PATH,
  PLUGIN_REF_MARKER,
  assertMemoryPin,
  awaitMemoryServer,
  ensureMemoryService,
  removeMemoryService,
} from "./memory-service.ts";
export {
  BASHRC_PATH,
  SHELL_HOOK_LINE,
  SHELL_HOOK_MARKER,
  SHELL_INTEGRATION_PATH,
  SHELL_SUDOERS_PATH,
  ensureShellIntegration,
  withShellHook,
} from "./shell.ts";

/**
 * What re-materialising the durable file secrets needs: the instance role's
 * SSM client and this agent's own prefix. Absent means the caller has no AWS
 * context (a test, or a box with no fleet cache), and the step is skipped —
 * boot and the next apply put the files back.
 */
export type ApplyFileSecrets = Omit<FileSecretDeps, "host">;

export async function apply(
  manifest: AgentConfig,
  opts: ApplyOptions & { readonly fileSecrets?: ApplyFileSecrets },
): Promise<ApplyResult> {
  const step: SwapStep = { swap: false, unstarted: null, hermes: false };
  const reapply = (previous: AgentConfig) => apply(previous, { ...opts, rollingBack: true });
  // A rollback a crash interrupted is finished before anything else runs: its
  // restore may already be done, and the new Hermes must never start on it.
  const interrupted = opts.dryRun === true ? null : await readSwapGate(opts.host);
  // A swap hermeticd died in while held (the new Hermes never started) is
  // resumed a bounded number of times, then undone the same way.
  const tooMany =
    interrupted !== null &&
    interrupted.rolling_back === undefined &&
    opts.rollingBack !== true &&
    (await opts.host.lstat(HERMES_HOLD_PATH)) !== null
      ? await countHeldResume(opts.host, interrupted)
      : null;
  if (interrupted !== null && (interrupted.rolling_back !== undefined || tooMany !== null)) {
    try {
      await rollBackPendingSwap(manifest, opts, tooMany, reapply, true);
    } catch (error) {
      // Rolled back: a configuration for another ref than the one undone is applied as asked.
      const done = error instanceof AgentdError && error.code === "HERMES_UPGRADE_ROLLED_BACK";
      if (!done || interrupted.to_ref === manifest.hermes_ref) throw error;
    }
  }
  // A swap hermeticd died in after the new Hermes started is gated first.
  if (interrupted !== null) await gateStartedSwap(manifest, opts, reapply);
  try {
    return await applyOnce(manifest, opts, step);
  } catch (error) {
    /**
     * A forward Hermes swap whose new version was never seen healthy — this
     * apply's, or a crashed earlier one's — is rolled back rather than left
     * down when the swap itself failed: building the new Hermes (its install,
     * its web build), starting its units, or the runtime gate. The box goes
     * back to the old version, its state and the old configuration, re-applied
     * (`rollBackPendingSwap`), which throws `HERMES_UPGRADE_ROLLED_BACK` or
     * `HERMES_ROLLBACK_FAILED`. So is any failure while the new Hermes has
     * not yet been started: a held, down box must not wait for an apply
     * nobody schedules. Once it has been up, any other failure (an apt blip,
     * a memory plugin) is rethrown as it was, never rolled back: when this
     * apply started it, after the swap is gated (a gate failure rolls back);
     * otherwise the swap was already gated before `applyOnce` (`gateStartedSwap`).
     */
    const unstarted =
      step.unstarted ?? (await opts.host.lstat(HERMES_HOLD_PATH).catch(() => null)) !== null;
    if (opts.dryRun !== true && (step.swap || unstarted)) {
      await rollBackPendingSwap(manifest, opts, error, reapply, !step.hermes);
    } else if (opts.dryRun !== true && step.unstarted === false) {
      // This apply started the new Hermes, then failed elsewhere: gated now,
      // so no ungated swap is left for a later apply's gate to undo days on.
      try {
        await verifySwap(opts.host, opts.emit ?? (() => {}), manifest.hermes_ref);
      } catch (gate) {
        await rollBackPendingSwap(manifest, opts, gate, reapply);
        // A downgrade's gate failed: Hermes is now held down, which outranks the first error.
        if (gate instanceof AgentdError && gate.code === "HERMES_RESTORE_FAILED") throw gate;
      }
    }
    throw error;
  }
}

/** Where `applyOnce` is in a Hermes swap: what a failure there rolls back. */
interface SwapStep {
  /** Running one of the swap's own steps. */
  swap: boolean;
  /** From the units phase on: the new Hermes held and not yet started. Before it, the hold says. */
  unstarted: boolean | null;
  /** `ensureHermes` has been reached: before it, a held swap's marker may still name the old ref. */
  hermes: boolean;
}

async function applyOnce(
  manifest: AgentConfig,
  opts: ApplyOptions & { readonly fileSecrets?: ApplyFileSecrets },
  step: SwapStep,
): Promise<ApplyResult> {
  const { host } = opts;
  const emit = opts.emit ?? (() => {});
  const dry = opts.dryRun === true;
  const result: ApplyResult = {
    changed: [],
    contentChanged: [],
    modeCorrected: [],
    ownershipCorrected: [],
    restarted: [],
    installed: [],
    enabled: [],
    commands: [],
  };
  const at = () => host.now();
  // First, before anything is touched: a manifest pinning a memory server this
  // hermeticd does not install is refused outright (`assertMemoryPin`).
  assertMemoryPin(manifest);

  const write = async (
    path: string,
    content: string,
    mode: string,
  ): Promise<"content" | "mode" | null> => {
    const existing = await host.readFile(path);
    const stat = await host.stat(path);
    const contentDiffers = existing === null || sha256(existing) !== sha256(content);
    const modeDiffers = stat !== null && stat.mode !== mode;
    if (!contentDiffers && !modeDiffers) return null;
    if (!dry) {
      const slash = path.lastIndexOf("/");
      if (slash > 0) await host.mkdir(path.slice(0, slash));
      if (contentDiffers) {
        if (path.startsWith(SUDOERS_DIR)) await writeSudoers(host, path, content, mode);
        else await host.writeFile(path, content, mode);
      } else await host.chmod(path, mode);
    }
    result.changed.push(path);
    if (contentDiffers) result.contentChanged.push(path);
    else result.modeCorrected.push(path);
    return contentDiffers ? "content" : "mode";
  };

  // ─── 0. the restart obligation, before anything is touched ─────────────────
  /**
   * Intent before mutation (`apply-pending.ts`): what a previous apply owed and
   * never paid, plus what this one's file writes are about to oblige it to
   * restart, written down while both are still only predictions.
   *
   * The leftover is carried rather than acted on here. Draining it at the top
   * would start Hermes on whatever a failed swap left in the venv; the units
   * phase is where a restart belongs, so the record is read now and paid there
   * — including when this apply's own diff turns out to be empty, which is
   * exactly the shape of the crash that made the record necessary.
   */
  const owedBefore = (await readApplyPending(host))?.units ?? [];
  if (!dry) {
    const planned = await plannedRestarts(host, manifest, UNIT_DIR);
    await writeApplyPending(host, [...new Set([...owedBefore, ...planned])], manifest.config_hash);
  }

  // ─── 1. apt sources declared by the manifest ───────────────────────────────
  emit(opEvent("packages", 0.05, "checking apt sources", at()));
  let sourcesChanged = false;
  for (const source of manifest.apt_sources) {
    let keyring: string | null = null;
    if (source.key_url) {
      const key = await ensureKeyring(host, source.name, source.key_url, dry);
      keyring = key.path;
      if (key.changed) {
        result.changed.push(key.path);
        sourcesChanged = true;
      }
    }
    const listed = await write(
      sourceListPath(source.name),
      sourceListContent(source.uri, keyring),
      "0644",
    );
    if (listed !== null) sourcesChanged = true;
  }

  // ─── 2. packages ───────────────────────────────────────────────────────────
  const missing = manifest.packages.length === 0 ? [] : await missingPackages(host, manifest.packages);

  if (missing.length > 0) {
    emit(opEvent("packages", 0.15, `installing ${missing.length} package(s)`, at()));
    if (!dry) await installPackages(host, missing, sourcesChanged);
    result.installed.push(...missing);
  } else {
    emit(opEvent("packages", 0.15, "all packages already installed", at()));
  }

  /**
   * The pinned Chrome, out of the fleet's own mirror (§7.3).
   *
   * Here and not earlier because `unzip` is one of the manifest's packages, and
   * here and not later because the units phase starts
   * `hermetic-browser@<name>.service`, whose `ExecStart` is the binary this
   * unpacks. A `browser: false` agent does nothing at all.
   */
  const chrome = await ensureChromeBuild(host, manifest, emit, {
    ...(opts.getObject ? { getObject: opts.getObject } : {}),
    ...(dry ? { dryRun: true } : {}),
  });
  if (chrome?.installed) result.installed.push(`chrome@${chrome.ref}`);

  // Hermes is not an apt package: a venv pinned to the manifest's version (§6.4).
  step.swap = true;
  step.hermes = true;
  const hermesChanged = await ensureHermes(manifest, opts, result, emit, dry);
  // Both outside `ensureHermes` on purpose: it returns early for a checkout
  // already on the pinned ref, and every box installed before these two lines
  // existed is exactly that case.
  await ensureGitSafeDirectory(host, emit, dry);
  // `hermesChanged` is passed, not inferred: on a dry run it is the only thing
  // that knows the ref is about to move, since the marker still says otherwise.
  const revisionChanged = await ensureHermesRevision(host, result, hermesChanged, dry);
  // …and its browser UI is not even a Python artifact: a Vite bundle, built
  // here from the checkout above, with a Node apt cannot supply.
  await ensureNode(opts, result, emit, dry);
  await ensureWebUi(manifest, opts, result, emit, dry);
  step.swap = false;
  // After `ensureHermes`, which builds the venv these go into (and puts `uv` on
  // the box), and before the units phase starts Hermes on it.
  const memoryDepsInstalled = await ensureMemoryDeps(host, manifest, result, emit, dry);

  // ─── 2b. accounts ──────────────────────────────────────────────────────────
  // Before `files`, not merely before `units`: a rendered file that names
  // `hermes` as its owner can then be chowned on the pass that writes it,
  // instead of being deferred to after the post-steps.
  emit(opEvent("accounts", 0.35, `ensuring the ${HERMES_USER} account`, at()));
  await ensureAccounts(host, dry);

  // ─── 2c. the gateway unit, if upstream has not written it yet ──────────────
  emit(opEvent("units", 0.38, `checking ${HERMES_GATEWAY_UNIT}`, at()));
  const gatewayInstalled = await ensureGatewayUnit(host, dry, syncsLocked(await checkoutPython(host)));
  await ensureHermesHomeOwnership(host, dry);
  // After the account exists and after `ensureHermes`, which is what puts `uv`
  // on the box.
  await ensureAgentVenv(host, emit, dry);
  /**
   * A service memory provider's server (`memory-service.ts`): after the
   * account and `/data/hermes` exist and after `ensureHermes` put `uv` and its
   * Python on the box; before the units phase starts the server out of the
   * venv this builds.
   */
  const memoryService = await ensureMemoryService({ host, manifest, emit, dryRun: dry, result });
  // The hermetic-files plugin (`apply/plugins.ts`). Deliberately no restart
  // when it changes: Hermes reads plugins at start, and a restart ends every
  // live turn on the box. The first install arrives with the managed config
  // that enables it, which restarts Hermes anyway; a later plugin edit is
  // picked up at the next restart.
  if (
    await ensureBundledPlugin(host, emit, dry, { name: HERMES_PLUGIN_NAME, files: HERMES_PLUGIN_FILES })
  )
    result.changed.push(HERMES_PLUGIN_DIR);

  // ─── 3. files ──────────────────────────────────────────────────────────────
  emit(opEvent("files", 0.4, `checking ${manifest.files.length} rendered file(s)`, at()));
  const rewritten = new Set<string>();
  /**
   * Files whose owner does not exist yet. The `hermes` user is created by a
   * `commands` entry, which runs after `files` — so the chown is retried once
   * the post-steps have had their turn.
   */
  const deferredChowns: RenderedFile[] = [];
  for (const file of manifest.files) {
    if ((await write(file.path, file.content, file.mode)) === "content") {
      rewritten.add(file.path);
    }
    const outcome = await ensureOwnership(host, file, dry);
    if (outcome === "deferred") deferredChowns.push(file);
    else if (outcome === "changed") {
      result.changed.push(file.path);
      result.ownershipCorrected.push(file.path);
    }
  }
  emit(
    opEvent(
      "files",
      0.55,
      rewritten.size === 0 ? "no content drift" : `${rewritten.size} file(s) written`,
      at(),
    ),
  );

  // ─── 3a. the terminal's shell integration (issue #18) ──────────────────────
  // Not from the manifest: the script is core's, the same on every box, and
  // the laptop's terminal parses what it prints. Nothing restarts over it — a
  // shell reads it when it starts, so only new sessions see a change. After the
  // manifest's own files, so a sudoers drop-in the manifest renders is
  // validated (and, if broken, reported) first.
  emit(opEvent("files", 0.56, "checking the terminal shell integration", at()));
  await ensureShellIntegration(host, write, result, dry);

  // ─── 3b. Runtime secrets → the managed block in every Hermes .env (§8.1) ───
  const keyEnv = PROVIDERS[manifest.provider].env;
  if (manifest.secrets_mode === "bitwarden" && !opts.bwsToken) {
    throw new AgentdError(
      "INTERNAL",
      `manifest sets secrets_mode: bitwarden but no bws token was resolved for ${manifest.name}`,
    );
  }
  if (keyEnv !== null && !opts.providerKey) {
    throw new AgentdError(
      "INTERNAL",
      `manifest sets provider: ${manifest.provider} but no ${keyEnv} was resolved for ${manifest.name}`,
    );
  }
  // Refuses a service provider whose `llm.key_env` names a variable with no
  // provider key to put in it, before either file is touched.
  const memoryLlm = memoryLlmFor(manifest, opts.providerKey);
  /**
   * **Unconditional**: the block is written from what the manifest describes,
   * empty when it describes nothing, so an agent moved from a keyed provider
   * onto Bedrock loses the previous key from the default `.env` and from every
   * bot's with the binding that put it there (§8.3).
   *
   * It is the same sync `hermetic-secrets.service` runs at boot and the daemon
   * runs on a key push (`secrets-sync.ts`), so this does not take authorship
   * from either; it keeps them in step for this manifest.
   */
  // A function because the units phase calls it again: see `SECRETS_UNIT` there.
  const materialiseSecretsEnv = async (): Promise<string[]> => {
    const synced = await syncSecrets({
      host,
      manifest,
      ...(manifest.secrets_mode === "bitwarden" && opts.bwsToken
        ? { bitwarden: { token: opts.bwsToken, project: opts.bwsProject ?? manifest.name } }
        : {}),
      ...(keyEnv !== null && opts.providerKey
        ? { providerKey: { env: keyEnv, value: opts.providerKey } }
        : {}),
      ...(dry ? { dryRun: true } : {}),
    });
    const legacy = (await settleLegacySecretsEnv(host, manifest, dry)) ? [SECRETS_ENV_PATH] : [];
    return [...synced.changed, ...legacy];
  };
  // The memory server's own credential file: written for a service provider
  // (empty for a role-authenticated vendor), removed for any other agent.
  const materialiseMemoryEnv = () =>
    materialiseMemoryLlm({
      host,
      memoryLlm,
      ...(dry ? { dryRun: true } : {}),
    });
  for (const path of await materialiseSecretsEnv()) {
    result.changed.push(path);
    result.contentChanged.push(path);
    rewritten.add(path);
  }
  const wroteMemoryLlm = await materialiseMemoryEnv();
  if (wroteMemoryLlm) {
    result.changed.push(MEMORY_LLM_ENV_PATH);
    result.contentChanged.push(MEMORY_LLM_ENV_PATH);
    rewritten.add(MEMORY_LLM_ENV_PATH);
  }

  // ─── 3c. Durable file secrets → /run/hermetic/files (tmpfs) ────────────────
  /**
   * Re-read from SSM on every apply, so a slot the operator added, changed or
   * deleted since boot is reflected without one. **Best-effort**: a file secret
   * is something the agent asked for mid-conversation, and an SSM hiccup over
   * one must not fail the apply that configures the whole box. A failure is
   * reported and the next apply (or boot) tries again. Nothing restarts over
   * it — Hermes opens these by path when it needs them.
   */
  if (!dry && opts.fileSecrets) {
    const { log, ...fileSecrets } = opts.fileSecrets;
    const say =
      (level: "info" | "warn") =>
      (message: string): void =>
        log ? log(message) : emit(opEvent("secrets", 0.58, message, at(), level));
    try {
      const placed = await materialiseAllFileSecrets({ host, ...fileSecrets, log: say("warn") });
      if (placed.length > 0) say("info")(`${placed.length} durable file secret(s) on tmpfs`);
    } catch (e) {
      const code = e instanceof AgentdError ? e.code : e instanceof Error ? e.name : "error";
      say("warn")(`durable file secrets were not refreshed: ${code}`);
    }
  }

  // ─── 4. units ──────────────────────────────────────────────────────────────
  /**
   * First, take away the units these ones replace — before anything is enabled.
   *
   * `apply` has no general "a unit left the manifest, remove it" rule, and
   * neither of these is one: they are the two renames hermetic's own units have
   * been through. The dashboard unit took upstream's name
   * (`HERMES_LEGACY_DASHBOARD_UNIT`); the browser stack became per-identity
   * template instances (`LEGACY_BROWSER_UNITS`). In both cases the old unit is
   * still enabled on every box created before the rename, and competes with its
   * replacement for the one resource they share — `$HERMES_HOME` for the
   * dashboard, the display and the VNC ports for the browser.
   */
  const browserLegacyRemoved = await removeLegacyBrowserUnits(host, manifest, result, emit, dry);
  /**
   * Before any browser instance is enabled: `hermetic-browser@`'s
   * `ExecStartPre` creates its profile as `hermes`, which needs the directory
   * above it to be the account's.
   */
  await ensureBrowserProfileRoot(host, manifest, dry);
  const dashboardLegacyRemoved = manifest.units.includes(HERMES_DASHBOARD_UNIT)
    ? await removeLegacyDashboardUnit(host, result, emit, dry)
    : false;
  // A swap held the old unit too; its hold drop-in goes with it.
  if (dashboardLegacyRemoved) await host.remove(holdDropIn(HERMES_LEGACY_DASHBOARD_UNIT));
  // Not a rename but the same shape: memory-server units this agent no longer
  // has, which nothing else would ever stop, and honcho's plugin config link
  // (`removeMemoryService`).
  const memoryServiceRemoved = await removeMemoryService(host, manifest, result, emit, dry);
  const legacyRemoved = browserLegacyRemoved || dashboardLegacyRemoved || memoryServiceRemoved;

  const unitFilesChanged = [...rewritten].some((p) => p.startsWith(UNIT_DIR + "/"));
  // `legacyRemoved` already reloaded, after removing the file and with every
  // rendered file of this apply on disk — a second reload would say nothing new.
  if ((unitFilesChanged || hermesChanged) && !legacyRemoved) {
    emit(opEvent("units", 0.65, "systemctl daemon-reload", at()));
    if (!dry) await must(host, ["systemctl", "daemon-reload"]);
  }

  /**
   * Units this apply enabled for the first time.
   *
   * `systemctl enable` only writes a symlink for the next boot; it starts
   * nothing. A unit hermeticd *renders* is started anyway, because its file was
   * just written and the restart pass below catches it. A unit the manifest
   * merely lists — nginx's package-provided `nginx.service`, the loopback proxy
   * in front of Hermes — has no rendered file to change, so without this it
   * would be enabled and left stopped until the box next rebooted.
   */
  const newlyEnabled = new Set<string>();
  for (const unit of manifest.units) {
    const isEnabled = await host.exec(["systemctl", "is-enabled", unit]);
    if (isEnabled.code !== 0 || isEnabled.stdout.trim() !== "enabled") {
      // Not on a dry run: nothing has been written yet, so a unit this very
      // manifest renders is not on disk either, and the plan must not fail on
      // what the real run would create a phase earlier.
      if (!dry) await requireKnownUnit(host, manifest, unit, isEnabled);
      if (!dry) await must(host, ["systemctl", "enable", unit]);
      result.enabled.push(unit);
      newlyEnabled.add(unit);
    }
  }

  /**
   * Units a *non-unit* file asked for by name, and only where that file's
   * content actually changed this run (`RenderedFile.restart_units`).
   *
   * This is the narrow exception to "a file a unit merely reads does not force a
   * restart". The rule is still the right default — it is what stops every apply
   * from bouncing every service — but it left Hermes reading a config file it
   * would never be told had moved. A file that declares its dependents closes
   * that without giving up the default: nothing restarts unless something it
   * named was rewritten.
   *
   * `unit` here is whatever the manifest wrote, and the loop below is over
   * `manifest.units`, so a name that is not a declared unit is ignored rather
   * than handed to systemctl.
   */
  const watchTriggered = new Set<string>();
  for (const file of manifest.files) {
    if (!file.restart_units || !rewritten.has(file.path)) continue;
    for (const unit of file.restart_units) watchTriggered.add(unit);
  }
  /**
   * The same exception, for the one input that is not a file at all: a Hermes
   * install rewrites the venv and the checkout both units execute out of, and
   * neither unit's *own* file changed to say so. Without this the daemon-reload
   * below happened and nothing restarted, so a box that had just been moved to
   * a new `hermes_ref` went on running the old code until something else
   * bounced it. `ensureHermes` stopped them before the swap; this is what
   * starts them again.
   *
   * `revisionChanged` is the same gap one file further out: `HERMES_REVISION_ENV`
   * is hermeticd's, not a rendered file, so it cannot declare `restart_units`,
   * and an `EnvironmentFile` that moves after a process started does not reach
   * that process.
   *
   * `memoryDepsInstalled` is the venv again, one package wide: a Hermes that
   * started before its memory provider's dependency was there may already
   * have given up on the provider, and a restart is what makes it look again.
   */
  if (hermesChanged || revisionChanged || memoryDepsInstalled || memoryService.installed) {
    watchTriggered.add(HERMES_DASHBOARD_UNIT);
    watchTriggered.add(HERMES_GATEWAY_UNIT);
  }
  /**
   * The memory server, for the same two reasons one level down: its venv,
   * model or plugin moved under it (`memoryService.installed` — and Hermes
   * above, which loads the plugin), or the credential file its unit reads
   * changed, which an `EnvironmentFile` never tells a running process.
   * honcho's worker runs out of the same venv and reads the same file, so it
   * restarts with the API (a name not in `manifest.units` is ignored below).
   */
  if (memoryService.installed || wroteMemoryLlm) {
    watchTriggered.add(MEMORY_SERVICE_UNIT);
    watchTriggered.add(MEMORY_WORKER_UNIT);
  }
  /**
   * …and the same again for a swap that *did not finish*.
   *
   * `hermesChanged` only answers for this apply. An apply that stopped both
   * units and then failed anywhere before here — Node, the npm workspaces, the
   * gateway installer, a secret that would not resolve — left them down, and it
   * also left the ref marker and the reported version matching, so the next
   * apply's `ensureHermes` returns `false` and nothing would restart them.
   * The pending record is what survives that failure, and draining it here
   * makes the repair the ordinary thing an apply does rather than something an
   * operator has to go and do by hand. It covers every other crash between a
   * file write and a restart too, for the same reason and by the same route:
   * the obligation was written down before the change was made.
   */
  const owed = (await readApplyPending(host))?.units ?? owedBefore;
  for (const unit of owed) watchTriggered.add(unit);

  // Only units whose OWN file changed restart — plus the ones just enabled,
  // which are not running yet, the ones a rewritten file named, the ones a
  // previous apply left owed, and the gateway on the apply that installed it. A
  // file the unit merely *reads* and does not name does not force a restart;
  // that is the manifest author's job via `commands` (an nginx whose rendered
  // `nginx.conf` changed is reloaded by a post-step, not by this).
  // `restart` rather than `start`: it is the one verb that is correct whether or
  // not the unit happens to be up already.
  //
  // The gateway needs its own clause because `hermes gateway install` enables
  // it as well as writing it, so `is-enabled` already answers `enabled` by the
  // time the loop above runs and the unit is neither newly enabled nor rendered
  // by hermetic — it would be left installed and stopped.
  const due = new Set(
    manifest.units.filter(
      (unit) =>
        rewritten.has(`${UNIT_DIR}/${unit}`) ||
        newlyEnabled.has(unit) ||
        watchTriggered.has(unit) ||
        (gatewayInstalled && unit === HERMES_GATEWAY_UNIT),
    ),
  );
  /**
   * `SECRETS_UNIT`, which this apply never re-runs once it is up.
   *
   * Its `ExecStart` is `hermeticd secrets materialise`, which rewrites both
   * files phase 3b has just written, from the manifest at `MANIFEST_PATH`. In
   * a bootstrap that is the manifest being applied (`03-config` lands it before
   * `04-apply` runs), but a converge writes `MANIFEST_PATH` only once its apply
   * has succeeded (`converge.ts`). So during a converge, restarting the unit
   * put the previous configuration's `secrets.env` back, under the previous
   * vendor's variable, and wrote or deleted `memory-llm.env` for the previous
   * memory provider, just after phase 3b had written the files for this one.
   * The units restarted next then started on those files. This happens when
   * the unit's own file changes, which a vendor or `secrets_mode` change does.
   *
   * So a unit that is already active is left alone: this apply wrote its
   * outputs from this manifest, and a `RemainAfterExit` oneshot has nothing
   * else to restart. A unit that is not active yet (a new box, or a failed
   * boot) is started as before, and both files are written again straight
   * after it, so whichever manifest it read, this apply's version is on disk.
   *
   * Either way its dependents are restarted after it, because they are what
   * reads the files. That replaces the restart systemd would have propagated
   * to them through `Requires=`.
   */
  if (due.has(SECRETS_UNIT)) {
    const probe = await host.exec(["systemctl", "is-active", SECRETS_UNIT]);
    const live =
      !newlyEnabled.has(SECRETS_UNIT) && probe.code === 0 && probe.stdout.trim() === "active";
    if (live) {
      due.delete(SECRETS_UNIT);
      emit(
        opEvent(
          "units",
          0.7,
          `${SECRETS_UNIT} is active and its files were written above; restarting its dependents instead`,
          at(),
        ),
      );
    }
    for (const unit of SECRETS_DEPENDENTS) due.add(unit);
  }
  /**
   * Restart order: the secrets oneshot, then the memory server's units, then
   * everything else, otherwise in the manifest's order. Core renders the units
   * in that order already. Sorting here makes the ordering independent of the
   * manifest, because the memory readiness wait below relies on it.
   */
  const rank = (unit: string): number =>
    unit === SECRETS_UNIT ? 0 : (MEMORY_SERVICE_UNITS as readonly string[]).includes(unit) ? 1 : 2;
  const toRestart = manifest.units.filter((unit) => due.has(unit)).sort((a, b) => rank(a) - rank(b));
  // The obligation restated, now that it is a fact rather than a prediction:
  // these units, and no others, are what this apply owes from here.
  if (!dry) await writeApplyPending(host, toRestart, manifest.config_hash);
  // A Hermes swap's hold (`hermes-upgrade.ts`) ends here, where Hermes is started.
  step.unstarted = !dry && (await host.lstat(HERMES_HOLD_PATH)) !== null;
  // Only a new install or a held version change needs migration. Do not
  // strand an unrelated config or secret rotation on a plugin diagnostic.
  if (step.unstarted && !opts.rollingBack) {
    await checkHermesPlugins(host, manifest);
  }
  if (!dry) await releaseHold(host);
  let memoryServerRestarted = false;
  for (const unit of toRestart) {
    /**
     * Hermes only after the memory server is listening (`awaitMemoryServer`):
     * its plugin connects at start. Waited on once, and only on a restart
     * of the server by this loop.
     */
    if (memoryServerRestarted && (unit === HERMES_DASHBOARD_UNIT || unit === HERMES_GATEWAY_UNIT)) {
      memoryServerRestarted = false;
      await awaitMemoryServer(host, manifest, emit);
    }
    emit(opEvent("units", 0.75, `restarting ${unit}`, at()));
    step.swap = unit === HERMES_DASHBOARD_UNIT || unit === HERMES_GATEWAY_UNIT;
    if (!dry) await must(host, ["systemctl", "restart", unit]);
    if (step.swap) step.unstarted = false;
    step.swap = false;
    result.restarted.push(unit);
    if (!dry && unit === MEMORY_SERVICE_UNIT) memoryServerRestarted = true;
    // The oneshot read `MANIFEST_PATH`, which a converge has not moved yet:
    // put this apply's files back before anything that reads them restarts.
    if (!dry && unit === SECRETS_UNIT) {
      await materialiseSecretsEnv();
      await materialiseMemoryEnv();
    }
    // After the restart, never before it: a `must` that throws has to leave the
    // next apply the same instruction this one was given.
    if (!dry) await dropApplyPendingUnit(host, unit);
  }

  // Everything owed is up again, so the record has nothing left to say.
  // (`HERMES_LEGACY_DASHBOARD_UNIT` can be in it and not in `manifest.units`, so
  // it is not restarted above — it is the unit the units phase has just deleted,
  // and a deleted unit needs no start.)
  if (!dry) await clearApplyPending(host);

  // A forward Hermes swap is not done until the new version is seen up; a
  // failure here is rolled back by `apply`.
  step.swap = true;
  if (!dry) await verifySwap(host, emit, manifest.hermes_ref);
  step.swap = false;

  /**
   * The superseded Chrome trees, now that nothing is running from them.
   *
   * Here rather than beside the unpack, which is two phases earlier: until the
   * restart above, `hermetic-browser@` is still executing the old build, and
   * anything between the two phases can fail and leave that restart undone —
   * so a prune at the install site could strand a live unit on a binary it had
   * just deleted. See `pruneSupersededBuilds`.
   *
   * Only when this apply is the one that installed the build, which is also
   * when it is the one that restarted the browser onto it: the env file's
   * `CHROME_BIN` moved, so the units phase above restarted every instance. An
   * apply that found the pinned build already unpacked changed neither, so it
   * has no reason to believe anything stopped running from the old tree — and
   * deleting it on that belief is exactly the failure this ordering exists to
   * avoid. A leftover tree costs disk; a deleted one costs the browser.
   */
  if (!dry && chrome?.installed === true) await pruneSupersededBuilds(host, chrome.ref, emit);

  // ─── 5. commands ───────────────────────────────────────────────────────────
  /**
   * A post-step that fails stops the apply where it stands: the remaining
   * commands do not run, and neither does the deferred-ownership pass below.
   *
   * That is the deliberate half of it, not an accident of where the `throw`
   * happens to be. A deferred chown is deferred precisely because the account
   * it names does not exist yet, and the thing that was going to create it is a
   * `commands` entry — so running the pass after a failed command is either a
   * no-op or a `chown` onto whatever half-made account the failure left behind.
   * Stopping also keeps the invariant the rest of `apply` is built on: every
   * path here is idempotent, so the repair for a partial apply is to run it
   * again once the post-step's own problem is fixed, and a rerun redoes the
   * ownership pass from a box that has moved on. `apply` is re-entered on every
   * boot and by `hermetic agent rerun`, so "stop and be re-run" is a supported
   * state in a way "carry on past a failure" is not.
   *
   * What it costs is named: the `ApplyResult` is lost with the throw, so what
   * *did* change is only in the emitted events and the box itself.
   */
  for (const [i, command] of manifest.commands.entries()) {
    emit(
      opEvent(
        "commands",
        0.8 + (0.15 * (i + 1)) / Math.max(1, manifest.commands.length),
        command,
        at(),
      ),
    );
    if (!dry) {
      const res = await host.exec(["/bin/sh", "-c", command]);
      if (res.code !== 0) {
        throw new AgentdError("COMMAND_FAILED", `post-step failed: ${command}`, {
          command,
          code: res.code,
        });
      }
    }
    result.commands.push(command);
  }

  // ─── 6. deferred ownership ─────────────────────────────────────────────────
  for (const file of deferredChowns) {
    emit(opEvent("files", 0.97, `setting ownership on ${file.path}`, at()));
    const outcome = await ensureOwnership(host, file, dry, { final: true });
    if (outcome === "changed") {
      result.changed.push(file.path);
      result.ownershipCorrected.push(file.path);
    }
  }

  /**
   * Last, and only here: the box's record that it is *running* this
   * configuration (`manifest.ts`). Everything above can fail, and a failure
   * anywhere must leave the previous hash standing — a half-applied box that
   * reports the new one is a box the fleet reads as converged when it is not.
   * A dry run applied nothing and records nothing.
   */
  if (!dry) await recordAppliedConfig(host, manifest.config_hash);

  emit(
    opEvent(
      "done",
      1,
      `${result.changed.length} change(s), ${result.restarted.length} restart(s)`,
      at(),
    ),
  );
  return result;
}
