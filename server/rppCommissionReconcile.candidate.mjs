// Read-only, bounded diagnostic. Not a completeness watermark and not atomic
// across databases: concurrent writers can cause transient discrepancies.
import { isDeepStrictEqual } from 'node:util';
const ID=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
function id(x){if(typeof x!=='string'||!ID.test(x)) throw Error('INVALID_ID');return x;}
export function createTransportReconciler({enabled=false,outboxPool,inboxPool,scope,source,stores}={}) {
  if(enabled!==true) throw Error('RECONCILIATION_DISABLED');
  if(!outboxPool||!inboxPool||typeof outboxPool.query!=='function'||typeof inboxPool.query!=='function'||!scope||!Array.isArray(stores)||!stores.length) throw Error('INVALID_CONFIG');
  const sc=[id(scope.tenantId),id(scope.brandId),id(source)], allowed=stores.map(id);
  async function outboxPage({afterSeq='0',limit=100}={}) {
    if(typeof afterSeq!=='string'||!/^\d{1,18}$/.test(afterSeq)||!Number.isInteger(limit)||limit<1||limit>500) throw Error('INVALID_PAGE');
    const src=(await outboxPool.query(`SELECT seq::text,event_id,store_id,order_id,event_type,occurred_at,body,delivered_at,quarantined_at,attempts
      FROM rpp_commission_outbox_v1.events WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND store_id=ANY($4::text[]) AND seq>$5::bigint ORDER BY seq LIMIT $6`,[...sc,allowed,afterSeq,limit])).rows;
    if(!src.length) return {items:[],nextSeq:afterSeq};
    const dst=(await inboxPool.query(`SELECT event_id,store_id,order_id,type,occurred_at,payload,processed_at FROM rpp_commission_ingress_v1.inbox WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND event_id=ANY($4::text[])`,[...sc,src.map(x=>x.event_id)])).rows;
    const map=new Map(dst.map(x=>[x.event_id,x]));
    const items=src.map(x=>{
      const y=map.get(x.event_id); let status;
      if(!y) status=x.delivered_at?'acknowledged_but_missing':'not_received';
      else if(x.store_id!==y.store_id||x.order_id!==y.order_id||x.event_type!==y.type||new Date(x.occurred_at).toISOString()!==new Date(y.occurred_at).toISOString()||!isDeepStrictEqual(JSON.parse(x.body),y.payload)) status='content_conflict';
      else if(!x.delivered_at) status='received_ack_pending';
      else status=y.processed_at?'processed':'inbox_pending';
      return {seq:x.seq,eventId:x.event_id,status,quarantined:!!x.quarantined_at,attempts:x.attempts};
    });
    return {items,nextSeq:src.at(-1).seq};
  }
  async function inboxPage({afterEventId='',limit=100}={}) {
    if((afterEventId!==''&&!ID.test(afterEventId))||!Number.isInteger(limit)||limit<1||limit>500) throw Error('INVALID_PAGE');
    const dst=(await inboxPool.query(`SELECT event_id FROM rpp_commission_ingress_v1.inbox WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND store_id=ANY($4::text[]) AND event_id>$5 ORDER BY event_id LIMIT $6`,[...sc,allowed,afterEventId,limit])).rows;
    if(!dst.length) return {missingFromOutbox:[],nextEventId:afterEventId};
    const src=(await outboxPool.query(`SELECT event_id FROM rpp_commission_outbox_v1.events WHERE tenant_id=$1 AND brand_id=$2 AND source=$3 AND event_id=ANY($4::text[]) AND store_id=ANY($5::text[])`,[...sc,dst.map(x=>x.event_id),allowed])).rows;
    const seen=new Set(src.map(x=>x.event_id));
    return {missingFromOutbox:dst.filter(x=>!seen.has(x.event_id)).map(x=>x.event_id),nextEventId:dst.at(-1).event_id};
  }
  return Object.freeze({outboxPage,inboxPage});
}
