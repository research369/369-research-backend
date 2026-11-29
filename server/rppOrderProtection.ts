/** Until RPP payment, cancellation and reversal events exist, never silently
 * change/delete a committed RPP financial record. This does not affect legacy
 * orders. The server-only breakdown marker is not accepted by order.create. */
export function assertNoUnreconciledRppOrder(order: { discountBreakdown?: unknown }): void {
  if (Array.isArray(order.discountBreakdown)
    && order.discountBreakdown.some(row => row && typeof row === 'object' && row.source === 'rpp_discount')) {
    throw new Error('RPP_FINANCIAL_RECONCILIATION_UNAVAILABLE');
  }
}
