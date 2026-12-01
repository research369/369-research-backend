# Normal paid-order editing (2026-11-30)

Base: `3da2846c3321e3b5a6159e4d7c9d48a0b10c3d32`. Local worktree: `/home/ubuntu/369-order-edit-repair`, branch `fix/admin-booked-order-edit`. No deployment, production data change, commit or push was performed by this backend task.

## Behavior

`order.update` performs the normal edit in `updateOrderAtomically` (`server/orderEditService.ts`). Paid/Bunq markers alone do not block it. It still validates finite nonnegative cent-exact item/header amounts, locks the order, retains existing item IDs/timestamps/flags, and records stock/header/items plus a before/after amendment audit in one transaction. Identical replay is no-op, including concurrent identical payloads.

Pure increments of a legacy plain peptide row are delta-only: identify the exact original row ID, a unique exact catalog name (including dosage) or exact composed name with dosage-bound stock SKU, and exact active order sale evidence. Unchanged legacy rows with NULL articleId and all free/DIY components are left untouched; no whole-order stock reversal or new attribution. Later cancellation returns original plus delta sales exactly once via the existing return map. Missing/ambiguous history, compound-row increment, unproven replacement/removal still fail safely.

PaidAt, Bunq matching, payment method and status are not modified. `priority_order_actions` amendment evidence records prior/current totals, original paid-order total snapshot (not an independently verified receipt), original payment markers, item/discount snapshots, unconfirmed terms delta, and `paymentOrRefundInitiated:false`. Original invoices remain unchanged; their references/totals/HTML hashes bind the immutable archive to the amendment. No new invoice, payment/refund, email or other provider call occurs. The maintained historical paid status does not attest receipt of any added amount; the explicit amendment evidence separates this delta from confirmed payment history.

Booked Partner/KWK/referral links and used-credit inconsistencies remain protected. Existing helpers first-book or cancel; they cannot safely revalue an existing commission/redemption. Historical partner snapshot recalculation for still-unbooked valid terms uses the existing helper. Historical promotion snapshots are not revalidated against current campaign dates.

## Exact authorized order and normal endpoint

Admins retain ordinary edit access. The existing operations account (`id=2`, `username=product_manager`, `role=product_manager`) receives only an order-scoped `order_edit` grant for `369-11389`, from the additive mandatory permissions migration. DB account identity and an unrevoked matching order_id grant are checked per request. No role impersonation, other order grant, status/payment access or new UI is introduced. Migration replay preserves revocations. The original campaign check admits the new capability to keep mandatory migration replay compatible.

The parent can use its actual operations token on the existing tRPC `order.update` after separately authorized publication. Fetch latest `order.get`; send all original items with IDs, increment only row3059 quantity1 to2 (price70, NULL articleId retained), subtotal343, discount51.45, shipping8, total299.55, discountCodeNEWNOV15 and original15% promotion breakdown with amount51.45. Preserve all other item quantities/flags, including freeBACqty3. Additional terms amount59.50 is not automatically collected or recorded as received.

Alternatively a trusted, explicitly authorized maintenance caller with valid DB access may import `updateOrderAtomically(db,input,actualOperator)` without fabricating an admin principal; the same transaction, validations and audit apply. Do not call this unauthenticated from an external endpoint.

## Local regression commands

```sh
bash scripts/test-priority-integrity.sh --test-name-pattern='ACTUAL order.update|cancel|return|stock'
bash scripts/test-operations-permissions-cleanup.sh
```

These create reserved-port disposable local PostgreSQL clusters, sanitize provider configuration and block outbound fetch. Tests cover paid quantity increment +15% historical discount, only one delta movement, row/DIY metadata preservation, replay/concurrency, cancellation, item/audit failure rollback, immutable invoice evidence, amount validation, partner/KWK protections and scoped permission/revocation/identity checks. No production database is used.

## Verification results

- Disposable PostgreSQL order integrity/edit module: **34 passed, 0 failed**.
- Disposable PostgreSQL operations permissions/cleanup: **19 passed, 0 failed**.
- Campaign permission migration regression: **9 passed**, related historical promotion/config persistence regressions: **22 passed**, all zero failed.
- Existing partner credit arithmetic and item identity: **3 passed, 0 failed**.
- `git diff --check`: clean.
- `tsc --noEmit`: one pre-existing fresh-main dependency/import blocker, `server/internalBarcodeLabel.ts(1,20): TS2307 Cannot find module 'bwip-js/node'`. No errors in changed files. The shared original checkout is at an older commit without this file; its successful tsc is not a same-base comparison. The barcode file is unchanged and outside this patch.

Full logs are `/home/ubuntu/369-order-edit-priority-tests.log`, `/home/ubuntu/369-order-edit-operations-tests.log`, `/home/ubuntu/369-order-edit-campaign-tests.log`, `/home/ubuntu/369-order-edit-unit-tests.log`, and `/home/ubuntu/369-order-edit-typescript.log`.

## Parent integration verification

The normal frontend sends explicit historical `articleId:null`. The public input now accepts this and normalizes it to the existing absent-link representation; no historical catalog link is invented. Paid legacy increment, rollback, replay and invoice regression fixtures exercise this actual nullable contract. The frontend uses the real matching NEWNOV15 promotion snapshot, not a synthetic manual percent as a substitute.

The old test that expected paid edits to be blocked was replaced with a paid edit rollback assertion followed by a successful edit after the injected write failure clears. The package already declares `bwip-js`; its missing local install was restored outside the repository for same-base TypeScript verification, without manifest or lockfile changes. Final full regression and TypeScript evidence is stored privately in `/home/ubuntu/369-order-edit-20261130/`. Publish backend first, verify healthy Railway release, then publish the paired frontend through the existing GitHub/Netlify integration. No payment collection or customer message is authorized by this release.
