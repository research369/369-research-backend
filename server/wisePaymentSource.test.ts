import assert from 'node:assert/strict';
import test from 'node:test';
import { createWisePaymentSource, euroCents, normalizeWiseOrderReference, parseWiseCreated, wiseTransferReviewReason } from './wisePaymentSource.js';
import { buildPaymentReceiptPresentation } from './emailService.js';
const at = new Date('2026-12-02T00:00:00Z');
const account = {id:1316379192,profileId:82107617,currency:'EUR',type:'Balance',isInternal:true,ownedByCustomer:true,details:{targetProfile:82107617,balanceId:146183881,balanceAccountProfileId:82107617,balanceAccountBalanceId:146183881}};
const transfer = {id:2530077679,business:82107617,status:'outgoing_payment_sent',targetAccount:1316379192,details:{reference:'369-11408'},targetCurrency:'EUR',targetValue:78,sourceCurrency:'EUR',sourceValue:78,type:'standard',created:'2026-12-01 15:44:00',sourceAccount:null};
test('complete unique reference accepts separated name suffix and rejects ambiguous or partial references',() => {
  assert.equal(normalizeWiseOrderReference('369-11408'),'369-11408');
  assert.equal(normalizeWiseOrderReference('369 11403'),'369-11403');
  for (const ref of ['369-11408 extra', ' 369-11408', '369-11408 ', '369-11408 Müller-Lüdenscheidt', '369 11408 O’Connor']) assert.equal(normalizeWiseOrderReference(ref),'369-11408',ref);
  for (const ref of ['11408','Pakko 369-11408','369--11408','369  11403','369-11408 369-11403','369-001','369\n11403','369-11408\n','369-11408x']) assert.equal(normalizeWiseOrderReference(ref),null,ref);
});
test('one known bank suffix is accepted without loosening the complete reference match', () => {
  const reference = '369-11408/MOB.356.UE.POS00012345';
  assert.equal(normalizeWiseOrderReference(reference), '369-11408');
  assert.equal(wiseTransferReviewReason({ ...transfer, details: { reference } }, account, at), null);
  for (const invalid of [
    reference + ' 369-11409',
    '369-11408/369-11409',
    '369-11408/MOB.356.UE.POS12345',
    '369-11408/MOB.356.UE.POS000123456',
    '369-11408/MOB.356.XX.POS00012345',
    '369-11408/MOBX356XUEXPOS00012345',
    'Other ' + reference,
  ]) assert.equal(normalizeWiseOrderReference(invalid), null, invalid);
});
test('integer EUR cents reject precision, negative, scientific notation and malformed money',() => {
  assert.equal(euroCents('160.15'),16015);assert.equal(euroCents(78),7800);assert.equal(euroCents('203.0'),20300);
  for (const n of ['78.001',-1,'1e2',' 78','78,00',null,Infinity,NaN,'00078']) assert.equal(euroCents(n),null);
});
test('created timestamp is strict UTC and never creditedTime',() => {
  assert.equal(parseWiseCreated('2026-12-01 15:44:00')?.toISOString(),'2026-12-01T15:44:00.000Z');
  assert.equal(parseWiseCreated('2026-12-01T15:44:00.123Z')?.toISOString(),'2026-12-01T15:44:00.123Z');
  for (const date of ['2026-02-30 15:44:00','2026-12-01','2026-12-01T15:44:00','2026-12-01T25:00:00Z']) assert.equal(parseWiseCreated(date),null);
});
test('only exact completed standard own EUR balance route admitted, generic outgoing/external/FX/internal types rejected',() => {
  assert.equal(wiseTransferReviewReason(transfer,account,at),null);
  for (const [change,reason] of [
    [{business:1},'unexpected_profile'],[{type:'charge'},'unsupported_transfer_type'],[{type:'third_party'},'unsupported_transfer_type'],[{type:'conversion'},'unsupported_transfer_type'],
    [{targetAccount:1},'unproven_own_balance'],[{sourceCurrency:'USD'},'currency_or_fx'],[{targetCurrency:'USD'},'currency_or_fx'],[{sourceValue:79},'amount_or_fx'],[{rate:0.99},'amount_or_fx'],
    [{sourceAccount:12},'unsupported_route_or_issue'],[{hasActiveIssues:true},'unsupported_route_or_issue'],[{created:'2026-12-03 00:00:00'},'invalid_or_future_created'],
    [{status:'bounced_back'},'unsupported_transfer_status'],[{status:'funds_refunded'},'unsupported_transfer_status'],[{status:'charged_back'},'unsupported_transfer_status'],[{details:{reference:'name11408'}},'invalid_full_reference'],
  ] as const) assert.equal(wiseTransferReviewReason({...transfer,...change},account,at),reason);
  for (const bad of [{...account,type:'iban'},{...account,ownedByCustomer:false},{...account,isInternal:false},{...account,profileId:1},{...account,details:{...account.details,balanceId:1}}]) assert.equal(wiseTransferReviewReason(transfer,bad,at),'unproven_own_balance');
});
test('bounded API: 10 pages total, strict scope/filters, authorization sanitized, timeout and no redirects',async () => {
  let requests = 0;
  const source = createWisePaymentSource(async () => 'synthetic-token',async (url,init) => {
    requests++;assert.ok(String(url).startsWith('https://api.wise.com/2026Q4/transfers?'));assert.equal(init?.redirect,'error');assert.ok(init?.signal);
    const offset = Number(new URL(String(url)).searchParams.get('offset'));
    return new Response(JSON.stringify(Array.from({length:100},(_,i)=>({...transfer,id:offset+i+1}))),{status:200});
  });
  await assert.rejects(source.list(new Date('2026-11-18T00:00:00Z'),at),/wise_pagination_incomplete/);assert.equal(requests,10);
  const bad = createWisePaymentSource(async () => 'synthetic-token',async()=>new Response(JSON.stringify([{...transfer,business:1}])));
  await assert.rejects(bad.list(null,at),/wise_list_inconsistent/);
  const denied = createWisePaymentSource(async () => 'private-never-echo',async()=>new Response('secret_response',{status:403}));
  await assert.rejects(denied.transfer(1),/^Error: wise_auth_denied$/);
});
test('approved DE receipt exact content; immutable cents, language, HTML escaping and no payment instructions',() => {
  const snapshot = {orderId:'369-11408',customerFirstName:'Pakko',customerEmail:'synthetic@example.test',communicationLanguage:'de',storeKey:'369research',amountCents:7800} as const;
  const receipt = buildPaymentReceiptPresentation(snapshot);
  assert.equal(receipt.subject,'Zahlung erhalten – Bestellung 369-11408');
  assert.equal(receipt.plainText,'Hallo Pakko,\n\ndeine Zahlung ist bei uns eingegangen. Vielen Dank!\n\nZahlung bestätigt\n\nBestellung: 369-11408\nErhaltener Betrag: 78,00 €\nStatus: Bezahlt\n\nWir haben deine Zahlung der Bestellung zugeordnet. Du musst nichts weiter unternehmen.\n\nSobald deine Bestellung versendet wurde, erhältst du die Versandbestätigung mit deiner Sendungsverfolgung.\n\nViele Grüße\nDein 369 Research Team');
  assert.ok(!/IBAN|überweise|bereits versendet|Lager/.test(receipt.plainText));
  assert.ok(buildPaymentReceiptPresentation({...snapshot,customerFirstName:'<img src=x onerror=alert(1)>'}).html.includes('&lt;img'));
  assert.match(buildPaymentReceiptPresentation({...snapshot,communicationLanguage:'en'}).plainText,/Amount received: 78.00 €/);
  assert.match(buildPaymentReceiptPresentation({...snapshot,communicationLanguage:'it'}).plainText,/Importo ricevuto: 78,00 €/);
  assert.equal(buildPaymentReceiptPresentation({...snapshot,storeKey:'peps4pets',externalOrderReference:'P4P-TEST'}).profile?.replyTo,'support@369research.eu');
});

test('activity feed is bounded, follows cursors and only accepts explicit completed EUR credits',async()=>{
 const credit={type:'TRANSFER',status:'COMPLETED',resource:{type:'TRANSFER',id:'900'},createdOn:'2026-12-01T20:01:02.321Z',title:'<strong>Synthetic</strong>',primaryAmount:'<positive>+ 12 EUR</positive>'};
 const source=createWisePaymentSource(async()=>'synthetic',async(url,opts)=>{
  assert.equal(opts?.redirect,'error');
  const u=new URL(String(url));assert.equal(u.pathname,'/2026Q4/profiles/82107617/activities');
  if (u.searchParams.get('nextCursor')==='a/b?') return Response.json({cursor:null,activities:[credit,{...credit,resource:{type:'TRANSFER',id:901},primaryAmount:'<positive>+ 1,270.30 EUR</positive>'}]});
  return Response.json({cursor:'a/b?',activities:[credit,{...credit,type:'BALANCE_CASHBACK'},{...credit,status:'IN_PROGRESS'},{...credit,primaryAmount:'<positive>+ 12 USD</positive>'},{...credit,primaryAmount:'1,500 EUR'}]});
 });
 const start=new Date(+at-86400000);
 assert.deepEqual((await source.activities!(start,at)).map(c=>[c.id,c.cents]),[[900,1200],[901,127030]]);
 for (const [page,error] of [
  [{activities:[credit],cursor:'loop'},/wise_activity_incomplete/],
  [{activities:[{...credit,createdOn:'2027-01-01T00:00:00Z'}]},/wise_activity_range/],
  [{activities:[credit,{...credit,primaryAmount:'<positive>+ 15 EUR</positive>'}]},/wise_activity_conflict/],
  [{activities:[{...credit,primaryAmount:'<positive>+ 12,5 EUR</positive>'}]},/wise_activity_format/]
 ] as const) {
  const bad=createWisePaymentSource(async()=>'synthetic',async()=>Response.json(page));
  await assert.rejects(bad.activities!(start,at),error);
 }
});
