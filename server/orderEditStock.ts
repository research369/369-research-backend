import { and, eq, inArray, sql } from 'drizzle-orm';
import { articles, stockHistory } from '../drizzle/schema.js';
import { resultRows } from './priorityOrderIntegrity.js';
import { applyStockMovement, type AdminOrderStockOptions } from './stockMovementService.js';
import { isUnbookedPlainAccessory, returnOrderStock } from './orderStockReturnService.js';
import { reduceOrderStock, type PackBindingUpdate } from './orderStockReduction.js';
import { isStoredFreeBacWater } from './freeBacWaterService.js';
import { packSourceFingerprint } from './packLineIdentity.js';

const identity = (i: any) => JSON.stringify({ name:i.name, dosage:i.dosage || '', variant:i.variant || '', type:i.type });
const shape = (items: any[]) => JSON.stringify(items.map(i => ({ identity:identity(i), quantity:i.quantity, articleId:i.articleId || null })).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b))));

/** Caller owns the order lock. Unchanged legacy/DIY rows never need reconstruction. */
export async function editOrderStock(tx: any, order: any, inputItems: any[], oldItems: any[], matches: any[], actor: string, bindingUpdates: PackBindingUpdate[], stockOptions: AdminOrderStockOptions = {}) {
  if (shape(oldItems) === shape(inputItems) && inputItems.every((item,index)=>matches[index] && identity(item)===identity(matches[index]) && (item.articleId||null)===(matches[index].articleId||null))) return 0;
  const history = await tx.select().from(stockHistory).where(eq(stockHistory.orderId,order.orderId));
  const returns = resultRows(await tx.execute(sql`SELECT original_movement_id,return_movement_id FROM priority_stock_returns WHERE order_id=${order.orderId}`));
  const reversed = new Set(returns.map(r=>r.original_movement_id));
  const returnIds = new Set(returns.map(r=>r.return_movement_id));
  const unresolved = history.filter((h:any)=>!reversed.has(h.id) && !returnIds.has(h.id));
  const sales = unresolved.filter((h:any)=>h.changeType==='verkauf' && h.quantityChange<0);
  if (unresolved.some((h:any)=>h.changeType!=='verkauf' || h.quantityChange>=0 || !Number.isSafeInteger(h.quantityChange) || h.quantityAfter-h.quantityBefore!==h.quantityChange)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');

  // Historic plain accessories were not booked by checkout. Only an entirely
  // untracked, form-free accessory order can bind one exact active catalog name.
  // There is no original sale to return: book FULL new demand, never its delta.
  const samePosition = (item: any, old: any) =>
    old && identity(old)===identity(item) && (old.articleId || null)===(item.articleId || null);
  const onlyReductions = inputItems.length > 0 && inputItems.every((item,index) => {
    const old = matches[index];
    return samePosition(item,old) && item.quantity<=old.quantity;
  });
  if (history.length===0 && returns.length===0 && oldItems.length>0 && oldItems.every(isUnbookedPlainAccessory)) {
    if (onlyReductions) return 0;
    if (!inputItems.length || inputItems.some(i=>i.type!=='accessory' || (i.articleId!=null && (!Number.isSafeInteger(i.articleId) || i.articleId<=0)) || i.isNasalSpray || i.isNasalDiySet || i.isPlugPlay)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
    const normalizeName=(name:string)=>name.normalize('NFKC').toLowerCase().replace(/\s/g,'');
    const catalog:any[]=await tx.select().from(articles).where(eq(articles.isActive,1));
    const resolved=inputItems.map(item=>{
      const candidates=catalog.filter(article=>normalizeName(article.name)===normalizeName(item.name));
      if (candidates.length!==1 || (item.articleId!=null && item.articleId!==candidates[0].id)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
      return candidates[0].id;
    });
    const demand=new Map<number,number>();
    inputItems.forEach((item,index)=>demand.set(resolved[index],(demand.get(resolved[index]) || 0)+item.quantity));
    const ids=[...demand.keys()].sort((a,b)=>a-b);
    const locked:any[]=await tx.select().from(articles).where(inArray(articles.id,ids)).orderBy(articles.id).for('update');
    const byId=new Map(locked.map(article=>[article.id,article]));
    if (locked.length!==ids.length || inputItems.some((item,index)=>{const article=byId.get(resolved[index]);return !article || article.isActive!==1 || normalizeName(article.name)!==normalizeName(item.name);})) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
    for (const article of locked) await applyStockMovement(tx,{...stockOptions,articleId:article.id,sku:article.sku,expectedStock:article.stock,change:-demand.get(article.id)!,type:'verkauf',reason:'Admin unbooked accessory order edit',orderId:order.orderId,actor});
    // The caller persists these IDs and includes them in the same atomic audit.
    inputItems.forEach((item,index)=>{item.articleId=resolved[index];});
    return [...demand.values()].reduce((sum,n)=>sum+n,0);
  }

  const retainedUnits = new Map<number,number>();
  const increasedFreeWater = new Set<number>();
  const additions: { articleId: number; units: number }[] = [];
  const explicitReplacement = inputItems.length > 0 && inputItems.every((item,index) => {
    const old = matches[index];
    if (samePosition(item,old)) {
      retainedUnits.set(old.id,item.quantity);
      if (item.quantity > old.quantity && !old.articleId && isStoredFreeBacWater(old) && isStoredFreeBacWater(item)) {
        increasedFreeWater.add(old.id);
      }
    } else {
      if (!Number.isSafeInteger(item.articleId) || item.articleId<=0 || old?.articleId===item.articleId) return false;
      additions.push({articleId:item.articleId,units:item.quantity});
    }
    return true;
  });
  const reducedItems = oldItems.filter(item => (retainedUnits.get(item.id) ?? 0)<item.quantity);
  // Keep the existing complete-ledger path for replacements involving old DIY
  // rows. A partial exchange cannot establish their accessory allocation.
  const needsCompletePlan = additions.length > 0 && reducedItems.some(item => item.isNasalSpray || item.isNasalDiySet);
  if (explicitReplacement && (reducedItems.length > 0 || increasedFreeWater.size > 0) && !needsCompletePlan) {
    return reduceOrderStock(tx,order.orderId,oldItems,retainedUnits,sales,actor,bindingUpdates,additions,increasedFreeWater,stockOptions);
  }

  // Pure additions/increments can be applied independently of unrelated legacy rows.
  const retained = new Set(matches.filter(Boolean).map(i=>i.id));
  const additive = retained.size===oldItems.length && inputItems.every((item,index)=> {
    const old=matches[index];
    return !old ? !!item.articleId : identity(old)===identity(item) && (old.articleId || null)===(item.articleId || null) && item.quantity>=old.quantity;
  });
  if (additive) {
    const changes = inputItems.map((item,index)=>({item,old:matches[index],quantity:item.quantity-(matches[index]?.quantity || 0)})).filter(c=>c.quantity>0);
    const saleIds:number[]=[...new Set<number>(sales.map((h:any)=>h.articleId))];
    const catalog:any[]=saleIds.length ? await tx.select().from(articles).where(inArray(articles.id,saleIds)) : [];
    const demand=new Map<number,number>();
    const bindings: PackBindingUpdate[] = stockOptions.orderShortages && changes.some(change => change.old)
      ? resultRows(await tx.execute(sql`
          SELECT i.id AS "itemId", m.article_id AS "articleId", m.units FROM order_items i
          JOIN pack_line_articles m ON m.item_id=i.id AND m.source_hash=${sql.raw(packSourceFingerprint)}
          WHERE i.order_id=${order.orderId}
        `))
      : [];
    for (const {item,old,quantity} of changes) {
      let id=item.articleId;
      if (old) {
        const parts = bindings.filter(binding => binding.itemId === old.id);
        const part = parts.length === 1 ? parts[0] : undefined;
        if (part && part.units === old.quantity && (!id || id === part.articleId) && !old.isNasalSpray && !old.isNasalDiySet) {
          const sold = sales.filter((movement:any) => movement.articleId === part.articleId)
            .reduce((sum:number, movement:any) => sum - movement.quantityChange, 0);
          const boundIds = new Set(bindings.filter(binding => binding.articleId === part.articleId).map(binding => binding.itemId));
          const accounted = bindings.filter(binding => binding.articleId === part.articleId).reduce((sum, binding) => sum + binding.units, 0)
            + oldItems.filter(row => row.articleId === part.articleId && !boundIds.has(row.id)).reduce((sum, row) => sum + row.quantity, 0);
          if (sold !== accounted) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
          demand.set(part.articleId, (demand.get(part.articleId) ?? 0) + quantity);
          bindingUpdates.push({ ...part, units: item.quantity });
          continue;
        }
        // The legacy shop sold this named accessory without a stock entry.
        // Its first booking covers the whole position, including the original units.
        if (stockOptions.orderShortages && isUnbookedPlainAccessory(old) && !parts.length && old.name === 'Peptidpen mit Case dazu') {
          const candidates = await tx.select().from(articles).where(and(eq(articles.shopProductId, 'forscherpen'), eq(articles.isActive,1)));
          if (candidates.length !== 1 || sales.some((movement:any) => movement.articleId === candidates[0].id) ||
              oldItems.some(row => row.id !== old.id && (row.articleId === candidates[0].id || row.name === old.name)) ||
              bindings.some(binding => binding.articleId === candidates[0].id)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
          item.articleId = candidates[0].id;
          demand.set(item.articleId, (demand.get(item.articleId) ?? 0) + item.quantity);
          continue;
        }
        // Increasing a compound/DIY row would require its component plan, not one vial.
        if (old.isNasalSpray || old.isNasalDiySet || old.isPlugPlay) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
        if (!id) {
          // Exact catalog identity PLUS this order's original sales, never family/fuzzy
          // matching or a reconstruction of unchanged free gifts/components.
          const names=new Set([old.name, ...(old.dosage ? [`${old.name} (${old.dosage})`] : [])]);
          const dosageSku=typeof old.dosage==='string' && /^\d+(?:\.\d+)?\s*(?:mg|mcg|iu|ml)$/i.test(old.dosage) ? old.dosage.replace(/\s/g,'').toUpperCase() : null;
          const candidates=catalog.filter(a=>names.has(a.name) || (dosageSku && old.name===`${a.name} (${old.dosage})` && a.sku.endsWith(`-${dosageSku}`)));
          if (candidates.length!==1 || old.type!=='peptide' || oldItems.filter(i=>identity(i)===identity(old)).length!==1) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
          id=candidates[0].id;
        }
        const sold=sales.filter((h:any)=>h.articleId===id).reduce((sum:number,h:any)=>sum-h.quantityChange,0);
        const known=oldItems.filter(i=>i.articleId===id).reduce((sum,i)=>sum+i.quantity,0);
        // Legacy identity must account for the whole article's sale quantity; known
        // IDs likewise require exact historical demand, not arbitrary order evidence.
        if (sold !== known+(old.articleId ? 0 : old.quantity)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
      }
      demand.set(id,(demand.get(id) || 0)+quantity);
    }
    const ids=[...demand.keys()].sort((a,b)=>a-b);
    const locked:any[]=ids.length ? await tx.select().from(articles).where(inArray(articles.id,ids)).orderBy(articles.id).for('update') : [];
    if (locked.length!==ids.length || (stockOptions.orderShortages && locked.some(article => article.isActive !== 1))) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
    for (const article of locked) await applyStockMovement(tx,{...stockOptions,articleId:article.id,sku:article.sku,expectedStock:article.stock,change:-demand.get(article.id)!,type:'verkauf',reason:'Admin order item increment',orderId:order.orderId,actor});
    return [...demand.values()].reduce((sum,n)=>sum+n,0);
  }

  // Existing strict complete-plan path remains for removals/replacements. Never
  // infer missing IDs for legacy rows or introduce unmatched positive corrections.
  if (oldItems.some(i=>!i.articleId) || inputItems.some(i=>!i.articleId)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
  const demand=(items:any[])=>{const m=new Map<number,number>();for(const i of items)m.set(i.articleId,(m.get(i.articleId)||0)+i.quantity);return m;};
  const before=demand(oldItems),after=demand(inputItems),sold=new Map<number,number>();
  for(const h of sales)sold.set(h.articleId,(sold.get(h.articleId)||0)-h.quantityChange);
  if ([...before].some(([id,n])=>sold.get(id)!==n) || [...sold].some(([id,n])=>before.get(id)!==n)) throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');
  const ids=[...new Set([...before.keys(),...after.keys()])].sort((a,b)=>a-b);
  if (ids.length) await tx.select().from(articles).where(inArray(articles.id,ids)).orderBy(articles.id).for('update');
  await returnOrderStock(tx,order,'Admin order item edit',actor);
  for(const id of ids){const [article]=await tx.select().from(articles).where(eq(articles.id,id));if(!article)throw Error('ORDER_ITEM_STOCK_EDIT_REVIEW_REQUIRED');const qty=after.get(id)||0;if(qty)await applyStockMovement(tx,{...stockOptions,articleId:id,sku:article.sku,expectedStock:article.stock,change:-qty,type:'verkauf',reason:'Admin order item edit',orderId:order.orderId,actor});}
  return [...after.values()].reduce((sum,n)=>sum+n,0)-[...before.values()].reduce((sum,n)=>sum+n,0);
}
