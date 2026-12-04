import test from 'node:test';
import assert from 'node:assert/strict';
import jwt from 'jsonwebtoken';
import {verifyRppCreditAssertion,RPP_CREDIT_AUDIENCE} from './rppCreditRouter.js';
test('RPP credit assertions are short-lived, operation-bound and reject untrusted identities or money',()=>{
 const secret='b'.repeat(64),now=Math.floor(Date.now()/1000),claims={iss:'369-rpp',aud:RPP_CREDIT_AUDIENCE,sub:'rpp-credit-v1',store_key:'369research',partner_id:'11111111-1111-4111-8111-111111111111',iat:now,exp:now+60,op:'apply',request_id:'22222222-2222-4222-8222-222222222222',customer_id:'42',order_id:'synthetic-order',amount_cents:3000,order_revision:'a'.repeat(64)};
 const verify=(c:any)=>verifyRppCreditAssertion(jwt.sign(c,secret,{algorithm:'HS256'}),secret,now);
 assert.deepEqual(verify(claims),claims);
 for(const change of [{aud:'369-wawi-rpp-read'},{sub:'rpp-order-sync-v1'},{op:'status'},{amount_cents:0},{amount_cents:0.1},{amount_cents:-1},{customer_id:'042'},{store_key:'other'},{exp:now+61},{iat:now+20,exp:now+60},{extra:'browser-customer'}])assert.equal(verify({...claims,...change}),null);
 const quote={iss:claims.iss,aud:claims.aud,sub:claims.sub,store_key:claims.store_key,partner_id:claims.partner_id,iat:now,exp:now+60,op:'quote',email:'synthetic@example.invalid',email_verified_at:now-1,order_id:'synthetic-order'};
 assert.ok(verify(quote));assert.equal(verify({...quote,email_verified_at:now+1}),null);
});
