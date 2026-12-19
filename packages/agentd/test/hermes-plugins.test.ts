import { expect, test } from "bun:test";
import { checkHermesPlugins } from "../src/apply/hermes-plugins.ts";
import { FakeHost } from "./fake-host.ts";
import { makeManifest } from "./fixtures.ts";

test("held versions do not import the 1.x migration API", async () => {
  const host = new FakeHost();
  await checkHermesPlugins(host, makeManifest({ hermes_version: "0.23.1" }));
  expect(host.commands).toEqual([]);
});

test("a memory loader refusal names the installed plugin without leaking its output", async () => {
  const host = new FakeHost();
  host.when(/bin\/python -I -B - /, { code: 60, stderr: "FIXTURE_PRIVATE" });
  const m = makeManifest({ hermes_version: "1.0.0", memory: { provider: "prism" } });
  await expect(checkHermesPlugins(host, m)).rejects.toMatchObject({
    code: "HERMES_MISCONFIGURED",
    message:
      "Hermes could not load the prme memory plugin. Check its dependencies and plugins.disabled",
    detail: { code: 60 },
  });
  expect(host.commands[0]).toStartWith("runuser -u hermes -- env -i ");
  expect(host.commands[0]).toContain(" prme ");
});

test("a timeout is not misreported as a missing integration", async () => {
  const host = new FakeHost();
  host.when(/bin\/python -I -B - /, { code: 124, stdout: "FIXTURE_PRIVATE" });
  await expect(
    checkHermesPlugins(host, makeManifest({ hermes_version: "1.0.6" })),
  ).rejects.toMatchObject({
    code: "HERMES_MISCONFIGURED",
    message: "Hermes plugin preflight failed (exit 124)",
  });
});

test("a changed migration API is distinguishable from a plugin that failed to load", async () => {
  const host = new FakeHost();
  host.when(/bin\/python -I -B - /, { code: 61 });
  await expect(checkHermesPlugins(host, makeManifest({ hermes_version: "1.0.6" }))).rejects.toThrow(
    "Hermes 1.0.6 lacks the plugin migration API",
  );
});
