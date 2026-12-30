import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { gzipSync } from "node:zlib";
import { createExternalAgentRouter, type ExternalAgentRouterDependencies } from "./externalAgentRouter.js";
import { getExternalAgentRegistry, buildExternalAgentRegistry, EXTERNAL_AGENT_SCOPES, type ExternalAgentOperation } from "./externalAgentRegistry.js";
import type { ExternalAgentPrincipal, ExternalAgentOperation as Receipt } from "./externalAgentService.js";

const ID = "11111111-1111-4111-8111-111111111111";
const REQUEST = "22222222-2222-4222-8222-222222222222";
// Synthetic test-only keys; never live credentials.
const KEY = `369a_${ID.replace(/-/g, "")}.${"A".repeat(43)}`;
const KEY2 = `369a_${"3".repeat(32)}.${"B".repeat(43)}`;
const principal: ExternalAgentPrincipal = { id: ID, name: "Test Agent", scopes: ["catalog.read","inventory.write"],
  user: { id: 101, username: `agent_${ID}`, role: "admin", name: "Test Agent", email: null } };
const human = { id: 2, username: "product_manager", role: "product_manager" };
const schema = z.object({ id: z.number() }).strict();
function operation(procedure: string, type: "query" | "mutation", scopes: ExternalAgentOperation["scopes"]): ExternalAgentOperation {
  return { procedure, type, scopes, inputDescription: "id number", inputSchema: { type: "object", required: ["id"], properties: { id: { type: "number" } } },
    validateInput: async input => { schema.parse(input); }, invoke: async () => ({ canonical: true }) };
}
const registry = new Map([
  ["article.get", operation("article.get", "query", ["catalog.read"])],
  ["article.adjustStock", operation("article.adjustStock", "mutation", ["inventory.write"])],
  ["productAdmin.releaseVariant", operation("productAdmin.releaseVariant", "mutation", ["catalog.write","catalog.publish","inventory.write"])],
]);

async function harness(overrides: Partial<ExternalAgentRouterDependencies> = {}) {
  const calls = { auth: 0, manager: 0, human: 0, dispatch: 0, begin: 0, finish: 0, fail: 0, audit: 0, create: 0, list: 0, revoke: 0, patch: 0 };
  const receipts = new Map<string, Receipt & { hash?: string }>();
  let seenContext: { principal: ExternalAgentPrincipal; input: unknown; headers: unknown } | undefined;
  const deps: ExternalAgentRouterDependencies = {
    authenticateExternalAgent: async token => { calls.auth++; if (token !== KEY && token !== KEY2) throw new TRPCError({ code: "UNAUTHORIZED" }); return token === KEY ? principal : { ...principal, id: "33333333-3333-4333-8333-333333333333" }; },
    authorizeExternalAgentOperation: async (supplied, required) => { if (!required.every(scope => supplied.scopes.includes(scope))) throw new TRPCError({code:'FORBIDDEN'}); return supplied; },
    getUserFromRequest: async req => { calls.human++; return req.headers.authorization === "Bearer human-jwt" || req.headers.cookie === "369_session=human" ? human : null; },
    assertExternalAgentManager: async manager => { calls.manager++; if (manager !== human) throw new TRPCError({ code: "FORBIDDEN" }); },
    createExternalAgent: async (_manager, input) => { calls.create++; return { id: ID, name: input.name, scopes: input.scopes, token: KEY, userId: 101 }; },
    listExternalAgents: async () => { calls.list++; return [{ id: ID, name: principal.name, userId: 101, scopes: principal.scopes, expiresAt: null, revokedAt: null, createdAt: new Date(0), updatedAt: new Date(0), active: true }]; },
    revokeExternalAgent: async (_manager,id) => { calls.revoke++; return { id, revoked: true }; },
    updateExternalAgentScopes: async (_manager,id,scopes) => { calls.patch++; return { id, scopes }; },
    getRegistry: async () => registry,
    dispatch: async (_operation, supplied, input, req) => { calls.dispatch++; seenContext = { principal: supplied, input, headers: req.headers }; return { canonical: true, id: (input as any)?.id }; },
    beginExternalAgentOperation: async (supplied, input) => {
      calls.begin++; const key = supplied.id + input.requestId; const hash = JSON.stringify([input.procedure,input.input]);
      const prior = receipts.get(key);
      if (prior && prior.hash !== hash) throw new TRPCError({ code: "CONFLICT", message: "SQL/token should not escape" });
      if (prior) return {...prior,principal:supplied};
      receipts.set(key, { state: "processing", hash }); return { state: "new",principal:supplied };
    },
    finishExternalAgentOperation: async (supplied,id,result) => { calls.finish++; const key = supplied.id+id; receipts.set(key, { ...receipts.get(key), state: "succeeded", result }); },
    failExternalAgentOperation: async (supplied,id) => { calls.fail++; const key = supplied.id+id; receipts.set(key, { ...receipts.get(key), state: "unknown" }); },
    getExternalAgentOperation: async (supplied,id) => { const value=receipts.get(supplied.id+id); if (!value) throw new TRPCError({ code:"NOT_FOUND" }); return { state: value.state, ...(value.state === "succeeded" ? { result: value.result } : {}) }; },
    auditExternalAgentRequest: async () => { calls.audit++; },
    diagnoseDhlReturns: async () => ({ success:false,upstreamStatus:403,code:"DHL_RETURNS_ACCESS_DENIED",sandbox:false }),
    ...overrides,
  };
  const app=express(); app.use("/api/agents/v1",createExternalAgentRouter(deps));
  // The API's own limit must win over any later legacy 50 MiB middleware.
  app.use(express.json({limit:"50mb"})); app.get("/legacy",(_req,res)=>res.json({unaffected:true}));
  const server = app.listen(0,"127.0.0.1"); await new Promise<void>(resolve=>server.once("listening",resolve));
  const address=server.address(); if (!address || typeof address === "string") throw Error("No local test address");
  const base=`http://127.0.0.1:${address.port}`;
  async function request(path: string, options: { method?: string; body?: unknown; raw?: string | Buffer; headers?: Record<string,string>; noAuth?: boolean }={}) {
    const headers = { ...(options.noAuth ? {} : {Authorization:`Bearer ${KEY}`}), ...((options.body !== undefined || options.raw !== undefined) ? {"Content-Type":"application/json"} : {}), ...options.headers };
    const response=await fetch(base+"/api/agents/v1"+path,{method:options.method||"GET",headers,body:options.raw !== undefined ? options.raw as any : options.body !== undefined ? JSON.stringify(options.body) : undefined});
    const text=await response.text(); return { status:response.status,headers:response.headers,text,json:JSON.parse(text) };
  }
  return { calls,receipts,request,get seenContext(){return seenContext;},base,
    close: async()=>{server.closeAllConnections();await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));} };
}
const call=(procedure="article.get",input:unknown={id:1},requestId?:string)=>({procedure,input,...(requestId ? {requestId} : {})});

test("data authentication accepts only API-key Authorization Bearer; not JWT/cookie/query/body",async()=>{
  const h=await harness();try{
    const rejected: Array<{noAuth?:boolean;headers?:Record<string,string>}> = [
      {noAuth:true}, {noAuth:true,headers:{Cookie:`369_session=${KEY}`}}, {headers:{Authorization:"Bearer header.payload.signature"}},
      {headers:{Authorization:`Basic ${KEY}`}}, {headers:{Cookie:"369_session=human"}}, {headers:{Authorization:`Bearer ${KEY} trailing`}},
    ];
    for(const options of rejected) assert.equal((await h.request("/capabilities",options)).status,401);
    assert.equal((await h.request(`/capabilities?token=${KEY}`,{noAuth:true})).status,401);
    assert.equal((await h.request("/call",{method:"POST",noAuth:true,body:{...call(),token:KEY}})).status,401);
    assert.equal(h.calls.auth,0);
    const good=await h.request("/capabilities"); assert.equal(good.status,200);assert.equal(h.calls.auth,1);assert.deepEqual(good.json.data.key,{id:ID,name:principal.name});
  }finally{await h.close();}
});

test("scope denied before dispatch, input parser and mutation claim; no prototype chain dispatch",async()=>{
  const h=await harness();try{
    assert.equal((await h.request("/call",{method:"POST",body:call("productAdmin.releaseVariant",{},REQUEST)})).status,403);
    for(const name of ["toString","constructor","__proto__","article.constructor","article.get.call","order.create","order.updateStatus","partnerBanking.transfer","externalAgent.create"])
      assert.ok([400,404].includes((await h.request("/call",{method:"POST",body:call(name,{},REQUEST)})).status));
    assert.equal(h.calls.dispatch,0);assert.equal(h.calls.begin,0);
  }finally{await h.close();}
});

test('scope removal before final read/claim boundary denies dispatch despite initial stale authentication',async()=>{
  for(const procedure of ['article.get','article.adjustStock']){
    let checked: readonly string[] = [];
    let currentScopes = [...principal.scopes];
    const original = registry.get(procedure)!;
    const h=await harness({
      getRegistry:async()=>new Map([[procedure,{...original,validateInput:async input=>{await original.validateInput(input);currentScopes=[];}}]]),
      authorizeExternalAgentOperation:async (_supplied,required)=>{checked=required;if(!required.every(scope=>currentScopes.includes(scope)))throw new TRPCError({code:'FORBIDDEN'});return {...principal,scopes:currentScopes};},
      beginExternalAgentOperation:async (_supplied,_input,required)=>{checked=required!;if(!required!.every(scope=>currentScopes.includes(scope)))throw new TRPCError({code:'FORBIDDEN'});return {state:'new',principal:{...principal,scopes:currentScopes}};},
    });
    try{
      const reply=await h.request('/call',{method:'POST',body:call(procedure,{id:1},REQUEST)});
      assert.equal(reply.status,403);assert.equal(h.calls.dispatch,0);assert.equal(h.calls.finish,0);
      assert.deepEqual(checked,procedure==='article.get'?['catalog.read']:['inventory.write']);
    }finally{await h.close();}
  }
});

test('canonical read and mutation dispatch use the freshly authorized principal',async()=>{
  const fresh={...principal,name:'Fresh database name',scopes:[...principal.scopes],user:{...principal.user,name:'Fresh database user'}};
  const h=await harness({authorizeExternalAgentOperation:async()=>fresh,beginExternalAgentOperation:async()=>({state:'new',principal:fresh}),finishExternalAgentOperation:async()=>{}});
  try{
    for(const procedure of ['article.get','article.adjustStock']){
      assert.equal((await h.request('/call',{method:'POST',body:call(procedure,{id:1},REQUEST)})).status,200);
      assert.equal(h.seenContext?.principal,fresh);
    }
  }finally{await h.close();}
});

test("query calls use canonical dispatch and plain JSON, never mutation receipts",async()=>{
  const h=await harness();try{
    const reply=await h.request("/call",{method:"POST",body:call("article.get",{id:7},REQUEST)});
    assert.equal(reply.status,200);assert.deepEqual(reply.json,{ok:true,data:{canonical:true,id:7}});assert.equal(h.calls.begin,0);assert.equal(h.calls.finish,0);
    assert.equal(h.seenContext?.principal,principal);assert.equal((h.seenContext?.headers as any).authorization,`Bearer ${KEY}`);
    assert.equal((await fetch(h.base+"/legacy")).status,200);
  }finally{await h.close();}
});

test("mutations require valid UUID and existing Zod input before claiming",async()=>{
  const h=await harness();try{
    for(const body of [call("article.adjustStock"),{...call("article.adjustStock"),requestId:"not-uuid"},call("article.adjustStock",{id:"wrong"},REQUEST),{...call(),user:{role:"admin"}}])
      assert.equal((await h.request("/call",{method:"POST",body})).status,400);
    assert.equal(h.calls.begin,0);assert.equal(h.calls.dispatch,0);
  }finally{await h.close();}
});

test("successful mutation replay returns stored JSON without reexecuting; changed inputs conflict",async()=>{
  const h=await harness();try{
    const body=call("article.adjustStock",{id:1},REQUEST);const first=await h.request("/call",{method:"POST",body});const replay=await h.request("/call",{method:"POST",body});
    assert.equal(first.status,200);assert.deepEqual(first.json,replay.json);assert.equal(h.calls.dispatch,1);assert.equal(h.calls.finish,1);
    assert.equal((await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:2},REQUEST)})).status,409);assert.equal(h.calls.dispatch,1);
    const receipt=await h.request(`/operations/${REQUEST}`);assert.equal(receipt.status,200);assert.deepEqual(receipt.json.data,{requestId:REQUEST,state:"succeeded",result:first.json.data});
  }finally{await h.close();}
});

test("processing and unknown receipts never automatically reexecute",async()=>{
  const h=await harness();try{
    for(const state of ["processing","unknown"] as const){
      h.receipts.set(ID+REQUEST,{state,hash:JSON.stringify(["article.adjustStock",{id:1}])});
      const response=await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:1},REQUEST)});
      assert.equal(response.status,409);assert.deepEqual(response.json.operation,{requestId:REQUEST,state});
    }
    assert.equal(h.calls.dispatch,0);assert.equal(h.calls.finish,0);
  }finally{await h.close();}
});

test("concurrent same-key mutation requests invoke the canonical handler only once",async()=>{
  let release:()=>void=()=>{};
  let started:()=>void=()=>{};
  const gate=new Promise<void>(resolve=>{release=resolve;});
  const start=new Promise<void>(resolve=>{started=resolve;});
  let executions=0;
  const h=await harness({dispatch:async()=>{executions++;started();await gate;return {created:true};}});try{
    const body=call("article.adjustStock",{id:1},REQUEST);
    const first=h.request("/call",{method:"POST",body});await start;
    const concurrent=await h.request("/call",{method:"POST",body});assert.equal(concurrent.status,409);assert.equal(concurrent.json.operation.state,"processing");
    release();assert.equal((await first).status,200);assert.equal(executions,1);
  }finally{release();await h.close();}
});

test("audit failure does not convert a successful read into a retriable business failure",async()=>{
  const h=await harness({auditExternalAgentRequest:async()=>{throw new Error("private audit outage");}});try{
    const response=await h.request("/call",{method:"POST",body:call()});assert.equal(response.status,200);assert.deepEqual(response.json,{ok:true,data:{canonical:true,id:1}});
    assert.equal(h.calls.begin,0);assert.equal(h.calls.dispatch,1);
  }finally{await h.close();}
});

test("unexpected handler/TRPC errors mark unknown and never expose SQL/key/stack/cause",async()=>{
  for(const error of [new Error(`SELECT * FROM secrets ${KEY}`),new TRPCError({code:"BAD_REQUEST",message:`SELECT secret ${KEY}`,cause:new Error("private stack")})]){
    const h=await harness({dispatch:async()=>{throw error;}});try{
      const response=await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:1},REQUEST)});
      assert.ok([400,500].includes(response.status));assert.equal(h.calls.fail,1);assert.equal(h.receipts.get(ID+REQUEST)?.state,"unknown");
      assert.ok(response.text.length<400);for(const forbidden of [KEY,"SELECT","stack","cause"])assert.ok(!response.text.includes(forbidden));
      assert.equal((await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:1},REQUEST)})).status,409);
    }finally{await h.close();}
  }
});

test("receipt commit failure leaves unknown, never returns business success as if safely receipted",async()=>{
  const h=await harness({finishExternalAgentOperation:async()=>{throw new TRPCError({code:"SERVICE_UNAVAILABLE",message:"private DB"});}});try{
    assert.equal((await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:1},REQUEST)})).status,503);
    assert.equal(h.calls.dispatch,1);assert.equal(h.receipts.get(ID+REQUEST)?.state,"unknown");
  }finally{await h.close();}
});

test("operation status is key-bound and requires UUID",async()=>{
  const h=await harness();try{
    await h.request("/call",{method:"POST",body:call("article.adjustStock",{id:1},REQUEST)});
    assert.equal((await h.request(`/operations/${REQUEST}`,{headers:{Authorization:`Bearer ${KEY2}`}})).status,404);
    assert.equal((await h.request("/operations/not-uuid")).status,400);
  }finally{await h.close();}
});

test("management uses human JWT/session and manager check, API keys never manage keys",async()=>{
  const h=await harness();try{
    for(const method of ["GET","POST","DELETE","PATCH"]){
      const path=["DELETE","PATCH"].includes(method)?`/keys/${ID}`:"/keys";
      const body=method==="POST"?{name:"writer",scopes:["catalog.write"]}:method==="PATCH"?{scopes:["catalog.read"]}:undefined;
      assert.equal((await h.request(path,{method,body})).status,401);
    }
    assert.equal(h.calls.human,0);assert.equal(h.calls.create,0);
    const reply=await h.request("/keys",{method:"POST",headers:{Authorization:"Bearer human-jwt"},body:{name:"writer",scopes:["catalog.write"]}});
    assert.equal(reply.status,201);assert.equal(reply.json.data.token,KEY);assert.ok(reply.headers.get("cache-control")?.includes("no-store"));assert.equal(h.calls.manager,1);
    const listed=await h.request("/keys",{noAuth:true,headers:{Cookie:"369_session=human"}});assert.equal(listed.status,200);assert.ok(!listed.text.includes(KEY));
    assert.equal((await h.request(`/keys/${ID}`,{method:"DELETE",headers:{Authorization:"Bearer human-jwt"}})).status,200);
    assert.equal((await h.request(`/keys/${ID}`,{method:"PATCH",headers:{Authorization:"Bearer human-jwt"},body:{scopes:["orders.write"]}})).status,200);
  }finally{await h.close();}
});

test("key management forbids unknown/duplicate scopes, role injection, invalid dates and nonmanagers",async()=>{
  const h=await harness();try{
    for(const body of [
      {name:"x",scopes:["sql.execute"]},{name:"x",scopes:["catalog.read","catalog.read"]},{name:"x",scopes:[]},
      {name:"x",scopes:["catalog.read"],role:"admin"},{name:"x",scopes:["catalog.read"],expiresAt:"2020-01-01T00:00:00Z"},
    ])assert.equal((await h.request("/keys",{method:"POST",headers:{Authorization:"Bearer human-jwt"},body})).status,400);
    assert.equal((await h.request(`/keys/${ID}`,{method:"PATCH",headers:{Authorization:"Bearer human-jwt"},body:{scopes:["users.roles"]}})).status,400);
    assert.equal(h.calls.create,0);assert.equal(h.calls.patch,0);
  }finally{await h.close();}
  const denied=await harness({assertExternalAgentManager:async()=>{throw new TRPCError({code:"FORBIDDEN"});}});try{
    assert.equal((await denied.request("/keys",{headers:{Authorization:"Bearer human-jwt"}})).status,403);assert.equal(denied.calls.list,0);
  }finally{await denied.close();}
});

test("JSON parser enforces 2 MiB, rejects compressed/malformed/non-JSON and dangerous nested keys",async()=>{
  const h=await harness();try{
    assert.equal((await h.request("/call",{method:"POST",raw:JSON.stringify({procedure:"article.get",input:{id:1,padding:"x".repeat(2*1024*1024)}})})).status,413);
    assert.equal((await h.request("/call",{method:"POST",raw:"{broken json"})).status,400);
    assert.equal((await h.request("/call",{method:"POST",raw:gzipSync(JSON.stringify(call())),headers:{"Content-Encoding":"gzip"}})).status,415);
    assert.equal((await h.request("/call",{method:"POST",raw:JSON.stringify(call()),headers:{"Content-Type":"text/plain"}})).status,415);
    for(const key of ["__proto__","constructor","prototype"]){
      const raw=`{"procedure":"article.get","input":{"id":1,"nested":{"${key}":{"role":"admin"}}}}`;
      assert.equal((await h.request("/call",{method:"POST",raw})).status,400);
    }
    assert.equal(h.calls.dispatch,0);assert.equal(({} as any).role,undefined);
  }finally{await h.close();}
});

test("capabilities and native OpenAPI expose only granted operations and real input descriptions",async()=>{
  const h=await harness();try{
    const capabilities=await h.request("/capabilities");assert.deepEqual(capabilities.json.data.operations.map((o:any)=>o.procedure),["article.get","article.adjustStock"]);
    assert.equal(capabilities.json.data.operations[1].requestIdRequired,true);assert.ok(capabilities.json.data.operations[0].inputSchema.properties.id);
    const api=await h.request("/openapi.json");assert.equal(api.json.openapi,"3.0.3");assert.equal(api.json.ok,undefined);assert.equal(api.json["x-operations"].length,2);
    assert.equal(api.json.paths["/call"].post.requestBody.content["application/json"].schema.oneOf.length,2);
    assert.equal((await h.request("/unknown")).status,404);
  }finally{await h.close();}
});

test("reasonable per-IP rate limit returns bounded JSON 429",async()=>{
  const h=await harness();try{
    for(let i=0;i<120;i++)assert.equal((await h.request("/capabilities")).status,200);
    const limited=await h.request("/capabilities");assert.equal(limited.status,429);assert.equal(limited.json.error.code,"TOO_MANY_REQUESTS");assert.ok(limited.text.length<400);
  }finally{await h.close();}
});

test("real allowlist verifies every native metadata type and exports actual Zod schemas without DB calls",async()=>{
  const {appRouter}=await import("./routers.js");const actual=await getExternalAgentRegistry();assert.ok(actual.size>=50);
  const procedures=appRouter._def.procedures as any;
  for(const operation of actual.values()){
    assert.ok(Object.hasOwn(procedures,operation.procedure));assert.equal(procedures[operation.procedure]._def.type,operation.type);
    assert.ok(operation.scopes.every(scope=>(EXTERNAL_AGENT_SCOPES as readonly string[]).includes(scope)));
  }
  for(const excluded of ["order.create","order.cancel","order.delete","order.deleteNoRestock","order.updateStatus","customer.delete","shopSettings.set","shopSettings.getAll","productAdmin.rollback","partnerBanking.transfer","screenshotOrder.extract"])
    assert.equal(actual.has(excluded),false,excluded);
  assert.deepEqual(actual.get("crmCommunication.sendEmail")?.scopes,["communications.send"]);
  const reopenPreview=actual.get('order.manualPaidReopenPreview')!,reopen=actual.get('order.reopenManualPaid')!;
  assert.equal(reopenPreview.type,'query');assert.deepEqual(reopenPreview.scopes,['orders.read']);
  assert.equal(reopen.type,'mutation');assert.deepEqual(reopen.scopes,['orders.write']);
  await reopen.validateInput({orderId:'369-11421',reason:'Synthetic correction'});
  await assert.rejects(reopen.validateInput({orderId:'369-11421',reason:'Synthetic',status:'bezahlt'}));
  await assert.rejects(reopen.validateInput({orderId:'369-11421',reason:'Synthetic',sendShippingEmail:true}));
  const markPreview=actual.get('order.markPaidManuallyPreview')!,markPaid=actual.get('order.markPaidManually')!;
  assert.equal(markPreview.type,'query');assert.deepEqual(markPreview.scopes,['orders.read']);
  assert.equal(markPaid.type,'mutation');assert.deepEqual(markPaid.scopes,['orders.write']);
  await markPaid.validateInput({orderId:'369-11421',reason:'Synthetic manual payment',requestId:REQUEST});
  await assert.rejects(markPaid.validateInput({orderId:'369-11421',reason:'Synthetic manual payment'}));
  await assert.rejects(markPaid.validateInput({orderId:'369-11421',reason:'no',requestId:REQUEST}));
  await assert.rejects(markPaid.validateInput({orderId:'369-11421',reason:'Synthetic manual payment',requestId:'not-uuid'}));
  await assert.rejects(markPaid.validateInput({orderId:'369-11421',reason:'Synthetic manual payment',requestId:REQUEST,status:'bezahlt'}));
  await assert.rejects(markPaid.validateInput({orderId:'369-11421',reason:'Synthetic manual payment',requestId:REQUEST,sendShippingEmail:true}));
  assert.equal(actual.has('order.updateStatus'),false);assert.equal(actual.has('order.matchBunqPayments'),false);assert.equal(actual.has('order.assignBunqPayment'),false);
  const productQrImport=actual.get("productQr.importTokens")!;
  assert.equal(productQrImport.type,"mutation");assert.deepEqual(productQrImport.scopes,["catalog.write"]);
  assert.deepEqual(productQrImport.allowedAgentIds,["c3de5af0-8240-48d7-8377-67b8b0625cc8"]);
  assert.ok((productQrImport.inputSchema.properties as any).entries.maxItems===14650);
  for (const [name, scopes] of [
    ["productQr.createLot", ["catalog.write", "inventory.write"]],
    ["productQr.generateTokens", ["catalog.write", "inventory.write"]],
    ["productQr.batches", ["inventory.read"]], ["productQr.tokens", ["catalog.read"]],
    ["productQr.qrAsset", ["catalog.read"]], ["productQr.inspectLabel", ["catalog.read"]],
  ] as const) {
    const operation = actual.get(name)!;
    assert.ok(operation, name);
    assert.deepEqual(operation.scopes, scopes);
    assert.deepEqual(operation.allowedAgentIds, ["c3de5af0-8240-48d7-8377-67b8b0625cc8"]);
  }
  const measurement = actual.get('productQr.agentBatchMeasurement')!;
  const saveMeasurement = actual.get('productQr.agentSaveBatchMeasurement')!;
  assert.deepEqual(measurement.scopes, ['catalog.read', 'inventory.read']);
  assert.deepEqual(saveMeasurement.scopes, ['catalog.write', 'inventory.write']);
  assert.deepEqual(saveMeasurement.allowedAgentIds, ['c3de5af0-8240-48d7-8377-67b8b0625cc8']);
  await saveMeasurement.validateInput({ articleId: 1, batchId: 2, expectedMeanMg: null, meanMg: 11.5 });
  await assert.rejects(saveMeasurement.validateInput({ articleId: 1, batchId: 2, meanMg: 11.5 }));
  await assert.rejects(saveMeasurement.validateInput({ articleId: 1, batchId: 2, expectedMeanMg: null, meanMg: -1 }));
  await assert.rejects(saveMeasurement.validateInput({ articleId: 1, batchId: 2, expectedMeanMg: null, meanMg: 11.5, stock: 5 }));
  const quote=actual.get("screenshotOrder.quote")!;assert.equal(quote.type,"mutation");assert.ok((quote.inputSchema.properties as any).customer);assert.ok((quote.inputSchema.properties as any).items.items.properties.form.enum.includes("plug_play"));
  const fake={_def:{procedures:{...procedures,"article.get":{_def:{type:"mutation",inputs:[]}}}}};
  assert.throws(()=>buildExternalAgentRegistry(fake as any),/metadata mismatch/);
  const missing={_def:{procedures:{...procedures}}};delete missing._def.procedures["article.get"];
  assert.throws(()=>buildExternalAgentRegistry(missing as any),/procedure missing/);
});

test("markPaidManually HTTP contract requires orders.write, UUID requestId and a non-empty reason",async()=>{
  const actual=await getExternalAgentRegistry();
  const preview=actual.get("order.markPaidManuallyPreview")!, mutation=actual.get("order.markPaidManually")!;
  const writer={...principal,scopes:["orders.write"] as ExternalAgentPrincipal["scopes"]};
  const reader={...principal,scopes:["orders.read"] as ExternalAgentPrincipal["scopes"]};
  let current=writer, dispatched=0;
  const h=await harness({
    getRegistry:async()=>new Map([[preview.procedure,preview],[mutation.procedure,mutation]]),
    authenticateExternalAgent:async()=>current,
    dispatch:async(operation,_principal,input)=>{dispatched++;return operation.procedure.endsWith("Preview")?{canMarkPaid:true,orderId:(input as any).orderId}:{success:true,status:"bezahlt"};},
  });
  try{
    current=reader;
    assert.equal((await h.request("/call",{method:"POST",body:call(preview.procedure,{orderId:"369-11421"})})).status,200);
    assert.equal((await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",reason:"Synthetic manual payment",requestId:REQUEST},REQUEST)})).status,403);
    current=writer;
    assert.equal((await h.request("/call",{method:"POST",body:call(preview.procedure,{orderId:"369-11421"})})).status,403);
    assert.equal((await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",reason:"Synthetic manual payment",requestId:REQUEST})})).status,400);
    assert.equal((await h.request("/call",{method:"POST",body:{...call(mutation.procedure,{orderId:"369-11421",reason:"Synthetic manual payment",requestId:REQUEST}),requestId:"not-uuid"}})).status,400);
    assert.equal((await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",requestId:REQUEST},REQUEST)})).status,400);
    assert.equal((await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",reason:"no",requestId:REQUEST},REQUEST)})).status,400);
    const ok=await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",reason:"Synthetic manual payment",requestId:REQUEST},REQUEST)});
    assert.equal(ok.status,200);assert.equal(ok.json.data.status,"bezahlt");
    const replay=await h.request("/call",{method:"POST",body:call(mutation.procedure,{orderId:"369-11421",reason:"Synthetic manual payment",requestId:REQUEST},REQUEST)});
    assert.equal(replay.status,200);assert.deepEqual(replay.json,ok.json);
    assert.equal(dispatched,2);
    assert.equal((await h.request("/call",{method:"POST",body:call("order.updateStatus",{orderId:"369-11421",status:"bezahlt"},REQUEST)})).status,404);
  }finally{await h.close();}
});

test("DHL access diagnosis is operator-key bound, scoped, read-only and rejects JWT/cookie/query access",async()=>{
  const operator={...principal,id:"c3de5af0-8240-48d7-8377-67b8b0625cc8",scopes:["orders.read"] as ExternalAgentPrincipal["scopes"]};
  let current=operator,checks=0,diagnoses=0;
  const h=await harness({authenticateExternalAgent:async()=>current,
    authorizeExternalAgentOperation:async(supplied,required)=>{checks++;assert.deepEqual(required,["orders.read"]);return supplied;},
    diagnoseDhlReturns:async()=>{diagnoses++;return {success:false,upstreamStatus:403,code:"DHL_RETURNS_ACCESS_DENIED",sandbox:false};}});
  try{
    const result=await h.request("/diagnostics/dhl-returns");assert.equal(result.status,200);assert.equal(result.json.data.upstreamStatus,403);assert.match(result.headers.get("Cache-Control")??"",/no-store/);
    current={...operator,id:ID};assert.equal((await h.request("/diagnostics/dhl-returns")).status,403);
    current={...operator,scopes:[]};assert.equal((await h.request("/diagnostics/dhl-returns")).status,403);
    const rejected: Array<{noAuth?:boolean;headers?:Record<string,string>}>=[{noAuth:true},{headers:{Authorization:"Bearer human-jwt"}},{headers:{Cookie:"369_session=human"}}];
    for(const options of rejected)
      assert.equal((await h.request("/diagnostics/dhl-returns",options)).status,401);
    assert.equal((await h.request("/diagnostics/dhl-returns?country=DE")).status,401);
    assert.equal(checks,1);assert.equal(diagnoses,1);assert.equal(h.calls.begin,0);assert.equal(h.calls.dispatch,0);
  }finally{await h.close();}
});

test("DHL access diagnosis rechecks revoked scope before any DHL request",async()=>{
  let diagnoses=0;
  const h=await harness({authenticateExternalAgent:async()=>({...principal,id:"c3de5af0-8240-48d7-8377-67b8b0625cc8",scopes:["orders.read"]}),
    authorizeExternalAgentOperation:async()=>{throw new TRPCError({code:"FORBIDDEN"});},diagnoseDhlReturns:async()=>{diagnoses++;return {};}});
  try{assert.equal((await h.request("/diagnostics/dhl-returns")).status,403);assert.equal(diagnoses,0);}finally{await h.close();}
});

test('pricing label appears in real Agent API capabilities and survives POST call validation/dispatch unchanged', async () => {
  if (process.env.EXTERNAL_AGENT_TEST_SANITIZED !== '1' || process.env.DATABASE_URL || process.env.RAILWAY_DB_URL || process.env.DOTENV_CONFIG_PATH !== '/dev/null') throw Error('SANITIZED_TEST_RUNNER_REQUIRED');
  const { mock } = await import('node:test'), { Socket } = await import('node:net');
  const connect = Socket.prototype.connect, fetch = globalThis.fetch;
  let allowedPort = '', allowedBase = '';
  const socketGuard = mock.method(Socket.prototype, 'connect', function (this: import('node:net').Socket, ...args: any[]) {
    const first = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!allowedPort || first?.host !== '127.0.0.1' || String(first?.port) !== allowedPort) throw Error('NON_HARNESS_SOCKET_FORBIDDEN');
    return Reflect.apply(connect, this, args);
  } as any);
  const fetchGuard = mock.method(globalThis, 'fetch', async (input: any, init?: RequestInit) => {
    if (!allowedBase || !String(input).startsWith(allowedBase + '/api/agents/v1/')) throw Error('NON_HARNESS_HTTP_FORBIDDEN');
    return fetch(input, init);
  });
  const pricing = (await getExternalAgentRegistry()).get('productAdmin.updatePricing')!;
  const writer = { ...principal, scopes: ['catalog.write'] as ExternalAgentPrincipal['scopes'] };
  let forwarded: unknown, invoked: unknown;
  const h = await harness({
    getRegistry: async () => new Map([[pricing.procedure, pricing]]),
    authenticateExternalAgent: async () => writer,
    dispatch: async (operation, _principal, input) => {
      forwarded = input;
      return operation.invoke({ productAdmin: { updatePricing: async (value: unknown) => { invoked = value; return { success: true, articleId: 296 }; } } } as any, input);
    },
  });
  allowedBase = h.base; allowedPort = new URL(h.base).port;
  try {
    const capabilities = await h.request('/capabilities');
    assert.equal(capabilities.status, 200);
    const advertised = capabilities.json.data.operations[0];
    assert.equal(advertised.procedure, 'productAdmin.updatePricing');
    assert.equal(advertised.requestIdRequired, true);
    assert.match(advertised.inputDescription, /salePriceLabel/);
    assert.deepEqual(advertised.inputSchema.properties.salePriceLabel, { type: 'string', maxLength: 100, nullable: true });
    assert(!advertised.inputSchema.required.includes('salePriceLabel'));
    const input = { shopProductId: 'cerevia', salePrice: 120, salePriceLabel: 'Einführungspreis' };
    const result = await h.request('/call', { method: 'POST', body: call(pricing.procedure, input, REQUEST) });
    assert.equal(result.status, 200); assert.deepEqual(forwarded, input); assert.deepEqual(invoked, input);
    assert.equal(h.calls.begin, 1); assert.equal(h.calls.finish, 1);
    const badInput = { ...input, salePriceLabel: 'x'.repeat(101) };
    assert.equal((await h.request('/call', { method: 'POST', body: call(pricing.procedure, badInput, REQUEST) })).status, 400);
    assert.equal(h.calls.begin, 1); assert.equal(h.calls.finish, 1);
  } finally { await h.close(); fetchGuard.mock.restore(); socketGuard.mock.restore(); }
});
