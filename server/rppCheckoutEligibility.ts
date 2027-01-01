import {TRPCError} from '@trpc/server';
import {z} from 'zod';
import {eq} from 'drizzle-orm';
import {publicProcedure} from './trpc.js';
import {getDb,withReadOnlyDatabase} from './db.js';
import {customers,promoCodes} from '../drizzle/schema.js';
import {resolveCheckoutCustomerDataChange,normalizeCustomerMatchEmail,normalizeCustomerMatchPhone} from './customerDataChangeService.js';
import {readRppCheckoutEligibility,resolveRppReferralCode} from './rppReferralService.js';
import {leadCampaignRules} from './leadCampaignPolicy.js';

export function hasRppCheckoutContact(input:{email?:string|null;phone?:string|null}){
 return z.string().email().safeParse(input.email?.trim()).success && Boolean(normalizeCustomerMatchEmail(input.email)) && Boolean(normalizeCustomerMatchPhone(input.phone));
}
const businessErrors=new Set(['RPP_NEUKUNDENRABATT_NICHT_VERFUEGBAR','RPP_KUNDENIDENTITAET_UNGEKLAERT','RPP_CODE_UNGUELTIG','RPP_CODE_WIDERSPRUCH','RPP_CODE_NICHT_KOMBINIERBAR','RPP_ZUORDNUNG_BESTEHT','KAMPAGNENCODE_NICHT_KOMBINIERBAR']);
/** Preserve every checkout guard, but classify expected business rejections as 400. */
export const rppCheckoutProcedure=publicProcedure.use(async({next})=>{
 const result=await next();
 if(!result.ok&&businessErrors.has(result.error.message))throw new TRPCError({code:'BAD_REQUEST',message:result.error.message});
 return result;
});
/** Only an eligibility state leaves this database-enforced read-only boundary. */
export const rppEligibilityProcedure=publicProcedure.input(z.object({
 code:z.string().trim().max(64),email:z.string().trim().max(320),phone:z.string().trim().max(50),promotionCode:z.string().trim().max(80).nullable().optional(),
}).strict()).mutation(async({input,ctx})=>{
 ctx.res.setHeader?.('Cache-Control','no-store');
 if(!hasRppCheckoutContact(input))return {status:'incomplete' as const};
 return withReadOnlyDatabase(async()=>{
  const db=await getDb();if(!db)throw new TRPCError({code:'SERVICE_UNAVAILABLE',message:'RPP_PRUEFUNG_NICHT_VERFUEGBAR'});
  if(!await resolveRppReferralCode(db,input.code))return {status:'unavailable' as const};
  if(input.promotionCode){const [promo]=await db.select().from(promoCodes).where(eq(promoCodes.code,input.promotionCode.toUpperCase())).limit(1);const rules=leadCampaignRules(promo?.description);if(rules&&!rules.stack.partner)return {status:'excluded' as const};}
  const resolution=resolveCheckoutCustomerDataChange(await db.select({id:customers.id,email:customers.email,phone:customers.phone}).from(customers),{email:input.email,phone:input.phone});
  if(resolution.kind==='conflict'||resolution.kind==='no_unique_match'&&resolution.reason==='ambiguous')return {status:'conflict' as const};
  try{return {status:(await readRppCheckoutEligibility(db,resolution.kind==='matched'?resolution.customer.id:null))==='new'?'eligible' as const:'unavailable' as const};}
  catch(error){if(error instanceof Error&&error.message==='RPP_NEUKUNDENRABATT_NICHT_VERFUEGBAR')return {status:'unavailable' as const};throw error;}
 });
});
