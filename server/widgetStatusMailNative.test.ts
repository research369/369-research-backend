import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { getTableColumns } from 'drizzle-orm';
import { orders, orderItems } from '../drizzle/schema.js';
import { readOrderDetailRows, readOrderListRows } from './orderReadService.js';
import { readWidgetStatusMailSourceFromDb } from './widgetStatusMailSource.js';
import { ensureWidgetStatusMailSchema, createWidgetStatusMailStore } from './widgetStatusMailStore.js';
import { buildWidgetSnapshot } from './widgetStatusMailProjection.js';
import { runWidgetStatusMail, type WidgetConfig } from './widgetStatusMailRunner.js';

const socket=process.env.WIDGET_TEST_PG_SOCKET;
if (!socket || !(socket.startsWith('/home/ubuntu/369-widget-statusmail-20261217/pg/') || /^\/tmp\/widget-statusmail-[A-Za-z0-9]+\/socket$/.test(socket))) throw Error('isolated Unix socket fixture required');
const user=process.env.WIDGET_TEST_PG_USER ?? 'ubuntu';
if (!/^[A-Za-z0-9_]+$/.test(user)) throw Error('isolated fixture user required');
const admin=new pg.Pool({host:socket,database:'postgres',user,max:2});
const schema='widget_'+randomUUID().replaceAll('-','');
const pool=new pg.Pool({host:socket,database:schema,user,max:6});
const quote=(s:string)=>'"'+s.replaceAll('"','""')+'"';
async function setup(){
 await admin.query(`CREATE DATABASE ${quote(schema)}`);
 const enums=new Map<string,string[]>();
 for(const table of [orders,orderItems]) for(const c of Object.values(getTableColumns(table)) as any[]) if(c.enumValues?.length)enums.set(c.getSQLType(),c.enumValues);
 for(const [name,values] of enums) await pool.query(`CREATE TYPE ${quote(name)} AS ENUM (${values.map(v=>"'"+v.replaceAll("'","''")+"'").join(',')})`);
 for(const [name,table] of [['orders',orders],['order_items',orderItems]] as const){
  const columns=(Object.values(getTableColumns(table)) as any[]).map(c=>quote(c.name)+' '+c.getSQLType());
  await pool.query(`CREATE TABLE ${name} (${columns.join(',')})`);
 }
 await pool.query(`INSERT INTO orders(order_id,first_name,last_name,total,status,order_date,external_order_reference) VALUES('W-1','Fixture','Name',12.34,'offen','2026-12-17 10:00:00','EXT-1')`);
 await pool.query(`INSERT INTO order_items(order_id,name,quantity,price,type) VALUES('W-1','Real detail product',2,6.17,'vial')`);
}
test('native shared source, immutable retry, competition and COMMIT notifications',async()=>{
 try{
  await setup();
  const db=drizzle(pool);
  const direct=await readOrderDetailRows(db,'W-1');
  const alias=await readOrderDetailRows(db,'EXT-1');
  const source=await readWidgetStatusMailSourceFromDb(db,['versendet','storniert']);
  const detailItems=source.details[0].items as Array<{name:string;quantity:number}>;
  assert.equal(alias.order.orderId,'W-1');assert.equal(direct.items[0].name,'Real detail product');assert.equal(detailItems[0].name,direct.items[0].name);assert.equal(detailItems[0].quantity,direct.items[0].quantity);
  const list=await readOrderListRows(db);assert.deepEqual(source.orders,list);assert.equal('shippingLabelContent' in list[0],false);assert.equal('shippingLabelUrl' in list[0],false);
  await assert.rejects(readOrderDetailRows(db,'MISSING'),/Order not found/);
  await ensureWidgetStatusMailSchema(pool);
  const subscriber=await pool.connect();const events:string[]=[];subscriber.on('notification',n=>events.push(n.channel));await subscriber.query('LISTEN widget_status_mail_changed');
  const tx=await pool.connect();await tx.query('BEGIN');await tx.query("UPDATE orders SET status='bezahlt' WHERE order_id='W-1'");await new Promise(r=>setTimeout(r,50));assert.equal(events.length,0);await tx.query('ROLLBACK');await new Promise(r=>setTimeout(r,50));assert.equal(events.length,0);
  await tx.query('BEGIN');await tx.query("UPDATE orders SET status='bezahlt' WHERE order_id='W-1'");await tx.query('COMMIT');await new Promise(r=>setTimeout(r,100));assert.deepEqual(events,['widget_status_mail_changed']);tx.release();await subscriber.query('UNLISTEN *');subscriber.release();
  const config:WidgetConfig={from:'sender@example.org',to:'operator@example.org',excludedStatuses:['versendet','storniert'],configurationHash:'fixture',orderUrl:id=>`https://example.org/wawi/orders?orderId=${id}`};
  const now=new Date();const store=createWidgetStatusMailStore(pool);
  const getSnapshot=async()=>buildWidgetSnapshot({...await readWidgetStatusMailSourceFromDb(db,config.excludedStatuses),excludedStatuses:config.excludedStatuses,now,orderUrl:config.orderUrl});
  const sent:any[]=[];const first={config,store,snapshot:getSnapshot,now,transport:async(i:any)=>{sent.push(i);return{accepted:false as const};}};
  assert.equal(await runWidgetStatusMail(first),'retry');
  const reopened=createWidgetStatusMailStore(pool);assert.equal(await runWidgetStatusMail({...first,store:reopened,snapshot:async()=>{throw Error('reuse pending');},transport:async(i:any)=>{sent.push(i);return{accepted:true as const,providerId:'fixture-resend-id'};}}),'accepted');assert.deepEqual(sent[0],sent[1]);
  assert.equal(await runWidgetStatusMail({...first,store:reopened}),'unchanged');
  let release!:()=>void;const gate=new Promise<void>(r=>release=r);let sends=0;await pool.query("UPDATE orders SET status='gepackt' WHERE order_id='W-1'");
  const args={...first,transport:async()=>{sends++;await gate;return{accepted:true as const,providerId:'fixture-two'};}};
  const pending=runWidgetStatusMail(args);await new Promise(r=>setTimeout(r,100));assert.equal(await runWidgetStatusMail({...args,store:createWidgetStatusMailStore(pool)}),'busy');release();assert.equal(await pending,'accepted');assert.equal(sends,1);
  await pool.query("UPDATE orders SET status='versendet' WHERE order_id='W-1'");assert.equal(await runWidgetStatusMail({...first,transport:async(i:any)=>{assert.deepEqual(JSON.parse(i.text.split('\n')[1]).orders,[]);return{accepted:true as const,providerId:'fixture-empty'};}}),'accepted');
 }finally{await pool.end();await admin.query(`DROP DATABASE IF EXISTS ${quote(schema)}`);await admin.end();}
});
