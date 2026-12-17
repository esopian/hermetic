/**
 * Connection and auth: the box's dashboard session token, the cache that holds
 * it, and the socket dialled with it.
 *
 * Every other module of the adapter reaches a box through this one, which is
 * why the token cache lives here and nowhere else. Two rules it owns:
 *
 * - a *cached* token that is refused is worth one re-scrape, and a freshly
 *   scraped one that is refused is not (see `connect`);
 * - transport errors can contain credentials, so never echo them (see `dial`).
 */
import { checkAbort } from "../../abort.ts";
import {
  CHAT_ERROR_CODES,
  chatError,
  DIRECT_DIAL_HEADERS,
  type BoxAddress,
  type ChatFetch,
  type HermesChatDeps,
  type HermesChatOptions,
} from "./hermes-chat-types.ts";
import { readRpc, type Rpc } from "./hermes-chat-rpc.ts";
import {
  describe,
  discardBody,
  isHermeticCode,
  originOf,
  rec,
  socketUrl,
  timedRead,
} from "./hermes-chat-wire.ts";
import { TapSlot, type TapSource } from "./hermes-chat-devtap.ts";
import { REDACTED } from "../chat-redact.ts";

/** `window.__HERMES_SESSION_TOKEN__="…"`, as the SPA HTML writes it. */
const TOKEN_IN_HTML = /__HERMES_SESSION_TOKEN__\s*=\s*["']([^"']+)["']/;
const TICKET_TYPE = "application/vnd.hermetic.ticket+json";

function validToken(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && !/[\r\n]/.test(value);
}

/** What `createChatConnection` needs, and nothing more. */
export interface ChatConnectionDeps {
  fetch: ChatFetch;
  localToken?: HermesChatDeps["localToken"];
  openSocket: HermesChatDeps["openSocket"];
  /** How long to wait for a reply, resolved by the caller from `slotWaitMs`. */
  waitMs: number;
  /** The developer tools' capture; absent, no socket carries a `TapSlot`. */
  devtap?: TapSource | undefined;
}

/** One box's reachability, shared by every module that talks to one. */
export interface ChatConnection {
  /** The injected `fetch`, so an authenticated read need not be handed two deps. */
  fetch: ChatFetch;
  /** Whether the token about to be used came from the cache rather than the box. */
  cached(box: BoxAddress): boolean;
  /** The cached token, scraping one if there is none. */
  token(box: BoxAddress, signal: AbortSignal | undefined): Promise<string>;
  /** Forget this box's token, after the box refused it. */
  invalidate(box: BoxAddress): void;
  /** A freshly scraped token, which also refreshes the cache. */
  freshToken(box: BoxAddress, opts?: HermesChatOptions): Promise<string>;
  /** An open JSON-RPC socket, retrying once if a cached token was stale. */
  connect(box: BoxAddress, signal: AbortSignal | undefined): Promise<Rpc>;
}

export function createChatConnection(deps: ChatConnectionDeps): ChatConnection {
  const waitMs = deps.waitMs;
  /**
   * One token per box, remembered until it stops working.
   *
   * Caching matters more than it looks: without it every `swarm`, `sessions`
   * and `history` call costs an extra HTML fetch, and a rail that polls a
   * thirteen-box fleet would fetch the SPA thirteen times a tick. Invalidating
   * on a refused connection matters more still — the token dies with the
   * dashboard process, so a cache with no invalidation path breaks permanently
   * the first time a box restarts.
   */
  const tokens = new Map<string, string>();

  async function scrapeToken(
    box: BoxAddress,
    signal: AbortSignal | undefined,
    tap?: TapSlot,
  ): Promise<string> {
    const token = await timedRead(box.instance, signal, (s) => scrapeOnce(box, s)).catch(
      (e: unknown) => {
        tap?.conn("token.scrape", { url: box.baseUrl, error: describe(e) }, "in");
        throw e;
      },
    );
    // The value never reaches a record, whatever the redaction setting says.
    tap?.conn("token.scrape", { url: box.baseUrl, found: true, token: REDACTED }, "in");
    return token;
  }

  /** Both hops share the caller's deadline. Never forward a ticket to a redirect target. */
  async function launch(box: BoxAddress, signal: AbortSignal, ticket?: string): Promise<Response> {
    checkAbort(signal, "chat token scrape");
    let res: Response;
    try {
      const url = ticket ? new URL("/webapp/window-session", box.baseUrl).href : box.baseUrl;
      res = await deps.fetch(url, {
        method: ticket ? "POST" : "GET",
        headers: ticket
          ? { ...DIRECT_DIAL_HEADERS, "X-Hermes-Window-Ticket": ticket }
          : { ...DIRECT_DIAL_HEADERS, "X-Hermetic-Launch": "1" },
        redirect: "error",
        signal,
      });
    } catch {
      checkAbort(signal, "chat token scrape");
      throw chatError(CHAT_ERROR_CODES.UNREACHABLE, `${box.instance}: dashboard did not answer`, {
        instance: box.instance,
      });
    }
    if (!res.ok || res.redirected) {
      discardBody(res);
      throw chatError(
        CHAT_ERROR_CODES.UNREACHABLE,
        !ticket && res.status === 403
          ? `${box.instance}: dashboard answered HTTP 403. Sign in to Tailscale with a personal account allowed to reach this box.`
          : `${box.instance}: dashboard answered HTTP ${res.status}`,
        { instance: box.instance, status: res.status },
      );
    }
    return res;
  }

  async function scrapeOnce(box: BoxAddress, signal: AbortSignal): Promise<string> {
    checkAbort(signal, "chat token scrape");
    if (deps.localToken) {
      let local: string | null;
      try {
        local = await deps.localToken();
      } catch {
        checkAbort(signal, "chat token scrape");
        throw chatError(
          CHAT_ERROR_CODES.NO_TOKEN,
          `${box.instance}: local dashboard token unavailable`,
        );
      }
      checkAbort(signal, "chat token scrape");
      if (local !== null) {
        if (validToken(local)) return local;
        throw chatError(CHAT_ERROR_CODES.NO_TOKEN, `${box.instance}: invalid local dashboard token`);
      }
    }
    const res = await launch(box, signal);
    const type = res.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    let token: unknown;
    if (type === TICKET_TYPE) {
      // Never parse an invalid ticket as legacy HTML or expose JSON parser diagnostics.
      const ticket = rec(await res.json().catch(() => null))?.ticket;
      checkAbort(signal, "chat token scrape");
      if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(ticket))
        throw chatError(CHAT_ERROR_CODES.NO_TOKEN, `${box.instance}: invalid dashboard launch ticket`);
      const exchange = await launch(box, signal, ticket);
      token = rec(await exchange.json().catch(() => null))?.token;
    } else {
      token = TOKEN_IN_HTML.exec(await res.text().catch(() => ""))?.[1];
    }
    checkAbort(signal, "chat token scrape");
    if (!validToken(token)) {
      throw chatError(
        CHAT_ERROR_CODES.NO_TOKEN,
        `${box.instance}: no session token from the dashboard`,
        { instance: box.instance },
      );
    }
    return token;
  }

  async function token(
    box: BoxAddress,
    signal: AbortSignal | undefined,
    tap?: TapSlot,
  ): Promise<string> {
    const cached = tokens.get(box.baseUrl);
    if (cached) return cached;
    const fresh = await scrapeToken(box, signal, tap);
    tokens.set(box.baseUrl, fresh);
    return fresh;
  }

  /**
   * The interface's `token`: scrape now, and let the cache learn from it.
   *
   * It bypasses the cache on the way in and refreshes it on the way out, so
   * `agent desktop` both answers with a token that was valid a moment ago and
   * leaves the rail holding the same one rather than a dead entry.
   */
  async function freshToken(box: BoxAddress, opts: HermesChatOptions = {}): Promise<string> {
    const scraped = await scrapeToken(box, opts.signal);
    tokens.set(box.baseUrl, scraped);
    return scraped;
  }

  /** Opens the socket, retrying once with a freshly scraped token if the first is stale. */
  async function connect(box: BoxAddress, signal: AbortSignal | undefined): Promise<Rpc> {
    checkAbort(signal, "chat connect");
    const hadCached = tokens.has(box.baseUrl);
    const tap = deps.devtap ? new TapSlot(deps.devtap, box.instance) : undefined;
    try {
      return await dial(box, await token(box, signal, tap), signal, tap);
    } catch (e) {
      // Only a *cached* token is worth a retry. A token scraped one line ago
      // that is already refused is a box saying no for some other reason, and
      // retrying would turn one failure into two round trips and the same
      // failure.
      if (!hadCached || isHermeticCode(e, CHAT_ERROR_CODES.NO_TOKEN)) throw e;
      tokens.delete(box.baseUrl);
      checkAbort(signal, "chat connect");
      tap?.conn("token.stale", { url: box.baseUrl });
      return await dial(box, await token(box, signal, tap), signal, tap);
    }
  }

  /** The factory and `opened` can both fail with the URL, including a percent-encoded token. */
  async function dial(
    box: BoxAddress,
    tok: string,
    signal: AbortSignal | undefined,
    tap?: TapSlot,
  ): Promise<Rpc> {
    const url = socketUrl(box.baseUrl, tok);
    const safeUrl = `${url.split("?")[0]}?token=[redacted]`;
    tap?.conn("dial", { url: safeUrl, headers: DIRECT_DIAL_HEADERS });
    let rpc: Rpc | undefined;
    try {
      const socket = deps.openSocket(url, { signal, headers: DIRECT_DIAL_HEADERS });
      rpc = readRpc(socket, waitMs, box.instance, {}, tap);
      await socket.opened;
      tap?.conn("open", { origin: originOf(box.baseUrl) }, "in");
    } catch {
      tap?.conn("dial.refused", { url: safeUrl }, "in");
      rpc?.close();
      checkAbort(signal, "chat connect");
      throw chatError(
        CHAT_ERROR_CODES.UNREACHABLE,
        `${box.instance}: chat socket refused by ${originOf(box.baseUrl)} (${safeUrl})`,
        { instance: box.instance },
      );
    }
    return rpc;
  }

  const cached = (box: BoxAddress): boolean => tokens.has(box.baseUrl);

  const invalidate = (box: BoxAddress): void => {
    tokens.delete(box.baseUrl);
  };

  return { fetch: deps.fetch, cached, token, invalidate, freshToken, connect };
}
