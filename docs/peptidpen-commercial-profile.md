# 369 Plug&Play Patrone — read-only commercial profile

This profile prepares prices only. It never authorizes or submits an order,
reserves inventory, changes a customer or invents a Travel Tube article/SKU.
`checkoutEnabled` remains false. The native `order.create` flow is unchanged.

## Authoritative inputs

- Exactly one active, shop-visible WaWi article per submitted SKU/shopProductId.
- Explicit category `369 Plug&Play Patrone`/`369 Plug&Play Patronen` (same normalized category matching as the frontend), including the categories array. Product names, generic peptide categories and legacy preparation options never qualify.
- Each sellable cartridge variant must resolve to its own unique WaWi identity, stock and sellingPrice. Ambiguous family references are rejected.
- Only those cartridges and the real `forscherpen` article may share this preview. No ordinary vials, topical products or arbitrary accessories.
- Prices come from the current article's sellingPrice. No fake baseline, old +15 preparation option or name-based price lookup. Integer-cent arithmetic rejects missing/invalid/sub-cent values.

## Terms

Cartridge quantity determines the tier: 15% at 5, 20% at 10, 25% at 20, 35% at 40. Following the previously specified whole-basket scope, the tier applies to merchandise including an added pen, not shipping. Pen-only purchases do not count toward tiers. No unrelated campaign/code/credit is stacked by this bounded preview.

One free Travel Tube per cartridge is returned as fulfilment metadata, not a fictional stock line. No cold-chain requirement or surcharge applies to this validated assortment. Country base rates reuse the existing shipping helper (DE8, EU15, CH18), not duplicated constants.

## Release limits

The endpoint runs under the existing database-enforced READ ONLY transaction.
The existing pen-only path continues through native checkout pricing. Only
explicitly marked new cartridge baskets use the new policy. The client cannot
choose a profile, price, preparation flag, discount or free-shipping term.

Before enabling actual orders, reuse this profile in the native transaction,
verify a real WaWi packing/Tube identity or approved packaging treatment,
persist the confirmed commercial snapshot, and test atomic stock, receipts,
payments and replay with isolated fixtures. Do not publish unverified cartridge
inventory into an old checkout and assume its legacy rules are compatible.
No live order tests, catalogue creation or production migration are authorized
by this read-only profile change.
