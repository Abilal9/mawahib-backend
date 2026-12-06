# Production setup and rollback runbook (prep only)

Date: 2026-12-06  
Status: documentation for a future clean production stack. **Do not execute** create/rename/migrate/seed/activate steps from this file until a later authorized infrastructure batch.

Production starts empty. Do not copy staging users, sessions, content, messages, stories, financial records, device tokens, or audit history.

## What migrations reproduce vs provider configuration

| Concern | Migrations / repo | Provider dashboard / secrets |
|---|---|---|
| Domain schema (Prisma) | `prisma/migrations/*` via deliberate `prisma migrate deploy` | Target `DATABASE_URL` for the production Supabase Postgres |
| Taxonomy English catalog | `prisma/seed/taxonomy.ts` + bootstrap keys | Reviewed Arabic `nameAr` still required as a separate seed input |
| Storage buckets / RLS | Documented policies in repo docs; not auto-applied by Nest start | Create buckets, MIME limits, RLS in Supabase Storage |
| Product Auth | Redirect allow-list documented in UI `docs/AUTH.md` | Site URL, redirect URLs, email templates, providers |
| Staff Auth | Issuer separation enforced in `validateEnv` / `staff-realm` | Separate staff project (preferred) or owner-approved shared model |
| Nest runtime | Dockerfile + env validation | Railway service vars, CORS, feature flags |
| APD | Pages workflow shape | Distinct publish target + public `VITE_*` |

Nest start does **not** run migrations. Committing a migration does not apply it. There is no Railway pre-deploy migrate command today — keep it that way until an explicit production rollout procedure is authorized.

## Suggested production bootstrap order (future)

1. Create production product Supabase project (Auth + DB + Storage) in the intended region.
2. Create production staff Auth project (unless the owner explicitly chooses shared staff Auth with isolation rules).
3. Create production Railway API service (new service; do not rename the current staging host into “production”).
4. Set `MAWAHIB_DEPLOY_ENV=production` and production credentials only on that service.
5. Apply migrations deliberately against the production database.
6. Seed **catalog/reference** data only (taxonomy + required reference rows). No user/content copy.
7. Configure Auth redirects, email, storage buckets/policies, staff bootstrap membership.
8. Point a production mobile build (`MAWAHIB_APP_ENV=production`, bundle id `com.mawahib.app`) and a production APD origin at the new stack.
9. Leave push sending and permanent deletion disabled until separately authorized. Payments stay simulated until a real provider is authorized.

## Feature switches (keep disabled until authorized)

- `PUSH_NOTIFICATIONS_ENABLED` unset/false
- Account deletion closure flags unset/false
- `PAYMENT_PROVIDER=mock` with `ALLOW_SIMULATED_FINANCIAL_PROVIDERS=true` only for controlled tests
- `ALLOW_DEV_SEED` never set on hosted services

## Background cleanup

Story expiry cleanup, push delivery, and deletion runners follow Nest process scheduling. Confirm they are intentional on the production service after first boot. Do not assume staging cron/ops tokens transfer.

## Backups

- Prefer Supabase Pro daily backups (and PITR if purchased) on the production project.
- Railway image rollback is not a database rollback.
- Document the production backup retention in the owner dashboard after the project exists.

## Release controls

- GitHub autodeploy currently follows `main` for the **staging** Railway service and waits for CI.
- A future production service needs its own deploy trigger (separate Railway service / environment). Do not point the existing autodeploy at production credentials.
- APD production should use a distinct workflow or explicit environment protection — do not overwrite `admin.mawahib.io` as the production cutover.

## Rollback limitations

- **App image:** redeploy a known-good commit to the same service with current variables. Older images may embed obsolete assumptions; prefer source redeploy over ancient snapshots.
- **Database:** Prisma migrations are generally forward-only. Rolling back schema usually means a new forward migration or restore from backup. Restoring a backup loses newer data.
- **Mobile compatibility:** already-installed builds keep their baked API/Supabase endpoints. A production API change that breaks the staging-installed iPhone build is unacceptable while that build still targets staging. Production mobile identity (`com.mawahib.app`) should only switch endpoints when the production stack is ready; staging device builds should use a distinct staging bundle id once side-by-side installs are approved.
- **Auth/Storage:** provider settings are not reverted by git. Keep a written checklist of Auth URLs, templates, and bucket policies before changes.

## Verification checklist (after a future activation)

- [ ] Health `GET /api/v1/health` → ok / connected / configured on the production host
- [ ] `MAWAHIB_DEPLOY_ENV=production` present; staging project refs refused by boot checks
- [ ] Product and staff issuers differ; membership admits only the staff issuer
- [ ] Mobile production build refuses staging API/Supabase fingerprints
- [ ] APD production build refuses staging staff/API fingerprints
- [ ] Catalog seed applied; Arabic labels reviewed
- [ ] No staging user rows present
- [ ] Push sending and permanent deletion still off; payments still mock unless authorized otherwise
