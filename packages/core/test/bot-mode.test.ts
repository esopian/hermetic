import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openHermetic } from "../src/open.ts";
import { createCanonicalSessions } from "../src/render/hermes-canonical.ts";
import { createMovedBotChats } from "../src/chat/hermes/hermes-chat-moved.ts";
import { createBotMode } from "../src/chat/bot-mode.ts";
import { fixtureHermesChat } from "../src/chat/chat.ts";
import type { HermesChatClient } from "../src/chat/hermes/hermes-chat.ts";
import { MemoryInstanceListeningStore } from "../src/chat/instance-listening.ts";
import { FIXTURE_CONFIG, MemoryBackend, seedFixtureFleet } from "../src/backend/memory.ts";
import { FIXTURE_LEGACY_GATEWAY } from "../src/backend/fixture/fixture-bot-mode.ts";
import type { StackInfo } from "../src/backend/types.ts";
import { HermeticError } from "../src/errors.ts";
import { RoomCreateInput, RoomRenameInput, RoomSendInput } from "../src/schema/bot-mode.ts";
const botModeBackend = seedFixtureFleet(new MemoryBackend());
const botModeAgents = await botModeBackend.store.agents.scan();
const seededFleet = await botModeBackend.store.fleet.get();
if (seededFleet === null) throw new Error("the fixture seed writes a fleet item");
/** Narrowed once, because `ChatDeps.guardFleet` promises a fleet and not a maybe. */
const botModeFleet = seededFleet;
const homes: string[] = [];
afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), "hermetic-bot-mode-"));
  homes.push(home);
  const h = await openHermetic({ fixture: true, home });
  await h.chat.listen({ instance: "atlas", listening: true });
  await h.chat.listen({ instance: "corvid", listening: true });
  return h;
}
const box = { instance: "atlas", baseUrl: "https://fixture.invalid" };
function canonicalHarness(
  request: (method: string, params: Record<string, unknown>) => Promise<unknown>,
  read: (session: string, bot: string) => Promise<unknown> = async () => {
    throw new HermeticError("NOT_FOUND", "the double holds no session rows");
  },
  /** The dashboard's REST writes; by default a v0.21.5 box (no snapshot route, any PATCH answered). */
  rest: {
    snapshot?: (session: string, bot: string) => Promise<unknown>;
    patch?: (body: Record<string, unknown>) => Promise<unknown>;
    /** `GET /api/sessions` (the dashboard's paged session list); by default an empty one. */
    list?: (query: URLSearchParams) => unknown;
  } = {},
) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const patches: { session: string; body: Record<string, unknown> }[] = [];
  const reads: { session: string; bot: string }[] = [];
  const snapshots: { session: string; bot: string }[] = [];
  const lists: URLSearchParams[] = [];
  const service = createCanonicalSessions({
    moved: createMovedBotChats({
      get: async (_box, path) => {
        const query = new URL(path, "https://fixture.invalid").searchParams;
        lists.push(query);
        return rest.list ? rest.list(query) : { sessions: [] };
      },
    }),
    now: () => "2026-09-18T00:00:00Z",
    patch: async (_box, session, body) => {
      patches.push({ session, body });
      return rest.patch ? rest.patch(body) : { ok: true, archived: true };
    },
    snapshot: async (_box, session, bot) => {
      snapshots.push({ session, bot });
      if (rest.snapshot) return rest.snapshot(session, bot);
      throw new HermeticError("NOT_FOUND", "atlas: dashboard GET failed (HTTP 404)");
    },
    read: async (_box, session, bot) => {
      reads.push({ session, bot });
      return read(session, bot);
    },
    connect: async () => ({
      request: async (method, params) => {
        calls.push({ method, params });
        return request(method, params);
      },
      close() {},
    }),
  });
  return { service, calls, patches, reads, snapshots, lists };
}
describe("canonical identity", () => {
  test("reads exact title and follows compression without warming or creating", async () => {
    const h = canonicalHarness(async () => ({
      sessions: [
        { id: "root", resolved_id: "tip", title: "Bot Chat" },
        { id: "routine", title: "Newest job" },
      ],
    }));
    expect(await h.service.conversation(box, "research")).toEqual({
      instance: "atlas",
      bot: "research",
      root_session: "root",
      session: "tip",
      kind: "canonical",
      created: false,
    });
    expect(h.calls).toEqual([
      {
        method: "session.list",
        params: { profile: "research", title: "Bot Chat", include_hidden: true, limit: 100 },
      },
    ]);
  });
  test("empty passive read never creates a conversation", async () => {
    const h = canonicalHarness(async () => ({ sessions: [] }));
    expect(await h.service.conversation(box, "default")).toBeNull();
    // The title lookup, then the dashboard's list for a moved-aside Bot Chat: both reads.
    expect(h.calls.map((c) => c.method)).toEqual(["session.list"]);
    expect(h.lists).toHaveLength(1);
  });
  test("scope failure never retries without the profile", async () => {
    const h = canonicalHarness(async () => {
      throw new HermeticError("FORBIDDEN", "Scoped read refused");
    });
    await expect(h.service.conversation(box, "private")).rejects.toThrow("Scoped read refused");
    expect(h.calls).toHaveLength(1);
  });
  test("concurrent first opens persist one title before returning", async () => {
    let stored = false;
    const h = canonicalHarness(async (method) => {
      if (method === "profiles.list")
        return {
          bot_mode_protocol: true,
          profiles: [{ name: "default", ui_meta: { "hermes-bots": { version: 1 } } }],
        };
      if (method === "session.list")
        return { sessions: stored ? [{ id: "root", title: "Bot Chat" }] : [] };
      if (method === "session.create") return { session_id: "runtime", stored_session_id: "root" };
      if (method === "session.title") {
        stored = true;
        return { title: "Bot Chat" };
      }
      throw new Error(method);
    });
    const result = await Promise.all([
      h.service.conversation(box, "default", { create: true }),
      h.service.conversation(box, "default", { create: true }),
    ]);
    expect(result[0]?.session).toBe("root");
    expect(result[1]?.session).toBe("root");
    expect(h.calls.filter((c) => c.method === "session.create")).toHaveLength(1);
    expect(h.calls.find((c) => c.method === "session.create")?.params).toMatchObject({
      title: "Bot Chat",
      source: "hermetic",
    });
    expect(h.calls.at(-1)?.method).toBe("session.title");
  });
  test("a new separate session and a compaction are stamped source: hermetic", async () => {
    const h = canonicalHarness(async (method) => {
      if (method === "session.create") return { session_id: "runtime", stored_session_id: "stored" };
      if (method === "session.title") return { title: "Chat" };
      if (method === "session.list") return { sessions: [{ id: "root", title: "Bot Chat" }] };
      if (method === "session.resume") return { session_id: "runtime" };
      if (method === "session.compress") return { status: "compressed" };
      throw new Error(method);
    });
    await h.service.conversation(box, "default", { new_session: true });
    await h.service.compact(box, "default");
    expect(h.calls.find((c) => c.method === "session.create")?.params).toMatchObject({
      source: "hermetic",
    });
    expect(h.calls.find((c) => c.method === "session.resume")?.params).toMatchObject({
      session_id: "root",
      source: "hermetic",
    });
  });
  test("a compressed row is canonical by its root title, as the session list reads it", async () => {
    // `mapSessions` classifies `kind: "canonical"` from `root_title ?? title`;
    // this lookup has to agree or a row is canonical in one read and absent
    // from the other.
    const h = canonicalHarness(async () => ({
      sessions: [{ id: "root", resolved_id: "tip", root_title: "Bot Chat", title: "x" }],
    }));
    const found = await h.service.conversation(box, "research");
    expect(found?.root_session).toBe("root");
    expect(found?.kind).toBe("canonical");
  });
  test("rejects another profile's canonical row", async () => {
    // Upstream's title summary omits `profile` at this pin; the guard is for
    // the shapes that carry it, which `mapSessions` filters on too.
    const h = canonicalHarness(async () => ({
      sessions: [{ id: "wrong", title: "Bot Chat", profile: "private" }],
    }));
    await expect(h.service.conversation(box, "default")).rejects.toThrow("another profile");
  });
  test("archiving Bot Chat sends no title, which upstream refuses on a hidden canonical row", async () => {
    // A user title write on a hidden "Bot Chat" row raises upstream, and the
    // PATCH applies `title` before the flags, so a rename would 400 the whole
    // archive. The next Bot Chat's title write retires the archived name itself.
    const h = canonicalHarness(async (method) => {
      if (method === "session.list")
        return { sessions: [{ id: "root", resolved_id: "tip", title: "Bot Chat" }] };
      throw new Error(method);
    });
    expect((await h.service.archive(box, "default", "tip")).session).toBe("root");
    expect(h.patches).toEqual([
      { session: "root", body: { profile: "default", archived: true, hidden: true } },
    ]);
  });
  describe("archive mutation identity (Hermes v0.22.3+)", () => {
    const listed = async (method: string) => {
      if (method === "session.list")
        return { sessions: [{ id: "root", resolved_id: "tip", title: "Bot Chat" }] };
      throw new Error(method);
    };
    const conflict = (detail: string) =>
      new HermeticError("CONFLICT", `atlas: dashboard PATCH failed (HTTP 409): ${detail}`);
    /** v0.23.1's `_mutate_session_request`: no identity is refused, a stale revision conflicts. */
    const fencedPatch = (revision: () => number) => async (body: Record<string, unknown>) => {
      if (body.request_id === undefined && body.expected_revision === undefined)
        throw conflict("client_upgrade_required: this app is out of sync");
      if (body.expected_revision !== revision()) throw conflict("revision_conflict");
      return { ok: true, session_id: "root", revision: revision() + 1, archived: true, hidden: true };
    };

    test("a new box gets the snapshot's revision and a request id, and confirms", async () => {
      const h = canonicalHarness(listed, undefined, {
        snapshot: async (session) => ({ session_id: session, exists: true, runtime_revision: 7 }),
        patch: fencedPatch(() => 7),
      });
      expect((await h.service.archive(box, "default", "tip")).archived).toBe(true);
      expect(h.snapshots).toEqual([{ session: "root", bot: "default" }]);
      expect(h.patches).toHaveLength(1);
      const body = h.patches[0]?.body ?? {};
      expect(body).toMatchObject({
        profile: "default",
        archived: true,
        hidden: true,
        expected_revision: 7,
      });
      expect(typeof body.request_id).toBe("string");
      expect(String(body.request_id)).not.toBe("");
    });

    test("the fenced box refuses the plain body, so the identity is what makes it pass", async () => {
      const h = canonicalHarness(listed, undefined, { patch: fencedPatch(() => 7) });
      await expect(h.service.archive(box, "default", "tip")).rejects.toThrow("client_upgrade_required");
    });

    test("an old box without the snapshot route gets today's body", async () => {
      const refusals = [
        new HermeticError("NOT_FOUND", "atlas: dashboard GET failed (HTTP 404)"),
        new HermeticError("CHAT_PROTOCOL", "atlas: dashboard GET failed (HTTP 405)"),
        // An SPA catch-all answering the unknown path with its HTML page.
        new SyntaxError("Failed to parse JSON"),
      ];
      for (const missing of refusals) {
        const h = canonicalHarness(listed, undefined, {
          snapshot: async () => {
            throw missing;
          },
          patch: async () => ({ ok: true, archived: true, hidden: true }),
        });
        expect((await h.service.archive(box, "default", "tip")).archived).toBe(true);
        expect(h.patches).toEqual([
          { session: "root", body: { profile: "default", archived: true, hidden: true } },
        ]);
      }
    });

    test("a revision conflict reads the snapshot again and retries once", async () => {
      let revision = 3;
      const h = canonicalHarness(listed, undefined, {
        snapshot: async () => {
          const seen = revision;
          revision = 4; // a write lands between the first snapshot and its PATCH
          return { runtime_revision: seen };
        },
        patch: fencedPatch(() => revision),
      });
      expect((await h.service.archive(box, "default", "tip")).archived).toBe(true);
      expect(h.patches.map((p) => p.body.expected_revision)).toEqual([3, 4]);
      expect(h.patches[0]?.body.request_id).not.toBe(h.patches[1]?.body.request_id);
    });

    test("a second conflict is not retried again, and other refusals are not retried", async () => {
      const always = canonicalHarness(listed, undefined, {
        snapshot: async () => ({ runtime_revision: 1 }),
        patch: async () => {
          throw conflict("revision_conflict");
        },
      });
      await expect(always.service.archive(box, "default", "tip")).rejects.toThrow("revision_conflict");
      expect(always.patches).toHaveLength(2);
      const busy = canonicalHarness(listed, undefined, {
        snapshot: async () => ({ runtime_revision: 1 }),
        patch: async () => {
          throw conflict("session_busy");
        },
      });
      await expect(busy.service.archive(box, "default", "tip")).rejects.toThrow("session_busy");
      expect(busy.patches).toHaveLength(1);
    });

    test("a snapshot refused for any other reason fails the archive without a PATCH", async () => {
      const h = canonicalHarness(listed, undefined, {
        snapshot: async () => {
          throw new HermeticError("FORBIDDEN", "atlas: dashboard GET failed (HTTP 403)");
        },
      });
      await expect(h.service.archive(box, "default", "tip")).rejects.toThrow("HTTP 403");
      expect(h.patches).toHaveLength(0);
    });
  });
  /** A gateway whose title lookup lists no Bot Chat and whose title write is refused with `refusal`. */
  const heldTitle = (refusal: string, read?: (session: string) => Promise<unknown>) =>
    canonicalHarness(async (method) => {
      if (method === "profiles.list")
        return {
          bot_mode_protocol: true,
          profiles: [{ name: "default", ui_meta: { "hermes-bots": {} } }],
        };
      if (method === "session.list") return { sessions: [] };
      if (method === "session.create") return { session_id: "runtime", stored_session_id: "stored" };
      if (method === "session.title") throw new Error(refusal);
      throw new Error(method);
    }, read);
  const conflictOf = async (h: ReturnType<typeof heldTitle>) => {
    const failed = await h.service.conversation(box, "default", { create: true }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(failed).toBeInstanceOf(HermeticError);
    expect((failed as HermeticError).code).toBe("CONFLICT");
    expect((failed as HermeticError).message).not.toContain("retry");
    return (failed as HermeticError).message;
  };
  test("a title held by an archived session says so, on a gateway that keeps its title", async () => {
    // Before Hermes v2026.9.21 an archived Bot Chat keeps its title, and the
    // title lookup drops archived rows: every new Bot Chat collides with it.
    // Upstream's refusal names the holder, whose row says it is archived.
    const h = heldTitle("Title 'Bot Chat' is already in use by session 20260901_old.1", async () => ({
      id: "20260901_old.1",
      archived: 1,
      hidden: 1,
    }));
    const message = await conflictOf(h);
    expect(h.reads).toEqual([{ session: "20260901_old.1", bot: "default" }]);
    expect(message).toContain("held by archived session 20260901_old.1");
    expect(message).toContain("Unarchive it in Hermes");
    expect(message).toContain("--session 20260901_old.1");
    expect(message).toContain("upgrade the gateway to Hermes v2026.9.21 or later");
    expect(message).not.toContain("If it is archived");
  });
  test("an archived holder that is not hidden keeps its title on any gateway, so no upgrade is offered", async () => {
    // Upstream releases the title only when the holder is archived and hidden
    // (`hermes_state_titles.py:108-117` at v2026.9.24).
    const h = heldTitle("Title 'Bot Chat' is already in use by session s-3", async () => ({
      id: "s-3",
      archived: 1,
      hidden: 0,
    }));
    const message = await conflictOf(h);
    expect(message).toContain("held by archived session s-3, which still holds the title");
    expect(message).toContain("Unarchive it in Hermes");
    expect(message).toContain("retitle it there");
    expect(message).toContain("--session s-3");
    expect(message).not.toContain("upgrade");
    expect(message).not.toContain("v2026.9.21");
  });
  test("a holder that is not archived, or cannot be read, gets both possibilities", async () => {
    const live = heldTitle("Title 'Bot Chat' is already in use by session s-2", async () => ({
      id: "s-2",
      archived: 0,
    }));
    const unread = heldTitle("Title 'Bot Chat' is already in use by session s-2");
    for (const h of [live, unread]) {
      const message = await conflictOf(h);
      expect(message).toContain("taken by session s-2, which this gateway does not list");
      expect(message).toContain("If it is archived");
      expect(message).toContain("unarchive it in Hermes");
      expect(message).toContain("--session s-2");
    }
    // A refusal that names no holder reads nothing and keeps the placeholder.
    const anonymous = heldTitle("Title 'Bot Chat' is already in use");
    const message = await conflictOf(anonymous);
    expect(anonymous.reads).toEqual([]);
    expect(message).toContain("taken by a session");
    expect(message).toContain("If it is archived");
    expect(message).toContain("--session <id>");
  });
  test("title uniqueness conflict adopts another client's winner", async () => {
    let lists = 0;
    const h = canonicalHarness(async (method) => {
      if (method === "profiles.list")
        return {
          bot_mode_protocol: true,
          profiles: [{ name: "default", ui_meta: { "hermes-bots": {} } }],
        };
      if (method === "session.list")
        return {
          sessions: ++lists > 1 ? [{ id: "winner", resolved_id: "compressed", title: "Bot Chat" }] : [],
        };
      if (method === "session.create")
        return { session_id: "loser-runtime", stored_session_id: "loser" };
      if (method === "session.title") throw new Error("title already in use");
      throw new Error(method);
    });
    expect((await h.service.conversation(box, "default", { create: true }))?.session).toBe(
      "compressed",
    );
    expect(h.calls.some((c) => c.method === "prompt.submit")).toBe(false);
  });
});
describe("Bot Mode real surface in fixture mode", () => {
  test("watching gates all new scopes and no provider credential profile is created", async () => {
    const h = await fixture();
    await h.chat.listen({ instance: "atlas", listening: false });
    await expect(h.bots.get({ instance: "atlas", bot: "default" })).rejects.toThrow("listen");
    await expect(h.routines.list({ instance: "atlas", bot: "default" })).rejects.toThrow("listen");
    await expect(h.rooms.list({ instance: "atlas" })).rejects.toThrow("listen");
  });
  test("profile creation, canonical open and separate sessions retain identity", async () => {
    const h = await fixture();
    const profile = await h.bots.create({
      instance: "atlas",
      name: "librarian",
      soul: "Organize sources",
      description: "Library",
    });
    expect(profile.soul).toBe("Organize sources");
    const first = await h.chat.open({ instance: "atlas", bot: "librarian" });
    const separate = await h.chat.open({ instance: "atlas", bot: "librarian", new_session: true });
    expect(separate.session).not.toBe(first.session);
    expect((await h.chat.open({ instance: "atlas", bot: "librarian" })).session).toBe(first.session);
    const empty = await h.chat.history({ instance: "atlas", bot: "librarian" });
    expect(empty.session).toBe(first.session);
    expect(empty.messages).toEqual([]);
    expect(
      (await h.chat.swarms({ instance: "atlas" })).swarms[0]?.bots.some((b) => b.name === "librarian"),
    ).toBe(true);
    await expect(h.bots.delete({ instance: "atlas", bot: "default", confirm: true })).rejects.toThrow(
      "default",
    );
  });
  test("routines are profile scoped, editable and retain run history", async () => {
    const h = await fixture();
    const ref = { instance: "atlas", bot: "default" };
    const job = await h.routines.create({
      ...ref,
      name: "Daily brief",
      prompt: "Summarize",
      schedule: "0 8 * * *",
      deliver: "local",
    });
    expect(job.deliver).toBe("local");
    expect((await h.routines.list({ instance: "corvid", bot: "default" })).jobs).toHaveLength(0);
    await h.routines.update({ ...ref, id: job.id, paused: true });
    expect((await h.routines.list(ref)).jobs[0]?.paused).toBe(true);
    await h.routines.update({ ...ref, id: job.id, name: "Morning report", deliver: "bot" });
    const run = await h.routines.run({ ...ref, id: job.id });
    expect(run.paused).toBe(false);
    expect((await h.routines.history({ ...ref, id: job.id })).runs).toHaveLength(1);
    await h.routines.delete({ ...ref, id: job.id, confirm: true });
    expect((await h.routines.list(ref)).jobs).toHaveLength(0);
  });
  test("rooms share ordered history and reject cross-instance execution", async () => {
    const h = await fixture();
    const members = [
      { instance: "atlas", bot: "default" },
      { instance: "atlas", bot: "scribe" },
    ];
    await expect(
      h.rooms.create({
        instance: "atlas",
        room: "remote",
        name: "Remote",
        members: [members[0]!, { instance: "corvid", bot: "default" }],
      }),
    ).rejects.toThrow("Cross-instance");
    const room = await h.rooms.create({
      instance: "atlas",
      room: "review-room",
      name: "Review",
      members,
    });
    await h.rooms.send({
      instance: "atlas",
      room: room.id,
      text: "Compare notes",
      event_id: "event-1",
    });
    await h.rooms.send({
      instance: "atlas",
      room: room.id,
      text: "Compare notes",
      event_id: "event-1",
    });
    const history = await h.rooms.history({ instance: "atlas", room: room.id });
    expect(history.events.filter((e) => e.kind === "message.user")).toHaveLength(1);
    expect(history.events.filter((e) => e.kind === "message.member")).toHaveLength(2);
    expect(history.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    await h.rooms.control({ instance: "atlas", room: room.id, action: "stop" });
    await h.rooms.rename({ instance: "atlas", room: room.id, name: "Renamed", event_id: "rename-1" });
    expect((await h.rooms.get({ instance: "atlas", room: room.id })).name).toBe("Renamed");
  });
  test("a room's history follows this laptop's redaction switch", async () => {
    const key = "sk-ant-FIXTUREFIXTUREFIXTURE";
    const h = await fixture();
    const room = await h.rooms.create({
      instance: "atlas",
      room: "key-room",
      name: "Keys",
      members: [
        { instance: "atlas", bot: "default" },
        { instance: "atlas", bot: "scribe" },
      ],
    });
    await h.rooms.send({ instance: "atlas", room: room.id, text: `try ${key}`, event_id: "event-k" });
    const said = async () =>
      JSON.stringify((await h.rooms.history({ instance: "atlas", room: room.id })).events);
    // Off by default (§9.2): the room log is shown as the box wrote it.
    expect(await said()).toContain(key);
    await h.chat.settings({ redact: true });
    expect(await said()).not.toContain(key);
    expect(await said()).toContain("try [redacted]");
  });
  test("archive retires canonical identity without deleting transcript", async () => {
    const h = await fixture();
    const ref = { instance: "atlas", bot: "default" },
      first = await h.chat.open(ref);
    await h.chat.archive({ ...ref, session: first.session });
    const next = await h.chat.open(ref);
    expect(next.session).not.toBe(first.session);
    expect((await h.chat.history({ ...ref, session: first.session })).messages.length).toBeGreaterThan(
      0,
    );
  });
});

describe("pending decision ownership", () => {
  test("answers the exact resumed request and never falls through to a different question", async () => {
    const h = canonicalHarness(async (method) =>
      method === "session.resume"
        ? {
            session_id: "runtime",
            open_requests: [
              {
                id: "request-1",
                method: "clarify",
                params: { session_id: "runtime", questions: [{ qid: "question-1" }] },
              },
            ],
          }
        : { status: "ok", remaining: [] },
    );
    const target = {
      instance: "atlas",
      bot: "research",
      session: "stored",
      request_id: "request-1",
      kind: "question" as const,
      answer: "Yes",
    };
    await expect(h.service.respond(box, { ...target, question_id: "wrong" })).rejects.toThrow(
      "exact pending question",
    );
    expect(await h.service.respond(box, { ...target, question_id: "question-1" })).toEqual({
      status: "ok",
      remaining: [],
    });
    expect(h.calls.find((c) => c.method === "session.resume")?.params).toMatchObject({
      profile: "research",
      session_id: "stored",
      source: "hermetic",
    });
    expect(h.calls.at(-1)).toEqual({
      method: "clarify.lock",
      params: {
        profile: "research",
        request_id: "request-1",
        question_id: "question-1",
        answer: "Yes",
      },
    });
  });

  /** A resumed session holding one open clarify, and a double that answers locks from `locks`. */
  function clarifyHarness(params: Record<string, unknown>, locks: unknown[] = []) {
    const replies = [...locks];
    return canonicalHarness(async (method) => {
      if (method === "session.resume")
        return {
          session_id: "runtime",
          open_requests: [
            { id: "request-1", method: "clarify", params: { session_id: "runtime", ...params } },
          ],
        };
      if (method === "clarify.lock") return replies.shift();
      return { status: "ok" };
    });
  }
  const BATCH = {
    questions: [
      { qid: "q1", question: "Drink?", choices: ["Coffee", "Tea"], multi_select: false },
      { qid: "q2", question: "Snacks?", choices: ["Chips", "Fruit"], multi_select: true },
    ],
  };
  const question = {
    instance: "atlas",
    bot: "research",
    session: "stored",
    request_id: "request-1",
    kind: "question" as const,
  };
  const sent = (h: { calls: { method: string; params: Record<string, unknown> }[] }) =>
    h.calls.filter((c) => c.method !== "session.resume");

  test("a batch answer locks every question in the gateway's order and returns the last lock", async () => {
    const h = clarifyHarness(BATCH, [
      { status: "ok", remaining: ["q2"] },
      { status: "ok", remaining: [] },
    ]);
    // Keys in the opposite order: the gateway's question order decides.
    const answers = { q2: '["Chips","Fruit"]', q1: "Coffee" };
    expect(await h.service.respond(box, { ...question, answers })).toEqual({
      status: "ok",
      remaining: [],
    });
    expect(sent(h)).toEqual([
      {
        method: "clarify.lock",
        params: { profile: "research", request_id: "request-1", question_id: "q1", answer: "Coffee" },
      },
      {
        method: "clarify.lock",
        params: {
          profile: "research",
          request_id: "request-1",
          question_id: "q2",
          answer: '["Chips","Fruit"]',
        },
      },
    ]);
  });

  test("an edit of a held lock lands before the lock that completes the batch", async () => {
    // A stateful double of the gateway's `lock_answer`: a lock overwrites,
    // the lock that leaves nothing open resolves the batch with every lock,
    // and any lock after that is expired.
    const locked: Record<string, string> = { q2: "old" };
    const gateway: { resolved: Record<string, string> | null } = { resolved: null };
    const h = canonicalHarness(async (method, params) => {
      if (method === "session.resume")
        return {
          session_id: "runtime",
          open_requests: [
            {
              id: "request-1",
              method: "clarify",
              params: { session_id: "runtime", ...BATCH, answers: { ...locked } },
            },
          ],
        };
      if (method !== "clarify.lock") return { status: "ok" };
      if (gateway.resolved) return { status: "expired" };
      locked[String(params.question_id)] = String(params.answer);
      const remaining = ["q1", "q2"].filter((qid) => !(qid in locked));
      if (!remaining.length) gateway.resolved = { ...locked };
      return { status: "ok", remaining };
    });
    expect(await h.service.respond(box, { ...question, answers: { q1: "new1", q2: "new2" } })).toEqual({
      status: "ok",
      remaining: [],
    });
    expect(gateway.resolved).toEqual({ q1: "new1", q2: "new2" });
    expect(sent(h).map((c) => c.params.question_id)).toEqual(["q2", "q1"]);
  });

  test("a batch answer naming an unknown question is refused before anything is locked", async () => {
    const h = clarifyHarness(BATCH);
    const failed = await h.service
      .respond(box, { ...question, answers: { q1: "Coffee", q9: "?" } })
      .catch((e: unknown) => e);
    expect((failed as HermeticError).code).toBe("VALIDATION");
    expect(sent(h)).toEqual([]);
  });

  test("an expired first lock stops the batch there", async () => {
    const h = clarifyHarness(BATCH, [{ status: "expired" }]);
    expect(await h.service.respond(box, { ...question, answers: { q1: "Coffee", q2: "[]" } })).toEqual({
      status: "expired",
    });
    expect(sent(h).map((c) => c.params.question_id)).toEqual(["q1"]);
  });

  test('skipping a batch cancels it with an empty result; a single question skips with ""', async () => {
    const batch = clarifyHarness(BATCH);
    expect(await batch.service.respond(box, { ...question, skip: true })).toEqual({ status: "ok" });
    expect(sent(batch)).toEqual([
      { method: "request.answer", params: { profile: "research", id: "request-1", result: {} } },
    ]);
    const single = clarifyHarness({ question: "Drink?", choices: ["Coffee"] });
    expect(await single.service.respond(box, { ...question, skip: true })).toEqual({ status: "ok" });
    expect(sent(single)).toEqual([
      {
        method: "request.answer",
        params: { profile: "research", id: "request-1", result: { answer: "" } },
      },
    ]);
  });

  test("a single question refuses a batch-shaped answer", async () => {
    const h = clarifyHarness({ question: "Drink?" });
    for (const input of [
      { ...question, answers: { q1: "Coffee" } },
      { ...question, answer: "Coffee", question_id: "q1" },
    ]) {
      const failed = await h.service.respond(box, input).catch((e: unknown) => e);
      expect((failed as HermeticError).code).toBe("VALIDATION");
    }
    expect(sent(h)).toEqual([]);
    expect(await h.service.respond(box, { ...question, answer: "Coffee" })).toEqual({ status: "ok" });
    expect(sent(h).at(-1)?.params).toEqual({
      profile: "research",
      id: "request-1",
      result: { answer: "Coffee" },
    });
  });
});

/**
 * `bots.capabilities`: every flag it reports has to rest on
 * something the gateway actually said.
 *
 * The double below is the gateway, because what is under test is not what
 * Hermes answers but what this module concludes from an answer — and the two
 * conclusions that matter are the negative ones. A gateway that 404s the job
 * registry is old; a gateway that 403s it is one this operator may not manage.
 * Both report `routines: false`, and an operator who cannot tell them apart
 * spends the afternoon upgrading a gateway that was never the problem.
 *
 * Nothing here reaches a network: `botModeRpc`/`botModeRest` are the stubs.
 */
const MODERN_GATEWAY = {
  protocol_version: 2,
  driver: true,
  persistent_process: true,
  methods: ["groups.create", "groups.send", "groups.state"],
  features: ["idempotent_send", "monotonic_log"],
};
interface GatewayStub {
  rpc?: (method: string, params: Record<string, unknown>) => Promise<unknown>;
  rest?: (method: string, path: string, body?: unknown) => Promise<unknown>;
}
function gateway(stub: GatewayStub = {}) {
  const calls: string[] = [];
  const answer = async (method: string): Promise<unknown> => {
    if (method === "profiles.list") return { profiles: [{ name: "default" }, { name: "scribe" }] };
    if (method === "groups.capabilities") return MODERN_GATEWAY;
    if (method === "groups.create") return { room: { room_id: "review", name: "Review", members: [] } };
    if (method === "groups.send") return { accepted: true };
    throw new HermeticError("CHAT_PROTOCOL", `the double was not asked for ${method}`);
  };
  const hermes: HermesChatClient = {
    ...fixtureHermesChat({ delayMs: 0 }),
    botModeRpc: async (_box, method, params) => {
      calls.push(method);
      return stub.rpc ? stub.rpc(method, params) : answer(method);
    },
    botModeRest: async (_box, method, path, body) => {
      calls.push(`${method} ${path}`);
      return stub.rest ? stub.rest(method, path, body) : [];
    },
  };
  const listening = new MemoryInstanceListeningStore();
  for (const agent of botModeAgents) listening.set(botModeFleet.fleet_id, agent.name, true);
  const surface = createBotMode({
    guardFleet: () =>
      Promise.resolve({ config: FIXTURE_CONFIG, fleet: botModeFleet, stack: {} as StackInfo }),
    getAgent: (name: string) => {
      const found = botModeAgents.find((a) => a.name === name);
      if (found === undefined) throw new HermeticError("NOT_FOUND", `no fixture agent ${name}`);
      return Promise.resolve(found);
    },
    instanceListening: listening,
    hermes,
  });
  return { ...surface, calls };
}
const refuse = (code: "NOT_FOUND" | "FORBIDDEN", status: number) => async (): Promise<never> => {
  throw new HermeticError(code, `atlas: dashboard GET failed (HTTP ${status})`);
};
async function failureOf(work: Promise<unknown>): Promise<HermeticError> {
  const caught = await work.then(
    () => null,
    (e: unknown) => e,
  );
  if (!(caught instanceof HermeticError)) throw new Error("expected a HermeticError");
  return caught;
}

describe("Bot Mode capability probes", () => {
  test("a missing routine registry reads as unsupported, not as a broken call", async () => {
    const g = gateway({ rest: refuse("NOT_FOUND", 404) });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.routines).toBe(false);
    expect(c.detail.routines).toContain("unsupported by this gateway");
    expect(c.profiles).toBe(true);
    expect(c.hosted_rooms).toBe(true);
    expect(c.room_driver).toBe(true);
  });
  test("a refused routine registry reads as unauthorized, not as unsupported", async () => {
    const g = gateway({ rest: refuse("FORBIDDEN", 403) });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.routines).toBe(false);
    expect(c.detail.routines).toContain("unauthorized for this session");
    expect(c.detail.routines).not.toContain("unsupported");
    expect(c.hosted_rooms).toBe(true);
  });
  test("a refused profile roster is one flag's answer and not the whole call's", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "profiles.list")
          throw new HermeticError("FORBIDDEN", "atlas: profile scope refused");
        return MODERN_GATEWAY;
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.profiles).toBe(false);
    expect(c.detail.profiles).toContain("unauthorized for this session");
    expect(c.routines).toBe(true);
    expect(c.hosted_rooms).toBe(true);
    expect(c.detail.hosted_rooms).toBeNull();
  });
  test("a refused hosted-room call degrades that flag instead of failing the read", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "groups.capabilities")
          throw new HermeticError("FORBIDDEN", "atlas: hosted rooms refused");
        return { profiles: [{ name: "default" }] };
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.hosted_rooms).toBe(false);
    expect(c.room_driver).toBe(false);
    expect(c.protocol_version).toBeNull();
    expect(c.reason).toContain("unauthorized for this session");
    expect(c.profiles).toBe(true);
  });
  test("a running driver is enough for local rooms when RoomLink is off", async () => {
    // What a v2026.9.24 gateway without a RoomLink secret answers: the room
    // service is running, and `persistent_process` comes from the disabled
    // RoomLink catalog, so it is false.
    const g = gateway({
      rpc: async (method) => {
        if (method === "groups.capabilities")
          return {
            ...MODERN_GATEWAY,
            persistent_process: false,
            room_link: { enabled: false, reason: "gateway_roomlink_secret_unavailable" },
          };
        if (method === "groups.create")
          return { room: { room_id: "review", name: "Review", members: [] } };
        return { profiles: [{ name: "default" }, { name: "scribe" }] };
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.room_driver).toBe(true);
    expect(c.status.room_driver).toBe("supported");
    expect(c.detail.room_driver).toBeNull();
    const room = await g.rooms.create({
      instance: "atlas",
      room: "review",
      name: "Review",
      members: [
        { instance: "atlas", bot: "default" },
        { instance: "atlas", bot: "scribe" },
      ],
    });
    expect(room.id).toBe("review");
  });
  test("a stopped driver refuses room work", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "groups.capabilities") return { ...MODERN_GATEWAY, driver: false };
        return { profiles: [{ name: "default" }, { name: "scribe" }] };
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.hosted_rooms).toBe(true);
    expect(c.room_driver).toBe(false);
    expect(c.status.room_driver).toBe("refused");
    expect(c.detail.room_driver).toContain("not running");
  });
  test("an unreachable box is never reported as an unsupported gateway", async () => {
    const g = gateway({
      rpc: async () => {
        throw new HermeticError("CHAT_UNREACHABLE", "atlas: the gateway did not answer");
      },
    });
    expect((await failureOf(g.bots.capabilities({ instance: "atlas" }))).code).toBe("CHAT_UNREACHABLE");
  });
  test("an older hosted-room protocol is reported by version and refuses room work", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "groups.capabilities")
          return { protocol_version: 1, driver: false, persistent_process: false, methods: [] };
        return { profiles: [{ name: "default" }, { name: "scribe" }] };
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.protocol_version).toBe(1);
    expect(c.hosted_rooms).toBe(false);
    expect(c.room_driver).toBe(false);
    expect(c.detail.hosted_rooms).toContain("version 1");
    const created = await failureOf(
      g.rooms.create({
        instance: "atlas",
        room: "review",
        name: "Review",
        members: [
          { instance: "atlas", bot: "default" },
          { instance: "atlas", bot: "scribe" },
        ],
      }),
    );
    expect(created.code).toBe("CHAT_PROTOCOL");
    expect(created.message).toContain("version 1");
    const sent = await failureOf(
      g.rooms.send({ instance: "atlas", room: "review", text: "Hello", event_id: "event-1" }),
    );
    expect(sent.code).toBe("CHAT_PROTOCOL");
  });
  test("a burst of sends probes the gateway once, and each instance on its own", async () => {
    const g = gateway();
    const send = (event_id: string, instance = "atlas") =>
      g.rooms.send({ instance, room: "review", text: "Compare notes", event_id });
    await send("event-1");
    await send("event-2");
    expect(g.calls.filter((c) => c === "groups.capabilities")).toHaveLength(1);
    expect(g.calls.filter((c) => c.startsWith("GET /api/cron/jobs"))).toHaveLength(1);
    await send("event-3", "corvid");
    expect(g.calls.filter((c) => c === "groups.capabilities")).toHaveLength(2);
  });
  test("the routine probe is the profile-scoped registry read and nothing wider", async () => {
    const g = gateway();
    await g.bots.capabilities({ instance: "atlas" });
    expect(g.calls.filter((c) => c.startsWith("GET /api/cron"))).toEqual([
      "GET /api/cron/jobs?profile=default",
    ]);
    expect(g.calls.some((c) => c.includes("profile=all"))).toBe(false);
  });
  test("the fixture gateway reports what it implements, and the old box reports less", async () => {
    const h = await fixture();
    await h.chat.listen({ instance: "kestrel", listening: true });
    const modern = await h.bots.capabilities({ instance: "atlas" });
    expect(modern).toMatchObject({
      profiles: true,
      routines: true,
      hosted_rooms: true,
      room_driver: true,
      protocol_version: 2,
      membership_edit: false,
      cross_instance_rooms: false,
      cross_instance_relay: false,
      reason: null,
    });
    expect(modern.room_features).toContain("idempotent_send");
    expect(modern.room_methods).toContain("groups.send");
    expect(Object.values(modern.detail)).toEqual([null, null, null, null]);
    const old = await h.bots.capabilities({ instance: FIXTURE_LEGACY_GATEWAY });
    expect(old).toMatchObject({ routines: false, hosted_rooms: false, room_driver: false });
    expect(old.protocol_version).toBe(1);
    expect(old.profiles).toBe(true);
    expect(old.detail.routines).toContain("unsupported by this gateway");
    expect(old.detail.hosted_rooms).toContain("version 1");
    const refused = await failureOf(
      h.rooms.send({
        instance: FIXTURE_LEGACY_GATEWAY,
        room: "review",
        text: "Hello",
        event_id: "event-1",
      }),
    );
    expect(refused.code).toBe("CHAT_PROTOCOL");
  });
});

/**
 * What a room log says about its own end, and what a repeated send says about
 * itself.
 *
 * The hosted-room protocol has no tail read — no reverse flag, no `before_seq`,
 * no negative offset — so `latest_seq` is the only way a client can aim a read
 * at the recent end of a long room. Dropping it forced every reader to walk the
 * transcript from seq 0.
 *
 * `idempotent` is the other flag worth keeping. An unknown delivery is not
 * permission to replay, so a retry carries the identity the first attempt
 * carried; this flag is the caller's only evidence that the retry reconciled
 * with the message already in the room rather than posting a second one. The
 * same id carrying *different* content is the opposite case — a mistake that
 * retrying can never fix — and it must not arrive spelled like a transport
 * failure.
 */
describe("tolerant reads of a gateway's own fields", () => {
  /** `1789000000000` is a millisecond epoch; `iso()` used to multiply it again. */
  const MILLIS = 1789000000000;
  test("a millisecond timestamp round-trips and an unparsable one reads as absent", async () => {
    const g = gateway({
      rest: async () => ({
        jobs: [
          {
            id: "job-1",
            name: "Nightly",
            prompt: "run it",
            schedule: "0 3 * * *",
            next_run_at: MILLIS,
            last_run_at: "not a date",
          },
        ],
      }),
    });
    const [job] = (await g.routines.list({ instance: "atlas", bot: "default" })).jobs;
    expect(job?.next_run_at).toBe(new Date(MILLIS).toISOString());
    expect(job?.next_run_at?.slice(0, 4)).toBe("2026");
    expect(job?.last_run_at).toBeNull();
  });
  test("a second-epoch timestamp is still read as seconds", async () => {
    const g = gateway({
      rest: async () => ({
        jobs: [{ id: "job-1", name: "N", prompt: "p", schedule: "@daily", next_run_at: MILLIS / 1000 }],
      }),
    });
    const [job] = (await g.routines.list({ instance: "atlas", bot: "default" })).jobs;
    expect(job?.next_run_at).toBe(new Date(MILLIS).toISOString());
  });
  test("an empty string is absence, so the next fallback in the chain answers", async () => {
    const g = gateway({
      rest: async () => ({
        runs: [{ id: "run-1", status: "", end_reason: "failed", preview: "", title: "Nightly" }],
      }),
    });
    const [run] = (await g.routines.history({ instance: "atlas", bot: "default", id: "job-1" })).runs;
    expect(run?.status).toBe("failed");
    expect(run?.text).toBe("Nightly");
  });
});

describe("routine run caps, continuity and the profile's clock", () => {
  const REF = { instance: "atlas", bot: "default" };
  test("list reads the schedule upstream accepts back, the cap, continuity and the zone", async () => {
    const g = gateway({
      rest: async (_m, path) =>
        path.startsWith("/api/config")
          ? { timezone: "Asia/Kolkata" }
          : [
              {
                id: "a",
                name: "A",
                prompt: "p",
                schedule: { kind: "cron", expr: "0 9 * * 1", display: "every monday 9am" },
                repeat: { times: 5, completed: 2 },
                context_from: ["self"],
              },
              {
                id: "b",
                name: "B",
                prompt: "p",
                schedule: { kind: "interval", minutes: 120, display: "every 120m" },
              },
              {
                id: "c",
                name: "C",
                prompt: "p",
                schedule: { kind: "once", run_at: "2026-10-23T10:00:00+05:30" },
                context_from: "job-x",
              },
            ],
    });
    const { jobs, timezone } = await g.routines.list(REF);
    expect(timezone).toBe("Asia/Kolkata");
    expect(jobs.map((j) => j.schedule)).toEqual([
      "0 9 * * 1",
      "every 120m",
      "2026-10-23T10:00:00+05:30",
    ]);
    expect(jobs[0]).toMatchObject({ repeat: { times: 5, completed: 2 }, continuity: true });
    expect(jobs[1]).toMatchObject({ repeat: { times: null, completed: 0 }, continuity: false });
    expect(jobs[2]?.continuity).toBe(false);
  });
  test("an unreadable or unknown zone is null, and never fails the list", async () => {
    const broken = gateway({
      rest: async (_m, path) => {
        if (path.startsWith("/api/config")) throw new HermeticError("FORBIDDEN", "no");
        return [];
      },
    });
    expect((await broken.routines.list(REF)).timezone).toBeNull();
    const bogus = gateway({
      rest: async (_m, path) => (path.startsWith("/api/config") ? { timezone: "Mars/Olympus" } : []),
    });
    expect((await bogus.routines.list(REF)).timezone).toBeNull();
  });
  test("create sends continuity as context_from self and sets the cap with a follow-up update", async () => {
    const bodies: unknown[] = [];
    const g = gateway({
      rest: async (method, _path, body) => {
        bodies.push([method, body]);
        return {
          id: "job-1",
          name: "A",
          prompt: "p",
          schedule: "0 8 * * *",
          repeat: { times: method === "PUT" ? 3 : null, completed: 0 },
        };
      },
    });
    const job = await g.routines.create({
      ...REF,
      name: "A",
      prompt: "p",
      schedule: "0 8 * * *",
      repeat: 3,
      continuity: true,
    });
    expect(bodies[0]).toEqual([
      "POST",
      { name: "A", prompt: "p", schedule: "0 8 * * *", deliver: "local", context_from: ["self"] },
    ]);
    expect(bodies[1]).toEqual(["PUT", { updates: { repeat: 3 } }]);
    expect(job.repeat.times).toBe(3);
  });
  test("a cap that does not land removes the job it was meant for", async () => {
    const g = gateway({
      rest: async (method) => {
        if (method === "PUT") throw new HermeticError("CHAT_PROTOCOL", "repeat rejected");
        return { id: "job-1" };
      },
    });
    await expect(
      g.routines.create({ ...REF, name: "A", prompt: "p", schedule: "0 8 * * *", repeat: 3 }),
    ).rejects.toThrow("repeat rejected");
    expect(g.calls).toContain("DELETE /api/cron/jobs/job-1?profile=default");
  });
  test("if that removal fails too, the error says the job runs uncapped", async () => {
    const g = gateway({
      rest: async (method) => {
        if (method === "PUT" || method === "DELETE")
          throw new HermeticError("CHAT_PROTOCOL", "repeat rejected");
        return { id: "job-1" };
      },
    });
    const e = await failureOf(
      g.routines.create({ ...REF, name: "A", prompt: "p", schedule: "0 8 * * *", repeat: 3 }),
    );
    expect(e.message).toContain("was created without its run cap");
  });
  test("toggling continuity keeps the jobs a routine chains from", async () => {
    const bodies: unknown[] = [];
    const g = gateway({
      rest: async (method, _path, body) => {
        if (method === "PUT") bodies.push(body);
        return { id: "job-1", context_from: ["job-x", "self"] };
      },
    });
    await g.routines.update({ ...REF, id: "job-1", continuity: false });
    await g.routines.update({ ...REF, id: "job-1", continuity: true, repeat: null });
    expect(bodies).toEqual([
      { updates: { context_from: ["job-x"] } },
      { updates: { repeat: null, context_from: ["job-x", "self"] } },
    ]);
  });
});

describe("hosted room tail reads and repeated sends", () => {
  const ROOM = { instance: "atlas", room: "review" };
  /** A gateway whose capability sweep passes, answering room calls with `rooms`. */
  const roomGateway = (rooms: (method: string, params: Record<string, unknown>) => unknown) =>
    gateway({
      rpc: async (method, params) => {
        if (method === "profiles.list") return { profiles: [{ name: "default" }] };
        if (method === "groups.capabilities") return MODERN_GATEWAY;
        return rooms(method, params);
      },
    });

  test("a history page carries the room's high-water mark, including when it is empty", async () => {
    const g = roomGateway((method, params) => {
      if (method !== "groups.log") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      const since = Number(params.since_seq);
      return since >= 900
        ? { events: [], cursor: since, latest_seq: 900, has_more: false }
        : {
            events: [
              {
                room_id: "review",
                seq: 701,
                event_id: "e701",
                kind: "message.user",
                actor: { kind: "user", id: "operator" },
                payload: { text: "near the end" },
                created_at: "2026-09-18T00:00:00Z",
              },
            ],
            cursor: 701,
            latest_seq: 900,
            has_more: true,
          };
    });
    const page = await g.rooms.history({ ...ROOM, since_seq: 700 });
    expect(page.latest_seq).toBe(900);
    expect(page.cursor).toBe(701);
    expect(page.has_more).toBe(true);
    const empty = await g.rooms.history({ ...ROOM, since_seq: 900 });
    expect(empty.events).toHaveLength(0);
    expect(empty.latest_seq).toBe(900);
  });

  test("a gateway reporting no high-water mark never claims one ahead of its own log", async () => {
    const g = roomGateway(() => ({ events: [], cursor: 0, has_more: false }));
    // `since_seq` is the floor, not the answer: upstream refuses a read that
    // starts past the end, so a fabricated mark would break the next read.
    expect((await g.rooms.history({ ...ROOM, since_seq: 40 })).latest_seq).toBe(40);
  });

  test("each new post starts a discussion and retries keep the same thread", async () => {
    const payloads: unknown[] = [];
    const g = roomGateway((_method, params) => {
      payloads.push(params.payload);
      return { accepted: true, event: { event_id: params.event_id, seq: 1 } };
    });
    for (const event_id of ["post-1", "post-1", "post-2"]) {
      await g.rooms.send({ ...ROOM, text: "hello", event_id });
    }
    expect(payloads).toEqual([
      { text: "hello", thread_id: "post-1" },
      { text: "hello", thread_id: "post-1" },
      { text: "hello", thread_id: "post-2" },
    ]);
  });

  test("a send says whether the gateway recognised the id or appended a new event", async () => {
    const g = roomGateway((method, params) => {
      if (method !== "groups.send") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      return {
        accepted: true,
        event: { event_id: params.event_id, seq: 7, idempotent: params.event_id === "event-1" },
      };
    });
    const replayed = await g.rooms.send({ ...ROOM, text: "did this land", event_id: "event-1" });
    expect(replayed.duplicate).toBe(true);
    expect(replayed.event_id).toBe("event-1");
    expect((await g.rooms.send({ ...ROOM, text: "and this", event_id: "event-2" })).duplicate).toBe(
      false,
    );
  });

  test("an id reused for different text is a conflict, not a protocol failure", async () => {
    const g = roomGateway((method) => {
      if (method !== "groups.send") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      // The wire shape of `EventConflictError`: one numeric room code, and a
      // message that is the only thing separating it from a disbanded room.
      throw new HermeticError(
        "CHAT_PROTOCOL",
        "atlas: event_id already exists with different content",
        { code: 4111 },
      );
    });
    const failed = await failureOf(g.rooms.send({ ...ROOM, text: "other text", event_id: "event-1" }));
    expect(failed.code).toBe("CONFLICT");
    expect(failed.message).toContain("different content");
  });

  test("the conflict wording is still recognised wrapped in a longer sentence", async () => {
    const g = roomGateway((method) => {
      if (method !== "groups.send") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      // Same numeric code, but the message carries a lead-in sentence before
      // the phrase the matcher actually looks for — the matcher tests, it does
      // not anchor, so surrounding text must not defeat it.
      throw new HermeticError(
        "CHAT_PROTOCOL",
        "atlas: append_event refused — event_id already exists with different content",
        { code: 4111 },
      );
    });
    const failed = await failureOf(g.rooms.send({ ...ROOM, text: "other text", event_id: "event-1" }));
    expect(failed.code).toBe("CONFLICT");
  });

  test("an unrelated error under the same numeric room code is not mistaken for a conflict", async () => {
    const g = roomGateway((method) => {
      if (method !== "groups.send") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      // `methods_groups.py` maps every `HostedRoomError` a send can raise onto
      // the same numeric code 4111, so a disbanded room and a reused id are
      // indistinguishable by code alone. Detection is message-text only
      // (`EVENT_CONFLICT`), so this must stay `CHAT_PROTOCOL`, not become a
      // false `CONFLICT` just because the code matches.
      throw new HermeticError("CHAT_PROTOCOL", "atlas: this room has been disbanded", { code: 4111 });
    });
    const failed = await failureOf(g.rooms.send({ ...ROOM, text: "other text", event_id: "event-1" }));
    expect(failed.code).toBe("CHAT_PROTOCOL");
    expect(failed.message).toContain("disbanded");
  });

  /**
   * Documents a known fragility, not a desired outcome: detection is a literal
   * match on upstream's exact wording (`EVENT_CONFLICT` in `bot-mode.ts`), so a
   * gateway that rewords the same refusal is read as an ordinary protocol
   * failure rather than a conflict. That is the safe direction to fail in —
   * `CHAT_PROTOCOL` surfaces as an error the caller sees, not a silently
   * swallowed retry loop or a wrong verdict — but it is still a miss this test
   * exists to keep visible.
   */
  test("a conflict reworded from upstream's exact phrasing degrades to CHAT_PROTOCOL rather than being recognised", async () => {
    const g = roomGateway((method) => {
      if (method !== "groups.send") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      throw new HermeticError(
        "CHAT_PROTOCOL",
        "atlas: this event id is already bound to different content",
        { code: 4111 },
      );
    });
    const failed = await failureOf(g.rooms.send({ ...ROOM, text: "other text", event_id: "event-1" }));
    expect(failed.code).toBe("CHAT_PROTOCOL");
  });

  test("the fixture gateway answers a replay and a reused id the way upstream does", async () => {
    const h = await fixture();
    const members = [
      { instance: "atlas", bot: "default" },
      { instance: "atlas", bot: "scribe" },
    ];
    const room = await h.rooms.create({
      instance: "atlas",
      room: "replay-room",
      name: "Replay",
      members,
    });
    const target = { instance: "atlas", room: room.id };
    const first = await h.rooms.send({ ...target, text: "Compare notes", event_id: "event-1" });
    expect(first.duplicate).toBe(false);
    expect(
      (await h.rooms.send({ ...target, text: "Compare notes", event_id: "event-1" })).duplicate,
    ).toBe(true);
    const page = await h.rooms.history(target);
    expect(page.latest_seq).toBe(3);
    expect(page.events).toHaveLength(3);
    expect((await h.rooms.history({ ...target, since_seq: 3 })).latest_seq).toBe(3);
    const failed = await failureOf(
      h.rooms.send({ ...target, text: "something else entirely", event_id: "event-1" }),
    );
    expect(failed.code).toBe("CONFLICT");
  });
  test("each Stop sends its own cancel id, so a second Stop fences later work", async () => {
    // Upstream defaults an absent `cancel_id` to a fixed value and keys the stop
    // fence on it: a repeated id is an idempotent replay of the first fence.
    const sent: Record<string, unknown>[] = [];
    const g = roomGateway((method, params) => {
      if (method !== "groups.stop") throw new HermeticError("CHAT_PROTOCOL", `not asked for ${method}`);
      sent.push(params);
      return { cancelled: 0 };
    });
    await g.rooms.control({ ...ROOM, action: "stop" });
    await g.rooms.control({ ...ROOM, action: "stop" });
    const ids = sent.map((p) => p.cancel_id);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^hermetic-stop-[A-Za-z0-9._:-]{1,114}$/);
    expect(ids[0]).not.toBe(ids[1]);
  });
});

describe("hosted room input bounds", () => {
  const member = (bot: string) => ({ instance: "atlas", bot });
  const room = (members: { instance: string; bot: string }[], id = "review") => ({
    instance: "atlas",
    room: id,
    name: "Review",
    members,
  });
  test("room and event ids stop at upstream's 128 characters", () => {
    const pair = [member("default"), member("scribe")];
    expect(RoomCreateInput.safeParse(room(pair, "r".repeat(128))).success).toBe(true);
    expect(RoomCreateInput.safeParse(room(pair, "r".repeat(129))).success).toBe(false);
    const ref = { instance: "atlas", room: "review", text: "hi" };
    expect(RoomSendInput.safeParse({ ...ref, event_id: "e".repeat(128) }).success).toBe(true);
    expect(RoomSendInput.safeParse({ ...ref, event_id: "e".repeat(129) }).success).toBe(false);
    expect(
      RoomRenameInput.safeParse({ instance: "atlas", room: "r".repeat(129), name: "x", event_id: "e" })
        .success,
    ).toBe(false);
  });
  test("members cannot take a reserved mention handle, in any case", () => {
    for (const reserved of ["all", "everyone", "ALL", "Everyone"])
      expect(RoomCreateInput.safeParse(room([member("default"), member(reserved)])).success).toBe(
        false,
      );
  });
  test("member uniqueness ignores case, as upstream's handles do", () => {
    expect(RoomCreateInput.safeParse(room([member("scribe"), member("Scribe")])).success).toBe(false);
    expect(RoomCreateInput.safeParse(room([member("scribe"), member("default")])).success).toBe(true);
    // `default` is `@hermes`, so a legacy profile directory named `hermes` collides with it.
    expect(RoomCreateInput.safeParse(room([member("default"), member("hermes")])).success).toBe(false);
  });
  test("room and event ids follow upstream's IDENTIFIER_RE: a letter or digit first", () => {
    const pair = [member("default"), member("scribe")];
    const ref = { instance: "atlas", room: "review", text: "hi" };
    const uuid = "0f8b6f2e-4c1d-4b7a-9a52-3d2f1c0e9b7a";
    for (const id of [uuid, `hermetic-stop-${uuid}`, "a:b.c-d_e", "Z"]) {
      expect(RoomCreateInput.safeParse(room(pair, id)).success).toBe(true);
      expect(RoomSendInput.safeParse({ ...ref, event_id: id }).success).toBe(true);
    }
    for (const id of [".hidden", "-x", "_x", ":x", "a b", " a", "a/b", ""]) {
      expect(RoomCreateInput.safeParse(room(pair, id)).success).toBe(false);
      expect(RoomSendInput.safeParse({ ...ref, event_id: id }).success).toBe(false);
    }
  });
});

describe("hosted room handles", () => {
  test("a new room registers the default profile as @hermes and every other bot by name", async () => {
    const sent: Record<string, unknown>[] = [];
    const g = gateway({
      rpc: async (method, params) => {
        if (method === "profiles.list") return { profiles: [{ name: "default" }, { name: "scribe" }] };
        if (method === "groups.capabilities") return MODERN_GATEWAY;
        if (method === "groups.create") {
          sent.push(params);
          return { room: { room_id: "review", name: "Review", members: params.members } };
        }
        throw new HermeticError("CHAT_PROTOCOL", `the double was not asked for ${method}`);
      },
    });
    const created = await g.rooms.create({
      instance: "atlas",
      room: "review",
      name: "Review",
      members: [
        { instance: "atlas", bot: "default" },
        { instance: "atlas", bot: "scribe" },
      ],
    });
    expect(sent[0]?.members).toEqual([
      { member_id: "default", profile: "default", handle: "hermes", display_name: "default" },
      { member_id: "scribe", profile: "scribe", handle: "scribe", display_name: "scribe" },
    ]);
    expect(created.members.map((m) => [m.profile, m.handle])).toEqual([
      ["default", "hermes"],
      ["scribe", "scribe"],
    ]);
  });
  test("a room created as @default reads back as @default: its roster is frozen upstream", async () => {
    const g = gateway({
      rpc: async () => ({
        room: {
          room_id: "old",
          name: "Old",
          members: [{ member_id: "default", profile: "default", handle: "default" }],
        },
      }),
    });
    const old = await g.rooms.get({ instance: "atlas", room: "old" });
    expect(old.members[0]).toMatchObject({ profile: "default", handle: "default" });
  });
});

describe("creating a bot", () => {
  /** The `hermes-bots` namespace a `profiles.configure` carried. */
  const markerOf = (params: Record<string, unknown> | undefined) =>
    (params?.ui_meta as Record<string, Record<string, unknown>> | undefined)?.["hermes-bots"];
  function createGateway() {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const g = gateway({
      rpc: async (method, params) => {
        sent.push({ method, params });
        if (method === "profiles.create") return { ok: true, name: params.name };
        if (method === "profiles.configure") return { ok: true, applied: { ui_meta: true } };
        if (method === "profiles.describe") return { name: params.name, description: "Digest" };
        throw new HermeticError("CHAT_PROTOCOL", `the double was not asked for ${method}`);
      },
    });
    return { g, sent };
  }
  test("a friendly name is written beside the Bot Mode marker, as Desktop writes it", async () => {
    const { g, sent } = createGateway();
    const before = Date.now();
    const profile = await g.bots.create({
      instance: "atlas",
      name: "scribe",
      title: "  Marshall ",
      description: "Digest",
    });
    // The title is not a `profiles.create` field, and the description is not
    // prefixed with it: the teammate roster joins the two itself.
    expect(sent[0]).toEqual({
      method: "profiles.create",
      params: { name: "scribe", description: "Digest", mirror_credentials: true },
    });
    const meta = markerOf(sent[1]?.params);
    expect(sent[1]?.method).toBe("profiles.configure");
    expect(meta).toEqual({ version: 1, title: "Marshall", created: expect.any(Number) });
    expect(meta?.created as number).toBeGreaterThanOrEqual(before);
    expect(meta?.created as number).toBeLessThanOrEqual(Date.now());
    expect(profile.description).toBe("Digest");
  });
  test("without a friendly name only the marker and the creation time are written", async () => {
    for (const title of [undefined, "", "   "]) {
      const { g, sent } = createGateway();
      await g.bots.create({
        instance: "atlas",
        name: "scribe",
        ...(title === undefined ? {} : { title }),
      });
      const meta = markerOf(sent[1]?.params);
      expect(meta).toEqual({ version: 1, created: expect.any(Number) });
    }
  });
  test("a friendly name over 64 characters is refused before the gateway is asked", async () => {
    const { g, sent } = createGateway();
    const error = await failureOf(
      g.bots.create({ instance: "atlas", name: "scribe", title: "x".repeat(65) }),
    );
    expect(error.code).toBe("VALIDATION");
    expect(sent).toEqual([]);
  });
  test("in the fixture the roster shows the friendly name a new bot was created with", async () => {
    const h = await fixture();
    await h.bots.create({ instance: "atlas", name: "librarian", title: "Head Librarian" });
    const bots = (await h.chat.swarms({ instance: "atlas" })).swarms[0]?.bots;
    expect(bots?.find((b) => b.name === "librarian")?.title).toBe("Head Librarian");
  });
});

describe("the canonical chat never resets", () => {
  async function say(message: string) {
    const h = await fixture();
    const blocks: string[] = [];
    for await (const frame of h.chat.send({ instance: "atlas", bot: "default", message }))
      if (frame.type === "block" && frame.block.kind === "command") blocks.push(frame.block.output);
    return blocks;
  }
  test("/new and /reset compact instead, in Desktop's words", async () => {
    // Named too: `/new <name>` is still a fork, and the gateway's slash worker
    // would only reset its own session.
    for (const message of ["/new", "/reset ", "/new side quest", "/RESET x"]) {
      const [notice, ...rest] = await say(message);
      expect(rest).toEqual([]);
      expect(notice).toStartWith("This chat never resets.");
      expect(notice).toContain("Bot chats are one continuous conversation — compacting instead.");
      expect(notice).toContain("start a separate session");
      expect(notice).not.toContain("Bot Chat preserved");
    }
  });
  test("a typed /compact reports the gateway's own completion status", async () => {
    expect(await say("/compact")).toEqual(["✓ Context compression complete"]);
  });
});

/**
 * The second half of the same question: not only "what did the gateway say"
 * but "did it say anything at all".
 *
 * `CHAT_PROTOCOL` is the REST mapper's catch-all — a 500, a truncated body, an
 * expired token all arrive under it — and reading one as "this capability is
 * unavailable", then caching it, hides a feature the box has for as long as the
 * memo lives. These tests pin the three ways a probe can end (answered, refused,
 * nothing learned), what each does to the memo, and which profile the routine
 * probe is allowed to name.
 */
describe("Bot Mode capability certainty", () => {
  const fault = (status: number) => async (): Promise<never> => {
    throw new HermeticError("CHAT_PROTOCOL", `atlas: dashboard GET failed (HTTP ${status})`);
  };
  const cronCalls = (g: { calls: string[] }) => g.calls.filter((c) => c.startsWith("GET /api/cron"));

  test("a gateway fault reads as unknown and is never cached", async () => {
    const g = gateway({ rest: fault(500) });
    const first = await g.bots.capabilities({ instance: "atlas" });
    expect(first.status.routines).toBe("unknown");
    expect(first.routines).toBe(false);
    expect(first.detail.routines).toContain("could not be determined");
    expect(first.detail.routines).not.toContain("unsupported by this gateway");
    const second = await g.bots.capabilities({ instance: "atlas" });
    expect(second.status.routines).toBe("unknown");
    // Both calls probed: an unknown is re-asked, not served from the memo.
    expect(cronCalls(g)).toHaveLength(2);
  });

  test("a definitive 404 is still cached for the memo's lifetime", async () => {
    const g = gateway({ rest: refuse("NOT_FOUND", 404) });
    const first = await g.bots.capabilities({ instance: "atlas" });
    const second = await g.bots.capabilities({ instance: "atlas" });
    expect(first.status.routines).toBe("refused");
    expect(second.status.routines).toBe("refused");
    expect(second.routines).toBe(false);
    expect(cronCalls(g)).toHaveLength(1);
  });

  test("an aborted probe propagates the abort and leaves nothing cached", async () => {
    const control = new AbortController();
    let attempts = 0;
    const g = gateway({
      // The first probe races the caller's abort: the gateway's 404 arrives for
      // a call nobody wants an answer to any more, and a cancelled probe is
      // never a verdict on a capability.
      rest: async () => {
        if (attempts++ > 0) return [];
        control.abort();
        throw new HermeticError("NOT_FOUND", "atlas: dashboard GET failed (HTTP 404)");
      },
    });
    const stopped = await failureOf(
      g.bots.capabilities({ instance: "atlas" }, { signal: control.signal }),
    );
    expect(stopped.code).toBe("ABORTED");
    const live = new AbortController();
    const after = await g.bots.capabilities({ instance: "atlas" }, { signal: live.signal });
    expect(after.routines).toBe(true);
    expect(after.status.routines).toBe("supported");
    expect(cronCalls(g)).toHaveLength(2);
  });

  test("the routine probe names the profile the gateway calls its default", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "profiles.list")
          return { profiles: [{ name: "ops-nightly" }, { name: "atlas-main", is_default: true }] };
        return MODERN_GATEWAY;
      },
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(cronCalls(g)).toEqual(["GET /api/cron/jobs?profile=atlas-main"]);
    expect(c.routines).toBe(true);
    expect(c.status.routines).toBe("supported");
  });

  test("with no gateway default the routine probe takes the first profile in a stable order", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "profiles.list") return { profiles: [{ name: "zephyr" }, { name: "beacon" }] };
        return MODERN_GATEWAY;
      },
    });
    await g.bots.capabilities({ instance: "atlas" });
    expect(cronCalls(g)).toEqual(["GET /api/cron/jobs?profile=beacon"]);
  });

  test("a roster this gateway would not name leaves routines unknown, not unsupported", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "profiles.list")
          throw new HermeticError("FORBIDDEN", "atlas: profile scope refused");
        return MODERN_GATEWAY;
      },
      rest: refuse("NOT_FOUND", 404),
    });
    const c = await g.bots.capabilities({ instance: "atlas" });
    expect(c.status.profiles).toBe("refused");
    expect(c.status.routines).toBe("unknown");
    expect(c.routines).toBe(false);
    expect(c.detail.routines).toContain("could not be determined");
    // Still scoped, never widened, and never cached.
    expect(cronCalls(g)).toEqual(["GET /api/cron/jobs?profile=default"]);
    await g.bots.capabilities({ instance: "atlas" });
    expect(cronCalls(g)).toHaveLength(2);
    expect(g.calls.some((c) => c.includes("profile=all"))).toBe(false);
  });
});

describe("bot titles", () => {
  /**
   * A gateway whose `scribe` row carries Desktop's look keys beside a title
   * (or `bots`), at revision 4 (or no revision map at all), and which records
   * every `profiles.configure` it is sent.
   */
  function titleGateway(
    reply: (params: Record<string, unknown>) => unknown,
    bots: Record<string, unknown> = {
      title: "Scribe",
      shape: "hex",
      color: "#123456",
      custom: true,
    },
    revisions = true,
  ) {
    const sent: Record<string, unknown>[] = [];
    const g = gateway({
      rpc: async (method, params) => {
        if (method === "profiles.list")
          return {
            profiles: [
              {
                name: "scribe",
                ui_meta: { "hermes-bots": bots, other: { kept: true } },
                ...(revisions ? { ui_meta_revisions: { "hermes-bots": 4, other: 9 } } : {}),
              },
            ],
          };
        if (method === "profiles.configure") {
          sent.push(params);
          return reply(params);
        }
        if (method === "profiles.describe") return { name: "scribe" };
        throw new HermeticError("CHAT_PROTOCOL", `the double was not asked for ${method}`);
      },
    });
    return { g, sent };
  }
  const saved = () => ({
    ok: true,
    applied: { ui_meta: true, ui_meta_revisions: { "hermes-bots": 5 } },
  });
  const REF = { instance: "atlas", bot: "scribe" };

  test("a rename merges the title into the existing namespace, at the revision it read", async () => {
    const { g, sent } = titleGateway(saved);
    await g.bots.update({ ...REF, title: "  Marshall  " });
    expect(sent).toEqual([
      {
        name: "scribe",
        ui_meta: {
          "hermes-bots": { title: "Marshall", shape: "hex", color: "#123456", custom: true },
        },
        ui_meta_expected_revisions: { "hermes-bots": 4 },
      },
    ]);
  });

  test("a reset writes an empty title, as Desktop does, and keeps every other key", async () => {
    // A missing key would let Desktop's `{ ...cached, ...server }` merge keep
    // the old title and write it back.
    for (const title of [null, "", "   "]) {
      const { g, sent } = titleGateway(saved);
      await g.bots.update({ ...REF, title });
      expect(sent[0]?.ui_meta).toEqual({
        "hermes-bots": { title: "", shape: "hex", color: "#123456", custom: true },
      });
    }
  });

  test("a title write leaves the avatar's `custom` flag as it found it", async () => {
    const { g, sent } = titleGateway(saved, { title: "Scribe", shape: "hex" });
    await g.bots.update({ ...REF, title: "Marshall" });
    expect(sent[0]?.ui_meta).toEqual({ "hermes-bots": { title: "Marshall", shape: "hex" } });
    const reset = titleGateway(saved, { title: "Scribe", custom: false });
    await reset.g.bots.update({ ...REF, title: null });
    expect(reset.sent[0]?.ui_meta).toEqual({ "hermes-bots": { title: "", custom: false } });
  });

  test("a title is sent alone and first; the other fields follow only once it is saved", async () => {
    const { g, sent } = titleGateway((params) =>
      params.ui_meta ? saved() : { ok: true, applied: { soul: true, description: true } },
    );
    await g.bots.update({ ...REF, title: "Marshall", soul: "Terse.", description: "Digest" });
    expect(sent).toEqual([
      {
        name: "scribe",
        ui_meta: {
          "hermes-bots": { title: "Marshall", shape: "hex", color: "#123456", custom: true },
        },
        ui_meta_expected_revisions: { "hermes-bots": 4 },
      },
      { name: "scribe", soul: "Terse.", description: "Digest" },
    ]);
    // A refused title stops the edit before any other field is written.
    const refused = titleGateway(() => ({
      ok: true,
      applied: {
        ui_meta: false,
        ui_meta_conflicts: { "hermes-bots": { expected: 4, actual: 5 } },
      },
    }));
    const error = await failureOf(refused.g.bots.update({ ...REF, title: "Marshall", soul: "Terse." }));
    expect(error.code).toBe("CONFLICT");
    expect(refused.sent).toHaveLength(1);
    expect(refused.sent[0]?.soul).toBeUndefined();
  });

  test("a model needing confirmation still asks, after the title is saved", async () => {
    const { g, sent } = titleGateway((params) =>
      params.ui_meta
        ? saved()
        : params.confirm_expensive_model === true
          ? { ok: true, applied: { model: true } }
          : { ok: false, confirm_required: true, confirm_message: "Opus is pricey" },
    );
    const error = await failureOf(g.bots.update({ ...REF, title: "Marshall", model: "opus" }));
    expect(error.code).toBe("CONFIRMATION_REQUIRED");
    expect(error.message).toBe("Opus is pricey");
    expect(sent[1]).toEqual({ name: "scribe", model: "opus" });
    await g.bots.update({ ...REF, title: "Marshall", model: "opus", confirm_expensive_model: true });
    expect(sent.at(-1)).toEqual({ name: "scribe", model: "opus", confirm_expensive_model: true });
  });

  test("a row without `ui_meta_revisions` is a gateway without CAS: refused, never written", async () => {
    const { g, sent } = titleGateway(saved, undefined, false);
    const error = await failureOf(g.bots.update({ ...REF, title: "Marshall" }));
    expect(error.code).toBe("CHAT_PROTOCOL");
    expect(error.message).toContain("titles");
    expect(sent).toEqual([]);
  });

  test("a revision conflict is a named CONFLICT, not a silent overwrite", async () => {
    const { g } = titleGateway(() => ({
      ok: true,
      applied: {
        ui_meta: false,
        ui_meta_conflicts: { "hermes-bots": { expected: 4, actual: 5 } },
        ui_meta_revisions: { "hermes-bots": 5 },
      },
    }));
    const error = await failureOf(g.bots.update({ ...REF, title: "Marshall" }));
    expect(error.code).toBe("CONFLICT");
    expect(error.message).toContain("revision 4 expected, 5 found");
  });

  test("an unapplied write fails, and a gateway without the contract is unsupported", async () => {
    const failed = titleGateway(() => ({ ok: false, applied: { ui_meta: false } }));
    expect((await failureOf(failed.g.bots.update({ ...REF, title: "M" }))).code).toBe("CONFLICT");
    const old = titleGateway(() => ({ ok: true }));
    const error = await failureOf(old.g.bots.update({ ...REF, title: "M" }));
    expect(error.code).toBe("CHAT_PROTOCOL");
    expect(error.message).toContain("titles");
  });

  test("each half is one call: the title alone, the fields alone, and confirmation only on the fields", async () => {
    const { g, sent } = titleGateway((params) =>
      params.ui_meta ? saved() : { ok: true, applied: { model: true } },
    );
    await g.bots.update({ ...REF, title: "Marshall", confirm_expensive_model: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toHaveProperty("confirm_expensive_model");
    expect(g.calls.filter((c) => c === "profiles.list")).toHaveLength(1);
    sent.length = 0;
    await g.bots.update({ ...REF, title: "Marshall", model: "opus", confirm_expensive_model: true });
    expect(sent).toHaveLength(2);
    expect(sent[0]).not.toHaveProperty("confirm_expensive_model");
    expect(sent[1]).toEqual({ name: "scribe", model: "opus", confirm_expensive_model: true });
    // The profile returned is read after both writes have landed.
    expect(g.calls.slice(-3)).toEqual([
      "profiles.configure",
      "profiles.configure",
      "profiles.describe",
    ]);
  });

  test("an update without a title never reads or writes ui_meta", async () => {
    const { g, sent } = titleGateway(() => ({ ok: true, applied: { description: true } }));
    await g.bots.update({ ...REF, description: "Digest" });
    expect(sent).toEqual([{ name: "scribe", description: "Digest" }]);
    expect(g.calls).not.toContain("profiles.list");
  });

  test("a title over 64 characters is refused before the gateway is asked", async () => {
    const { g, sent } = titleGateway(saved);
    expect((await failureOf(g.bots.update({ ...REF, title: "x".repeat(65) }))).code).toBe("VALIDATION");
    expect(sent).toEqual([]);
  });

  test("in the fixture a rename changes the roster title and a reset restores the profile name", async () => {
    const h = await fixture();
    const scribe = async () =>
      (await h.chat.swarms({ instance: "atlas" })).swarms[0]?.bots.find((b) => b.name === "scribe");
    expect((await scribe())?.title).toBe("Marshall");
    await h.bots.update({ instance: "atlas", bot: "scribe", title: "Archivist" });
    expect((await scribe())?.title).toBe("Archivist");
    await h.bots.update({ instance: "atlas", bot: "scribe", title: null });
    expect((await scribe())?.title).toBe("scribe");
    // The default profile's title is its display name, which a reset leaves alone.
    await h.bots.update({ instance: "atlas", bot: "default", title: "Front desk" });
    const atlas = async () => (await h.chat.swarms({ instance: "atlas" })).swarms[0]?.bots;
    expect((await atlas())?.find((b) => b.is_default)?.title).toBe("Front desk");
    await h.bots.update({ instance: "atlas", bot: "default", title: "" });
    expect((await atlas())?.find((b) => b.is_default)?.title).toBe("atlas");
  });
});

describe("room approvals", () => {
  const RESPOND = {
    instance: "atlas",
    room: "review",
    member_id: "m1",
    task_id: "t1",
    execution_generation: 1,
    request_id: "r1",
  };

  test("a pending action carries the member's session and the driver's offered choices", async () => {
    const g = gateway({
      rpc: async (method) => {
        if (method === "groups.capabilities") return MODERN_GATEWAY;
        if (method === "groups.state")
          return {
            room: { room_id: "review", name: "Review", members: [] },
            driver_status: {
              working: true,
              blocked: true,
              pending_actions: [
                {
                  kind: "approval",
                  task_id: "t1",
                  member_id: "m1",
                  execution_generation: 1,
                  run_id: "run-1",
                  session_id: "sess-1",
                  request_id: "r1",
                  approval: { command: "rm x", choices: ["once", "all", "deny"] },
                },
                { kind: "approval", task_id: "t2", session_id: null },
              ],
            },
          };
        throw new HermeticError("CHAT_PROTOCOL", `the double was not asked for ${method}`);
      },
    });
    const room = await g.rooms.get({ instance: "atlas", room: "review" });
    expect(room.pending_actions[0]).toMatchObject({
      session_id: "sess-1",
      choices: ["once", "deny"],
      request_id: "r1",
    });
    expect(room.pending_actions[1]).not.toHaveProperty("session_id");
    expect(room.pending_actions[1]).not.toHaveProperty("choices");
  });

  test("the room service's choice refusal is VALIDATION; any other 5119 stays generic", async () => {
    const answer = (message: string) =>
      gateway({
        rpc: async (method) => {
          if (method === "groups.capabilities") return MODERN_GATEWAY;
          throw new HermeticError("CHAT_PROTOCOL", `atlas: ${message}`, { code: 5119 });
        },
      });
    const refused = await failureOf(
      answer("room approval choice must be once or deny").rooms.respond({
        ...RESPOND,
        choice: "always",
      }),
    );
    expect(refused.code).toBe("VALIDATION");
    expect(refused.message).toContain("room approval choice must be once or deny");
    const other = await failureOf(
      answer("room approval is no longer pending").rooms.respond({ ...RESPOND, choice: "once" }),
    );
    expect(other.code).toBe("CHAT_PROTOCOL");
  });
});

/**
 * Hermes v0.23.1 moves a Bot Chat it cannot own aside as `Bot Chat (<source>
 * <id>)` and mints its own (`gateway/session_bot.py:215-245,327-380`).
 */
describe("a Bot Chat the gateway moved aside", () => {
  const MINTED = { id: "local-x", title: "Bot Chat", source: "local" };
  /**
   * `title`: what the "Bot Chat" lookup answers. `all`: the dashboard's paged
   * session list, which an exact-title lookup also reads, as upstream's does
   * (no window). A windowed `session.list` is never asked.
   */
  const lists = (
    title: unknown[],
    all: Record<string, unknown>[],
    list = (query: URLSearchParams): unknown => {
      const offset = Number(query.get("offset"));
      return { sessions: all.slice(offset, offset + Number(query.get("limit"))) };
    },
  ) =>
    canonicalHarness(
      async (method, params) => {
        if (method === "profiles.list")
          return {
            bot_mode_protocol: true,
            profiles: [{ name: "default", ui_meta: { "hermes-bots": { version: 1 } } }],
          };
        if (method !== "session.list") return {};
        if (params.title === "Bot Chat") return { sessions: title };
        if (typeof params.title === "string")
          return { sessions: all.filter((r) => r.title === params.title) };
        throw new Error("a windowed session.list");
      },
      undefined,
      { list },
    );

  test("is the previous root of the gateway's Bot Chat, and naming it resolves the canonical", async () => {
    const h = lists(
      [MINTED],
      [
        { ...MINTED, started_at: 9 },
        { id: "old1", title: "Bot Chat (hermetic old1)", source: "hermetic", started_at: 1 },
        { id: "t1", title: "Bot Chat (hermetic old1)", source: "hermetic", started_at: 2 },
        { id: "t2", title: "Bot Chat (notes)", source: "hermetic", started_at: 3 },
      ],
    );
    const found = await h.service.conversation(box, "default");
    expect(found).toMatchObject({ root_session: "local-x", session: "local-x", kind: "canonical" });
    expect(h.service.previousRoots(box, "default", "local-x")).toEqual(["old1"]);
    // Another tip (a compaction since) is not this lookup's answer.
    expect(h.service.previousRoots(box, "default", "other")).toEqual([]);
    expect(await h.service.conversation(box, "default", { session: "old1" })).toMatchObject({
      root_session: "local-x",
      kind: "canonical",
    });
    expect(await h.service.conversation(box, "default", { session: "t1" })).toMatchObject({
      root_session: "t1",
      kind: "thread",
    });
  });

  test("is found however many newer sessions push it out of session.list's window", async () => {
    // Hourly routines leave the moved-aside row past upstream's 200 most recently active rows.
    const newer = Array.from({ length: 450 }, (_, i) => ({
      id: `chat${i}`,
      title: `Chat ${i}`,
      started_at: 1000 - i,
    }));
    const h = lists(
      [MINTED],
      [...newer, { id: "old1", title: "Bot Chat (hermetic old1)", started_at: 1 }],
    );
    expect(await h.service.conversation(box, "default")).toMatchObject({ root_session: "local-x" });
    expect(h.service.previousRoots(box, "default", "local-x")).toEqual(["old1"]);
    // Every page, to the end; never a routine run.
    expect(h.lists.map((q) => q.get("offset"))).toEqual(["0", "100", "200", "300", "400"]);
    expect(h.lists.every((q) => q.get("exclude_sources")?.split(",").includes("cron"))).toBe(true);
    expect(await h.service.conversation(box, "default", { session: "old1" })).toMatchObject({
      root_session: "local-x",
      kind: "canonical",
    });
    await h.service.archive(box, "default", "local-x");
    expect(h.patches.map((p) => p.session)).toEqual(["old1", "local-x"]);
  });

  test("a gateway-minted Bot Chat nothing was moved aside for walks the list once", async () => {
    const h = lists([MINTED], [{ ...MINTED, started_at: 9 }]);
    for (let i = 0; i < 3; i += 1) await h.service.conversation(box, "default");
    expect(h.lists).toHaveLength(1);
    // Each lookup after the first is the title lookup alone.
    expect(h.calls.map((c) => c.params.title)).toEqual(["Bot Chat", "Bot Chat", "Bot Chat"]);
  });

  test("a moved-aside row is read again by its exact title on every lookup", async () => {
    const all: Record<string, unknown>[] = [
      { id: "old1", title: "Bot Chat (hermetic old1)", started_at: 1 },
    ];
    const h = lists([MINTED], all);
    await h.service.conversation(box, "default");
    // Archived (or deleted) in Hermes since: its exact title no longer answers.
    all.length = 0;
    await h.service.conversation(box, "default");
    expect(h.service.previousRoots(box, "default", "local-x")).toEqual([]);
    expect(h.lists).toHaveLength(1);
  });

  test("an adopted or hermetic-held Bot Chat costs no registry read", async () => {
    const h = lists([{ id: "20261116_203648_88e43a", title: "Bot Chat", source: "desktop" }], []);
    expect(await h.service.conversation(box, "default")).toMatchObject({
      root_session: "20261116_203648_88e43a",
      kind: "canonical",
    });
    expect(h.calls).toHaveLength(1);
    expect(h.lists).toHaveLength(0);
  });

  test("with no current Bot Chat, the newest moved-aside one is still the conversation, never recreated", async () => {
    const h = lists(
      [],
      [
        { id: "old2", resolved_id: "old2-tip", title: "Bot Chat (hermetic old2)", started_at: 5 },
        { id: "old1", title: "Bot Chat (API old1)", started_at: 1 },
      ],
    );
    expect(await h.service.conversation(box, "default", { create: true })).toMatchObject({
      root_session: "old2",
      session: "old2-tip",
      kind: "canonical",
      created: false,
    });
    expect(h.service.previousRoots(box, "default", "old2-tip")).toEqual(["old1"]);
    expect(h.calls.map((c) => c.params.title ?? null)).toContain("Bot Chat (hermetic old2)");
    expect(h.calls.map((c) => c.method)).not.toContain("session.create");
  });

  test("a session list the dashboard cannot answer still resolves the current Bot Chat to send into", async () => {
    const h = lists([MINTED], [], () => {
      throw new HermeticError("CHAT_UNREACHABLE", "atlas: dashboard read timed out after 15 s");
    });
    expect(await h.service.conversation(box, "default", { create: true })).toMatchObject({
      root_session: "local-x",
      kind: "canonical",
      created: false,
    });
    expect(h.service.previousRoots(box, "default", "local-x")).toEqual([]);
  });

  test("more than one moved-aside root reads oldest first", async () => {
    const h = lists(
      [MINTED],
      [
        { id: "old2", title: "Bot Chat (hermetic old2)", started_at: 5 },
        { id: "old1", title: "Bot Chat (hermetic old1)", started_at: 1 },
      ],
    );
    await h.service.conversation(box, "default");
    expect(h.service.previousRoots(box, "default", "local-x")).toEqual(["old1", "old2"]);
  });

  test("a compaction of the current Bot Chat keeps its earlier roots under the new tip", async () => {
    const h = lists(
      [{ ...MINTED, resolved_id: "local-x-tip" }],
      [{ id: "old1", title: "Bot Chat (hermetic old1)", started_at: 1 }],
    );
    expect(await h.service.conversation(box, "default")).toMatchObject({
      root_session: "local-x",
      session: "local-x-tip",
    });
    expect(h.service.previousRoots(box, "default", "local-x-tip")).toEqual(["old1"]);
  });

  test("archiving the canonical conversation retires its moved-aside roots first", async () => {
    const h = lists([MINTED], [{ id: "old1", title: "Bot Chat (hermetic old1)", started_at: 1 }]);
    await h.service.archive(box, "default", "local-x");
    expect(h.patches.map((p) => p.session)).toEqual(["old1", "local-x"]);
  });
});
