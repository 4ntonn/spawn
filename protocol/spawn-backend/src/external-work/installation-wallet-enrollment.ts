import { getAddress } from "ethers";
import { attachMessage, observeCircleAttach, type AttachChallenge, type CircleAttachHost } from "./circle-agent-attach-control.ts";
import { hash, one, require as check } from "../core/offline-conversation.mjs";
import type { WorkbenchStorage } from "../core/offline-conversation.mjs";

export type AgentWalletNetwork = "eip155:8453" | "eip155:84532";
type State = "reserved" | "awaiting_provider" | "bound" | "revoked";
type Wallet = { setId: string; walletId: string; address: string };
type Installation = { ownerId: string; installationId: string; hostId: string; epoch: number; accountRef: string };
type Request = { intentId: string; network: AgentWalletNetwork } & (
  | { mode: "create" }
  | { mode: "attach" | "circle-attach"; wallet: Wallet }
);
export type WalletEnrollment = Installation & {
  intentId: string; network: AgentWalletNetwork; mode: Request["mode"]; state: State;
  setId: string | null; walletId: string | null; address: string | null;
  proofRef: string | null; createDispatched: 0 | 1;
};
type Evidence = Wallet & { proofRef: string; createIntentId: string | null };
type Action = "enroll" | "receive" | "inspect" | "revoke";

/** Trusted, synchronous ports. Resolve the current owner/installation and provider account
 * from authenticated authority. For "inspect", allow an owner to read historical epochs.
 * Verify a wallet-control proof against the complete reserved intent, owner inventory,
 * network and wallet. For create, also verify the provider result belongs to this
 * intent's idempotency key. Keep credentials and proof bytes outside this registry. */
export interface EnrollmentAuthority<Subject, Proof> {
  resolve(subject: Subject, action: Action, installationId: string, network: AgentWalletNetwork): Installation | null;
  verify(intent: Readonly<WalletEnrollment>, proof: Proof, originalCreateIntentId: string | null): Evidence | null;
}

const validId = (id: unknown): id is string => typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,159}$/.test(id);
const validIntent = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);
function validateNetwork(network: AgentWalletNetwork) {
  check(network === "eip155:8453" || network === "eip155:84532", "WALLET_NETWORK_UNSUPPORTED");
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function ownData(obj: unknown, key: string, code: string): unknown {
  check(isRecord(obj), code);
  let desc: PropertyDescriptor | undefined;
  try {
    desc = Object.getOwnPropertyDescriptor(obj, key);
  } catch {
    throw Error(code);
  }
  check(desc !== undefined && desc.enumerable === true && "value" in desc, code);
  return desc.value;
}
function normalizeWallet(wallet: unknown): Wallet {
  const setId = ownData(wallet, "setId", "WALLET_INVALID_INVENTORY");
  const walletId = ownData(wallet, "walletId", "WALLET_INVALID_INVENTORY");
  check(validId(setId) && validId(walletId), "WALLET_INVALID_INVENTORY");
  const address = ownData(wallet, "address", "WALLET_INVALID_ADDRESS");
  check(typeof address === "string" && /^0x[0-9a-fA-F]{40}$/.test(address) && !/^0x0{40}$/.test(address), "WALLET_INVALID_ADDRESS");
  try {
    return { setId, walletId, address: getAddress(address).toLowerCase() };
  } catch {
    throw Error("WALLET_INVALID_ADDRESS");
  }
}
const sameWallet = (record: Pick<WalletEnrollment, "setId" | "walletId" | "address">, wallet: Wallet) =>
  record.setId === wallet.setId && record.walletId === wallet.walletId && record.address === wallet.address;
function assertEnrollment(row: WalletEnrollment): WalletEnrollment {
  const wallet = [row.setId, row.walletId, row.address];
  const hasWallet = wallet.every((part) => part !== null);
  check(
    validIntent(row.intentId) && validId(row.ownerId) && validId(row.installationId) &&
      validId(row.hostId) && validId(row.accountRef) &&
      Number.isSafeInteger(row.epoch) && row.epoch >= 0 &&
      (row.network === "eip155:8453" || row.network === "eip155:84532") &&
      (row.mode === "create" || row.mode === "attach" || row.mode === "circle-attach") &&
      (row.state === "reserved" || row.state === "awaiting_provider" ||
        row.state === "bound" || row.state === "revoked") &&
      (row.createDispatched === 0 || row.createDispatched === 1) &&
      (hasWallet || wallet.every((part) => part === null)) &&
      (!hasWallet ||
        (validId(row.setId) && validId(row.walletId) &&
          typeof row.address === "string" && /^0x[0-9a-f]{40}$/.test(row.address) &&
          !/^0x0{40}$/.test(row.address))) &&
      (row.proofRef === null || /^sha256:[0-9a-f]{64}$/.test(row.proofRef)) &&
      (row.state !== "bound" || (hasWallet && row.proofRef !== null)) &&
      ((row.state !== "reserved" && row.state !== "awaiting_provider") || row.proofRef === null) &&
      (row.mode === "create"
        ? row.state !== "reserved" && row.state !== "awaiting_provider" || !hasWallet
        : hasWallet) &&
      (row.createDispatched === 0 || (row.mode === "create" && row.state !== "reserved")) &&
      (row.state !== "awaiting_provider" || (row.mode === "create" && row.createDispatched === 1)),
    "WALLET_ENROLLMENT_CORRUPT",
  );
  return row;
}

/** Use one installation-registry database for all owners and installations. This
 * registry binds Circle agent wallets for receiving only; it issues no spending grant. */
export class InstallationWalletEnrollments<Subject, Proof> {
  private readonly store: Pick<WorkbenchStorage, "sql" | "atomic">;
  private readonly authority: EnrollmentAuthority<Subject, Proof>;

  private readonly circleAttachHost?: CircleAttachHost;
  private readonly now: () => number;

  constructor(store: Pick<WorkbenchStorage, "sql" | "atomic">, authority: EnrollmentAuthority<Subject, Proof>,
    circleAttachHost?: CircleAttachHost, now = Date.now) {
    this.circleAttachHost = circleAttachHost;
    this.now = now;
    this.store = store;
    this.authority = authority;
    store.atomic(() => {
      store.sql.exec(`CREATE TABLE IF NOT EXISTS agent_wallet_attach_controls_v1 (
        intentId TEXT PRIMARY KEY, nonce TEXT NOT NULL, expires INTEGER NOT NULL, controlRef TEXT)`);
      store.sql.exec(`CREATE TABLE IF NOT EXISTS agent_wallet_enrollments_v1 (
        intentId TEXT PRIMARY KEY, ownerId TEXT NOT NULL, installationId TEXT NOT NULL,
        hostId TEXT NOT NULL, epoch INTEGER NOT NULL, accountRef TEXT NOT NULL,
        network TEXT NOT NULL, mode TEXT NOT NULL, state TEXT NOT NULL,
        setId TEXT, walletId TEXT, address TEXT, proofRef TEXT, createDispatched INTEGER NOT NULL DEFAULT 0,
        UNIQUE(installationId, epoch, network)
      )`);
      store.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS agent_wallet_live_slot_v1 ON
        agent_wallet_enrollments_v1(installationId, network) WHERE state <> 'revoked'`);
      store.sql.exec(`CREATE TABLE IF NOT EXISTS agent_wallet_assignments_v1 (
        network TEXT NOT NULL, setId TEXT NOT NULL, walletId TEXT NOT NULL, address TEXT NOT NULL,
        ownerId TEXT NOT NULL, installationId TEXT NOT NULL, accountRef TEXT NOT NULL,
        PRIMARY KEY(network, address), UNIQUE(network, walletId), UNIQUE(network, setId)
      )`);
      store.sql.exec(`CREATE UNIQUE INDEX IF NOT EXISTS agent_wallet_dedicated_slot_v1 ON
        agent_wallet_assignments_v1(installationId, network)`);
    });
  }

  reserve(subject: Subject, installationId: string, request: Request): WalletEnrollment {
    return this.store.atomic(() => {
      const { mode, network, intentId } = request;
      const owner = this.resolve(subject, "enroll", installationId, network);
      check(validIntent(intentId) && (mode === "create" || mode === "attach" || mode === "circle-attach"),
        "WALLET_INVALID_INTENT");
      const requested = mode === "create" ? null : normalizeWallet(request.wallet);
      const original = one<WalletEnrollment>(this.store.sql,
        "SELECT * FROM agent_wallet_enrollments_v1 WHERE installationId=? AND network=? AND (epoch=? OR state <> 'revoked') ORDER BY epoch DESC LIMIT 1",
        installationId, network, owner.epoch);
      if (original) {
        assertEnrollment(original);
        check(original.intentId === intentId && original.ownerId === owner.ownerId &&
          original.hostId === owner.hostId && original.accountRef === owner.accountRef &&
          original.epoch === owner.epoch && original.mode === mode &&
          (!requested || sameWallet(original, requested)), "WALLET_ENROLLMENT_CONFLICT");
        return original;
      }
      // The intent id is the registry-wide idempotency key, not one per slot:
      // reusing it for another network, installation or epoch is a conflict.
      check(!one(this.store.sql, "SELECT 1 FROM agent_wallet_enrollments_v1 WHERE intentId=?", intentId),
        "WALLET_ENROLLMENT_CONFLICT");
      const dedicated = one<Installation & Wallet>(this.store.sql,
        "SELECT * FROM agent_wallet_assignments_v1 WHERE installationId=? AND network=?", installationId, network);
      if (dedicated) check(requested && sameWallet(dedicated, requested) && dedicated.ownerId === owner.ownerId &&
        dedicated.accountRef === owner.accountRef, "WALLET_ORIGINAL_ASSIGNMENT_REQUIRED");
      if (mode === "create") check(!this.uncertain(installationId, network), "WALLET_RECONCILE_OR_ATTACH");
      this.store.sql.exec(`INSERT INTO agent_wallet_enrollments_v1
        (intentId, ownerId, installationId, hostId, epoch, accountRef, network, mode, state, setId, walletId, address)
        VALUES(?,?,?,?,?,?,?,?, 'reserved',?,?,?)`, intentId, owner.ownerId, installationId, owner.hostId,
        owner.epoch, owner.accountRef, network, mode, requested?.setId ?? null, requested?.walletId ?? null, requested?.address ?? null);
      if (mode === "circle-attach") this.ensureAttachChallenge(intentId);
      return this.row(intentId);
    });
  }

  /** Only the first caller may dispatch. A lost reply leaves the idempotency key
   * (intentId) available for inventory reconciliation; no automatic second create. */
  claimCreate(subject: Subject, intentId: string): WalletEnrollment | null {
    return this.store.atomic(() => {
      const row = this.authorized(subject, intentId, "enroll");
      check(row.mode === "create" && row.state !== "revoked", "WALLET_CREATE_DENIED");
      if (row.state !== "reserved") return null;
      this.store.sql.exec("UPDATE agent_wallet_enrollments_v1 SET state='awaiting_provider', createDispatched=1 WHERE intentId=?", intentId);
      return this.row(intentId);
    });
  }

  /** A Circle reservation requires the original provider proof and a fresh account-control
   * observation. The challenge survives restart without creating a provider wallet. */
  circleAttachChallenge(subject: Subject, intentId: string) {
    return this.store.atomic(() => {
      const row = this.authorized(subject, intentId, "enroll");
      check(this.circleAttachHost && row.mode === "circle-attach" && row.state === "reserved", "WALLET_ATTACH_CHALLENGE_DENIED");
      const challenge = this.ensureAttachChallenge(intentId);
      return { challengeId: challenge.nonce, expires: challenge.expires, message: attachMessage(row, challenge) };
    });
  }

  async completeCircleAttach(subject: Subject, intentId: string, challengeId: string, signature: string, proof: Proof) {
    const read = () => {
      const row = this.authorized(subject, intentId, "enroll");
      const challenge = this.attachChallenge(intentId);
      check(row.mode === "circle-attach" && (row.state === "reserved" || row.state === "bound") && challenge?.nonce === challengeId,
        "WALLET_ATTACH_CHALLENGE_DENIED");
      if (row.state === "bound") check(challenge.controlRef, "WALLET_ATTACH_OBSERVATION_REQUIRED");
      else check(challenge.expires > this.nowMs(), "WALLET_ATTACH_CHALLENGE_EXPIRED");
      return { row, challenge };
    };
    const first = this.store.atomic(read);
    if (first.row.state === "bound") return first.row;
    // Only an unbound attachment needs the host. A retry of an already-bound
    // row reads stored state only, so it must work on a hostless registry.
    const host = this.circleAttachHost;
    check(host, "WALLET_ATTACH_HOST_REQUIRED");
    const controlRef = await observeCircleAttach(host, first.row, first.challenge, signature);
    return this.store.atomic(() => {
      const { row } = read();
      if (row.state === "bound") return row;
      const bound = this.finish(row, proof, controlRef);
      this.store.sql.exec("UPDATE agent_wallet_attach_controls_v1 SET controlRef=? WHERE intentId=?", controlRef, intentId);
      return bound;
    });
  }
  private nowMs(): number {
    let now: unknown;
    try {
      now = this.now();
    } catch {
      throw Error("WALLET_CLOCK_INVALID");
    }
    check(typeof now === "number" && Number.isSafeInteger(now) && now > 0 && now + 300_000 <= 8.64e15,
      "WALLET_CLOCK_INVALID");
    return now;
  }
  private ensureAttachChallenge(intentId: string) {
    let challenge = this.attachChallenge(intentId);
    const now = this.nowMs();
    if (!challenge || challenge.expires <= now) {
      challenge = { nonce: crypto.randomUUID(), expires: now + 300_000, controlRef: null };
      this.store.sql.exec(`INSERT INTO agent_wallet_attach_controls_v1(intentId,nonce,expires) VALUES(?,?,?)
        ON CONFLICT(intentId) DO UPDATE SET nonce=excluded.nonce,expires=excluded.expires,controlRef=NULL`,
        intentId, challenge.nonce, challenge.expires);
    }
    return challenge;
  }
  private attachChallenge(id: string) {
    return one<AttachChallenge & { controlRef: string | null }>(this.store.sql,
      "SELECT nonce,expires,controlRef FROM agent_wallet_attach_controls_v1 WHERE intentId=?", id);
  }

  complete(subject: Subject, intentId: string, proof: Proof): WalletEnrollment {
    return this.store.atomic(() => {
      const row = this.authorized(subject, intentId, "enroll");
      check(row.mode !== "circle-attach", "WALLET_ATTACH_OBSERVATION_REQUIRED");
      return this.finish(row, proof);
    });
  }
  private finish(row: WalletEnrollment, proof: Proof, controlRef?: string): WalletEnrollment {
    const intentId = row.intentId;
    const isAttach = row.mode === "attach" || row.mode === "circle-attach";
    check(row.state !== "revoked" && (isAttach || row.state !== "reserved"), "WALLET_COMPLETION_DENIED");
    const uncertain = isAttach ? this.uncertain(row.installationId, row.network) : undefined;
    const originalCreate = row.mode === "create" ? row.intentId : uncertain?.intentId ?? null;
    if (uncertain) check(uncertain.ownerId === row.ownerId && uncertain.accountRef === row.accountRef,
      "WALLET_ORIGINAL_ASSIGNMENT_REQUIRED");
    let verified: Evidence | null;
    try {
      const verifyFn = isRecord(this.authority) ? this.authority.verify : undefined;
      check(typeof verifyFn === "function", "WALLET_CONTROL_REQUIRED");
      verified = verifyFn.call(this.authority, Object.freeze({ ...row }), proof, originalCreate);
    } catch {
      throw Error("WALLET_CONTROL_REQUIRED");
    }
    const rawProofRef = ownData(verified, "proofRef", "WALLET_CONTROL_REQUIRED");
    check(typeof rawProofRef === "string" && /^sha256:[0-9a-f]{64}$/.test(rawProofRef), "WALLET_CONTROL_REQUIRED");
    if (originalCreate) {
      check(ownData(verified, "createIntentId", "WALLET_ORIGINAL_CREATE_REQUIRED") === originalCreate, "WALLET_ORIGINAL_CREATE_REQUIRED");
    }
    const proofRef = controlRef ? hash({ providerRef: rawProofRef, controlRef }) : rawProofRef;
    const wallet = normalizeWallet(verified);
    if (isAttach || row.state === "bound") check(sameWallet(row, wallet), "WALLET_ORIGINAL_CHANGED");
    if (row.state === "bound") return row;
    const assignments = [...this.store.sql.exec<Installation & Wallet>(`SELECT * FROM agent_wallet_assignments_v1
      WHERE network=? AND (installationId=? OR address=? OR setId=? OR walletId=?)`, row.network, row.installationId, wallet.address, wallet.setId, wallet.walletId)];
    if (assignments.length) {
      const original = assignments[0];
      check(assignments.length === 1 && original.ownerId === row.ownerId && original.installationId === row.installationId &&
        original.accountRef === row.accountRef && original.setId === wallet.setId && original.address === wallet.address &&
        original.walletId === wallet.walletId, "WALLET_ALREADY_ASSIGNED");
    } else {
      this.store.sql.exec("INSERT INTO agent_wallet_assignments_v1 VALUES(?,?,?,?,?,?,?)",
        row.network, wallet.setId, wallet.walletId, wallet.address, row.ownerId, row.installationId, row.accountRef);
    }
    if (uncertain) {
      // Retain the eventual provider outcome while keeping its obsolete authority revoked.
      this.store.sql.exec("UPDATE agent_wallet_enrollments_v1 SET setId=?, walletId=?, address=?, proofRef=? WHERE intentId=?",
        wallet.setId, wallet.walletId, wallet.address, proofRef, uncertain.intentId);
    }
    this.store.sql.exec(`UPDATE agent_wallet_enrollments_v1 SET state='bound', setId=?, walletId=?, address=?, proofRef=?
      WHERE intentId=?`, wallet.setId, wallet.walletId, wallet.address, proofRef, intentId);
    return this.row(intentId);
  }

  /** Reconnect after losing the client-side intent handle. Historical rows belong to inspect(). */
  current(subject: Subject, installationId: string, network: AgentWalletNetwork): WalletEnrollment | null {
    return this.store.atomic(() => {
      const scope = this.resolve(subject, "inspect", installationId, network);
      const row = one<WalletEnrollment>(this.store.sql, `SELECT * FROM agent_wallet_enrollments_v1
        WHERE ownerId=? AND installationId=? AND hostId=? AND epoch=? AND accountRef=? AND network=?`,
        scope.ownerId, installationId, scope.hostId, scope.epoch, scope.accountRef, network);
      return row ? assertEnrollment(row) : null;
    });
  }

  receiveAddress(subject: Subject, intentId: string): { network: AgentWalletNetwork; address: string } {
    return this.store.atomic(() => {
      const row = this.authorized(subject, intentId, "receive");
      check(row.state === "bound" && row.address, "WALLET_RECEIVE_DENIED");
      return { network: row.network, address: row.address };
    });
  }
  inspect(subject: Subject, intentId: string): WalletEnrollment {
    return this.store.atomic(() => this.authorized(subject, intentId, "inspect"));
  }
  revoke(subject: Subject, intentId: string): WalletEnrollment {
    return this.store.atomic(() => {
      this.authorized(subject, intentId, "revoke");
      this.store.sql.exec("UPDATE agent_wallet_enrollments_v1 SET state='revoked' WHERE intentId=?", intentId);
      return this.row(intentId);
    });
  }
  private uncertain(installationId: string, network: AgentWalletNetwork) {
    const row = one<WalletEnrollment>(this.store.sql, `SELECT * FROM agent_wallet_enrollments_v1 WHERE
      installationId=? AND network=? AND state='revoked' AND createDispatched=1 AND proofRef IS NULL`,
      installationId, network);
    return row ? assertEnrollment(row) : row;
  }
  private row(intentId: string): WalletEnrollment {
    check(validIntent(intentId), "WALLET_ACCESS_DENIED");
    const row = one<WalletEnrollment>(this.store.sql, "SELECT * FROM agent_wallet_enrollments_v1 WHERE intentId=?", intentId);
    check(row, "WALLET_ACCESS_DENIED");
    return assertEnrollment(row);
  }
  private resolve(subject: Subject, action: Action, id: string, network: AgentWalletNetwork): Installation {
    validateNetwork(network);
    let scope: Installation | null;
    try {
      const resolveFn = isRecord(this.authority) ? this.authority.resolve : undefined;
      check(typeof resolveFn === "function", "WALLET_ACCESS_DENIED");
      scope = resolveFn.call(this.authority, subject, action, id, network);
    } catch {
      throw Error("WALLET_ACCESS_DENIED");
    }
    const installationId = ownData(scope, "installationId", "WALLET_ACCESS_DENIED");
    const ownerId = ownData(scope, "ownerId", "WALLET_ACCESS_DENIED");
    const hostId = ownData(scope, "hostId", "WALLET_ACCESS_DENIED");
    const accountRef = ownData(scope, "accountRef", "WALLET_ACCESS_DENIED");
    const epoch = ownData(scope, "epoch", "WALLET_ACCESS_DENIED");
    check(validId(id) && installationId === id && validId(ownerId) &&
      validId(hostId) && validId(accountRef) && typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0, "WALLET_ACCESS_DENIED");
    return { ownerId, installationId: id, hostId, epoch, accountRef };
  }
  private authorized(subject: Subject, intentId: string, action: Action) {
    const row = this.row(intentId);
    const scope = this.resolve(subject, action, row.installationId, row.network);
    check(scope.ownerId === row.ownerId && scope.epoch >= row.epoch, "WALLET_ACCESS_DENIED");
    if (scope.epoch === row.epoch) check(scope.hostId === row.hostId && scope.accountRef === row.accountRef,
      "WALLET_INSTALLATION_CHANGED");
    if (action === "enroll" || action === "receive") check(scope.epoch === row.epoch, "WALLET_INSTALLATION_CHANGED");
    return row;
  }
}
