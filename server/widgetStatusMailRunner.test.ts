import test from 'node:test';
import assert from 'node:assert/strict';
import { runWidgetStatusMail as actualRun, widgetConfig, type WidgetConfig } from './widgetStatusMailRunner.js';
import { WIDGET_SUBJECT, type WidgetStore, type WidgetState, type WidgetPending, type WidgetSnapshot } from './widgetStatusMailContract.js';
import { startWidgetStatusMailJob } from './widgetStatusMailJob.js';

const runWidgetStatusMail = (input: Parameters<typeof actualRun>[0]) => actualRun({ ...input, clock: input.clock ?? (() => input.now) });
const now = new Date('2026-12-17T05:00:00Z');
const config: WidgetConfig = { from: 'sender@example.org', to: 'operator@example.org', excludedStatuses: ['versendet','storniert'], configurationHash: 'fixture', orderUrl: id => `https://example.org/wawi/orders?orderId=${encodeURIComponent(id)}` };
const snapshot = (fingerprint = 'A'): WidgetSnapshot => ({ fingerprint, payload: { generatedAt: '2026-12-17T06:00:00+01:00', currency: 'EUR', totalOpenValue: 0, orders: [] } });
function memory() {
  const state: WidgetState = { fingerprint: null, lastDailyDay: null, pending: null };
  let held = false, stages = 0, acks = 0, failAck = false;
  const store: WidgetStore = { async withLease(work) {
    if (held) return { acquired: false }; held = true;
    try { return { acquired: true, value: await work({
      async readState() { return structuredClone(state); },
      async stage(input) { stages++; if (state.pending) throw Error('duplicate_pending'); state.pending = { ...input, id: `fixture-${stages}`, createdAt: now.toISOString() }; return structuredClone(state.pending); },
      async acknowledge(id) { if (failAck) throw Error('ack_failure'); assert.equal(state.pending?.id,id); state.fingerprint = state.pending!.fingerprint; if (state.pending!.dailyDay) state.lastDailyDay = state.pending!.dailyDay; state.pending = null; acks++; },
    }) }; } finally { held = false; }
  } };
  return { state, store, counts: () => ({stages,acks}), failAck: () => { failAck = true; }, repairAck: () => { failAck = false; } };
}
const accepted = async () => ({ accepted: true as const, providerId: 'fixture-provider' });

test('disabled startup has no provider or DB action', async () => {
  const old = process.env.WIDGET_STATUS_MAIL_ENABLED; process.env.WIDGET_STATUS_MAIL_ENABLED = 'false';
  try { assert.equal(widgetConfig(),null); assert.equal(await startWidgetStatusMailJob(),null); }
  finally { if (old===undefined) delete process.env.WIDGET_STATUS_MAIL_ENABLED; else process.env.WIDGET_STATUS_MAIL_ENABLED=old; }
});
test('missing destination/sender fails before any activation', () => assert.throws(() => widgetConfig({WIDGET_STATUS_MAIL_ENABLED:'true'})));
test('status definition cannot be guessed', () => assert.throws(() => widgetConfig({WIDGET_STATUS_MAIL_ENABLED:'true',WIDGET_STATUS_MAIL_FROM:config.from,WIDGET_STATUS_MAIL_TO:config.to,WIDGET_STATUS_MAIL_SENDER_VERIFIED:'true'}),/STATUS_DEFINITION/));
test('detail route cannot be invented', () => assert.throws(() => widgetConfig({WIDGET_STATUS_MAIL_ENABLED:'true',WIDGET_STATUS_MAIL_FROM:config.from,WIDGET_STATUS_MAIL_TO:config.to,WIDGET_STATUS_MAIL_SENDER_VERIFIED:'true',WIDGET_STATUS_MAIL_EXCLUDED_STATUSES:'versendet,storniert'}),/DETAIL_ROUTE/));
for (const raw of ['versendet', 'storniert', 'offen']) test('mandatory sent/cancelled exclusion cannot be omitted: '+raw, () => assert.throws(() => widgetConfig({WIDGET_STATUS_MAIL_ENABLED:'true',WIDGET_STATUS_MAIL_FROM:config.from,WIDGET_STATUS_MAIL_TO:config.to,WIDGET_STATUS_MAIL_SENDER_VERIFIED:'true',WIDGET_STATUS_MAIL_EXCLUDED_STATUSES:raw}), /STATUS_DEFINITION/));
test('confirmed closed statuses and existing verified sender configure without a new provider', () => {
 const c = widgetConfig({WIDGET_STATUS_MAIL_ENABLED:'true',WIDGET_STATUS_MAIL_FROM:'noreply@coreversand.de',WIDGET_STATUS_MAIL_TO:config.to,WIDGET_STATUS_MAIL_SENDER_VERIFIED:'true',WIDGET_STATUS_MAIL_EXCLUDED_STATUSES:'versendet,zugestellt,abgeholt,storniert',WIDGET_STATUS_MAIL_WAWI_ORIGIN:'https://example.org',WIDGET_STATUS_MAIL_ORDER_URL_TEMPLATE:'https://example.org/wawi/orders?orderId={orderId}',WIDGET_STATUS_MAIL_ROUTE_SOURCE_SHA:'a'.repeat(40)})!;
 assert.equal(c.from,'noreply@coreversand.de'); assert.deepEqual(c.excludedStatuses,['versendet','zugestellt','abgeholt','storniert']);
 assert.deepEqual((['offen','bezahlt','gepackt','versendet','zugestellt','abgeholt','storniert'] as const).filter(s=>!c.excludedStatuses.includes(s)),['offen','bezahlt','gepackt']);
 assert.equal(c.orderUrl('369-12345'),'https://example.org/wawi/orders?orderId=369-12345');
});
test('initial empty snapshot creates exactly one accepted mail', async () => {
 const m=memory(); let sends=0; const args={config,store:m.store,snapshot:async()=>snapshot(),now,transport:async(input:any)=>{sends++;assert.equal(input.subject,WIDGET_SUBJECT);assert.equal(input.text,'===WIDGET-JSON===\n'+JSON.stringify(snapshot().payload)+'\n===END===');return accepted();}};
 assert.equal(await runWidgetStatusMail(args),'accepted'); assert.equal(await runWidgetStatusMail(args),'unchanged');assert.equal(sends,1);assert.deepEqual(m.counts(),{stages:1,acks:1});
});
test('daily and change are coalesced into one mail', async()=>{const m=memory();m.state.fingerprint='old';let sends=0;assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>{sends++;return accepted();}}),'accepted');assert.equal(m.state.lastDailyDay,'2026-12-17');assert.equal(sends,1);});
test('next Berlin day generates mail despite unchanged fingerprint',async()=>{const m=memory();m.state.fingerprint='A';m.state.lastDailyDay='2026-12-16';assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:accepted}),'accepted');});
test('same day timestamp alone sends nothing',async()=>{const m=memory();m.state.fingerprint='A';m.state.lastDailyDay='2026-12-17';let sends=0;assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>{sends++;return accepted();}}),'unchanged');assert.equal(sends,0);});
test('failed/unknown send retains exact durable body and key across restart',async()=>{const m=memory();const attempts:any[]=[];const args={config,store:m.store,snapshot:async()=>snapshot(),now,transport:async(x:any)=>{attempts.push(x);return{accepted:false as const};}};assert.equal(await runWidgetStatusMail(args),'retry');assert.equal(m.counts().acks,0);assert.equal(await runWidgetStatusMail({...args,snapshot:async()=>{throw Error('must use persisted pending');},transport:async(x:any)=>{attempts.push(x);return accepted();}}),'accepted');assert.deepEqual(attempts[0],attempts[1]);assert.equal(m.counts().stages,1);});
test('transport exception never acknowledges',async()=>{const m=memory();assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>{throw Error('unknown');}}),'retry');assert.equal(m.counts().acks,0);assert.ok(m.state.pending);});
test('detail failure cannot stage or send a partial mail',async()=>{const m=memory();let sends=0;await assert.rejects(runWidgetStatusMail({config,store:m.store,snapshot:async()=>{throw Error('detail_failed');},now,transport:async()=>{sends++;return accepted();}}),/detail_failed/);assert.equal(sends,0);assert.equal(m.counts().stages,0);});
test('accepted transport but failed ack safely repeats same key',async()=>{const m=memory();m.failAck();const attempts:any[]=[];const args={config,store:m.store,snapshot:async()=>snapshot(),now,transport:async(x:any)=>{attempts.push(x);return accepted();}};await assert.rejects(runWidgetStatusMail(args),/ack_failure/);m.repairAck();assert.equal(await runWidgetStatusMail(args),'accepted');assert.deepEqual(attempts[0],attempts[1]);});
test('concurrent runners cannot duplicate send',async()=>{const m=memory();let release!:()=>void;const wait=new Promise<void>(r=>release=r);let sends=0;const args={config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>{sends++;await wait;return accepted();}};const first=runWidgetStatusMail(args);await new Promise(r=>setImmediate(r));assert.equal(await runWidgetStatusMail(args),'busy');release();assert.equal(await first,'accepted');assert.equal(sends,1);});
test('changed recipient configuration blocks old pending body',async()=>{const m=memory();await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>({accepted:false})});let sends=0;assert.equal(await runWidgetStatusMail({config:{...config,configurationHash:'other'},store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>{sends++;return accepted();}}),'blocked');assert.equal(sends,0);});
test('expired 24h provider window cannot cause blind resend',async()=>{const m=memory();await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>({accepted:false})});let sends=0;assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now:new Date('2026-12-18T05:00:00Z'),transport:async()=>{sends++;return accepted();}}),'blocked');assert.equal(sends,0);});
test('blank provider ID never counts as acceptance',async()=>{const m=memory();assert.equal(await runWidgetStatusMail({config,store:m.store,snapshot:async()=>snapshot(),now,transport:async()=>({accepted:true,providerId:' '})}),'retry');assert.equal(m.counts().acks,0);});

test('slow initial projection uses fresh transport clock, not kick start', async () => {
  const m = memory(); let sends = 0;
  const kick = new Date(now.getTime() - 120_000);
  assert.equal(await runWidgetStatusMail({ config, store: m.store, now: kick,
    clock: () => now, snapshot: async () => snapshot(),
    transport: async () => { sends++; return accepted(); } }), 'accepted');
  assert.equal(sends, 1); assert.equal(m.state.lastDailyDay, '2026-12-17');
});

test('long lease wait checks pending age again immediately before retry', async () => {
  const m = memory();
  assert.equal(await runWidgetStatusMail({ config, store: m.store, now,
    snapshot: async () => snapshot(), transport: async () => ({ accepted: false }) }), 'retry');
  let sends = 0;
  assert.equal(await runWidgetStatusMail({ config, store: m.store, now,
    clock: () => new Date(now.getTime() + 23 * 60 * 60 * 1000),
    snapshot: async () => { throw Error('must reuse pending'); },
    transport: async () => { sends++; return accepted(); } }), 'blocked');
  assert.equal(sends, 0); assert.notEqual(m.state.pending, null);
});

test('projection crossing Berlin six coalesces daily and change into one send', async () => {
  const m = memory(); let fresh = new Date(now.getTime() - 60_000);
  assert.equal(await runWidgetStatusMail({ config, store: m.store, now: fresh,
    clock: () => fresh, snapshot: async () => { fresh = now; return snapshot(); },
    transport: accepted }), 'accepted');
  assert.equal(m.state.lastDailyDay, '2026-12-17');
  assert.equal(await runWidgetStatusMail({ config, store: m.store, now,
    snapshot: async () => snapshot(), transport: accepted }), 'unchanged');
  assert.deepEqual(m.counts(), { stages: 1, acks: 1 });
});
