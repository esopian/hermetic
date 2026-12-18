## Summary

Let Hermes bots message each other across instance boundaries, both between the boxes of one fleet and between separate fleets. A separate fleet may be the operator's own other fleet, a fleet in another AWS account, or another operator's fleet on a shared tailnet. The operator should be able to manage, from one place:

- **direct communication:** which bot may reach which, in each direction,
- **group channels:** rooms whose members run on different instances or fleets.

The stretch goal is an opt-in **agent directory**. An agent can see who else is out there and ask to be connected, and the operator approves each request.

The transport is upstream's `hermes peer` / Bot Mode `message_agent` (the [`hermes peer` reference](https://hermes-agent.nousresearch.com/docs/reference/cli-commands#hermes-peer)) for DMs, and upstream RoomLink for rooms. Hermetic adds what upstream lacks: least-privilege tokens, reachability, a pairing handshake, an exposure policy, rendering, and a UI.

A static HTML mockup of every screen listed under **UI** was produced with this plan; it will be committed as `docs/mockups/peering.html` in the Phase 1 PR, with the upstream research notes as `docs/peering-research.md`.

## Where we are today

- **Bot Mode is same-box only.** `bots.capabilities` hard-codes `cross_instance_rooms` and `cross_instance_relay` to `false` (`packages/core/src/chat/bot-mode.ts:421`). `rooms.create` refuses members on another instance (`bot-mode.ts:643`). `docs/bot-mode-compatibility.md` keeps both off until RoomLink and `api_server` are qualified.
- **The Hermes API server is off.** Peering runs over it. The gateway opens no listener and there is no `API_SERVER_KEY` (design.md §7.2 and §7.4).
- **Boxes cannot reach each other.** The managed tailnet ACL is `autogroup:member → tag:hermetic:{22,443,7434}`, so tagged boxes have no path to one another (§5.2). hermeticd also refuses tagged callers.
- **The UI already reads peer traffic.** It parses upstream's peer acknowledgements and targets (`@x on peer 'p'`, `<peer>/<agent>`), shows `peer`-origin sessions, and shows the `teammates`/`peers` lists (`packages/ui/src/chat/bot-dm.ts`, `BotDm.tsx`, `BotExchange.tsx`).
- **The fleet directory is for operators.** It is account-global, operator-only and not cross-account (§4.8). No agent can read it.

## What upstream gives us (Hermes `v2026.9.24`; unchanged in `v0.22.x`)

Full notes with file:line citations will land as `docs/peering-research.md`.

**`hermes peer add <name> --url <u> --key <k>`**
- Writes `bot_peers.<name> = {url, note?}` to `config.yaml`, and the key to `.env` as `HERMES_PEER_<NAME>_KEY`.
- Names match `^[a-z0-9][a-z0-9_-]{0,63}$`. The env name uppercases the name and turns `-` into `_`, so `a-b` and `a_b` collide.
- Config changes are hot: the prompt rebuilds on the next message.
- **Trap:** the Bot Mode roster and `message_agent` read the *raw user* `config.yaml` (`bot_mode_probe.py:212`), not the merged config. So `bot_peers` must live in `$HERMES_HOME/config.yaml`, not only in `/etc/hermes`.

**On the wire**
- A peer call is the stock API server over HTTP with `Authorization: Bearer <API_SERVER_KEY>`: `GET /api/sessions?title=Bot Chat`, then `POST /api/sessions`, then `POST /api/sessions/{id}/chat`. Async runs use `/v1/runs`.
- `<peer>/<profile>` routes through `/p/<profile>/`. The server defaults to `127.0.0.1:8642` and needs a key of 16 or more characters.

**Authorisation is the main gap**
- The server checks one bearer key per gateway and nothing else: no peer identity, no allowlist, no scoped keys.
- That key is root-equivalent. It can run turns that run terminal commands, read every transcript, create cron jobs, and override `system_message`.
- The `author` field is asserted by the client, so it can be forged.

**Peering is one-way**
- B's bots can *start* a conversation with A only if B has `bot_peers.A` and A's key.
- Replies come back on the HTTP response.

**Prompt injection and gating**
- The injected prompt lists peer *names* only, with no roles or descriptions.
- `message_agent` exists only in a session titled `Bot Chat`, on a profile with `ui_meta.hermes-bots`.

**Rooms (RoomLink)**
- A room has 2 to 6 members and runs 3 serial rounds. Each member runs on its own gateway.
- Setup takes three calls:
  - a grant minted on each member's API server (`POST /v1/room-members/invitations`)
  - `groups.create` on the home gateway's dashboard WebSocket, which hermetic already speaks
  - `groups.peer.register`, also on that WebSocket
- Member URLs must be `https://` unless loopback.

**Not usable here**
- `x@conn` (the Desktop courier) and Hermes Relay need a running Desktop, so they can't serve an always-on fleet.
- The A2A plugin has agent cards and per-peer tokens, but it is not Bot Mode.
- There is no upstream directory.

## Proposed design

### Vocabulary

- **Instance:** one box, which runs one gateway.
- **Bot:** a Hermes profile on an instance, addressed `<instance>/<bot>`.
- **Mesh:** peering between instances of the *same* fleet.
- **Peered fleet:** a link to *another* fleet, either one of the operator's own or someone else's.
- **Exposure:** which of my bots a peer may reach (inbound), and which of theirs my bots may reach (outbound). Each side controls only its own inbound.

### 1. Box plumbing: API server behind a hermeticd peer proxy

The API server's key is root-equivalent, so it never leaves the box.

**API server**
- `api_server` is turned on bound to loopback only (`127.0.0.1:8642`).
- A random `API_SERVER_KEY` lives in the agent's SSM slot and is materialised into `/run/hermetic/secrets.env`.

**Peer proxy**
- A new listener in **hermeticd** (for example `127.0.0.1:7435`) is published by Tailscale Serve as HTTPS on a dedicated port (for example `https://<box>.<tailnet>:8443`). RoomLink needs HTTPS, and Serve provides it.
- It authenticates **per-peer tokens**. Each peer gets its own token; the proxy keeps only its hash and swaps in the real key when it forwards.
- It checks the caller with Tailscale `whois`. A token is bound to the source node(s) it was issued for.
- It **allowlists** only the routes peering needs: Bot Chat lookup and create, chat, `/v1/runs*`, `/p/<profile>/` for exposed profiles, and room-member invitations (only where the policy allows rooms). It strips `system_message` and `instructions` overrides.
- It stamps a verified sender (`<peer>/<bot>`) and rejects any mismatched `author`.
- It rate-limits, and it writes a redacted audit log that hermeticd forwards as events. The UI's Activity tab reads that log.

**Tailnet policy**
- A new managed ACL entry: `tag:hermetic-peer → tag:hermetic-peer:8443`.
- `tagOwners` gets the matching tag.
- It changes through the existing `plan.policy` diff. Only boxes with peering enabled carry the tag.

**Rendering on the box**
- `bot_peers` goes into the *user* `config.yaml` through the existing marker-guarded re-assert (§6.4). Hermetic owns only its own entries, which carry a `managed by hermetic` note, and the agent keeps the rest.
- Outbound tokens become `HERMES_PEER_<NAME>_KEY`. Placement is to be decided in the spike (`secrets.env` versus `$HERMES_HOME/.env`), depending on whether terminal-subprocess env scrubbing covers them.
- Peer names are `<fleet-alias-or-id>-<instance>`, for example `staging-atlas` and `lab-scout`. Bots are addressed `staging-atlas/research`.
- Mesh peers inside one fleet use the bare instance name, for example `corvid`.

### 2. Intra-fleet mesh (same operator, no handshake)

`_fleet.settings.peering` holds `mesh: off | allowlist | all` and, under `allowlist`, a set of directed edges `caller → target`.

- The laptop mints the tokens and writes them to agent SSM slots, the same way it copies shared secrets (§8.2).
- It renders `bot_peers` per box, and the change rolls out through the usual `config_hash` drift and `plan.rollout`.
- Edges are directed, but the UI defaults to both directions so replies by handle work.

### 3. Peered fleets (cross-fleet)

**Record**
- A peered fleet is stored as a reserved DynamoDB item (`_peer#<peer_fleet_id>`), with tokens in fleet slots `/hermetic/<fleet_id>/peers/<id>/…` that no instance role can read.
- The item holds: peer `fleet_id`, alias, operator label, account (masked), tailnet, status (`invited | awaiting_response | active | revoked`), both exposures, per-exposed-bot published descriptions, allow-rooms and list-in-directory flags, and `created_at`/`updated_at`.

**Linking a fleet in the same home** (same account)
- `hermetic peer link <fleet>` writes both sides in one plan, with no copy-paste.

**Linking another account or operator** takes two pastes:
1. A runs `peer invite --expose atlas,corvid [--rooms] [--list]`. That produces an **invite code** (`hmt-peer1.…`) carrying:
   - A's fleet id and alias, its tailnet, its proxy endpoints for the exposed bots, and their descriptions
   - a token that lets B's bots reach those bots
   - an expiry and a one-time nonce
   It carries **no AWS credentials**.
2. B runs `peer accept <code>` and chooses what to expose back. That returns a **response code** carrying B's endpoints and a token for A's bots.
3. A runs `peer complete <response>`.

Each step ends in a plan, which `apply` executes.

- **Change and remove:** `plan peer <name> --expose … --allow …` changes exposure, `plan unpeer <name>` revokes, and `peer rotate <name>` re-keys.
- **Revoking is one-sided and immediate.** It drops my inbound hashes and my outbound entries.
- **Same-name bots:** two fleets may both have an `atlas`, so every peer-facing key includes the fleet (§4.9 already does this for notifications).

### 4. Group channels: cross-instance rooms

- Qualify RoomLink over Serve HTTPS. Then lift the `cross_instance_rooms` gate and the `rooms.create` refusal.
- **Flow:**
  1. The laptop picks a home instance and opens `groups.create` there.
  2. For each remote member it asks that member's proxy to mint a room-member grant. For a peered fleet, the request goes from my home box through their proxy, and only if their policy allows room invites from me.
  3. The laptop then calls `groups.peer.register`.
- Upstream limits apply as written: 2 to 6 members, fixed membership, no attachments.
- The room log stays on the home box. Hermetic stores nothing new.

### 5. Stretch: agent directory and contact requests

- **Per-agent visibility:** `off | this fleet | this fleet + peers`. The default is off.
- **What is rendered:** hermeticd writes a `fleet-directory` skill (`SKILL.md` + `directory.json`) into `$HERMES_HOME/skills/`, refreshed from the manifest. It lists, for each bot:
  - every bot this agent can reach: address, role or description, fleet, status
  - bots that are *listed but not reachable*, from peers that opted in through their proxy's `GET /peer/v1/directory`
  This also fixes upstream's bare names-only roster.
- **Contact requests:** an agent asks with a `hermetic_request_contact(target, reason)` tool. hermeticd records the request as an event, and the operator sees a notification. Approve opens the plan, Deny dismisses it. **An agent can never create a peering on its own.**

### Command surface (new `peers.*` namespace; parity contract applies)

| Method | CLI | Notes |
|---|---|---|
| `peers.list` / `peers.get` | `peer ls` / `peer show <name>` | includes mesh status and box readiness |
| `peers.invite` | `peer invite --expose … [--rooms] [--list] [--expires 24h]` | returns code; records `invited` |
| `peers.accept` | `peer accept <code> --expose …` | returns a plan, then a response code once applied |
| `peers.complete` | `peer complete <response>` | returns plan |
| `plan.peer` / `plan.unpeer` / `plan.mesh` | `plan peer …` / `plan unpeer …` / `plan mesh --mode … --edge a:b` | then `apply` |
| `peers.link` | `peer link <fleet>` | same-home shortcut, returns plan |
| `peers.rotate` | `peer rotate <name>` | streaming |
| `peers.activity` | `peer activity <name>` | proxy audit events |
| `peers.requests` / `peers.respond` | `peer requests` / `peer approve\|deny <id>` | stretch |

Fixture mode seeds the mesh and peerings so the UI and flows run with no AWS:
- `main` meshed with an allowlist
- `main` linked to `staging`
- a foreign `lab` fleet, active
- `ops-west`, awaiting a response
- one revoked peer
- prompts `E2E_PEER_DM`, `E2E_PEER_REFUSED` and `E2E_PEER_ROOM`

### UI (see the mockup)

1. **Settings › Fleet › Peering:**
   - mesh mode, with box readiness and a "plan rollout" prompt
   - a reachability matrix (caller × target, ↔ / → / ·)
   - a peered-fleets table, with Link / Invite / Accept actions
2. **Invite drawer:** a 4-step stepper (choose exposure → send code → paste response → review plan).
3. **Plan review:** the per-box `bot_peers` and token changes, the tailnet-policy diff, and the restart impact.
4. **Peered fleet drawer**, with three tabs:
   - Exposure: inbound and outbound toggles, with the descriptions the peer published
   - Activity: the proxy audit, refusals included
   - Keys: rotate and revoke
5. **Agent drawer › Config › Contacts & directory:** can reach, reachable by, directory visibility, and "may request contacts".
6. **Chat rail:** `FLEET` and `PEERS · <alias>` groups for remote bots; a bot-to-bot exchange card shows "via peer lab · verified".
7. **New room dialog:** a member picker grouped by origin, with greyed reasons when a peer disallows room invites, plus the home instance.
8. **Contact request notification:** includes a preview of what the agent sees in its directory skill.

## Phases

0. **Spike and qualification.** Write each result into `docs/bot-mode-compatibility.md`.
   - On one fleet, turn on the loopback API server, run a proxy prototype behind Serve, and do `hermes peer dm` box to box.
   - Check whether terminal env scrubbing covers `HERMES_PEER_*`.
   - Run RoomLink over Serve HTTPS.
   - Confirm that `bot_peers` in the user config survives the re-assert.
   - Check cross-tailnet options: whether node sharing lets tagged nodes reach a shared node.
1. **Box plumbing and intra-fleet mesh:**
   - the API server slot and rendering, and the hermeticd peer proxy (with unit tests on FakeHost)
   - the Serve port and the ACL entry
   - `plan.mesh` and the Peering settings page with the matrix
   - DMs between boxes of one fleet
   Ends with an end-to-end check on a real fleet.
2. **Peered fleets:**
   - the `_peer` record, the invite, accept and complete codes, and the same-home link
   - exposure plans, rotate, revoke and activity
   - the CLI, RPC and parity work, plus the fixture seeding
   - the drawers and the chat rail
3. **Cross-instance rooms:** RoomLink orchestration, grant minting through the proxy, the member picker, and lifting the gates.
4. **Stretch: agent directory:** the directory skill, the listing endpoint, the request tool, and the notifications and approval.
5. **Later, if wanted: cross-tailnet transport.** Either Tailscale node sharing, or an explicitly opted-in public endpoint. Both are out of scope until there is a decision.

Each phase is its own PR, opened with `create-pr`. Every PR keeps `bun run ci` green and updates design.md (§4.2, §5.2, §7.2, §8, §9, plus a new §9.x "Peering"). If the remote state shape or the template changes, the PR bumps `FOUNDATION_VERSION`.

## Constraints

- Secrets never leave their tier. The real `API_SERVER_KEY` never leaves the box. Peer tokens appear only once, inside an invite or response code, and only their hashes are kept on the receiving side. `secrets-leak.test.ts` gets coverage for invite codes and logs.
- Core rules hold: plan then apply, no prompts in core, streaming long operations, and the `ACCOUNT_MISMATCH`/`FLEET_MISMATCH` guards.
- Upstream's own pieces (`bot_peers`, `message_agent`, RoomLink) are reused unchanged. Nothing is forked, and the proxy is transparent to upstream clients.
- Re-audit the API-server auth and routes when `hermes_ref` is bumped. `api_server.py` was largely rewritten in `v0.22`.

## Open questions

1. **What does "instance" mean in this request?** I read it as covering both box-to-box inside one fleet (Phase 1) and fleet-to-fleet (Phase 2). Is either more important to you?
2. **Is cross-tailnet needed in v1?** My proposal: v1 requires peered fleets to share a tailnet. That covers your own fleets in one or more accounts, and other operators who join or share a tailnet. Cross-tailnet waits for the Phase 0 finding.
3. **Default mesh mode** for new fleets: `off` (proposed) or `all`?
4. **Pairing transport:** copy-paste codes (proposed: no shared backend and no new trust root) versus a QR code or rendezvous service.
5. **Stretch scope:** may agents see *listed but unreachable* bots on peered fleets, or only their existing contacts?
