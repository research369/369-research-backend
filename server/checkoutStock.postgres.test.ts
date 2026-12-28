import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { isolatedOperationsDatabase } from './operationsTestDatabase.js';
import { getPool, closeDb } from './db.js';
import { orderRouter } from './orderRouter.js';
import { ensurePartnerFinancialSchema } from './partnerFinancialSchema.js';
import { bookPaidPartnerCommission } from './partnerCreditService.js';
const enabled = process.env.OPS_ISOLATED_REHEARSAL === 'true';
test('actual canonical checkout: alias, 2x20 stock, original identity/price, replay, rejection without inventory/order writes', { skip: !enabled }, async () => {
  assert.equal(process.env.DATABASE_URL, isolatedOperationsDatabase());
  const pool = await getPool(); assert(pool);
  await pool.query(readFileSync(new URL('../drizzle/migrations/priority_0032_order_integrity.sql', import.meta.url), 'utf8'));
  await pool.query("CREATE SEQUENCE test_customer_seq START 1210; CREATE FUNCTION next_customer_number() RETURNS text LANGUAGE sql AS $$ SELECT nextval('test_customer_seq')::text $$; CREATE SEQUENCE test_order_seq; CREATE FUNCTION next_order_id() RETURNS text LANGUAGE sql AS $$ SELECT 'TEST-' || nextval('test_order_seq')::text $$;");
  await pool.query("CREATE TABLE substitution_config(id integer PRIMARY KEY, enabled boolean, updated_at timestamp); INSERT INTO substitution_config VALUES(1,true,now());");
  await pool.query("INSERT INTO shop_settings(key,value) VALUES('address_validation_enabled','false'),('global_automatic_discount','{\"enabled\":false}')");
  for (const [id, sku, name, stock, family, price, category] of [
    [161,'TIRZEPATIDE-40mg','Tirzepatide (40mg)',0,'tirzepatide',150,'Peptide'],
    [51,'TIRZEPATIDE-20mg','Tirzepatide',19,'tirzepatide',90,'Peptide'],
    [23,'MOTS-C-10mg','MOTS-c (10mg)',45,'mots-c',29,'Peptide'],
    [171,'BAC-WASSER-3ML','BAC Wasser 3ml',308,'bac-wasser-3ml',3,'Zubehör'],
  ] as const) await pool.query('INSERT INTO articles(id,sku,name,stock,shop_product_id,selling_price,category,is_active,shop_visible) VALUES($1,$2,$3,$4,$5,$6,$7,1,1)',[id,sku,name,stock,family,price,category]);
  const caller = orderRouter.createCaller({ req: { headers: {} }, res: {}, user: null } as any);
  const input = {
    checkoutIdempotencyKey:'1'.repeat(64), orderSource:'shop' as const,
    customer:{firstName:'Synthetic',lastName:'Fixture',email:'fixture@example.invalid',phone:'+491234567891',street:'Teststrasse',houseNumber:'1',zip:'10115',city:'Berlin',country:'DE'},
    items:[{shopProductId:'tirzepatide',name:'Tirzepatide',dosage:'40 mg',variant:'40 mg',quantity:1,price:150,type:'peptide'}, {shopProductId:'mots-c',name:'MOTS-c',dosage:'10 mg',variant:'10 mg',quantity:1,price:29,type:'peptide'}],
    subtotal:179,discount:0,discountCode:null,shippingCountry:'de',shipping:8,total:187,paymentMethod:'SEPA' as const,date:'2026-12-01',sendOrderConfirmation:false,
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { throw Error('External requests forbidden in isolated checkout test'); };
  const snapshot = async () => (await pool.query('SELECT (SELECT count(*) FROM orders) AS orders,(SELECT count(*) FROM stock_history) AS movements,(SELECT stock FROM articles WHERE id=51) AS stock')).rows[0];
  try {
    const first:any = await caller.create(input);
    const written = await snapshot();
    assert.equal(Number(written.orders),1); assert.equal(Number(written.stock),17);
    const movements=(await pool.query('SELECT article_id,quantity_change FROM stock_history ORDER BY article_id')).rows;
    assert.deepEqual(movements.map(r=>[r.article_id,r.quantity_change]),[[23,-1],[51,-2]]);
    const rows=(await pool.query('SELECT name,dosage,price,quantity FROM order_items ORDER BY id')).rows;
    assert.equal(rows[0].name,'Tirzepatide'); assert.equal(rows[0].dosage,'40 mg'); assert.equal(Number(rows[0].price),150); assert.equal(rows[0].quantity,1);
    assert.match((await pool.query('SELECT internal_note FROM orders')).rows[0].internal_note,/Smart Substitution/);
    assert.equal((await pool.query('SELECT stock FROM articles WHERE id=161')).rows[0].stock,0);
    assert.equal((await pool.query('SELECT stock FROM articles WHERE id=171')).rows[0].stock,308);
    const replay:any=await caller.create(input); assert.equal(replay.orderId,first.orderId); assert.deepEqual(await snapshot(),written);
    for (const dosage of ['400 mg','40 mcg']) await assert.rejects(caller.create({...input,checkoutIdempotencyKey:(dosage === '400 mg' ? '2' : '3').repeat(64),items:[{...input.items[0],dosage}]}));
    await assert.rejects(caller.create({...input,checkoutIdempotencyKey:'4'.repeat(64),items:[{...input.items[0],quantity:10}]}));
    assert.deepEqual(await snapshot(),written);

    // A visible master can itself hold stock, with neither a strength suffix nor a descriptive SKU.
    const variants = [
      {inventoryArticleId:149, sku:'23AB5CD', dosage:'5 mg', price:50, isActive:true},
      {inventoryArticleId:35, sku:'23AB10CD', dosage:'10 mg', price:70, isActive:true},
    ];
    await pool.query(`INSERT INTO articles(id,sku,name,stock,shop_product_id,selling_price,category,is_active,shop_visible,variants)
      VALUES (35,'23AB10CD','3G-TRIPLE G / R3ta',159,'3g-triple-g',70,'Vials',1,1,$1),
             (149,'23AB5CD','3G-TRIPLE G / R3ta (5 mg)',18,'3g-triple-g',50,'Vials',1,0,NULL)`, [JSON.stringify(variants)]);
    const neutral = {
      ...input, checkoutIdempotencyKey:'5'.repeat(64), subtotal:70, total:78,
      items:[{shopProductId:'3g-triple-g', name:'3G-TRIPLE G / R3ta (10 mg)', dosage:'10 mg', variant:'10 mg', quantity:1, price:70, type:'peptide'}],
    };
    const accepted = await caller.create(neutral);
    assert.equal((await caller.create(neutral)).orderId, accepted.orderId);
    assert.deepEqual((await pool.query('SELECT id,stock FROM articles WHERE id IN (35,149) ORDER BY id')).rows,
      [{id:35, stock:158}, {id:149, stock:18}]);
    assert.deepEqual((await pool.query('SELECT article_id,quantity_change FROM stock_history WHERE article_id IN (35,149)')).rows,
      [{article_id:35, quantity_change:-1}]);
    assert.equal(Number((await snapshot()).orders),2);

    // A stored CRM attribution code is not an email requirement for manual sales.
    await ensurePartnerFinancialSchema(pool);
    await pool.query("INSERT INTO partner_programs(key,label,customer_discount_policy,commission_policy,settlement_method,allow_self_order_credit,active) VALUES('partner','Synthetic first-use','first_paid_code_use','first_paid_code_order','shop_credit',true,true) ON CONFLICT(key) DO UPDATE SET active=true");
    await pool.query("INSERT INTO partners(id,name,email,code,partner_number,program_key,credit_balance) VALUES(9,'Synthetic owner','owner@example.invalid','TEST','OWN9','partner',100)");
    await pool.query("INSERT INTO partner_codes(partner_id,display_code,code_normalized,customer_discount_percent,commission_percent) VALUES(9,'TEST','TEST',10,10)");
    const manual = {
      ...neutral, orderSource:'wawi_manual' as const, checkoutIdempotencyKey:'6'.repeat(64),
      customer:{...neutral.customer,email:'',phone:''}, partnerCode:'TEST',
      items:[{...neutral.items[0],quantity:2}], subtotal:140,discount:0,shipping:0,
      shippingCountry:'Abholung',total:140,paymentMethod:'Bar' as const,
    };
    const admin = orderRouter.createCaller({req:{headers:{}},res:{},user:{id:1,role:'admin',username:'synthetic-admin'}} as any);
    const packing = orderRouter.createCaller({req:{headers:{}},res:{},user:{id:2,role:'packing',username:'synthetic-packing'}} as any);
    const beforeManual = await snapshot();
    await assert.rejects(caller.create({...manual,orderSource:'shop',checkoutIdempotencyKey:'7'.repeat(64)}),/PARTNER_ERSTNUTZUNG_KONTAKT_ERFORDERLICH/);
    await assert.rejects(caller.create(manual),/WAWI_ANMELDUNG_ERFORDERLICH/);
    assert.deepEqual(await snapshot(),beforeManual);
    const sale = await admin.create(manual);
    assert.equal((await admin.create(manual)).orderId,sale.orderId);
    const stored = (await pool.query('SELECT total,discount,shipping,email,partner_code,partner_source_id FROM orders WHERE order_id=$1',[sale.orderId])).rows[0];
    assert.deepEqual(stored,{total:'140.00',discount:'0.00',shipping:'0.00',email:'',partner_code:'TEST',partner_source_id:9});
    assert.equal((await pool.query('SELECT stock FROM articles WHERE id=35')).rows[0].stock,156);
    assert.equal(Number((await snapshot()).orders),3);
    await pool.query("UPDATE orders SET status='versendet',paid_at=now(),shipped_at=now() WHERE order_id=$1",[sale.orderId]);
    assert.equal((await bookPaidPartnerCommission(sale.orderId)).reason,'customer_required');
    assert.equal((await pool.query('SELECT credit_balance FROM partners WHERE id=9')).rows[0].credit_balance,'100.00');
    assert.equal((await pool.query('SELECT count(*)::int count FROM partner_transactions')).rows[0].count,0);
    const packingSale = await packing.create({...manual,checkoutIdempotencyKey:'8'.repeat(64),customer:{...manual.customer,email:null}});
    assert.ok(packingSale.orderId);
    assert.equal(Number((await snapshot()).orders),4);
  } finally { globalThis.fetch=originalFetch; await closeDb(); }
});
