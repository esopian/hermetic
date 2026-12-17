/**
 * The dashboard stopped putting a standing credential in HTML in v1.0.1.
 * Only nginx, after admission by Tailscale Serve, may request a short-lived
 * window ticket. The push watcher already runs locally as root.
 */
import {
  HERMES_DASHBOARD_PORT,
  HERMES_DASHBOARD_TOKEN,
  HERMES_LAUNCH_SOCKET,
  HERMES_PROXY_PORT,
} from "@hermetic/core/shared";
import { serveGroupSocket } from "./files/socket.ts";
import type { Host } from "./host.ts";

export async function dashboardToken(host: Host): Promise<string | null> {
  const token = (await host.readFile(HERMES_DASHBOARD_TOKEN))?.trim();
  return token && /^[a-f0-9]{64}$/.test(token) ? token : null;
}

const origin = `http://127.0.0.1:${HERMES_DASHBOARD_PORT}`;
const ticketUrl = `${origin}/api/webapp/window-ticket`;
const isTicket = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]{43}$/.test(value);
const headers = { "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" };

/** Exercise the native sign-in route as root, including nginx and the socket. */
export async function checkDashboardLaunch(host: Host): Promise<boolean> {
  try {
    const token = await dashboardToken(host);
    if (!token) return false;
    const proxy = `http://127.0.0.1:${HERMES_PROXY_PORT}`;
    const curl = ["curl", "-fsS", "--noproxy", "*", "--max-time", "5"];
    const issued = await host.exec([
      ...curl,
      "-H",
      "Tailscale-User-Login: hermeticd",
      "-H",
      "X-Hermetic-Launch: 1",
      `${proxy}/`,
    ]);
    if (issued.code !== 0) return false;
    const ticket = JSON.parse(issued.stdout)?.ticket;
    if (!isTicket(ticket)) return false;
    // Neither argv nor command diagnostics may contain the header or the response.
    const result = await host.exec(
      [...curl, "-X", "POST", "-H", "@-", `${proxy}/webapp/window-session`],
      { stdin: `X-Hermes-Window-Ticket: ${ticket}\n` },
    );
    return result.code === 0 && JSON.parse(result.stdout)?.token === token;
  } catch {
    return false;
  }
}

type LaunchFetch = (url: string, init: RequestInit) => Promise<Response>;

export function launchHandler(host: Host, http: LaunchFetch = fetch) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const native = request.headers.get("X-Hermetic-Launch") === "1";
    if (
      request.method !== "GET" ||
      (native && url.pathname !== "/") ||
      !/^\/(?!api\/|webapp\/|auth\/|assets\/)(?:[\w-]+\/)*[\w-]*$/.test(url.pathname)
    )
      return new Response(null, { status: 404 });
    const unavailable = () => new Response("Dashboard sign-in unavailable", { status: 503, headers });
    try {
      const token = await dashboardToken(host);
      if (!token) return unavailable();
      const response = await http(ticketUrl, {
        method: "POST",
        headers: { Origin: origin, "X-Hermes-Session-Token": token },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        return unavailable();
      }
      const { ticket } = (await response.json()) as { ticket?: unknown };
      if (!isTicket(ticket)) return unavailable();
      if (native) {
        return Response.json(
          { ticket },
          {
            headers: { ...headers, "Content-Type": "application/vnd.hermetic.ticket+json" },
          },
        );
      }
      // Keep the ticket out of request URLs, logs and browser history. The
      // upstream launch page consumes the fragment and replaces its location.
      const fragment = new URLSearchParams({ ticket, query: url.search });
      return new Response(null, {
        status: 302,
        headers: {
          ...headers,
          Location: `/webapp/launch#${fragment}`,
          // Only skips the redirect on the return trip. It grants no access.
          "Set-Cookie": `hermetic_open=${url.pathname}; Max-Age=30; Path=/; Secure; HttpOnly; SameSite=Lax`,
        },
      });
    } catch {
      // A response, exception or redirect can contain either credential.
      return unavailable();
    }
  };
}

export function serveDashboardLaunch(host: Host) {
  return serveGroupSocket(host, HERMES_LAUNCH_SOCKET, "www-data", launchHandler(host));
}
