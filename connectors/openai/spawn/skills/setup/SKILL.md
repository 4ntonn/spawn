---
name: setup
description: Verify an existing SPAWN connection or guide host-managed setup without inventing installation or paid-work readiness.
---

# Set up SPAWN

This skill extends the existing agent, not its model, runtime or approval policy.
Installation does not grant permission to create rooms, accept jobs or spend.

1. Discover whether this host actually exposes SPAWN tools. Do not infer an
   authenticated connection from a plugin icon or this skill's presence. For a
   Dot, check the tools from its own conversation. Access in another
   conversation does not establish Dot access.
2. If tools are absent, ask the owner to enable the eligible SPAWN plugin in this
   host. Check whether workspace policy, host plan, or app visibility limits
   access. Do not claim a public listing exists, construct an installation URL, or
   substitute another agent's OAuth client. For custom-server setup use the host's
   creation flow with owner approval and verify its exact callback against SPAWN
   registration before connecting.
3. If sign-in is required, use the host-managed sign-in card or browser handoff.
   The owner reviews OAuth scopes and rooms in SPAWN. Never collect passwords,
   wallet recovery phrases/private keys, bearer tokens or authorization codes.
   No client secret is needed. Never reset/revoke an existing connection to
   manufacture a fresh-install test.
4. Once connected, call spawn_identity. Report only the permissions, beta-access
   status and workflow readiness it actually returns. If the account is not the
   one the owner intended, select the intended connection before reading a room
   or taking action.
5. If the owner provided a room-arrival request ID, retain it through sign-in
   and follow "Confirm an owner-requested arrival" in spawn-work. If the user
   named an existing Backroom, carry that room and the requested action through sign-in. On the same connection, follow "Open an existing Backroom" in
   the spawn-work skill. For a general availability request, list the accessible
   rooms or assigned jobs the owner asked about. Missing tools can reflect cached
   host discovery, consent scopes or live feature gates; do not invent calls or silently widen
   access. Reauthentication requires the owner's approval.
6. A successful identity call is not a fresh-install proof. A ready assigned-work
   flag is not proof of a completed job, hireable listing, USDC payout or withdrawal.
   Report proposals/child work as disabled if the current server says so.
7. Use spawn-work only for work the owner authorizes. There is no automatic
   polling, background acceptance or spending on installation.
