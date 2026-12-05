import test, { before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import pg from 'pg';
import { createRppReadRouter, verifyRppAssertion } from './rppReadRouter.js';

// These tests may ONLY connect to the temporary Unix-socket cluster made by scripts/test-rpp-read.sh.
if (!process.env.RPP_TEST_PG_SOCKET?.startsWith('/tmp/rpp-read-test-') || !/^\d{4,5}$/.test(process.env.RPP_TEST_PG_PORT || '')) throw Error('isolated RPP test cluster required');
const pool = new pg.Pool({ host: process.env.RPP_TEST_PG_SOCKET, port: Number(process.env.RPP_TEST_PG_PORT), user: 'ubuntu', database: 'postgres' });
const readKey = 'a'.repeat(64), assertionKey = 'b'.repeat(64);
const env = { RPP_WAWI_READ_SECRET: readKey, RPP_WAWI_ASSERTION_SECRET: assertionKey, RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED: 'true', JARVY_READ_KEY: 'c'.repeat(64), JARVY_WRITE_KEY: 'd'.repeat(64), WAWI_INTERNAL_KEY: 'e'.repeat(64) };
const email = 'synthetic-only@example.invalid';
let server: Server; let url: string;
function token(overrides: Record<string, unknown> = {}, key = assertionKey) {
  const now = Math.floor(Date.now() / 1000);
  return jwt.sign({ iss: '369-rpp', aud: '369-wawi-rpp-read', sub: 'synthetic-account', store_key: '369research', email, email_verified_at: now - 60, iat: now, exp: now + 300, ...overrides }, key, { algorithm: 'HS256' });
}
async function request(body: unknown, key = readKey, extra: Record<string,string> = {}, method = 'POST', route='aggregate') {
  const res = await fetch(url.replace(/aggregate$/,route), { method, headers: { 'content-type': 'application/json', authorization: 'Bearer ' + key, ...extra }, ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
  return { status: res.status, body: await res.json(), cache: res.headers.get('cache-control') };
}
async function customer(id = 1, address = email) { await pool.query('INSERT INTO customers (id,email) VALUES ($1,$2)', [id,address]); }
type Order = { id?: number; customer?: number | null; email?: string; store?: string; total?: string; status?: string; paid?: boolean; shipped?: boolean; cancelled?: boolean; subtotal?: string; discount?: string; shipping?: string };
async function order(o: Order = {}) {
  const total = o.total ?? '100.00';
  await pool.query(`INSERT INTO orders(customer_id,email,store_key,total,subtotal,discount,shipping,status,paid_at,shipped_at,cancelled_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,CASE WHEN $9 THEN now() END,CASE WHEN $10 THEN now() END,CASE WHEN $11 THEN now() END)`,
    [o.customer === undefined ? 1 : o.customer, o.email ?? email, o.store ?? '369research', total, o.subtotal ?? total, o.discount ?? '0', o.shipping ?? '0', o.status ?? 'versendet', o.paid ?? true, o.shipped ?? true, o.cancelled ?? false]);
}
const go = () => request({ assertion: token() });
before(async () => {
  await pool.query(`CREATE TABLE customers(id integer primary key,email varchar(320));
    CREATE TABLE orders(id serial primary key,customer_id integer,email varchar(320) NOT NULL,store_key varchar(32) NOT NULL,
      total numeric(10,2) NOT NULL,subtotal numeric(10,2) NOT NULL,discount numeric(10,2) NOT NULL,shipping numeric(10,2) NOT NULL,
      status varchar(32) NOT NULL,paid_at timestamp,shipped_at timestamp,cancelled_at timestamp);`);
  await pool.query(`CREATE TABLE rpp_partner_codes(partner_contact_id uuid PRIMARY KEY,active boolean NOT NULL);
    CREATE TABLE rpp_customer_referrals(store_key text,customer_id integer,partner_contact_id uuid,PRIMARY KEY(store_key,customer_id));`);
  const app = express();
  app.use(express.json({ limit: '6kb', inflate: false }));
  app.use('/api/rpp-read', createRppReadRouter({ getPool: async () => pool, env, limit: 1000 }));
  server = createServer(app); await new Promise<void>(r => server.listen(0,'127.0.0.1',r));
  url = `http://127.0.0.1:${(server.address() as {port:number}).port}/api/rpp-read/aggregate`;
});
beforeEach(async () => { await pool.query('TRUNCATE orders, customers, rpp_customer_referrals, rpp_partner_codes RESTART IDENTITY'); });

test('customer sponsor returns only verified immutable RPP IDs and fails closed on identity conflicts',async()=>{
  const read=()=>request({assertion:token()},readKey,{},'POST','customer-sponsor');
  assert.equal((await read()).body.status,'unlinked');
  await customer();
  assert.deepEqual((await read()).body,{v:1,status:'ok',storeKey:'369research',customerId:'1',sponsorContactId:null});
  const sponsor='11111111-1111-4111-8111-111111111111';
  await pool.query('INSERT INTO rpp_partner_codes VALUES($1,true)',[sponsor]);
  await pool.query("INSERT INTO rpp_customer_referrals VALUES('369research',1,$1)",[sponsor]);
  assert.deepEqual((await read()).body,{v:1,status:'ok',storeKey:'369research',customerId:'1',sponsorContactId:sponsor});
  await customer(2,email.toUpperCase());
  assert.equal((await read()).body.status,'manual_review');
  await pool.query('DELETE FROM customers WHERE id=2');
  await pool.query('UPDATE rpp_partner_codes SET active=false');
  assert.equal((await read()).body.status,'manual_review');
  assert.equal((await request({assertion:token({email_verified_at:Math.floor(Date.now()/1000)+100})},readKey,{},'POST','customer-sponsor')).status,401);
  assert.equal((await request({assertion:token(),customerId:'1'},readKey,{},'POST','customer-sponsor')).status,400);
});
for(const historicalCustomer of [null,2]) test(`partner identity is independent of historical order customer ${historicalCustomer}`,async()=>{
  await customer();await order({customer:historicalCustomer});
  const before=await pool.query('SELECT * FROM orders ORDER BY id');
  const identity=await request({assertion:token()},readKey,{},'POST','customer-sponsor');
  assert.equal(identity.status,200);
  assert.deepEqual(identity.body,{v:1,status:'ok',storeKey:'369research',customerId:'1',sponsorContactId:null});
  // Registration must not turn conflicting historical orders into qualifying revenue.
  assert.deepEqual((await go()).body,{status:'manual_review'});
  assert.deepEqual((await pool.query('SELECT * FROM orders ORDER BY id')).rows,before.rows);
  assert.equal((await pool.query('SELECT count(*)::int AS n FROM rpp_customer_referrals')).rows[0].n,0);
});
after(async () => { server.closeAllConnections(); await new Promise<void>(r => server.close(() => r())); await pool.end(); });

test('150 euro exact threshold and multiple orders are calculated in integer cents', async () => {
  await customer(); await order({ total: '100.01' }); await order({ total: '49.98' });
  let result = await go(); assert.equal(result.status, 200); assert.equal(result.body.gross_total_cents, '14999'); assert.equal(result.body.threshold_reached, false); assert.equal(result.body.eligible_order_count, '2');
  await order({ total: '0.01', status: 'zugestellt' }); result = await go();
  assert.equal(result.body.gross_total_cents, '15000'); assert.equal(result.body.threshold_reached, true); assert.equal(result.body.eligible_order_count, '3');
  assert.equal(result.body.currency, 'EUR'); assert.equal(result.body.store_key, '369research'); assert.equal(result.cache, 'no-store');
  assert.equal(result.body.scope,'linked_orders_only'); assert.equal(result.body.admission_decision,'manual_review');
  assert.deepEqual(Object.keys(result.body).sort(), ['admission_decision','scope','as_of','currency','eligible_order_count','gross_total_cents','status','store_key','threshold_cents','threshold_reached'].sort());
});
test('cancellations, pending payment, pending dispatch and other stores do not count', async () => {
  await customer(); await order({total:'30.00'}); await order({total:'200.00',status:'storniert'}); await order({total:'200.00',cancelled:true});
  await order({total:'200.00',status:'offen',paid:false,shipped:false}); await order({total:'200.00',status:'bezahlt',paid:true,shipped:false});
  await order({total:'900.00',store:'peps4pets'}); const r = await go();
  assert.equal(r.body.status,'ok'); assert.equal(r.body.gross_total_cents,'3000'); assert.equal(r.body.threshold_reached,false); assert.equal(r.body.eligible_order_count,'1');
});
test('zero is ignored, large numbers and cents remain exact', async () => {
  await customer(); await order({total:'0.00'}); await order({total:'99999999.99'}); await order({total:'0.01'});
  const r = await go(); assert.equal(r.body.gross_total_cents,'10000000000'); assert.equal(r.body.eligible_order_count,'2');
});
test('duplicate customer email, case variant, no customer and orphan/conflicting order require review', async () => {
  assert.equal((await go()).body.status,'manual_review'); await customer(); await customer(2,'SYNTHETIC-ONLY@example.invalid');
  assert.deepEqual((await go()).body,{status:'manual_review'});
  await pool.query('DELETE FROM customers WHERE id=2'); await order({customer:null}); assert.deepEqual((await go()).body,{status:'manual_review'});
  await pool.query('DELETE FROM orders'); await order({customer:2}); assert.equal((await go()).body.status,'manual_review');
  await pool.query('DELETE FROM orders'); await pool.query('UPDATE customers SET email=$1 WHERE id=1',['Synthetic-only@example.invalid']); assert.equal((await go()).body.status,'manual_review');
});
test('incomplete, contradictory and negative monetary facts require review', async () => {
  await customer(); await order({status:'versendet',paid:false}); assert.equal((await go()).body.status,'manual_review');
  await pool.query('DELETE FROM orders'); await order({status:'bezahlt',shipped:true}); assert.equal((await go()).body.status,'manual_review');
  await pool.query('DELETE FROM orders'); await order({total:'-1.00'}); assert.equal((await go()).body.status,'manual_review');
  await pool.query('DELETE FROM orders'); await order({total:'100.00',subtotal:'99.00'}); assert.equal((await go()).body.status,'manual_review');
});
test('non-RPP bearer and assertion secrets, expired and forged proof, browser origin, extra input and writes are rejected', async () => {
  await customer(); const good = {assertion:token()};
  for (const key of [env.JARVY_READ_KEY,env.JARVY_WRITE_KEY,env.WAWI_INTERNAL_KEY, assertionKey, 'bad']) assert.equal((await request(good,key)).status,401);
  assert.equal((await request({assertion:token({}, env.JARVY_READ_KEY)})).status,401);
  assert.equal((await request({assertion:token({exp:Math.floor(Date.now()/1000)-1})})).status,401);
  assert.equal((await request({assertion:token({store_key:'peps4pets'})})).status,401);
  assert.equal((await request({assertion:token({email_verified_at:Math.floor(Date.now()/1000)+100})})).status,401);
  assert.equal((await request({assertion:token({email:"x' OR true --@example.invalid"})})).status,401);
  assert.equal((await request({...good,email})).status,400);
  assert.equal((await request(good,readKey,{origin:'https://example.invalid'})).status,403);
  assert.equal((await request(null,readKey,{},'DELETE')).status,405);
  assert.equal(verifyRppAssertion(token({aud:'other'}),assertionKey),null);
});
test('EUR confirmation absent and key collision fail closed', async () => {
  await customer(); env.RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED='false'; assert.equal((await go()).status,503); env.RPP_WAWI_369RESEARCH_EUR_GROSS_CONFIRMED='true';
  env.JARVY_READ_KEY=readKey; assert.equal((await go()).status,503); env.JARVY_READ_KEY='c'.repeat(64);
});
test('actual per-process rate limiter returns 429', async () => {
  const app=express(); app.use(express.json()); app.use('/rpp',createRppReadRouter({getPool:async()=>pool,env,limit:2}));
  const s=createServer(app); await new Promise<void>(r=>s.listen(0,'127.0.0.1',r));
  const u=`http://127.0.0.1:${(s.address() as {port:number}).port}/rpp/aggregate`;
  try { for(let i=0;i<3;i++){const r=await fetch(u,{method:'POST',headers:{'content-type':'application/json',authorization:'Bearer '+readKey},body:JSON.stringify({assertion:token()})}); assert.equal(r.status,i<2?200:429);} }
  finally {s.closeAllConnections();await new Promise<void>(r=>s.close(()=>r()));}
});
test('PostgreSQL enforces transaction-level read-only', async () => {
  const c=await pool.connect(); try {await c.query('BEGIN READ ONLY');await assert.rejects(c.query("INSERT INTO customers(id,email) VALUES(99,'no@example.invalid')"), /read-only transaction/i); await c.query('ROLLBACK');} finally {c.release();}
});
