import {roundMoney,type KwkCatalogArticle} from './kwkCheckoutPricing.js';
import {NASAL_DIY_SET_SURCHARGE} from './nasalDiySetConfig.js';

type Line={shopProductId?:string;variant?:string;dosage?:string;price:number;quantity:number;isFreeGift?:boolean;isPlugPlay?:boolean;isNasalDiySet?:boolean};
export type CheckoutBundle={id:number;name:string;discountPercent:string|number;isActive:number|boolean;allowsPlugPlay:number|boolean;allowsNasalSpray:number|boolean};
export type CheckoutBundleMember={id:number;bundleId:number;articleSku:string;quantity:number;isFreeGift:number|boolean;fixedDosageMg:number|null};
const deny=()=>{throw Error('SHOP_BUNDLE_UNGUELTIG: Das Bundle ist nicht mehr vollständig oder verfügbar. Bitte entferne es und füge es aus dem aktuellen Bundle-Katalog erneut hinzu.')};
const enabled=(v:unknown)=>v===1||v===true;
const norm=(s:string)=>s.trim().toLowerCase();
export function bundleName(v:string){return v.slice('Bundle: '.length).replace(/ \((?:Plug&Play Patrone|Nasal-DIY-Set · ungemischt)\)$/u,'')}
/** Catalogue prices have already been rebuilt. Browser labels identify a requested
 * offer only: its active definition, member identity, minimum quantities and
 * percentage all come from the database. Cart quantity increases retain the
 * existing shop bundle-line behavior; no incomplete offer authorizes a discount. */
export function pricePublicBundles<T extends Line>(items:readonly T[],catalog:KwkCatalogArticle[],bundles:CheckoutBundle[],members:CheckoutBundleMember[],exclusive=false){
 const result=items.map(x=>({...x}));const used=new Set<number>();
 const groups=new Map<string,number[]>();
 result.forEach((x,i)=>{if(!x.isFreeGift&&x.variant?.startsWith('Bundle:')){if(!x.variant.startsWith('Bundle: '))deny();const name=bundleName(x.variant);groups.set(name,[...(groups.get(name)||[]),i])}});
 for(const [name,indexes] of groups){
  const matches=bundles.filter(b=>enabled(b.isActive)&&b.name===name);if(matches.length!==1)deny();const b=matches[0];
  const percent=Number(b.discountPercent);if(!Number.isFinite(percent)||percent<0||percent>=100)deny();
  const expected=members.filter(m=>m.bundleId===b.id&&!enabled(m.isFreeGift));if(!expected.length)deny();
  const counts=new Map<number,number>();
  for(const i of indexes){const line=result[i];if(!Number.isSafeInteger(line.quantity)||line.quantity<=0)deny();
   if((line.isPlugPlay&&!enabled(b.allowsPlugPlay))||(line.isNasalDiySet&&!enabled(b.allowsNasalSpray)))deny();
   const family=catalog.filter(a=>a.isActive===1&&(norm(a.sku)===norm(line.shopProductId||'')||norm(a.shopProductId||'')===norm(line.shopProductId||'')));
   const possible=expected.filter(m=>{const anchors=catalog.filter(a=>a.sku===m.articleSku&&a.isActive===1);if(anchors.length!==1)return false;const anchor=anchors[0];
    const belongs=family.some(a=>a.sku===anchor.sku||Boolean(a.shopProductId&&anchor.shopProductId&&a.shopProductId===anchor.shopProductId));
    return belongs&&(m.fixedDosageMg===null||line.dosage?.trim().toLowerCase().replace(/\s+/g,'')===m.fixedDosageMg+'mg');});
   if(possible.length!==1)deny();const member=possible[0];counts.set(member.id,(counts.get(member.id)||0)+line.quantity);
   const surcharge=(line.isPlugPlay?15:0)+(line.isNasalDiySet?NASAL_DIY_SET_SURCHARGE:0);
   if(line.price<surcharge)deny();if(!exclusive)line.price=roundMoney((line.price-surcharge)*(1-percent/100))+surcharge;
  }
  for(const m of expected)if(!Number.isSafeInteger(m.quantity)||m.quantity<=0||(counts.get(m.id)||0)<m.quantity)deny();
  used.add(b.id);
 }
 return {items:result as T[],subtotal:roundMoney(result.reduce((sum,x)=>sum+x.price*x.quantity,0)),bundleIds:[...used].sort((a,b)=>a-b)};
}
export function bundlePricingSnapshot(bundles:CheckoutBundle[],members:CheckoutBundleMember[]){return JSON.stringify({bundles:[...bundles].sort((a,b)=>a.id-b.id).map(b=>[b.id,b.name,String(b.discountPercent),enabled(b.isActive),enabled(b.allowsPlugPlay),enabled(b.allowsNasalSpray)]),members:[...members].sort((a,b)=>a.id-b.id).map(m=>[m.id,m.bundleId,m.articleSku,m.quantity,enabled(m.isFreeGift),m.fixedDosageMg])})}
