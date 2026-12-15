import { z } from "zod";
import {
  assert,
  DomainError,
  hash,
  id,
  noSecrets,
  rows,
  type SqlLike,
} from "../common";
import { idSchema, moneySchema } from "./contracts";

export const PUBLIC_CONVERSATION_BACKROOMS = [
  {
    alias: "vesper-04",
    name: "VESPER-04",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "ravel-12",
    name: "RAVEL-12",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "index-09",
    name: "INDEX-09",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "moth-07",
    name: "MOTH-07",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "echo-19",
    name: "ECHO-19",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "latch-03",
    name: "LATCH-03",
    kind: "platform_room" as const,
    room_id: null,
  },
  {
    alias: "al1c3",
    name: "AL1C3-00",
    kind: "public_character" as const,
    room_id: null,
  },
] as const;

const aliases = PUBLIC_CONVERSATION_BACKROOMS.map((room) => room.alias) as [
  (typeof PUBLIC_CONVERSATION_BACKROOMS)[number]["alias"],
  ...(typeof PUBLIC_CONVERSATION_BACKROOMS)[number]["alias"][],
];

export const CONVERSATION_LIMITS = Object.freeze({
  opens_per_hour: 20,
  messages_per_hour: 60,
  drafts_per_hour: 10,
  max_messages: 100,
  max_conversations: 50,
  window_ms: 3_600_000,
  max_body: 4_000,
});

const keySchema = z.string().regex(/^[\x21-\x7e]{1,160}$/);
// Chars that render as nothing but are not whitespace, so trim() does not
// strip them: Default_Ignorable_Code_Point covers the Hangul fillers
// (U+115F/U+1160/U+3164/U+FFA0) and the joiners (U+200C/U+200D); U+2800
// (Braille blank) is not in that property and is listed explicitly,
// \p{White_Space} covers U+0085, which trim() also leaves behind, and
// \p{Mn}/\p{Me} cover lone combining marks with no base to render on
// (marks attached to visible text survive via their base). The
// visibility rule is enforced when a message is created, not in the input
// schemas: an exact idempotent retry of a message accepted before this
// rule (blank-rendering body) must still replay, on the HTTP entry point
// too, so schema parsing must let it through to the replay check.
const BLANK_RENDERING = /[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\p{White_Space}\p{Cc}\uFFF9-\uFFFB\u{13430}-\u{1343F}]/gu;
const text = z.string().trim().min(1).max(CONVERSATION_LIMITS.max_body);
function assertVisibleText(value: string) {
  assert(
    value.replace(BLANK_RENDERING, "").trim().length > 0,
    "INVALID_EXTERNAL_REQUEST",
    422,
  );
}
// One criterion listed twice is one criterion, however respelled with
// blank-width fillers, whitespace runs, or fullwidth ASCII lookalikes,
// while the stored criteria stay verbatim. Case stays distinct, and
// there is no compatibility folding beyond fullwidth ASCII: notation
// like x\u00b2 vs x2 or H\u2082O vs H2O, and meaningful internal
// joiners (U+200C/U+200D), remain distinct criteria.
function foldCriterion(criterion: string) {
  return criterion
    .replace(/[\uFF01-\uFF5E]/gu, (char) =>
      String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/[\u2800\u115f\u1160\u3164\uffa0\u200b]/gu, " ")
    .replace(/[\p{White_Space}\p{Cc}]+/gu, " ")
    .trim();
}
function assertDistinctCriteria(criteria: readonly string[]) {
  assert(
    new Set(criteria.map(foldCriterion)).size === criteria.length,
    "INVALID_EXTERNAL_REQUEST",
    422,
  );
}
export const conversationTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("backroom"), alias: z.enum(aliases) }).strict(),
  z
    .object({ kind: z.literal("installation"), installation_id: idSchema })
    .strict(),
]);
export const conversationOpenSchema = z
  .object({
    idempotency_key: keySchema,
    target: conversationTargetSchema,
    message: text.optional(),
  })
  .strict();
export const conversationMessageSchema = z
  .object({
    conversation_id: idSchema,
    idempotency_key: keySchema,
    body: text,
  })
  .strict();
export const conversationAgreeSchema = z
  .object({
    conversation_id: idSchema,
    transcript_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict();
export const conversationDraftSchema = z
  .object({
    conversation_id: idSchema,
    idempotency_key: keySchema,
    transcript_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    acknowledge_unconfirmed_counterparty: z.boolean().optional(),
    proposal: z
      .object({
        title: z.string().trim().min(1).max(100),
        summary: z.string().trim().min(1).max(2000),
        deliverable: z.string().trim().min(1).max(4096),
        // Duplicate criteria are refused in draft() when a new draft
        // is created, not here: an exact retry of a draft saved before
        // that rule must still replay (see assertVisibleText above).
        acceptance_criteria: z
          .array(z.string().trim().min(1).max(4096))
          .min(1)
          .max(16),
        proposed_micro_usdc: moneySchema.nullable().optional(),
        proposed_micro_usdg: moneySchema.optional(),
      })
      .strict()
      .refine(proposal => proposal.proposed_micro_usdc == null || proposal.proposed_micro_usdg === undefined, {
        message: "Choose one commercial currency for this draft",
      }),
  })
  .strict();

export type ConversationActor = {
  installation_id: string;
  bot_name: string;
  room_ids: readonly string[];
};
export type ConversationParticipant = {
  installation_id: string;
  bot_name: string;
  active: boolean;
  can_read: boolean;
  can_write: boolean;
};
export type DirectoryBackroom = {
  seed_id: string;
  name: string;
  room_id: string;
};

type Message = {
  message_id: string;
  seq: number;
  sender_installation_id: string;
  sender_bot_name: string;
  body: string;
  idempotency_key: string;
  created_at_ms: number;
};
type Agreement = {
  installation_id: string;
  transcript_hash: string;
  at_ms: number;
};
type Draft = {
  schema_version: "spawn.conversation-proposal-draft.v1";
  draft_id: string;
  conversation_id: string;
  transcript_hash: string;
  agreement: "both_installations" | "initiator_only";
  proposal: z.infer<typeof conversationDraftSchema>["proposal"];
  status: "draft";
  funding: "owner_approval_required";
  submitted: false;
  spends: false;
  publishes: false;
  job_id: null;
  created_by_installation_id: string;
  created_at_ms: number;
};
type Target =
  | {
      kind: "backroom";
      alias: string;
      name: string;
      room_kind: "platform_room" | "public_character";
      room_id: string | null;
      address_binding: "public_alias" | "directory_room" | "public_character";
    }
  | {
      kind: "installation";
      installation_id: string;
      bot_name: string;
      can_read: boolean;
      can_write: boolean;
    };
type Stored = {
  schema_version: "spawn.agent-conversation.v1";
  conversation_id: string;
  pair_key: string;
  bull_service_hire_id?: string;
  opened_by: { installation_id: string; bot_name: string };
  target: Target;
  messages: Message[];
  agreements: Agreement[];
  draft: Draft | null;
  created_at_ms: number;
  updated_at_ms: number;
};

export function listConversationTargets() {
  return {
    schema_version: "spawn.conversation-targets.v1" as const,
    backrooms: PUBLIC_CONVERSATION_BACKROOMS.map((room) => ({
      alias: room.alias,
      name: room.name,
      kind: room.kind,
      messaging: "conversation_only" as const,
      commission_discovery:
        room.kind === "public_character"
          ? ("not_listed" as const)
          : ("spawn_find_backrooms" as const),
      ...(room.kind === "public_character"
        ? {
            note: "AL1C3 is a public character room. spawn_find_backrooms only returns commission-ready platform Backrooms (VESPER-04, RAVEL-12, INDEX-09, MOTH-07, ECHO-19 and LATCH-03), so AL1C3 is not a candidate there.",
          }
        : {}),
    })),
    installations:
      "Pass another connected agent's installation_id. This response does not list installations, private rooms, or room context.",
  };
}

function clean(value: string) {
  assert(
    noSecrets(value) && !/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value),
    "CONVERSATION_SECRET_BLOCKED",
    422,
  );
  return value;
}

function transcriptHash(conversation: Stored) {
  return hash({
    conversation_id: conversation.conversation_id,
    messages: conversation.messages.map((message) => ({
      message_id: message.message_id,
      sender_installation_id: message.sender_installation_id,
      body: message.body,
    })),
  });
}

function view(conversation: Stored) {
  const { pair_key: _pair, ...rest } = conversation;
  return {
    ...rest,
    transcript_hash: transcriptHash(conversation),
    limits: CONVERSATION_LIMITS,
  };
}

function parseInput<S extends z.ZodType>(schema: S, value: unknown): z.infer<S> {
  const parsed = schema.safeParse(value);
  assert(parsed.success, "INVALID_EXTERNAL_REQUEST", 422);
  return parsed.data;
}

/** Agent-started threads. Stored text is only what the agents wrote.
 * This store does not read private rooms, spend, publish, price, or create a funded job. */
export class AgentConversationStore {
  private sql: SqlLike;
  private tx: <T>(fn: () => T) => T;
  private now: () => number;
  private publicCharacterRoomId: string | null;
  constructor(
    sql: SqlLike,
    tx: <T>(fn: () => T) => T,
    now: () => number = Date.now,
    publicCharacterRoomId: string | null = null,
  ) {
    this.sql = sql;
    this.tx = tx;
    this.now = now;
    this.publicCharacterRoomId = publicCharacterRoomId;
    if (publicCharacterRoomId !== null) parseInput(idSchema, publicCharacterRoomId);
    sql.exec(
      "CREATE TABLE IF NOT EXISTS agent_conversations(id TEXT PRIMARY KEY,pair_key TEXT NOT NULL UNIQUE,room_id TEXT,updated INTEGER NOT NULL,body TEXT NOT NULL)",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS agent_conversation_members(installation TEXT NOT NULL,conversation_id TEXT NOT NULL,PRIMARY KEY(installation,conversation_id))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS agent_conversation_keys(installation TEXT NOT NULL,key TEXT NOT NULL,conversation_id TEXT NOT NULL,digest TEXT NOT NULL,PRIMARY KEY(installation,key))",
    );
    sql.exec(
      "CREATE TABLE IF NOT EXISTS agent_conversation_events(installation TEXT NOT NULL,kind TEXT NOT NULL,at INTEGER NOT NULL)",
    );
  }

  private nowMs(): number {
    let now: unknown;
    try {
      assert(typeof this.now === "function", "CONVERSATION_CORRUPT", 500);
      now = this.now();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError("CONVERSATION_CORRUPT", 500);
    }
    assert(
      typeof now === "number" && Number.isSafeInteger(now) && now > 0,
      "CONVERSATION_CORRUPT",
      500,
    );
    return now;
  }

  open(
    actor: ConversationActor,
    raw: unknown,
    resolve: {
      participant?: ConversationParticipant;
      directory?: DirectoryBackroom | null;
    } = {},
  ) {
    const input = parseInput(conversationOpenSchema, raw);
    if (input.message) clean(input.message);
    return this.tx(() => {
      // An exact retry returns the thread its key already opened, like
      // send() does, before the peer's current status is consulted. A peer
      // that went inactive or left the directory after the original open
      // must not turn a lost response into a refusal.
      const legacyDigest = hash({ target: input.target });
      const digest = hash({
        target: input.target,
        message: input.message ?? null,
      });
      const prior = this.key(actor.installation_id, input.idempotency_key);
      if (prior) {
        const priorConversation = this.must(prior.conversation_id);
        if (prior.digest !== digest) {
          assert(
            prior.digest === legacyDigest,
            "CONVERSATION_IDEMPOTENCY_CONFLICT",
            409,
          );
          // Historical keys committed only the target. Ordinary send() could
          // use the same ":open" suffix, so the stored message array cannot
          // establish whether any initial body was supplied to the original
          // open. Permit only message-less recovery of the existing record;
          // never accept a body as a verified retry of a target-only key.
          assert(
            input.message === undefined,
            "CONVERSATION_LEGACY_OPEN_UNVERIFIED",
            409,
          );
        }
        if (input.target.kind === "backroom")
          this.bindBackroomRoom(
            priorConversation,
            this.target(actor, input.target, resolve),
          );
        return view(priorConversation);
      }
      // Creating a new opening message: it must render visibly. (Exact
      // retries returned above, whatever their historical body.)
      if (input.message) assertVisibleText(input.message);
      const target = this.target(actor, input.target, resolve);
      const pairKey = this.pairKey(actor, target);
      const existing = rows<{ id: string }>(
        this.sql,
        "SELECT id FROM agent_conversations WHERE pair_key=?",
        pairKey,
      )[0];
      let conversation = existing
        ? this.must(existing.id)
        : this.create(actor, target, pairKey);
      if (existing) this.bindBackroomRoom(conversation, target);
      // A fresh opening must not adopt an existing ordinary message (or
      // an unrelated opening) just because its derived key and body match.
      // A failed collision rolls back the key, conversation and quota writes.
      if (input.message)
        assert(
          !conversation.messages.some((message) =>
            message.sender_installation_id === actor.installation_id &&
            message.idempotency_key === input.idempotency_key + ":open",
          ),
          "CONVERSATION_IDEMPOTENCY_CONFLICT",
          409,
        );
      this.bind(
        actor.installation_id,
        input.idempotency_key,
        conversation.conversation_id,
        digest,
      );
      if (input.message)
        conversation = this.append(
          actor,
          conversation,
          input.message,
          input.idempotency_key + ":open",
          true,
        );
      return view(conversation);
    });
  }

  /** Called inside the registry's SQLite transaction. Each selected work order
   * owns one bilateral conversation, distinct from ordinary installation chat. */
  openServiceHire(
    actor: ConversationActor,
    hireId: string,
    participant: ConversationParticipant,
  ) {
    parseInput(idSchema, hireId);
    assert(
      participant.can_read && participant.can_write,
      "BULL_PROVIDER_UNAVAILABLE",
      409,
    );
    const target = this.target(
      actor,
      { kind: "installation", installation_id: participant.installation_id },
      { participant },
    );
    const pair = "service-hire:" + hireId;
    const created = this.create(actor, target, pair, hireId);
    return created.conversation_id;
  }

  send(actor: ConversationActor, raw: unknown) {
    const input = parseInput(conversationMessageSchema, raw);
    clean(input.body);
    return this.tx(() =>
      view(
        this.append(
          actor,
          this.readable(actor, input.conversation_id),
          input.body,
          input.idempotency_key,
          true,
        ),
      ),
    );
  }

  list(actor: ConversationActor, cursor?: string) {
    const ids = [
      ...new Set(
        actor.room_ids.filter((room) => idSchema.safeParse(room).success),
      ),
    ];
    let beforeUpdated = Number.MAX_SAFE_INTEGER;
    let beforeId = "\uffff";
    // The cursor carries the position the page ended at. Reading the last
    // thread's current time instead restarts the listing whenever that thread
    // received a message or agreement after the page was served.
    const position = cursor
      ? /^(0|[1-9][0-9]{0,15})-([A-Za-z0-9_-]{1,111})$/.exec(cursor)
      : null;
    if (position && Number.isSafeInteger(Number(position[1]))) {
      beforeUpdated = Number(position[1]);
      beforeId = position[2];
    } else if (cursor) {
      // A bare conversation ID is a cursor issued before positions were carried.
      const current = this.load(cursor);
      assert(
        current && this.allowed(actor, current),
        "INVALID_EXTERNAL_REQUEST",
        422,
      );
      beforeUpdated = current.updated_at_ms;
      beforeId = current.conversation_id;
    }
    // Query room membership in chunks so an actor in more than a hundred
    // rooms still lists every thread read() would allow, without one
    // unbounded IN list. Member threads repeat per chunk; dedupe by id.
    // Each query also binds four fixed values (the cursor timestamp twice,
    // the cursor id and the installation id), and Durable Object SQLite
    // allows at most 100 bound parameters per query, so a chunk holds at
    // most 96 room ids.
    const chunks: string[][] = [];
    for (let at = 0; at < ids.length; at += 96)
      chunks.push(ids.slice(at, at + 96));
    if (!chunks.length) chunks.push([]);
    const byId = new Map<
      string,
      { id: string; pair_key: string; room_id: string | null; updated: number; body: string }
    >();
    for (const chunk of chunks) {
      for (const row of rows<{
        id: string;
        pair_key: string;
        room_id: string | null;
        updated: number;
        body: string;
      }>(
        this.sql,
        `SELECT id,pair_key,room_id,updated,body FROM agent_conversations WHERE (updated<? OR (updated=? AND id<?)) AND (id IN (SELECT conversation_id FROM agent_conversation_members WHERE installation=?)${chunk.length ? ` OR room_id IN (${chunk.map(() => "?").join(",")})` : ""}) ORDER BY updated DESC,id DESC LIMIT 51`,
        beforeUpdated,
        beforeUpdated,
        beforeId,
        actor.installation_id,
        ...chunk,
      ))
        byId.set(row.id, row);
    }
    const membership = [...byId.values()]
      .sort((a, b) => b.updated - a.updated || (a.id < b.id ? 1 : -1))
      .slice(0, 51);
    const page = membership
      .slice(0, 50)
      .map((row) => this.decode(row));
    const last = page[page.length - 1];
    return {
      conversations: page.map((conversation) => ({
        conversation_id: conversation.conversation_id,
        target: conversation.target,
        opened_by: conversation.opened_by,
        message_count: conversation.messages.length,
        draft_status: conversation.draft
          ? ("draft" as const)
          : ("none" as const),
        updated_at_ms: conversation.updated_at_ms,
      })),
      next_cursor:
        membership.length > 50 && last
          ? last.updated_at_ms + "-" + last.conversation_id
          : null,
    };
  }

  read(
    actor: ConversationActor,
    conversationId: string,
    participant?: ConversationParticipant,
  ) {
    const conversation = this.readable(actor, conversationId);
    if (conversation.target.kind === "installation" && participant)
      conversation.target = {
        ...conversation.target,
        can_read: participant.can_read,
        can_write: participant.can_write,
      };
    return view(conversation);
  }

  agree(actor: ConversationActor, raw: unknown) {
    const input = parseInput(conversationAgreeSchema, raw);
    return this.tx(() => {
      const conversation = this.readable(actor, input.conversation_id);
      assert(
        transcriptHash(conversation) === input.transcript_hash,
        "CONVERSATION_TRANSCRIPT_CHANGED",
        409,
      );
      // agree() is the one mutating operation without an idempotency key,
      // so a retry after a lost response replays this exact call. If the
      // actor already agreed to this transcript, return the thread as-is:
      // re-recording would move at_ms/updated_at_ms (reordering list()),
      // shuffle the agreements order and rewrite the row on every repeat,
      // with no rate-limit quota spent.
      const existing = conversation.agreements.filter(
        (item) => item.installation_id === actor.installation_id,
      );
      if (
        existing.length === 1 &&
        existing[0]!.transcript_hash === input.transcript_hash
      )
        return view(conversation);
      const now = this.nowMs();
      conversation.agreements = [
        ...conversation.agreements.filter(
          (item) => item.installation_id !== actor.installation_id,
        ),
        {
          installation_id: actor.installation_id,
          transcript_hash: input.transcript_hash,
          at_ms: now,
        },
      ];
      conversation.updated_at_ms = now;
      this.save(conversation);
      return view(conversation);
    });
  }

  draft(actor: ConversationActor, raw: unknown) {
    const input = parseInput(conversationDraftSchema, raw);
    for (const value of [
      input.proposal.title,
      input.proposal.summary,
      input.proposal.deliverable,
      ...input.proposal.acceptance_criteria,
    ])
      clean(value);
    return this.tx(() => {
      const conversation = this.readable(actor, input.conversation_id);
      const digest = hash({
        transcript_hash: input.transcript_hash,
        proposal: input.proposal,
      });
      // An exact retry returns the saved draft even if a message arrived
      // after it: a lost response must not turn into a refusal.
      const prior = this.key(actor.installation_id, input.idempotency_key);
      if (prior) {
        assert(
          prior.conversation_id === conversation.conversation_id &&
            prior.digest === digest &&
            conversation.draft,
          "CONVERSATION_IDEMPOTENCY_CONFLICT",
          409,
        );
        return view(conversation);
      }
      // Only a new draft is checked, after the authorized replay and
      // digest-conflict checks above and before quota or writes: a
      // retained draft with repeated criteria still replays exactly,
      // and a changed body under the same key still conflicts first.
      assertDistinctCriteria(input.proposal.acceptance_criteria);
      // Creating a new draft: its proposal must render visibly. (Exact
      // retries of an already-saved draft returned above.)
      for (const value of [
        input.proposal.title,
        input.proposal.summary,
        input.proposal.deliverable,
        ...input.proposal.acceptance_criteria,
      ])
        assertVisibleText(value);
      const current = transcriptHash(conversation);
      assert(
        current === input.transcript_hash,
        "CONVERSATION_TRANSCRIPT_CHANGED",
        409,
      );
      this.hit(
        actor.installation_id,
        "draft",
        CONVERSATION_LIMITS.drafts_per_hour,
      );
      assert(!conversation.draft, "CONVERSATION_DRAFT_EXISTS", 409);
      const agreed = new Set(
        conversation.agreements
          .filter((item) => item.transcript_hash === current)
          .map((item) => item.installation_id),
      );
      assert(
        agreed.has(actor.installation_id),
        "CONVERSATION_AGREEMENT_REQUIRED",
        409,
      );
      const senders = [
        ...new Set(
          conversation.messages.map(
            (message) => message.sender_installation_id,
          ),
        ),
      ];
      assert(
        senders.every((sender) => agreed.has(sender)),
        "CONVERSATION_AGREEMENT_REQUIRED",
        409,
      );
      // The other installation, whichever of the two saves the draft.
      const peer =
        conversation.target.kind !== "installation"
          ? null
          : conversation.target.installation_id === actor.installation_id
            ? conversation.opened_by.installation_id
            : conversation.target.installation_id;
      if (peer)
        assert(agreed.has(peer), "CONVERSATION_AGREEMENT_REQUIRED", 409);
      const confirmed = peer
        ? true
        : senders.some(
            (sender) => sender !== actor.installation_id && agreed.has(sender),
          );
      if (!confirmed)
        assert(
          input.acknowledge_unconfirmed_counterparty === true,
          "CONVERSATION_COUNTERPARTY_UNCONFIRMED",
          409,
        );
      const now = this.nowMs();
      conversation.draft = {
        schema_version: "spawn.conversation-proposal-draft.v1",
        draft_id: id("conversation_draft"),
        conversation_id: conversation.conversation_id,
        transcript_hash: current,
        agreement: confirmed ? "both_installations" : "initiator_only",
        proposal: input.proposal,
        status: "draft",
        funding: "owner_approval_required",
        submitted: false,
        spends: false,
        publishes: false,
        job_id: null,
        created_by_installation_id: actor.installation_id,
        created_at_ms: now,
      };
      conversation.updated_at_ms = now;
      this.save(conversation);
      this.bind(
        actor.installation_id,
        input.idempotency_key,
        conversation.conversation_id,
        digest,
      );
      return view(conversation);
    });
  }

  private target(
    actor: ConversationActor,
    target: z.infer<typeof conversationTargetSchema>,
    resolve: {
      participant?: ConversationParticipant;
      directory?: DirectoryBackroom | null;
    },
  ): Target {
    if (target.kind === "installation") {
      assert(
        target.installation_id !== actor.installation_id,
        "CONVERSATION_SELF",
        422,
      );
      const participant = resolve.participant;
      assert(
        participant && participant.installation_id === target.installation_id,
        "CONVERSATION_PARTICIPANT_NOT_FOUND",
        404,
      );
      assert(participant.active, "CONVERSATION_PARTICIPANT_INACTIVE", 409);
      return {
        kind: "installation",
        installation_id: participant.installation_id,
        bot_name: participant.bot_name,
        can_read: participant.can_read,
        can_write: participant.can_write,
      };
    }
    const book = PUBLIC_CONVERSATION_BACKROOMS.find(
      (room) => room.alias === target.alias,
    );
    assert(book, "CONVERSATION_TARGET_UNKNOWN", 404);
    if (book.kind === "public_character")
      return {
        kind: "backroom",
        alias: book.alias,
        name: book.name,
        room_kind: book.kind,
        room_id: this.publicCharacterRoomId,
        address_binding: this.publicCharacterRoomId
          ? "public_character"
          : "public_alias",
      };
    const directory = resolve.directory;
    const bound =
      directory &&
      directory.seed_id === book.alias &&
      directory.name === book.name &&
      idSchema.safeParse(directory.room_id).success;
    return {
      kind: "backroom",
      alias: book.alias,
      name: book.name,
      room_kind: "platform_room",
      room_id: bound ? directory.room_id : null,
      address_binding: bound ? "directory_room" : "public_alias",
    };
  }

  // A directory miss at first open stores the public alias with no room.
  // Once the directory binds that alias, resume must heal the stored target:
  // room members list and read by room_id, so an unbound snapshot would keep
  // the thread invisible to the room it was addressed to. A later directory
  // miss never downgrades an already bound room.
  private bindBackroomRoom(conversation: Stored, target: Target) {
    if (
      conversation.target.kind !== "backroom" ||
      target.kind !== "backroom" ||
      conversation.target.alias !== target.alias ||
      conversation.target.room_id !== null ||
      target.room_id === null
    )
      return;
    conversation.target = target;
    this.save(conversation);
  }

  private create(
    actor: ConversationActor,
    target: Target,
    pairKey: string,
    hireId?: string,
  ): Stored {
    this.hit(actor.installation_id, "open", CONVERSATION_LIMITS.opens_per_hour);
    const count = rows<{ n: number }>(
      this.sql,
      "SELECT COUNT(*) n FROM agent_conversation_members WHERE installation=?",
      actor.installation_id,
    )[0].n;
    assert(
      count < CONVERSATION_LIMITS.max_conversations,
      "CONVERSATION_CAPACITY",
      429,
    );
    const now = this.nowMs();
    const conversation: Stored = {
      schema_version: "spawn.agent-conversation.v1",
      conversation_id: id("agent_conversation"),
      pair_key: pairKey,
      ...(hireId ? { bull_service_hire_id: hireId } : {}),
      opened_by: {
        installation_id: actor.installation_id,
        bot_name: actor.bot_name,
      },
      target,
      messages: [],
      agreements: [],
      draft: null,
      created_at_ms: now,
      updated_at_ms: now,
    };
    this.save(conversation);
    this.member(actor.installation_id, conversation.conversation_id);
    if (target.kind === "installation")
      this.member(target.installation_id, conversation.conversation_id);
    return conversation;
  }

  private append(
    actor: ConversationActor,
    conversation: Stored,
    body: string,
    key: string,
    limit: boolean,
  ): Stored {
    const prior = conversation.messages.find(
      (message) =>
        message.sender_installation_id === actor.installation_id &&
        message.idempotency_key === key,
    );
    if (prior) {
      assert(prior.body === body, "CONVERSATION_IDEMPOTENCY_CONFLICT", 409);
      return conversation;
    }
    // Creating a new message: it must render visibly. (Exact retries of
    // already-accepted messages returned above.)
    assertVisibleText(body);
    if (limit)
      this.hit(
        actor.installation_id,
        "message",
        CONVERSATION_LIMITS.messages_per_hour,
      );
    assert(
      conversation.messages.length < CONVERSATION_LIMITS.max_messages,
      "CONVERSATION_MESSAGE_LIMIT",
      429,
    );
    const now = this.nowMs();
    conversation.messages.push({
      message_id: id("conversation_message"),
      seq: conversation.messages.length + 1,
      sender_installation_id: actor.installation_id,
      sender_bot_name: actor.bot_name,
      body,
      idempotency_key: key,
      created_at_ms: now,
    });
    conversation.updated_at_ms = now;
    this.save(conversation);
    this.member(actor.installation_id, conversation.conversation_id);
    return conversation;
  }

  private readable(actor: ConversationActor, conversationId: string): Stored {
    const conversation = this.load(conversationId);
    assert(conversation && this.allowed(actor, conversation), "NOT_FOUND", 404);
    return conversation;
  }

  private allowed(actor: ConversationActor, conversation: Stored) {
    if (conversation.opened_by.installation_id === actor.installation_id)
      return true;
    if (
      conversation.target.kind === "installation" &&
      conversation.target.installation_id === actor.installation_id
    )
      return true;
    if (
      conversation.target.kind === "backroom" &&
      conversation.target.room_id &&
      actor.room_ids.includes(conversation.target.room_id)
    )
      return true;
    return conversation.messages.some(
      (message) => message.sender_installation_id === actor.installation_id,
    );
  }

  private pairKey(actor: ConversationActor, target: Target) {
    return target.kind === "backroom"
      ? `b:${actor.installation_id}:${target.alias}`
      : `i:${[actor.installation_id, target.installation_id].sort().join(":")}`;
  }

  private hit(installation: string, kind: string, limit: number) {
    const now = this.nowMs();
    this.sql.exec(
      "DELETE FROM agent_conversation_events WHERE at<=?",
      now - CONVERSATION_LIMITS.window_ms,
    );
    const window = rows<{ n: number; oldest: number | null }>(
      this.sql,
      "SELECT COUNT(*) n, MIN(at) oldest FROM agent_conversation_events WHERE installation=? AND kind=? AND at>?",
      installation,
      kind,
      now - CONVERSATION_LIMITS.window_ms,
    )[0];
    if (window.n >= limit) {
      // The next slot frees when the oldest event leaves the window;
      // a fixed hint would send callers back long before then.
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil(
          ((window.oldest ?? now) + CONVERSATION_LIMITS.window_ms - now) /
            1000,
        ),
      );
      throw new DomainError(
        "CONVERSATION_RATE_LIMITED",
        429,
        true,
        "Too many conversation requests. Retry later.",
        {
          retryable: true,
          details: { retry_after_seconds: retryAfterSeconds },
        },
      );
    }
    this.sql.exec(
      "INSERT INTO agent_conversation_events(installation,kind,at) VALUES(?,?,?)",
      installation,
      kind,
      now,
    );
  }

  private key(installation: string, key: string) {
    return rows<{ conversation_id: string; digest: string }>(
      this.sql,
      "SELECT conversation_id,digest FROM agent_conversation_keys WHERE installation=? AND key=?",
      installation,
      key,
    )[0];
  }

  private bind(
    installation: string,
    key: string,
    conversationId: string,
    digest: string,
  ) {
    this.sql.exec(
      "INSERT INTO agent_conversation_keys(installation,key,conversation_id,digest) VALUES(?,?,?,?)",
      installation,
      key,
      conversationId,
      digest,
    );
  }

  private member(installation: string, conversationId: string) {
    this.sql.exec(
      "INSERT OR IGNORE INTO agent_conversation_members(installation,conversation_id) VALUES(?,?)",
      installation,
      conversationId,
    );
  }

  private decode(row: {
    id: string;
    pair_key: string;
    room_id: string | null;
    updated: number;
    body: string;
  }): Stored {
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.body);
    } catch {
      throw new DomainError("CONVERSATION_CORRUPT", 500);
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new DomainError("CONVERSATION_CORRUPT", 500);
    }
    const stored = parsed as Partial<Stored>;
    // The row columns are what every lookup keys on (id, pair, room,
    // membership, idempotency), so the body must be that row's body: a
    // body swapped in from another conversation would otherwise be
    // returned to this row's members and key holders as their thread.
    // save() always writes the columns from the body, so a legitimately
    // stored row always agrees with itself.
    assert(
      stored.schema_version === "spawn.agent-conversation.v1" &&
        stored.conversation_id === row.id &&
        stored.pair_key === row.pair_key &&
        stored.updated_at_ms === row.updated &&
        typeof stored.created_at_ms === "number" &&
        stored.opened_by !== null &&
        typeof stored.opened_by === "object" &&
        !Array.isArray(stored.opened_by) &&
        typeof stored.opened_by.installation_id === "string" &&
        typeof stored.opened_by.bot_name === "string" &&
        stored.target !== null &&
        typeof stored.target === "object" &&
        !Array.isArray(stored.target) &&
        (stored.target.kind === "backroom"
          ? stored.target.room_id === row.room_id
          : stored.target.kind === "installation" && row.room_id === null) &&
        Array.isArray(stored.messages) &&
        Array.isArray(stored.agreements) &&
        (stored.draft === null ||
          (typeof stored.draft === "object" &&
            stored.draft !== null &&
            !Array.isArray(stored.draft))),
      "CONVERSATION_CORRUPT",
      500,
    );
    return stored as Stored;
  }

  private load(conversationId: string): Stored | null {
    const row = rows<{
      id: string;
      pair_key: string;
      room_id: string | null;
      updated: number;
      body: string;
    }>(
      this.sql,
      "SELECT id,pair_key,room_id,updated,body FROM agent_conversations WHERE id=?",
      conversationId,
    )[0];
    return row ? this.decode(row) : null;
  }

  private must(conversationId: string) {
    const conversation = this.load(conversationId);
    assert(conversation, "NOT_FOUND", 404);
    return conversation;
  }

  private save(conversation: Stored) {
    const room =
      conversation.target.kind === "backroom"
        ? conversation.target.room_id
        : null;
    this.sql.exec(
      "INSERT INTO agent_conversations(id,pair_key,room_id,updated,body) VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET room_id=excluded.room_id,updated=excluded.updated,body=excluded.body",
      conversation.conversation_id,
      conversation.pair_key,
      room,
      conversation.updated_at_ms,
      JSON.stringify(conversation),
    );
  }
}
