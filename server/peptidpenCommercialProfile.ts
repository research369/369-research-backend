import {calculateAuthoritativeShipping} from "./kwkCheckoutPricing.js";

/** New cartridge policy, not the legacy prepared-product option. Pure preparation
 * only: does not authorize an order, create gift SKUs or reserve/deduct stock. */
export type PeptidpenCommercialArticle={id:number;sku:string;shopProductId:string|null;name:string;
  category?:string|null;categories?:unknown;variants?:unknown;sellingPrice:string|null;stock:number;isActive:number;shopVisible:number};
export function is369PlugPlayCartridge(article:Pick<PeptidpenCommercialArticle,"category"|"categories">):boolean {
  const categories=[article.category,...(Array.isArray(article.categories)?article.categories:[])];
  return categories.some(value=>typeof value==="string"&&/^(369)?plug(and)?playpatrone(n)?$/.test(value.toLowerCase().replace(/[^a-z0-9]/g,"")));
}
export function peptidpenTierPercent(cartridges:number):number {
  if(!Number.isSafeInteger(cartridges)||cartridges<0)throw Error("PEPTIDPEN_QUANTITY_INVALID");
  return cartridges>=40?35:cartridges>=20?25:cartridges>=10?20:cartridges>=5?15:0;
}
function cents(price:string|null):number {
  // Decimal money only; no exponential, negative, sub-cent or guessed prices.
  if(typeof price!=="string"||!/^\d+(?:\.\d{1,2})?$/.test(price))throw Error("PEPTIDPEN_PRICE_UNAVAILABLE");
  const [whole,fraction=""]=price.split(".");const value=Number(whole)*100+Number(fraction.padEnd(2,"0"));
  if(!Number.isSafeInteger(value)||value<=0)throw Error("PEPTIDPEN_PRICE_UNAVAILABLE");
  return value;
}
export function preparePeptidpenCommercialProfile(selection:ReadonlyArray<{reference:string;quantity:number}>,catalog:ReadonlyArray<PeptidpenCommercialArticle>,country:string) {
  if(selection.length<1||selection.length>30||!["DE","AT","PL","CH","FR","NL"].includes(country))throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
  let cartridgeCount=0;let subtotalCents=0;
  const demand=new Map<number,number>();
  const items=selection.map(line=>{
    if(typeof line.reference!=="string"||!line.reference.trim()||line.reference.length>100||!Number.isSafeInteger(line.quantity)||line.quantity<1||line.quantity>99)throw Error("PEPTIDPEN_QUANTITY_INVALID");
    const matches=catalog.filter(a=>a.isActive===1&&a.shopVisible===1&&(a.sku===line.reference||a.shopProductId===line.reference));
    if(matches.length!==1)throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
    const article=matches[0];const cartridge=is369PlugPlayCartridge(article);
    if((!cartridge&&article.shopProductId!=="forscherpen")||(cartridge&&article.shopProductId==="forscherpen")||!article.sku.trim())throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
    if(cartridge&&Array.isArray(article.variants)&&article.variants.length>0)throw Error("PEPTIDPEN_VARIANT_REQUIRES_EXACT_ARTICLE");
    const quantity=(demand.get(article.id)??0)+line.quantity;demand.set(article.id,quantity);
    if(!Number.isSafeInteger(article.stock)||article.stock<quantity)throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
    const priceCents=cents(article.sellingPrice);subtotalCents+=priceCents*line.quantity;
    if(!Number.isSafeInteger(subtotalCents)||subtotalCents>Number.MAX_SAFE_INTEGER/100)throw Error("PEPTIDPEN_PRICE_UNAVAILABLE");
    if(cartridge)cartridgeCount+=line.quantity;
    return {reference:line.reference,articleId:article.id,sku:article.sku,shopProductId:article.shopProductId,name:article.name,quantity:line.quantity,price:priceCents/100,kind:cartridge?"cartridge" as const:"pen" as const};
  });
  const discountPercent=peptidpenTierPercent(cartridgeCount);
  // Approved tier is counted by cartridge units, applies to merchandise, never
  // shipping. No campaign, preparation surcharge or additional discount stack.
  const discountCents=Math.round(subtotalCents*discountPercent/100);
  // This validated assortment contains no cold products. Reuse shared country
  // shipping rates without routing the new cartridges through legacy classifiers.
  const shipping=calculateAuthoritativeShipping({country,items:[],coldChainRequested:false});
  return {profile:"369-plugplay-v1" as const,currency:"EUR" as const,items,cartridgeCount,
    freeTravelTubeCount:cartridgeCount,discountPercent,subtotal:subtotalCents/100,discount:discountCents/100,
    shipping,total:(subtotalCents-discountCents+Math.round(shipping*100))/100,
    requiresColdShipping:false as const,checkoutEnabled:false as const};
}
