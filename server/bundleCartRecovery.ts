import {z} from 'zod';
import {pricePublicBundles,bundleName, type CheckoutBundle, type CheckoutBundleMember} from './publicBundlePricing.js';
import {repricePublicCheckoutItems} from './publicCheckoutPricing.js';
import type {KwkCatalogArticle} from './kwkCheckoutPricing.js';

// No contact, order, stock override, wallet or mail fields. Unknown keys fail closed.
export const bundleRecoveryInput=z.object({items:z.array(z.object({
 shopProductId:z.string().min(1).max(160),dosage:z.string().max(80).optional(),
 variant:z.string().max(240).optional(),price:z.number().finite().nonnegative(),
 quantity:z.number().int().min(1).max(1000),isPlugPlay:z.boolean().optional(),
 isNasalDiySet:z.boolean().optional(),isFreeGift:z.boolean().optional(),
}).strict()).min(1).max(100)}).strict();
type Line=z.infer<typeof bundleRecoveryInput>['items'][number];

/** Proposal only. The real checkout stays strict and reprices again independently. */
export function proposeBundleCartRecovery(input:Line[],catalog:KwkCatalogArticle[],bundles:CheckoutBundle[],members:CheckoutBundleMember[],exclusive=false){
 const canonical=repricePublicCheckoutItems(input,catalog).items;
 const names=[...new Set(input.filter(i=>i.variant?.startsWith('Bundle:')).map(i=>bundleName(i.variant!)))];
 const recovered:string[]=[];
 for(const name of names){
  const indexes=input.flatMap((i,index)=>i.variant?.startsWith('Bundle:')&&bundleName(i.variant)===name?[index]:[]);
  try{
   const valid=pricePublicBundles(indexes.map(i=>canonical[i]),catalog,bundles,members,exclusive).items;
   indexes.forEach((index,n)=>{canonical[index]=valid[n];});
  }catch(error){
   if(!(error instanceof Error)||!error.message.startsWith('SHOP_BUNDLE_UNGUELTIG:'))throw error;
   // Strip only this rejected offer. Never repair by inventing missing members,
   // replacing strengths, lowering quantities or trusting browser prices.
   recovered.push(name);
   indexes.forEach(index=>{canonical[index]={...canonical[index],variant:''};});
  }
 }
 return {v:1 as const,recovered,lines:canonical.map((i,index)=>({index,price:i.price,variant:i.variant??''})),
  previousSubtotal:Math.round(input.reduce((s,i)=>s+i.price*i.quantity,0)*100)/100,
  subtotal:Math.round(canonical.reduce((s,i)=>s+i.price*i.quantity,0)*100)/100};
}
