/**
 * Hermes's updater would fetch plugins for capabilities that left core. A
 * managed install skips that updater and forbids lazy downloads. Inspect the
 * same homes and predicates before starting the new checkout, while a swap
 * can still restore the old code and data. Never run a plugin as root.
 */
import { type AgentConfig, compareVersions } from "@hermetic/core/schema";
import {
  HERMES_ACCOUNT,
  HERMES_ACCOUNT_HOME,
  HERMES_HOME,
  HERMES_INSTALL_DIR,
  hermesMemoryProviderName,
} from "@hermetic/core/shared";
import { AgentdError } from "../errors.ts";
import type { Host } from "../host.ts";
import { HERMES_VENV_DIR } from "./hermes.ts";

// New extractions since 0.23.1 (hermes_cli/left_core_migration/rows.py).
const EXTRACTED = [
  "dingtalk",
  "feishu",
  "qqbot",
  "wecom",
  "weixin",
  "google",
  "google-meet",
  "teams-pipeline",
  "byterover",
  "retaindb",
];
const EXTRACTED_CODE = 40;
const MEMORY_CODE = 60;
const UNSUPPORTED_CODE = 61;

// Use the checkout's actual loader, without initializing a session or opening
// a memory service. Only exit codes cross the boundary: a failed import can
// print credentials, local paths or arbitrary text to either output stream.
const PLUGIN_PROBE = `
import sys
from inspect import signature
sys.path.insert(0, sys.argv[1])
# Match hermes_bootstrap. OpenViking imports agent.message_content and the
# holographic store imports hermes_state_wal via this compatibility finder.
try:
    from hermes_agent.compat import install
    install()
    from hermes_cli.left_core_migration.rows import LEFT_CORE, feature_in_use
    from hermes_cli.left_core_migration.homes import plugin_present
    from hermes_cli.memory_provider_migration import _plugin_choice, provider_present
    from hermes_cli.plugin_identity import plugin_identity
    from pm.plugins_state import dependency_homes
    from plugins.memory import load_memory_provider
    from agent.runtime_scope import bind_profile_scope
    from providers import get_provider_profile
except ImportError:
    sys.exit(${UNSUPPORTED_CODE})

provider = sys.argv[2]
extracted = sys.argv[3:]
# Only 1.0.5+ has the scan flag that avoids hydrating external secret sources.
options = {"scan": True} if "scan" in signature(_plugin_choice).parameters else {}
for home in dependency_homes():
    choice = _plugin_choice(home, **options)
    for feature in LEFT_CORE:
        if feature.plugin in extracted and feature_in_use(feature, home):
            # Flat and nested Google installs both need real registrations,
            # including the former Solstice aliases. A directory is not enough.
            if feature.providers:
                with bind_profile_scope(home, hydrate_secrets=False):
                    if any(get_provider_profile(name) is None for name in feature.providers):
                        sys.exit(${EXTRACTED_CODE} + extracted.index(feature.plugin))
                continue
            names = plugin_identity(feature.plugin)
            enabled = bool(names & choice.enabled)
            if not enabled or names & choice.disabled or not plugin_present(feature.plugin, home):
                sys.exit(${EXTRACTED_CODE} + extracted.index(feature.plugin))
    if choice.selected in ("byterover", "retaindb") and choice.selected not in choice.disabled:
        if not provider_present(choice.selected, home):
            sys.exit(${EXTRACTED_CODE} + extracted.index(choice.selected))
if provider and load_memory_provider(provider, register_skills=False) is None:
    sys.exit(${MEMORY_CODE})
`;

export async function checkHermesPlugins(host: Host, manifest: AgentConfig): Promise<void> {
  if (compareVersions(manifest.hermes_version, "1.0.0") < 0) return;
  const provider = manifest.memory ? hermesMemoryProviderName(manifest.memory.provider) : "";
  const { code } = await host.exec(
    [
      "runuser",
      "-u",
      HERMES_ACCOUNT,
      "--",
      "env",
      "-i",
      `HOME=${HERMES_ACCOUNT_HOME}`,
      `HERMES_HOME=${HERMES_HOME}`,
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "HERMES_DISABLE_LAZY_INSTALLS=1",
      "timeout",
      "-k",
      "5",
      "60",
      `${HERMES_VENV_DIR}/bin/python`,
      "-I",
      "-B",
      "-",
      HERMES_INSTALL_DIR,
      provider,
      ...EXTRACTED,
    ],
    { stdin: PLUGIN_PROBE },
  );
  if (code === 0) return;
  const extracted = EXTRACTED[code - EXTRACTED_CODE];
  const reason = extracted
    ? `${extracted} moved out of Hermes core. Migrate or disable that integration in the affected profiles before upgrading`
    : code === MEMORY_CODE && provider
      ? `Hermes could not load the ${provider} memory plugin. Check its dependencies and plugins.disabled`
      : code === UNSUPPORTED_CODE
        ? `Hermes ${manifest.hermes_version} lacks the plugin migration API expected by hermeticd. Check the installation and daemon version`
        : `Hermes plugin preflight failed (exit ${code})`;
  throw new AgentdError("HERMES_MISCONFIGURED", reason, { code });
}
