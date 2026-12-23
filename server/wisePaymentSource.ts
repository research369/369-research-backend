export const WISE_PAYMENT_SCOPE = Object.freeze({ profileId: 82107617, balanceId: 146183881, accountId: 1316379192, currency: 'EUR' });
export const WISE_PENDING_STATUSES = ['incoming_payment_waiting', 'incoming_payment_initiated', 'processing', 'funds_converted'] as const;
export const WISE_PAGE_SIZE = 100;
export const WISE_MAX_PAGES = 10;
export const WISE_LOOKBACK_DAYS = 14;
export type WiseTransfer = Record<string, any> & { id: number };
export interface WisePaymentSource {
  activities?(start: Date, end: Date): Promise<import('./wiseActivity.js').ActivityCredit[]>;
  validate(): Promise<void>;
  list(start: Date | null, end: Date, pendingOnly?: boolean, budget?: { pages: number }): Promise<WiseTransfer[]>;
  transfer(id: number): Promise<WiseTransfer>;
  account(id: number): Promise<any>;
}
export function euroCents(value: unknown): number | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value);
  if (!/^(0|[1-9]\d{0,9})(?:\.\d{1,2})?$/.test(text)) return null;
  const [whole, fraction = ''] = text.split('.');
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'));
  return Number.isSafeInteger(cents) ? cents : null;
}
/** One complete order number, with a known optional reference suffix.
 * Never infer from a name, an embedded substring, or a second order number. */
export function normalizeWiseOrderReference(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 256 || /[\p{Cc}\p{Cf}]/u.test(value)) return null;
  const reference = value.trim();
  const match = /^(?:[Vv][Zz]:? +)?369(?:-| )([1-9]\d{0,12})(?: +[\p{L}\p{M}][\p{L}\p{M} .’'\-]*)?$/u.exec(reference)
    // Wise returned this exact bank suffix shape on a confirmed incoming transfer.
    ?? /^369-([1-9]\d{0,12})\/MOB\.\d{3}\.UE\.POS\d{8}$/.exec(reference);
  return match ? `369-${match[1]}` : null;
}
/** Wise's legacy timestamp is UTC, not server-local time. Reject normalized dates. */
export function parseWiseCreated(value: unknown): Date | null {
  if (typeof value !== 'string') return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value) ? value.replace(' ', 'T') + 'Z' : value;
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(normalized)) return null;
  const date = new Date(normalized);
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== normalized.slice(0, 19)) return null;
  return date;
}
const exactScopeId = (value: unknown, expected: number) => value === expected || (typeof value === 'string' && value === String(expected));
export function isOwnWiseEuroBalance(account: any): boolean {
  const s = WISE_PAYMENT_SCOPE;
  return account?.id === s.accountId && (account.profile ?? account.profileId) === s.profileId
    && (account.profile === undefined || account.profile === s.profileId)
    && (account.profileId === undefined || account.profileId === s.profileId)
    && account.currency === s.currency && account.type === 'Balance' && account.isInternal === true && account.ownedByCustomer === true
    && exactScopeId(account.details?.targetProfile, s.profileId) && exactScopeId(account.details?.balanceId, s.balanceId)
    && exactScopeId(account.details?.balanceAccountProfileId, s.profileId) && exactScopeId(account.details?.balanceAccountBalanceId, s.balanceId);
}
/** No generic outgoing admission: only the live-confirmed standard own-balance route.
 * sourceAccount is a REFUND recipient, not evidence of the actual funding origin.
 * null rejects known other routes; the production allow-list is still essential. */
export function wiseTransferReviewReason(transfer: WiseTransfer, account: any, now: Date): string | null {
  if (!Number.isSafeInteger(transfer.id) || transfer.id <= 0) return 'invalid_transfer_id';
  if (transfer.business !== WISE_PAYMENT_SCOPE.profileId) return 'unexpected_profile';
  if (transfer.type !== 'standard') return 'unsupported_transfer_type';
  if (transfer.targetAccount !== WISE_PAYMENT_SCOPE.accountId || !isOwnWiseEuroBalance(account)) return 'unproven_own_balance';
  if (transfer.sourceAccount !== null || transfer.originalTransferId || transfer.originator || transfer.hasActiveIssues === true) return 'unsupported_route_or_issue';
  if (transfer.sourceCurrency !== 'EUR' || transfer.targetCurrency !== 'EUR') return 'currency_or_fx';
  const target = euroCents(transfer.targetValue), source = euroCents(transfer.sourceValue);
  if (target === null || target <= 0 || source !== target || (transfer.rate !== undefined && transfer.rate !== 1)) return 'amount_or_fx';
  const created = parseWiseCreated(transfer.created);
  if (!created || created > now) return 'invalid_or_future_created';
  if (!normalizeWiseOrderReference(transfer.details?.reference)) return 'invalid_full_reference';
  if (transfer.status !== 'outgoing_payment_sent') return WISE_PENDING_STATUSES.includes(transfer.status as any) ? 'pending_transfer' : 'unsupported_transfer_status';
  return null;
}
export function createWisePaymentSource(getToken: () => Promise<string | null>, fetcher: typeof fetch = fetch): WisePaymentSource {
  async function get(path: string) {
    const token = await getToken();
    if (!token) throw Error('wise_token_missing');
    const response = await fetcher(`https://api.wise.com/2026Q4${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error',
    });
    // Never forward response bodies or token-bearing request objects to diagnostics.
    if (!response.ok) throw Error(response.status === 401 || response.status === 403 ? 'wise_auth_denied' : 'wise_api_failed');
    const text = await response.text();
    if (text.length > 2_000_000) throw Error('wise_response_too_large');
    try { return JSON.parse(text); } catch { throw Error('wise_invalid_response'); }
  }
  return {
    async activities(start,end) {
      const { listActivityCredits } = await import('./wiseActivity.js');
      return listActivityCredits(get,start,end);
    },
    async validate() {
      if (!isOwnWiseEuroBalance(await get(`/accounts/${WISE_PAYMENT_SCOPE.accountId}`))) throw Error('wise_scope_validation_failed');
      // An account read alone does not establish transfer-read entitlement.
      const list = await get(`/transfers?profile=${WISE_PAYMENT_SCOPE.profileId}&limit=1&offset=0`);
      if (!Array.isArray(list) || list.some(t => t.business !== WISE_PAYMENT_SCOPE.profileId)) throw Error('wise_transfer_scope_invalid');
    },
    async list(start, end, pendingOnly = false, budget = { pages: 0 }) {
      const collected: WiseTransfer[] = [], seen = new Set<number>();
      for (let offset = 0; ; offset += WISE_PAGE_SIZE) {
        if (++budget.pages > WISE_MAX_PAGES) throw Error('wise_pagination_incomplete');
        const query = new URLSearchParams({ profile: String(WISE_PAYMENT_SCOPE.profileId), createdDateEnd: end.toISOString(), limit: String(WISE_PAGE_SIZE), offset: String(offset) });
        if (start) query.set('createdDateStart', start.toISOString());
        if (pendingOnly) query.set('status', WISE_PENDING_STATUSES.join(','));
        const page = await get(`/transfers?${query}`);
        if (!Array.isArray(page) || page.length > WISE_PAGE_SIZE) throw Error('wise_list_incomplete');
        for (const item of page) {
          if (!Number.isSafeInteger(item?.id) || item.id <= 0 || seen.has(item.id) || item.business !== WISE_PAYMENT_SCOPE.profileId) throw Error('wise_list_inconsistent');
          const created = parseWiseCreated(item.created);
          if (!created || created > end || (start && created < start) || (pendingOnly && !WISE_PENDING_STATUSES.includes(item.status))) throw Error('wise_filter_not_honored');
          seen.add(item.id); collected.push(item);
        }
        if (page.length < WISE_PAGE_SIZE) return collected;
      }
    },
    async transfer(id) {
      if (!Number.isSafeInteger(id) || id <= 0) throw Error('wise_invalid_transfer_id');
      const transfer = await get(`/transfers/${id}`);
      if (transfer?.id !== id) throw Error('wise_transfer_identity_invalid');
      return transfer;
    },
    account: id => get(`/accounts/${id}`),
  };
}
