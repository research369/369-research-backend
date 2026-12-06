import {Router} from 'express';
import rateLimit from 'express-rate-limit';
import {timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import {z} from 'zod';
import {getPool} from './db.js';
import type {RppCreditPool} from './rppCreditService.js';
import {confirmRppExternalPayout,readRppExternalPayout} from './rppPayoutService.js';
export const RPP_PAYOUT_AUDIENCE='369-wawi-rpp-external-payout-v1';
const base=z.object({iss:z.literal('369-rpp'),aud:z.literal(RPP_PAYOUT_AUDIENCE),sub:z.literal('rpp-external-payout-v1'),store_key:z.literal('369research'),partner_id:z.string().uuid(),request_id:z.string().uuid(),tenant_key:z.string().min(1).max(200),brand_key:z.string().min(1).max(200),iat:z.number().int().positive(),exp:z.number().int().positive()});
const schema=z.discriminatedUnion('op',[
 base.extend({op:z.literal('confirm'),amount_cents:z.number().int().positive().max(1_000_000_000_000),paid_on:z.string().regex(/^\d{4}-\d{2}-\d{2}$/),bank_reference:z.string().min(3).max(120),owner_actor_hash:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
 base.extend({op:z.literal('status')}).strict(),
]);
export function verifyRppPayoutAssertion(token:string,secret:string,now=Math.floor(Date.now()/1000)){
 try{
  const parsed=schema.safeParse(jwt.verify(token,secret,{algorithms:['HS256'],issuer:'369-rpp',audience:RPP_PAYOUT_AUDIENCE,clockTimestamp:now}));
  if(!parsed.success)return null;const c=parsed.data;
  if(c.iat>now+15||c.exp<=c.iat||c.exp-c.iat>60||c.exp<=now||now-c.iat>60)return null;
  return c;
 }catch{return null;}
}
function secrets(env:NodeJS.ProcessEnv){const bearer=env.RPP_WAWI_READ_SECRET,signing=env.RPP_WAWI_ASSERTION_SECRET;return bearer&&signing&&/^[a-f0-9]{64}$/i.test(bearer)&&/^[a-f0-9]{64}$/i.test(signing)&&bearer!==signing?{bearer,signing}:null;}
function equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
let migration:Promise<void>|undefined;
async function ensureSchema(pool:RppCreditPool){
 migration??=(async()=>{
  const sql=await readFile(new URL('../drizzle/migrations/rpp_0044_external_payout.sql',import.meta.url),'utf8');const c=await pool.connect();
  try{await c.query('SELECT pg_advisory_lock(hashtext($1))',['rpp-external-payout-v1']);await c.query(sql);}
  catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
  finally{await c.query('SELECT pg_advisory_unlock(hashtext($1))',['rpp-external-payout-v1']).catch(()=>{});c.release();}
 })().catch(e=>{migration=undefined;throw e;});
 await migration;
}
export function createRppPayoutRouter(options:{env?:NodeJS.ProcessEnv;getPool?:()=>Promise<RppCreditPool|null>;ensureSchema?:(pool:RppCreditPool)=>Promise<void>}={}){
 const env=options.env??process.env,provider=options.getPool??getPool,ensure=options.ensureSchema??ensureSchema,router=Router();
 router.use((_req,res,next)=>{res.set('Cache-Control','no-store');res.set('Pragma','no-cache');next();});
 router.use(rateLimit({windowMs:60000,limit:60,keyGenerator:()=>'rpp-payout',standardHeaders:true,legacyHeaders:false}));
 router.post('/:operation',async(req,res)=>{
  if(env.RPP_EXTERNAL_PAYOUTS!=='on'){res.status(503).json({error:'rpp_payout_disabled'});return;}
  const keys=secrets(env),auth=req.get('authorization');
  if(!keys||!auth?.startsWith('Bearer ')||!equal(auth.slice(7),keys.bearer)){res.status(401).json({error:'unauthorized'});return;}
  if(req.get('origin')||Object.keys(req.query).length){res.status(403).json({error:'server_to_server_only'});return;}
  const body=z.object({assertion:z.string().min(1).max(4096)}).strict().safeParse(req.body);
  const c=body.success?verifyRppPayoutAssertion(body.data.assertion,keys.signing):null;
  if(!c||c.op!==req.params.operation){res.status(401).json({error:'invalid_assertion'});return;}
  try{
   const pool=await provider();if(!pool)throw Error('Database unavailable');await ensure(pool as RppCreditPool);
   const identity={requestId:c.request_id,partnerId:c.partner_id,tenantId:c.tenant_key,brandId:c.brand_key};
   const result=c.op==='confirm'?await confirmRppExternalPayout(pool as RppCreditPool,{...identity,amountCents:c.amount_cents,paidOn:c.paid_on,bankReference:c.bank_reference,ownerActorHash:c.owner_actor_hash}):await readRppExternalPayout(pool as RppCreditPool,identity);
   res.status(200).json(result);
  }catch(e){res.status(e instanceof Error&&['RPP_PAYOUT_CONFLICT','RPP_PAYOUT_PARTNER_UNKNOWN','RPP_PAYOUT_INPUT_INVALID'].includes(e.message)?409:503).json({error:e instanceof Error&&['RPP_PAYOUT_CONFLICT','RPP_PAYOUT_PARTNER_UNKNOWN','RPP_PAYOUT_INPUT_INVALID'].includes(e.message)?'payout_conflict':'wawi_unavailable'});}
 });
 return router;
}
export const rppPayoutRouter=createRppPayoutRouter();
