import {campaignDispatchNotice} from './leadCampaignDispatch.js';
import {resolveLeadShippingSettings} from './shippingDefaults.js';
import {randomUUID,randomBytes,createHash,createHmac,createCipheriv,createDecipheriv} from 'node:crypto';
import type {Pool,PoolClient} from 'pg';
import {z} from 'zod';
import {campaignSchema,campaignHash,campaignMailHash,approvedCampaignMailVersion,LEAD_ENGINE_REVISION,campaignActive,campaignDescription,renderLeadCampaignMail,type LeadCampaignConfig} from './leadCampaignPolicy.js';
import type {OpsActor} from './operationsAuth.js';
export const leadCampaignDDL=`
CREATE TABLE IF NOT EXISTS lead_campaign_order_notices(order_id text PRIMARY KEY,campaign_id text NOT NULL,notice text NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lead_campaigns(id text PRIMARY KEY,draft jsonb NOT NULL,tested_hash text,published jsonb,published_hash text,mail_approved_hash text,paused boolean NOT NULL DEFAULT true,promo_id integer,updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lead_campaign_contacts(id uuid PRIMARY KEY,email text NOT NULL UNIQUE,phone text,unsubscribe_hash text NOT NULL UNIQUE,unsubscribed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lead_campaign_registrations(id uuid PRIMARY KEY,contact_id uuid NOT NULL REFERENCES lead_campaign_contacts(id),campaign_id text NOT NULL REFERENCES lead_campaigns(id),campaign_hash text NOT NULL,marketing_requested boolean NOT NULL,consent_version text NOT NULL,consent_text text NOT NULL,marketing_text text NOT NULL,source text NOT NULL,phone_requested text,token_hash text NOT NULL UNIQUE,expires_at timestamptz NOT NULL,confirmed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now(),UNIQUE(contact_id,campaign_id,campaign_hash));
CREATE TABLE IF NOT EXISTS lead_campaign_outbox(id uuid PRIMARY KEY,registration_id uuid REFERENCES lead_campaign_registrations(id),campaign_id text NOT NULL,campaign_hash text NOT NULL,kind text NOT NULL,recipient_hash text NOT NULL,payload_hash text NOT NULL,payload_sealed text,state text NOT NULL CHECK(state IN ('pending','sending','sent','failed','unknown','held')),approval_preview uuid,provider_id text,error_code text,created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lead_campaign_test_runs(id uuid PRIMARY KEY,campaign_id text NOT NULL,campaign_hash text NOT NULL,approval_preview uuid NOT NULL,payload_sealed text NOT NULL,token_hash text NOT NULL UNIQUE,expires_at timestamptz NOT NULL,confirmed_at timestamptz,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS lead_campaign_approvals(id uuid PRIMARY KEY,actor_id uuid NOT NULL,kind text NOT NULL,campaign_id text NOT NULL,fingerprint text NOT NULL,package jsonb NOT NULL,expires_at timestamptz NOT NULL,consumed_at timestamptz,result jsonb);
CREATE TABLE IF NOT EXISTS lead_campaign_audit(id uuid PRIMARY KEY,actor_id uuid,action text NOT NULL,campaign_id text NOT NULL,fingerprint text,created_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS lead_campaign_outbox_pending_idx ON lead_campaign_outbox(state,created_at);
CREATE INDEX IF NOT EXISTS lead_campaign_registrations_campaign_idx ON lead_campaign_registrations(campaign_id,created_at);
`;
const emailSchema=z.string().trim().toLowerCase().email().max(320).refine(v=>!/[\r\n]/.test(v));
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
export class CampaignDeliveryRejected extends Error {constructor(readonly code:'provider_authorization_failed'|'provider_rejected'|'provider_rate_limit'){super(code)}}
export interface CampaignTransport { (mail:{to:string;subject:string;text:string;html:string},idempotencyKey:string):Promise<{id:string}> }
export function sealCampaignPayload(value:unknown,secret:string){
 if(secret.length<32)throw Error('campaign_encryption_unavailable');
 const iv=randomBytes(12),key=createHash('sha256').update('369-lead-campaign-v1:'+secret).digest(),c=createCipheriv('aes-256-gcm',key,iv);
 const raw=Buffer.concat([c.update(JSON.stringify(value),'utf8'),c.final()]);return Buffer.concat([iv,c.getAuthTag(),raw]).toString('base64url');
}
export function openCampaignPayload(value:string,secret:string):any{
 const raw=Buffer.from(value,'base64url');const c=createDecipheriv('aes-256-gcm',createHash('sha256').update('369-lead-campaign-v1:'+secret).digest(),raw.subarray(0,12));c.setAuthTag(raw.subarray(12,28));return JSON.parse(Buffer.concat([c.update(raw.subarray(28)),c.final()]).toString('utf8'));
}
export class LeadCampaignService {
 constructor(readonly pool:Pool,private options:{secret:string;send:CampaignTransport;now?:()=>number;mailReady?:()=>boolean}){}
 now(){return this.options.now?.()??Date.now()}
 async install(){await this.pool.query(leadCampaignDDL)}
 admin(a:OpsActor){if(a.role!=='admin')throw Error('role_denied')}
 async tx<T>(fn:(q:PoolClient)=>Promise<T>){const q=await this.pool.connect();try{await q.query('BEGIN');const r=await fn(q);await q.query('COMMIT');return r}catch(e){await q.query('ROLLBACK').catch(()=>{});throw e}finally{q.release()}}
 async audit(q:Pool|PoolClient,a:OpsActor|null,action:string,id:string,hash:string|null){await q.query('INSERT INTO lead_campaign_audit(id,actor_id,action,campaign_id,fingerprint) VALUES($1,$2,$3,$4,$5)',[randomUUID(),a?.id??null,action,id,hash])}
 async shipping(q:Pool|PoolClient=this.pool){
  const r=await q.query("SELECT key,value FROM shop_settings WHERE key IN ('lead_shipping_policy','global_automatic_discount')");
  const settings=new Map(r.rows.map(x=>[x.key,x.value]));const {value,source}=resolveLeadShippingSettings(settings.get('lead_shipping_policy'),settings.get('global_automatic_discount'),this.now());
  return {...value,revision:campaignHash(value),source};
 }
 async save(a:OpsActor,input:unknown){this.admin(a);const c=campaignSchema.parse(input);await this.pool.query('INSERT INTO lead_campaigns(id,draft) VALUES($1,$2) ON CONFLICT(id) DO UPDATE SET draft=EXCLUDED.draft,tested_hash=NULL,updated_at=now()',[c.id,c]);await this.audit(this.pool,a,'draft.saved',c.id,campaignHash(c));return this.read(a,c.id)}
 async read(a:OpsActor,id?:string){this.admin(a);const r=await this.pool.query('SELECT * FROM lead_campaigns WHERE ($1::text IS NULL OR id=$1) ORDER BY updated_at DESC LIMIT 100',[id??null]);return {campaigns:r.rows.map(row=>({...row,mailVersion:row.published?approvedCampaignMailVersion(campaignSchema.parse(row.published),row.mail_approved_hash):null,mailApproved:!!row.published&&!!approvedCampaignMailVersion(campaignSchema.parse(row.published),row.mail_approved_hash)})),shipping:await this.shipping(),mailConfigured:!!this.options.mailReady?.()}}
 async check(a:OpsActor,id:string){this.admin(a);const r=await this.pool.query('SELECT draft FROM lead_campaigns WHERE id=$1',[id]);if(!r.rows[0])throw Error('campaign_missing');const c=campaignSchema.parse(r.rows[0].draft);const shipping=await this.shipping();if(Date.parse(c.end)<=this.now())throw Error('campaign_expired');
  // Deterministic checks of the exact selected config, without placing an order.
  const unsubscribe='https://www.369research.eu/kampagne/abmelden?token=synthetic';
  const samples=['confirm','code','reminder'] as const;for(const kind of samples)renderLeadCampaignMail(c,kind,{unsubscribe,confirm:'https://www.369research.eu/kampagne/bestaetigen?token=synthetic'},shipping.cold);
  const fingerprint=campaignHash({config:c,shippingRevision:shipping.revision,engineRevision:LEAD_ENGINE_REVISION});await this.pool.query('UPDATE lead_campaigns SET tested_hash=$2 WHERE id=$1',[id,fingerprint]);await this.audit(this.pool,a,'draft.checked',id,fingerprint);return {fingerprint,config:c,shipping,checks:['configuration','period','shipping_price','confirmation_template','code_template','reminder_template'],orderPlaced:false,mailSent:false};
 }
 async eligibleRecipients(q:Pool|PoolClient,id:string,range:{from?:string;until?:string}){
  const rows=(await q.query(`SELECT * FROM (SELECT DISTINCT ON(c.id) c.id AS contact_id,c.email,c.unsubscribed_at,r.id,r.marketing_requested,r.confirmed_at,r.created_at FROM lead_campaign_registrations r JOIN lead_campaign_contacts c ON c.id=r.contact_id WHERE r.campaign_id=$1 AND r.confirmed_at IS NOT NULL ORDER BY c.id,r.created_at DESC) latest WHERE marketing_requested AND unsubscribed_at IS NULL AND ($2::timestamptz IS NULL OR created_at>=$2) AND ($3::timestamptz IS NULL OR created_at<$3) ORDER BY contact_id LIMIT 501`,[id,range.from??null,range.until??null])).rows;
  if(rows.length>500)throw Error('campaign_recipient_limit');return rows.map(r=>({id:r.id,contactId:r.contact_id,email:r.email}));
 }
 async prepareFollowup(a:OpsActor,input:{id:string;template:'invite'|'reminder';from?:string;until?:string}){
  this.admin(a);const r=(await this.pool.query('SELECT * FROM lead_campaigns WHERE id=$1',[input.id])).rows[0];if(!r?.published||r.paused)throw Error('campaign_mail_not_approved');
  const c=campaignSchema.parse(r.published);if(!approvedCampaignMailVersion(c,r.mail_approved_hash))throw Error('campaign_mail_not_approved');if(input.template==='reminder'&&!campaignActive(c,this.now()))throw Error('campaign_expired');
  const range={from:input.from,until:input.until},recipients=await this.eligibleRecipients(this.pool,c.id,range);if(!recipients.length)throw Error('campaign_no_eligible_contacts');
  const shipping=await this.shipping();const mailPreview=renderLeadCampaignMail(c,input.template,{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=TEST'},shipping.cold);
  const before={published:r.published,publishedHash:r.published_hash,promo:r.promo_id?(await this.pool.query('SELECT id,code,percentage,is_active,valid_from,valid_until,description FROM promo_codes WHERE id=$1',[r.promo_id])).rows[0]??null:null};
  const checkedHash=campaignHash({config:c,shippingRevision:shipping.revision,engineRevision:LEAD_ENGINE_REVISION});const fingerprint=campaignHash({checkedHash,before});const previewId=randomUUID();
  const pack={kind:'followup',config:c,shipping,checkedHash,before,recipients,range,template:input.template};
  await this.pool.query(`INSERT INTO lead_campaign_approvals(id,actor_id,kind,campaign_id,fingerprint,package,expires_at) VALUES($1,$2,'followup',$3,$4,$5,$6)`,[previewId,a.id,c.id,fingerprint,pack,new Date(this.now()+300000)]);
  return {previewId,fingerprint,package:pack,confirmation:'VERSAND AN '+recipients.length+' KONTAKTE',mailPreview,expiresAt:new Date(this.now()+300000).toISOString()};
 }
 async prepareShipping(a:OpsActor,id:string,cold:number){
  this.admin(a);z.number().int().positive().max(100000).parse(cold);const p=await this.prepare(a,id,'test',{to:'synthetic@example.test',template:'code'});
  const pack={...p.package,kind:'shipping',nextShipping:{cold,standard:p.package.shipping.standard}};delete pack.test;
  await this.pool.query("UPDATE lead_campaign_approvals SET kind='shipping',package=$2 WHERE id=$1",[p.previewId,pack]);
  return {...p,package:pack,confirmation:'KUEHLVERSAND '+(cold/100).toFixed(2),mailPreview:null};
 }
 async approvalView(a:OpsActor,id:string){this.admin(a);const p=(await this.pool.query('SELECT * FROM lead_campaign_approvals WHERE id=$1 AND actor_id=$2',[id,a.id])).rows[0];if(!p)throw Error('campaign_approval_missing');const c=campaignSchema.parse(p.package.config),template=p.package.test?.template==='flow'?'confirm':p.package.test?.template??p.package.template??'code';const mail=renderLeadCampaignMail(c,template,{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=TEST',confirm:'https://www.369research.eu/kampagne/bestaetigen?token=TEST'},p.package.shipping.cold);if(p.kind==='test')mail.subject='[TEST] '+mail.subject;return {mailPreview:mail};}
 async prepare(a:OpsActor,id:string,kind:'publish'|'mail'|'test',test?:{to:string;template:'confirm'|'code'|'invite'|'reminder'|'flow'}){
  this.admin(a);const r=(await this.pool.query('SELECT * FROM lead_campaigns WHERE id=$1',[id])).rows[0];if(!r)throw Error('campaign_missing');const config=campaignSchema.parse(kind==='publish'||kind==='test'?r.draft:r.published);const shipping=await this.shipping();
  const fingerprint=campaignHash({config,shippingRevision:shipping.revision,engineRevision:LEAD_ENGINE_REVISION});if(kind==='publish'&&fingerprint!==r.tested_hash)throw Error('campaign_not_checked');
  if(kind==='mail'&&(r.paused||!r.published_hash))throw Error('campaign_not_live');
  const before={published:r.published,publishedHash:r.published_hash,promo:r.promo_id?(await this.pool.query('SELECT id,code,percentage,is_active,valid_from,valid_until,description FROM promo_codes WHERE id=$1',[r.promo_id])).rows[0]??null:null};
  const checkedHash=fingerprint;const approvalFingerprint=campaignHash({checkedHash,before,...(kind==='mail'?{mailHash:campaignMailHash(config)}:{})});
  const payload:any={config,shipping,kind,before,checkedHash,...(kind==='mail'?{mailTemplateVersion:'v2',mailHash:campaignMailHash(config),confirmationWithMarketing:renderLeadCampaignMail(config,'confirm',{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=TEST',confirm:'https://www.369research.eu/kampagne/bestaetigen?token=TEST',marketingRequested:true},shipping.cold)}:{}),...(kind==='test'?{mailTemplateVersion:'v2',mailHash:campaignMailHash(config)}:{}),...(test?{test:{to:emailSchema.parse(test.to),template:z.enum(['confirm','code','invite','reminder','flow']).parse(test.template)}}:{})};
  if(kind==='test'&&!payload.test)throw Error('campaign_recipient_required');
  const previewId=randomUUID();await this.pool.query('INSERT INTO lead_campaign_approvals(id,actor_id,kind,campaign_id,fingerprint,package,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[previewId,a.id,kind,id,approvalFingerprint,payload,new Date(this.now()+300000)]);
  const expected=kind==='publish'?'KAMPAGNE '+config.code:kind==='mail'?'MAILVERSAND '+config.code:(payload.test.template==='flow'?'TESTABLAUF MIT 2 MAILS AN ':'TESTMAIL AN ')+payload.test.to;
  return {previewId,fingerprint:approvalFingerprint,package:payload,confirmation:expected,expiresAt:new Date(this.now()+300000).toISOString(),mailPreview:renderLeadCampaignMail(config,test?.template==='flow'?'confirm':test?.template??'code',{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=TEST',confirm:'https://www.369research.eu/kampagne/bestaetigen?token=TEST'},shipping.cold)};
 }
 async execute(a:OpsActor,input:{previewId:string;confirmation:string}){
  this.admin(a);return this.tx(async q=>{
   const p=(await q.query('SELECT * FROM lead_campaign_approvals WHERE id=$1 AND actor_id=$2 FOR UPDATE',[z.string().uuid().parse(input.previewId),a.id])).rows[0];if(!p)throw Error('campaign_approval_missing');if(p.consumed_at)return p.result;if(+new Date(p.expires_at)<=this.now())throw Error('campaign_approval_expired');
   const c=campaignSchema.parse(p.package.config),r=(await q.query('SELECT * FROM lead_campaigns WHERE id=$1'+(p.kind==='shipping'?'':' FOR UPDATE'),[c.id])).rows[0];if(!r)throw Error('campaign_missing');
   if(p.kind==='shipping')await q.query("SELECT pg_advisory_xact_lock(hashtext('lead-shipping-policy'))");
   const shipping=await this.shipping(q);const current=campaignSchema.parse(['mail','followup'].includes(p.kind)?r.published:r.draft);const checkedHash=campaignHash({config:current,shippingRevision:shipping.revision,engineRevision:LEAD_ENGINE_REVISION});const before={published:r.published,publishedHash:r.published_hash,promo:r.promo_id?(await q.query('SELECT id,code,percentage,is_active,valid_from,valid_until,description FROM promo_codes WHERE id=$1'+(p.kind==='publish'?' FOR UPDATE':''),[r.promo_id])).rows[0]??null:null};if(['mail','test'].includes(p.kind)&&(p.package.mailTemplateVersion!=='v2'||p.package.mailHash!==campaignMailHash(current)))throw Error('campaign_approval_stale');if(campaignHash({checkedHash,before,...(p.kind==='mail'?{mailHash:campaignMailHash(current)}:{})})!==p.fingerprint)throw Error('campaign_approval_stale');
   const expected=p.kind==='publish'?'KAMPAGNE '+c.code:p.kind==='mail'?'MAILVERSAND '+c.code:p.kind==='followup'?'VERSAND AN '+p.package.recipients.length+' KONTAKTE':p.kind==='shipping'?'KUEHLVERSAND '+(p.package.nextShipping.cold/100).toFixed(2):(p.package.test.template==='flow'?'TESTABLAUF MIT 2 MAILS AN ':'TESTMAIL AN ')+p.package.test.to;if(input.confirmation!==expected)throw Error('campaign_confirmation_mismatch');
   let result:any;
   if(p.kind==='publish'){
    if(p.package.checkedHash!==r.tested_hash||Date.parse(c.end)<=this.now())throw Error('campaign_not_checked');
    await q.query("SELECT pg_advisory_xact_lock(hashtext('lead-campaign-publish'))");
    const other=await q.query('SELECT id FROM lead_campaigns WHERE id<>$1 AND NOT paused AND published IS NOT NULL',[c.id]);if(other.rows.length)throw Error('campaign_other_active');
    const existing=(await q.query('SELECT * FROM promo_codes WHERE code=$1 FOR UPDATE',[c.code])).rows[0];
    if(existing&&existing.id!==r.promo_id)throw Error('campaign_code_conflict');
    if(r.published&&r.published.code!==c.code)throw Error('campaign_live_code_immutable');
    const description=campaignDescription(c);
    let promoId=existing?.id;
    if(existing)await q.query("UPDATE promo_codes SET percentage=$2,description=$3,valid_from=$4,valid_until=$5,valid_until_exact=1,is_active=1,updated_at=now() WHERE id=$1",[promoId,c.percent.toFixed(2),description,new Date(c.start),new Date(c.end)]);
    else promoId=(await q.query("INSERT INTO promo_codes(code,discount_type,percentage,fixed_amount,min_order,max_uses,current_uses,valid_from,valid_until,valid_until_exact,description,is_active) VALUES($1,'percent',$2,0,0,0,0,$3,$4,1,$5,1) RETURNING id",[c.code,c.percent.toFixed(2),new Date(c.start),new Date(c.end),description])).rows[0].id;
    await q.query("UPDATE lead_campaign_outbox SET state='held',updated_at=now() WHERE campaign_id=$1 AND campaign_hash<>$2 AND state='pending' AND kind<>'test'",[c.id,campaignHash(c)]);
    await q.query('UPDATE lead_campaigns SET published=$2,published_hash=$3,mail_approved_hash=CASE WHEN published_hash=$3 THEN mail_approved_hash ELSE NULL END,paused=false,promo_id=$4 WHERE id=$1',[c.id,c,campaignHash(c),promoId]);result={published:true,campaignId:c.id,configHash:campaignHash(c),mailEnabled:!!approvedCampaignMailVersion(c,r.mail_approved_hash)};
   }else if(p.kind==='shipping'){
    await q.query("SELECT pg_advisory_xact_lock(hashtext('lead-shipping-policy'))");
    await q.query("INSERT INTO shop_settings(key,value) VALUES('lead_shipping_policy',$1) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()",[JSON.stringify(p.package.nextShipping)]);
    const raw=(await q.query("SELECT value FROM shop_settings WHERE key='global_automatic_discount' FOR UPDATE")).rows[0]?.value;
    if(raw){const old=typeof raw==='string'?JSON.parse(raw):raw;await q.query("UPDATE shop_settings SET value=$1,updated_at=now() WHERE key='global_automatic_discount'",[JSON.stringify({...old,coldShippingSurcharge:p.package.nextShipping.cold/100})]);}
    result={shippingUpdated:true,shipping:await this.shipping(q)};
   }else if(p.kind==='followup'){
    if(r.paused||!approvedCampaignMailVersion(c,r.mail_approved_hash))throw Error('campaign_mail_not_approved');
    const recipients=await this.eligibleRecipients(q,c.id,p.package.range);if(campaignHash(recipients)!==campaignHash(p.package.recipients))throw Error('campaign_recipients_changed');
    if(p.package.template==='reminder'&&!campaignActive(c,this.now()))throw Error('campaign_expired');
    const jobs:string[]=[];for(const recipient of recipients){const id=randomUUID();const mail=renderLeadCampaignMail(c,p.package.template,{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token='+this.unsubscribeToken(recipient.contactId)},shipping.cold);await this.queue(q,{id,campaignId:c.id,hash:campaignHash(c),kind:p.package.template,to:recipient.email,mail,approval:p.id,registrationId:recipient.id});jobs.push(id);}
    result={queued:true,recipientCount:recipients.length,jobIds:jobs};
   }else if(p.kind==='mail'){
    if(r.paused||!r.published_hash)throw Error('campaign_not_live');
    if(!this.options.mailReady?.())throw Error('campaign_mail_unavailable');
    // Pending, never-attempted confirmations keep the exact token and recipient;
    // update their approved copy atomically with the new template authorization.
    const pending=(await q.query("SELECT o.*,r.marketing_requested FROM lead_campaign_outbox o JOIN lead_campaign_registrations r ON r.id=o.registration_id WHERE o.campaign_id=$1 AND o.campaign_hash=$2 AND o.kind='confirm' AND o.state='pending' FOR UPDATE OF o",[c.id,campaignHash(c)])).rows;
    for(const job of pending){const payload=openCampaignPayload(job.payload_sealed,this.options.secret);if(campaignHash(payload)!==job.payload_hash)throw Error('campaign_payload_changed');
      const confirm=payload.text.match(/https:\/\/www\.369research\.eu\/kampagne\/bestaetigen\?token=[A-Za-z0-9_-]+/)?.[0];
      const unsubscribe=payload.text.match(/https:\/\/www\.369research\.eu\/kampagne\/abmelden\?token=[A-Za-z0-9_-]+/)?.[0];if(!confirm||!unsubscribe)throw Error('campaign_payload_changed');
      const rendered=renderLeadCampaignMail(c,'confirm',{confirm,unsubscribe,marketingRequested:job.marketing_requested},shipping.cold,'v2');
      const next={to:payload.to,subject:rendered.subject,text:rendered.text,html:rendered.html};await q.query("UPDATE lead_campaign_outbox SET payload_hash=$2,payload_sealed=$3,updated_at=now() WHERE id=$1 AND state='pending'",[job.id,campaignHash(next),sealCampaignPayload(next,this.options.secret)]);
    }
    await q.query('UPDATE lead_campaigns SET mail_approved_hash=$2 WHERE id=$1',[c.id,campaignMailHash(c)]);result={mailApproved:true,campaignId:c.id,configHash:campaignHash(c)};
   }else{
    if(!this.options.mailReady?.())throw Error('campaign_mail_unavailable');const jobId=randomUUID(),to=p.package.test.to;const unsub='https://www.369research.eu/kampagne/abmelden?token=TEST';let confirm='https://www.369research.eu/kampagne/bestaetigen?token=TEST';
    if(p.package.test.template==='flow'){const token=randomBytes(32).toString('base64url'),testId=randomUUID();confirm='https://www.369research.eu/kampagne/bestaetigen?token='+token;await q.query('INSERT INTO lead_campaign_test_runs(id,campaign_id,campaign_hash,approval_preview,payload_sealed,token_hash,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)',[testId,c.id,campaignHash(c),p.id,sealCampaignPayload({config:c,to},this.options.secret),sha(token),new Date(this.now()+86400000)]);}
    const mail=renderLeadCampaignMail(c,p.package.test.template==='flow'?'confirm':p.package.test.template,{unsubscribe:unsub,confirm},shipping.cold);mail.subject='[TEST] '+mail.subject;
    await this.queue(q,{id:jobId,campaignId:c.id,hash:campaignHash(c),kind:'test',to,mail,approval:p.id});result={jobId,queued:true,test:true};
   }
   await q.query('UPDATE lead_campaign_approvals SET consumed_at=$2,result=$3 WHERE id=$1',[p.id,new Date(this.now()),result]);await this.audit(q,a,p.kind+'.approved',c.id,p.fingerprint);return result;
  });
 }
 async pause(a:OpsActor,id:string){this.admin(a);await this.tx(async q=>{const r=(await q.query('SELECT promo_id FROM lead_campaigns WHERE id=$1 FOR UPDATE',[id])).rows[0];if(!r)throw Error('campaign_missing');await q.query('UPDATE lead_campaigns SET paused=true,mail_approved_hash=NULL WHERE id=$1',[id]);await q.query("UPDATE lead_campaign_outbox SET state='held',updated_at=now() WHERE campaign_id=$1 AND state='pending' AND kind<>'test'",[id]);if(r.promo_id)await q.query('UPDATE promo_codes SET is_active=0,updated_at=now() WHERE id=$1',[r.promo_id]);await this.audit(q,a,'campaign.paused',id,null)});return {paused:true}}
 async live(id?:string,q:Pool|PoolClient=this.pool){const rows=(await q.query('SELECT c.*,p.code AS actual_code,p.percentage AS actual_percentage,p.is_active AS actual_active,p.valid_from AS actual_start,p.valid_until AS actual_end,p.description AS actual_description FROM lead_campaigns c JOIN promo_codes p ON p.id=c.promo_id WHERE NOT c.paused AND c.published IS NOT NULL AND ($1::text IS NULL OR c.id=$1)',[id??null])).rows;
  for(const row of rows){const c=campaignSchema.parse(row.published);if(campaignActive(c,this.now())&&row.actual_active===1&&row.actual_code===c.code&&Number(row.actual_percentage)===c.percent&&+new Date(row.actual_start)===Date.parse(c.start)&&+new Date(row.actual_end)===Date.parse(c.end)&&row.actual_description===campaignDescription(c))return {...row,config:c}}
  return null;
 }
 async pricing(){const row=await this.live();if(!row)return {campaign:null};const {code,groupUrl,...config}=row.config;return {campaign:{...config,configHash:row.published_hash},shipping:await this.shipping(),bannerEnabled:!!approvedCampaignMailVersion(row.config,row.mail_approved_hash),serverTime:new Date(this.now()).toISOString()}}
 async banner(){const row=await this.live();if(!row||!approvedCampaignMailVersion(row.config,row.mail_approved_hash))return {campaign:null};const {code,groupUrl,consentText,marketingText,...c}=row.config;return {campaign:{...c,configHash:row.published_hash,consentText,marketingText},shipping:await this.shipping(),serverTime:new Date(this.now()).toISOString()}}
 unsubscribeToken(contactId:string){return createHmac('sha256',this.options.secret).update('369-lead-unsubscribe-v1:'+contactId).digest('base64url')}
 async queue(q:Pool|PoolClient,x:{id:string;campaignId:string;hash:string;kind:string;to:string;mail:any;approval?:string;registrationId?:string}){
  const mail={to:x.to,subject:x.mail.subject,text:x.mail.text,html:x.mail.html};await q.query("INSERT INTO lead_campaign_outbox(id,registration_id,campaign_id,campaign_hash,kind,recipient_hash,payload_hash,payload_sealed,state,approval_preview) VALUES($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)",[x.id,x.registrationId??null,x.campaignId,x.hash,x.kind,sha(x.to),campaignHash(mail),sealCampaignPayload(mail,this.options.secret),x.approval??null]);
 }
 async signup(input:unknown){const x=z.object({campaignId:z.string().min(3).max(64),configHash:z.string().length(64),email:emailSchema,phone:z.string().trim().max(40).regex(/^[+0-9() .-]*$/).optional(),consent:z.literal(true),marketing:z.boolean().default(false),source:z.literal('shop_banner')}).strict().parse(input);
  const generic={message:'Wenn die Anfrage gültig ist, erhältst du eine Bestätigungsmail.'};await this.tx(async q=>{
   await q.query('SELECT id FROM lead_campaigns WHERE id=$1 FOR SHARE',[x.campaignId]);
   const live=await this.live(x.campaignId,q);if(!live||live.published_hash!==x.configHash||!approvedCampaignMailVersion(live.config,live.mail_approved_hash))throw Error('campaign_unavailable');
   const c=live.config;const cid=randomUUID(),unsubToken=this.unsubscribeToken(cid);
   const contact=(await q.query('INSERT INTO lead_campaign_contacts(id,email,phone,unsubscribe_hash) VALUES($1,$2,NULL,$3) ON CONFLICT(email) DO UPDATE SET email=EXCLUDED.email RETURNING *',[cid,x.email,sha(unsubToken)])).rows[0];
   const old=(await q.query('SELECT * FROM lead_campaign_registrations WHERE contact_id=$1 AND campaign_id=$2 AND campaign_hash=$3',[contact.id,c.id,x.configHash])).rows[0];
   if(old){if(old.confirmed_at||+new Date(old.expires_at)>this.now())return;const uncertain=(await q.query("SELECT id FROM lead_campaign_outbox WHERE registration_id=$1 AND kind='confirm' AND state IN ('sending','unknown') LIMIT 1",[old.id])).rows[0];if(uncertain)return;}
   const id=old?.id??randomUUID(),raw=randomBytes(32).toString('base64url'),tokenHash=sha(raw);const unsub=this.unsubscribeToken(contact.id);
   if(old){await q.query("UPDATE lead_campaign_outbox SET state='held',updated_at=now() WHERE registration_id=$1 AND kind='confirm' AND state='pending'",[old.id]);await q.query('UPDATE lead_campaign_registrations SET token_hash=$2,expires_at=$3,marketing_requested=$4,phone_requested=$5 WHERE id=$1',[id,tokenHash,new Date(this.now()+86400000),x.marketing,x.phone??null]);await this.audit(q,null,'lead.confirmation_reissued',c.id,x.configHash);}
   else await q.query('INSERT INTO lead_campaign_registrations(id,contact_id,campaign_id,campaign_hash,marketing_requested,consent_version,consent_text,marketing_text,source,token_hash,expires_at,created_at,phone_requested) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)',[id,contact.id,c.id,x.configHash,x.marketing,c.consentVersion,c.consentText,c.marketingText,x.source,tokenHash,new Date(this.now()+86400000),new Date(this.now()),x.phone??null]);
   const mail=renderLeadCampaignMail(c,'confirm',{confirm:'https://www.369research.eu/kampagne/bestaetigen?token='+raw,unsubscribe:'https://www.369research.eu/kampagne/abmelden?token='+unsub,marketingRequested:x.marketing},(await this.shipping(q)).cold,approvedCampaignMailVersion(c,live.mail_approved_hash)!);await this.queue(q,{id:randomUUID(),campaignId:c.id,hash:x.configHash,kind:'confirm',to:contact.email,mail,registrationId:id});
  });return generic;
 }
 async confirm(token:string){if(!/^[A-Za-z0-9_-]{43}$/.test(token))throw Error('campaign_token_invalid');return this.tx(async q=>{
  const r=(await q.query('SELECT r.*,c.email,c.unsubscribed_at FROM lead_campaign_registrations r JOIN lead_campaign_contacts c ON c.id=r.contact_id WHERE token_hash=$1 FOR UPDATE OF r',[sha(token)])).rows[0];if(!r){
   const t=(await q.query('SELECT * FROM lead_campaign_test_runs WHERE token_hash=$1 FOR UPDATE',[sha(token)])).rows[0];
   if(!t||t.confirmed_at||+new Date(t.expires_at)<=this.now())throw Error('campaign_token_invalid');
   const approval=(await q.query("SELECT id FROM lead_campaign_approvals WHERE id=$1 AND kind='test' AND consumed_at IS NOT NULL",[t.approval_preview])).rows[0];if(!approval)throw Error('campaign_token_invalid');
   const payload=openCampaignPayload(t.payload_sealed,this.options.secret),c=campaignSchema.parse(payload.config);const mail=renderLeadCampaignMail(c,'code',{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=TEST'},(await this.shipping(q)).cold);mail.subject='[TEST] '+mail.subject;
   await this.queue(q,{id:randomUUID(),campaignId:c.id,hash:t.campaign_hash,kind:'test',to:payload.to,mail,approval:t.approval_preview});await q.query('UPDATE lead_campaign_test_runs SET confirmed_at=$2 WHERE id=$1',[t.id,new Date(this.now())]);return {confirmed:true,test:true,code:c.code,end:c.end,dispatchNotice:campaignDispatchNotice(c.dispatch)};
  }
  if(r.confirmed_at||+new Date(r.expires_at)<=this.now())throw Error('campaign_token_invalid');
  const live=await this.live(r.campaign_id,q);if(!live||live.published_hash!==r.campaign_hash||!approvedCampaignMailVersion(live.config,live.mail_approved_hash))throw Error('campaign_unavailable');
  await q.query('UPDATE lead_campaign_registrations SET confirmed_at=$2 WHERE id=$1',[r.id,new Date(this.now())]);if(r.phone_requested)await q.query('UPDATE lead_campaign_contacts SET phone=$2 WHERE id=$1',[r.contact_id,r.phone_requested]);if(r.marketing_requested)await q.query('UPDATE lead_campaign_contacts SET unsubscribed_at=NULL WHERE id=$1 AND (unsubscribed_at IS NULL OR unsubscribed_at<$2)',[r.contact_id,r.created_at]);
  const c=live.config;const mail=renderLeadCampaignMail(c,'code',{unsubscribe:'https://www.369research.eu/kampagne/abmelden?token='+this.unsubscribeToken(r.contact_id)},(await this.shipping(q)).cold);await this.queue(q,{id:randomUUID(),campaignId:c.id,hash:r.campaign_hash,kind:'code',to:r.email,mail,registrationId:r.id});return {confirmed:true,code:c.code,end:c.end,dispatchNotice:campaignDispatchNotice(c.dispatch),campaignId:c.id,configHash:r.campaign_hash};
 })}
 async unsubscribe(token:string){if(!/^[A-Za-z0-9_-]{43}$/.test(token))return {unsubscribed:true};await this.tx(async q=>{const r=(await q.query('UPDATE lead_campaign_contacts SET unsubscribed_at=$2 WHERE unsubscribe_hash=$1 RETURNING id',[sha(token),new Date(this.now())])).rows[0];if(r)await q.query("UPDATE lead_campaign_outbox SET state='held',updated_at=now() WHERE state='pending' AND kind IN ('invite','reminder') AND registration_id IN(SELECT id FROM lead_campaign_registrations WHERE contact_id=$1)",[r.id]);});return {unsubscribed:true}}
 async leads(a:OpsActor,id:string){this.admin(a);return {leads:(await this.pool.query('SELECT r.id,c.email,c.phone,r.campaign_id,r.campaign_hash,r.created_at,r.confirmed_at,r.marketing_requested,c.unsubscribed_at,r.consent_version,r.source FROM lead_campaign_registrations r JOIN lead_campaign_contacts c ON c.id=r.contact_id WHERE r.campaign_id=$1 ORDER BY r.created_at DESC LIMIT 1000',[id])).rows,jobs:(await this.pool.query('SELECT id,kind,state,provider_id,error_code,created_at FROM lead_campaign_outbox WHERE campaign_id=$1 ORDER BY created_at DESC LIMIT 100',[id])).rows}}
 async dispatchOne(jobId?:string){
  if(!this.options.mailReady?.())return {state:'held'};
  const job=await this.tx(async q=>{
   const r=(await q.query("SELECT * FROM lead_campaign_outbox WHERE ($1::uuid IS NULL OR id=$1) AND state='pending' ORDER BY created_at FOR UPDATE SKIP LOCKED LIMIT 1",[jobId??null])).rows[0];if(!r)return null;
   if(r.kind==='test'){
    const approval=(await q.query("SELECT id FROM lead_campaign_approvals WHERE id=$1 AND kind='test' AND consumed_at IS NOT NULL",[r.approval_preview])).rows[0];if(!approval){await q.query("UPDATE lead_campaign_outbox SET state='held' WHERE id=$1",[r.id]);return null;}
   }else{
    const followup=r.approval_preview?(await q.query("SELECT id FROM lead_campaign_approvals WHERE id=$1 AND kind='followup' AND consumed_at IS NOT NULL",[r.approval_preview])).rows[0]:null;
    const archived=followup&&r.kind==='invite'?(await q.query('SELECT *,published AS config FROM lead_campaigns WHERE id=$1 AND NOT paused',[r.campaign_id])).rows[0]:null;
    const live=await this.live(r.campaign_id,q)||archived;if(!live||live.published_hash!==r.campaign_hash||!approvedCampaignMailVersion(live.config,live.mail_approved_hash)){await q.query("UPDATE lead_campaign_outbox SET state='held' WHERE id=$1",[r.id]);return null;}
    const reg=(await q.query('SELECT r.*,c.unsubscribed_at FROM lead_campaign_registrations r JOIN lead_campaign_contacts c ON c.id=r.contact_id WHERE r.id=$1',[r.registration_id])).rows[0];
    if(!reg||(r.kind==='confirm'&&(+new Date(reg.expires_at)<this.now()||reg.confirmed_at))||(r.kind!=='confirm'&&!reg.confirmed_at)||(['invite','reminder'].includes(r.kind)&&(!reg.marketing_requested||reg.unsubscribed_at))){await q.query("UPDATE lead_campaign_outbox SET state='held' WHERE id=$1",[r.id]);return null;}
   }
   await q.query("UPDATE lead_campaign_outbox SET state='sending',updated_at=now() WHERE id=$1",[r.id]);return r;
  });if(!job)return {state:'idle'};
  try{const payload=openCampaignPayload(job.payload_sealed,this.options.secret);if(campaignHash(payload)!==job.payload_hash)throw Error('campaign_payload_changed');const result=await this.options.send(payload,'369-campaign-'+job.id);if(!result.id||typeof result.id!=='string')throw Error('campaign_provider_unproven');await this.pool.query("UPDATE lead_campaign_outbox SET state='sent',provider_id=$2,payload_sealed=NULL,updated_at=now() WHERE id=$1 AND state='sending'",[job.id,result.id]);return {state:'sent',jobId:job.id};}
  catch(error){const state=error instanceof CampaignDeliveryRejected?'failed':'unknown',code=error instanceof CampaignDeliveryRejected?error.code:'delivery_unconfirmed';await this.pool.query("UPDATE lead_campaign_outbox SET state=$2,error_code=$3,updated_at=now() WHERE id=$1 AND state='sending'",[job.id,state,code]);return {state,jobId:job.id};}
 }
}
