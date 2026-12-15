function utcTime(value) {
 if (typeof value !== "string") return null;
 const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(?:Z|\+00:00)$/.exec(value);
 if (!match) return null;
 const [, second, fraction = ""] = match;
 const ms = Date.parse(second + "Z");
 if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== second) return null;
 // Fixed-width UTC seconds and fractions without trailing zeroes sort chronologically.
 let end = fraction.length;
 while (end > 0 && fraction[end - 1] === "0") end--;
 return second + "." + fraction.slice(0, end);
}

export function validate(data,schema,at=new Date().toISOString()){
 const errors=[]; const fail=(p,m)=>errors.push(p+": "+m);
 function shape(v,s,p){
  if("const" in s&&v!==s.const)fail(p,"wrong constant");
  if(s.enum&&!s.enum.includes(v))fail(p,"invalid enum");
  const types=[].concat(s.type||[]);const matches=t=>t==="null"?v===null:t==="object"?v!==null&&typeof v==="object"&&!Array.isArray(v):t==="array"?Array.isArray(v):t==="integer"?Number.isSafeInteger(v):typeof v===t;
  if(types.length&&!types.some(matches)){fail(p,"wrong type");return;}
  if(typeof v==="string"){
   if(s.minLength&&!v.trim())fail(p,"empty");
   if(s.minLength&&v.trim()&&!v.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0\ufff9-\ufffb\u{13430}-\u{1343f}]/gu,"").trim())fail(p,"blank-rendering-only value");
   // A lone surrogate is not a Unicode scalar value: UTF-8 encoding writes
   // it as U+FFFD, so the register would carry different text than it was
   // validated with. Other C0/C1 controls and the bidi embedding, override
   // and isolate controls corrupt or spoof the listing the text is rendered
   // into. Same set the sibling projection validator (validate.mjs) refuses;
   // tabs and newlines stay legal in prose.
   if(!v.isWellFormed())fail(p,"lone surrogate");
   if(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(v))fail(p,"control characters");
   if(s.pattern&&!new RegExp(s.pattern).test(v))fail(p,"invalid reference");
  }
  if(Array.isArray(v)){if(v.length<(s.minItems||0))fail(p,"missing records");if(s.items)v.forEach((x,i)=>shape(x,s.items,p+"["+i+"]"));}
  if(v&&typeof v==="object"&&!Array.isArray(v)&&s.properties){for(const k of s.required||[])if(!Object.hasOwn(v,k))fail(p+"."+k,"missing");for(const k of Object.keys(v)){if(Object.hasOwn(s.properties,k))shape(v[k],s.properties[k],p+"."+k);else fail(p+"."+k,"unknown field");}}
 }
 shape(data,schema,"$");if(errors.length)return{valid:false,errors,structural_review_candidates:[],production_authorized:false};
 // Owner, reviewer, role-binding and version fields are compared exactly
 // below (owner against reviewer for independence, each against the
 // "unassigned" sentinel, evidence reviewer against the profile reviewer),
 // so a spelling that renders as the same identity must not count as a
 // different one: "implementer\u200b" is not an independent reviewer of
 // "implementer", "unassigned\u00ad" is not a bound role, padding is not a
 // distinct identity, and a blank-rendering value names nobody. Refuse
 // invisible format characters (the set mods/check.mjs refuses in mod
 // names, plus the zero-width and word-joiner characters and invisible
 // mathematical operators), non-space or repeated whitespace, and values
 // with no visible text: combining marks (Mn/Me) are stripped too, since
 // a lone mark renders nothing, while an accented letter (e + U+0301)
 // stays visible. U+200C/U+200D stay allowed inside visible text: real
 // scripts and emoji sequences need them.
 const identity=(value)=>typeof value==="string"&&value===value.trim()&&
  !/[^\S ]|\s{2,}/u.test(value)&&
  !/[\u00ad\u034f\u180e\u200b\u2060-\u206f\ufeff\ufff9-\ufffb\u{13430}-\u{1343f}\u{e0001}\u{e0020}-\u{e007f}]/u.test(value)&&
  value.replace(/[\p{Default_Ignorable_Code_Point}\p{Mn}\p{Me}\u2800\u115f\u3164\uffa0]/gu,"").trim().length>0;
 const unique=(xs,p)=>{if(new Set(xs).size!==xs.length)fail(p,"duplicate");};
 const expected=schema.properties.profiles.items.properties.id.enum;
 unique(data.profiles.map(p=>p.id),"profiles");
 if(data.profiles.length!==expected.length||expected.some(id=>!data.profiles.some(p=>p.id===id)))fail("profiles","incomplete profile inventory");
 const kinds=schema.properties.declared_room_kinds.items.enum;
 unique(data.declared_room_kinds,"room kinds");if(data.declared_room_kinds.length!==kinds.length||kinds.some(k=>!data.declared_room_kinds.includes(k)))fail("room kinds","incomplete declared-kind inventory");
 if(data.common.source_contract.commit!==data.baseline.commit)fail("source contract","pin mismatch");
 unique(data.evidence.map(e=>e.id),"evidence");const em=new Map(data.evidence.map(e=>[e.id,e]));
 const now=utcTime(at);if(now === null)fail("as_of","invalid validation clock");
 // as_of is the register's snapshot date: evidence is checked against the
 // validation clock, so a non-date or a date after that clock would let a
 // register claim a snapshot that has not happened yet.
 const asOf = typeof data.as_of === "string" && /^\d{4}-\d{2}-\d{2}$/.test(data.as_of)
  ? utcTime(data.as_of + "T00:00:00Z") : null;
 if (asOf === null || (now !== null && data.as_of > now.slice(0, 10)))
  fail("as_of", "must be a calendar date not after the validation clock");
 const receiptRefs = [];
 for (const e of data.evidence) {
  if (!identity(e.reviewer)) fail(e.id, "evidence reviewer must be a visible identity");
  const observed = utcTime(e.observed_at);
  const expiry = e.expires_at === null ? null : utcTime(e.expires_at);
  if (observed === null || observed > now ||
      (e.expires_at !== null && (expiry === null || expiry <= now || expiry <= observed))) {
   fail(e.id, "stale or invalid evidence");
  }
  const receipt = e.ref.startsWith("receipt:sha256:");
  if (receipt) receiptRefs.push(e.ref);
  if (e.class === "public_source") {
   const sourcePath = receipt ? "" : new URL(e.ref).pathname;
   const sourceRevision = /^\/Spawn-Backrooms\/(?:spawn|backroom-rings)\/(?:blob|commit)\/([a-f0-9]{40})(?:\/|$)/.exec(sourcePath)?.[1];
   if (sourceRevision !== e.revision) {
    fail(e.id, "public evidence must pin its source revision");
   }
  } else if (e.class === "synthetic") {
   if (!/^[a-f0-9]{40}$/.test(e.revision)) fail(e.id, "synthetic evidence requires a public source revision");
  } else {
   if (e.expires_at === null) fail(e.id, "current native evidence needs expiry");
   if (!receipt) fail(e.id, "requires release-cleared native verdict");
   if (!/^sha256:[a-f0-9]{64}$/.test(e.revision)) fail(e.id, "native evidence requires an opaque exact release identity");
  }
 }
 unique(receiptRefs, "evidence receipts");
 const use={source:{observed:"public_source",native_observed:"native_source"},tested:{synthetic_pass:"synthetic",native_pass:"native_qualification"},serving:{serving:"serving"},enabled:{enabled:"activation",disabled:"activation"},accepted:{accepted:"owner_acceptance"}};
 const candidates=[];
 for(const p of data.profiles){
  if(!identity(p.implementation_owner))fail(p.id,"implementation owner must be a visible identity");
  if(!identity(p.reviewer))fail(p.id,"reviewer must be a visible identity");
  for(const r of p.roles)if(!identity(r.binding))fail(p.id,"role binding must be a visible identity");
  for(const [field,value] of Object.entries(p.versions))if(value!==null&&!identity(value))fail(p.id,"versions."+field+" must be a visible identity");
  unique(p.room_kinds,p.id+" room kinds");unique(p.roles.map(r=>r.role),p.id+" roles");unique(p.functions.map(f=>f.name),p.id+" functions");
  const active=p.stages;const used=[];const scopes=[];
  for(const [k,s] of Object.entries(active)){
   if(s.state==="unverified"){if(s.revision!==null||s.evidence_id!==null)fail(p.id+"."+k,"unverified stage carries a claim");continue;}
   const e=em.get(s.evidence_id);if(!e||!s.revision||e.profile!==p.id||e.class!==use[k][s.state]||e.revision!==s.revision){fail(p.id+"."+k,"missing or mismatched stage evidence");continue;}
   scopes.push(e.scope);used.push(s.evidence_id);
  }
  unique(used,p.id+" stage evidence");if(new Set(scopes).size>1)fail(p.id,"stage evidence scope mismatch");
  const same=(a,b)=>active[a].revision!==null&&active[a].revision===active[b].revision;
  if(active.tested.state==="synthetic_pass"&&(active.source.state!=="observed"||!same("tested","source")))fail(p.id,"synthetic test revision is not observed public source");
  if(active.tested.state==="native_pass"&&(active.source.state!=="native_observed"||!same("tested","source")))fail(p.id,"native test requires exact native source verdict");
  if (active.tested.state === "native_pass" && (p.reviewer === "unassigned" || p.reviewer === p.implementation_owner ||
      em.get(active.tested.evidence_id)?.reviewer !== p.reviewer)) fail(p.id, "native test requires the assigned independent reviewer");
  if(active.serving.state==="serving"&&(active.tested.state!=="native_pass"||!same("serving","tested")))fail(p.id,"serving requires exact native qualification");
  if(active.enabled.state==="enabled"&&(active.serving.state!=="serving"||!same("enabled","serving")||p.implementation_owner==="unassigned"||!p.versions.harness||!p.room_kinds.length||p.roles.some(r=>r.binding==="unassigned")))fail(p.id,"activation requires serving, bound roles, owners, harness and kind");
  if(active.accepted.state==="accepted"){if(active.enabled.state!=="enabled"||!same("accepted","enabled")||em.get(active.accepted.evidence_id)?.reviewer!==p.reviewer)fail(p.id,"acceptance requires current exact activation and independent reviewer");else candidates.push(p.id);}
 }
 if(/github\.com\/(?!Spawn-Backrooms\/(?:spawn|backroom-rings)(?:\/|["\s]))|chatgpt\.com\/|libfile_|\/workspace\/|\/Users\//i.test(JSON.stringify(data)))fail("public boundary","restricted reference");
 return{valid:errors.length===0,errors,structural_review_candidates:errors.length?[]:candidates,production_authorized:false};
}
