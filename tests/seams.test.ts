/**
 * The seams: every document the laptop *writes* and the box *reads*, asserted
 * from both ends at once.
 *
 * There are four, and each was already tested — on the writing side. Core had a
 * test that user-data carried `hostname`; hermeticd had a test that a stage
 * given `HERMETIC_HOSTNAME` used it. Nothing tested the join, so when
 * hermeticd's parse quietly dropped the field, both suites stayed green while
 * every v4 box came up wearing its v3 name. A seam is exactly where nobody's
 * unit test lives.
 *
 * The four:
 *
 *   user-data      cloud-init JSON → `parseUserData`   (`tests/user-data.test.ts`)
 *   fleet manifest `manifest.json` → `parseFleetManifest`
 *   agent config   a config bundle → `parseManifest`
 *   stage env      `stageEnv`      → `stages/*.sh`
 *
 * The shape of the assertion is the same each time: produce the document the way
 * production produces it (the real renderer, the real manifest builder) with
 * every optional branch populated, put it through the real serialisation, and
 * demand the far end still has all of it — field for field, not "it parsed".
 *
 * This file is at the root, so it may import core and agentd together — which no
 * package may do, and which is why these tests could not live in either.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { createHash } from "node:crypto";

import { fleetManifestFrom, pushRelease } from "../packages/core/src/release/artifacts.ts";
import { MemoryBackend } from "../packages/core/src/backend/memory.ts";
import type { FleetManifestInput } from "../packages/core/src/release/artifacts.ts";
import type { FleetItem } from "../packages/core/src/schema/fleet.ts";
import {
  FILES_RETENTION_DAYS,
  autoUpdateHermeticd,
  defaultFleetSettings,
  hermesBundleKey,
  isReleaseObjectKey,
  resolveFilesSettings,
} from "../packages/core/src/schema/fleet.ts";
import { FILES_LIMITS } from "../packages/core/src/shared/files.ts";
import { HERMES_REPO_URL } from "../packages/core/src/release/hermes-mirror.ts";
import {
  Agent,
  ApplyFailure,
  HERMES_OLD_VERSION_RUNNING,
  HERMES_RESTORE_FAILED,
  HERMES_ROLLBACK_FAILED,
  PROVIDERS,
  PROVIDERS_LIST,
} from "../packages/core/src/schema/agent.ts";
import type { ApplyRequest } from "../packages/core/src/schema/agent.ts";
import { UpdateCommand } from "@aws-sdk/lib-dynamodb";
import { makeAws } from "../packages/agentd/src/aws.ts";
import { AgentdError } from "../packages/agentd/src/errors.ts";
import { makeRequestGate } from "../packages/agentd/src/request-gate.ts";
import { runConvergeLoop } from "../packages/agentd/src/main.ts";
import { BoxHost } from "../packages/agentd/test/fake-box.ts";
import {
  RecordingSink,
  TEST_AGENTS_TABLE,
  TEST_EVENTS_TABLE,
} from "../packages/agentd/test/fixtures.ts";
import {
  HONCHO_DB_NAME,
  HONCHO_DB_SOCKET_DIR,
  HONCHO_PG_BIN,
  HONCHO_PLUGIN_CONFIG_LINK,
  MEMORY_DB_UNIT,
  MEMORY_HONCHO_CAPABILITY,
  MEMORY_PRISM_CAPABILITY,
  MEMORY_LLM_ENV_PATH,
  MEMORY_PROVIDERS,
  MEMORY_PROVIDER_CAPABILITY,
  MEMORY_SERVICES,
  MEMORY_SERVICE_CAPABILITY,
  MEMORY_SERVICE_UNIT,
  MEMORY_SERVICE_UNITS,
  MEMORY_WORKER_UNIT,
  honchoClientConfPath,
  honchoEnvPath,
  honchoPgDataDir,
  honchoSrcDir,
  honchoTiktokenDir,
  memoryServiceDir,
  OPENVIKING_DATA_DIRS,
  openvikingConfPath,
  openvikingDataDir,
  PRISM_EMBEDDING_MODEL,
  PRISM_FASTEMBED_DIR,
  PRISM_PORT,
  PRISM_TIKTOKEN_DIR,
  hermesMemoryProviderName,
} from "../packages/core/src/schema/memory.ts";
import { HERMETIC_VERSION } from "../packages/core/src/version.ts";
import { HEARTBEAT_ATTRIBUTES } from "../packages/agentd/src/aws.ts";
import {
  AGENT_CAPABILITY_LIST,
  DEFAULT_PROVIDER_KEY_SLOT,
  providerKeyRefOf,
  providerKeySlot,
  requiredCapabilities,
} from "../packages/core/src/schema/manifest.ts";
import {
  HERMES_ACCOUNT_HOME,
  HERMES_HOME,
  HERMES_DASHBOARD_PORT,
  HERMES_GATEWAY_DROPIN,
  HERMES_MANAGED_CONFIG,
  HERMES_PROXY_PORT,
} from "../packages/core/src/schema/hermes.ts";
import {
  HERMES_DASHBOARD_UNIT,
  HERMES_GATEWAY_UNIT,
  HERMES_LEGACY_DASHBOARD_UNIT,
  HERMES_USER_ENV,
} from "../packages/core/src/schema/hermes.ts";
import { renderAgentConfig } from "../packages/core/src/render/render.ts";
import { renderAgentRow } from "../packages/core/src/agents/agent-runtime.ts";
import { hermesTagVersion } from "../packages/core/src/shared/hermes.ts";
import type { RenderInput } from "../packages/core/src/render/render.ts";
import {
  NOVNC_WEB_ROOT,
  browserEnvPath,
  browserUnitsFor,
} from "../packages/core/src/render/render-browser.ts";
import { chromeBinaryPath } from "../packages/core/src/schema/browser.ts";

import { parseFleetManifest } from "../packages/agentd/src/fleet.ts";
import { browserUnit, cdpVersionUrl } from "../packages/agentd/src/browser-health.ts";
import {
  HERMES_REPO,
  HERMETIC_RENDERED_MARKER,
  PROVIDER_EXTRAS,
  SECRETS_DEPENDENTS,
  SECRETS_UNIT,
} from "../packages/agentd/src/apply/index.ts";
import { ownershipOf } from "../packages/agentd/src/apply/accounts.ts";
import { HERMETICD_CAPABILITIES, parseManifest } from "../packages/agentd/src/manifest.ts";
import { HERMES_HEALTH_URL } from "../packages/agentd/src/heartbeat.ts";
import { checkHermes } from "../packages/agentd/src/hermes-check.ts";
import { FakeHost } from "../packages/agentd/test/fake-host.ts";
import { MemoryBox, blob } from "../packages/agentd/test/memory-box.ts";
import { ensureMemoryService } from "../packages/agentd/src/apply/memory-service.ts";
import { collector } from "../packages/agentd/src/events.ts";
import { SECRET_SLOTS, isKnownSlot } from "../packages/agentd/src/main.ts";
import { parseArgv } from "../packages/agentd/src/cli.ts";
import { haltHermes, makeRpcHandler } from "../packages/agentd/src/rpc.ts";
import { managedBlockOf, spliceManagedBlock } from "../packages/agentd/src/apply/secrets.ts";
import { MEMBER, OPERATOR_IP } from "../packages/agentd/test/files-fixture.ts";
import { HermeticdRpc } from "../packages/core/src/aws/rpc.ts";
import { seedFixtureFleet } from "../packages/core/src/backend/memory.ts";
import { MANAGED_ENV_BEGIN, MANAGED_ENV_END } from "../packages/core/src/shared/hermes.ts";
import { RPC_PATHS } from "../packages/core/src/shared/rpc.ts";
import { PowerHaltResult, SecretsSyncResult } from "../packages/core/src/schema/rpc.ts";
import { releaseStages, stageEnv } from "../packages/agentd/src/stages.ts";
import type { StagesDeps } from "../packages/agentd/src/stages.ts";

const ROOT = new URL("..", import.meta.url).pathname;

/** JSON.stringify → JSON.parse: what actually happens to a document in S3. */
function overTheWire<T>(value: T): unknown {
  return JSON.parse(JSON.stringify(value));
}

const FLEET: FleetItem = {
  fleet_id: "k7m2x9qa",
  fleet_name: "main",
  defaults: { size: "small", provider: "anthropic", volume_gib: 50, secrets: "none" },
  ubuntu_release: "noble",
  ami_id: "ami-0123456789abcdef0",
  min_hermetic_version: "0.1.0",
  foundation_version: 4,
  foundation_template_sha256: "b".repeat(64),
  tailnet: "tail0.ts.net",
  region: "us-east-1",
  bucket: "hermetic-k7m2x9qa-123456789012-us-east-1",
  stack_id: "arn:aws:cloudformation:us-east-1:123456789012:stack/hermetic-k7m2x9qa/abc",
  created_by: "arn:aws:sts::123456789012:assumed-role/Admin/session",
  created_at: "2026-09-01T00:00:00.000Z",
};

const INPUT: FleetManifestInput = {
  fleet: FLEET,
  hermeticd: {
    version: "0.5.0",
    /**
     * The field this test exists for. It was produced by `pushRelease`, was
     * *not* declared on the schema, and so was stripped on the way to the
     * bucket — leaving `releaseDrift` (which reads it to warn that the fleet's
     * bytes are older than this checkout) permanently unable to fire.
     */
    build: "c".repeat(64),
    files: {
      hermeticd: { key: "artifacts/0.5.0/hermeticd", sha256: "d".repeat(64), size: 100 },
      "stages/00-preflight.sh": {
        key: "artifacts/0.5.0/stages/00-preflight.sh",
        sha256: "e".repeat(64),
        size: 10,
      },
    },
  },
  stack: {
    stack_id: FLEET.stack_id,
    stack_name: "hermetic-k7m2x9qa",
    status: "CREATE_COMPLETE",
    tags: { "hermetic:fleet": "k7m2x9qa" },
    outputs: {
      BucketName: FLEET.bucket,
      AgentsTable: "hermetic-k7m2x9qa-agents",
      EventsTable: "hermetic-k7m2x9qa-events",
      VpcId: "vpc-0123456789abcdef0",
      SubnetIds: "subnet-1,subnet-2",
      SecurityGroupId: "sg-0123456789abcdef0",
      InstanceProfileArn: "arn:aws:iam::123456789012:instance-profile/hermetic",
      RoleArn: "arn:aws:iam::123456789012:role/hermetic",
    },
    parameters: { FleetId: "k7m2x9qa", Network: "public" },
  },
  foundation: {
    version: 4,
    template_sha256: "b".repeat(64),
    applied_at: "2026-09-02T00:00:00.000Z",
    applied_by: "arn:aws:sts::123456789012:assumed-role/Admin/session",
  },
  /**
   * Two refs, because a fleet mid-`upgrade --hermes` is on two at once (§6.5)
   * and the box has to be able to read the one *it* is pinned to, not merely
   * the newest.
   */
  hermes: {
    "v2026.8.31": {
      key: "hermes/v2026.8.31.bundle",
      sha256: "1".repeat(64),
      size: 4_194_304,
      upstream_sha: "2".repeat(40),
    },
    "v2026.9.4": {
      key: "hermes/v2026.9.4.bundle",
      sha256: "3".repeat(64),
      size: 4_194_500,
      upstream_sha: "4".repeat(40),
    },
  },
  updatedAt: "2026-09-02T00:00:00.000Z",
  updatedBy: "arn:aws:sts::123456789012:assumed-role/Admin/session",
};

describe("seam: the fleet manifest core writes is the one hermeticd reads", () => {
  /**
   * `hermetic_version` against what the schema says it is: "The laptop build
   * that wrote this file, for support questions."
   *
   * It held the wrong number for as long as it existed. Every one of the five
   * manifest writers threaded `BUILD_VERSIONS.hermeticd` into it, so the field
   * whose entire purpose is telling two tool checkouts apart could only ever
   * carry the release version — identical across every checkout that pushed it.
   * Nothing read it, so nothing complained.
   *
   * A seam test rather than a unit one because this field is parsed at boot by
   * every already-deployed hermeticd (`FleetManifest` requires it), so what goes
   * in it is a contract with the fleet, not an implementation detail.
   */
  test("hermetic_version is the tool build, not the hermeticd release", () => {
    const written = fleetManifestFrom(INPUT);
    expect(written.hermetic_version).toBe(HERMETIC_VERSION);
    // The two are different numbers in this repo, which is exactly why the
    // conflation was invisible: one field, two plausible values.
    expect(written.hermetic_version).not.toBe(written.hermeticd.version);
    expect(written.hermeticd.version).toBe(INPUT.hermeticd.version);
  });

  test("every field survives the round trip to the box", () => {
    const written = fleetManifestFrom(INPUT);
    const read = parseFleetManifest(JSON.stringify(written));
    expect(read).toEqual(written);
  });

  /**
   * Named rather than covered by the deep-equal above, because this is the one
   * that was actually lost, and a deep-equal passes just as happily when both
   * sides agree on having dropped it.
   */
  test("the build fingerprint reaches the box", () => {
    const read = parseFleetManifest(JSON.stringify(fleetManifestFrom(INPUT)));
    expect(read.hermeticd.build).toBe(INPUT.hermeticd.build);
    expect(read.foundation?.version).toBe(4);
    expect(read.name).toBe("main");
    expect(read.fleet_id).toBe("k7m2x9qa");
  });

  /**
   * §3.6: the box installs Hermes from the bundle this block names, verified
   * against this digest. A key or a digest lost on the way would not fail here
   * — it would fail as a `CHECKSUM_MISMATCH` on a first boot, or as a silent
   * fall back to cloning github.com, which is the outage this exists to fix.
   */
  test("the hermes mirror reaches the box, every ref of it", () => {
    const read = parseFleetManifest(JSON.stringify(fleetManifestFrom(INPUT)));
    expect(Object.keys(read.hermes ?? {})).toEqual(["v2026.8.31", "v2026.9.4"]);
    for (const [ref, entry] of Object.entries(read.hermes ?? {})) {
      expect(entry).toEqual(INPUT.hermes![ref]!);
      expect(entry.key).toBe(hermesBundleKey(ref));
    }
  });

  /**
   * The laptop mirrors one repository and the box falls back to another would
   * be invisible until the fallback ran — which is exactly when nobody is
   * watching. One constant each, held equal here.
   */
  test("the repository the laptop mirrors is the one the box would clone", () => {
    expect(HERMES_REPO_URL).toBe(HERMES_REPO);
  });

  /**
   * The box reads its table names and its SSM prefix out of this document. A
   * resources block that lost a key would not fail here — it would fail eight
   * minutes into a first boot, as a DynamoDB call against `undefined`.
   */
  /**
   * §6.5: the auto-update switch lives on `_fleet`, which the box cannot read,
   * so the manifest carries a copy derived from the row on every write — and
   * the box decides from it whether to check for a new release every few
   * minutes or only at its nightly slot. Both sides read absence as *on*
   * through the one helper (`autoUpdateHermeticd`), so a manifest written by an
   * older laptop means what the setting's default means.
   */
  test("the hermeticd auto-update switch reaches the box, off and default", () => {
    const base = INPUT.fleet;
    const settings = defaultFleetSettings(base.defaults, base.created_by, base.created_at);
    const { auto_update_hermeticd: _drop, ...unstated } = settings;
    const cases: Array<[FleetItem, boolean]> = [
      [{ ...base, settings: { ...settings, auto_update_hermeticd: false } }, false],
      [{ ...base, settings: { ...settings, auto_update_hermeticd: true } }, true],
      [{ ...base, settings: unstated }, true],
      [{ ...base, settings: undefined }, true],
    ];
    for (const [fleet, expected] of cases) {
      const read = parseFleetManifest(JSON.stringify(fleetManifestFrom({ ...INPUT, fleet })));
      expect(read.auto_update_hermeticd).toBe(expected);
      expect(autoUpdateHermeticd(read)).toBe(expected);
    }
    // A manifest from before the field: parsed, and read as on.
    const { auto_update_hermeticd: _absent, ...older } = fleetManifestFrom(INPUT);
    const read = parseFleetManifest(JSON.stringify(older));
    expect(read.auto_update_hermeticd).toBeUndefined();
    expect(autoUpdateHermeticd(read)).toBe(true);
  });

  /**
   * The files settings take the same road as the switch above: stored on
   * `_fleet`, copied into the manifest by every write, and resolved on the box
   * by the one `resolveFilesSettings` the laptop also draws them with. Absence
   * means the defaults on both sides, and a value out of range is clamped
   * rather than failing the manifest the box boots its release from.
   */
  test("the files settings reach the box, absent, set and out of range", () => {
    const base = INPUT.fleet;
    const settings = defaultFleetSettings(base.defaults, base.created_by, base.created_at);
    const defaults = { require_cap: false, max_bytes: FILES_LIMITS.fileBytes, retention_days: 7 };
    const cases: Array<[FleetItem, typeof defaults]> = [
      [{ ...base, settings }, defaults],
      [{ ...base, settings: undefined }, defaults],
      [{ ...base, settings: { ...settings, files: {} } }, defaults],
      [
        { ...base, settings: { ...settings, files: { require_cap: true } } },
        { ...defaults, require_cap: true },
      ],
      [
        { ...base, settings: { ...settings, files: { max_bytes: 1024 * 1024 } } },
        { ...defaults, max_bytes: 1024 * 1024 },
      ],
      [
        { ...base, settings: { ...settings, files: { retention_days: 30 } } },
        { ...defaults, retention_days: 30 },
      ],
      // Out of range, as an older or a hand-edited row might hold: clamped.
      [
        {
          ...base,
          settings: {
            ...settings,
            files: { max_bytes: FILES_LIMITS.fileBytes * 4, retention_days: 365 },
          },
        },
        { ...defaults, retention_days: FILES_RETENTION_DAYS.max },
      ],
      [
        { ...base, settings: { ...settings, files: { max_bytes: -1, retention_days: 0 } } },
        { ...defaults, retention_days: FILES_RETENTION_DAYS.min },
      ],
    ];
    for (const [fleet, expected] of cases) {
      const written = fleetManifestFrom({ ...INPUT, fleet });
      const read = parseFleetManifest(JSON.stringify(written));
      expect(read.files).toEqual(fleet.settings?.files);
      expect(resolveFilesSettings(read)).toEqual(expected);
      // The laptop reads the row it wrote from the same way.
      expect(resolveFilesSettings(fleet.settings)).toEqual(expected);
    }
  });

  test("the resources block the box boots from is complete", () => {
    const read = parseFleetManifest(JSON.stringify(fleetManifestFrom(INPUT)));
    for (const [key, value] of Object.entries(read.resources)) {
      expect({ key, empty: Array.isArray(value) ? value.length === 0 : value === "" }).toEqual({
        key,
        empty: false,
      });
    }
  });
});

/**
 * The release seam: the keys `pushRelease` writes, recorded in the manifest,
 * are the keys hermeticd fetches — and nothing else is.
 *
 * It is a seam and not a unit test on either side because the defect it exists
 * for lived precisely in the join. Core wrote a release to
 * `artifacts/<version>/…` and the box *rebuilt* that path from the version
 * label instead of reading the manifest. Both halves were self-consistent and
 * both suites were green; the agreement was a coincidence that held only while
 * a version named exactly one set of bytes. The moment releases became
 * immutable generations, a box that rebuilt the key fetched a path the fleet
 * was no longer pointing at, and checked what it found against a digest
 * recorded for some other push.
 */
describe("seam: the release keys core publishes are the ones hermeticd fetches", () => {
  const files = (stages: readonly string[], binary: string) => [
    {
      name: "hermeticd",
      bytes: new TextEncoder().encode(binary),
      contentType: "application/octet-stream",
    },
    ...stages.map((name) => ({
      name: `stages/${name}`,
      bytes: new TextEncoder().encode(`#!/usr/bin/env bash\n# ${name}\n`),
      contentType: "text/x-shellscript",
    })),
  ];

  async function published(binary = "ELF"): Promise<{
    backend: MemoryBackend;
    manifest: ReturnType<typeof parseFleetManifest>;
  }> {
    const backend = new MemoryBackend();
    const hermeticd = await pushRelease(backend.artifacts, {
      version: "0.5.0",
      files: files(["00-preflight.sh", "01-tailscale.sh"], binary),
      now: "2026-09-16T00:00:00.000Z",
    });
    const manifest = parseFleetManifest(JSON.stringify(fleetManifestFrom({ ...INPUT, hermeticd })));
    return { backend, manifest };
  }

  test("every stage key the box resolves is an object the push wrote", async () => {
    const { backend, manifest } = await published();
    for (const stage of releaseStages(manifest)) {
      expect(manifest.hermeticd.files[`stages/${stage.file}`]!.key).toBe(stage.key);
      expect(backend.objects.has(stage.key)).toBe(true);
      // And the bytes at that key really are the ones the digest names.
      const bytes = backend.objects.get(stage.key)!;
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(stage.sha256);
    }
  });

  /**
   * The keys carry the generation, so the path a box would have rebuilt from
   * the version label is not an object at all. Asserted as *absent* rather than
   * merely different: "the box looks somewhere else now" is the whole fix.
   */
  test("the flat per-version path a rebuilt key would name holds nothing", async () => {
    const { backend, manifest } = await published();
    expect(manifest.hermeticd.generation).toMatch(/^[0-9a-f]{16}$/);
    expect(backend.objects.has("artifacts/0.5.0/hermeticd")).toBe(false);
    expect(backend.objects.has("artifacts/0.5.0/stages/00-preflight.sh")).toBe(false);
    for (const key of Object.values(manifest.hermeticd.files).map((f) => f.key)) {
      expect(key.startsWith(`artifacts/0.5.0/${manifest.hermeticd.generation}/`)).toBe(true);
    }
  });

  /**
   * A consumer resolves only what the manifest records. The box has
   * `GetObject` on `config/*` and `hermes/*` as well, so a manifest naming one
   * of those for a stage would have hermeticd run somebody's config tarball as
   * root — `isReleaseObjectKey` is core's rule and the box applies core's rule,
   * rather than a second spelling of it.
   */
  test("a manifest naming a key outside the release prefix is refused, not fetched", async () => {
    const { manifest } = await published();
    const tampered = {
      ...manifest,
      hermeticd: {
        ...manifest.hermeticd,
        files: {
          ...manifest.hermeticd.files,
          "stages/00-preflight.sh": {
            ...manifest.hermeticd.files["stages/00-preflight.sh"]!,
            key: "config/research-1/abc.tgz",
          },
        },
      },
    };
    expect(isReleaseObjectKey("config/research-1/abc.tgz", "0.5.0")).toBe(false);
    expect(() => releaseStages(tampered)).toThrow(/not an object of that release/);
  });

  /**
   * The same rule, one turn tighter: a key that *is* a release object, but of
   * another release. Scoping to the version the manifest claims is what stops a
   * manifest saying "the fleet is on 0.5.0" while handing the box 0.1.0's
   * stages — two releases described at once, and the box running neither of
   * them knowingly.
   */
  test("a manifest naming another release's objects is refused, not fetched", async () => {
    const { manifest } = await published();
    const stolen = "artifacts/0.1.0/deadbeefdeadbeef/stages/00-preflight.sh";
    const tampered = {
      ...manifest,
      hermeticd: {
        ...manifest.hermeticd,
        files: {
          ...manifest.hermeticd.files,
          "stages/00-preflight.sh": {
            ...manifest.hermeticd.files["stages/00-preflight.sh"]!,
            key: stolen,
          },
        },
      },
    };
    expect(isReleaseObjectKey(stolen, "0.1.0")).toBe(true);
    expect(isReleaseObjectKey(stolen, "0.5.0")).toBe(false);
    expect(() => releaseStages(tampered)).toThrow(/not an object of that release/);
  });

  /**
   * Two pushes of one version are two generations, and the first one's objects
   * are never written to again — which is what lets a manifest, and a bootstrap
   * URL presigned from it, keep meaning what it meant.
   */
  test("a same-version republish with different bytes lands beside the first", async () => {
    const first = await published("ELF-one");
    const second = await pushRelease(first.backend.artifacts, {
      version: "0.5.0",
      files: files(["00-preflight.sh", "01-tailscale.sh"], "ELF-two"),
      now: "2026-09-16T01:00:00.000Z",
    });
    expect(second.generation).not.toBe(first.manifest.hermeticd.generation);
    for (const [name, entry] of Object.entries(first.manifest.hermeticd.files)) {
      expect(second.files[name]!.key).not.toBe(entry.key);
      const bytes = first.backend.objects.get(entry.key)!;
      expect(createHash("sha256").update(bytes).digest("hex")).toBe(entry.sha256);
    }
  });
});

/** The pinned Chrome for Testing build a browser agent runs (`BUILD_VERSIONS`). */
const CHROME_REF = "153.0.8010.12";

describe("seam: the agent config core renders is the one hermeticd applies", () => {
  /**
   * The *real* renderer, not a hand-built stand-in. A literal here would be a
   * fifth copy of the shape and would drift the same way everything else in this
   * file drifted; what matters is that the document `agents.create` actually
   * uploads is one hermeticd accepts whole.
   */
  const rendered = renderAgentConfig({
    name: "atlas",
    size: "small",
    provider: "anthropic",
    secrets_mode: "none",
    hermes_version: "0.21.1",
    hermes_ref: "v2026.8.31",
    chrome_ref: CHROME_REF,
    region: "us-east-1",
    tailnet: "tail0.ts.net",
    hermes: { model: "claude-sonnet-5" },
  } as unknown as RenderInput);

  test("every field survives the round trip to the box", () => {
    const read = parseManifest(overTheWire(rendered.manifest));
    expect(read).toEqual(rendered.manifest);
  });

  /**
   * A rendered document with a browser, secrets and Hermes settings exercises
   * every optional branch of the shape; empty arrays where the schema allows
   * them would make the deep-equal above pass on a manifest that says nothing.
   */
  test("the document is not vacuously small", () => {
    const read = parseManifest(overTheWire(rendered.manifest));
    expect(read.files.length).toBeGreaterThan(3);
    expect(read.units.length).toBeGreaterThan(0);
    expect(read.tailscale_serve.routes.length).toBeGreaterThan(0);
  });

  /**
   * `restart_units` is the newest field on a rendered file and the one with the
   * quietest failure: a box that dropped it would apply the file and never
   * restart the unit that reads it, so the config is on disk and not in effect.
   */
  /**
   * The rule that keeps a release honest: whatever this checkout's renderer asks
   * of a box, this checkout's hermeticd must be able to do. A commit that starts
   * requiring `gateway-unit` and forgets to implement it would ship a config no
   * box can apply — the failure is then not a bug on either side, but a gap
   * between them, which is the kind this file exists to catch.
   */
  test("hermeticd implements every capability the renderer asks for", () => {
    const asked = requiredCapabilities(rendered.manifest);
    expect(asked.length).toBeGreaterThan(0);
    const unimplemented = asked.filter((c) => !HERMETICD_CAPABILITIES.has(c));
    expect(unimplemented).toEqual([]);
    // …and the document actually carries them, rather than deriving them twice.
    expect([...(rendered.manifest.requires ?? [])].sort()).toEqual([...asked].sort());
  });

  test("the Bedrock selector references a root-owned, credential-free AWS config", () => {
    const { manifest } = renderAgentConfig({
      name: "atlas",
      size: "small",
      provider: "bedrock",
      secrets_mode: "none",
      hermes_version: "0.23.1",
      hermes_ref: "v0.23.1",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
    } as RenderInput);
    const read = parseManifest(overTheWire(manifest));
    expect(read.requires).toContain("bedrock-profile");
    const config = read.files.find((f) => f.path === "/etc/hermes/instance-profile")!;
    expect(ownershipOf(config)).toEqual({ owner: "root", group: "root" });
    expect(config.mode).toBe("0644");
    expect(config.content).toBe("[profile hermetic-instance]\nregion = us-east-1\n");
  });

  /**
   * B10: a row pinned to Hermes 0.22 or later asks for the install path that
   * stops, backs up and swaps safely, and this checkout's hermeticd claims it;
   * a row still on 0.21 asks nothing new, so an older box keeps applying it.
   */
  test("a 0.22+ pin asks for hermes-0.22-install, and hermeticd advertises it", () => {
    expect(requiredCapabilities(rendered.manifest)).not.toContain("hermes-0.22-install");
    for (const hermes_version of ["0.22.0", "0.23.1", "1.0.6"]) {
      const next = renderAgentConfig({
        name: "atlas",
        size: "small",
        provider: "anthropic",
        secrets_mode: "none",
        hermes_version,
        hermes_ref: `v${hermes_version}`,
        chrome_ref: CHROME_REF,
        region: "us-east-1",
        tailnet: "tail0.ts.net",
        hermes: { model: "claude-sonnet-5" },
      } as unknown as RenderInput);
      expect([...(next.manifest.requires ?? [])]).toContain("hermes-0.22-install");
      expect(parseManifest(overTheWire(next.manifest)).requires).toContain("hermes-0.22-install");
      expect(next.manifest.requires?.includes("hermes-private-launch")).toBe(
        hermes_version === "1.0.6",
      );
    }
    expect(HERMETICD_CAPABILITIES.has("hermes-0.22-install")).toBe(true);
  });

  /**
   * I7, the laptop half: a row still on 0.21.5, rendered by this build, names
   * 0.21.5's own date tag rather than this build's ref, asks nothing of the
   * 0.22 install path, and crosses the wire to a box that reads it as such —
   * the tag names no SemVer version, so the box's ref/version cross-check has
   * nothing to refuse. Its units are byte for byte what a direct render of the
   * same pin and ref produces.
   */
  test("a 0.21.5 row renders its own ref, and the box reads it as 0.21.5", () => {
    const row = {
      name: "atlas",
      status: "ready",
      size: "small",
      provider: "anthropic",
      secrets_mode: "none",
      hermes_version: "0.21.5",
      hermes: { model: "claude-sonnet-5" },
      resources: { ssm_paths: [] },
    } as unknown as Agent;
    const old = renderAgentRow(row, "us-east-1", "tail0.ts.net");
    expect([old.manifest.hermes_version, old.manifest.hermes_ref]).toEqual(["0.21.5", "v2026.9.24"]);
    expect(old.manifest.requires ?? []).not.toContain("hermes-0.22-install");
    const parsed = parseManifest(overTheWire(old.manifest));
    expect([parsed.hermes_version, parsed.hermes_ref]).toEqual(["0.21.5", "v2026.9.24"]);
    expect(hermesTagVersion(parsed.hermes_ref)).toBeNull();
    const direct = renderAgentConfig({
      name: "atlas",
      size: "small",
      provider: "anthropic",
      secrets_mode: "none",
      hermes_version: "0.21.5",
      hermes_ref: "v2026.9.24",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
      hermes: { model: "claude-sonnet-5" },
    } as unknown as RenderInput);
    const units = (m: typeof old.manifest) => m.files.filter((f) => f.path.startsWith("/etc/systemd/"));
    expect(units(old.manifest)).toEqual(units(direct.manifest));
  });

  /**
   * Every capability hermeticd claims must be one core has a name for. A box
   * advertising a capability the vocabulary does not contain can never be asked
   * for it, which makes the claim a lie an operator could rely on.
   */
  test("hermeticd claims no capability core has never heard of", () => {
    const known = new Set(AGENT_CAPABILITY_LIST);
    expect([...HERMETICD_CAPABILITIES].filter((c) => !known.has(c))).toEqual([]);
  });

  /**
   * The approvals mode is the one Hermes setting the manifest carries, and it is
   * there purely so `verify-hermes` has an expectation to check (`hermes-check.ts`).
   * A box that read it back as `undefined` would skip the check silently — the
   * agent's approvals gate could then sit anywhere and nothing would say so.
   */
  test("the approvals mode core states survives the round trip", () => {
    const read = parseManifest(overTheWire(rendered.manifest));
    expect(read.approvals_mode).toBe(rendered.manifest.approvals_mode);
    // And it is stated, not merely equal by both ends being absent.
    expect(read.approvals_mode).toBe("off");
  });

  test("a rendered file keeps the units it says it feeds", () => {
    const read = parseManifest(overTheWire(rendered.manifest));
    const withUnits = read.files.filter((f) => (f.restart_units?.length ?? 0) > 0);
    expect(withUnits.length).toBeGreaterThan(0);
    for (const file of withUnits) {
      const source = rendered.manifest.files.find((f) => f.path === file.path);
      expect({ path: file.path, units: file.restart_units }).toEqual({
        path: file.path,
        units: source?.restart_units,
      });
    }
  });
});

/**
 * §8.3's newest seam, and the one with the quietest failure mode.
 *
 * A provider profile's key is snapshotted into an instance slot named for the
 * profile and the revision it was bound at (`provider-key-<profile_id>-r<N>`),
 * and the *only* thing that
 * tells the box to read that slot rather than the fixed `provider-key` it has
 * always read is one optional field on the rendered manifest. If core emitted a
 * spelling hermeticd's slot guard rejected, or hermeticd fell back to the old
 * slot without saying so, a rotated key would land in SSM, every laptop-side
 * reading would report it as applied, and the box would go on serving with the
 * previous credential — successfully, which is what makes it quiet.
 *
 * So both ends are asserted from one place: the string core writes, the string
 * hermeticd resolves, the slot names hermeticd will accept at all, and the
 * capability that stops an older box being handed a document it would
 * misinterpret.
 */
describe("seam: the provider-key slot core names is the one hermeticd reads", () => {
  /** Two real-shaped profile ids, both at revision 1 — the collision that was. */
  const PROFILE_A = "ant00001";
  const PROFILE_B = "rtr00002";

  const render = (provider_key_ref?: string) =>
    renderAgentConfig({
      name: "atlas",
      size: "small",
      provider: "anthropic",
      secrets_mode: "none",
      hermes_version: "0.21.1",
      hermes_ref: "v2026.8.31",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
      ...(provider_key_ref === undefined ? {} : { provider_key_ref }),
    } as unknown as RenderInput);

  const legacy = render(undefined);

  test("a revision slot survives the wire, and the box resolves the same string", () => {
    const rendered = render(providerKeySlot(PROFILE_A, 3));
    expect(rendered.manifest.provider_key_ref).toBe("provider-key-ant00001-r3");

    const read = parseManifest(overTheWire(rendered.manifest));
    expect(read.provider_key_ref).toBe("provider-key-ant00001-r3");
    // The box's own resolution, not the field: this is the string that becomes
    // an SSM path, and hermeticd's slot guard has to admit it.
    expect(providerKeyRefOf(read)).toBe("provider-key-ant00001-r3");
    expect(isKnownSlot(providerKeyRefOf(read))).toBe(true);
  });

  /**
   * A document naming any other slot asks for the capability, and this
   * checkout's hermeticd claims it — the release rule the whole capability
   * vocabulary exists for, applied to the field that needs it most.
   */
  test("a revision slot asks for the capability, and hermeticd advertises it", () => {
    const rendered = render(providerKeySlot(PROFILE_A, 2));
    expect(requiredCapabilities(rendered.manifest)).toContain("provider-key-ref");
    expect([...(rendered.manifest.requires ?? [])]).toContain("provider-key-ref");
    expect(HERMETICD_CAPABILITIES.has("provider-key-ref")).toBe(true);
    expect(AGENT_CAPABILITY_LIST).toContain("provider-key-ref");
  });

  /**
   * The rendered units no longer load `/run/hermetic/secrets.env`, so the key
   * reaches Hermes only through the managed `.env` block. Every document asks
   * for that — the legacy slot included — and this checkout's hermeticd claims
   * it, so an older box refuses rather than starting Hermes keyless.
   */
  test("every document asks for managed-env, and hermeticd advertises it", () => {
    for (const doc of [render(providerKeySlot(PROFILE_A, 2)), legacy]) {
      expect([...(doc.manifest.requires ?? [])]).toContain("managed-env");
      expect(
        doc.files.some((f) => f.content.includes("EnvironmentFile=/run/hermetic/secrets.env")),
      ).toBe(false);
    }
    expect(HERMETICD_CAPABILITIES.has("managed-env")).toBe(true);
  });

  /**
   * Absent means `provider-key`, on both ends. Every manifest written before
   * profiles says nothing, and every box that has not been re-applied since
   * still holds one — so "says nothing" has to mean the old slot rather than no
   * slot, or a legacy agent's key would stop being materialised.
   */
  test("absent means `provider-key` at both ends, and asks for nothing", () => {
    expect(legacy.manifest.provider_key_ref).toBeUndefined();
    const read = parseManifest(overTheWire(legacy.manifest));
    expect(providerKeyRefOf(read)).toBe(DEFAULT_PROVIDER_KEY_SLOT);
    expect(isKnownSlot(DEFAULT_PROVIDER_KEY_SLOT)).toBe(true);
    // An older box, which has never heard of the field, is asked for nothing.
    expect(requiredCapabilities(legacy.manifest)).not.toContain("provider-key-ref");
  });

  /**
   * The decision the field's doc comment records: it is **omitted** when it is
   * the slot every hermeticd already reads. Emitting `provider-key` on every
   * document would have re-hashed every agent config in every fleet on the day
   * it landed, reporting fleet-wide drift for a statement rather than a change.
   */
  test("stating the legacy slot explicitly renders the same document, hash included", () => {
    const explicit = render(DEFAULT_PROVIDER_KEY_SLOT);
    expect(explicit.manifest.provider_key_ref).toBeUndefined();
    expect(explicit.manifest.config_hash).toBe(legacy.manifest.config_hash);
  });

  /**
   * And the other half of that decision: the field *is* in `config_hash`, which
   * is what makes a key rotation something a rollout can carry. A rotation
   * changes nothing else about the document, so a hash that did not move would
   * be a change no converge could deliver.
   */
  test("moving the slot moves the hash, which is how a rotation reaches a box", () => {
    const r2 = render(providerKeySlot(PROFILE_A, 2)).manifest.config_hash;
    const r3 = render(providerKeySlot(PROFILE_A, 3)).manifest.config_hash;
    expect(r2).not.toBe(legacy.manifest.config_hash);
    expect(r3).not.toBe(r2);
  });

  /**
   * The profile is in the slot name, not only the revision — the seam's other
   * collision, and the one a revision-only name got wrong. Every profile's
   * revisions start at 1, so two profiles at r1 would otherwise name one slot:
   * an agent bound to A r1 and staged onto B r1 would have its staged key
   * written into the slot its running configuration reads, which is the single
   * thing the snapshot scheme exists to prevent. Two slots, two hashes.
   */
  test("two profiles at the same revision are two slots, and two documents", () => {
    expect(providerKeySlot(PROFILE_A, 1)).not.toBe(providerKeySlot(PROFILE_B, 1));
    expect(isKnownSlot(providerKeySlot(PROFILE_B, 1))).toBe(true);
    expect(render(providerKeySlot(PROFILE_A, 1)).manifest.config_hash).not.toBe(
      render(providerKeySlot(PROFILE_B, 1)).manifest.config_hash,
    );
  });

  /**
   * A manifest is a document, not an authorisation. The string becomes an SSM
   * path on the box, so anything that is not a provider-key slot is refused by
   * both ends rather than trusted — core declines to emit it, hermeticd's
   * resolver falls back, and its slot guard says no.
   */
  test("a value that is not a provider-key slot is trusted by neither end", () => {
    const hostile = "../../../hermetic/fxtr0001/secrets/profile-ant00001";
    expect(render(hostile).manifest.provider_key_ref).toBeUndefined();
    expect(providerKeyRefOf({ provider_key_ref: hostile })).toBe(DEFAULT_PROVIDER_KEY_SLOT);
    expect(isKnownSlot(hostile)).toBe(false);
    // A revision is a positive integer: `r0` and `r01` are not slots either.
    expect(isKnownSlot(`provider-key-${PROFILE_A}-r0`)).toBe(false);
    expect(isKnownSlot(`provider-key-${PROFILE_A}-r01`)).toBe(false);
    // And the profile id is the 8 characters `ProfileId` mints, not anything:
    // the revision-only spelling this slot used to have is not a slot at all.
    expect(isKnownSlot("provider-key-r1")).toBe(false);
    expect(isKnownSlot("provider-key-../../fleet-r1")).toBe(false);
  });

  /**
   * The base slot is one string, not two. hermeticd's fixed list and core's
   * constant have to agree, or `hermeticd stage secret --slot provider-key`
   * would name a slot no manifest ever points at.
   */
  test("the legacy slot hermeticd stages by hand is the one core falls back to", () => {
    expect([...SECRET_SLOTS]).toContain(DEFAULT_PROVIDER_KEY_SLOT);
    for (const slot of SECRET_SLOTS) expect(isKnownSlot(slot)).toBe(true);
  });
});

/**
 * The external memory provider, from both ends. Core renders the provider into
 * the managed config and, for a service provider, its server's unit and the
 * manifest's `memory` block: the pin hermeticd installs, and the variable(s)
 * it copies the agent's provider key under into `MEMORY_LLM_ENV_PATH`. A drift
 * in any of those strings is a Hermes that has `memory.provider` set and no
 * server behind it — the provider reports itself unavailable and the agent
 * quietly runs on built-in memory, which is the failure nobody would notice.
 */
describe("seam: the memory provider core names is the one hermeticd configures", () => {
  const render = (memory?: RenderInput["memory"]) =>
    renderAgentConfig({
      name: "atlas",
      size: "small",
      provider: "anthropic",
      secrets_mode: "none",
      hermes_version: "0.21.1",
      hermes_ref: "v2026.8.31",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
      ...(memory === undefined ? {} : { memory }),
    } as RenderInput);

  const none = render();

  test("a service provider's pin, model and key variable survive the wire", () => {
    const rendered = render({ provider: "hindsight" });
    const read = parseManifest(overTheWire(rendered.manifest));
    expect(read.memory).toEqual({
      provider: "hindsight",
      pin: MEMORY_SERVICES.hindsight.pin,
      llm: { vendor: "anthropic", model: "claude-sonnet-5", key_env: ["HINDSIGHT_API_LLM_API_KEY"] },
    });
    // The unit the box enables, under the one name for every service provider,
    // loading the file the box writes the key into.
    expect(read.units).toContain(MEMORY_SERVICE_UNIT);
    const unit = read.files.find((f) => f.path === `/etc/systemd/system/${MEMORY_SERVICE_UNIT}`)!;
    expect(unit.content).toInclude(`EnvironmentFile=${MEMORY_LLM_ENV_PATH}\n`);
    // The client side hermeticd preinstalls into Hermes's venv, from the table both ends import.
    expect(MEMORY_PROVIDERS[read.memory!.provider].pip).toEqual(["hindsight-client==0.10.3"]);
    // And what Hermes itself will be told, in the file hermetic manages.
    const managed = read.files.find((f) => f.path === HERMES_MANAGED_CONFIG)!;
    expect(managed.content).toInclude(`memory:\n  provider: "hindsight"\n`);
    // Names, never values: no secret reaches the document.
    expect(JSON.stringify(read)).not.toMatch(/FIXTURE|sk-ant-/);
  });

  test("an in-process provider survives the wire with no pin and no model", () => {
    const read = parseManifest(overTheWire(render({ provider: "holographic" }).manifest));
    expect(read.memory).toEqual({ provider: "holographic" });
    expect(read.units).not.toContain(MEMORY_SERVICE_UNIT);
  });

  /**
   * Any provider asks for `memory-provider`; a service provider also asks for
   * `memory-service`; and this checkout's hermeticd claims both — a laptop
   * rendering a requirement its own box does not implement is the gap this
   * test exists to name.
   */
  test("a provider asks for its capabilities, and hermeticd advertises them", () => {
    const holo = render({ provider: "holographic" });
    expect(requiredCapabilities(holo.manifest)).toContain(MEMORY_PROVIDER_CAPABILITY);
    expect(requiredCapabilities(holo.manifest)).not.toContain(MEMORY_SERVICE_CAPABILITY);
    for (const provider of ["hindsight", "openviking", "prism"] as const) {
      const rendered = render({ provider });
      for (const cap of [MEMORY_PROVIDER_CAPABILITY, MEMORY_SERVICE_CAPABILITY] as const) {
        expect(requiredCapabilities(rendered.manifest)).toContain(cap);
        expect([...(rendered.manifest.requires ?? [])]).toContain(cap);
      }
    }
    expect(AGENT_CAPABILITY_LIST).toContain(MEMORY_PROVIDER_CAPABILITY);
    expect(AGENT_CAPABILITY_LIST).toContain(MEMORY_SERVICE_CAPABILITY);
    expect(HERMETICD_CAPABILITIES.has(MEMORY_PROVIDER_CAPABILITY)).toBe(true);
    expect(HERMETICD_CAPABILITIES.has(MEMORY_SERVICE_CAPABILITY)).toBe(true);
  });

  /**
   * A manifest rendered under f5ad900 named a hosted provider and a key slot,
   * and may still sit on a box's root volume when the new hermeticd boots. The
   * box reads it as no provider — the boot oneshot keeps writing the managed
   * `.env` block, and the next converge replaces the bundle — rather than
   * refusing a document whose only unknown is a name it no longer serves. A
   * known provider with a wrong pin or key variable is still refused.
   */
  test("a manifest naming a removed provider reads as none; a known one is strict", () => {
    const rendered = render({ provider: "holographic" });
    const legacy = { ...rendered.manifest, memory: { provider: "supermemory", key_ref: "memory-key" } };
    expect(parseManifest(overTheWire(legacy)).memory).toBeUndefined();
    const hindsight = render({ provider: "hindsight" }).manifest;
    const forgedKey = {
      ...hindsight,
      memory: { ...hindsight.memory, llm: { ...hindsight.memory?.llm, key_env: ["PATH"] } },
    };
    expect(() => parseManifest(overTheWire(forgedKey))).toThrow();
  });

  /**
   * What each side does with a service provider's server settings, read from
   * the manifest as the box reads it. openviking's `ov.conf` is a root-owned
   * file the server reads as group `hermes`, under `/etc/hermetic` and not on
   * the data volume; the unit's `--config` must name that same path. Both
   * plugins find their server through `Environment=` on the Hermes units (the
   * dashboard's unit and the gateway drop-in), because nothing hermetic
   * renders may land under the `hermes` home.
   */
  const hermesUnits = (read: ReturnType<typeof parseManifest>) =>
    [`/etc/systemd/system/${HERMES_DASHBOARD_UNIT}`, HERMES_GATEWAY_DROPIN].map((path) => {
      const file = read.files.find((f) => f.path === path);
      expect(file).toBeDefined();
      return file!.content;
    });

  test("openviking's conf is root:hermes 0640 where the unit's --config names it", () => {
    const read = parseManifest(overTheWire(render({ provider: "openviking" }).manifest));
    const conf = read.files.find((f) => f.path === openvikingConfPath)!;
    expect(conf).toBeDefined();
    expect(openvikingConfPath).toBe("/etc/hermetic/memory/ov.conf");
    expect(ownershipOf(conf)).toEqual({ owner: "root", group: "hermes" });
    expect(conf.mode).toBe("0640");
    expect(conf.restart_units).toContain(MEMORY_SERVICE_UNIT);
    const unit = read.files.find((f) => f.path === `/etc/systemd/system/${MEMORY_SERVICE_UNIT}`)!;
    const execStart = unit.content.split("\n").find((l) => l.startsWith("ExecStart="))!;
    expect(execStart.endsWith(` --config ${openvikingConfPath}`)).toBe(true);
    const endpoint = `Environment=OPENVIKING_ENDPOINT=http://127.0.0.1:${String(MEMORY_SERVICES.openviking.port)}\n`;
    for (const content of hermesUnits(read)) {
      expect(content).toInclude(endpoint);
      expect(content).not.toInclude("HINDSIGHT_");
    }
  });

  test("hindsight is configured by environment on the Hermes units, with no config file", () => {
    const read = parseManifest(overTheWire(render({ provider: "hindsight" }).manifest));
    expect(read.requires).toContain("hindsight-recall");
    expect(none.manifest.requires).not.toContain("hindsight-recall");
    const port = String(MEMORY_SERVICES.hindsight.port);
    for (const content of hermesUnits(read)) {
      for (const line of [
        "Environment=HINDSIGHT_MODE=local_external",
        `Environment=HINDSIGHT_API_URL=http://127.0.0.1:${port}`,
        "Environment=HINDSIGHT_BANK_ID=hermes",
        "Environment=HERMETIC_HINDSIGHT_RECALL_TYPES=observation,world,experience",
        "Environment=HINDSIGHT_BUDGET=mid",
        "Environment=HINDSIGHT_TIMEOUT=120",
      ]) {
        expect(content).toInclude(line + "\n");
      }
      expect(content).not.toInclude("OPENVIKING_");
    }
    expect(read.files.filter((f) => /\/hindsight\/config\.json$/.test(f.path))).toEqual([]);
  });

  /**
   * prism: the server listens where the `prme` plugin hermeticd ships is told
   * to look (`PRME_API_URL`), the box installs the pin the laptop names, and
   * Hermes loads the plugin by its Hermes name — `prme`, not hermetic's `prism`.
   */
  test("prism's server, its plugin's URL, its pin and Hermes's name for it agree", () => {
    const read = parseManifest(overTheWire(render({ provider: "prism" }).manifest));
    const unit = read.files.find((f) => f.path === `/etc/systemd/system/${MEMORY_SERVICE_UNIT}`)!;
    expect(unit.content).toInclude(` -m prme.api --host 127.0.0.1 --port ${String(PRISM_PORT)}\n`);
    expect(MEMORY_SERVICES.prism.port).toBe(PRISM_PORT);
    // The server reads the caches and the model hermeticd's install warms (`ensurePrismCaches`).
    for (const line of [
      `Environment=PRME_EMBEDDING_MODEL_NAME=${PRISM_EMBEDDING_MODEL}`,
      `Environment=FASTEMBED_CACHE_PATH=${PRISM_FASTEMBED_DIR}`,
      `Environment=TIKTOKEN_CACHE_DIR=${PRISM_TIKTOKEN_DIR}`,
    ]) {
      expect(unit.content).toInclude(`${line}\n`);
    }
    expect(unit.content).not.toInclude("ExecStartPre=");
    for (const content of hermesUnits(read)) {
      expect(content).toInclude(`Environment=PRME_API_URL=http://127.0.0.1:${String(PRISM_PORT)}\n`);
    }
    expect(read.memory).toEqual({ provider: "prism", pin: MEMORY_SERVICES.prism.pin });
    expect(read.files.find((f) => f.path === HERMES_MANAGED_CONFIG)!.content).toInclude(
      'memory:\n  provider: "prme"\n',
    );
    expect(hermesMemoryProviderName("prism")).toBe("prme");
    expect(requiredCapabilities(read)).toContain(MEMORY_PRISM_CAPABILITY);
    expect(AGENT_CAPABILITY_LIST).toContain(MEMORY_PRISM_CAPABILITY);
    expect(HERMETICD_CAPABILITIES.has(MEMORY_PRISM_CAPABILITY)).toBe(true);
  });

  /**
   * The secrets oneshot is the boot sync: it writes the managed block into
   * every Hermes `.env` and recreates `/run/hermetic/memory-llm.env`, which
   * `hermetic-memory.service` names in an unconditional `EnvironmentFile=`.
   * Both happen only for the bare `secrets materialise` verb, so the unit must
   * pass hermeticd's own argv parser exactly that, with no `--out`/`--mode`.
   */
  test("the secrets unit runs hermeticd's bare `secrets materialise`", () => {
    const read = parseManifest(overTheWire(render({ provider: "hindsight" }).manifest));
    const unit = read.files.find((f) => f.path === "/etc/systemd/system/hermetic-secrets.service");
    expect(unit).toBeDefined();
    const exec = /^ExecStart=(\S+)\s+(.*)$/m.exec(unit!.content);
    expect(exec?.[1]).toBe("/usr/local/bin/hermeticd");
    const argv = parseArgv(exec![2]!.split(/\s+/));
    expect(argv).toEqual({ command: "secrets", sub: "materialise", flags: {}, rest: [] });
    expect(unit!.content).toInclude("RequiresMountsFor=/data\n");
  });

  /**
   * Root's files phase writes and chowns what is rendered, and the `hermes`
   * account controls every directory entry under its home: a rendered file
   * there is one the account could swap for a symlink.
   */
  test("no service provider renders a file under the hermes home", () => {
    for (const provider of ["hindsight", "openviking", "prism"] as const) {
      const read = parseManifest(overTheWire(render({ provider }).manifest));
      const under = read.files.filter((f) => f.path.startsWith(HERMES_ACCOUNT_HOME));
      expect(under.map((f) => f.path)).toEqual([]);
    }
  });

  test("none renders nothing and asks for nothing, so old documents hash the same", () => {
    expect(none.manifest.memory).toBeUndefined();
    expect(parseManifest(overTheWire(none.manifest)).memory).toBeUndefined();
    expect(requiredCapabilities(none.manifest)).not.toContain(MEMORY_PROVIDER_CAPABILITY);
    expect(render(undefined).manifest.config_hash).toBe(none.manifest.config_hash);
    expect(render({ provider: "holographic" }).manifest.config_hash).not.toBe(
      none.manifest.config_hash,
    );
  });
});

/**
 * honcho: three units, a settings file and the plugin's client configuration,
 * all rendered on the laptop and read on the box — by systemd, by the server
 * hermeticd builds from source into `memoryServiceDir("honcho")`, and by the
 * Hermes plugin through the link hermeticd makes. Each file is read here as
 * the box reads the manifest.
 */
describe("seam: honcho's units and files are the ones hermeticd installs and links", () => {
  const read = parseManifest(
    overTheWire(
      renderAgentConfig({
        name: "atlas",
        size: "small",
        provider: "openrouter",
        secrets_mode: "none",
        hermes_version: "0.21.1",
        hermes_ref: "v2026.8.31",
        chrome_ref: CHROME_REF,
        region: "us-east-1",
        tailnet: "tail0.ts.net",
        memory: { provider: "honcho" },
      } as RenderInput).manifest,
    ),
  );
  const file = (path: string) => {
    const f = read.files.find((x) => x.path === path);
    expect(f).toBeDefined();
    return f!;
  };
  const unit = (name: string) => file(`/etc/systemd/system/${name}`).content;
  const line = (content: string, key: string) =>
    content
      .split("\n")
      .find((l) => l.startsWith(`${key}=`))
      ?.slice(key.length + 1);
  const env = () =>
    Object.fromEntries(
      file(honchoEnvPath)
        .content.split("\n")
        .filter((l) => l !== "" && !l.startsWith("#"))
        .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
    ) as Record<string, string>;

  test("the manifest's block and units survive the wire, every unit one hermeticd removes by name", () => {
    expect(read.memory).toEqual({
      provider: "honcho",
      pin: MEMORY_SERVICES.honcho.pin,
      llm: { vendor: "openrouter", model: read.memory!.llm!.model, key_env: ["LLM_OPENAI_API_KEY"] },
    });
    for (const name of [MEMORY_DB_UNIT, MEMORY_SERVICE_UNIT, MEMORY_WORKER_UNIT]) {
      expect(read.units).toContain(name);
      expect(MEMORY_SERVICE_UNITS as readonly string[]).toContain(name);
      expect(unit(name)).toInclude("RequiresMountsFor=/data\n");
    }
    // The client side hermeticd preinstalls into Hermes's venv.
    expect(MEMORY_PROVIDERS.honcho.pip).toEqual(["honcho-ai==2.2.0"]);
    expect(file(HERMES_MANAGED_CONFIG).content).toInclude('memory:\n  provider: "honcho"\n');
  });

  test("the database's socket is the one the server connects to, and the cluster is hermeticd's", () => {
    const exec = line(unit(MEMORY_DB_UNIT), "ExecStart")!;
    expect(exec).toStartWith(`${HONCHO_PG_BIN}/postgres -D ${honchoPgDataDir} `);
    const socketDir = /-c unix_socket_directories=(\S+)/.exec(exec)![1];
    expect(socketDir).toBe(HONCHO_DB_SOCKET_DIR);
    // systemd creates `/run/<RuntimeDirectory>` for the account, 0700.
    expect(`/run/${line(unit(MEMORY_DB_UNIT), "RuntimeDirectory")!}`).toBe(HONCHO_DB_SOCKET_DIR);
    expect(line(unit(MEMORY_DB_UNIT), "RuntimeDirectoryMode")).toBe("0700");
    expect(line(unit(MEMORY_DB_UNIT), "User")).toBe("hermes");
    // libpq's `host=` is the socket directory; the database is the one hermeticd creates.
    // No host, no port, no password: `user@/database?host=<socket dir>`.
    const uri = /^postgresql\+psycopg:\/\/([^@:/]+)@\/([^?]+)\?host=(\S+)$/.exec(
      env()["DB_CONNECTION_URI"]!,
    );
    expect(uri).not.toBeNull();
    expect({ user: uri![1], database: uri![2], host: uri![3] }).toEqual({
      user: "hermes",
      database: HONCHO_DB_NAME,
      host: socketDir!,
    });
  });

  test("the API and the worker run from the venv and the checkout hermeticd builds", () => {
    const venv = `${memoryServiceDir("honcho")}/venv/bin/`;
    for (const name of [MEMORY_SERVICE_UNIT, MEMORY_WORKER_UNIT]) {
      const content = unit(name);
      expect(line(content, "WorkingDirectory")).toBe(honchoSrcDir);
      expect(line(content, "ExecStart")!).toStartWith(venv);
      expect(content).toInclude(
        `EnvironmentFile=${honchoEnvPath}\nEnvironmentFile=${MEMORY_LLM_ENV_PATH}\n`,
      );
    }
    expect(line(unit(MEMORY_SERVICE_UNIT), "ExecStartPre")!).toStartWith(venv);
    expect(line(unit(MEMORY_SERVICE_UNIT), "ExecStart")).toInclude(
      `--host 127.0.0.1 --port ${String(MEMORY_SERVICES.honcho.port)} `,
    );
    // The tiktoken cache hermeticd pre-warms is the one the server reads.
    expect(env()["TIKTOKEN_CACHE_DIR"]).toBe(honchoTiktokenDir);
  });

  test("honcho.env is root:hermes 0640 and restarts the API and the worker", () => {
    const f = file(honchoEnvPath);
    expect(ownershipOf(f)).toEqual({ owner: "root", group: "hermes" });
    expect(f.mode).toBe("0640");
    expect([...(f.restart_units ?? [])].sort()).toEqual(
      [MEMORY_SERVICE_UNIT, MEMORY_WORKER_UNIT].sort(),
    );
    expect(f.content).not.toMatch(/API_KEY=|FIXTURE|sk-or-/);
  });

  test("honcho.json is where the plugin's link points, and names the server Hermes is told", () => {
    const f = file(honchoClientConfPath);
    expect(ownershipOf(f)).toEqual({ owner: "root", group: "hermes" });
    expect(f.mode).toBe("0640");
    // The plugin reads `$HERMES_HOME/honcho.json` first; hermeticd links that name here.
    expect(HONCHO_PLUGIN_CONFIG_LINK).toBe(`${HERMES_HOME}/honcho.json`);
    expect(honchoClientConfPath.startsWith(HERMES_ACCOUNT_HOME)).toBe(false);
    const conf = JSON.parse(f.content) as { baseUrl: string; aiPeer: string };
    expect(conf.baseUrl).toBe(`http://127.0.0.1:${String(MEMORY_SERVICES.honcho.port)}`);
    expect(conf.aiPeer).toBe("atlas");
    for (const path of [`/etc/systemd/system/${HERMES_DASHBOARD_UNIT}`, HERMES_GATEWAY_DROPIN]) {
      expect(file(path).content).toInclude(`Environment=HONCHO_BASE_URL=${conf.baseUrl}\n`);
    }
    expect([...(f.restart_units ?? [])].sort()).toEqual(
      [HERMES_DASHBOARD_UNIT, HERMES_GATEWAY_UNIT].sort(),
    );
    expect(read.files.filter((x) => x.path.startsWith(HERMES_ACCOUNT_HOME))).toEqual([]);
  });

  /** The gap this names: a laptop asking for something its own box does not claim. */
  test("a honcho manifest asks for memory-honcho, and hermeticd advertises it", () => {
    expect(requiredCapabilities(read)).toContain(MEMORY_HONCHO_CAPABILITY);
    expect([...(read.requires ?? [])]).toContain(MEMORY_HONCHO_CAPABILITY);
    expect(AGENT_CAPABILITY_LIST).toContain(MEMORY_HONCHO_CAPABILITY);
    expect(HERMETICD_CAPABILITIES.has(MEMORY_HONCHO_CAPABILITY)).toBe(true);
  });

  /**
   * openviking's remote embedder names its key by a `${VAR}` the server
   * expands from its own environment — so the variable has to be one the box
   * materialises into that environment for this manifest.
   */
  /**
   * Each embedding mode reads its own store (`OPENVIKING_DATA_DIRS`), so the
   * one `ov.conf` names has to be a directory hermeticd made, as the account,
   * before the server starts — the unit never creates anything. Asked of
   * hermeticd's real install step, on the manifest as the box reads it.
   */
  test("openviking's store for each embedding mode is a directory hermeticd creates", async () => {
    const workspaces = new Set<string>();
    for (const [provider, remote] of [
      ["openrouter", true],
      ["bedrock", false],
    ] as const) {
      const ov = parseManifest(
        overTheWire(
          renderAgentConfig({
            name: "atlas",
            size: "small",
            provider,
            secrets_mode: "none",
            hermes_version: "0.21.1",
            hermes_ref: "v2026.8.31",
            chrome_ref: CHROME_REF,
            region: "us-east-1",
            tailnet: "tail0.ts.net",
            memory: { provider: "openviking" },
          } as RenderInput).manifest,
        ),
      );
      const conf = JSON.parse(ov.files.find((f) => f.path === openvikingConfPath)!.content) as {
        storage: { workspace: string };
      };
      const workspace = conf.storage.workspace;
      expect(workspace).toBe(openvikingDataDir(remote));
      expect(workspace).toBe(
        `${memoryServiceDir("openviking")}/${OPENVIKING_DATA_DIRS[remote ? "remote" : "local"]}`,
      );
      workspaces.add(workspace);

      const host = new MemoryBox();
      const model = MEMORY_SERVICES.openviking.model!;
      host.curlBodies.set(model.url, blob(model.sha256, model.size));
      await ensureMemoryService({ host, manifest: ov, emit: collector().emit, dryRun: false });
      // Both stores, whichever mode this render is in: a later flip finds its own.
      for (const dir of [openvikingDataDir(true), openvikingDataDir(false)]) {
        expect({ dir, made: host.dirs.has(dir) }).toEqual({ dir, made: true });
      }
    }
    expect(workspaces.size).toBe(2);
  });

  test("openviking's embedding key reference is a variable the box materialises", () => {
    const ov = parseManifest(
      overTheWire(
        renderAgentConfig({
          name: "atlas",
          size: "small",
          provider: "openrouter",
          secrets_mode: "none",
          hermes_version: "0.21.1",
          hermes_ref: "v2026.8.31",
          chrome_ref: CHROME_REF,
          region: "us-east-1",
          tailnet: "tail0.ts.net",
          memory: { provider: "openviking" },
        } as RenderInput).manifest,
      ),
    );
    const conf = JSON.parse(ov.files.find((f) => f.path === openvikingConfPath)!.content) as {
      embedding: { dense: { api_key: string } };
    };
    const ref = /^\$\{([A-Z_]+)\}$/.exec(conf.embedding.dense.api_key)?.[1];
    expect(ref).toBeDefined();
    expect(ov.memory?.llm?.key_env).toContain(ref as never);
  });
});

/**
 * A memory provider changed in place reaches the box as a converge, and two
 * facts the units phase relies on for that are the renderer's.
 *
 * `apply` never re-runs an active `hermetic-secrets.service` (it has just
 * written both of its files itself) and restarts the oneshot's dependents
 * instead, from its own list (`SECRETS_DEPENDENTS`). A unit core renders with
 * `Requires=` on the oneshot and missing from that list would keep files the
 * apply had changed under it. And Hermes learns of a new provider only by
 * restarting, which it does because the managed `config.yaml` names the
 * provider and lists both Hermes units in `restart_units`.
 */
describe("seam: a memory switch restarts what reads the files it moves", () => {
  const render = (memory?: RenderInput["memory"]) =>
    parseManifest(
      overTheWire(
        renderAgentConfig({
          name: "atlas",
          size: "small",
          provider: "openai",
          secrets_mode: "none",
          hermes_version: "0.21.1",
          hermes_ref: "v2026.8.31",
          chrome_ref: CHROME_REF,
          region: "us-east-1",
          tailnet: "tail0.ts.net",
          ...(memory === undefined ? {} : { memory }),
        } as RenderInput).manifest,
      ),
    );
  const choices = [undefined, "holographic", "hindsight", "openviking", "honcho", "prism"] as const;
  const docs = choices.map((provider) => render(provider === undefined ? undefined : { provider }));

  test("the units that require the secrets oneshot are exactly the ones apply restarts in its place", () => {
    const requiring = new Set<string>();
    for (const read of docs) {
      expect(read.units[0]).toBe(SECRETS_UNIT);
      expect(read.files.some((f) => f.path === `/etc/systemd/system/${SECRETS_UNIT}`)).toBe(true);
      for (const f of read.files) {
        const m = /^\/etc\/systemd\/system\/([^/]+?\.service)(?:\.d\/[^/]+)?$/.exec(f.path);
        if (m && f.content.includes(`Requires=${SECRETS_UNIT}`)) requiring.add(m[1]!);
      }
    }
    expect([...requiring].sort()).toEqual([...SECRETS_DEPENDENTS].sort());
  });

  test("the memory units come before Hermes in the order apply restarts them", () => {
    for (const read of docs) {
      const memory = read.units.filter((u) => (MEMORY_SERVICE_UNITS as readonly string[]).includes(u));
      const hermes = read.units.indexOf(HERMES_DASHBOARD_UNIT);
      for (const unit of memory) expect(read.units.indexOf(unit)).toBeLessThan(hermes);
    }
  });

  test("every change of provider rewrites the managed config, which restarts both Hermes units", () => {
    const managed = (read: ReturnType<typeof parseManifest>) =>
      read.files.find((f) => f.path === HERMES_MANAGED_CONFIG)!;
    for (const [i, a] of docs.entries()) {
      expect(managed(a).restart_units).toEqual(
        expect.arrayContaining([HERMES_DASHBOARD_UNIT, HERMES_GATEWAY_UNIT]),
      );
      for (const [j, b] of docs.entries()) {
        if (i !== j) expect(managed(a).content).not.toBe(managed(b).content);
      }
    }
  });
});

/**
 * Every provider, through the same seam. The document one provider renders is
 * the one the box applies, and the rendered file's whole job is to name the
 * provider Hermes knows it by and the environment variable its key arrives in —
 * two strings that live in core's `PROVIDERS` and are read on the box by
 * `hermeticd`'s own copy of that table.
 *
 * One case per provider rather than one for `anthropic`, because the two ways
 * this can be wrong are per-provider: a declared endpoint where a built-in was
 * meant (the Nous trap), and a key variable hermeticd does not materialise.
 */
describe("seam: every provider renders a document the box can apply", () => {
  for (const provider of PROVIDERS_LIST) {
    const rendered = renderAgentConfig({
      name: "atlas",
      size: "small",
      provider,
      secrets_mode: "none",
      hermes_version: "0.21.1",
      hermes_ref: "v2026.8.31",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
    } as unknown as RenderInput);

    test(`${provider}: the manifest survives the round trip`, () => {
      expect(parseManifest(overTheWire(rendered.manifest))).toEqual(rendered.manifest);
    });

    test(`${provider}: hermeticd implements every capability the document asks for`, () => {
      const unimplemented = requiredCapabilities(rendered.manifest).filter(
        (c) => !HERMETICD_CAPABILITIES.has(c),
      );
      expect(unimplemented).toEqual([]);
    });

    test(`${provider}: the rendered config names the provider Hermes knows`, () => {
      const spec = PROVIDERS[provider];
      const yaml =
        rendered.manifest.files.find((f) => f.path === "/etc/hermes/config.yaml")?.content ?? "";
      expect(yaml).toContain(`provider: "${spec.hermes_provider}"`);
      // A declared endpoint only where the catalog says one is needed; every
      // other provider is a Hermes built-in and must not be shadowed by one.
      expect(yaml.includes("providers:")).toBe(spec.hermes_provider_entry);
      if (spec.hermes_provider_entry) {
        expect(yaml).toContain(`key_env: "${String(spec.env)}"`);
      }
    });

    /**
     * `PROVIDER_EXTRAS` in `apply.ts` is hermeticd's own per-provider table —
     * which pip extra the Hermes venv is installed with. A provider missing
     * from it is a box that installs the wrong venv, and a `role` provider
     * whose extra were null would install a Hermes that cannot reach Bedrock.
     */
    test(`${provider}: hermeticd knows which Hermes extra to install for it`, () => {
      expect(Object.keys(PROVIDER_EXTRAS)).toContain(provider);
      if (PROVIDERS[provider].auth === "role") {
        expect(PROVIDER_EXTRAS[provider]).not.toBeNull();
      }
    });
  }
});

/**
 * The two loopback ports are one contract with five spellings across two
 * packages: the dashboard binds one, nginx listens on the other and proxies to
 * the first, Serve is pointed at nginx, and hermeticd probes the dashboard. Each
 * pair only works when both halves agree, and until they were hoisted into
 * `schema/hermes.ts` nothing checked that they did — moving a port was a
 * cross-package edit with no test between the two sides.
 */
describe("seam: the ports the box listens on are one contract", () => {
  const rendered = renderAgentConfig({
    name: "atlas",
    size: "small",
    provider: "anthropic",
    secrets_mode: "none",
    hermes_version: "0.21.1",
    hermes_ref: "v2026.8.31",
    chrome_ref: CHROME_REF,
    region: "us-east-1",
    tailnet: "tail0.ts.net",
  } as unknown as RenderInput);

  const fileAt = (path: string) => rendered.manifest.files.find((f) => f.path === path)?.content ?? "";

  test("nginx proxies to the port the dashboard unit binds", () => {
    const unit = fileAt("/etc/systemd/system/hermes-dashboard.service");
    const nginx = fileAt("/etc/nginx/nginx.conf");
    expect(unit).toContain(`--port ${String(HERMES_DASHBOARD_PORT)}`);
    expect(nginx).toContain(`proxy_pass http://127.0.0.1:${String(HERMES_DASHBOARD_PORT)};`);
    // …and rewrites both headers to that same port, which is what keeps Hermes
    // in local mode rather than answering `Invalid Host header`.
    expect(nginx).toContain(`proxy_set_header Host 127.0.0.1:${String(HERMES_DASHBOARD_PORT)};`);
    expect(nginx).toContain(
      `proxy_set_header Origin http://127.0.0.1:${String(HERMES_DASHBOARD_PORT)};`,
    );
  });

  test("Serve is pointed at the port nginx listens on", () => {
    const nginx = fileAt("/etc/nginx/nginx.conf");
    expect(nginx).toContain(`listen 127.0.0.1:${String(HERMES_PROXY_PORT)};`);
    const root = rendered.manifest.tailscale_serve.routes.find((r) => r.path === "/");
    expect(root?.target).toBe(`http://127.0.0.1:${String(HERMES_PROXY_PORT)}`);
  });

  /**
   * The box's own health probe. It checks the dashboard directly rather than
   * through the proxy, so it must use the dashboard's port — a probe pointed at
   * nginx would report the proxy healthy and say nothing about Hermes.
   */
  test("hermeticd probes the dashboard on the port the dashboard binds", () => {
    expect(HERMES_HEALTH_URL).toBe(`http://127.0.0.1:${String(HERMES_DASHBOARD_PORT)}/api/health`);
  });

  test("the two ports are not the same port", () => {
    expect(HERMES_DASHBOARD_PORT).not.toBe(HERMES_PROXY_PORT);
  });
});

/**
 * The dashboard unit's name is written down in four places that have to agree:
 * core renders the file, hermeticd's manifest enables it, `06-verify.sh` waits
 * for it by name in a shell script no test executes, and the apply that
 * installs it removes the file hermetic used to render under the *old* name —
 * which it will only do when the content identifies that file as hermetic's.
 *
 * The removal is the half with teeth. A marker string that stopped matching
 * would turn "remove the superseded unit" into a silent no-op, and the failure
 * is a box quietly running two dashboards against one `$HERMES_HOME`, which is
 * exactly the state the removal exists to prevent.
 */
describe("seam: the dashboard unit is named once", () => {
  const rendered = renderAgentConfig({
    name: "atlas",
    size: "small",
    provider: "anthropic",
    secrets_mode: "none",
    hermes_version: "0.21.1",
    hermes_ref: "v2026.8.31",
    chrome_ref: CHROME_REF,
    region: "us-east-1",
    tailnet: "tail0.ts.net",
  } as unknown as RenderInput);

  test("core renders the unit at the name the manifest enables", () => {
    const path = `/etc/systemd/system/${HERMES_DASHBOARD_UNIT}`;
    expect(rendered.manifest.files.map((f) => f.path)).toContain(path);
    expect(rendered.manifest.units).toContain(HERMES_DASHBOARD_UNIT);
  });

  test("the rendered unit carries the marker hermeticd requires before removing one", () => {
    const unit = rendered.manifest.files.find(
      (f) => f.path === `/etc/systemd/system/${HERMES_DASHBOARD_UNIT}`,
    );
    expect(unit?.content).toContain(HERMETIC_RENDERED_MARKER);
  });

  test("the name hermeticd removes is not the name it installs", () => {
    expect(HERMES_LEGACY_DASHBOARD_UNIT).not.toBe(HERMES_DASHBOARD_UNIT);
    expect(rendered.manifest.units).not.toContain(HERMES_LEGACY_DASHBOARD_UNIT);
  });

  /**
   * `06-verify.sh` is shell: it is shellchecked and never executed by the
   * suite, so the unit names in it are only as correct as this assertion.
   */
  test("the last stage waits on the units the manifest names", () => {
    const verify = readFileSync(join(ROOT, "packages/agentd/stages/06-verify.sh"), "utf8");
    const waited = /for unit in ([^;]+); do/.exec(verify)?.[1]?.trim().split(/\s+/) ?? [];
    expect(waited).toEqual([HERMES_DASHBOARD_UNIT, HERMES_GATEWAY_UNIT]);
  });
});

describe("seam: the stage environment the runner sets is the one the stages read", () => {
  const STAGES_DIR = join(ROOT, "packages/agentd/stages");

  const DEPS = {
    name: "atlas",
    hostname: "k7m2x9qa-atlas",
    region: "us-east-1",
    bucket: "hermetic-k7m2x9qa-123456789012-us-east-1",
    paramPrefix: "/hermes/k7m2x9qa/atlas/",
  } as unknown as StagesDeps;

  /** Every `HERMETIC_*` a shipped stage actually reads. */
  function referenced(): Set<string> {
    const names = new Set<string>();
    for (const file of readdirSync(STAGES_DIR).filter((f) => f.endsWith(".sh"))) {
      const body = readFileSync(join(STAGES_DIR, file), "utf8");
      for (const m of body.matchAll(/HERMETIC_[A-Z0-9_]+/g)) names.add(m[0]);
    }
    return names;
  }

  /**
   * The direction that bites: a stage reading a variable the runner does not
   * set gets the empty string under `set -u`… or worse, a silent fallback. This
   * is how `01-tailscale.sh` would have failed loudly rather than quietly if
   * `HERMETIC_HOSTNAME` had never been passed at all — instead of falling back
   * to `$HERMETIC_NAME`, which is exactly what it is written to do.
   */
  test("every HERMETIC_* a stage reads is one the runner sets", () => {
    const provided = new Set(Object.keys(stageEnv(DEPS, "01-tailscale")));
    // `HERMETICD` is the binary path, also part of the contract.
    provided.add("HERMETICD");
    const missing = [...referenced()].filter((name) => !provided.has(name)).sort();
    expect(missing).toEqual([]);
  });

  test("the runner's own contract is not vacuous", () => {
    const env = stageEnv(DEPS, "01-tailscale");
    expect(env["HERMETIC_HOSTNAME"]).toBe("k7m2x9qa-atlas");
    expect(env["HERMETIC_NAME"]).toBe("atlas");
    expect(referenced().size).toBeGreaterThan(3);
  });

  /**
   * And the fallback itself, which is what a pre-v3 box depends on: no hostname
   * means the agent name, not an empty string that would name a node "".
   */
  test("a box with no hostname is named for its agent", () => {
    const { hostname: _omitted, ...older } = DEPS as unknown as Record<string, unknown>;
    const env = stageEnv(older as unknown as StagesDeps, "01-tailscale");
    expect(env["HERMETIC_HOSTNAME"]).toBe("atlas");
  });
});

/**
 * The heartbeat's attribute names against the row they are written to.
 *
 * This is the seam the file exists for, in its purest form: `packages/agentd`
 * names DynamoDB attributes as bare strings in an `UpdateExpression`, and
 * `packages/core` describes the same row as a Zod schema. Nothing connects the
 * two at compile time, and a mismatch is silent in the worst way — the update
 * succeeds, a brand-new attribute appears on the item, the schema keeps parsing
 * because the real field is merely absent, and that field stops moving forever.
 *
 * No package may import both sides, so the check lives here.
 */
describe("the heartbeat writes attributes the agent row declares", () => {
  const rowKeys = new Set(Object.keys(Agent.shape));

  test("every attribute the heartbeat sets is a field of Agent", () => {
    const unknown = Object.entries(HEARTBEAT_ATTRIBUTES)
      .filter(([, attribute]) => !rowKeys.has(attribute))
      .map(([placeholder, attribute]) => `${placeholder} → ${attribute}`)
      .sort();
    expect(unknown).toEqual([]);
  });

  test("the two fields the box alone writes are both on the row", () => {
    // Named explicitly rather than left to the sweep above: these are the only
    // two facts the fleet has that a box reports about *itself* rather than
    // being told, and each one exists because the laptop-written field beside it
    // could not answer the question (`applied_config_hash` vs `config_hash`,
    // `running_hermeticd_sha256` vs `hermeticd_version`).
    expect(rowKeys.has("applied_config_hash")).toBe(true);
    expect(rowKeys.has("running_hermeticd_sha256")).toBe(true);
  });

  test("the table is not vacuous", () => {
    expect(Object.keys(HEARTBEAT_ATTRIBUTES).length).toBeGreaterThan(5);
    for (const placeholder of Object.keys(HEARTBEAT_ATTRIBUTES)) {
      expect(placeholder.startsWith("#")).toBe(true);
    }
  });
});

/**
 * The browser stack: what the laptop renders is what the box watches.
 *
 * Two files spell the same unit name. `render-browser.ts` names
 * `hermetic-browser@<name>.service` (and its four supporting units) when it
 * builds a `browser: true` agent's manifest; `browser-health.ts`'s `browserUnit`
 * spells the same name by hand, because agentd may import only
 * `@hermetic/core/schema` and the render layer is off limits to it. Nothing
 * type-checks the two spellings against each other, and a drift would not fail
 * loudly — `GET /healthz` would just ask systemd about a unit that was never
 * installed and report the browser down forever. The CDP port, the env file's
 * `CDP_PORT` and the Serve route's target are the same shape of seam: one
 * number chosen once by `browserIdentities`, written in three places, read
 * apart.
 */
describe("seam: the browser stack: what the laptop renders is what the box watches", () => {
  const rendered = renderAgentConfig({
    name: "atlas",
    size: "small",
    provider: "anthropic",
    secrets_mode: "none",
    hermes_version: "0.21.1",
    hermes_ref: "v2026.8.31",
    chrome_ref: CHROME_REF,
    region: "us-east-1",
    tailnet: "tail0.ts.net",
  } as unknown as RenderInput);

  const manifest = rendered.manifest;
  const identities = manifest.browsers ?? [];

  const fileAt = (path: string) => manifest.files.find((f) => f.path === path)?.content ?? "";

  test("the manifest actually carries a browser identity", () => {
    expect(identities.length).toBeGreaterThan(0);
  });

  test("every identity's unit is the one hermeticd's browserUnit names", () => {
    for (const identity of identities) {
      expect(manifest.units).toContain(browserUnit(identity.name));
      // …and it is exactly one of the five units the render layer installs for
      // that identity, in the order the box brings them up.
      expect(browserUnitsFor(identity)).toContain(browserUnit(identity.name));
    }
  });

  test("the Chrome unit's ExecStart names the path agentd's unzip verifies", () => {
    const unit = fileAt("/etc/systemd/system/hermetic-browser@.service");
    const path = chromeBinaryPath(manifest.chrome_ref ?? "");
    expect(manifest.chrome_ref).toBeDefined();
    expect(unit).toContain(`ExecStart=${path} `);
  });

  test("each identity's env file carries the CDP port the box's healthz probe dials", () => {
    for (const identity of identities) {
      const env = fileAt(browserEnvPath(identity.name));
      expect(env).toContain(`CDP_PORT=${String(identity.cdp_port)}`);
      // The port the env file names is the same port `cdpVersionUrl` dials —
      // read out of the identity, never out of the rendered text, which is the
      // side agentd never sees.
      expect(cdpVersionUrl(identity)).toBe(
        `http://127.0.0.1:${String(identity.cdp_port)}/json/version`,
      );

      const unit = fileAt("/etc/systemd/system/hermetic-browser@.service");
      expect(unit).toContain("--remote-debugging-port=${CDP_PORT}");
    }
  });

  test("the novnc redirect's path= is the default identity's serve path, minus its leading slash", () => {
    const index = fileAt(`${NOVNC_WEB_ROOT}/index.html`);
    const identity = identities.find((b) => b.name === "default");
    expect(identity).toBeDefined();
    const wsPath = `${identity?.serve_path.replace(/^\//, "")}/websockify`;
    expect(index).toContain(`path=${wsPath}`);
  });

  /**
   * The `.env` line the laptop seeds is the one `verify-hermes` accepts. The
   * render spells it from the first identity's port, the box's `cdp_override`
   * check compares against the same identity — and a drift between the two is
   * every browser agent failing its boot on a line hermetic itself wrote.
   */
  test("the BROWSER_CDP_URL line the render seeds passes the box's cdp_override check", async () => {
    const command = manifest.commands.find((c) => c.includes("BROWSER_CDP_URL")) ?? "";
    const line = /echo "(BROWSER_CDP_URL=[^"]+)"/.exec(command)?.[1];
    expect(line).toBe(`BROWSER_CDP_URL=http://127.0.0.1:${String(identities[0]?.cdp_port)}`);
    // The command's own guard must recognise the line it appends, or every
    // apply would append another copy.
    const guard = /grep -qsE '([^']+)'/.exec(command)?.[1] ?? "";
    expect(new RegExp(guard.replaceAll("[[:space:]]", "\\s")).test(line ?? "")).toBe(true);

    const host = new FakeHost();
    host.seed(HERMES_USER_ENV, `${line}\n`, "0600");
    const checks = await checkHermes(host, parseManifest(manifest));
    const override = checks.find((c) => c.name === "cdp_override");
    expect(override?.ok).toBe(true);
    expect(override?.advisory).toBeUndefined();
  });

  test("the Serve route for the identity's path targets its own websockify port", () => {
    for (const identity of identities) {
      const route = manifest.tailscale_serve.routes.find((r) => r.path === identity.serve_path);
      expect(route?.target).toBe(`http://127.0.0.1:${String(identity.ws_port)}`);
    }
  });
});

describe("seam: the hermetic-files plugin the config enables is the one hermeticd installs", () => {
  test("managed plugins.enabled, the install directory and plugin.yaml's name agree", async () => {
    const { HERMES_FILES_PLUGIN } = await import("../packages/core/src/render/render-hermes.ts");
    const { HERMES_PLUGIN_DIR, HERMES_PLUGIN_FILES, HERMES_PLUGIN_NAME } = await import(
      "../packages/agentd/src/apply/plugins.ts"
    );
    expect(HERMES_PLUGIN_NAME).toBe(HERMES_FILES_PLUGIN);
    expect(HERMES_PLUGIN_DIR.endsWith(`/plugins/${HERMES_FILES_PLUGIN}`)).toBe(true);
    const manifest = HERMES_PLUGIN_FILES.find((f) => f.name === "plugin.yaml")?.content ?? "";
    expect(manifest).toMatch(new RegExp(`^name: ${HERMES_FILES_PLUGIN}$`, "m"));
    const rendered = renderAgentConfig({
      name: "atlas",
      size: "small",
      provider: "anthropic",
      secrets_mode: "none",
      hermes_version: "0.21.1",
      hermes_ref: "v2026.8.31",
      chrome_ref: CHROME_REF,
      region: "us-east-1",
      tailnet: "tail0.ts.net",
      hermes: {},
    } as unknown as RenderInput);
    const managed = rendered.files.find((f) => f.path === "/etc/hermes/config.yaml");
    expect(managed?.content).toContain(`plugins:\n  enabled:\n    - "${HERMES_FILES_PLUGIN}"\n`);
  });
});

/**
 * §8.1's live key push, both halves: the fence core names is the one hermeticd
 * writes and reads back, and `POST /secrets/sync` answers in the shape core's
 * client parses.
 */
describe("the managed .env block and its sync route", () => {
  test("hermeticd fences the block with core's constants and reads its own fence back", () => {
    const outside = "# the agent's own line\nMY_TOKEN=abc\n";
    const spliced = spliceManagedBlock(outside, ["AI_GATEWAY_API_KEY=FIXTURE"]);
    const lines = spliced.split("\n");
    expect(lines).toContain(MANAGED_ENV_BEGIN);
    expect(lines).toContain(MANAGED_ENV_END);
    expect(lines.indexOf(MANAGED_ENV_BEGIN)).toBeLessThan(lines.indexOf(MANAGED_ENV_END));
    expect(managedBlockOf(spliced)).toEqual(["AI_GATEWAY_API_KEY=FIXTURE"]);
    expect(spliced).toInclude("MY_TOKEN=abc");
  });

  test("POST /secrets/sync is served at the path core calls, and parses as SecretsSyncResult", async () => {
    let calls = 0;
    const handler = makeRpcHandler({
      host: new FakeHost(),
      name: "atlas",
      hermeticdVersion: HERMETIC_VERSION,
      configHash: async () => null,
      whois: async (ip) => (ip === OPERATOR_IP ? MEMBER : null),
      secretsSync: async () => {
        calls += 1;
        return { changed: true, bots: ["scout"] };
      },
    });
    const seen: string[] = [];
    const rpc = new HermeticdRpc(seedFixtureFleet(new MemoryBackend()).store.agents, {
      fetch: async (url, init) => {
        seen.push(`${init?.method} ${new URL(String(url)).pathname}`);
        return await handler(new Request(String(url), init), OPERATOR_IP);
      },
    });
    const result = await rpc.secretsSync("atlas");
    expect(seen).toEqual([`POST ${RPC_PATHS.secretsSync}`]);
    expect(calls).toBe(1);
    expect(SecretsSyncResult.parse(result)).toEqual({ changed: true, bots: ["scout"] });
  });
});

/** `agent pause`'s halt: the route hermeticd serves is the one core calls, in the shape core parses. */
describe("the power halt route", () => {
  test("POST /power/halt is served at the path core calls, and parses as PowerHaltResult", async () => {
    const host = new FakeHost();
    // The fake's `is-active` always says active; a real box answers 3 once stopped.
    host.when(/systemctl is-active/, { code: 3 });
    const handler = makeRpcHandler({
      host,
      name: "atlas",
      hermeticdVersion: HERMETIC_VERSION,
      configHash: async () => null,
      whois: async (ip) => (ip === OPERATOR_IP ? MEMBER : null),
      powerHalt: () => haltHermes(host),
    });
    const seen: string[] = [];
    const rpc = new HermeticdRpc(seedFixtureFleet(new MemoryBackend()).store.agents, {
      fetch: async (url, init) => {
        seen.push(`${init?.method} ${new URL(String(url)).pathname}`);
        return await handler(new Request(String(url), init), OPERATOR_IP);
      },
    });
    const result = await rpc.powerHalt("atlas");
    expect(seen).toEqual([`POST ${RPC_PATHS.powerHalt}`]);
    expect(host.stopped.sort()).toEqual([HERMES_DASHBOARD_UNIT, HERMES_GATEWAY_UNIT].sort());
    expect(PowerHaltResult.parse(result)).toEqual({
      halted: [HERMES_GATEWAY_UNIT, HERMES_DASHBOARD_UNIT],
    });
  });
});

/**
 * §6.5's failure report: hermeticd writes `apply_failure` on its own row when a
 * converge fails, and `upgrade --now` reads it to decide whether to put the
 * previous Hermes pin back. The box names the attribute and the code; core
 * names the shape and which codes mean "the checkout was never touched".
 */
describe("seam: the converge failure the box reports is the one upgrade reads", () => {
  const request: ApplyRequest = {
    id: "cafef00d-abc",
    config_hash: "cafef00d",
    issued_at: "2026-11-15T00:00:00.000Z",
    issued_by: "operator",
  };

  async function reported(error: Error): Promise<UpdateCommand> {
    const ddb = new RecordingSink();
    const aws = makeAws({
      ddb,
      ssm: new RecordingSink(),
      s3: new RecordingSink(),
      agentsTable: TEST_AGENTS_TABLE,
      eventsTable: TEST_EVENTS_TABLE,
      now: () => new Date("2026-11-15T00:01:00.000Z"),
    });
    const gate = makeRequestGate<ApplyRequest>();
    gate.onRequest(request);
    const control = new AbortController();
    // The wiring `convergeLoop` (daemon.ts) gives the loop.
    const running = runConvergeLoop({
      host: new BoxHost(),
      gate,
      signal: control.signal,
      run: () => Promise.reject(error),
      record: async () => {},
      reportFailure: async (failed, code) => {
        await aws.reportApplyFailure("atlas", {
          request_id: failed.id,
          config_hash: failed.config_hash,
          code,
        });
      },
      log: () => {},
    });
    await Promise.resolve();
    control.abort();
    await running;
    const [write] = ddb.commandCalls(UpdateCommand);
    if (write === undefined) throw new Error("the box wrote no failure report");
    return write;
  }

  test("the attribute is a field of the row, and its value parses as ApplyFailure", async () => {
    const write = await reported(new AgentdError("HERMES_BACKUP_FAILED", "copy did not validate"));
    const names = write.input.ExpressionAttributeNames ?? {};
    const attribute = names["#af"];
    expect(attribute).toBe("apply_failure");
    expect(Object.keys(Agent.shape)).toContain(attribute ?? "");
    const value = ApplyFailure.parse(write.input.ExpressionAttributeValues?.[":af"]);
    expect(value).toEqual({
      request_id: request.id,
      config_hash: request.config_hash,
      code: "HERMES_BACKUP_FAILED",
      at: "2026-11-15T00:01:00.000Z",
    });
    expect(HERMES_OLD_VERSION_RUNNING).toContain(value.code);
  });

  test("a swap aborted before its checkout moved reads as the old version still running", async () => {
    const write = await reported(new AgentdError("HERMES_SWAP_ABORTED", "pre-fetch failed"));
    const value = ApplyFailure.parse(write.input.ExpressionAttributeValues?.[":af"]);
    expect(value.code).toBe("HERMES_SWAP_ABORTED");
    expect(HERMES_OLD_VERSION_RUNNING).toContain(value.code);
  });

  test("an error that is not hermeticd's reads as INTERNAL, which keeps the new pin", async () => {
    const write = await reported(new Error("socket hang up"));
    const value = ApplyFailure.parse(write.input.ExpressionAttributeValues?.[":af"]);
    expect(value.code).toBe("INTERNAL");
    expect(HERMES_OLD_VERSION_RUNNING).not.toContain(value.code);
  });

  test("every Hermes failure code upgrade reads is one hermeticd can raise", () => {
    const errors = readFileSync(join(import.meta.dir, "../packages/agentd/src/errors.ts"), "utf8");
    const missing = [
      ...HERMES_OLD_VERSION_RUNNING,
      HERMES_ROLLBACK_FAILED,
      HERMES_RESTORE_FAILED,
    ].filter((code) => !errors.includes(`| "${code}"`));
    expect(missing).toEqual([]);
  });
});
