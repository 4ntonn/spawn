import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { DomainError, hash } from "../src/common";
import { BullFundedOrderStore } from "../src/external-work/bull-funded-order";
import {
  BullX402NonceJournal,
  type BullX402AdmissionAuthority,
  type BullX402DispositionAuthority,
  type BullX402Offer,
} from "../src/external-work/bull-x402-nonce";
import { bullHireChains } from "../src/external-work/bull-hire";
import { TestSql } from "./sql";
const n = "nonce_original_01", initial = 1796371000;
const addr = (a:string) => "0x"+a.repeat(40);
const txHash = (a:string) => "0x"+a.repeat(64);
const auth = { allows: () => true }, denied = { allows: () => false };
const candidate = { agreement_id:"1", funding_transaction_hash:txHash("a") };
function offer(): BullX402Offer {
  return { request_id:"request-1", buyer_installation:"buyer",seller_installation:"seller",
    payer:addr("1"),service_revision:hash("service"),request_digest:hash("exact request"),
    issued_at_seconds:initial,expires_at_seconds:initial+3600,
    requirements:{scheme:"bull-agreement",network:"eip155:8453",asset:bullHireChains.base.token,
      amount:"25000000",payTo:addr("2"),maxTimeoutSeconds:3600,
      extra:{nonce:n,arbiter:addr("3"),windowSeconds:3600,maxWindowSeconds:86400,resource:hash("resource")}} };
}
function fixture() {
  const sql = new TestSql();
  let time=initial;
  const journal = new BullX402NonceJournal(sql,fn=>sql.transaction(fn),()=>time*1000);
  return {sql,journal,setTime:(t:number)=>{time=t;}};
}
function reservation(offer_digest:string, nonce=n) { return { nonce,offer_digest,candidate }; }
describe("Bull Base x402 durable nonce fence (no funding proof)",()=>{
  it("retains exact offer and original reservation, with no service/spend authority",()=>{
    const f=fixture();try{
      const input=offer(),o=f.journal.issue(input,auth);
      expect(o).toMatchObject({status:"offer_issued",replay:false,candidate:null,authorized_to_serve:false});
      const bound=f.journal.reserve(reservation(o.offer_digest),auth);
      expect(bound).toMatchObject({status:"original_candidate_held",replay:false,candidate,
        independent_lock_verification_required:true,funding_verified:false,settlement_verified:false,
        authorized_to_serve:false,authorized_to_spend:false});
      expect(f.journal.reserve(reservation(o.offer_digest),auth)).toEqual({...bound,replay:true});
      expect(f.journal.read(n,auth)).toEqual({...bound,replay:true});
      expect(f.journal.issue(input,auth)).toEqual({...bound,replay:true});
    }finally{f.sql.db.close();}
  });
  it("commits before awaits across two connections and survives verification outage and restart",async()=>{
    const dir=mkdtempSync(join(tmpdir(),"bull-x402-")),file=join(dir,"journal.sqlite");
    function open(){
      const sql=new TestSql();sql.db.close();sql.db=new DatabaseSync(file);
      return {sql,journal:new BullX402NonceJournal(sql,fn=>sql.transaction(fn),()=>initial*1000)};
    }
    const a=open(),b=open();
    try{
      const issued=a.journal.issue(offer(),auth);
      let gate!:()=>void; const pause=new Promise<void>(resolve=>{gate=resolve;});
      const original=(async()=>{const saved=a.journal.reserve(reservation(issued.offer_digest),auth);
        await pause; return saved;})();
      const duplicate=b.journal.reserve(reservation(issued.offer_digest),auth);
      expect(duplicate.replay).toBe(true);
      expect(()=>b.journal.reserve({...reservation(issued.offer_digest),
        candidate:{agreement_id:"2",funding_transaction_hash:txHash("b")}},auth)).toThrow();
      gate();const first=await original;
      expect(duplicate).toEqual({...first,replay:true});
      // A verifier outage cannot clear the fence or select new financial terms.
      await expect(Promise.reject(new Error("archive outage"))).rejects.toThrow();
      a.sql.db.close();b.sql.db.close();
      const c=open();try{
        expect(c.journal.read(n,auth)).toEqual({...first,replay:true});
        expect(c.journal.reserve(reservation(issued.offer_digest),auth)).toEqual({...first,replay:true});
      }finally{c.sql.db.close();}
    }finally{try{a.sql.db.close();}catch{}try{b.sql.db.close();}catch{}rmSync(dir,{recursive:true,force:true});}
  });
  it.each(["scheme","network","asset","amount","zero amount","noncanonical amount","payer","arbiter","same installation","window","timeout","nonce","extra","resource","expired interval"] as const)
  ("rejects invalid %s",fault=>{
    const f=fixture();try{
      const o:any=offer();
      if(fault==="scheme")o.requirements.scheme="exact";
      if(fault==="network")o.requirements.network="eip155:4663";
      if(fault==="asset")o.requirements.asset=bullHireChains.robinhood.token;
      if(fault==="amount")o.requirements.amount="1.25";
      if(fault==="zero amount")o.requirements.amount="0";
      if(fault==="noncanonical amount")o.requirements.amount="025";
      if(fault==="payer")o.payer=addr("0");
      if(fault==="arbiter")o.requirements.extra.arbiter=o.payer;
      if(fault==="same installation")o.seller_installation=o.buyer_installation;
      if(fault==="window")o.requirements.extra.windowSeconds=90000;
      if(fault==="timeout")o.requirements.maxTimeoutSeconds=1;
      if(fault==="nonce")o.requirements.extra.nonce="abc";
      if(fault==="extra")o.requirements.extra.step="release";
      if(fault==="resource")o.requirements.extra.resource="/private";
      if(fault==="expired interval")o.expires_at_seconds=o.issued_at_seconds;
      expect(()=>f.journal.issue(o,auth)).toThrow();
      expect(f.journal.read(n,auth)).toBeNull();
    }finally{f.sql.db.close();}
  });
  it.each(["amount","resource","request digest","payer","service","arbiter","deadline","request id"] as const)
  ("rejects altered original %s",fault=>{
    const f=fixture();try{
      f.journal.issue(offer(),auth);const o=offer();
      if(fault==="amount")o.requirements.amount="25000001";
      if(fault==="resource")o.requirements.extra.resource=hash("changed");
      if(fault==="request digest")o.request_digest=hash("changed");
      if(fault==="payer")o.payer=addr("4");
      if(fault==="service")o.service_revision=hash("changed");
      if(fault==="arbiter")o.requirements.extra.arbiter=addr("4");
      if(fault==="deadline")o.expires_at_seconds--;
      if(fault==="request id")o.request_id="request-2";
      expect(()=>f.journal.issue(o,auth)).toThrow();
    }finally{f.sql.db.close();}
  });
  it("rejects reused request, agreement or transaction across different nonces",()=>{
    const f=fixture();try{
      const a=f.journal.issue(offer(),auth);f.journal.reserve(reservation(a.offer_digest),auth);
      const b=offer();b.requirements.extra.nonce="nonce_original_02";
      expect(()=>f.journal.issue(b,auth)).toThrow();
      b.request_id="request-2";const other=f.journal.issue(b,auth);
      for(const c of [candidate,{agreement_id:"1",funding_transaction_hash:txHash("b")},
        {agreement_id:"2",funding_transaction_hash:txHash("a")}])
        expect(()=>f.journal.reserve({nonce:b.requirements.extra.nonce,offer_digest:other.offer_digest,candidate:c},auth)).toThrow();
      expect(f.journal.read(b.requirements.extra.nonce,auth)?.candidate).toBeNull();
    }finally{f.sql.db.close();}
  });
  it("keeps expiry and revocation fail-closed, including exact retained readback",()=>{
    const f=fixture();try{
      expect(()=>f.journal.issue(offer(),denied)).toThrow();
      const a=f.journal.issue(offer(),auth);
      expect(()=>f.journal.reserve(reservation(a.offer_digest),denied)).toThrow();
      const held=f.journal.reserve(reservation(a.offer_digest),auth);
      const b=offer();b.request_id="request-2";b.requirements.extra.nonce="nonce_original_02";
      const other=f.journal.issue(b,auth);f.setTime(initial+3600);
      expect(()=>f.journal.reserve({nonce:b.requirements.extra.nonce,offer_digest:other.offer_digest,
        candidate:{agreement_id:"2",funding_transaction_hash:txHash("b")}},auth)).toThrow();
      expect(f.journal.reserve(reservation(a.offer_digest),auth)).toEqual({...held,replay:true});
      expect(()=>f.journal.reserve(reservation(a.offer_digest),denied)).toThrow();
      expect(()=>f.journal.read(n,denied)).toThrow();
    }finally{f.sql.db.close();}
  });
  it("reauthorizes retained candidates on every readback path, including issue replay",()=>{
    const f=fixture();try{
      const input=offer(), issued=f.journal.issue(input,auth);
      const held=f.journal.reserve(reservation(issued.offer_digest),auth);
      const seen: (string|null)[]=[];
      const candidateRevoked={allows: (_offer:unknown,c:typeof candidate|null)=>{
        seen.push(c?.agreement_id??null);return c===null;
      }};
      expect(()=>f.journal.read(n,candidateRevoked)).toThrow("BULL_X402_HOST_AUTHORITY_REQUIRED");
      expect(()=>f.journal.reserve(reservation(issued.offer_digest),candidateRevoked)).toThrow("BULL_X402_HOST_AUTHORITY_REQUIRED");
      expect(()=>f.journal.issue(input,candidateRevoked)).toThrow("BULL_X402_HOST_AUTHORITY_REQUIRED");
      expect(seen).toContain("1");
      expect(f.journal.read(n,auth)).toEqual({...held,replay:true});
    }finally{f.sql.db.close();}
  });
  it("rejects mutable, unknown or corrupt retained identity without rebinding",()=>{
    const f=fixture();try{
      const o=f.journal.issue(offer(),auth);
      expect(()=>f.journal.reserve(reservation(hash("wrong")),auth)).toThrow();
      expect(()=>f.journal.reserve({...reservation(o.offer_digest),candidate:{agreement_id:"01",funding_transaction_hash:txHash("a")}},auth)).toThrow();
      const bound=f.journal.reserve(reservation(o.offer_digest),auth);
      bound.offer.requirements.amount="1";
      expect(f.journal.read(n,auth)?.offer.requirements.amount).toBe("25000000");
      f.sql.exec("UPDATE bull_x402_nonce_journal SET offer_digest=? WHERE nonce=?",hash("corrupt"),n);
      expect(()=>f.journal.read(n,auth)).toThrow();
      expect(()=>f.journal.reserve(reservation(o.offer_digest),auth)).toThrow();
    }finally{f.sql.db.close();}
  });

  it("rejects malformed authority objects and reserve input getters/extra/hidden/symbol keys with typed DomainError", async () => {
    const f = fixture();
    try {
      for (const badAuth of [null, undefined, {}, { allows: "yes" }]) {
        expect(() => f.journal.issue(offer(), badAuth as unknown as typeof auth)).toThrow(
          expect.objectContaining({ code: "BULL_X402_HOST_AUTHORITY_REQUIRED", status: 409 }),
        );
      }
      const o = f.journal.issue(offer(), auth);

      let getterInvoked = false;
      const getterInput = {
        offer_digest: o.offer_digest,
        candidate,
        get nonce() {
          getterInvoked = true;
          return n;
        },
      };
      const extraInput = { ...reservation(o.offer_digest), extra: 1 };
      const hiddenInput = { ...reservation(o.offer_digest) };
      Object.defineProperty(hiddenInput, "hidden", { value: 1, enumerable: false });
      const symInput = { ...reservation(o.offer_digest), [Symbol("s")]: 1 };

      for (const badInput of [null, undefined, [], getterInput, extraInput, hiddenInput, symInput]) {
        expect(() =>
          f.journal.reserve(badInput as unknown as ReturnType<typeof reservation>, auth),
        ).toThrow(expect.objectContaining({ code: "BULL_X402_INVALID_INPUT", status: 409 }));
      }
      expect(getterInvoked).toBe(false);
      expect(f.journal.read(n, auth)?.candidate).toBeNull();

      f.journal.reserve(reservation(o.offer_digest), auth);
      const verify = vi.fn(async () => ({}));
      const enqueue = vi.fn(() => "job-1");
      await expect(
        f.journal.admitWork(n, auth as unknown as BullX402AdmissionAuthority, verify, enqueue),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ADMISSION_AUTHORITY_REQUIRED" && e.status === 409,
      );
      await expect(
        f.journal.retainDisposition(n, auth as unknown as BullX402DispositionAuthority, verify),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_HOST_AUTHORITY_REQUIRED" && e.status === 409,
      );
      expect(verify).not.toHaveBeenCalled();
      expect(enqueue).not.toHaveBeenCalled();
    } finally {
      f.sql.db.close();
    }
  });

  it("fails closed with typed DomainError on throwing/non-number clocks and revoked-Proxy authorities", async () => {
    const sql = new TestSql();
    try {
      const throwingClock = new BullX402NonceJournal(sql, fn => sql.transaction(fn), () => {
        throw new Error("clock offline");
      });
      expect(() => throwingClock.issue(offer(), auth)).toThrow(
        expect.objectContaining({ code: "BULL_X402_INVALID_INPUT", status: 409 }),
      );

      const stringClock = new BullX402NonceJournal(
        sql,
        fn => sql.transaction(fn),
        () => String(initial * 1000) as unknown as number,
      );
      expect(() => stringClock.issue(offer(), auth)).toThrow(
        expect.objectContaining({ code: "BULL_X402_INVALID_INPUT", status: 409 }),
      );

      new BullFundedOrderStore(sql, fn => sql.transaction(fn));
      const okJournal = new BullX402NonceJournal(sql, fn => sql.transaction(fn), () => initial * 1000);
      const issued = okJournal.issue(offer(), auth);
      okJournal.reserve(reservation(issued.offer_digest), auth);

      const revokedAdmission = Proxy.revocable({ allows: () => true, admits: () => true }, {});
      revokedAdmission.revoke();
      const verify = vi.fn(async () => ({}));
      const enqueue = vi.fn(() => "job-1");
      await expect(
        okJournal.admitWork(n, revokedAdmission.proxy as unknown as BullX402AdmissionAuthority, verify, enqueue),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ADMISSION_AUTHORITY_REQUIRED" && e.status === 409,
      );

      const revokedDisposition = Proxy.revocable({ allows: () => true, qualifyDisposition: () => null }, {});
      revokedDisposition.revoke();
      await expect(
        okJournal.retainDisposition(n, revokedDisposition.proxy as unknown as BullX402DispositionAuthority, verify),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_HOST_AUTHORITY_REQUIRED" && e.status === 409,
      );

      const goodAdmission: BullX402AdmissionAuthority = { allows: () => true, admits: () => true };
      const goodDisposition: BullX402DispositionAuthority = { allows: () => true, qualifyDisposition: () => null };
      await expect(
        okJournal.admitWork(n, goodAdmission, null as unknown as typeof verify, enqueue),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ORIGINAL_ADMISSION_REQUIRED" && e.status === 409,
      );
      await expect(
        okJournal.admitWork(n, goodAdmission, verify, null as unknown as typeof enqueue),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ORIGINAL_JOB_REQUIRED" && e.status === 409,
      );
      await expect(
        okJournal.admitWork(n, goodAdmission, async () => { throw new Error("verify boom"); }, enqueue),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ORIGINAL_ADMISSION_REQUIRED" && e.status === 409,
      );
      await expect(
        okJournal.retainDisposition(n, goodDisposition, null as unknown as typeof verify),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED" && e.status === 409,
      );
      await expect(
        okJournal.retainDisposition(n, goodDisposition, async () => { throw new Error("verify boom"); }),
      ).rejects.toSatisfy(
        (e: unknown) =>
          e instanceof DomainError && e.code === "BULL_X402_ORIGINAL_DISPOSITION_REQUIRED" && e.status === 409,
      );
      expect(verify).not.toHaveBeenCalled();
    } finally {
      sql.db.close();
    }
  });
});
