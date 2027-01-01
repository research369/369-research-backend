import {CAMPAIGN_MAIL_SENDER,CAMPAIGN_MAIL_REPLY_TO} from './leadCampaignPolicy.js';
import {ENV} from './env.js';
import {getPool} from './db.js';
import {LeadCampaignService,CampaignDeliveryRejected,type CampaignTransport} from './leadCampaignCore.js';
let service:LeadCampaignService|null=null;
export const sendLeadCampaignMail:CampaignTransport=async(mail,idempotencyKey)=>{
 if(!ENV.resendApiKey)throw Error('campaign_mail_unavailable');
 if(/@(example\.(?:test|invalid|com)|[^@]+\.(?:invalid|test))$/i.test(mail.to))throw Error('campaign_test_address_not_deliverable');
 const r=await fetch('https://api.resend.com/emails',{method:'POST',redirect:'error',signal:AbortSignal.timeout(10000),headers:{authorization:'Bearer '+ENV.resendApiKey,'content-type':'application/json','Idempotency-Key':idempotencyKey},body:JSON.stringify({from:CAMPAIGN_MAIL_SENDER,to:[mail.to],subject:mail.subject,text:mail.text,html:mail.html,reply_to:CAMPAIGN_MAIL_REPLY_TO})});
 if(!r.ok){if(r.status===401||r.status===403)throw new CampaignDeliveryRejected('provider_authorization_failed');if(r.status===429)throw new CampaignDeliveryRejected('provider_rate_limit');if(r.status>=400&&r.status<500)throw new CampaignDeliveryRejected('provider_rejected');throw Error('campaign_provider_unconfirmed');}
 const text=await r.text();if(text.length>100000)throw Error('campaign_provider_unconfirmed');const data=JSON.parse(text);if(typeof data?.id!=='string'||!data.id)throw Error('campaign_provider_unconfirmed');return {id:data.id};
};
export async function initialiseLeadCampaigns(testTransport?:{send:CampaignTransport;mailReady:()=>boolean}){
 if(testTransport&&process.env.NODE_ENV!=='test')throw Error('campaign_test_transport_forbidden');
 if(process.env.OPS_CAMPAIGNS_ENABLED!=='true')return null;
 const pool=await getPool();if(!pool)throw Error('campaign_database_unavailable');
 if(ENV.jwtSecret.length<32)throw Error('campaign_encryption_unavailable');
 const candidate=new LeadCampaignService(pool,{secret:ENV.jwtSecret,send:testTransport?.send??sendLeadCampaignMail,mailReady:testTransport?.mailReady??(()=>Boolean(ENV.resendApiKey))});await candidate.install();service=candidate;return service;
}
export function leadCampaigns(){if(!service)throw Error('campaign_not_enabled');return service}
export async function activeLeadCampaignPricing(){if(!service)return null;const live=await service.live();if(!live)return null;return {config:live.config,shipping:await service.shipping()}}
export function startLeadCampaignWorker(){
 if(!service)return()=>{};let busy=false;
 const tick=async()=>{if(busy)return;busy=true;try{await service?.dispatchOne()}catch{console.warn('[Lead-Campaign] dispatch unavailable')}finally{busy=false}};
 const timer=setInterval(()=>{void tick()},2000);timer.unref();return()=>clearInterval(timer);
}
