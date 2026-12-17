/**
 * A service memory provider's server, box side (the `memory-service`
 * capability): the pinned release in its own venv on the data volume, the
 * model it would otherwise fetch inside the first recall, and the Hermes
 * plugin that talks to it — everything about `hermetic-memory.service` that is
 * not a rendered file.
 *
 * The unit file, the server's configuration (OpenViking's `ov.conf` under
 * `/etc/hermetic/memory`; Hindsight's plugin is configured by `HINDSIGHT_*`
 * lines in the Hermes units) and the managed `memory.provider` are the
 * laptop's, rendered and landed by the files phase like any other file.
 * The credential the server's own model calls use is `secrets.ts`
 * (`materialiseMemoryLlm`).
 *
 * Every step but the managed Python (root's, on the root volume) runs as the
 * `hermes` account, not as root, for the reason
 * `installAccountDir` gives: all of it lives under `/data/hermes`, whose names
 * the account can replace with symlinks, so a root write there could be
 * steered anywhere and an unprivileged one cannot gain anything. Every step
 * probes first, so a converged box runs no `uv`, `git` or `curl`.
 */
import { compareVersions, type AgentConfig } from "@hermetic/core/schema";
import {
  HONCHO_PLUGIN_CONFIG_LINK,
  MEMORY_PROVIDERS,
  MEMORY_PROVIDER_IDS,
  MEMORY_SERVICE_ROOT,
  MEMORY_SERVICE_UNIT,
  MEMORY_SERVICE_UNITS,
  OPENVIKING_DATA_DIRS,
  PRISM_EMBEDDING_MODEL,
  PRISM_FASTEMBED_DIR,
  PRISM_TIKTOKEN_DIR,
  hermesMemoryProviderName,
  hermesPluginDir,
  honchoClientConfPath,
  memoryServiceDir,
  memoryServiceOf,
  type MemoryProvider,
  type MemoryServiceId,
  type MemoryServicePlugin,
  type MemoryServiceSpec,
} from "@hermetic/core/shared";
import { asHermes, installAccountDir } from "../account-dirs.ts";
import { AgentdError } from "../errors.ts";
import type { Emit } from "../events.ts";
import { opEvent } from "../events.ts";
import type { Host } from "../host.ts";
import { must } from "../host.ts";
import { HERMES_USER } from "./accounts.ts";
import { UV_ENV } from "./hermes.ts";
import { ensureHoncho, linkTarget } from "./memory-honcho.ts";
import { BUNDLED_MEMORY_PLUGINS, ensureBundledPlugin, writeAsAccount } from "./plugins.ts";
import {
  ACCOUNT_ENV,
  ACCOUNT_EXEC,
  MEMORY_PIN_MARKER,
  NET_ATTEMPTS,
  NET_RETRY_MS,
  PLUGIN_REF_MARKER,
  ensureCheckout,
  ensureManagedPython,
  writeAsHermes,
} from "./memory-shared.ts";
import type { ApplyResult } from "./shared.ts";
import { UNIT_DIR, retry, sha256 } from "./shared.ts";

export { MEMORY_PIN_MARKER, PLUGIN_REF_MARKER } from "./memory-shared.ts";

export const MEMORY_SERVICE_UNIT_PATH = `${UNIT_DIR}/${MEMORY_SERVICE_UNIT}`;

/**
 * The directories under the service dir each server writes into, made by
 * hermeticd so the rendered configuration can name them and the unit never
 * has to create anything: Hugging Face's cache for Hindsight's embedding and
 * reranker models; OpenViking's two stores (`OPENVIKING_DATA_DIRS`) and the
 * GGUF model `ensureModel` seeds;
 * honcho's tiktoken cache; PRME's pack (`PRISM_DATA_DIR`) and the two caches
 * `ensurePrismCaches` warms. (honcho's `src` and `pg` are moved into place
 * whole, so neither is made here.)
 */
const SERVICE_SUBDIRS: Readonly<Record<MemoryServiceId, readonly string[]>> = {
  hindsight: ["hf"],
  // One store per embedding mode, both made so a flip finds its own.
  openviking: [OPENVIKING_DATA_DIRS.local, OPENVIKING_DATA_DIRS.remote, "models"],
  honcho: ["tiktoken"],
  prism: ["data", "fastembed", "tiktoken"],
};

function isServiceId(provider: MemoryProvider | undefined): provider is MemoryServiceId {
  return (
    provider === "hindsight" ||
    provider === "openviking" ||
    provider === "honcho" ||
    provider === "prism"
  );
}

/** The provider and its pinned server, when the manifest names a service provider at all. */
function serviceOf(
  manifest: AgentConfig,
): { provider: MemoryServiceId; spec: MemoryServiceSpec } | null {
  const provider = manifest.memory?.provider;
  if (!isServiceId(provider)) return null;
  const spec = memoryServiceOf(provider);
  return spec === null ? null : { provider, spec };
}

/**
 * Refuse a manifest whose `memory.pin` is not the release this hermeticd
 * installs — first, before anything is touched.
 *
 * The pin names a release the box must install *by that name*; a hermeticd
 * built against another would install what it knows under the manifest's
 * name, and the laptop would believe a version the box is not running. The
 * remedy is a matching hermeticd, which only the laptop can publish.
 */
export function assertMemoryPin(manifest: AgentConfig): void {
  const memory = manifest.memory;
  if (!memory?.pin) return;
  const ours = memoryServiceOf(memory.provider)?.pin ?? null;
  if (ours === memory.pin) return;
  throw new AgentdError(
    "MANIFEST_REFUSED",
    `manifest pins ${memory.provider} ${memory.pin}; this hermeticd installs ` +
      `${ours ?? "no server for it"} — push a matching hermeticd (hermetic artifacts push), ` +
      "then recreate the agent so it fetches it",
    { provider: memory.provider, pin: memory.pin, supported: ours },
  );
}

/**
 * Install everything the pinned server needs that is not a rendered file.
 *
 * A no-op (`installed: false`) for a manifest with no `memory.pin`: an
 * in-process provider, or none. Otherwise, in order and each idempotent:
 *
 * 1. the service dir and its subdirectories, the account's, 0750;
 * 2. the venv, and the pinned packages in it, recorded in `MEMORY_PIN_MARKER`;
 * 3. the model file, when the spec seeds one, verified by size and sha256;
 *    for prism, fastembed's model and tiktoken's encoding (`ensurePrismCaches`);
 * 4. the Hermes plugin (`ensurePlugin`).
 *
 * A server built from a source checkout (honcho) replaces 2-3 with its own
 * steps (`memory-honcho.ts`): distro Postgres, a second managed Python, the
 * checkout and its locked sync, the database cluster and the plugin's config
 * link.
 *
 * An in-process provider with a catalog plugin (holographic) gets step 4
 * alone. Every manifest, whatever its provider, first loses the plugin
 * checkouts a later Hermes needed and this one does not
 * (`removeOutdatedPlugins`).
 *
 * The Hermes version is the manifest's: `ensureHermes` ran before this and
 * either found the checkout reporting it or installed it and checked that it
 * does, failing the apply otherwise.
 *
 * Before the files phase, so the server's directories exist, the account's,
 * before anything else could create them. After `ensureHermes`, which
 * puts `uv` on the box, and after `ensureAccounts`. The venv is built as the
 * account on the spec's uv-managed Python, which root installs first
 * (`ensureManagedPython`) when it is not already there: the account could not
 * install one into the root-owned `UV_PYTHON_INSTALL_DIR` itself.
 *
 * Returns `installed: true` when any of 2-4 (or of honcho's steps) did (or,
 * on a dry run, would do) work — the caller restarts the server and Hermes
 * then.
 */
export async function ensureMemoryService(input: {
  host: Host;
  manifest: AgentConfig;
  emit: Emit;
  dryRun: boolean;
  result?: ApplyResult;
}): Promise<{ installed: boolean }> {
  const { host, manifest, emit, dryRun: dry, result } = input;
  const hermes = manifest.hermes_version;
  const removed = await removeOutdatedPlugins(host, hermes, emit, dry, result);
  const chosen = manifest.memory?.provider;
  if (chosen !== undefined && !isServiceId(chosen)) {
    const plugin = await ensurePlugin(host, chosen, hermes, emit, dry, result);
    return { installed: removed || plugin };
  }
  if (!manifest.memory?.pin) return { installed: removed };
  const service = serviceOf(manifest);
  if (service === null) return { installed: removed };
  const { provider, spec } = service;
  const dir = memoryServiceDir(provider);

  if (!dry) await ensureServiceDirs(host, provider, dir);
  if (spec.source !== null) {
    const honcho = await ensureHoncho({ host, spec, dir, emit, dry, ...(result ? { result } : {}) });
    const plugin = await ensurePlugin(host, provider, hermes, emit, dry, result);
    return { installed: removed || honcho.installed || plugin };
  }
  const venv = await ensureServiceVenv(host, provider, spec, dir, emit, dry);
  const model =
    provider === "prism"
      ? await ensurePrismCaches(host, spec, dir, venv, emit, dry)
      : await ensureModel(host, provider, spec, dir, emit, dry);
  const plugin = await ensurePlugin(host, provider, hermes, emit, dry, result);

  if (result) {
    if (venv) result.installed.push(`memory:${spec.pin}`);
    if (model && spec.model) result.installed.push(`model:${spec.model.file}`);
  }
  return { installed: removed || venv || model || plugin };
}

/**
 * `MEMORY_SERVICE_ROOT`, the provider's dir and its subdirectories, as the
 * account — so the account owns them by construction, and nothing root
 * writes lands under them (the server's config is under `/etc/hermetic`).
 *
 * The one exception is the root itself, re-owned non-recursively (`-h`, so a
 * symlink in its place is changed, not followed) when it already exists: a
 * root-owned one, left by an operator, would otherwise make the unprivileged
 * `install -d` fail to set its mode. Never removed, by this or anything else:
 * it holds the agent's memory.
 *
 * The provider's dir (honcho's cluster under it included) is re-owned
 * recursively, as root, when anything in it no longer belongs to the account
 * (`reownAccountTree`).
 */
async function ensureServiceDirs(host: Host, provider: MemoryServiceId, dir: string): Promise<void> {
  const found = await host.lstat(MEMORY_SERVICE_ROOT);
  if (found?.isDirectory && !found.isSymlink) {
    await must(host, ["chown", "-h", `${HERMES_USER}:${HERMES_USER}`, MEMORY_SERVICE_ROOT]);
  }
  // The whole provider dir, honcho's cluster (`pg`) included: the probe walks it.
  await reownAccountTree(host, dir);
  await installAccountDir(host, MEMORY_SERVICE_ROOT, "0750");
  await installAccountDir(host, dir, "0750");
  for (const sub of SERVICE_SUBDIRS[provider]) await installAccountDir(host, `${dir}/${sub}`, "0750");
}

/**
 * Give `path` and everything under it back to the account when anything in
 * it is not the account's — probed first, over the whole tree, so a converged
 * box runs no `chown`.
 *
 * The `hermes` account is a `useradd --system` with no fixed uid, so a
 * recreate can allocate it another one, and the data volume still carries
 * the old. Most of the service would merely fail to write; Postgres refuses
 * to start on a data directory it does not own, so honcho's database (and the
 * API and worker behind it) would stay down for good.
 *
 * The probe is `find` for the first entry not owned by `hermes:hermes`, not a
 * `stat` of the top: `chown -R` re-owns the top first, so a re-own killed
 * part-way leaves a tree whose top is right and whose children are not, and
 * only a walk sees that. `-xdev` and no `-L`: it stays on the data volume and
 * never follows a link. A `find` that exits non-zero having printed nothing
 * (a file Postgres removed mid-walk) re-owns nothing; the next apply asks
 * again.
 *
 * As root, because only root can, with `-h` and no `-L`: a symlink planted in
 * the tree is re-owned itself and never followed — the pattern
 * `ensureHermesHomeOwnership` uses over `$HERMES_HOME`. A symlink at `path`
 * itself is left alone for `installAccountDir` to refuse by name. Modes are
 * not touched, so the cluster keeps the 0700 Postgres requires.
 */
async function reownAccountTree(host: Host, path: string): Promise<void> {
  const found = await host.lstat(path);
  if (found === null || !found.isDirectory || found.isSymlink) return;
  const foreign = await host.exec([
    "find",
    path,
    "-xdev",
    "(",
    "!",
    "-user",
    HERMES_USER,
    "-o",
    "!",
    "-group",
    HERMES_USER,
    ")",
    "-print",
    "-quit",
  ]);
  if (foreign.stdout.trim() === "") return;
  await must(host, ["chown", "-R", "-h", `${HERMES_USER}:${HERMES_USER}`, path]);
}

/**
 * The venv and the pinned packages, once per pin.
 *
 * Built only when its interpreter is absent, like Hermes's own; a pin change
 * re-runs the install over it, which moves every exact `==` spec. The marker
 * is written last, so an install that fails part-way is retried in full by the
 * next apply rather than recorded as done.
 *
 * An interpreter can be absent from a venv that is otherwise there: the venv
 * is on the data volume, but the uv-managed Python its `bin/python` links to
 * is on the root volume, which a recreate replaces — possibly with another
 * 3.11 patch release. That venv is rebuilt with `--clear` (uv no longer
 * overwrites one without it) and the install repopulates it, whatever the
 * marker says.
 *
 * `--no-cache`: `HOME` is the account's, so uv's wheel cache would otherwise
 * be hundreds of megabytes on the snapshotted data volume, kept for nothing.
 */
async function ensureServiceVenv(
  host: Host,
  provider: MemoryProvider,
  spec: MemoryServiceSpec,
  dir: string,
  emit: Emit,
  dry: boolean,
): Promise<boolean> {
  const marker = `${dir}/${MEMORY_PIN_MARKER}`;
  const venv = `${dir}/venv`;
  const python = `${venv}/bin/python`;
  const hasPython = (await host.stat(python)) !== null;
  if (hasPython && (await host.readFile(marker))?.trim() === spec.pin) {
    emit(opEvent("packages", 0.36, `${provider} server ${spec.pin} already installed`, host.now()));
    return false;
  }
  // Hermes's own interpreter is not necessarily the spec's (3.14 from v0.23).
  if (!hasPython) await ensureManagedPython(host, spec.python, provider, emit, dry);
  emit(opEvent("packages", 0.36, `installing the ${provider} server (${spec.pin})`, host.now()));
  if (dry) return true;

  const env = { ...UV_ENV, ...ACCOUNT_ENV };
  if (!hasPython) {
    const stale = (await host.lstat(venv)) !== null;
    await must(
      host,
      asHermes([
        "uv",
        "venv",
        "--no-config",
        ...(stale ? ["--clear"] : []),
        "--python",
        spec.python,
        venv,
      ]),
      { env, ...ACCOUNT_EXEC },
    );
  }
  const argv = ["uv", "pip", "install", "--no-config", "--no-cache", "--python", python];
  for (const index of spec.extra_index) argv.push("--extra-index-url", index);
  for (const dist of spec.only_binary) argv.push("--only-binary", dist);
  argv.push(...spec.packages);
  await retry(host, NET_ATTEMPTS, NET_RETRY_MS, () =>
    must(host, asHermes(argv), { env, ...ACCOUNT_EXEC }),
  );
  await writeAsHermes(host, marker, `${spec.pin}\n`);
  return true;
}

/**
 * The model file the server would otherwise download inside its first
 * embedding call — longer than Hermes waits for a recall.
 *
 * Downloaded beside its final name and renamed into place only once both its
 * size and its sha256 match the spec, so a truncated or substituted file is
 * never where the server looks; a mismatch removes the partial file and fails
 * the apply with `CHECKSUM_MISMATCH`.
 */
async function ensureModel(
  host: Host,
  provider: MemoryProvider,
  spec: MemoryServiceSpec,
  dir: string,
  emit: Emit,
  dry: boolean,
): Promise<boolean> {
  const model = spec.model;
  if (model === null) return false;
  const target = `${dir}/models/${model.file}`;
  const present = await host.stat(target);
  if (present?.size === model.size && (await host.sha256File(target)) === model.sha256) return false;

  emit(opEvent("packages", 0.37, `downloading the ${provider} model ${model.file}`, host.now()));
  if (dry) return true;
  const part = `${dir}/models/.${model.file}.part`;
  await must(host, asHermes(["rm", "-f", part]), ACCOUNT_EXEC);
  await must(
    host,
    asHermes([
      "curl",
      "-fsSL",
      "--connect-timeout",
      "10",
      // curl's own bound, as on every other download hermeticd makes (`node-web.ts`).
      "--max-time",
      "300",
      "--retry",
      String(NET_ATTEMPTS),
      "-o",
      part,
      model.url,
    ]),
    { env: { ...ACCOUNT_ENV }, ...ACCOUNT_EXEC },
  );
  const size = (await host.stat(part))?.size ?? null;
  const sum = await host.sha256File(part);
  if (size !== model.size || sum !== model.sha256) {
    await must(host, asHermes(["rm", "-f", part]), ACCOUNT_EXEC);
    throw new AgentdError(
      "CHECKSUM_MISMATCH",
      `the ${provider} model ${model.file} from ${model.url} is not the pinned file ` +
        `(want ${model.size} bytes, sha256 ${model.sha256}; got ${size ?? "nothing"} bytes, sha256 ${sum ?? "none"})`,
      { url: model.url, want: model.sha256, got: sum, size },
    );
  }
  await must(host, asHermes(["mv", "-f", "-T", part, target]), ACCOUNT_EXEC);
  return true;
}

/** fastembed's model and tiktoken's encoding, fetched by the venv's own packages. */
const PRISM_WARM =
  `from fastembed import TextEmbedding; list(TextEmbedding('${PRISM_EMBEDDING_MODEL}').embed(['warm-up'])); ` +
  "import tiktoken; tiktoken.get_encoding('cl100k_base')";

/** Written by the account once `PRISM_WARM` succeeded: what it warmed, with which fastembed. */
export const PRISM_CACHE_MARKER = ".hermetic-caches";

/**
 * prism's two download caches, warmed at install so neither download happens
 * inside a recall or inside the unit's start. After every venv install (a new
 * fastembed or tiktoken may name other files), and whenever
 * `PRISM_CACHE_MARKER` does not name this model, encoding and fastembed pin —
 * a marker, not a look at the caches, because an interrupted download leaves
 * a model directory that looks whole. The marker is removed before the
 * warm-up and written only after it succeeded, like `MEMORY_PIN_MARKER`.
 * Network, so retried, and a failure fails the apply (honcho's
 * `ensureTiktoken`) with an error naming this step. Embeds one string as well
 * as loading the model, so a model that downloads but cannot run fails here
 * rather than at the first recall.
 */
async function ensurePrismCaches(
  host: Host,
  spec: MemoryServiceSpec,
  dir: string,
  installed: boolean,
  emit: Emit,
  dry: boolean,
): Promise<boolean> {
  const marker = `${dir}/${PRISM_CACHE_MARKER}`;
  const fastembed = spec.packages.find((p) => p.startsWith("fastembed==")) ?? "fastembed";
  const want = `${PRISM_EMBEDDING_MODEL} cl100k_base ${fastembed}`;
  if (!installed && (await host.readFile(marker))?.trim() === want) return false;
  emit(
    opEvent(
      "packages",
      0.37,
      `fetching the prism embedding model ${PRISM_EMBEDDING_MODEL}`,
      host.now(),
    ),
  );
  if (dry) return true;
  await must(host, asHermes(["rm", "-f", marker]), ACCOUNT_EXEC);
  try {
    await retry(host, NET_ATTEMPTS, NET_RETRY_MS, () =>
      must(host, asHermes([`${dir}/venv/bin/python`, "-c", PRISM_WARM]), {
        env: {
          ...ACCOUNT_ENV,
          FASTEMBED_CACHE_PATH: PRISM_FASTEMBED_DIR,
          TIKTOKEN_CACHE_DIR: PRISM_TIKTOKEN_DIR,
        },
        ...ACCOUNT_EXEC,
      }),
    );
  } catch (e) {
    throw new AgentdError(
      "COMMAND_FAILED",
      `could not warm the prism caches (the embedding model ${PRISM_EMBEDDING_MODEL} into ` +
        `${PRISM_FASTEMBED_DIR}, tiktoken's cl100k_base into ${PRISM_TIKTOKEN_DIR}) after ` +
        `${String(NET_ATTEMPTS)} attempts: ${e instanceof Error ? e.message : String(e)}`,
      { model: PRISM_EMBEDDING_MODEL, attempts: NET_ATTEMPTS },
    );
  }
  await writeAsHermes(host, marker, `${want}\n`);
  return true;
}

/**
 * The provider's catalog checkout for the Hermes `version`, or null where that
 * Hermes bundles the provider itself (below `hermes_min`). Hermes's memory
 * loader lets a bundled provider win over `$HERMES_HOME/plugins/<name>`, so a
 * checkout there would do nothing but disagree with what runs.
 */
function pluginFor(provider: MemoryProvider, version: string): MemoryServicePlugin | null {
  const plugin = MEMORY_PROVIDERS[provider].plugin;
  if (plugin?.hermes_min && compareVersions(version, plugin.hermes_min) < 0) return null;
  return plugin;
}

/**
 * The Hermes plugin for the provider, in `hermesPluginDir(<Hermes's name for
 * it>)`: at the commit `pluginFor` pins, a checkout of just the plugin's
 * directory (`ensureCheckout`); with no checkout for this Hermes, the plugin
 * hermeticd embeds, written as the account (`ensureBundledPlugin`); with
 * neither, nothing (Hermes bundles it).
 */
async function ensurePlugin(
  host: Host,
  provider: MemoryProvider,
  hermes: string,
  emit: Emit,
  dry: boolean,
  result: ApplyResult | undefined,
): Promise<boolean> {
  const plugin = pluginFor(provider, hermes);
  const name = hermesMemoryProviderName(provider);
  if (plugin === null) {
    const files = isServiceId(provider) ? BUNDLED_MEMORY_PLUGINS[provider] : undefined;
    // Fatal, like a failed checkout: without it Hermes silently runs built-in memory.
    const wrote = files
      ? await ensureBundledPlugin(host, emit, dry, { name, files, fatal: true })
      : false;
    if (wrote) result?.installed.push(`plugin:${provider}`);
    return wrote;
  }
  const checkedOut = await ensureCheckout(
    host,
    {
      repo: plugin.repo,
      sha: plugin.sha,
      subdir: plugin.subdir,
      target: hermesPluginDir(name),
      label: `the ${provider} Hermes plugin ${plugin.version}`,
    },
    emit,
    dry,
    0.38,
  );
  if (checkedOut) result?.installed.push(`plugin:${provider}@${plugin.sha}`);
  if (provider === "hindsight" && (await enableHindsightRecallTypes(host, emit, dry, result)))
    return true;
  return checkedOut;
}

/**
 * Hindsight 1.0.1 accepts recall_types only in config.json, which replaces
 * the entire per-profile environment (including the bank and endpoint).
 * Add just the missing fallback to the exact pinned source. This also
 * covers an existing checkout with a matching .hermetic-ref. Never rewrite
 * an operator edit or a different release. An older unit sets no variable
 * and gets the upstream default; a profile's own JSON still wins outright.
 */
async function enableHindsightRecallTypes(
  host: Host,
  emit: Emit,
  dry: boolean,
  result: ApplyResult | undefined,
): Promise<boolean> {
  const path = `${hermesPluginDir("hindsight")}/__init__.py`;
  const file = await host.lstat(path);
  if (!file?.isFile) return false;
  // __init__.py at the pinned 176f8c2 checkout and after the one-line change.
  const upstream = "c6d756e0c46c3e21818fb8d10d8f0a22f0c746344996e6edb29ddaf08643f89c";
  const adapted = "d64df60b94c8f15826f881df03bea1b76f9c4cc4a979c139dec17bbb34d924f1";
  const source =
    file.size <= 80 * 1024 ? await new Response(host.readStreamAs(HERMES_USER, path)).text() : "";
  const hash = sha256(source);
  if (hash === adapted) return false;
  if (hash !== upstream) {
    emit(
      opEvent(
        "packages",
        0.38,
        "Leaving a modified Hindsight plugin intact. Check recall_types in its configuration to include unconsolidated facts.",
        host.now(),
        "warn",
      ),
    );
    return false;
  }
  const updated = source.replace(
    '        "mode": get_secret("HINDSIGHT_MODE", "") or "cloud",',
    '        "recall_types": os.environ.get("HERMETIC_HINDSIGHT_RECALL_TYPES"),\n$&',
  );
  if (sha256(updated) !== adapted)
    throw new AgentdError("INTERNAL", "unexpected Hindsight environment fallback");
  if (!dry) await writeAsAccount(host, path, updated, "0644");
  result?.changed.push(path);
  return true;
}

/**
 * Remove each plugin checkout hermeticd made (`PLUGIN_REF_MARKER` inside) for
 * a provider this Hermes bundles: what a rollback below `hermes_min` leaves.
 * The bundled copy wins either way on v0.21.5, so this keeps the box honest
 * rather than fixing a load; a directory without the marker is the
 * operator's and stays. As the account, whose `$HERMES_HOME` it is in.
 * Returns whether it removed (or, on a dry run, would remove) any.
 */
async function removeOutdatedPlugins(
  host: Host,
  hermes: string,
  emit: Emit,
  dry: boolean,
  result: ApplyResult | undefined,
): Promise<boolean> {
  let removed = false;
  for (const provider of MEMORY_PROVIDER_IDS) {
    if (MEMORY_PROVIDERS[provider].plugin === null || pluginFor(provider, hermes) !== null) continue;
    const dir = hermesPluginDir(hermesMemoryProviderName(provider));
    // `lstat`, not a read: root only looks under the account's home, every apply.
    if ((await host.lstat(`${dir}/${PLUGIN_REF_MARKER}`)) === null) continue;
    emit(
      opEvent(
        "packages",
        0.38,
        `removing the ${provider} Hermes plugin checkout: Hermes ${hermes} bundles its own`,
        host.now(),
      ),
    );
    result?.changed.push(dir);
    removed = true;
    if (!dry) await must(host, asHermes(["rm", "-rf", dir]), ACCOUNT_EXEC);
  }
  return removed;
}

/** How long the units phase waits for a restarted memory server before starting Hermes anyway. */
export const MEMORY_READY_TIMEOUT_MS = 60_000;
/** The pause between two readiness probes. */
export const MEMORY_READY_POLL_MS = 1_000;

/**
 * Wait, bounded, until the agent's memory server accepts a connection on its
 * loopback port — called by the units phase after it restarted the server and
 * before it restarts Hermes, whose plugin connects to the server as it starts.
 *
 * Every server is `Type=simple`, so `systemctl restart` returns as soon as the
 * process has been forked, not once it listens; a model load or a migration
 * can keep it from listening for a while after that. A Hermes started into
 * that window would find no server for its provider.
 *
 * The probe is a TCP connect (`bash`'s `/dev/tcp`, capped by `timeout`), not
 * an HTTP request: each server answers on a different path, and an open port
 * is what Hermes's plugin connects to. (uvicorn, which honcho runs under,
 * binds only after the application's startup has finished.)
 *
 * Never fatal. A server that is still not listening at the deadline is
 * reported, and Hermes is started anyway: failing the apply would leave Hermes
 * stopped, which is worse than starting it before its memory server is ready.
 *
 * Returns whether the server answered; `true` for a manifest with no server.
 */
export async function awaitMemoryServer(
  host: Host,
  manifest: AgentConfig,
  emit: Emit,
): Promise<boolean> {
  const service = serviceOf(manifest);
  if (service === null) return true;
  const { provider, spec } = service;
  const probe = ["timeout", "2", "bash", "-c", `: </dev/tcp/127.0.0.1/${String(spec.port)}`];
  const deadline = host.now().getTime() + MEMORY_READY_TIMEOUT_MS;
  for (;;) {
    if ((await host.exec(probe)).code === 0) return true;
    if (host.now().getTime() >= deadline) break;
    await host.sleep(MEMORY_READY_POLL_MS);
  }
  emit(
    opEvent(
      "units",
      0.76,
      `the ${provider} server is not listening on 127.0.0.1:${String(spec.port)} after ` +
        `${String(MEMORY_READY_TIMEOUT_MS / 1000)}s; starting Hermes anyway`,
      host.now(),
    ),
  );
  return false;
}

/**
 * Take a memory server's units away from an agent whose manifest no longer
 * lists them, and honcho's plugin config link from one no longer on honcho.
 *
 * Not for a recreate: the units are on the root volume, which a recreate
 * replaces, so the new box never had them. It is for a box whose manifest
 * changes under it — a provider changed in place (honcho → hindsight leaves
 * honcho's worker and database behind, while `MEMORY_SERVICE_UNIT` becomes
 * hindsight's), dropped, or removed from the catalogue (a stored row then
 * reads as no provider) — where a unit would otherwise stay enabled with
 * nothing rendering it.
 *
 * `apply` has no general rule for a unit that left the manifest (see
 * `removeLegacyDashboardUnit`), so this one is named: every
 * `MEMORY_SERVICE_UNITS` member on disk and not in `manifest.units` is
 * disabled, stopped and deleted, with one daemon-reload after them. The names
 * are hermetic's own, so no marker is asked of the files. Only the units go:
 * `MEMORY_SERVICE_ROOT` (honcho's database included) is the agent's memory and
 * outlives any provider choice (§1), and the Postgres packages stay installed —
 * with the distro's cluster never created and this unit gone, nothing of them
 * runs. Reloads systemd itself, like the legacy removals, so the caller can
 * skip its own reload; a dry run reports the paths and emits nothing.
 *
 * Returns whether it removed (and so reloaded) any unit.
 */
export async function removeMemoryService(
  host: Host,
  manifest: AgentConfig,
  result: ApplyResult,
  emit: Emit,
  dry: boolean,
): Promise<boolean> {
  await removeHonchoLink(host, manifest, result, emit, dry);
  const gone: string[] = [];
  for (const unit of MEMORY_SERVICE_UNITS) {
    if (manifest.units.includes(unit)) continue;
    if ((await host.lstat(`${UNIT_DIR}/${unit}`)) !== null) gone.push(unit);
  }
  if (gone.length === 0) return false;
  for (const unit of gone) result.changed.push(`${UNIT_DIR}/${unit}`);
  if (dry) return false;
  for (const unit of gone) {
    emit(
      opEvent(
        "units",
        0.6,
        `removing ${unit}: the agent's memory provider no longer runs it (its data under ${MEMORY_SERVICE_ROOT} is kept)`,
        host.now(),
      ),
    );
    await must(host, ["systemctl", "disable", "--now", unit]);
    await host.remove(`${UNIT_DIR}/${unit}`);
  }
  await must(host, ["systemctl", "daemon-reload"]);
  return true;
}

/**
 * `HONCHO_PLUGIN_CONFIG_LINK`, once the agent is not on honcho — and only the
 * link hermeticd made (a symlink to `honchoClientConfPath`): an operator's own
 * file or link is theirs. Removed as the account, whose `$HERMES_HOME` it is in.
 */
async function removeHonchoLink(
  host: Host,
  manifest: AgentConfig,
  result: ApplyResult,
  emit: Emit,
  dry: boolean,
): Promise<void> {
  if (manifest.memory?.provider === "honcho") return;
  const found = await host.lstat(HONCHO_PLUGIN_CONFIG_LINK);
  if (found?.isSymlink !== true) return;
  if ((await linkTarget(host, HONCHO_PLUGIN_CONFIG_LINK)) !== honchoClientConfPath) return;
  result.changed.push(HONCHO_PLUGIN_CONFIG_LINK);
  if (dry) return;
  emit(
    opEvent(
      "units",
      0.6,
      `removing ${HONCHO_PLUGIN_CONFIG_LINK}: the agent is no longer on honcho`,
      host.now(),
    ),
  );
  await must(host, asHermes(["rm", "-f", HONCHO_PLUGIN_CONFIG_LINK]), ACCOUNT_EXEC);
}
