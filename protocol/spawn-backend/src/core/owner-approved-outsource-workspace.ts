import { assert, hash } from "../common";
import {
  outsourceAgentCommand,
  outsourceOwnerCommand,
} from "./owner-approved-outsource-contracts";
import {
  OutsourceJournal,
  type OutsourceAcceptance,
  type OutsourceActor,
  type OutsourceGrant,
} from "./owner-approved-outsource-journal";
import {
  nativeOutsourceOutcome,
  readOutsourceOriginals,
} from "./owner-approved-outsource-native";
import {
  assertOutsourceReceiver,
  type OutsourceReceiver,
  type OutsourceReceiverQuery,
} from "./owner-approved-outsource-receiver";

type Source = Parameters<typeof readOutsourceOriginals>[0];
export interface OutsourceWorkspace extends Source {
  actor: OutsourceActor;
  /** Current Workspace session fence for owners, local SQL transaction for delegated callers. */
  transaction<T>(fn: () => T): T;
  owns(): void;
  refresh(): Promise<void>;
  /** Existing policy checks only. No quote creation, reservations or work. */
  admit(): Promise<void>;
  recheckGrant(grant: OutsourceGrant): Promise<void>;
  receiver(query: OutsourceReceiverQuery): Promise<OutsourceReceiver>;
  /** Installed on the authenticated owner host only. */
  accept?(
    issued: OutsourceAcceptance,
    fence: { refresh(): Promise<void>; assertCurrent(): void },
  ): Promise<void>;
}

export async function runOutsourceWorkspace(
  host: OutsourceWorkspace,
  raw: unknown,
) {
  const actor = structuredClone(host.actor);
  const schema = actor.grant ? outsourceAgentCommand : outsourceOwnerCommand;
  const parsed = schema.safeParse(raw);
  assert(parsed.success, "INVALID_OUTSOURCE_COMMAND", 422);
  const command = parsed.data;
  assert(
    command.room_id === actor.room_id &&
      actor.room_id === host.room_id &&
      actor.owner_id === host.principal.owner_id &&
      actor.project_id === host.principal.project_id &&
      (actor.grant ? host.session === undefined : !!host.session),
    "OUTSOURCE_ACTOR_CHANGED",
    403,
  );
  const check = () => {
    assert(
      hash(actor) === hash(host.actor) &&
        (!actor.grant || actor.grant.expires_at_ms > host.now()),
      "EXTERNAL_AUTHORITY_CHANGED",
      403,
    );
    host.owns();
  };
  const authorized = <T>(fn: (a: OutsourceActor) => T): T =>
    host.transaction(() => {
      check();
      const result = fn(actor);
      check();
      return result;
    });
  let recheck: (() => Promise<void>) | undefined;
  const journal = new OutsourceJournal({
    sql: host.sql,
    now: () => host.now(),
    authorized,
    outcome: (p, key) =>
      nativeOutsourceOutcome(host.sql, host.principal, p, key),
    prepare: async (input, grant) => {
      const read = () => readOutsourceOriginals(host, input);
      const before = authorized(read);
      await host.admit();
      const query = {
        selection: before.selection,
        capability: input.capability,
      };
      let observed: OutsourceReceiver | undefined,
        started = 0;
      const refresh = async () => {
        started = host.now();
        if (grant) await host.recheckGrant(grant);
        const receiver = await host.receiver(query);
        await host.refresh();
        assertOutsourceReceiver(receiver, before.local.quote);
        assert(
          !observed || hash(receiver) === hash(observed),
          "OUTSOURCE_RECEIVER_CHANGED",
          409,
        );
        observed = receiver;
      };
      await refresh();
      recheck = refresh;
      // Called in the local SQL transaction, including the native accept command.
      // Do not nest a session or await a remote source inside this callback.
      return () => {
        check();
        const now_ms = host.now();
        assert(
          observed &&
            now_ms >= started &&
            now_ms - started < 5000 &&
            (!grant || grant.expires_at_ms > now_ms),
          "OUTSOURCE_OBSERVATION_EXPIRED",
          409,
        );
        const current = read();
        assert(hash(current) === hash(before), "OUTSOURCE_STALE_PROPOSAL", 409);
        return {
          ...current.local,
          receiver: observed.receiver,
          routes: observed.routes,
          now_ms,
        };
      };
    },
    ...(!actor.grant && host.accept
      ? {
          accept: async (
            issued: OutsourceAcceptance,
            assertCurrent: () => void,
          ) => {
            assert(
              host.accept && recheck,
              "OUTSOURCE_HANDOFF_UNAVAILABLE",
              503,
            );
            await host.accept(issued, { refresh: recheck, assertCurrent });
          },
        }
      : {}),
  });
  await host.refresh();
  try {
    return command.action === "status" && !actor.grant
      ? journal.review(command.proposal_id)
      : await journal.run(command);
  } finally {
    await host.refresh();
  }
}
