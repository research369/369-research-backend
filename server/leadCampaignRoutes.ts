import {Router,type Request,type Response} from 'express';
import rateLimit from 'express-rate-limit';
import {z} from 'zod';
import {leadCampaigns} from './leadCampaignRuntime.js';
export async function leadCampaignOperation(action:string,body:unknown,actor:any){
 const s=leadCampaigns();
 switch(action){
 case 'current':{const i=z.object({id:z.string().optional()}).strict().parse(body);return s.read(actor,i.id)}
 case 'approval-view':return s.approvalView(actor,z.object({previewId:z.string().uuid()}).strict().parse(body).previewId);
 case 'save':return s.save(actor,body);
 case 'check':return s.check(actor,z.object({id:z.string()}).strict().parse(body).id);
 case 'prepare':{const i=z.object({id:z.string(),kind:z.enum(['publish','mail','test']),test:z.object({to:z.string().email(),template:z.enum(['confirm','code','invite','reminder','flow'])}).strict().optional()}).strict().parse(body);return s.prepare(actor,i.id,i.kind,i.test)}
 case 'followup-prepare':{const i=z.object({id:z.string(),template:z.enum(['invite','reminder']),from:z.string().datetime({offset:true}).optional(),until:z.string().datetime({offset:true}).optional()}).strict().parse(body);return s.prepareFollowup(actor,i)}
 case 'shipping-prepare':{const i=z.object({id:z.string(),cold:z.number().int().positive()}).strict().parse(body);return s.prepareShipping(actor,i.id,i.cold)}
 case 'execute':{const i=z.object({previewId:z.string().uuid(),confirmation:z.string().max(400)}).strict().parse(body);const r=await s.execute(actor,i);if(r.test&&r.jobId){await s.dispatchOne(r.jobId);const row=(await s.pool.query('SELECT state,provider_id,error_code FROM lead_campaign_outbox WHERE id=$1',[r.jobId])).rows[0];return {...r,delivery:row};}return r}
 case 'pause':return s.pause(actor,z.object({id:z.string()}).strict().parse(body).id);
 case 'leads':return s.leads(actor,z.object({id:z.string()}).strict().parse(body).id);
 default:throw Error('campaign_action_unavailable');
 }
}
export const leadCampaignPublicRouter=Router();
leadCampaignPublicRouter.use((_req,res,next)=>{res.set('Cache-Control','no-store');next()});
leadCampaignPublicRouter.use(rateLimit({windowMs:60000,limit:30,standardHeaders:true,legacyHeaders:false}));
function unavailable(res:Response){res.status(409).json({code:'campaign_unavailable',message:'Diese Aktion ist gerade nicht verfügbar. Bitte später erneut versuchen.'})}
leadCampaignPublicRouter.get('/pricing',async(_req,res)=>{try{res.json(await leadCampaigns().pricing())}catch{res.json({campaign:null})}});
leadCampaignPublicRouter.get('/banner',async(_req,res)=>{try{res.json(await leadCampaigns().banner())}catch{res.json({campaign:null})}});
leadCampaignPublicRouter.post('/signup',rateLimit({windowMs:3600000,limit:8,standardHeaders:true,legacyHeaders:false}),async(req,res)=>{try{res.json(await leadCampaigns().signup(req.body));void leadCampaigns().dispatchOne().catch(()=>{});}catch{unavailable(res)}});
// GET never confirms or unsubscribes: link scanners cannot consume consent tokens.
leadCampaignPublicRouter.post('/confirm',async(req,res)=>{try{const {token}=z.object({token:z.string().max(80)}).strict().parse(req.body);res.json(await leadCampaigns().confirm(token));void leadCampaigns().dispatchOne().catch(()=>{});}catch{unavailable(res)}});
leadCampaignPublicRouter.post('/unsubscribe',async(req,res)=>{try{const {token}=z.object({token:z.string().max(80)}).strict().parse(req.body);res.json(await leadCampaigns().unsubscribe(token))}catch{unavailable(res)}});
