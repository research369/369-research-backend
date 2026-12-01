import {z} from "zod";

const bounded=(max:number)=>z.string().trim().min(1).max(max);
export const peptidpenPreviewSchema=z.object({
  communicationLanguage:z.enum(["de","en"]),
  items:z.array(z.object({reference:bounded(100),quantity:z.number().int().min(1).max(99)}).strict()).min(1).max(30),
  customer:z.object({firstName:bounded(160),lastName:bounded(160),email:z.string().trim().email().max(254),phone:bounded(40),street:bounded(180),houseNumber:bounded(20),zip:bounded(20),city:bounded(160),country:z.enum(["DE","AT","PL","CH","FR","NL"]),company:z.string().trim().max(160).optional(),deliveryType:z.enum(["home","packstation","postfiliale"]),dhlPostNumber:z.string().trim().max(12).optional()}).strict(),
}).strict();
export type PeptidpenPreviewRequest=z.infer<typeof peptidpenPreviewSchema>;
export type PreviewArticle={id:number;sku:string;shopProductId:string|null;name:string;stock:number;sellingPrice:string|null;shopVisible:number;isActive:number};
export function preparePeptidpenNativePreview(input:PeptidpenPreviewRequest,catalog:PreviewArticle[]) {
  const demanded=new Map<number,number>();
  const items=input.items.map(line=>{
    const candidates=catalog.filter(a=>a.isActive===1&&a.shopVisible===1&&(a.sku===line.reference||a.shopProductId===line.reference));
    if(candidates.length!==1)throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
    const a=candidates[0];
    // Never let a new cartridge inherit the old prepared-product cooling/fees.
    // Its sales profile must be verified separately once real WaWi articles exist.
    if(a.shopProductId!=="forscherpen")throw Error("PEPTIDPEN_CARTRIDGE_PROFILE_NOT_RELEASED");
    const quantity=(demanded.get(a.id)??0)+line.quantity;demanded.set(a.id,quantity);
    if(!Number.isSafeInteger(a.stock)||quantity>a.stock)throw Error("PEPTIDPEN_SELECTION_UNAVAILABLE");
    const price=Number(a.sellingPrice);
    if(!Number.isFinite(price)||price<=0)throw Error("PEPTIDPEN_PRICE_UNAVAILABLE");
    return {shopProductId:a.sku,name:a.name,dosage:"",variant:"",quantity:line.quantity,price,type:"accessory",isPlugPlay:false,isNasalSpray:false,isNasalDiySet:false};
  });
  return {orderSource:"shop" as const,storeKey:"369research" as const,communicationLanguage:input.communicationLanguage,
    customer:input.customer,items,subtotal:0,discount:0,discountCode:null,shipping:0,shippingCountry:input.customer.country.toLowerCase(),total:0,paymentMethod:"SEPA" as const,date:new Date().toISOString()};
}
const money=z.number().finite().nonnegative();
const nativePreviewSchema=z.object({operationsPreview:z.object({subtotal:money,discount:money,shipping:money,total:money,items:z.array(z.object({shopProductId:z.string(),name:z.string(),dosage:z.string().optional(),quantity:z.number().int().positive(),price:money})),addressValidation:z.object({status:z.string(),applicable:z.boolean()}).optional()})});
export function publicPeptidpenPreview(value:unknown, references?:Array<{reference:string;nativeReference:string;quantity:number}>) {
  const p=nativePreviewSchema.parse(value).operationsPreview;
  // Only server-resolved identities may bridge public shop IDs to native SKUs.
  // Never guess by product name or accept changed/extra lines from the engine.
  if(references&&(references.length!==p.items.length||references.some((line,index)=>line.nativeReference!==p.items[index].shopProductId||line.quantity!==p.items[index].quantity)))throw Error("PEPTIDPEN_PREVIEW_IDENTITY_MISMATCH");
  const items=p.items.map((line,index)=>({...line,shopProductId:references?.[index].reference??line.shopProductId}));
  const cents=(n:number)=>Math.round(n*100);
  if(p.discount>p.subtotal||cents(p.total)!==cents(p.subtotal)-cents(p.discount)+cents(p.shipping))throw Error("PEPTIDPEN_PREVIEW_INVALID");
  return {currency:"EUR" as const,subtotal:p.subtotal,discount:p.discount,shipping:p.shipping,total:p.total,items,
    addressNeedsConfirmation:p.addressValidation?.applicable===true&&["warning","unavailable"].includes(p.addressValidation.status),
    // A price preview is not a reservation, signed quote or permission to sell.
    checkoutEnabled:false as const,expiresAt:new Date(Date.now()+5*60_000).toISOString()};
}
