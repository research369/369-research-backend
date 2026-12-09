import assert from "node:assert/strict";
import test from "node:test";
import express, { type RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createDhlReturnsRouter } from "./dhlReturnsRouter.js";
import { DhlReturnsService, DhlReturnsError } from "./dhlReturnsService.js";
import { testPdf, testPng } from "./dhlReturnsTestFixtures.js";

async function httpFixture(guard?: RequestHandler) {
 let calls=0;const id=randomUUID();
 const service={locations:async()=>{calls++;return[];},list:async()=>{calls++;return[];},get:async()=>{calls++;return{id};},draft:async()=>{calls++;return{id};},label:async()=>{calls++;return{httpStatus:409,body:{success:false,code:'OUTCOME_UNKNOWN',error:'Unknown'}};},document:async(_id:string,type:string)=>{calls++;return type==='pdf'?testPdf:testPng;}} as unknown as DhlReturnsService;
 const app=express();app.use(express.json());app.use(createDhlReturnsRouter(service,guard));
 const server=app.listen(0,'127.0.0.1');await new Promise<void>(r=>server.once('listening',r));const address=server.address() as {port:number};
 return{base:`http://127.0.0.1:${address.port}/api/shipping/dhl/returns`,id,service,calls:()=>calls,close:()=>new Promise<void>((r,j)=>server.close(e=>e?j(e):r()))};
}
test('all production return routes use existing JWT admin-only guard; unauthenticated GET/POST/download blocked',async()=>{
 const f=await httpFixture();try{
  for(const [path,method] of [['/locations','GET'],['','GET'],[`/by-request/${randomUUID()}`,'GET'],[`/${f.id}`,'GET'],['','POST'],[`/${f.id}/label`,'POST'],[`/${f.id}/document?type=pdf`,'GET'],[`/${f.id}/document?type=qr`,'GET']]){
   const response=await fetch(f.base+path,{method});assert.equal(response.status,401);assert.deepEqual(await response.json(),{success:false,error:'Nicht angemeldet'});
  }assert.equal(f.calls(),0);
 }finally{await f.close();}
 const router=await readFile(new URL('./dhlReturnsRouter.ts',import.meta.url),'utf8');const auth=await readFile(new URL('./dhlExpressRouter.ts',import.meta.url),'utf8');
 assert.match(router,/authorize: RequestHandler = requireWawiAdmin/);assert.match(router,/router.use\(base/);assert.match(auth,/user.role !== "admin"/);assert.doesNotMatch(router,/wawiInternalKey|product_manager|support/);
});
test('admin HTTP downloads return only binary PDF/PNG and no-store/nosniff, no public URL or generated QR',async()=>{
 const f=await httpFixture((_req,_res,next)=>next());try{
  for(const type of ['pdf','qr']){const response=await fetch(`${f.base}/${f.id}/document?type=${type}`);assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),type==='pdf'?'application/pdf':'image/png');assert.equal(response.headers.get('cache-control'),'private, no-store');assert.equal(response.headers.get('x-content-type-options'),'nosniff');assert.deepEqual(Buffer.from(await response.arrayBuffer()),type==='pdf'?testPdf:testPng);}
  assert.equal((await fetch(`${f.base}/${f.id}/document?type=jpg`)).status,400);
  assert.equal((await fetch(`${f.base}/locations`)).status,200);assert.equal((await fetch(f.base)).status,200);
 }finally{await f.close();}
});
test('credential-bearing exceptions never escape JSON, unknown label response preserved',async()=>{
 const f=await httpFixture((_req,_res,next)=>next());try{
  (f.service as any).list=async()=>{throw Error('postgres://private:password@host secret-token');};
  let response=await fetch(f.base);assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/password|secret-token|postgres:/);
  (f.service as any).document=async()=>{throw new DhlReturnsError(404,'DOCUMENT_NOT_FOUND','Dokument fehlt');};
  response=await fetch(`${f.base}/${f.id}/document?type=pdf`);assert.equal(response.status,404);assert.equal((await response.json()).code,'DOCUMENT_NOT_FOUND');
  response=await fetch(`${f.base}/${f.id}/label`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({requestId:randomUUID()})});assert.equal(response.status,409);assert.equal((await response.json()).code,'OUTCOME_UNKNOWN');
 }finally{await f.close();}
});

test('admin request lookup returns stored record or null, validates UUID and is read-only',async()=>{
 const f=await httpFixture((_req,_res,next)=>next());try{
  const requestId=randomUUID(); const lookedUp:string[]=[];
  const lookupService=new DhlReturnsService({byRequest:async(id:string)=>{lookedUp.push(id);return id===requestId?{id:f.id,status:'draft'}:null;}} as any,{locations:async()=>{throw Error('unexpected DHL GET');},create:async()=>{throw Error('unexpected DHL POST');}});
  f.service.byRequest=lookupService.byRequest.bind(lookupService);
  let response=await fetch(`${f.base}/by-request/${requestId.toUpperCase()}`);
  assert.equal(response.status,200); assert.equal(response.headers.get('cache-control'),'private, no-store');
  assert.deepEqual(await response.json(),{success:true,return:{id:f.id,status:'draft'}});
  response=await fetch(`${f.base}/by-request/${randomUUID()}`);assert.equal(response.status,200);assert.deepEqual(await response.json(),{success:true,return:null});
  response=await fetch(`${f.base}/by-request/invalid`);assert.equal(response.status,400);assert.equal((await response.json()).code,'INVALID_INPUT');
  assert.equal(lookedUp[0],requestId); assert.equal(lookedUp.length,2); assert.equal(f.calls(),0);
 }finally{await f.close();}
});
