import test,{before,after,beforeEach} from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import {createServer,type Server} from 'node:http';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import {pathToFileURL} from 'node:url';
import {createRppReadRouter} from './rppReadRouter.js';
import {RPP_ORDER_SOURCE_AUDIENCE,verifyRppOrderSourceAssertion} from './rppOrderSource.js';
if(!process.env.RPP_TEST_PG_SOCKET?.startsWith('/tmp/rpp-read-test-'))throw Error('Use isolated source runner');
const pool=new pg.Pool({host:process.env.RPP_TEST_PG_SOCKET,port:Number(process.env.RPP_TEST_PG_PORT),user:'ubuntu',database:'rpp_order_source_test'});
const bearer='a'.repeat(64),signing='b'.repeat(64),env={RPP_WAWI_READ_SECRET:bearer,RPP_WAWI_ASSERTION_SECRET:signing,RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED:'true'};
let server:Server,url:string;
const assertion=(changes:Record<string,unknown>={})=>{const now=Math.floor(Date.now()/1000);return jwt.sign({iss:'369-rpp',aud:RPP_ORDER_SOURCE_AUDIENCE,sub:'rpp-order-sync-v1',store_key:'369research',order_id:'source-test',iat:now,exp:now+60,...changes},signing,{algorithm:'HS256'});};
const read=async(token=assertion(),extra:Record<string,string>={},key=bearer)=>{const response=await fetch(url,{method:'POST',headers:{authorization:'Bearer '+key,'content-type':'application/json',...extra},body:JSON.stringify({assertion:token})});return {status:response.status,body:await response.json(),cache:response.headers.get('cache-control')};};
before(async()=>{
 await pool.query(`CREATE TABLE orders(id serial UNIQUE NOT NULL,order_id text PRIMARY KEY,store_key text NOT NULL,customer_id integer,order_date timestamp NOT NULL,status text NOT NULL,paid_at timestamp,shipped_at timestamp,cancelled_at timestamp,updated_at timestamp NOT NULL,subtotal numeric(10,2),discount numeric(10,2),shipping numeric(10,2),total numeric(10,2),credit_used numeric(10,2),kwk_credit_used numeric(10,2),partner_source_id integer,partner_code_id_snapshot integer,partner_program_snapshot text)`);
 await pool.query(`CREATE TABLE rpp_customer_referrals(store_key text NOT NULL,customer_id integer NOT NULL,partner_contact_id uuid NOT NULL,first_order_id text NOT NULL,referral_code_snapshot text NOT NULL,PRIMARY KEY(store_key,customer_id))`);
 const app=express();app.use(express.json({limit:'6kb',inflate:false}));app.use('/api/rpp-read',createRppReadRouter({getPool:async()=>pool,env,limit:1000}));server=createServer(app);await new Promise<void>(r=>server.listen(0,'127.0.0.1',r));url=`http://127.0.0.1:${(server.address() as any).port}/api/rpp-read/order-source`;
});
beforeEach(async()=>{
 await pool.query('TRUNCATE rpp_customer_referrals');
 await pool.query('TRUNCATE orders');
 await pool.query(`INSERT INTO orders(order_id,store_key,customer_id,order_date,status,paid_at,shipped_at,cancelled_at,updated_at,subtotal,discount,shipping,total,credit_used,kwk_credit_used,partner_source_id,partner_code_id_snapshot,partner_program_snapshot) VALUES('source-test','369research',17,'2026-12-01 10:00:00','versendet','2026-12-01 11:00:00','2026-12-01 12:00:00',NULL,'2026-12-01 12:00:00',300,50,8,258,20,0,9,24,'creator')`);
});
after(async()=>{server.closeAllConnections();await new Promise<void>(r=>server.close(()=>r()));await pool.end();});
test('source uses the existing WaWi basis: discounts once, credit as tender, no shipping or invoice',async()=>{
 const r=await read();assert.equal(r.status,200);assert.equal(r.cache,'no-store');assert.equal(r.body.order.basisCents,27000);assert.equal(r.body.order.shippingCents,800);assert.equal(r.body.order.creditTenderCents,2000);assert.equal(r.body.order.customerId,'17');assert.equal(r.body.order.attribution.programKey,'creator');assert.match(r.body.revision,/^[a-f0-9]{64}$/);
 assert.deepEqual(Object.keys(r.body.order.attribution).sort(),['codeIdSnapshot','partnerSourceId','programKey','rppFirstOrder','rppPartnerContactId','rppReferralCode']);assert.equal(r.body.order.attribution.rppPartnerContactId,null);assert.doesNotMatch(JSON.stringify(r.body),/email|firstName|invoice|commissionPercent/);
});
test('source reports only an explicit permanent RPP assignment and never converts legacy partner attribution',async()=>{
 await pool.query(`INSERT INTO rpp_customer_referrals VALUES('369research',17,'11111111-1111-4111-8111-111111111111','source-test','RPP-AAAA-AAAA-AAAA-AAAA')`);
 const r=await read();assert.equal(r.status,200);assert.equal(r.body.order.attribution.programKey,'creator');assert.equal(r.body.order.attribution.rppPartnerContactId,'11111111-1111-4111-8111-111111111111');assert.equal(r.body.order.attribution.rppReferralCode,'RPP-AAAA-AAAA-AAAA-AAAA');assert.equal(r.body.order.attribution.rppFirstOrder,true);
 await pool.query('TRUNCATE rpp_customer_referrals');
});
test('unchanged snapshots have a stable revision; WaWi status changes alter it',async()=>{
 const a=await read(),b=await read();assert.equal(a.body.revision,b.body.revision);
 await pool.query("UPDATE orders SET status='storniert',cancelled_at='2026-12-02 00:00:00'");const c=await read();assert.notEqual(c.body.revision,a.body.revision);assert.equal(c.body.order.status,'storniert');assert.ok(c.body.order.cancelledAt);
});
test('read-only source does not write or settle the existing legacy KWK/partner programme',async()=>{
 const before=(await pool.query('SELECT row_to_json(o) AS row FROM orders o')).rows;await read();assert.deepEqual((await pool.query('SELECT row_to_json(o) AS row FROM orders o')).rows,before);
 await pool.query("UPDATE orders SET store_key='other-store'");assert.deepEqual((await read()).body,{v:1,status:'not_found'});
});
test('aggregate/customer assertions cannot obtain the privileged order source',async()=>{
 for(const changes of [{aud:'369-wawi-rpp-read'},{sub:'someone-else'},{store_key:'other-store'},{email:'synthetic@example.invalid'},{order_id:'../other'},{exp:Math.floor(Date.now()/1000)+301}])assert.equal((await read(assertion(changes))).status,401);
 assert.equal((await read(assertion(),{origin:'https://example.invalid'})).status,403);assert.equal((await read(assertion(),{},signing)).status,401);
 assert.equal(verifyRppOrderSourceAssertion(assertion(), 'c'.repeat(64)),null);
});
test('contradictory WaWi money fails instead of inventing a basis or exposing errors',async()=>{
 await pool.query('UPDATE orders SET total=1');const r=await read();assert.equal(r.status,503);assert.deepEqual(r.body,{error:'wawi_unavailable'});
});
test('actual RPP source client signs the narrow contract and consumes the real server response',async t=>{
 if(!process.env.RPP_TEST_PORTAL_ROOT){t.skip('Cross-repository client path not supplied');return;}
 const {createWawiOrderSource}=await import(pathToFileURL(process.env.RPP_TEST_PORTAL_ROOT+'/src/kwk-v1/wawi-source.mjs').href);
 let count=0;
 const source=createWawiOrderSource({origin:'https://wawi.example.invalid',bearer,signing,fetchImpl:async(target:string,options:RequestInit)=>{assert.equal(target,'https://wawi.example.invalid/api/rpp-read/order-source');assert.equal(options.redirect,'error');count++;return fetch(url,options);}});
 const result=await source.readOrder('source-test');assert.equal(result.order.basisCents,27000);assert.equal(count,1);
});
