import {campaignDispatchNotice} from './leadCampaignDispatch.js';
import {readFileSync} from 'node:fs';
import { createHash } from 'node:crypto';
import { z } from 'zod';
const clean=z.string().trim().min(1).max(500).regex(/^[^\u0000-\u0008\u000b\u000c\u000e-\u001f]*$/);
export const campaignSchema=z.object({
 id:z.string().regex(/^[a-zA-Z0-9_-]{3,64}$/),name:clean.max(120),code:z.string().regex(/^[A-Z0-9_-]{3,50}$/),percent:z.number().finite().positive().max(100),
 start:z.string().datetime({offset:true}),end:z.string().datetime({offset:true}),dispatch:clean.max(80),
 threshold:z.number().int().min(0).max(10000000),basis:z.enum(['before','after']),regions:z.array(z.enum(['de','eu','ch'])).nonempty().default(['de','eu','ch']),
 stack:z.object({promo:z.boolean(),partner:z.boolean(),kwk:z.boolean(),automatic:z.boolean().default(false)}).strict(),usesPerCustomer:z.union([z.literal(0),z.literal(1)]),
 consentVersion:z.string().regex(/^[a-zA-Z0-9_.-]{1,60}$/),consentText:clean.max(500),marketingText:clean.max(500),
 groupUrl:z.string().url().refine(v=>{const u=new URL(v);return u.protocol==='https:'&&['chat.whatsapp.com','whatsapp.com','www.whatsapp.com'].includes(u.hostname)}).nullable().default(null),
}).strict().refine(v=>Date.parse(v.end)>Date.parse(v.start),'campaign_period_invalid');
export const CAMPAIGN_MAIL_SENDER='369 Research <noreply@mail.369research.eu>';
export const CAMPAIGN_MAIL_REPLY_TO='support@369research.eu';
export const LEAD_ENGINE_REVISION=createHash('sha256').update(['leadCampaignCore.ts','leadCampaignPolicy.ts','leadCampaignRuntime.ts','leadCampaignRoutes.ts','shippingDefaults.ts','orderRouter.ts','kwkCheckoutPricing.ts','globalAutomaticDiscountConfig.ts','leadCampaignDispatch.ts','orderDiscountMessageService.ts','emailService.ts'].map(f=>readFileSync(new URL('./'+f,import.meta.url),'utf8')).join('\n')).digest('hex');
export type LeadCampaignConfig=z.infer<typeof campaignSchema>;
export const campaignActive=(c:LeadCampaignConfig,at=Date.now())=>at>=Date.parse(c.start)&&at<Date.parse(c.end);
function stable(v:any):any{return v===null||typeof v!=='object'?v:Array.isArray(v)?v.map(stable):Object.fromEntries(Object.keys(v).sort().map(k=>[k,stable(v[k])]))}
export const campaignHash=(v:unknown)=>createHash('sha256').update(JSON.stringify(stable(JSON.parse(JSON.stringify(v))))).digest('hex');
export function campaignDescription(c:LeadCampaignConfig){return c.name+' | '+JSON.stringify({leadCampaign:{id:c.id,stack:c.stack,usesPerCustomer:c.usesPerCustomer,threshold:c.threshold,basis:c.basis,regions:c.regions}})}
export type LeadCampaignRules={id:string;stack:LeadCampaignConfig['stack'];usesPerCustomer:0|1;threshold:number;basis:'before'|'after';regions:Array<'de'|'eu'|'ch'>};
export function leadCampaignRules(description:unknown):LeadCampaignRules|null{
 if(typeof description!=='string'||!description.includes('"leadCampaign"'))return null;
 const start=description.indexOf('{');if(start<0)throw Error('KAMPAGNENREGEL_UNGUELTIG');
 try{return z.object({leadCampaign:z.object({id:z.string(),stack:z.object({promo:z.boolean(),partner:z.boolean(),kwk:z.boolean(),automatic:z.boolean()}).strict(),usesPerCustomer:z.union([z.literal(0),z.literal(1)]),threshold:z.number().int().min(0),basis:z.enum(['before','after']),regions:z.array(z.enum(['de','eu','ch']))}).strict()}).parse(JSON.parse(description.slice(start))).leadCampaign;}catch{throw Error('KAMPAGNENREGEL_UNGUELTIG')}
}
export function assertLeadCampaignCombination(r:LeadCampaignRules|null,facts:{partner:boolean;kwk:boolean;promotion:boolean}){
 if(!r)return;
 if(facts.partner&&!r.stack.partner||facts.kwk&&!r.stack.kwk||facts.promotion&&!r.stack.promo)throw Error('KAMPAGNENCODE_NICHT_KOMBINIERBAR');
}
export function campaignShipping(r:LeadCampaignRules,subtotal:number,afterDiscount:number,region:string,cold:boolean,coldCents:number,baseCents:number){
 if(!Number.isInteger(coldCents)||coldCents<=0)throw Error('KUEHLVERSANDPREIS_UNGEKLAERT');
 const eligible=(r.basis==='before'?subtotal:afterDiscount)>=r.threshold&&r.regions.includes(region as any);
 return (eligible?0:baseCents)+(cold?coldCents:0);
}
export const templateKinds=['confirm','code','invite','reminder'] as const;
export function renderLeadCampaignMail(c:LeadCampaignConfig,kind:typeof templateKinds[number],links:{confirm?:string;unsubscribe:string;marketingRequested?:boolean},coldCents:number,version:'v1'|'v2'='v2'){
 const end=new Intl.DateTimeFormat('de-DE',{timeZone:'Europe/Berlin',day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date(Date.parse(c.end)-1));
 const money=(cents:number)=>(cents/100).toLocaleString('de-DE',{style:'currency',currency:'EUR'});
 for(const link of [links.confirm,links.unsubscribe].filter(Boolean)) {const u=new URL(link!);if(u.origin!=='https://www.369research.eu'||!u.pathname.startsWith('/kampagne/'))throw Error('campaign_link_invalid')}
 const berlinEnd=new Intl.DateTimeFormat('de-DE',{timeZone:'Europe/Berlin',day:'2-digit',month:'2-digit',year:'numeric'}).format(new Date(c.end));
 const berlinTime=new Intl.DateTimeFormat('de-DE',{timeZone:'Europe/Berlin',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(c.end));
 const deadline='Bitte bestätige deine E-Mail-Adresse innerhalb von 24 Stunden nach der Anforderung, spätestens jedoch vor dem '+berlinEnd+' um '+berlinTime+' Uhr (deutscher Zeit). Danach kannst du den Aktionscode über diesen Link nicht mehr anfordern.';
 let subject:string,text:string;
 if(kind==='confirm'){if(!links.confirm)throw Error('campaign_link_missing');subject='Bitte bestätige deine E-Mail-Adresse';text='Du hast einen Aktionscode bei 369 Research angefordert.\n\nDein Hinweis zur Code-Anforderung: '+c.consentText+'\n\n'+(links.marketingRequested?'Du hast zusätzlich folgende freiwillige E-Mail-Einwilligung ausgewählt: '+c.marketingText:'Du hast keine zusätzliche Werbeeinwilligung ausgewählt. Die Code-Anforderung funktioniert auch ohne sie.')+'\n\nBitte bestätige deine E-Mail-Adresse und diese Auswahl über diesen Link:\n\n'+links.confirm+'\n\n'+(version==='v1'?'Der Link ist 24 Stunden gültig.':deadline)+' Falls du die Anfrage nicht gestellt hast, brauchst du nichts zu tun.';}
 else if(kind==='code'){subject='Dein Aktionscode: '+c.code;text='Dein Aktionscode lautet '+c.code+'.\n\n'+c.percent+' % Rabatt auf alle Produkte im Shop, gültig bis einschließlich '+end+'.\n\nKostenloser Standardversand ab '+money(c.threshold)+'. Kühlversand bleibt aufpreispflichtig; es gilt der im Checkout angezeigte aktuelle Aufpreis.\n\nhttps://www.369research.eu/';}
 else if(kind==='invite'){if(!c.groupUrl)throw Error('campaign_group_link_missing');subject='Komm in unsere WhatsApp-Gruppe';text='Wenn du möchtest, kannst du unserer WhatsApp-Gruppe beitreten:\n\n'+c.groupUrl+'\n\nDer Beitritt ist freiwillig.';}
 else{subject='Deine Aktion endet am '+end;text='Die Aktion '+c.name+' endet am '+end+'. Dein Code: '+c.code+'.\n\nhttps://www.369research.eu/';}
 text+='\n\n'+campaignDispatchNotice(c.dispatch);
 text+='\n\nE-Mail-Einstellungen / Abmelden: '+links.unsubscribe+'\n\n369 Research · Nur für Forschungszwecke.';
 const escape=(v:string)=>v.replace(/[&<>"']/g,x=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[x]!));
 const linked=text.split(/(https:\/\/[^\s]+)/g).map(part=>{
  if(!part.startsWith('https://'))return escape(part);
  try{const u=new URL(part);if(!['www.369research.eu','chat.whatsapp.com','whatsapp.com','www.whatsapp.com'].includes(u.hostname))return escape(part);
   const title=part===links.confirm?'E-Mail-Adresse bestätigen':part===links.unsubscribe?'E-Mail-Einstellungen / Abmelden':c.groupUrl===part?'Zur WhatsApp-Gruppe':'Zum Shop';
   return '<a href="'+escape(part)+'" style="display:inline-block;background:#0054dc;color:#fff;text-decoration:none;padding:10px 16px;border-radius:7px">'+title+'</a>';
  }catch{return escape(part)}
 }).join('');
 return {from:CAMPAIGN_MAIL_SENDER,replyTo:CAMPAIGN_MAIL_REPLY_TO,subject,text,html:'<!doctype html><html lang="de"><body style="margin:0;background:#f1f5fc;font:16px Arial;color:#183150"><div style="max-width:580px;margin:32px auto;background:#fff;border:1px solid #dce5f3;border-radius:16px;overflow:hidden"><div style="padding:0 20px;text-align:center;background:#fff"><img src="https://www.369research.eu/logo-369-blue.png" alt="369 Research" width="180" style="display:block;width:180px;height:auto;margin:0 auto"></div><div style="padding:15px 28px;background:#08275d;color:#fff;font-size:20px;font-weight:bold">369 RESEARCH</div><div style="padding:30px;line-height:1.75;white-space:pre-line">'+linked+'</div></div></body></html>',coldCents};
}

export function campaignMailHash(c:LeadCampaignConfig,version:'v1'|'v2'='v2'){const templates=(['confirm','code','reminder',...(c.groupUrl?['invite']:[])] as Array<typeof templateKinds[number]>).map(kind=>{const {coldCents,...mail}=renderLeadCampaignMail(c,kind,{confirm:'https://www.369research.eu/kampagne/bestaetigen?token=APPROVED_TEMPLATE',unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=APPROVED_TEMPLATE'},700,version);return {kind,...mail}});return campaignHash({config:c,templates,marketingConfirmation:renderLeadCampaignMail(c,'confirm',{confirm:'https://www.369research.eu/kampagne/bestaetigen?token=APPROVED_TEMPLATE',unsubscribe:'https://www.369research.eu/kampagne/abmelden?token=APPROVED_TEMPLATE',marketingRequested:true},700,version)});}

/** Each historical authorization is valid only for its own exact rendered template. */
export function approvedCampaignMailVersion(c:LeadCampaignConfig,hash:unknown):'v1'|'v2'|null {if(hash===campaignMailHash(c,'v2'))return 'v2';if(hash===campaignMailHash(c,'v1'))return 'v1';return null}
