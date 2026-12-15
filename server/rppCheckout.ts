import { calculatePromoDiscount, roundMoney } from './kwkCheckoutPricing.js';

const CODE=/^RPP-[A-Z2-7]{4}(?:-[A-Z2-7]{4}){3}$/;
/** Separate attribution from a general promotion; retain the old single-code input. */
export function splitRppCheckoutCodes(input:{discountCode?:string|null;rppReferralCode?:string|null}) {
  const discount=input.discountCode?.trim().toUpperCase()||null;
  const dedicated=input.rppReferralCode?.trim().toUpperCase()||null;
  if(dedicated&&!CODE.test(dedicated)) throw Error('RPP_CODE_UNGUELTIG');
  const legacy=discount&&CODE.test(discount)?discount:null;
  if(legacy&&dedicated&&legacy!==dedicated) throw Error('RPP_CODE_WIDERSPRUCH');
  return {referralCode:dedicated||legacy,promotionCode:legacy?null:discount};
}
/** Follow the existing WaWi order: automatic discount -> promo -> referral benefit. */
export function calculateRppWelcomeDiscount(input:{subtotal:number;automaticDiscount:number;promotionDiscount:number;eligible:boolean}) {
  if(!input.eligible)return 0;
  return calculatePromoDiscount({subtotal:input.subtotal,items:[],promo:{discountType:'percent',percentage:10,fixedAmount:0},precedingProductDiscount:roundMoney(input.automaticDiscount+input.promotionDiscount)});
}
