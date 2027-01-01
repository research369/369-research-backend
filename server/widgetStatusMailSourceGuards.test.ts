import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
const hashes: Record<string,string>={"server/auth.ts": "5734839fb165fe7ca8be3084687c3fc735342891d31cda2bb302a31b5408f691", "server/trpc.ts": "daa090cb4fe4ae0b8b70c42c26570fc8e323d5a4530e35d7d9a1843e9699b0ed", "server/db.ts": "ff12f76f8fdf2ba0b99afa3f96e94a7b48813f1906cb4c30a15a1a2256d30206", "server/env.ts": "010227670c20d0ade4f519934fdc7fd790f4f8442f6fa21ee70fd74d5c402f3f", "server/emailService.ts": "04e4373e41d0c820f534670e279897f538c8cefc6b10f184f3bd08019bf15313", "server/orderStatusService.ts": "3cb5c7f0c074886c957eef213a85cd106880513f6da7a87c35aff01d773f6364", "drizzle/schema.ts": "aa7656a29d4b5ea8d67f49cac83a5b2ce33e89234eff9f5e373cc43e22b31427", "package.json": "c74609cccab97837494249984853ce47ffc33d2aee23ecee8612937b9c70ae4f", "pnpm-lock.yaml": "c82474212a8fcbc39049ef27764b9f1485415ba0401a53787d7fab1b1512636d", "server/rppCheckout.ts": "2eab0b29e5dd6b950da977ef081ca5a6c2330ced05f64c5e91db3b1505623bad", "server/rppReferralService.ts": "91b228a8303975ad4412c147dc7a6dae98a3b32688f1a15d85357af9534934de", "server/orderRouter.ts": "a122c400b491335af2137b4567eda0bf6557765ae88c9ae39b92703bf2bb661b", "server/index.ts": "b249fa387356ba0ee3cf9c06df4b3bb6a3fd9a58d01c5b157d4d168758a09c83"};
const reverses: Array<[string,Array<[string,string]>]>=[["server/orderRouter.ts", [["import { readOrderListRows, readOrderDetailRows } from './orderReadService.js';\n", ""], ["      const filteredOrders = await readOrderListRows(db, conditions);", "      const filteredOrders = conditions.length > 0\n        ? await db.select(orderListColumnsWithLabelPresence).from(orders).where(and(...conditions)).orderBy(desc(orders.orderDate))\n        : await db.select(orderListColumnsWithLabelPresence).from(orders).orderBy(desc(orders.orderDate));"], ["      const { order, items } = await readOrderDetailRows(db, input.orderId);", "      const [order] = await db.select().from(orders).where(or(\n        eq(orders.orderId, input.orderId),\n        eq(orders.externalOrderReference, input.orderId),\n      )).limit(1);\n      if (!order) throw new Error(\"Order not found\");\n\n      const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.orderId));"], ["// Zod schemas", "// Die WaWi-Liste benötigt nur die Information, ob ein Label vorliegt. Die großen\n// Base64-/Legacy-Labeldaten bleiben ausschließlich für den gezielten, geschützten Abruf.\nconst {\n  shippingLabelContent: _shippingLabelContent,\n  shippingLabelUrl: _shippingLabelUrl,\n  ...orderListColumns\n} = getTableColumns(orders);\nconst orderListColumnsWithLabelPresence = {\n  ...orderListColumns,\n  hasShippingLabel: sql<boolean>`CASE WHEN ${orders.shippingLabelUrl} IS NOT NULL THEN TRUE ELSE FALSE END`.as(\"has_shipping_label\"),\n};\n\n// Zod schemas"]]], ["server/index.ts", [["import { startWidgetStatusMailJob } from './widgetStatusMailJob.js';\n", ""], ["  // Separate opt-in status mail; missing configuration never blocks shop readiness.\n  void startWidgetStatusMailJob().catch(() => console.warn('[Widget-Statusmail] startup unavailable (disabled or unconfigured)'));\n", ""]]]];
const protectedFiles=["server/auth.ts", "server/trpc.ts", "server/db.ts", "server/env.ts", "server/emailService.ts", "server/orderStatusService.ts", "drizzle/schema.ts", "package.json", "pnpm-lock.yaml", "server/rppCheckout.ts", "server/rppReferralService.ts"];
// The admin order amendment adds an optional packing flag. Keep the read-route
// baseline and every other part of the order router covered by the same hash.
const articleField = "        articleId: z.number().int().positive().nullable().optional().transform(value => value ?? undefined),\n";
reverses.find(([file])=>file==="server/orderRouter.ts")![1].push([
  articleField + "        packAsCartridge: z.boolean().optional(),\n",
  articleField,
]);
// Partial delivery changes only the additional order projection and fulfillment guards.
reverses.find(([file])=>file==="server/orderRouter.ts")![1].push(
  ["import { assertNoPartialShipment, partialShipmentProgress } from './orderPartialShipmentState.js';\n", ""],
  ["      const partialProgress = await partialShipmentProgress(db, orderIds);\n", ""],
  ["        partialShipmentProgress: partialProgress.get(o.orderId),\n", ""],
  ["        await assertNoPartialShipment(tx, input.orderId);\n", ""],
);
// Narrow manual paid assertion is additive and must reverse out of the protected order-router baseline.
reverses.find(([file])=>file==="server/orderRouter.ts")![1].push(
  ["import { markPaidManually, markPaidManuallyPreview } from './manualPaidMarkService.js';\n", ""],
  [`  // Narrow open-to-paid assertion. Preview never writes; mutation rechecks status
  // under the canonical order lock and never opens generic updateStatus.
  markPaidManuallyPreview: adminProcedure
    .input(z.object({orderId:z.string().trim().min(1).max(32)}).strict())
    .query(({input}) => withReadOnlyDatabase(async () => {
      const db=await getDb();if(!db)throw Error('Database not available');
      return markPaidManuallyPreview(db,input.orderId);
    })),
  markPaidManually: adminProcedure
    .input(z.object({
      orderId:z.string().trim().min(1).max(32),
      reason:z.string().trim().min(5).max(500),
      requestId:z.string().uuid().transform(value => value.toLowerCase()),
    }).strict())
    .mutation(async ({input,ctx}) => {
      const db=await getDb();if(!db)throw Error('Database not available');
      return markPaidManually(db,{orderId:input.orderId,reason:input.reason,requestId:input.requestId,actor:ctx.user?.username || 'Admin'});
    }),
`, ""],
);
reverses.push(["server/orderStatusService.ts", [
  ["import { assertNoPartialShipment } from './orderPartialShipmentState.js';\n", ""],
  ["  /** Internal only. The shipment service verifies every ordered unit first. */\n  completePartialShipment?: boolean;\n", ""],
  ["  if (!input.completePartialShipment && ['offen','gepackt','versendet','storniert'].includes(input.status)) {\n    await assertNoPartialShipment(tx, input.orderId);\n  }\n", ""],
]]);
// Keep every original baseline hash. Only exact, individually unique deltas
// are reversible: the campaign feature and the already merged upstream fixes
// 991eae97 (manual attribution) / 0d342e5 (BAC presentation). No wildcard stripping.
const authorisedDeltas=JSON.parse(readFileSync(new URL('./widgetStatusMailAuthorizedDeltas.json',import.meta.url),'utf8')) as {feature:Record<string,Array<[string,string]>>;upstream:Record<string,Array<[string,string]>>};
for(const [file,changes] of Object.entries(authorisedDeltas.feature)){const entry=reverses.find(([path])=>path===file);if(entry)entry[1].unshift(...changes);else reverses.push([file,changes]);}
for(const [file,changes] of Object.entries(authorisedDeltas.upstream)){
 const entry=reverses.find(([path])=>path===file);if(entry)entry[1].push(...changes);else reverses.push([file,changes]);
}
for(const [file,changes] of reverses) test('exact approved source normalization '+file,()=>{
 let value=readFileSync(file,'utf8');
 for(const [after,before] of changes){assert.equal(value.split(after).length-1,1,'exact one approved delta '+after);value=value.replace(after,before);}
 assert.equal(hash(value),hashes[file]);
});
for(const file of protectedFiles.filter(file => !reverses.some(([normalized]) => normalized === file))) {
  test('protected original source '+file,()=>assert.equal(hash(readFileSync(file,'utf8')),hashes[file]));
}
test('authorized list/get routes retain scopedOperationsReadProcedure',()=>{
 const s=readFileSync('server/orderRouter.ts','utf8');
 assert.match(s,/list: scopedOperationsReadProcedure/);assert.match(s,/get: scopedOperationsReadProcedure/);
 assert.match(s,/const filteredOrders = await readOrderListRows\(db, conditions\)/);
 assert.match(s,/const \{ order, items \} = await readOrderDetailRows\(db, input.orderId\)/);
 const job=readFileSync('server/widgetStatusMailSource.ts','utf8');assert.match(job,/readOrderDetailRows\(db, row.orderId\)/);
 assert.doesNotMatch(job,/confirmation|sendOrder|createCaller|adminToken/);
});
