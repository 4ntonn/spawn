import { readFileSync } from "node:fs";
import { describe,expect,it } from "vitest";
import { bullX402ObservedCommitment,BULL_X402_OBSERVED_COMMITMENT_PROFILE } from "../src/external-work/bull-x402-commitment";

type Vector={label:string;status:number;request:{payer:string;paymentRequirements:{
  scheme:string;network:string;asset:string;amount:string;payTo:string;
  extra:{nonce:string;resource:string;arbiter:string;windowSeconds:number}
}};termsHash:string;response_sha256:string;creation_terms_word?:string};
const retained=JSON.parse(readFileSync(new URL("./fixtures/bull-x402-prepare-vectors.json",import.meta.url),"utf8")) as {vectors:Vector[]};
const fields=(v:Vector)=>{
  const {payTo,extra:{nonce,resource}}=v.request.paymentRequirements;
  return {payTo,nonce,resource};
};
const baseline=retained.vectors[0];
describe("observed Bull Base x402 prepare commitment",()=>{
  it("keeps a bounded named observation profile and eleven vectors",()=>{
    expect(BULL_X402_OBSERVED_COMMITMENT_PROFILE).toBe("bull-x402-prepare-observed-2026-12-04");
    expect(retained.vectors).toHaveLength(11);
    expect(new Set(retained.vectors.map(v=>v.label)).size).toBe(11);
  });
  it.each(retained.vectors)("$label reproduces the unsigned provider commitment",v=>{
    expect(v.status).toBe(200);
    expect(v.request.paymentRequirements).toMatchObject({scheme:"bull-agreement",network:"eip155:8453"});
    expect(v.response_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(bullX402ObservedCommitment(fields(v))).toBe(v.termsHash);
    if(v.creation_terms_word!==undefined)expect(v.creation_terms_word).toBe(v.termsHash);
  });
  it("binds nonce, payee and resource without pretending to bind other offer fields",()=>{
    const byLabel=new Map(retained.vectors.map(v=>[v.label,v]));
    for(const key of ["nonce","resource","payee"])
      expect(byLabel.get(key)?.termsHash).not.toBe(baseline.termsHash);
    for(const key of ["amount","payer","arbiter","window"])
      expect(byLabel.get(key)?.termsHash).toBe(baseline.termsHash);
    expect(byLabel.get("held_out_checksum")?.termsHash).toBe(byLabel.get("held_out_lower")?.termsHash);
    expect(byLabel.get("held_out_nonce_case")?.termsHash).not.toBe(byLabel.get("held_out_lower")?.termsHash);
  });
  it.each([
    ["invalid address",{payTo:"0x123"}],["zero payee",{payTo:"0x"+"0".repeat(40)}],
    ["short nonce",{nonce:"1234567"}],["long nonce",{nonce:"a".repeat(65)}],
    ["delimited nonce",{nonce:"nonce|changed"}],["newline nonce",{nonce:"nonce_123\n"}],
    ["nonascii nonce",{nonce:"nonce_é123"}],["noncanonical resource",{resource:"sha256:"+"A".repeat(64)}],
    ["raw resource",{resource:"/private"}],["delimited resource",{resource:"sha256:"+"a".repeat(64)+"|"}],
    ["extra field",{amount:"1"}],
  ])("rejects %s",(_label,change)=>{
    expect(()=>bullX402ObservedCommitment({...fields(baseline),...change as object}))
      .toThrow("BULL_X402_COMMITMENT_INPUT_INVALID");
  });
});
