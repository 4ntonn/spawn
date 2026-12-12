import type { Digest, Endpoint, Envelope } from "./research-exchange.mjs";

export type ResearchTransportAction = "append" | "append_replay" | "specialist" | "dispatch" | "retry" | "ack" | "receive" | "receive_replay" | "status" | "read";
export type ResearchDeliveryReceipt = { delivery_id: Digest; envelope_sha256: Digest };
export type ResearchDeliveryPacket = ResearchDeliveryReceipt & {
  coordinator: Endpoint;
  previous_delivery_id: Digest | null;
  envelope: Envelope;
};
export type ResearchDeliveryStatus = ResearchDeliveryReceipt & {
  state: "queued" | "leased" | "delivered" | "blocked" | "stopped_local";
  attempts: number;
  max_attempts: number;
};
/** This port must be implemented by the native authenticated authority. It is
 * deliberately synchronous so the final permission check stays in the same
 * storage transaction as the mutation. Never accept a caller-supplied gate. */
export type ResearchTransportAuthority<Subject> = (
  action: ResearchTransportAction, subject: Subject, packet: ResearchDeliveryPacket,
) => boolean;
export class ResearchThreadTransport<Subject> {
  constructor(
    sql: { exec(query: string, ...params: any[]): Iterable<unknown> },
    atomic: <T>(work: () => T) => T,
    scope: Endpoint,
    wire: Pick<typeof import("./research-exchange.mjs"), "parseEnvelope" | "parseRetainedEnvelope" | "canonicalJson" | "originalScope">,
    hash: (value: string) => Digest,
    authorize: ResearchTransportAuthority<Subject>,
    now?: () => number,
    capacityProfile?: 'retained' | 'local-owner-terminal-expiry',
  );
  append(raw: unknown, subject: Subject): ResearchDeliveryReceipt;
  next(subject: Subject, id?: Digest): ResearchDeliveryPacket | null;
  retry(id: Digest, subject: Subject): ResearchDeliveryReceipt;
  acknowledge(raw: unknown, subject: Subject): ResearchDeliveryReceipt;
  receive(raw: unknown, subject: Subject): ResearchDeliveryReceipt;
  status(id: Digest, subject: Subject): ResearchDeliveryStatus;
  read(id: Digest, subject: Subject): Envelope;
}
