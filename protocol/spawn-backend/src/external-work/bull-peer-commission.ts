import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import { assert, hash, rows, type SqlLike } from "../common";
import { inputReferenceSchema } from "../commissioning/contracts";
import type { BullFundedTerms, BullOrder } from "./bull-funded-order";
import { idSchema, type ExternalPrincipal } from "./contracts";

const positiveRevision = z.number().int().positive().safe();
const endpoint = z
  .object({
    project_id: idSchema,
    room_id: idSchema,
    installation_id: idSchema,
  })
  .strict();

// Reuse the existing external-work media ceiling. These are byte limits,
// not a new financial or publication mandate.
const maxSelectedInputBytes = 16 * 1024 * 1024;
const maxSelectedInputChunks = 65536;
const inputByteCount = z.number().int().positive().max(maxSelectedInputBytes);
export const bullPeerSelectedInputPolicy = z
  .object({
    schema: z.literal("bull_peer_selected_input.v1"),
    media_type: z.enum([
      "text/plain",
      "application/json",
      "image/png",
      "image/jpeg",
      "image/webp",
      "video/mp4",
      "application/octet-stream",
    ]),
    byte_length: inputByteCount,
    max_bytes: inputByteCount,
  })
  .strict()
  .refine((policy) => policy.byte_length <= policy.max_bytes);
export type BullPeerSelectedInputPolicy = z.infer<typeof bullPeerSelectedInputPolicy>;

export interface BullPeerSelectedInputSource {
  // Authoritative storage metadata, not a claim from the recipient.
  media_type: string;
  byte_length: number;
  body: ReadableStream<Uint8Array>;
}

export const peerCommissionRequest = z
  .object({
    parent_order_id: idSchema,
    stage_id: idSchema,
    stage_revision: positiveRevision,
    buyer: endpoint,
    provider: endpoint,
    selected_input: inputReferenceSchema,
    // Optional only to retain the exact hash of historical requests. New
    // media transfers must use the versioned bounded release entrypoint.
    selected_input_policy: bullPeerSelectedInputPolicy.optional(),
    service_revision: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    max_micro_usdc: z.string().regex(/^[1-9][0-9]{0,18}$/),
  })
  .strict();

export type PeerCommissionRequest = z.infer<typeof peerCommissionRequest>;

type PeerReturn = {
  outcome: "returned";
  child_order_id: string;
  order_digest: string;
  job_id: string;
  artifact_hash: string;
  artifact_revision: number;
  delivery_receipt_id: string;
  review_receipt_id: string;
  settlement_tx: string;
  disposition_tx?: string;
};

type PeerRefund = {
  outcome: "refunded";
  child_order_id: string;
  order_digest: string;
  principal_micro_usdc: string;
  settlement_tx: string;
  disposition_tx?: string;
};
type UnreviewedPayment = Omit<PeerRefund, "outcome"> & {
  outcome: "released_unreviewed";
};
type PeerOutcome = PeerReturn | PeerRefund | UnreviewedPayment;

interface ParentAuthority {
  /** Check current authority for the parent stage, selected input and service endpoints. Check available funds in reserveBudget only. */
  canCommission(
    request: PeerCommissionRequest,
    terms: BullFundedTerms,
  ): boolean;
  /** Reserve this child against the parent budget in the same SQL transaction. */
  reserveBudget(
    request: PeerCommissionRequest,
    terms: BullFundedTerms,
  ): boolean;
  /** Resolve the current recipient installation and its grant to this input in the source authority. */
  canReleaseInput(
    request: PeerCommissionRequest,
    recipient: ExternalPrincipal,
  ): boolean;
  /** Verify the grant to read these specific returned bytes for the named parent. */
  canReceive(request: PeerCommissionRequest, result: PeerReturn): boolean;
  /** Authorize reconciliation of the parent financial hold without granting access to files. */
  canReconcileRefund(
    request: PeerCommissionRequest,
    refund: PeerRefund,
  ): boolean;
  /** Reconcile paid principal without selecting bytes or advancing the parent stage. */
  canReconcileUnreviewedRelease?(
    request: PeerCommissionRequest,
    result: UnreviewedPayment,
  ): boolean;
  applyUnreviewedRelease?(
    request: PeerCommissionRequest,
    result: UnreviewedPayment,
  ): boolean;
  /** Close the original hold against the verified refund. Keep fees separate and leave the stage unadvanced. */
  applyRefund(request: PeerCommissionRequest, refund: PeerRefund): boolean;
  /** Account for the original hold, retain the selected bytes and advance the expected stage atomically. */
  apply(
    request: PeerCommissionRequest,
    result: PeerReturn,
    bytes: Uint8Array,
  ): boolean;
}

type Link = {
  child: string;
  digest: string;
  request: string;
  receipt: string | null;
};

/** Parent-side host API. Source the child order from its authenticated journal. Network
 * dispatch and signing happen outside the parent transaction, after its binding is durable. */
export class BullPeerCommissions {
  constructor(
    private sql: SqlLike,
    private transaction: <T>(run: () => T) => T,
    private parent: ParentAuthority,
    private now: () => number = Date.now,
  ) {
    sql.exec(`CREATE TABLE IF NOT EXISTS bull_peer_commissions(
      source_project TEXT NOT NULL, source_room TEXT NOT NULL, parent_order TEXT NOT NULL,
      stage TEXT NOT NULL, revision INTEGER NOT NULL, child TEXT UNIQUE NOT NULL,
      digest TEXT NOT NULL, request TEXT NOT NULL, receipt TEXT,
      PRIMARY KEY(source_project,source_room,parent_order,stage,revision))`);
  }

  bind(rawRequest: PeerCommissionRequest, terms: BullFundedTerms) {
    const request = peerCommissionRequest.parse(rawRequest);
    assert(
      (request.buyer.project_id !== request.provider.project_id ||
        request.buyer.room_id !== request.provider.room_id) &&
        request.buyer.installation_id !== request.provider.installation_id &&
        request.buyer.installation_id === terms.buyer_installation &&
        request.provider.installation_id === terms.seller_installation &&
        request.parent_order_id !== terms.order_id &&
        request.service_revision === terms.service_revision &&
        terms.peer_request_digest === hash(request) &&
        terms.chain === "base" &&
        terms.currency === "usdc" &&
        BigInt(terms.amount_micro) > 0n &&
        BigInt(terms.amount_micro) <= BigInt(request.max_micro_usdc),
      "BULL_PEER_TERMS_MISMATCH",
      409,
    );
    const slot = [
      request.buyer.project_id,
      request.buyer.room_id,
      request.parent_order_id,
      request.stage_id,
      request.stage_revision,
    ] as const;
    const orderDigest = hash(terms);
    return this.transaction(() => {
      assert(
        this.parent.canCommission(request, terms) === true,
        "BULL_PEER_COMMISSION_DENIED",
        403,
      );
      const prior = rows<Link>(
        this.sql,
        `SELECT child,digest,request,receipt FROM bull_peer_commissions
        WHERE child=? OR (source_project=? AND source_room=? AND parent_order=? AND stage=? AND revision=?)`,
        terms.order_id,
        ...slot,
      );
      if (prior.length) {
        assert(
          prior.length === 1 &&
            prior[0].child === terms.order_id &&
            prior[0].digest === orderDigest,
          "BULL_PEER_ORIGINAL_REQUIRED",
          409,
        );
      } else {
        assert(
          this.parent.reserveBudget(request, terms) === true,
          "BULL_PEER_BUDGET_DENIED",
          409,
        );
        this.sql.exec(
          `INSERT INTO bull_peer_commissions(source_project,source_room,parent_order,stage,revision,child,digest,request)
          VALUES(?,?,?,?,?,?,?,?)`,
          ...slot,
          terms.order_id,
          orderDigest,
          JSON.stringify(request),
        );
      }
      return terms.order_id;
    });
  }

  private original(childOrderId: string) {
    const link = rows<Link>(
      this.sql,
      "SELECT child,digest,request,receipt FROM bull_peer_commissions WHERE child=?",
      childOrderId,
    )[0];
    assert(link, "BULL_PEER_ORDER_UNKNOWN", 404);
    return {
      ...link,
      request: peerCommissionRequest.parse(JSON.parse(link.request)),
    };
  }

  private inputAccess(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
  ) {
    const link = this.original(childOrderId);
    const request = link.request;
    const checkRecipient = () => {
      assert(
        recipient.project_id === request.provider.project_id &&
          recipient.installation_id === request.provider.installation_id &&
          recipient.room_ids.includes(request.provider.room_id) &&
          (!recipient.job_ids.length ||
            recipient.job_ids.includes(childOrderId)) &&
          recipient.expires_at_ms > this.now() &&
          recipient.scopes.includes("artifacts:read_selected") &&
          this.parent.canReleaseInput(request, recipient) === true,
        "BULL_PEER_INPUT_DENIED",
        403,
      );
    };
    const checkJob = async () => {
      const order = await readChild(childOrderId);
      assert(
        order?.terms.order_id === childOrderId &&
          order.order_digest === link.digest &&
          hash(order.terms) === link.digest &&
          order.terms.peer_request_digest === hash(request) &&
          order.job_id === childOrderId &&
          (order.status === "funded" ||
            order.status === "delivered" ||
            (order.status === "reviewed" &&
              order.review?.decision === "reject")) &&
          order.terms.expires_at_seconds * 1000 > this.now() &&
          order.approvals.seller.owner_id === recipient.owner_id,
        "BULL_PEER_JOB_NOT_ACTIVE",
        409,
      );
      checkRecipient();
    };
    return { request, checkRecipient, checkJob };
  }

  /** Historical request reader. It cannot be used to bypass the byte policy
   * of a newly pinned selected input. */
  async releaseInput(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
    readFile: (
      input: PeerCommissionRequest["selected_input"],
    ) => Promise<Uint8Array>,
  ) {
    const { request, checkRecipient, checkJob } = this.inputAccess(
      childOrderId, recipient, readChild,
    );
    checkRecipient();
    assert(!request.selected_input_policy, "BULL_PEER_BOUNDED_INPUT_REQUIRED", 409);
    await checkJob();
    const input = Object.freeze({ ...request.selected_input });
    const file = await readFile(input);
    assert(file instanceof Uint8Array, "BULL_PEER_ARTIFACT_MISMATCH", 409);
    const bytes = new Uint8Array(file);
    assert(
      "sha256:" + bytesToHex(sha256(bytes)) === input.content_hash,
      "BULL_PEER_ARTIFACT_MISMATCH",
      409,
    );
    await checkJob();
    checkRecipient();
    return bytes;
  }

  /** Read only the originally selected revision. The host opens its
   * authenticated storage object using the exact signed policy; bytes cannot
   * be handed to the recipient until the full digest and current grant pass. */
  async releaseBoundedInput(
    childOrderId: string,
    recipient: ExternalPrincipal,
    readChild: (id: string) => Promise<BullOrder | null>,
    readFile: (
      input: Readonly<PeerCommissionRequest["selected_input"]>,
      policy: Readonly<BullPeerSelectedInputPolicy>,
    ) => Promise<BullPeerSelectedInputSource>,
  ) {
    const { request, checkRecipient, checkJob } = this.inputAccess(
      childOrderId, recipient, readChild,
    );
    checkRecipient();
    assert(request.selected_input_policy, "BULL_PEER_INPUT_POLICY_REQUIRED", 409);
    const policy = Object.freeze({ ...request.selected_input_policy });
    const input = Object.freeze({ ...request.selected_input });
    await checkJob();
    const source = await readFile(input, policy);
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let done = false;
    try {
      // The grant or original funded child may have changed during storage I/O.
      await checkJob();
      checkRecipient();
      assert(
        source.media_type === policy.media_type &&
          source.byte_length === policy.byte_length &&
          source.byte_length <= policy.max_bytes,
        "BULL_PEER_ARTIFACT_MISMATCH",
        409,
      );
      reader = source.body.getReader();
      const bytes = new Uint8Array(policy.byte_length);
      let offset = 0;
      let chunks = 0;
      for (;;) {
        const next = await reader.read();
        checkRecipient();
        if (next.done) {
          done = true;
          break;
        }
        assert(
          ++chunks <= maxSelectedInputChunks &&
            next.value instanceof Uint8Array &&
            next.value.byteLength > 0 &&
            next.value.byteLength <= bytes.byteLength - offset,
          "BULL_PEER_ARTIFACT_MISMATCH",
          409,
        );
        bytes.set(next.value, offset);
        offset += next.value.byteLength;
      }
      assert(
        offset === policy.byte_length &&
          "sha256:" + bytesToHex(sha256(bytes)) === input.content_hash,
        "BULL_PEER_ARTIFACT_MISMATCH",
        409,
      );
      await checkJob();
      checkRecipient();
      return bytes;
    } finally {
      // Do not keep consuming a rejected or revoked stream. A cleanup failure
      // cannot replace the original verification result.
      if (reader) {
        try {
          if (!done) await reader.cancel();
        } catch {
          // The store may have already closed the stream.
        } finally {
          reader.releaseLock();
        }
      } else {
        try {
          await source.body.cancel();
        } catch {
          // The store may have already closed the stream.
        }
      }
    }
  }

  private commitOutcome(
    link: ReturnType<BullPeerCommissions["original"]>,
    result: PeerOutcome,
    apply: () => boolean,
  ) {
    return this.transaction(() => {
      this.authorizeOutcome(link.request, result);
      const current = this.original(link.child);
      if (current.receipt) {
        assert(
          hash(JSON.parse(current.receipt)) === hash(result),
          "BULL_PEER_ORIGINAL_REQUIRED",
          409,
        );
      } else {
        assert(apply() === true, "BULL_PEER_STAGE_CHANGED", 409);
        this.sql.exec(
          "UPDATE bull_peer_commissions SET receipt=? WHERE child=?",
          JSON.stringify(result),
          link.child,
        );
      }
      return result;
    });
  }

  private authorizeOutcome(
    request: PeerCommissionRequest,
    result: PeerOutcome,
  ) {
    const permitted =
      result.outcome === "released_unreviewed"
        ? this.parent.canReconcileUnreviewedRelease?.(request, result)
        : result.outcome === "refunded"
          ? this.parent.canReconcileRefund(request, result)
          : this.parent.canReceive(request, result);
    assert(permitted === true, "BULL_PEER_RETURN_DENIED", 403);
  }

  async receive(
    childOrderId: string,
    readChild: (id: string) => Promise<BullOrder | null>,
    readSelectedBytes: (
      request: PeerCommissionRequest,
      result: PeerReturn,
    ) => Promise<Uint8Array>,
  ): Promise<PeerOutcome> {
    const link = this.original(childOrderId);
    const request = link.request;
    if (link.receipt) {
      const result: PeerOutcome = JSON.parse(link.receipt);
      this.authorizeOutcome(request, result);
      return result;
    }

    const order = await readChild(childOrderId);
    assert(
      order?.terms.order_id === childOrderId &&
        order.order_digest === link.digest &&
        hash(order.terms) === link.digest &&
        order.terms.peer_request_digest === hash(request),
      "BULL_PEER_ORIGINAL_REQUIRED",
      409,
    );
    const disposition = order.deferred_credit
      ? { disposition_tx: order.deferred_credit.receipt.transaction_hash }
      : {};
    if (
      order.status === "released_unreviewed" &&
      order.terminal?.kind === "release" &&
      order.observed_settlement?.review_chronology === "unproven"
    ) {
      const result: UnreviewedPayment = {
        outcome: "released_unreviewed",
        child_order_id: childOrderId,
        order_digest: link.digest,
        principal_micro_usdc: order.terminal.amount_micro,
        settlement_tx: order.terminal.transaction_hash,
        ...disposition,
      };
      return this.commitOutcome(
        link,
        result,
        () => this.parent.applyUnreviewedRelease?.(request, result) === true,
      );
    }
    if (order.status === "refunded" && order.terminal?.kind === "refund") {
      const result: PeerRefund = {
        outcome: "refunded",
        child_order_id: childOrderId,
        order_digest: link.digest,
        principal_micro_usdc: order.terminal.amount_micro,
        settlement_tx: order.terminal.transaction_hash,
        ...disposition,
      };
      return this.commitOutcome(link, result, () =>
        this.parent.applyRefund(request, result),
      );
    }
    assert(
      order.status === "released" &&
        order.terminal?.kind === "release" &&
        order.job_id === childOrderId &&
        order.review?.decision === "accept" &&
        order.delivery &&
        order.review.order_digest === link.digest &&
        hash(order.review.delivery) === hash(order.delivery),
      "BULL_PEER_RETURN_PENDING",
      409,
    );
    const result: PeerReturn = {
      outcome: "returned",
      child_order_id: childOrderId,
      order_digest: link.digest,
      job_id: order.job_id,
      artifact_hash: order.delivery.artifact_hash,
      artifact_revision: order.delivery.revision,
      delivery_receipt_id: order.delivery.receipt_id,
      review_receipt_id: order.review.receipt_id,
      ...disposition,
      settlement_tx: order.terminal.transaction_hash,
    };
    assert(
      this.parent.canReceive(request, result) === true,
      "BULL_PEER_RETURN_DENIED",
      403,
    );
    const selected = await readSelectedBytes(request, result);
    assert(selected instanceof Uint8Array, "BULL_PEER_ARTIFACT_MISMATCH", 409);
    const bytes = new Uint8Array(selected);
    assert(
      "sha256:" + bytesToHex(sha256(bytes)) === result.artifact_hash,
      "BULL_PEER_ARTIFACT_MISMATCH",
      409,
    );
    return this.commitOutcome(link, result, () =>
      this.parent.apply(request, result, bytes),
    );
  }
}
