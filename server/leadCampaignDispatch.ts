import {sql} from 'drizzle-orm';
/** Shipment timing is a customer notice, never a financial discount or internal note. */
export const campaignDispatchNotice=(dispatch:string)=>'Versand erst ab '+dispatch+'.';
export async function readCampaignDispatchNotice(db:any,orderId:string):Promise<string|undefined>{
 if(process.env.OPS_CAMPAIGNS_ENABLED!=='true')return undefined;
 const result=await db.execute(sql`SELECT notice FROM lead_campaign_order_notices WHERE order_id=${orderId}`);
 const notice=result.rows?.[0]?.notice;return typeof notice==='string'&&notice.length<=200?notice:undefined;
}
