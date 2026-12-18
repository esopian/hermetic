# Upstream Hermes cross-machine bot peering: research notes

Source: NousResearch/hermes-agent cloned to /tmp/hermes-peer-research/src, checked out at tag `v2026.9.24`
(commit f97608f178d1, 2026-09-24). All `file:line` citations below are at that tag unless noted.
Docs read: the local copies in `website/docs/` at the same tag (they match the live site pages
`user-guide/bot-mode`, `reference/cli-commands#hermes-peer`, `user-guide/multi-profile-gateways`,
`user-guide/messaging/{a2a,relay}`), plus the live bot-mode page via WebFetch.
Nothing from the repo was executed.

Newer tags: latest releases are `v0.22.1`, `v0.22.2` (2026-10-15/16; the tag scheme changed; `v2026.9.24` is an
ancestor of `v0.22.2`, 12,940 commits later). Between `v2026.9.24` and `v0.22.2`:
`hermes_cli/subcommands/peer.py` is byte-identical; `bot_mode_probe.py` only adds model-capability and
platform-toolset terms to the capability fingerprint (plus `hermes_yaml`/utf-8-sig reading); `bot_mode_dm.py` adds
a 30-minute cap on the live-owner wait and a "connection-qualified `x@conn` goes to relay first" rule;
`hosted_room_peer.py` only deletes a compat block. `api_server.py` changed by ~1000 lines (not audited line by line,
the auth model shown below is the one at the pin). Net: peering semantics did not change.

---------------------------------------------------------------------------------------------------

## 1. `hermes peer` CLI: where it lives and what it writes

Implementation: `hermes_cli/subcommands/peer.py` (476 lines), wired as `cmd_peer` (peer.py:397) via
`build_peer_parser` (peer.py:423).

| subcommand | behaviour | cite |
|---|---|---|
| `add <name> --url U [--key K] [--note T]` (alias `set`) | lowercases name, validates, writes `bot_peers.<name> = {url, note?}` to config.yaml, writes key to `.env` via `save_env_value` | peer.py:225-248 |
| `list` / `ls` | prints `name<TAB>url<TAB>[key set / NO KEY (...)] — note` | peer.py:263-273 |
| `remove` / `rm` | pops the entry from `bot_peers`; **leaves** the `.env` key | peer.py:251-260 |
| `dm <peer>[/<agent>] [msg]` | synchronous: find-or-create remote "Bot Chat" session, one turn, prints reply; 600 s HTTP timeout (`DM_TIMEOUT_S`) | peer.py:345-389, 28 |
| `run <target> [msg] [--idempotency-key K]` | async via Runs API; prints run_id/session_id/idempotency_key | peer.py:312-342 |
| `status <target> <run_id>` / `stop <target> <run_id>` | `GET /v1/runs/{id}` / `POST /v1/runs/{id}/stop` | peer.py:276-298 |

Message body comes from the positional arg, else stdin if not a TTY (peer.py:183-187).

### Config schema written

```yaml
bot_peers:            # top-level key in the *user* config.yaml (NOT in DEFAULT_CONFIG)
  spark:
    url: http://spark.lan:8377     # rstrip("/"); must start with http:// or https://
    note: optional free text       # only present when --note given
```

Only two fields exist: `url` (required, peer.py:173, 235) and `note` (optional). `note` is shown by `peer list` only; it is
**not** injected into any prompt. No other fields (no key, no description, no profile list) are read anywhere
(`git grep bot_peers` hits only peer.py, bot_mode_dm.py:253 (comment), bot_mode_probe.py:212).
`save_config` is called on the full merged config (peer.py:44-49); the managed layer's keys are stripped on save
(`hermes_cli/config.py:2380`).

### Key env naming and name rules

- Peer name regex: `^[a-z0-9][a-z0-9_-]{0,63}$` (peer.py:24); `add` lowercases the input first (peer.py:226-227).
- Key env var: `HERMES_PEER_<NAME>_KEY` where NAME = `name.upper().replace('-', '_')` (peer.py:32-33).
  So `my-box` -> `HERMES_PEER_MY_BOX_KEY`. Collision: `a-b` and `a_b` map to the **same** env var.
- Profile suffix regex (the part after `/`): `^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$` (peer.py:25).
- Key lookup: `agent.secret_scope.get_secret(env_name)` (profile-scoped `.env` overlay, falls back to process
  `os.environ` on single-profile gateways), else raw `os.environ` (peer.py:52-62; `agent/secret_scope.py:200-228`).
  So the key can live in `$HERMES_HOME/.env` or in the process environment (systemd `EnvironmentFile`).
- If the entry is hand-written in config.yaml, the key must be a lowercase slug: `_resolve_peer_target` does an exact
  `.get(peer_name)` with no lowercasing (peer.py:171-174), while `message_agent` lowercases bare targets
  (bot_mode_dm.py:245-246).

### Hot reload

No restart. `hermes peer` reads config on every invocation (`load_config()`, mtime-signature cached,
`hermes_cli/config.py:2028`, 2300-2325). The prompt-side roster is refreshed through the **capability epoch**: the
Bot Chat system prompt embeds a 12-hex digest that includes `_peers(root)` (bot_mode_probe.py:395); when the digest
differs from disk the prompt is rebuilt on the next message (bot_mode_probe.py:325-420, doc bot-mode.md:~273). So adding
or removing a `bot_peers` entry takes effect on each Bot Chat's next turn, gateway restart not required.

### Can `bot_peers` be written directly to config.yaml? Yes, with one trap

The CLI is just a YAML read-modify-write; nothing else (no DB, no registration call). Writing
`bot_peers` + the `.env` key by hand is equivalent. **Trap (managed config split):** two readers see different config:

1. `hermes peer dm/list/...` use `load_config()` = DEFAULT_CONFIG + user `config.yaml` + **managed overlay**
   (`/etc/hermes/config.yaml`, `HERMES_MANAGED_DIR`) + `${ENV}` expansion (`config.py:2028-2032, 2317`;
   `website/docs/user-guide/managed-scope.md`).
2. The roster/protocol probe and `message_agent`'s peer detection use `_peers(root)`, which opens
   `<hermes root>/config.yaml` **raw** with `yaml.safe_load` (bot_mode_probe.py:208-215). No managed overlay, no env
   expansion, and for a named profile it is the *root* install's config.yaml, whereas the CLI that `message_agent`
   spawns runs with `-p <self profile>` and reads *that profile's* config (bot_mode_dm.py:218-221, 253-263).

Consequence: `bot_peers` placed only in the managed `/etc/hermes/config.yaml` would let `hermes peer dm` work but the agent
would never be told about the peers and `message_agent("spark/x")` would answer "No teammate named ...". Put `bot_peers`
in the user config.yaml at the Hermes root (and, for a non-default profile, also in that profile's config.yaml).
For hermetic's single default profile that is just `$HERMES_HOME/config.yaml`.

---------------------------------------------------------------------------------------------------

## 2. HTTP calls a peer call makes (and ports, auth, `/p/<profile>/`)

All requests go through `_request` (peer.py:65-88): header `Authorization: Bearer <key>`, `Content-Type: application/json`,
`User-Agent: hermes-peer-dm`; uses `open_credentialed_url`, which strips the Authorization header on a cross-origin
redirect (peer.py:76-80). Response must be a JSON object.

Base URL = `bot_peers.<peer>.url`, plus `/p/<urlquote(profile)>` when the target is `<peer>/<profile>` (peer.py:91-96).

`peer dm` (peer.py:345-389):
1. `GET {base}/api/sessions?limit=200&title=Bot%20Chat&include_hidden=1` (peer.py:110-115). Server honours
   `include_hidden` only together with an exact `title` filter and un-archives a reaped Bot Chat
   (`api_server.py:2889-2942`).
2. If none: `POST {base}/api/sessions` body `{"title":"Bot Chat","source":"bot_peer_dm"}` (peer.py:123-125;
   server `api_server.py:2944`). Title is unique, so this is create-once.
3. `POST {base}/api/sessions/{id}/chat` body `{"message": <text>, "author": {...}}` (peer.py:349-351;
   server `api_server.py:3371-3414`). Returns `{"object":"hermes.session.chat.completion","message":{"content":...}}`; the
   reply text returned to the caller is `message.content`.
   If the peer's Bot Chat is open in a Desktop, the server hands the turn to it and may answer
   `hermes.session.chat.queued` (peer.py:368-375; `api_server.py:3282`).

`peer run` additionally calls `GET {base}/v1/capabilities` (durability probe, peer.py:190-202) and
`POST {base}/v1/runs` body `{"input", "session_id", "author"}` with `Idempotency-Key` header (peer.py:325-328).

Ports/binding: the API server is an env-driven platform: `API_SERVER_ENABLED`, `API_SERVER_KEY`, `API_SERVER_HOST`
(default `127.0.0.1`), `API_SERVER_PORT` (default **8642**), also `platforms.api_server.extra.{host,port,key}` in
config (`api_server.py:204-219, 1177`; `hermes_cli/config_defaults.py:3074-3093`). The docs example uses :8377 only as a
sample. For a tailnet peer the receiving gateway must bind a non-loopback address (or sit behind `tailscale serve`);
upstream logs a warning when it is network-accessible and `terminal.backend` is `local` (`api_server.py:4264-4276`).

`/p/<profile>/` routing: every route in `_http_route_table` (api_server.py:1587-1634) is also registered under
`/p/{profile}` (api_server.py:4250-4252). `_resolve_request_profile` (api_server.py:1516-1530): with
`gateway.multiplex_profiles` off, the prefix is accepted only if it names the profile the gateway itself serves, anything
else is 404 (fail closed); with multiplexing on, only profiles in `profiles_to_serve()`. On `/p/<non-default>/` the
expected bearer token is that **profile's own** `API_SERVER_KEY` (api_server.py:1404-1420; docs
multi-profile-gateways.md:436, 663), and a profile with no usable key gets 401 rather than inheriting the default key
(api_server.py:1428-1442). The default profile's key is `self._api_key` (api_server.py:1177).

---------------------------------------------------------------------------------------------------

## 3. Inbound authentication/authorisation on the receiving gateway

**There is no peer allowlist and no peer identity.** The receiver does not know a "peer" exists. A peer call is an
ordinary API-server request authenticated by one bearer token:

- `_check_auth` (api_server.py:1428-1450): compares `Authorization: Bearer <token>` (constant-time) against exactly one
  expected key (`API_SERVER_KEY`, or the per-profile one under `/p/`). One key per gateway/profile. There is no list of
  keys, no scopes, no per-caller keys, no key rotation overlap.
- Startup guard: gateway refuses to start the API server without a key of >= 16 chars that is not a placeholder
  (api_server.py:4184-4212; `gateway/config.py:538-548`). Required even on loopback.
- Key sources: `API_SERVER_KEY` env/.env or `platforms.api_server.extra.key`.

**What the key grants (full API, not just messaging).** Route table (api_server.py:1587-1634), all behind that one key:
chat completions / responses, `GET/POST/PATCH/DELETE /api/sessions[/{id}]`, `/api/sessions/{id}/messages` (read **any**
session transcript), `/fork`, `/chat`, `/chat/stream`, `/model`; `/v1/runs`; **`/api/jobs` CRUD + run (cron jobs: durable
scheduled agent work)**; `/v1/skills`, `/v1/toolsets`, `/v1/models`, `/api/model/options`, `/v1/capabilities`,
`/health/detailed`, artifacts upload/download, browser-control, room-member invitation minting. Chat requests may carry
`system_message`/`instructions` (an ephemeral system prompt override), model/provider overrides, and
`X-Hermes-Session-Key` (api_server.py:3145-3200). The agent turn runs with the gateway's `api_server` toolset on the host
(`/v1/capabilities` literally says "tools execute on the API-server host"; api_server.py:2352-2368), and the upstream
startup warning says a guessable key "is remote code execution" with a local terminal backend (api_server.py:4195-4210,
4264-4276). **Possession of the key = remote agent/terminal access to that box as the hermes user, plus read of all its
sessions.**

Other facts relevant to trust:
- `author` in the body is client-asserted and "only labels memory" (api_server.py:658-666); the peer sends
  `{"id": "bot:<hostname>/<profile>", "name": <handle>, "is_bot": true}` (bot_mode_dm.py:241, 251-252;
  `agent/turn_author.py:41-55`). Hostname is the sender's `socket.gethostname()` (distinct hostnames matter).
- Inbound message text is wrapped by the **sender's** tool as `Message from 🤖 <display name> (@<handle>): ...`
  (bot_mode_dm.py:238); the receiver just sees user text with that prefix. Any key holder can forge it.
- `GET /health` is unauthenticated; everything else needs the key. `POST /api/platforms/{platform}/events` and
  `/api/cron/fire` use other verifiers (api_server.py:1618-1621).
- Per-peer scoped tokens and a trusted-peer allowlist exist only in the **A2A plugin** (section 8), not here.

Security implication for hermetic: treat each box's `API_SERVER_KEY` as root-equivalent on that box. A full mesh
(every agent holds every other agent's key) means one compromised agent compromises all of them; the same key cannot be
narrowed. Mitigations available upstream: bind only to the tailnet interface / use tailscale ACLs, use a distinct key
per box (never one shared fleet key), run `terminal.backend: docker`, set `approvals.mode`, or use A2A with per-peer tokens
and `A2A_TRUSTED_PEERS` instead.

---------------------------------------------------------------------------------------------------

## 4. Bot Mode: protocol injection, roster, `message_agent`

Master switch `agent.bot_mode_protocol` (default on; `hermes_cli/config_defaults.py`, `agent/agent_init.py:1381`,
`agent/system_prompt.py:702`; doc bot-mode.md:~176-200). Two further gates (bot_mode_probe.py:117-129, 29-31; doc
bot-mode.md:186-210):

1. The session title is exactly `Bot Chat` (`BOT_CHAT_TITLE`). The prompt part is built only for that title
   (`agent/system_prompt.py:343-362`).
2. At least one profile on the install has `ui_meta: {hermes-bots: {}}` in `profile.yaml` (`is_bot_mode_managed`,
   bot_mode_probe.py:125-129). Desktop writes it; **no CLI writes it**, so headless boxes must write it by hand
   (`$HERMES_HOME/profile.yaml` for the default profile, `profiles/<name>/profile.yaml` otherwise). The `Bot Chat`
   session is created by `hermes -p <bot> chat -c "Bot Chat" --create-if-missing`; `hermes peer dm` also creates it
   remotely (peer.py:118-143).

If either gate fails the receiving agent still answers the HTTP turn, but its prompt has no roster/protocol and it has
no `message_agent` tool (bot_mode_dm.py:120-134; the tool is injected, never registered in a toolset).

### What gets injected (bot_mode_probe.py:268-305)

Section `## Messaging other agents`: how to use `message_agent`, fire-and-forget semantics, attribution, "You are
`@<handle>`", then a bullet per **local** teammate (`@handle — display_name — title — profile description`, <=160 chars
from `profile.yaml`; bot_mode_probe.py:142-157, 274), then:

- `_remote_paragraph` (234-250): agents on other Desktop-connected machines (the relay roster, section 7).
- `_peer_paragraph` (253-265): **only** "this install also has peer gateways registered (`spark`, `homelab`). Message an
  agent on a peer ... `message_agent` with target `"<peer>/<agent-name>"` (or `"<peer>"` alone for the peer's main agent).
  Run `hermes peer list`".

So for peers the agent learns **peer names only**: no URL, no note, no profile names, no roles, no descriptions.
It does not learn who lives on a peer; it must be told (SOUL.md / a skill / memory) or ask `hermes peer list`.

### `message_agent` (tools/bot_mode_dm.py)

Schema 64-117: `target` (string), `message` (string, <=16,000 chars, line 43). Target resolution (198-283):
1. Strip leading `@` (234).
2. **Peer first**: matches `^<peer>/<agent>$` (`_PEER_TARGET_RE`, line 54, peer part lowercase slug, agent part
   `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`) or a bare name that is in `bot_peers` (244-246). Unknown peer name ->
   `No registered peer named` error listing roster + peers (248). Runs
   `<venv>/hermes -p <self profile> peer dm <peer>[/<agent>]` with the message on stdin in a background process
   (261-263) with author `bot:<hostname>/<profile>` (251-252).
3. Local: exact profile folder id (case-insens), `hermes` -> `default`, else friendly name/`display_name`/Bot Mode
   title or its `@slug` (167-184). Ambiguous friendly name -> refused.
4. Not local (or same name as self) -> **relay roster** (`x@conn` forms, `_try_relay_delivery`, 286-331).

Return value is a JSON ack `{status:"queued", delivery_id, to, reply_delivery: "notification"|"poll", process_id}`
(630-688). Reply arrives later as the background process's completion notification (stdout of `peer dm`), or via
`process(action="wait")` when the sender is an api_server session (`reply_delivery: poll`, 661-679, 697-730).

`teammates` vs `peers` are the two lists in the structured error payload (`_err`, 187-195): `teammates` = local
handles (excluding self), `peers` = names from `bot_peers`.

### Over the same HTTP API? Symmetric?

- Yes: a peer `message_agent` is literally `hermes peer dm`, i.e. the `/api/sessions...` calls in section 2, so peering
  rides the stock api_server (peer.py docstring lines 3-5: "its stock API is the transport (no new server surface)").
- The **reply is the HTTP response** of `POST /api/sessions/{id}/chat` (`message.content`). The receiver does **not** need
  the sender registered as a peer for the sender to get the answer.
- Peering is **not symmetric**: `A -> B` needs only `bot_peers.B` + B's key on A, and nothing on B except its API server
  and Bot Chat. For B's agents to *initiate* messages to A, B needs `bot_peers.A` + A's key (and A needs the API server on
  an address B can reach). A full mesh of N boxes = N*(N-1) peer entries and N*(N-1) key placements (keys are per
  target, each box holds the other N-1 keys).
- Wrinkle: the receiving agent's protocol text says to reply to `Message from 🤖 name (@handle)` "via message_agent to
  their handle" (bot_mode_probe.py:295-299), but the prefix carries a **bare handle** with no peer/host qualification,
  so a receiver that follows that instruction would look for a *local* `@handle` and fail unless it also has the sender
  registered as `<peer>/<handle>`. In practice the sync HTTP reply makes this unnecessary for request/response, but
  agent-to-agent threads (B messaging A back later) require symmetric registration and agents must be told to use
  `<peer>/<handle>`. Sender hostname appears only in the hidden `author.id`.
- Containment: `message_agent` exists only in Bot Chat sessions of a managed install; never in group-room member
  sessions, regular chats, or CLI sessions (docs bot-mode.md:~182).
- Concurrency: the receiving gateway has a concurrency cap (`_concurrency_limited_response`, api_server.py:3375-3378).
  A busy open Desktop Bot Chat turns the call into `queued` (peer.py:368-375). Failed turns are retried once
  server-side (api_server.py:3392-3401). Silence tokens (`[SILENT]`, `NO_REPLY`) come back as empty replies
  (peer.py:384-386).

---------------------------------------------------------------------------------------------------

## 5. Rooms / group chats

Yes, upstream Bot Mode has rooms ("Groups and group chats", bot-mode.md:97-165): 2-6 Bots, up to 3 serial rounds, max 10
messages per send, speaking is voluntary, `@name`/`@user`/`@all`/`@everyone`, stop-word holds, per-member hidden
session titled `Group: <room> · <thread>` with source `bot_room`
(`gateway/platforms/api_server_room_dispatch.py:17-48`).
Rooms are a **Desktop-first** feature, with a headless driver bolted on:

- Same-gateway rooms: the gateway's durable "hosted room driver" runs turns when Desktop is closed. Started by the
  messaging gateway (`gateway/run_startup.py:792-799`) and by `hermes serve/dashboard` (`hermes_cli/web_server.py:191`).
  State in `shared-state.db` under the Hermes root.
- Cross-machine rooms: bot-mode.md:~145 says members can be on different gateways ("Rooms can span machines"),
  each member's turns run on its own gateway/machine; mentions disambiguate as `@name-device`.
  Implemented as **RoomLink** (protocol v2): the room's home gateway dispatches each member turn over HTTP to the
  member's gateway using a short-lived HMAC-signed *room grant* (`Authorization: HermesRoom <token>`), not the API key.
  `gateway/hosted_room_peer.py` (grant/dispatch types), `hosted_room_links.py`,
  `tui_gateway/hosted_room_peer_http.py` (client), `gateway/platforms/api_server_room_grants.py` and
  `api_server_room_dispatch.py` (server side: `POST /v1/room-members/invitations`, `GET .../capabilities`,
  `POST .../grants/refresh|revoke`, and `POST /v1/runs` with a `hosted_room_dispatch` body).
  - Setup flow: (a) on each member's gateway mint a grant, either HTTP `POST /v1/room-members/invitations` authenticated
    with that gateway's **API key** (api_server_room_grants.py:111-152) or JSON-RPC `groups.peer.invite`
    (tui_gateway/methods_groups.py:248-277); (b) on the room's home gateway call JSON-RPC `groups.create`
    (methods_groups.py:358) and `groups.peer.register` with `target_url`, `target_profile`, `grant`, `catalog`
    (methods_groups.py:295-341); (c) drive with `groups.send` (methods_groups.py:382). The target runs the member turn with
    its own *execution policy* (`enabled_toolsets` + `approval_mode` + `max_iterations`, digest-pinned;
    gateway/hosted_room_execution_policy.py:1-120), and the home refuses to dispatch if the digest changed.
  - **`validate_room_link_url` requires `https://` unless the host is loopback** (hosted_room_peer.py:322-345). A
    plain `http://100.x.y.z:8642` tailnet URL is rejected for RoomLink, whereas `hermes peer add` accepts http (peer.py:231).
    For rooms, members must be exposed via `tailscale serve` HTTPS (`https://<host>.<tailnet>.ts.net`).
  - **The control plane is JSON-RPC on the dashboard/Desktop backend** (`tui_gateway`, WebSocket `/api/ws` on
    `hermes serve`/`hermes dashboard`, `tui_gateway/ws.py`, `hermes_cli/web_server.py:380`), gated by the dashboard's
    session token, not by the API-server key. `groups.*` is not on the api_server HTTP surface. There is no `hermes
    group` CLI (grep: `groups.create` appears only in methods_groups.py, the generated TS contract, and the contract
    module). Creating/driving a room headlessly therefore means speaking Desktop's JSON-RPC to a `hermes serve`.
  - Room authority lives on one "home" gateway; log replication/promotion across gateways is an operator procedure
    (`groups.replicate`, `groups.promote`, `groups.demote`; doc bot-mode.md:286-348). NAT note: links are direct
    gateway-to-gateway (bot-mode.md:~280).
- Fan-out: the home's driver builds a prompt per member (all room messages since its last turn, <=200 messages /
  32 kB) and dispatches `POST /v1/runs` with `hosted_room_dispatch`; members' replies come back into the room log and
  trigger further rounds.

Conclusion for hermetic: upstream rooms are not "free" for a fleet manager. They need a long-lived home gateway running
the dashboard/`hermes serve` RPC, per-member invitations/grants (re-authorised when execution policy or catalog digest
changes), https URLs, and a separate chat client. If hermetic wants rooms across its own boxes it can either (a) build its
own thin room layer on top of `message_agent`/peer DM (a coordinator agent or hermetic-run fan-out), or (b) drive the
upstream RoomLink RPCs from the laptop app (Desktop-like role). Neither is built today.

---------------------------------------------------------------------------------------------------

## 6. Hot reload / managed config

- `bot_peers` edits: picked up without restart (section 1). Key in `.env`: `get_secret` reads `.env` through a
  signature-checked cache (`agent/secret_scope.py:279-291`), so new/changed keys are seen on the next call.
- API server enable/port/key changes need a gateway restart (the adapter binds at `connect()`).
- Prompt refresh only happens when the Bot Chat is next used (capability epoch), so an agent mid-conversation sees new
  peers on its next message.
- `profile.yaml` `ui_meta.hermes-bots` is read each prompt build (no restart).
- Managed vs user config: see the trap in section 1.

---------------------------------------------------------------------------------------------------

## 7. "Connections" (`x@conn`) / "Hermes Relay": what they are, versus peers

Three different things share similar words:

1. **Connections / Desktop relay (`x@conn`)** is a **Hermes Desktop** feature (Settings -> Connections). The Desktop app holds a
   socket to each registered gateway, periodically pushes the union roster of the *other* connections' agents into each
   gateway (`bot_relay.roster.sync`), and acts as **courier**: `message_agent` queues an envelope file under
   `<root>/bot_relay/outbox/`, the Desktop drains it and delivers to the target gateway
   (`tools/bot_relay.py:1-14`, `tools/bot_mode_dm.py:286-331`). Gateways never see each other's credentials; **nothing
   flows while no Desktop is running** (doc bot-mode.md:~233-241). It is the opposite of peers: peers are
   gateway-to-gateway with no Desktop. Not usable by hermetic unless hermetic implements the Desktop courier role.
   (Mechanically one could write `bot_relay/roster.json` itself, but delivery still needs something draining
   `outbox/`; not recommended.)
2. **Hermes Relay (`website/docs/user-guide/messaging/relay.md`)** is unrelated to bot peering: an experimental
   "connector" that fronts Discord/Telegram/Slack bot credentials; gateway dials out over a WebSocket. Ignore.
3. **Peers (`hermes peer`)**: gateway-to-gateway HTTP via the API server, no Desktop. This is the one for a
   Tailscale fleet.

---------------------------------------------------------------------------------------------------

## 8. Discovery / directory, and the A2A alternative

Peers have **no discovery**: no `/peers`, no agent-card, no profile listing endpoint on api_server (route table
api_server.py:1587-1634 has `/v1/models`, `/v1/skills`, `/v1/toolsets`, `/v1/capabilities`, `/health/detailed`, but no
agents/profiles directory). `/v1/models` under `/p/<profile>/` only returns that profile's model id. The only
"roster" that reaches an agent is:
- local profiles with titles/descriptions (bot_probe `_roster`, bot_mode_probe.py:72-90, 142-157), and
- peer **names** (no metadata).
Therefore a "fleet directory" must be supplied by hermetic: e.g. render it into each agent's SOUL.md / a skill / memory
(`<peer>/<agent>: role`), or into profile descriptions. Note `bot_peers.<x>.note` is never shown to the agent.

**A2A plugin** (`plugins/platforms/a2a/`, docs `user-guide/messaging/a2a.md`) is a different upstream mechanism that does
have discovery and scoped auth:
- Inbound server on `A2A_PORT` (default 9900), `A2A_HOST` (default 127.0.0.1; only widens if a token is set). Enable with
  `gateway.platforms.a2a.enabled: true` (adapter.py; plugin.yaml).
- Public **Agent Card** `GET /.well-known/agent-card.json` with `name` (`A2A_AGENT_NAME`), `description`
  (`A2A_AGENT_DESCRIPTION`), skills derived from enabled toolsets (protocol.py:59-89, adapter.py:195-205, 383-384).
- **Per-peer bearer tokens** `A2A_PEER_TOKENS="alice:tok,bob:tok"` give each caller a name (security.py:33-100), plus an
  allowlist `A2A_TRUSTED_PEERS` / `a2a.trusted_peers` (security.py:39-53, 255-275), 60 req/min rate limit per identity,
  ping-pong cap, audit log `~/.hermes/a2a_audit.jsonl`, inbound text filtered and framed as untrusted, remote peers cannot
  run slash commands.
- Outbound tools `a2a_discover`, `a2a_call`, `a2a_list`, `a2a_history`, `a2a_orchestrate` (toolset `a2a`, off by default;
  `hermes tools enable a2a --platform ...`), peers configured under top-level `a2a_agents: {name: {url, auth:{type:
  bearer, token}, timeout, capabilities: [..]}}` (tools.py:2, 33).
- Differences: A2A is **not** Bot Mode (no roster injection, no `message_agent`, no Bot Chat session); the agent must
  have the a2a toolset and be told the peers exist. Inbound tasks go to a live gateway session. Plain HTTP stdlib server.
  A2A reduces blast radius (token only authorises A2A tasks, not the whole API and not session reads or cron jobs).

---------------------------------------------------------------------------------------------------

## 9. Implications / open risks for hermetic

1. **Blast radius.** `hermes peer` hands out the gateway's single `API_SERVER_KEY`, which is full API (terminal-capable
   agent turns, all session transcripts, cron jobs). No scoping, no per-peer key, no revocation short of rotating the key
   and updating every holder. Use one distinct key per box, rotate by restarting gateway + updating holders, keep
   binding to the tailnet interface only, and consider A2A for least-privilege.
2. **Config location trap** (managed vs raw): `bot_peers` must live in the user `config.yaml` at the Hermes root, because
   the roster probe reads that file raw (bot_mode_probe.py:212) while the CLI uses the merged config. Hermetic's
   "managed/seed split" must put this block on the user side (or both).
3. **Bot Mode gating on headless boxes**: peers are useless to the agent unless `profile.yaml` has
   `ui_meta.hermes-bots: {}` AND a session titled exactly `Bot Chat` exists (on each box that will *send*; the receiver's
   Bot Chat is created on demand by the peer call, but its prompt only has the protocol/`message_agent` if the receiver is
   also marked managed).
4. **One-way by default**: bidirectional agent conversations need bot_peers + keys on both sides, and the reply-to-handle
   wrinkle (bare handle, section 4) means agents should be told to address `<peer>/<agent>`.
5. **Directory**: nothing upstream. Hermetic has to author it (SOUL/skill/profile description) and refresh on fleet change;
   changing `SOUL.md`, `profile.yaml` descriptions, skills, or `bot_peers` bumps the capability epoch and rebuilds the Bot
   Chat prompt once (bot_mode_probe.py:329-402), which costs prompt-cache.
6. **Name rules**: peer names lowercase `[a-z0-9_-]`, <=64, env var upper with `-`->`_` (collisions possible). Agent names after
   `/` are profile ids. Hermetic agent names must map to unique, valid peer slugs.
7. **HTTP vs HTTPS**: `hermes peer` accepts `http://100.x:port`; RoomLink rejects non-loopback http. Tailnet HTTPS
   (`tailscale serve`, which hermetic already enables per memory notes) gives `https://<name>.<tailnet>.ts.net`, usable by
   both. Peer requests do not verify anything beyond TLS and the bearer.
8. **Sync turn semantics**: `peer dm` blocks up to 600 s and caps replies at 16k chars; the agent flow is fire-and-forget
   via background process, requires the sender's terminal tool to be able to spawn the runner (approval can block it:
   "pending_approval", bot_mode_dm.py:651-656). On api_server-originated senders replies arrive via `process wait`.
9. **Rooms** are Desktop-centric; cross-gateway rooms need https URLs, grants (api key to mint), dashboard JSON-RPC on the home,
   and policy-digest re-authorisation. Building a hermetic-native room is the likelier path.
10. **Sender identity**: receiver sees the sender's `socket.gethostname()` in `author.id` and only a bare `@handle` in the
    text. EC2 default hostnames are unique but ugly; consider setting hostnames to the agent/box name.
11. **Unaudited**: the `api_server.py` rewrite between the pin and v0.22.2 (~1000 lines) was not read; re-verify
    `_check_auth` and route scoping when bumping `hermes_ref`. Terminal-tool subprocess env scrubbing
    (`tools/environments/local_env_policy.py`) was not traced for `HERMES_PEER_*_KEY`; putting the key in `$HERMES_HOME/.env`
    avoids relying on env inheritance because `hermes peer` loads it via `get_secret`.
