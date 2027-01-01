/** Existing unchanged shipping defaults. Live campaign overrides use one central setting. */
export const COLD_CHAIN_SHIPPING_SURCHARGE=7;
export const STANDARD_SHIPPING_CENTS={de:800,eu:1500,ch:1800} as const;
export function resolveLeadShippingSettings(centralRaw:unknown,globalRaw:unknown,at=Date.now()){
 const decode=(v:unknown):any=>typeof v==='string'?JSON.parse(v):v;
 let value:any={cold:Math.round(COLD_CHAIN_SHIPPING_SURCHARGE*100),standard:{...STANDARD_SHIPPING_CENTS}},source='existing_shipping_default';
 if(centralRaw){value=decode(centralRaw);source='central_setting';}
 else if(globalRaw){const g=decode(globalRaw);if(g.enabled&&g.expiresAt&&Date.parse(g.expiresAt)>at&&(!g.startsAt||Date.parse(g.startsAt)<=at)&&g.coldShippingSurcharge!=null){value.cold=Math.round(g.coldShippingSurcharge*100);source='active_global_setting';}}
 if(!Number.isInteger(value.cold)||value.cold<=0||value.cold>100000||!value.standard||(['de','eu','ch'] as const).some(k=>!Number.isInteger(value.standard[k])||value.standard[k]<0))throw Error('cold_shipping_unavailable');
 return {value:{cold:value.cold as number,standard:{de:value.standard.de as number,eu:value.standard.eu as number,ch:value.standard.ch as number}},source};
}
