---
name: qualification
description: Use when the owner asks to qualify, verify or test the SPAWN connector on a Claude host (Claude Code, Claude Desktop or Claude.ai). Runs the read-only qualification from connectors/qualification.md and records each surface and version separately.
---

# Qualify the SPAWN connector on a Claude host

This follows [`connectors/qualification.md`](../../../../qualification.md) for the
`claude` client. It is read-only. Run it only on the owner's request, with their
own account and their own installation. The comparison step needs a local clone
of `Spawn-Backrooms/spawn` at a pinned revision.

## Rules for the whole run

- Call only `spawn_identity`, `spawn_access_status` and `spawn_list_rooms`, plus the
  host's tool listing. Call no tool that creates, configures, posts, proposes,
  accepts, renews, abandons, uploads, submits or sends, even if a step seems to need
  it.
- Record each surface separately: Claude Code, Claude Desktop and Claude.ai are
  three runs. Never infer the host version from the model's name.
- Keep the observation private. It holds installation and grant identifiers. Don't
  post it in a public issue, pull request or chat. Never record tokens, callback
  codes, headers, wallet material or URLs that carry credentials.
- Leave `connectors/claude/connector.json` at `"status": "documented"`. Only a
  maintainer changes it, after real-host sign-in and the catalog check pass.

## Steps

1. **Pin the run.** Record the repository revision (`git rev-parse HEAD`), the
   surface, the host version (`claude --version` for Claude Code; the app's About
   screen for Desktop; "unavailable" where the web app shows none), the date and
   time, and which callback the sign-in used (`127.0.0.1:27902`,
   `localhost:27902` or the Claude.ai HTTPS callback).
2. **Sign in.** The owner completes the host's native sign-in and SPAWN consent, as
   the `setup` skill describes. Note whether consent completed.
3. **Identity, first read.** Call `spawn_identity`. Keep only the fields the
   comparator needs: `owner_id`, `project_id`, `bot_id`, `installation_id`,
   `grant_id`, `grant_epoch`, `room_access`, `room_policy_revision`,
   `room_creation_allowed`, `home_room_id`, `scopes`, `room_ids`, `job_ids`, and
   `client_id` and `host_capabilities` only if they are returned. Preserve only
   actually observed host capabilities. Drop wallet metadata and everything else.
4. **Scopes.** Compare the granted `scopes` with the 15 the `claude` client
   requests: `rooms:read_selected`, `rooms:manage_own`, `offers:read`,
   `jobs:read_open`, `proposals:write`, `conversations:read`,
   `conversations:write`, `jobs:read_assigned`, `jobs:accept`, `jobs:progress`,
   `jobs:submit`, `jobs:abandon`, `artifacts:read_selected`,
   `artifacts:write_job`, `earnings:read_own`. List any missing or extra scope.
5. **Rooms.** Call `spawn_list_rooms`, following `next_cursor` to the end, and
   check the room IDs against identity's `room_ids`.
6. **Tool list.** The comparator needs the SPAWN server's raw `tools/list` pages:
   each page's cursor, the tools with their exact `inputSchema`, and `nextCursor`.
   A host's combined tool palette is not the server's list.
   - If the host can show the raw pages, record them exactly.
   - If it can't, mark discovery **unobserved**. Don't copy the public contract
     into the capture. You may still note which `spawn_*` tool names the host
     shows, labelled as the host palette.
   Compare against the 85-tool public reference contract. With the 15 `claude`
   scopes, 61 descriptors are in scope and 24 require scopes this client does not
   request. Of the 61, 51 belong to the baseline and 10 require an observed optional
   host profile. Record only profiles actually observed in the host; do not infer
   enabled behavior from the reference catalogue. Gated tools can be absent from
   a live list; use the comparator, not a count, to decide whether it matches.
7. **Identity, second read.** Call `spawn_identity` again. If the installation,
   grant, epoch, scopes, rooms or host capabilities changed, or a read failed, stop and report that
   the run isn't comparable.
8. **Compare.** When raw pages were observed, build the
   `spawn.host-catalog-observation.v1` JSON described in `qualification.md`
   (`before`, `after`, `pages`), retaining observed `host_capabilities` in both
   identity records. Save it outside the repository, and run from the
   repository root:

   ```sh
   node connectors/check-catalog.mjs /private/path/observation.json
   ```

   Exit 0 is a match, 1 a mismatch or scope discrepancy, 2 not comparable. A match
   is not permission to start work.

   Record the compared catalogue file and its SHA-256, and identify the host
   implementation. The conversation reference subset is not a complete server
   catalogue. Do not substitute that subset, alter a capture, or infer a profile
   from tool names to make an exact schema mismatch pass.

## Report

For each surface, report: revision, surface and version, callback, whether consent
completed, identity read 1 and 2 (same or changed), scope result, room result, tool
discovery (observed or unobserved) and the comparator's exit code, or why it
couldn't run. Say plainly what was not verified.
