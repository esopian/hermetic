/**
 * The peer protocol: the two raw transports Bot Mode drives a box with.
 *
 * `botModeRest` is the dashboard's authenticated JSON API and `botModeRpc` is
 * one request on a socket that is closed again immediately. Both are
 * deliberately shapeless — they carry a method and a payload and hand back
 * whatever the box answered, because the Bot Mode surface in `bot-mode.ts`
 * owns the schemas and this module owns only the round trip.
 *
 * The HTTP status mapping is part of the contract: 404 is `NOT_FOUND`, 409 is
 * `CONFLICT`, 403 is `FORBIDDEN`, anything else is `CHAT_PROTOCOL`.
 */
import { checkAbort } from "../../abort.ts";
import { HermeticError } from "../../errors.ts";
import {
  CHAT_ERROR_CODES,
  chatError,
  DIRECT_DIAL_HEADERS,
  type BoxAddress,
  type HermesChatOptions,
} from "./hermes-chat-types.ts";
import type { ChatConnection } from "./hermes-chat-connect.ts";
import type { RequestPool } from "./hermes-chat-pool.ts";
import { discardBody, record, stripToken, timedRead } from "./hermes-chat-wire.ts";

/** What `createChatPeer` needs, and nothing more. */
export interface ChatPeerDeps {
  connection: ChatConnection;
  /**
   * The shared request socket (`hermes-chat-pool.ts`), when the caller wants
   * one. Explicit rather than implicit: a peer handed no pool keeps the
   * original behaviour exactly — one socket per RPC, dialled and closed — and
   * every other transport in the adapter is untouched either way.
   */
  pool?: RequestPool | undefined;
}

export function createChatPeer(deps: ChatPeerDeps) {
  const conn = deps.connection;

  async function botModeRest(
    box: BoxAddress,
    method: string,
    path: string,
    body?: unknown,
    opts: HermesChatOptions & { detail?: boolean } = {},
  ): Promise<unknown> {
    if (!path.startsWith("/api/") || path.startsWith("//"))
      throw new HermeticError("VALIDATION", "Invalid dashboard path");
    // Only a read is cut off: a write that timed out may still have landed.
    if (method !== "GET") return exchange(box, method, path, body, opts);
    return timedRead(box.instance, opts.signal, (signal) =>
      exchange(box, method, path, body, { ...opts, signal }),
    );
  }
  async function exchange(
    box: BoxAddress,
    method: string,
    path: string,
    body: unknown,
    opts: HermesChatOptions & { detail?: boolean },
  ): Promise<unknown> {
    const cached = conn.cached(box);
    let tok = await conn.token(box, opts.signal);
    for (let attempt = 0; ; attempt++) {
      let response: Response;
      try {
        response = await conn.fetch(new URL(path, box.baseUrl), {
          method,
          redirect: "error",
          headers: {
            ...DIRECT_DIAL_HEADERS,
            "X-Hermes-Session-Token": tok,
            "Content-Type": "application/json",
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: opts.signal ?? null,
        });
      } catch {
        checkAbort(opts.signal, "Bot Mode");
        throw chatError(CHAT_ERROR_CODES.UNREACHABLE, `${box.instance}: dashboard request failed`);
      }
      if (response.status === 401 && cached && attempt === 0) {
        discardBody(response);
        conn.invalidate(box);
        tok = await conn.token(box, opts.signal);
        continue;
      }
      if (!response.ok) {
        // Opt-in (kanban): a refused write's FastAPI `detail` says why, e.g.
        // "blocked by parent(s) not done", and a 404's names the task ("task
        // t_… not found") so a deleted card reads apart from a missing board.
        // Everyone else keeps the bare status.
        let why = "";
        if (opts.detail && [400, 404, 409].includes(response.status)) {
          const detail = record(await response.json().catch(() => null)).detail;
          if (typeof detail === "string") why = `: ${stripToken(detail, tok)}`;
        } else discardBody(response);
        throw new HermeticError(
          response.status === 404
            ? "NOT_FOUND"
            : response.status === 409
              ? "CONFLICT"
              : response.status === 403
                ? "FORBIDDEN"
                : "CHAT_PROTOCOL",
          `${box.instance}: dashboard ${method} failed (HTTP ${response.status})${why}`,
        );
      }
      try {
        return await response.json();
      } catch (error) {
        checkAbort(opts.signal, "Bot Mode");
        // Older dashboards return SPA HTML for absent routes. Archive uses
        // SyntaxError to detect that case; the parser's excerpt can contain a token.
        if (error instanceof SyntaxError) throw new SyntaxError("Dashboard did not return JSON");
        throw chatError(CHAT_ERROR_CODES.PROTOCOL, `${box.instance}: dashboard did not return JSON`);
      }
    }
  }
  async function botModeRpc(
    box: BoxAddress,
    method: string,
    params: Record<string, unknown>,
    opts: HermesChatOptions & { deadlineMs?: number } = {},
  ) {
    if (deps.pool) return deps.pool.request(box, method, params, opts);
    const rpc = await conn.connect(box, opts.signal);
    try {
      return await rpc.request(method, params, opts.deadlineMs, { signal: opts.signal });
    } finally {
      rpc.close();
    }
  }
  return { botModeRest, botModeRpc };
}
