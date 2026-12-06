# Reference / catalog data for a clean production start

Date: 2026-12-06  
Scope: inventory and proposed seed approach only. **Do not export live rows or run seeds in this batch.**

## Required catalog

| Dataset | Source of truth | Seed entrypoint | Notes |
|---|---|---|---|
| Explore taxonomy categories / skills / terms | `src/modules/taxonomy/bootstrap-taxonomy.ts` | `prisma/seed/taxonomy.ts` | English `nameEn` present. Keys are immutable. |
| Arabic taxonomy labels | Database `nameAr` columns | **Gap** — bootstrap intentionally leaves Arabic unset until an authoritative translation exists | Public explore can return Arabic when `nameAr` is populated |
| Other category sentinel | `taxonomy-ids` / bootstrap `OTHER` | Included in taxonomy seed | Must remain stable |
| Dev demo users / media / marketplace | `prisma/seed-dev.ts` | `npm run seed:dev` | **Not** for production. Requires `ALLOW_DEV_SEED=true`. |

## Seed gaps

1. **Arabic labels:** no reviewed `nameAr` pack is checked into the bootstrap catalog. Production Explore Arabic will be incomplete until a translation seed lands.
2. **Non-dev reference rows:** countries/currencies follow product rules in docs (`COMMERCIAL_MODEL.md`) rather than a large static table seed; confirm any remaining lookup tables before launch.
3. **Staff membership:** bootstrap is an operational script (`staff:provision-pending`), not catalog data. Production needs a deliberate first operator invite — not a copy of staging staff rows.

## Proposed reproducible catalog seed (future, reviewed)

1. Keep English taxonomy keys in `BOOTSTRAP_TAXONOMY` as the immutable identity.
2. Add a reviewed translation file, for example `prisma/seed/taxonomy.ar.json`, mapping `category.key` / `skill.key` → Arabic display strings.
3. Extend `taxonomySeedPlan` (or a sibling apply step) to upsert `nameAr` by key without deleting keys.
4. Run only against an empty or catalog-only database after migrations.
5. Review the Arabic pack in a PR (product + bilingual reviewer) before any hosted apply.
6. Never include users, posts, stories, messages, payments, device tokens, or audit rows in the catalog seed.

## Explicit non-goals for production seed

- No export from staging Postgres
- No Auth user copy
- No Storage object copy from staging buckets
- No `ALLOW_DEV_SEED` on Railway
