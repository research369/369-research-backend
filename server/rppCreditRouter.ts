import {Router} from 'express';
import rateLimit from 'express-rate-limit';
import {timingSafeEqual} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import jwt from 'jsonwebtoken';
import {z} from 'zod';
import {getPool} from './db.js';
import {applyRppCredit,quoteRppCredit,readRppCreditReceipt,type RppCreditPool} from './rppCreditService.js';
export const RPP_CREDIT_AUDIENCE='369-wawi-rpp-credit-v1';
const base=z.object({iss:z.literal('369-rpp'),aud:z.literal(RPP_CREDIT_AUDIENCE),sub:z.literal('rpp-credit-v1'),store_key:z.literal('369research'),partner_id:z.string().uuid(),iat:z.number().int().positive(),exp:z.number().int().positive()});
const order=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/);
const schema=z.discriminatedUnion('op',[
 base.extend({op:z.literal('quote'),email:z.string().max(320).email(),email_verified_at:z.number().int().positive(),order_id:order}).strict(),
 base.extend({op:z.literal('apply'),request_id:z.string().uuid(),customer_id:z.string().regex(/^[1-9]\d*$/),order_id:order,amount_cents:z.number().int().positive().max(1_000_000_000_000),order_revision:z.string().regex(/^[0-9a-f]{64}$/)}).strict(),
 base.extend({op:z.literal('status'),request_id:z.string().uuid()}).strict(),
]);
export function verifyRppCreditAssertion(token:string,secret:string,now=Math.floor(Date.now()/1000)){
 try{
  const parsed=schema.safeParse(jwt.verify(token,secret,{algorithms:['HS256'],issuer:'369-rpp',audience:RPP_CREDIT_AUDIENCE,clockTimestamp:now}));
  if(!parsed.success)return null;const c=parsed.data;
  if(c.iat>now+15||c.exp<=c.iat||c.exp-c.iat>60||c.exp<=now||now-c.iat>60||c.op==='quote'&&c.email_verified_at>now)return null;
  return c;
 }catch{return null;}
}
function secrets(env:NodeJS.ProcessEnv){const bearer=env.RPP_WAWI_READ_SECRET,signing=env.RPP_WAWI_ASSERTION_SECRET;return bearer&&signing&&/^[a-f0-9]{64}$/i.test(bearer)&&/^[a-f0-9]{64}$/i.test(signing)&&bearer!==signing?{bearer,signing}:null;}
function equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
let migration:Promise<void>|undefined;
async function ensureSchema(pool:RppCreditPool){
 migration??=(async()=>{
  const sql=await readFile(new URL('../drizzle/migrations/rpp_0043_credit_tender.sql',import.meta.url),'utf8');const c=await pool.connect();
  try{await c.query('SELECT pg_advisory_lock(hashtext($1))',['rpp-credit-tender-v1']);await c.query(sql);}
  catch(e){await c.query('ROLLBACK').catch(()=>{});throw e;}
  finally{await c.query('SELECT pg_advisory_unlock(hashtext($1))',['rpp-credit-tender-v1']).catch(()=>{});c.release();}
 })().catch(e=>{migration=undefined;throw e;});
 await migration;
}
export function createRppCreditRouter(options:{env?:NodeJS.ProcessEnv;getPool?:()=>Promise<RppCreditPool|null>;ensureSchema?:(pool:RppCreditPool)=>Promise<void>}={}){
 const env=options.env??process.env,provider=options.getPool??getPool,ensure=options.ensureSchema??ensureSchema,router=Router();
 router.use((_req,res,next)=>{res.set('Cache-Control','no-store');res.set('Pragma','no-cache');next();});
 router.use(rateLimit({windowMs:60000,limit:60,keyGenerator:()=>'rpp-credit',standardHeaders:true,legacyHeaders:false}));
 router.post('/:operation',async(req,res)=>{
  if(env.RPP_CREDIT_REDEMPTION!=='on'){res.status(503).json({error:'rpp_credit_disabled'});return;}
  const keys=secrets(env),auth=req.get('authorization');
  if(!keys||!auth?.startsWith('Bearer ')||!equal(auth.slice(7),keys.bearer)){res.status(401).json({error:'unauthorized'});return;}
  if(req.get('origin')||Object.keys(req.query).length){res.status(403).json({error:'server_to_server_only'});return;}
  const body=z.object({assertion:z.string().min(1).max(4096)}).strict().safeParse(req.body);
  const c=body.success?verifyRppCreditAssertion(body.data.assertion,keys.signing):null;
  if(!c||c.op!==req.params.operation){res.status(401).json({error:'invalid_assertion'});return;}
  try{
   const pool=await provider();if(!pool)throw Error('Database unavailable');await ensure(pool as RppCreditPool);
   const result=c.op==='quote'?await quoteRppCredit(pool as RppCreditPool,{partnerId:c.partner_id,email:c.email,orderId:c.order_id}):
    c.op==='apply'?await applyRppCredit(pool as RppCreditPool,{requestId:c.request_id,partnerId:c.partner_id,customerId:c.customer_id,orderId:c.order_id,amountCents:c.amount_cents,orderRevision:c.order_revision}):await readRppCreditReceipt(pool as RppCreditPool,{requestId:c.request_id,partnerId:c.partner_id});
   res.status(200).json(result);
  }catch(e){res.status(e instanceof Error&&e.message==='RPP_CREDIT_IDENTITY_CONFLICT'?409:503).json({error:e instanceof Error&&e.message==='RPP_CREDIT_IDENTITY_CONFLICT'?'credit_conflict':'wawi_unavailable'});}
 });
 return router;
}
export const rppCreditRouter=createRppCreditRouter();
