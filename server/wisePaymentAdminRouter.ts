import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { router, protectedProcedure, middleware } from './trpc.js';
import { recordAdminMutation } from './adminChangeLogService.js';
import { assertWiseSetupPrincipal, getWiseCredentialStatus, saveWiseApiToken } from './wisePaymentConfig.js';
import { getWisePaymentStatus, setWisePaymentEnabled, runWisePaymentCycle, reconcileOpenWiseOrdersWithoutReceipt } from './wisePaymentService.js';

const wiseSetupProcedure = protectedProcedure.use(middleware(async ({ ctx, next }) => {
  await assertWiseSetupPrincipal(ctx.user);
  return next();
}));
function setupError(error: unknown): TRPCError {
  const message = error instanceof Error && /^WISE_[A-Z0-9_]+$/.test(error.message)
    ? error.message : 'WISE_CONFIGURATION_UNAVAILABLE';
  return new TRPCError({ code: 'PRECONDITION_FAILED', message });
}
/** No caller-supplied amounts/evidence or force-paid input; explicit catchup IDs are revalidated against Wise and locked current-open orders. */
export const wisePaymentAdminRouter = router({
  status: wiseSetupProcedure.query(async () => {
    try { return { ...(await getWisePaymentStatus()), credential: await getWiseCredentialStatus() }; }
    catch (error) { throw setupError(error); }
  }),
  configure: wiseSetupProcedure.input(z.object({ token: z.string().min(10).max(4096).refine(value => !/[\r\n]/.test(value), 'WISE_TOKEN_INVALID') }).strict()).mutation(async ({ ctx, input }) => {
    try {
      await saveWiseApiToken(input.token, ctx.user!.username);
      await recordAdminMutation({ path: 'wisePayment.configure', actor: ctx.user!.username, input: { configured: true } });
      return { configured: true, credential: await getWiseCredentialStatus() };
    } catch (error) { throw setupError(error); }
  }),
  setEnabled: wiseSetupProcedure.input(z.object({ enabled: z.boolean() }).strict()).mutation(async ({ ctx, input }) => {
    try {
      await setWisePaymentEnabled(input.enabled);
      await recordAdminMutation({ path: 'wisePayment.setEnabled', actor: ctx.user!.username, input });
      return await getWisePaymentStatus();
    } catch (error) { throw setupError(error); }
  }),
  runCycle: wiseSetupProcedure.input(z.object({}).strict().optional()).mutation(async () => {
    try { return await runWisePaymentCycle(); }
    catch (error) { throw setupError(error); }
  }),
  reconcileOpenWithoutReceipt: wiseSetupProcedure.input(z.object({ matches: z.array(z.object({ orderId: z.string().regex(/^369-[1-9]\d{0,12}$/), transferId: z.number().int().positive().safe() }).strict()).min(1).max(20) }).strict()).mutation(async ({ ctx, input }) => {
    try {
      const result = await reconcileOpenWiseOrdersWithoutReceipt(input.matches);
      await recordAdminMutation({ path: 'wisePayment.reconcileOpenWithoutReceipt', actor: ctx.user!.username, input: { matches: input.matches.map(match => ({ orderId: match.orderId, transferId: match.transferId })) } });
      return result;
    } catch (error) { throw setupError(error); }
  }),
});
