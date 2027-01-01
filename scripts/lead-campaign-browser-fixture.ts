// Local, disposable browser acceptance harness. Never imported by the application.
import assert from 'node:assert/strict';
import express from 'express';
import cors from 'cors';
import {getPool} from '../server/db.js';
import {initialiseLeadCampaigns} from '../server/leadCampaignRuntime.js';
import {leadCampaignPublicRouter} from '../server/leadCampaignRoutes.js';
assert.equal(process.env.NODE_ENV,'test');assert.equal(process.env.DATABASE_URL,'postgresql://lead_local@127.0.0.1:56575/postgres');
const pool=await getPool();assert(pool);
await pool.query(`CREATE TABLE shop_settings(key text PRIMARY KEY,value text,updated_at timestamptz DEFAULT now());CREATE TABLE promo_codes(id serial PRIMARY KEY,code text UNIQUE,discount_type text,percentage numeric,fixed_amount numeric,min_order numeric,max_uses int,current_uses int,valid_from timestamp,valid_until timestamp,valid_until_exact int,description text,is_active int,updated_at timestamptz DEFAULT now());`);
const messages:any[]=[];
const service=await initialiseLeadCampaigns({mailReady:()=>true,send:async(mail)=>{assert.match(mail.to,/@example\.invalid$/);messages.push(mail);return {id:'synthetic-'+messages.length}}});assert(service);
const config={id:'synthetic-browser',name:'Neujahr 2027 · Testvorschau',code:'NEWME27',percent:27,start:'2027-01-01T00:00:00+01:00',end:'2027-01-07T00:00:00+01:00',dispatch:'07.01.2027',threshold:15000,basis:'before',regions:['de','eu','ch'],stack:{promo:false,partner:false,kwk:false,automatic:false},usesPerCustomer:1,consentVersion:'test',consentText:'Ich habe die Datenschutzhinweise zur Anforderung und Zustellung des Aktionscodes gelesen.',marketingText:'Ich möchte freiwillig weitere Aktionen per E-Mail erhalten. Ich kann diese Einwilligung jederzeit widerrufen.',groupUrl:null};
const actor={id:'11111111-1111-4111-8111-111111111111',username:'synthetic',role:'admin' as const};
await service.save(actor,config);await service.check(actor,config.id);
for(const kind of ['publish','mail'] as const){const p=await service.prepare(actor,config.id,kind);await service.execute(actor,{previewId:p.previewId,confirmation:p.confirmation})}
const app=express();app.use(cors({origin:'http://127.0.0.1:3400'}));app.use(express.json({limit:'16kb'}));app.use('/api/lead-campaigns',leadCampaignPublicRouter);
app.get('/__fixture/messages',(_req,res)=>res.json({synthetic:true,messages}));
app.get('/__fixture/state',async(_req,res)=>res.json({synthetic:true,...await service.leads(actor,config.id)}));
app.listen(3399,'127.0.0.1',()=>console.log('Synthetic browser fixture only: http://127.0.0.1:3399. No real mail transport.'));
