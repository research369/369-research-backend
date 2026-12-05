import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import pg from 'pg';
import jwt from 'jsonwebtoken';
import {confirmRppExternalPayout,readRppExternalPayout,validPayoutDate} from './rppPayoutService.js';
import {verifyRppPayoutAssertion,RPP_PAYOUT_AUDIENCE} from './rppPayoutRouter.js';
const socket=process.env.RPP_PAYOUT_TEST_SOCKET;
if(!socket||!/^\/tmp\/rpp-payout-test-[A-Za-z0-9]+$/.test(socket)||process.env.DATABASE_URL)throw Error('Disposable payout database required');
test('external payout service: immutable authoritative receipts without touching legacy balances',async()=>{
 const pool=new pg.Pool({host:socket,port:Number(process.env.RPP_PAYOUT_TEST_PORT),user:'ubuntu',database:'rpp_payout_test',ssl:false,max:8});
 try{
  await pool.query('CREATE TABLE rpp_partner_codes(partner_contact_id uuid PRIMARY KEY);CREATE TABLE legacy_kwk_balance(amount integer);INSERT INTO legacy_kwk_balance VALUES(12345)');
  await pool.query(await readFile(new URL('../drizzle/migrations/rpp_0044_external_payout.sql',import.meta.url),'utf8'));
  const partnerId=randomUUID();await pool.query('INSERT INTO rpp_partner_codes VALUES($1)',[partnerId]);
  const d={requestId:randomUUID(),partnerId,tenantId:'synthetic',brandId:'synthetic',amountCents:1500,paidOn:'2026-02-01',bankReference:'SYNTHETIC TRANSFER',ownerActorHash:'a'.repeat(64)};
  const a=await confirmRppExternalPayout(pool,d);assert.equal(a.amountCents,1500);assert.equal(a.state,'CONFIRMED');
  assert.deepEqual(await confirmRppExternalPayout(pool,Object.fromEntries(Object.entries(d).reverse()) as typeof d),a);
  assert.deepEqual(await readRppExternalPayout(pool,d),{v:1,status:'ok',receipt:a});
  await assert.rejects(confirmRppExternalPayout(pool,{...d,amountCents:1499}),/CONFLICT/);
  await assert.rejects(confirmRppExternalPayout(pool,{...d,requestId:randomUUID()}),/CONFLICT/);
  await assert.rejects(confirmRppExternalPayout(pool,{...d,requestId:randomUUID(),partnerId:randomUUID(),bankReference:'UNKNOWN PARTNER'}),/PARTNER_UNKNOWN/);
  const second={...d,requestId:randomUUID(),bankReference:'CONCURRENT PROOF'};
  const concurrent=await Promise.all([confirmRppExternalPayout(pool,second),confirmRppExternalPayout(pool,second)]);assert.deepEqual(concurrent[0],concurrent[1]);
  for(const sql of ['UPDATE rpp_external_payout_receipts SET amount_cents=1','DELETE FROM rpp_external_payout_receipts','TRUNCATE rpp_external_payout_receipts'])await assert.rejects(pool.query(sql),/append-only/);
  assert.equal((await pool.query('SELECT amount FROM legacy_kwk_balance')).rows[0].amount,12345);
  assert.equal((await readRppExternalPayout(pool,{...d,brandId:'wrong'})).status,'not_found');
  assert.equal(validPayoutDate('2026-02-30'),false);assert.equal(validPayoutDate('2026-02-01'),true);assert.equal(validPayoutDate('2099-01-01'),false);
 }finally{await pool.end();}
});
test('payout assertions have their own operation, audience, receiver and 60 second lifetime',()=>{
 const secret='a'.repeat(64),now=Math.floor(Date.now()/1000),c={iss:'369-rpp',aud:RPP_PAYOUT_AUDIENCE,sub:'rpp-external-payout-v1',store_key:'369research',partner_id:randomUUID(),request_id:randomUUID(),tenant_key:'synthetic',brand_key:'synthetic',iat:now,exp:now+60,op:'status'};
 const sign=(v:unknown)=>jwt.sign(v as object,secret,{algorithm:'HS256'});
 assert.ok(verifyRppPayoutAssertion(sign(c),secret,now));
 for(const bad of [{aud:'369-wawi-rpp-credit-v1'},{op:'redeem'},{exp:now+61},{iat:now+16},{extra:'forbidden'},{partner_id:'creator-123'}])assert.equal(verifyRppPayoutAssertion(sign({...c,...bad}),secret,now),null);
 assert.equal(verifyRppPayoutAssertion(sign(c),'b'.repeat(64),now),null);
});
