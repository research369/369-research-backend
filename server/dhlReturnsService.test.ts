import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DhlReturnsService, DhlReturnsApi, DhlReturnsError, parseReturnOutcome, parseReturnLocations, buildReturnRequest, type ReturnsStore, type ReturnRecord, type ReturnOperation, type ReturnSession, type ReturnDraft, type ReturnOutcome } from "./dhlReturnsService.js";
import { ENV } from "./env.js";
import { createDhlShipmentDE } from "./dhlService.js";

import { testPdf, testPng } from "./dhlReturnsTestFixtures.js";
const sender = { name1: "Test Kunde", addressStreet: "Hausstraße", addressHouse: "4", postalCode: "10115", city: "Berlin", country: "DEU", email: "", phone: "" };
const locations = [{ receiverId: "RETURN-DE", senderCountry: "DEU", billingNumber: "33333333330701", name: "RETURN-DE" }];
const successful = (): ReturnOutcome => ({ outcome: "created", trackingNumber: "999990000001", retoureId: "RET999990000001", internationalShipmentNo: null, pdf: testPdf, qr: testPng, error: null });
class MemoryStore implements ReturnsStore {
  record: ReturnRecord = { id: randomUUID(), customerId: 41, customerName: "Test Kunde", orderId: null, receiverId: "RETURN-DE", sender, note: "", status: "draft", trackingNumber: null, retoureId: null, hasPdf: false, hasQr: false, error: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  operations: ReturnOperation[] = []; tail = Promise.resolve(); failFinalize = false; draftHash: string | null = null;
  async draft(input: ReturnDraft, hash: string) { if (this.draftHash && this.draftHash !== hash) throw new DhlReturnsError(409,"IDEMPOTENCY_CONFLICT","UUID changed"); this.draftHash = hash; return this.record; }
  async list() { return [this.record]; }
  async byRequest(_requestId: string) { return this.record; }
  async document() { return testPdf; }
  async withReturn<T>(_id: string, fn: (s: ReturnSession) => Promise<T>): Promise<T> {
    const prior = this.tail; let unlock!: () => void; this.tail = new Promise(r => unlock=r); await prior;
    const backup = structuredClone({ record: this.record, operations: this.operations });
    try { return await fn({ record: this.record, operations: this.operations,
      saveRecord: async (r, outcome) => { if (this.failFinalize && outcome) throw Error("DB lost"); this.record = r; },
      saveOperation: async o => { const i=this.operations.findIndex(v=>v.requestId===o.requestId); if(i<0)this.operations.push(o);else this.operations[i]=o; },
    }); } catch(e) { Object.assign(this,backup); throw e; } finally { unlock(); }
  }
}
function fixture() {
  const store = new MemoryStore(); const controls = { outcome: successful(), count: 0, locationCount: 0, gate: null as Promise<void> | null, locations };
  const api = { locations: async () => { controls.locationCount++; return controls.locations; }, create: async () => { controls.count++; if(controls.gate)await controls.gate; return controls.outcome; } };
  const service = new DhlReturnsService(store,api); return { store,controls,service,api,input:{requestId:randomUUID()} };
}
async function code(p: Promise<unknown>, expected: string) { await assert.rejects(p,(e:unknown)=>e instanceof DhlReturnsError&&e.code===expected); }
test("draft request lookup validates UUID, normalizes case and never calls DHL",async()=>{
  const f=fixture(); const requestId=randomUUID(); const lookups:string[]=[];
  f.store.byRequest=async id=>{lookups.push(id);return f.store.record;};
  await code(f.service.byRequest('invalid'),'INVALID_INPUT'); assert.deepEqual(lookups,[]);
  assert.deepEqual(await f.service.byRequest(requestId.toUpperCase()),f.store.record);
  assert.deepEqual(lookups,[requestId]); assert.equal(f.controls.count,0); assert.equal(f.controls.locationCount,0);
});
test("persistent same request replay, single POST, no document bytes in JSON",async()=>{
  const f=fixture(); const a=await f.service.label(f.store.record.id,f.input,"admin"); const b=await new DhlReturnsService(f.store,f.api).label(f.store.record.id,f.input,"admin");
  assert.deepEqual(a,b); assert.equal(f.controls.count,1); assert.equal(a.body.return?.status,"created"); assert.doesNotMatch(JSON.stringify(a),/b64|base64|MOCK ONLY/);
  assert.equal(f.store.operations[0].payloadHash.length,64); assert.equal(f.store.operations[0].requestPayload.receiverId,"RETURN-DE");
});
test("parallel same and different UUID requests never create another label",async()=>{
  const f=fixture();let unlock!:()=>void;f.controls.gate=new Promise(r=>unlock=r);
  const first=f.service.label(f.store.record.id,f.input,"admin");await new Promise(r=>setImmediate(r));
  const same=await f.service.label(f.store.record.id,f.input,"admin"); const different=await f.service.label(f.store.record.id,{requestId:randomUUID()},"admin");
  assert.equal(same.body.code,"OUTCOME_UNKNOWN");assert.equal(different.body.code,"OUTCOME_UNKNOWN");assert.equal(f.controls.count,1);unlock();await first;
});
test("network unknown retained across process instance, no blind new or same UUID POST",async()=>{
  const f=fixture();f.controls.outcome=parseReturnOutcome(0,null,"DEU");
  assert.equal((await f.service.label(f.store.record.id,f.input,"admin")).body.code,"OUTCOME_UNKNOWN");
  const restarted=new DhlReturnsService(f.store,f.api);await restarted.label(f.store.record.id,f.input,"admin");await restarted.label(f.store.record.id,{requestId:randomUUID()},"admin");assert.equal(f.controls.count,1);assert.equal(f.store.record.status,"unknown");
});
test("post-booking DB failure retains committed guard without retry",async()=>{
  const f=fixture();f.store.failFinalize=true;await code(f.service.label(f.store.record.id,f.input,"admin"),"OUTCOME_UNKNOWN");
  f.store.failFinalize=false;assert.equal(f.store.operations[0].state,"pending");assert.equal(f.store.record.status,"creating");
  await f.service.label(f.store.record.id,{requestId:randomUUID()},"admin");assert.equal(f.controls.count,1);
});
test("explicit rejection replays same UUID; only fresh UUID can retry rejected booking",async()=>{
  const f=fixture();f.controls.outcome=parseReturnOutcome(400,{title:"Bad Request",status:400},"DEU");
  const a=await f.service.label(f.store.record.id,f.input,"admin");assert.equal(a.body.code,"DHL_REJECTED");
  f.controls.outcome=successful();assert.deepEqual(await f.service.label(f.store.record.id,f.input,"admin"),a);
  await f.service.label(f.store.record.id,{requestId:randomUUID()},"admin");assert.equal(f.controls.count,2);
});
test("same UUID changed persisted snapshot fails hash comparison without POST",async()=>{
  const f=fixture();await f.service.label(f.store.record.id,f.input,"admin");f.store.record.sender={...sender,city:"Hamburg"};
  await code(f.service.label(f.store.record.id,f.input,"admin"),"IDEMPOTENCY_CONFLICT");assert.equal(f.controls.count,1);
});
test("unusable billing, country mismatch, unsupported/customs sender fail before POST",async()=>{
  for(const rec of [{...locations[0],billingNumber:""},{...locations[0],senderCountry:"AUT"}]){
    const f=fixture();f.controls.locations=[rec];await code(f.service.label(f.store.record.id,f.input,"admin"),"RECEIVER_NOT_USABLE");assert.equal(f.controls.count,0);
  }
  for(const country of ["CHE","GBR","NOR"]){const f=fixture();f.store.record.sender={...sender,country};await code(f.service.label(f.store.record.id,f.input,"admin"),"CUSTOMS_REQUIRED");assert.equal(f.controls.count,0);}
  const f=fixture();f.store.record.sender={...sender,country:"USA"};await code(f.service.label(f.store.record.id,f.input,"admin"),"INVALID_INPUT");
});
test("home sender validation and optional fields; never imports original order label or receiver billing",async()=>{
  const f=fixture();const {country:_country,email:_email,phone:_phone,...shipper}=sender;assert.deepEqual(buildReturnRequest(f.store.record),{receiverId:"RETURN-DE",shipper});
  f.store.record.sender={...sender,addressStreet:"Packstation"};await code(f.service.label(f.store.record.id,f.input,"admin"),"HOME_ADDRESS_REQUIRED");
});
test("draft UUID and strict sender validation",async()=>{
  const f=fixture();const input={requestId:randomUUID(),customerId:41,receiverId:"RETURN-DE",sender};
  await f.service.draft(input,"admin");await code(f.service.draft({...input,note:"changed"},"admin"),"IDEMPOTENCY_CONFLICT");
  await code(f.service.draft({...input,requestId:"bad"},"admin"),"INVALID_INPUT");await code(f.service.draft({...input,sender:{...sender,addressHouse:""}},"admin"),"INVALID_INPUT");
});
test("official 201 requires sstatus, tracking, genuine PDF bytes and German PNG",()=>{
  const valid={sstatus:{status:201},shipmentNo:"999990000001",label:{b64:testPdf.toString("base64")},qrLabel:{b64:testPng.toString("base64")}};
  assert.equal(parseReturnOutcome(201,valid,"DEU").outcome,"created");assert.equal(parseReturnOutcome(201,valid,"DEU").retoureId,"RET999990000001");
  for(const missing of ["sstatus","shipmentNo","label","qrLabel"]){const v={...valid};delete(v as any)[missing];assert.equal(parseReturnOutcome(201,v,"DEU").outcome,"unknown");}
  assert.equal(parseReturnOutcome(201,{...valid,label:{b64:Buffer.from("not a pdf").toString("base64")}},"DEU").outcome,"unknown");
  const eu=parseReturnOutcome(201,{...valid,internationalShipmentNo:"FR123456"},"FRA");assert.equal(eu.outcome,"created");assert.equal(eu.qr,null);assert.equal(eu.retoureId,null);assert.equal(eu.internationalShipmentNo,"FR123456");
});
test("5xx, malformed, partial, evidence on 4xx always unknown and preserves evidence",()=>{
  for(const status of [0,500,502,200,401])assert.equal(parseReturnOutcome(status,null,"DEU").outcome,"unknown");
  const v={title:"Bad Request",status:400,shipmentNo:"999990000001",label:{b64:testPdf.toString("base64")}};const r=parseReturnOutcome(400,v,"DEU");assert.equal(r.outcome,"unknown");assert.equal(r.trackingNumber,"999990000001");assert.deepEqual(r.pdf,testPdf);
  for(const status of [400,401,403,422,429])assert.equal(parseReturnOutcome(status,{title:"Rejected",status},"DEU").outcome,"rejected");
});
test("BasicAuth + existing API key, fixed returns base and country-specific labelType; no OAuth secret",async()=>{
  const calls:any[]=[];const fetcher=async(url:any,init:any)=>{calls.push({url,init});return new Response(JSON.stringify({sstatus:{status:201},shipmentNo:"999990000001",label:{b64:testPdf.toString("base64")},qrLabel:{b64:testPng.toString("base64")}}),{status:201});};
  const api=new DhlReturnsApi({apiKey:"secret-key",username:"secret-user",password:"secret-password",sandbox:false},fetcher as typeof fetch);
  await api.create({},"DEU");await api.create({},"FRA");assert.match(calls[0].url,/api-eu.*returns\/v1\/orders\?labelType=BOTH$/);assert.match(calls[1].url,/labelType=SHIPMENT_LABEL$/);
  assert.equal(calls[0].init.headers.Authorization,`Basic ${Buffer.from("secret-user:secret-password").toString("base64")}`);assert.equal(calls[0].init.headers["dhl-api-key"],"secret-key");assert.equal(calls[0].init.redirect,"error");
});
for (const scenario of [
  { name: "prefers dedicated returns API key", returnsKey: "returns-test-key", expectedKey: "returns-test-key", sandbox: false },
  { name: "falls back to shipping API key when returns key is empty", returnsKey: "", expectedKey: "shipping-test-key", sandbox: true },
]) {
  test(`default returns config ${scenario.name} for locations and orders`, async t => {
    const previous = { dhlApiKey: ENV.dhlApiKey, dhlReturnsApiKey: ENV.dhlReturnsApiKey, dhlBusinessUsername: ENV.dhlBusinessUsername, dhlBusinessPassword: ENV.dhlBusinessPassword, dhlSandbox: ENV.dhlSandbox };
    t.after(() => { Object.assign(ENV, previous); });
    Object.assign(ENV, { dhlApiKey: "shipping-test-key", dhlReturnsApiKey: scenario.returnsKey, dhlBusinessUsername: "business-test-user", dhlBusinessPassword: "business-test-password", dhlSandbox: scenario.sandbox });
    const calls: { url: string; headers: Headers; method: string | undefined }[] = [];
    const api = new DhlReturnsApi(undefined, (async (url, init) => {
      calls.push({ url: String(url), headers: new Headers(init?.headers), method: init?.method });
      return new Response(JSON.stringify(init?.method === "POST" ? { status: 400, title: "Bad Request" } : []), { status: init?.method === "POST" ? 400 : 200 });
    }) as typeof fetch);
    await api.locations(); await api.create({}, "DEU");
    const base = `https://${scenario.sandbox ? "api-sandbox" : "api-eu"}.dhl.com/parcel/de/shipping/returns/v1`;
    assert.deepEqual(calls.map(call => [call.url, call.method]), [[`${base}/locations`, undefined], [`${base}/orders?labelType=BOTH`, "POST"]]);
    for (const call of calls) {
      assert.equal(call.headers.get("dhl-api-key"), scenario.expectedKey);
      assert.equal(call.headers.get("Authorization"), `Basic ${Buffer.from("business-test-user:business-test-password").toString("base64")}`);
    }
  });
}
test("dedicated returns API key leaves normal shipping headers unchanged", async t => {
  const previous = { dhlApiKey: ENV.dhlApiKey, dhlReturnsApiKey: ENV.dhlReturnsApiKey, dhlBusinessUsername: ENV.dhlBusinessUsername, dhlBusinessPassword: ENV.dhlBusinessPassword, dhlSandbox: ENV.dhlSandbox };
  t.after(() => { Object.assign(ENV, previous); });
  Object.assign(ENV, { dhlApiKey: "shipping-test-key", dhlReturnsApiKey: "returns-test-key", dhlBusinessUsername: "business-test-user", dhlBusinessPassword: "business-test-password", dhlSandbox: true });
  const calls: { url: string; headers: Headers }[] = [];
  t.mock.method(globalThis, "fetch", async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers) });
    return new Response(JSON.stringify({ items: [{ shipmentNo: "999990000001", label: { b64: testPdf.toString("base64") } }] }), { status: 201 });
  });
  const result = await createDhlShipmentDE({ orderId: "TEST-ORDER", consignee: { name1: sender.name1, addressStreet: sender.addressStreet, addressHouse: sender.addressHouse, postalCode: sender.postalCode, city: sender.city, country: sender.country }, billingNumber: "33333333330101" });
  assert.equal(result.success, true); assert.equal(calls.length, 1);
  assert.match(calls[0].url, /^https:\/\/api-sandbox\.dhl\.com\/parcel\/de\/shipping\/v2\/orders\?/);
  assert.deepEqual(Object.fromEntries(calls[0].headers), { "dhl-api-key": "shipping-test-key", authorization: `Basic ${Buffer.from("business-test-user:business-test-password").toString("base64")}`, "content-type": "application/json" });
});
test("credential-bearing upstream errors never exposed",async()=>{
  const api=new DhlReturnsApi({apiKey:"secret-key",username:"secret-user",password:"secret-password",sandbox:true},(async()=>{throw Error("secret-key secret-user secret-password");}) as typeof fetch);
  const result=await api.create({},"DEU");assert.doesNotMatch(JSON.stringify(result),/secret/);await assert.rejects(api.locations(),e=>!String(e).includes("secret"));
});

test("official OAS Receiver.shipperCountry maps to frontend senderCountry; never receiver address country",()=>{
  const official={receiverId:"deu",shipperCountry:"deu",billingNumber:"33333333330701",companyName:"DHL Paket GmbH",receiverAddress:{name1:"DHL Retoure",country:"DEU"}};
  assert.deepEqual(parseReturnLocations([official]),[{receiverId:"deu",senderCountry:"DEU",billingNumber:"33333333330701",name:"DHL Retoure"}]);
  assert.equal(parseReturnLocations([{...official,shipperCountry:"fra"}])[0].senderCountry,"FRA");
  assert.equal(parseReturnLocations([{...official,billingNumber:"333333333307AA"}]).length,1);
  for(const billingNumber of ["",null,"regular-shipping-billing"]){assert.deepEqual(parseReturnLocations([{...official,billingNumber}]),[]);}
  const {shipperCountry:_country,...missingCountry}=official;assert.deepEqual(parseReturnLocations([missingCountry]),[]);
  assert.throws(()=>parseReturnLocations({locations:[official]}),e=>e instanceof DhlReturnsError&&e.code==='DHL_LOCATIONS_INVALID');
});

test("customer email persists in snapshot but is never transmitted for automatic DHL email delivery",()=>{
  const f=fixture();f.store.record.sender={...sender,email:'customer@example.invalid',phone:'+49123456789'};
  const request=buildReturnRequest(f.store.record);assert.equal(f.store.record.sender.email,'customer@example.invalid');
  assert.equal((request.shipper as any).email,undefined);assert.equal((request.shipper as any).phone,'+49123456789');
});

test("locations distinguish upstream statuses without consuming credential-bearing response bodies",async()=>{
  for(const [status,expected] of [[401,"DHL_RETURNS_AUTH_FAILED"],[403,"DHL_RETURNS_ACCESS_DENIED"],[404,"DHL_RETURNS_ENDPOINT_NOT_FOUND"],[429,"DHL_RETURNS_RATE_LIMITED"],[500,"DHL_RETURNS_UPSTREAM_UNAVAILABLE"],[502,"DHL_RETURNS_UPSTREAM_UNAVAILABLE"],[400,"DHL_LOCATIONS_UNAVAILABLE"],[422,"DHL_LOCATIONS_UNAVAILABLE"]] as const){
    let count=0;
    const api=new DhlReturnsApi({apiKey:"secret-key",username:"secret-user",password:"secret-password",sandbox:false},(async(_url,init)=>{
      count++;assert.equal(init?.method,undefined);return new Response("secret-key secret-user secret-password",{status});
    }) as typeof fetch);
    await assert.rejects(api.locations(),e=>e instanceof DhlReturnsError&&e.code===expected&&e.upstreamStatus===status&&e.status===503&&!/secret/.test(e.message));
    const diagnostic=await api.checkAccess();assert.equal(diagnostic.success,false);assert.equal(diagnostic.upstreamStatus,status);assert.equal(diagnostic.code,expected);
    assert.doesNotMatch(JSON.stringify(diagnostic),/secret|Authorization|billingNumber/);assert.equal(count,2);
  }
});

test("read-only access check reports billable receiver counts without addresses or billing numbers",async()=>{
  let count=0;
  const api=new DhlReturnsApi({apiKey:"secret-key",username:"secret-user",password:"secret-password",sandbox:false},(async(url,init)=>{
    count++;assert.equal(String(url),"https://api-eu.dhl.com/parcel/de/shipping/returns/v1/locations");assert.equal(init?.method,undefined);
    return new Response(JSON.stringify([{receiverId:"PRIVATE-RECEIVER",shipperCountry:"DEU",billingNumber:"33333333330701",receiverAddress:{name1:"PRIVATE-NAME"}}]),{status:200});
  }) as typeof fetch);
  assert.deepEqual(await api.checkAccess(),{success:true,upstreamStatus:200,code:"DHL_RETURNS_ACCESS_OK",sandbox:false,receiverCount:1,senderCountries:["DEU"]});assert.equal(count,1);
});

test("access check handles missing config, network failures, malformed JSON and empty receiver list without labels",async()=>{
  const config={apiKey:"secret-key",username:"secret-user",password:"secret-password",sandbox:true};
  const missing=new DhlReturnsApi({...config,apiKey:""},(async()=>{throw Error("must not fetch");}) as typeof fetch);
  assert.equal((await missing.checkAccess()).code,"DHL_NOT_CONFIGURED");
  const network=new DhlReturnsApi(config,(async()=>{throw Error("secret-password");}) as typeof fetch);
  const failed=await network.checkAccess();assert.equal(failed.upstreamStatus,null);assert.doesNotMatch(JSON.stringify(failed),/secret/);
  const malformed=new DhlReturnsApi(config,(async()=>new Response("bad JSON",{status:200})) as typeof fetch);
  assert.equal((await malformed.checkAccess()).success,false);
  const empty=new DhlReturnsApi(config,(async()=>new Response("[]",{status:200})) as typeof fetch);
  assert.equal((await empty.checkAccess()).receiverCount,0);
});
