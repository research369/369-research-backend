import { createHash } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { orders, orderItems } from '../drizzle/schema.js';
import { lockOrder, assertOrderFinanciallyEditable, recordOrderAction } from './orderStockReturnService.js';
import { editMoneyCents, editBreakdownShape, editItemShape, validateEditAmounts, matchEditItems } from './orderEditValidation.js';
import { orderEditDerivedTerms, preserveBookedOrderDiscounts } from './orderEditPartnerTerms.js';
import { editOrderStock } from './orderEditStock.js';
import { resultRows } from './priorityOrderIntegrity.js';
import { packSourceFingerprint } from './packLineIdentity.js';
import type { PackBindingUpdate } from './orderStockReduction.js';
import { releaseBookedOrderBatches } from './orderBatchReturns.js';
import type { OrderStockShortage } from './stockMovementService.js';
import { preserveCartridgeEditScans, resolveOrderCartridgeEdit } from './orderEditCartridge.js';
import { assertNoPartialShipment } from './orderPartialShipmentState.js';

export type OrderEditInput = {
  orderId: string;
  items: {id?:number;name:string;dosage?:string;variant?:string;price:number;quantity:number;type:string;articleId?:number;packAsCartridge?:boolean}[];
  subtotal:number;discount:number;shipping:number;total:number;discountCode?:string|null;
  discountBreakdown?: {source:string;label:string;amount:number;percentage?:number;code?:string}[];
};
const amounts = (o:any) => Object.fromEntries(['subtotal','discount','shipping','total'].map(key=>[key,(editMoneyCents(o[key])/100).toFixed(2)]));
/** Internal trusted service. Public access stays on adminProcedure; no role impersonation.
 * The caller must authenticate/authorize before invocation. All order/stock/audit
 * writes share one transaction, including a controlled owner-authorized maintenance call.
 */
export async function updateOrderAtomically(db:any, input:OrderEditInput, actor:string, adminAmendment = false) {
  if (!actor?.trim()) throw Error('ORDER_EDIT_ACTOR_REQUIRED');
  if (!adminAmendment && input.items.some(item => item.packAsCartridge !== undefined)) throw Error('ORDER_PACK_CARTRIDGE_ADMIN_REQUIRED');
  return db.transaction(async(tx:any)=>{
    const order=await lockOrder(tx,input.orderId);
    validateEditAmounts(input);
    const oldItems:any[]=await tx.select().from(orderItems).where(eq(orderItems.orderId,input.orderId));
    if (adminAmendment) {
      input = { ...input, items: input.items.map(item => {
        const old = oldItems.find(row => row.id === item.id);
        return old?.articleId && !item.articleId && old.name === 'Peptidpen mit Case dazu' && item.name === old.name &&
          item.type === old.type && (item.variant || null) === old.variant && (item.dosage || null) === old.dosage
          ? { ...item, articleId: old.articleId } : { ...item };
      }) };
    }
    const itemMatch=matchEditItems(input.items,oldItems);
    const formChanged = input.items.some((item, index) => item.packAsCartridge !== undefined
      && item.packAsCartridge !== (itemMatch.matches[index]?.isPlugPlay === true));
    const itemsUnchanged = itemMatch.unchanged && !formChanged;
    const sameAmounts=['subtotal','discount','shipping','total'].every(key=>editMoneyCents(order[key])===editMoneyCents((input as any)[key]));
    const sameCode=(order.discountCode||null)===(input.discountCode||null);
    const sameBreakdown=input.discountBreakdown===undefined || editBreakdownShape(order.discountBreakdown)===editBreakdownShape(input.discountBreakdown);
    if (sameAmounts && sameCode && sameBreakdown && itemsUnchanged) return {success:true,unchanged:true};
    await assertNoPartialShipment(tx, input.orderId);
    const preserveFinancialRecords = await assertOrderFinanciallyEditable(tx,order,adminAmendment);
    if (preserveFinancialRecords) {
      input.discountBreakdown = preserveBookedOrderDiscounts(order,input);
      if (sameAmounts && sameCode && itemsUnchanged && editBreakdownShape(order.discountBreakdown) === editBreakdownShape(input.discountBreakdown)) {
        return {success:true,unchanged:true};
      }
    }
    const cartridgeEdits: Awaited<ReturnType<typeof resolveOrderCartridgeEdit>>[] = [];
    for (const [index, item] of input.items.entries()) {
      cartridgeEdits.push(await resolveOrderCartridgeEdit(tx, item, itemMatch.matches[index]));
    }
    const derivedTerms = preserveFinancialRecords ? {} : await orderEditDerivedTerms(tx,order,input);
    // Existing issued invoices remain immutable original artifacts; no rewrite,
    // reissue or send. Audit binds their exact contents to this amendment.
    const invoices=resultRows(await tx.execute(sql`SELECT id,invoice_number,order_number,total_gross,html FROM invoices WHERE order_number=${order.orderId} OR order_number=${order.externalOrderReference ?? null} ORDER BY id FOR UPDATE`));
    const priorEdits=resultRows(await tx.execute(sql`SELECT reason FROM priority_order_actions WHERE order_id=${order.orderId} AND action LIKE 'edit:%' ORDER BY created_at,action`));
    const firstPaidEdit=priorEdits.map(r=>JSON.parse(r.reason)).find(e=>e.kind==='order_terms_edit' && e.paymentMarkers?.paidAt);
    const originalPaidOrderTotalSnapshot=order.paidAt ? firstPaidEdit?.originalPaidOrderTotalSnapshot ?? firstPaidEdit?.before.total ?? amounts(order).total : null;
    const bindingUpdates: PackBindingUpdate[] = [];
    const stockShortages: OrderStockShortage[] = [];
    const stockUnits=await editOrderStock(tx,order,input.items,oldItems,itemMatch.matches,actor,bindingUpdates,
      adminAmendment ? { orderShortages: stockShortages } : {});
    await tx.update(orders).set({
      ...amounts(input),discountCode:input.discountCode||null,
      ...(input.discountBreakdown!==undefined ? {discountBreakdown:input.discountBreakdown.map(entry=>({...entry,amount:editMoneyCents(entry.amount)/100}))} : {}),
      ...derivedTerms,updatedAt:new Date(),
    }).where(eq(orders.orderId,input.orderId));
    const retained=new Set(itemMatch.matches.filter(Boolean).map(old=>old.id));
    const removed=oldItems.filter(old=>!retained.has(old.id));
    if (removed.length) await tx.delete(orderItems).where(and(eq(orderItems.orderId,input.orderId),inArray(orderItems.id,removed.map(old=>old.id))));
    for(const [index,item] of input.items.entries()){
      const matched=itemMatch.matches[index];
      const cartridgeEdit = cartridgeEdits[index];
      if (matched && !cartridgeEdit && editItemShape(matched)===editItemShape(item)) continue; // unchanged legacy rows: not even UPDATE
      const values={name:item.name,dosage:item.dosage||null,variant:item.variant||null,type:item.type,price:(editMoneyCents(item.price)/100).toFixed(2),quantity:item.quantity,articleId:item.articleId||null};
      if (matched) {
        await tx.update(orderItems).set({ ...values, ...(cartridgeEdit ? { isPlugPlay: cartridgeEdit.enabled } : {}) })
          .where(and(eq(orderItems.orderId,input.orderId),eq(orderItems.id,matched.id)));
        if (cartridgeEdit?.unchangedVial) await preserveCartridgeEditScans(tx, matched, cartridgeEdit.unchangedVial);
      } else {
        await tx.insert(orderItems).values({orderId:input.orderId,...values,isNasalSpray:false,isNasalDiySet:false,isPlugPlay:cartridgeEdit?.enabled ?? false});
      }
    }
    for (const binding of bindingUpdates) {
      await tx.execute(sql`
        INSERT INTO pack_line_articles(item_id,article_id,units,source_hash)
        SELECT i.id,${binding.articleId},${binding.units},${sql.raw(packSourceFingerprint)}
        FROM order_items i WHERE i.id=${binding.itemId} AND i.order_id=${order.orderId}
        ON CONFLICT(item_id,article_id) DO UPDATE SET units=excluded.units,source_hash=excluded.source_hash
      `);
    }
    const affectedPackItems = [
      ...removed.map(item => item.id),
      ...itemMatch.matches.flatMap((item,index) => item && editItemShape(item,false)!==editItemShape(input.items[index],false) ? [item.id] : []),
    ];
    const clearedScans = affectedPackItems.length ? resultRows(await tx.execute(sql`
      DELETE FROM pack_unit_scans WHERE order_id=${order.orderId} AND split_part(line_key,'/',1)='i'
      AND split_part(line_key,'/',2) IN (${sql.join(affectedPackItems.map(id => sql`${String(id)}`),sql`,`)})
      RETURNING request_id
    `)).length : 0;
    const returnedBatchUnits = await releaseBookedOrderBatches(tx,order.orderId,affectedPackItems);
    // A terms amendment is NOT a receipt/refund. Preserve original payment markers
    // and the prior amount in durable evidence; never claim the delta was paid.
    const evidence={version:1,kind:'order_terms_edit',before:amounts(order),after:amounts(input),
      paymentMarkers:{status:order.status,paidAt:order.paidAt,bunqPaymentId:order.bunqPaymentId,bunqMatchedAt:order.bunqMatchedAt},
      totalDeltaCents:editMoneyCents(input.total)-editMoneyCents(order.total),paymentOrRefundInitiated:false,
      preservedFinancialRecords: preserveFinancialRecords,
      stockShortages,
      originalPaidOrderTotalSnapshot,
      clearedPackScans:clearedScans,
      returnedBatchUnits,
      unconfirmedTermsDeltaCents:originalPaidOrderTotalSnapshot===null ? null : editMoneyCents(input.total)-editMoneyCents(originalPaidOrderTotalSnapshot),
      originalInvoices:invoices.map(i=>({id:i.id,invoiceNumber:i.invoice_number,orderNumber:i.order_number,totalGross:i.total_gross,htmlSha256:createHash('sha256').update(i.html).digest('hex')})),
      beforeItems:oldItems.map(i=>({id:i.id,shape:{...JSON.parse(editItemShape(i)),isPlugPlay:i.isPlugPlay===true}})),
      afterItems:input.items.map((i,index)=>({id:itemMatch.matches[index]?.id ?? null,shape:{
        ...JSON.parse(editItemShape(i)),isPlugPlay:cartridgeEdits[index]?.enabled ?? (itemMatch.matches[index]?.isPlugPlay===true),
      }})),
      beforeDiscountCode:order.discountCode||null,afterDiscountCode:input.discountCode||null,
      beforeDerivedTerms:{partnerCommission:order.partnerCommission,partnerCommissionBaseSnapshot:order.partnerCommissionBaseSnapshot},afterDerivedTerms:derivedTerms,
      beforeDiscountBreakdown:order.discountBreakdown||[],afterDiscountBreakdown:input.discountBreakdown??order.discountBreakdown??[]};
    const key=createHash('sha256').update(JSON.stringify({updatedAt:order.updatedAt,evidence})).digest('hex').slice(0,27);
    await recordOrderAction(tx,input.orderId,`edit:${key}`,JSON.stringify(evidence),actor,stockUnits);
    return {success:true,unchanged:false, ...(stockShortages.length ? { stockShortages } : {})};
  });
}
