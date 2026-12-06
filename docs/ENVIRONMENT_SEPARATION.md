# Environment separation inventory (staging = current)

Date: 2026-12-06  
Scope: repository configuration and documentation. No cloud projects created or renamed. No credentials printed. No billing, DNS, or production activation.

Treat every currently shared live service as **staging**, even when a provider name contains “production.” Renaming a project does not isolate Auth, database, storage, credentials, or traffic.

## Current map

| Component | Current identity | Consumers | Notes |
|---|---|---|---|
| Product Supabase | Project ref `mrtsjgrsponzqrzptymg` | Railway API, mobile `EXPO_PUBLIC_SUPABASE_*`, story media | Auth + Postgres + Storage |
| Staff Supabase Auth | Project ref `rjqazivpwvhztgfbqjkq` | APD Pages build, API `STAFF_SUPABASE_*` | Must stay a different issuer from product |
| Railway API | Host `mawahib-backend-production.up.railway.app` | Mobile Release/Metro railway scripts, APD | GitHub autodeploy on `main` after CI |
| APD | `admin.mawahib.io` via `mawahib-admin` Pages → `gh-pages` | Staff operators | Browser-only `VITE_*` |
| Mobile | Bundle id `com.mawahib.app` | iPhone X no-push Personal Team builds | Installed build still targets this shared stack |

`NODE_ENV=production` on Railway means Nest production mode, **not** environment isolation. Use an explicit deploy label instead:

| Name | Purpose | Values |
|---|---|---|
| `MAWAHIB_DEPLOY_ENV` | Isolates which stack the API process belongs to | `staging` (current live) · `production` (future) · unset = treat as staging |
| `NODE_ENV` | Nest/runtime mode only | `production` / `development` / `test` |
| `MAWAHIB_APP_ENV` | Mobile logical label | unset/`staging` · `production` (fail closed) |
| `VITE_APP_ENV` | APD logical label | unset/`staging` · `production` (fail closed) |

Do not infer isolation from Railway service names or Supabase project display names.

## Deployment relationships

```
mobile (Expo) --EXPO_PUBLIC_API_URL--> Railway Nest API --DATABASE_URL--> product Supabase Postgres
mobile --EXPO_PUBLIC_SUPABASE_*------> product Supabase Auth/Storage
APD (Pages) --VITE_API_BASE_URL------> Railway Nest API (staff routes)
APD --VITE_SUPABASE_*----------------> staff Supabase Auth
Nest --STAFF_SUPABASE_*--------------> staff issuer/JWKS + membership rows in product DB
```

Railway: GitHub autodeploy follows `main`, waits for CI, healthcheck `/api/v1/health`, no pre-deploy migrate. APD: push to `main` builds and publishes `gh-pages`.

## Variable names (values omitted)

Backend (product): `DATABASE_URL`, `SUPABASE_PROJECT_ID`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_JWKS_URL`, `SUPABASE_JWT_SECRET`, `CORS_ORIGINS`, `STAFF_SUPABASE_URL`, `STAFF_SUPABASE_JWKS_URL`, `PUSH_NOTIFICATIONS_ENABLED`, `ACCOUNT_DELETION_CLOSURE_ENABLED`, `PAYMENT_PROVIDER`, `ALLOW_DEV_SEED`, `MAWAHIB_DEPLOY_ENV`, optional ops read tokens (`OPS_*`).

Mobile (public only): `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `MAWAHIB_API_TARGET`, `MAWAHIB_IOS_REMOTE_NOTIFICATIONS`, `MAWAHIB_APP_ENV`.

APD (build-time public only): `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_API_BASE_URL`, `VITE_APP_ENV`.

## Fail-closed dual-env shapes

### Mobile (`MAWAHIB_APP_ENV`)

- Unset / `staging`: current behavior (local scripts may use localhost; railway scripts use the shared hosted API).
- `production`: `app.config.js` requires non-localhost API + Supabase URL and **refuses known staging API host / product project ref**. Rejects `EXPO_PUBLIC_*` names that look like server secrets.
- Check: `npm run check:app-env` in `mawahib-ui-prototype`.

### Backend (`MAWAHIB_DEPLOY_ENV`)

- Unset / `staging`: current shared Railway service keeps booting (including with staging project refs and `NODE_ENV=production`).
- `production`: `validateEnv` refuses localhost product URL/DB and known staging product/staff fingerprints. Staff issuer must still differ from product (`staff-realm`).
- Check: `npm run check:env-isolation`.
- Fingerprint helpers: `src/config/known-staging.ts` (safeguard only — not complete isolation).

### APD (`VITE_APP_ENV`)

- Unset / `staging`: current Pages workflow (`VITE_APP_ENV=staging` set explicitly).
- `production`: `scripts/assert-portal-env.mjs` refuses localhost and known staging staff/API fingerprints; build runs the assert first.
- Check: `npm run check:portal-env` in `mawahib-admin`.

## Authentication and secret boundaries

- Mobile/APD may only receive publishable Auth URLs/keys and the Nest public base URL.
- Nest alone holds `SUPABASE_SECRET_KEY`, `DATABASE_URL`, JWT secrets, and ops tokens.
- Product Auth and staff Auth must use different issuers/JWKS. Membership authorization is issuer-aware on the API.
- How to verify intended environment (manual): compare `SUPABASE_PROJECT_ID` / URLs, staff URL, Railway public host, and CORS origins against this inventory. URL validation alone does not prove Storage policies, Auth redirects, or backup settings.

## Feature flags (staging posture)

- Push sending: off unless `PUSH_NOTIFICATIONS_ENABLED=true`.
- Permanent deletion: off unless closure flags explicitly enabled.
- Payments: `PAYMENT_PROVIDER=mock`.
- Dev seed: must not be set on Railway.

## App identity plan (not applied to the installed phone)

| Role | Bundle id | Display name |
|---|---|---|
| **Production (reserved)** | `com.mawahib.app` | Mawahib |
| **Staging (proposed)** | `com.mawahib.app.staging` | Mawahib Staging |

Leave the installed iPhone X app and its signing configuration unchanged until a later authorized device batch.

## Proposed APD production destination (not applied)

- Keep `admin.mawahib.io` as staging.
- Propose a separate Pages project / hostname later (for example `admin-prod.mawahib.io` or equivalent) without changing DNS in this batch.

## Clean production start

Do not copy staging users, sessions, user content, messages, stories, financial records, device tokens, or audit history. Seed catalog/reference data only — see `REFERENCE_CATALOG.md`. Setup/rollback steps: `PRODUCTION_SETUP_RUNBOOK.md`.

## Decisions still needing owner approval

1. Confirm staging mobile id/display name `com.mawahib.app.staging` / “Mawahib Staging”.
2. Confirm production APD hostname / Pages project.
3. Separate staff Auth project vs shared staff Auth with strict membership isolation.
4. Confirmation of Supabase/Railway plan capacity and Singapore region in dashboards (CLI could not read plan/region metadata without a linked project / management tokens).

## Outside this authorization

Creating production projects, billing changes, DNS changes, environment-setup migrations, production activation, rotating credentials, and changing the iPhone app’s environment or identity.

## Stories freeze

Stories product work is frozen during environment preparation. The latest Stories extension remains pending manual acceptance and must not be reopened here.
