import { describe, expect, test } from "bun:test";
import { HERMES_DASHBOARD_TOKEN } from "@hermetic/core/shared";
import { checkDashboardLaunch, launchHandler } from "../src/dashboard-launch.ts";
import { FakeHost } from "./fake-host.ts";

const token = "a".repeat(64);
const ticket = "FIXTURE".padEnd(43, "_");
const start = new Request("http://localhost/?profile=research%26notes");

function dashboard() {
  const host = new FakeHost();
  host.seed(HERMES_DASHBOARD_TOKEN, token + "\n", "0640");
  return host;
}

describe("private dashboard launch", () => {
  test("a window ticket goes only in the launch fragment, leaving no marker on a bookmark", async () => {
    let sent: Request | undefined;
    const launch = launchHandler(dashboard(), async (input, init) => {
      sent = new Request(input, init);
      return Response.json({ ticket, token });
    });
    const res = await launch(start);
    expect(sent?.url).toBe("http://127.0.0.1:9119/api/webapp/window-ticket");
    expect(sent?.method).toBe("POST");
    expect(sent?.redirect).toBe("error");
    expect(sent?.headers.get("X-Hermes-Session-Token")).toBe(token);
    expect(res.status).toBe(302);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const to = new URL(res.headers.get("location")!, start.url);
    expect(to.pathname).toBe("/webapp/launch");
    expect(to.search).toBe("");
    expect(to.href).not.toContain(token);
    const params = new URLSearchParams(to.hash.slice(1));
    expect(params.get("ticket")).toBe(ticket);
    expect(params.get("query")).toBe("?profile=research%26notes");
    expect(res.headers.get("set-cookie")).toStartWith("hermetic_open=/; Max-Age=30;");
  });

  test("a dashboard reload keeps its route, but API and unsafe paths never get tickets", async () => {
    const launch = launchHandler(dashboard(), async () => Response.json({ ticket }));
    for (const path of ["/sessions", "/profiles/new", "/kanban"]) {
      const response = await launch(new Request(`http://localhost${path}?profile=dev`));
      expect(response.status).toBe(302);
      expect(response.headers.get("set-cookie")).toStartWith(`hermetic_open=${path};`);
    }
    for (const path of ["/api/health", "/webapp/launch", "//other", "/name%0d%0a", "/auth/login"]) {
      expect((await launch(new Request(`http://localhost${path}`))).status).toBe(404);
    }
  });

  test("a native caller receives only a ticket, minted with this start's credential", async () => {
    const host = dashboard();
    const seen: (string | null)[] = [];
    const launch = launchHandler(host, async (_, init) => {
      seen.push(new Headers(init?.headers).get("X-Hermes-Session-Token"));
      return Response.json({ ticket, token });
    });
    const request = new Request(start, { headers: { "X-Hermetic-Launch": "1" } });
    for (const current of [token, "b".repeat(64)]) {
      host.seed(HERMES_DASHBOARD_TOKEN, current);
      const res = await launch(request);
      expect(res.headers.get("content-type")).toStartWith("application/vnd.hermetic.ticket+json");
      expect(await res.json()).toEqual({ ticket });
    }
    expect(seen).toEqual([token, "b".repeat(64)]);
  });

  test("a missing token, invalid ticket, failure or redirect cannot disclose credentials", async () => {
    const host = dashboard();
    for (const get of [
      () => Response.json({ ticket: token }),
      () => Response.redirect(`https://example.invalid/${token}`),
      () => new Response(token, { status: 500 }),
      () => {
        throw new Error(token);
      },
    ]) {
      const response = await launchHandler(host, async () => get())(start);
      expect(response.status).toBe(503);
      expect(response.headers.has("location")).toBe(false);
      expect(await response.text()).not.toContain(token);
    }
    await host.remove(HERMES_DASHBOARD_TOKEN);
    const launch = launchHandler(host, async () => Response.json({ ticket }));
    expect((await launch(start)).status).toBe(503);
    expect((await launch(new Request(start, { method: "POST" }))).status).toBe(404);
    expect((await launch(new Request("http://localhost/api/health"))).status).toBe(404);
  });

  test("the swap gate redeems the proxy ticket over stdin and checks the current credential", async () => {
    const host = dashboard();
    host.when(/:9120\/$/, { stdout: JSON.stringify({ ticket }) });
    host.when(/:9120\/webapp\/window-session$/, (_, opts) =>
      opts?.stdin === `X-Hermes-Window-Ticket: ${ticket}\n`
        ? { stdout: JSON.stringify({ token }) }
        : { code: 22 },
    );
    expect(await checkDashboardLaunch(host)).toBe(true);
    host.seed(HERMES_DASHBOARD_TOKEN, "b".repeat(64));
    expect(await checkDashboardLaunch(host)).toBe(false);
    expect(host.commands.join("\n")).not.toContain(token);
    expect(host.commands.join("\n")).not.toContain(ticket);
  });
});
