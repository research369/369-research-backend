import test from 'node:test';
import assert from 'node:assert/strict';
import {splitRppCheckoutCodes,calculateRppWelcomeDiscount} from './rppCheckout.js';
import {calculatePromoDiscount} from './kwkCheckoutPricing.js';
import {calculateAuthoritativeShopCheckoutPricing} from './shopCheckoutPricing.js';
import {checkoutFingerprint} from './priorityOrderIntegrity.js';
import {hasPartnerBenefitAttempt} from './customerPartnerBenefitBlock.js';
import {shouldKeepClientDiscountBreakdownSource} from './discountBreakdownRules.js';
const code='RPP-AAAA-BBBB-CCCC-DDDD';
test('legacy and dedicated recommendation contracts retain an independent promo',()=>{
 assert.deepEqual(splitRppCheckoutCodes({discountCode:code}),{referralCode:code,promotionCode:null});
 assert.deepEqual(splitRppCheckoutCodes({rppReferralCode:code.toLowerCase(),discountCode:' test15 '}),{referralCode:code,promotionCode:'TEST15'});
 assert.deepEqual(splitRppCheckoutCodes({rppReferralCode:code,discountCode:code}),{referralCode:code,promotionCode:null});
 assert.throws(()=>splitRppCheckoutCodes({rppReferralCode:'customer-controlled-id'}),/RPP_CODE_UNGUELTIG/);
 assert.throws(()=>splitRppCheckoutCodes({rppReferralCode:code,discountCode:'RPP-BBBB-BBBB-CCCC-DDDD'}),/RPP_CODE_WIDERSPRUCH/);
});
test('server promo then 10 percent welcome discounts preserve shipping and total',()=>{
 const promo=calculatePromoDiscount({subtotal:300,items:[],promo:{discountType:'percent',percentage:15,fixedAmount:0}});
 const welcome=calculateRppWelcomeDiscount({subtotal:300,automaticDiscount:0,promotionDiscount:promo,eligible:true});
 assert.equal(promo,45);assert.equal(welcome,25.5);
 const result=calculateAuthoritativeShopCheckoutPricing({subtotal:300,shipping:8,automaticGlobalDiscount:0,promotionDiscount:promo+welcome,partnerDiscount:0,partnerCreditUsed:0});
 assert.equal(result.totalDiscount,70.5);assert.equal(result.total,237.5);
 assert.equal(calculateRppWelcomeDiscount({subtotal:300,automaticDiscount:30,promotionDiscount:40.5,eligible:true}),22.95);
 assert.equal(calculateRppWelcomeDiscount({subtotal:300,automaticDiscount:0,promotionDiscount:45,eligible:false}),0);
 assert.equal(calculateRppWelcomeDiscount({subtotal:300,automaticDiscount:0,promotionDiscount:300,eligible:true}),0);
 assert.equal(calculateRppWelcomeDiscount({subtotal:0.05,automaticDiscount:0,promotionDiscount:0,eligible:true}),0.01);
});
test('referral input is bound to idempotency and cannot bypass benefit restrictions or fake provenance',()=>{
 assert.notEqual(checkoutFingerprint({rppReferralCode:code,discountCode:'TEST15'}),checkoutFingerprint({rppReferralCode:'RPP-BBBB-BBBB-CCCC-DDDD',discountCode:'TEST15'}));
 assert.equal(hasPartnerBenefitAttempt({customer:{},rppReferralCode:code}),true);
 assert.equal(shouldKeepClientDiscountBreakdownSource('rpp_referral',{hasResolvedPromotionCode:false,hasResolvedPublicPartnerCode:false,hasAuthenticatedPartnerSelfOrder:false}),false);
});
