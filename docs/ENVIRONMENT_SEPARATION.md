# Environment separation inventory (staging = current)

Date: 2026-12-06  
Scope: documentation only. No projects renamed or created. No credentials printed.

Treat every currently shared live service as **staging**, even when a provider name contains “production.” Renaming a project does not isolate Auth, database, storage, credentials, or traffic.

## Current map (verified from code/docs; dashboards partly unverified)

| Component | Current identity | Consumers |
|---|---|---|
| Product Supabase | Project ref `mrtsjgrsponzqrzptymg` | Railway API, mobile `EXPO_PUBLIC_SUPABASE_*`, story media |
| Staff Supabase Auth | Project ref `rjqazivpwvhztgfbqjkq` | APD Pages build, API `STAFF_SUPABASE_*` |
| Railway API | Host `mawahib-backend-production.up.railway.app` | Mobile Release/Metro railway scripts, APD |
| APD | `admin.mawahib.io` via `mawahib-admin` Pages workflow | Staff operators |
| Mobile | Bundle id `com.mawahib.app` | iPhone X no-push Personal Team builds |

`NODE_ENV=production` on Railway means Nest production mode, not environment isolation.

## Variable names (values omitted)

Backend (product): `DATABASE_URL`, `SUPABASE_PROJECT_ID`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_JWKS_URL`, `SUPABASE_JWT_SECRET`, `CORS_ORIGINS`, `STAFF_SUPABASE_URL`, `STAFF_SUPABASE_JWKS_URL`, `PUSH_NOTIFICATIONS_ENABLED`, `ACCOUNT_DELETION_CLOSURE_ENABLED`, `PAYMENT_PROVIDER`, `ALLOW_DEV_SEED`.

Mobile (public): `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `MAWAHIB_API_TARGET`, `MAWAHIB_IOS_REMOTE_NOTIFICATIONS`.

APD (build-time): `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_API_BASE_URL`.

## Feature flags (staging posture)

- Push sending: off unless `PUSH_NOTIFICATIONS_ENABLED=true`.
- Permanent deletion: off unless closure flags explicitly enabled.
- Payments: `PAYMENT_PROVIDER=mock`.
- Dev seed: must not be set on Railway.

## Next authorized prep steps (not started here)

1. Fail-closed dual-env config shapes in mobile/APD/API docs (no new cloud projects yet).
2. Bundle-id / APD destination naming decisions from the product owner.
3. Account-owner confirmation of Supabase/Railway plan capacity and Singapore region in dashboards.
4. Stop before creating production projects, renaming services, or rotating credentials.

## Related decision log (from Stories views work, 2026-12-06)

- Historical viewer rows after a block follow post-likers: remain listed/counted with `profileNavigable=false`.
- “Your story” stays out of connection-author sort; physical Home placement puts index 0 at the far right so fully viewed authors sit at the far left in EN and AR.
- Own story ring stays pink while stories exist; grey means fully viewed for peers.
