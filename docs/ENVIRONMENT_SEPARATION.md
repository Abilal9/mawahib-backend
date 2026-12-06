# Environment separation inventory (staging = current)

Date: 2026-12-06  
Scope: repository configuration and documentation. No cloud projects created or renamed. No credentials printed. No billing, DNS, or production activation.

Treat every currently shared live service as **staging**, even when a provider name contains “production.” Renaming a project does not isolate Auth, database, storage, credentials, or traffic.

## Current map (verified from code/docs; dashboards partly unverified)

| Component | Current identity | Consumers |
|---|---|---|
| Product Supabase | Project ref `mrtsjgrsponzqrzptymg` | Railway API, mobile `EXPO_PUBLIC_SUPABASE_*`, story media |
| Staff Supabase Auth | Project ref `rjqazivpwvhztgfbqjkq` | APD Pages build, API `STAFF_SUPABASE_*` |
| Railway API | Host `mawahib-backend-production.up.railway.app` | Mobile Release/Metro railway scripts, APD |
| APD | `admin.mawahib.io` via `mawahib-admin` Pages workflow | Staff operators |
| Mobile | Bundle id `com.mawahib.app` | iPhone X no-push Personal Team builds |

`NODE_ENV=production` on Railway means Nest production mode, **not** environment isolation. Use an explicit deploy label instead:

| Name | Purpose | Values |
|---|---|---|
| `MAWAHIB_DEPLOY_ENV` | Isolates which stack the API process belongs to | `staging` (current live) · `production` (future) · unset = treat as staging for docs |
| `NODE_ENV` | Nest/runtime mode only | `production` / `development` / `test` |

Do not infer isolation from Railway service names or Supabase project display names.

## Variable names (values omitted)

Backend (product): `DATABASE_URL`, `SUPABASE_PROJECT_ID`, `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `SUPABASE_SECRET_KEY`, `SUPABASE_JWT_JWKS_URL`, `SUPABASE_JWT_SECRET`, `CORS_ORIGINS`, `STAFF_SUPABASE_URL`, `STAFF_SUPABASE_JWKS_URL`, `PUSH_NOTIFICATIONS_ENABLED`, `ACCOUNT_DELETION_CLOSURE_ENABLED`, `PAYMENT_PROVIDER`, `ALLOW_DEV_SEED`, `MAWAHIB_DEPLOY_ENV`.

Mobile (public): `EXPO_PUBLIC_API_URL`, `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_PUBLISHABLE_KEY`, `MAWAHIB_API_TARGET`, `MAWAHIB_IOS_REMOTE_NOTIFICATIONS`, `MAWAHIB_APP_ENV`.

APD (build-time): `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`, `VITE_API_BASE_URL`, `VITE_APP_ENV`.

## Fail-closed dual-env shapes (repo prep only)

### Mobile (`MAWAHIB_APP_ENV`)

- Unset / `staging`: current behavior (local scripts may use localhost; railway scripts use the shared hosted API).
- `production`: build **must** set a non-localhost `EXPO_PUBLIC_API_URL` and production Supabase publishable URL. `app.config.js` throws if those are missing or point at localhost.
- Do not change the installed iPhone X identity or point it at a future production stack until explicitly authorized.

### Backend (`MAWAHIB_DEPLOY_ENV`)

- Documented label for operators and future monitoring tags.
- Production activation still requires a separate Supabase project, Railway service, credentials, and CORS origins — not a rename of the current service.

### APD (`VITE_APP_ENV`)

- Future production admin builds should bake an unmistakable env label and a distinct API/staff Auth pair.
- Current Pages workflow remains the staging destination.

## Feature flags (staging posture)

- Push sending: off unless `PUSH_NOTIFICATIONS_ENABLED=true`.
- Permanent deletion: off unless closure flags explicitly enabled.
- Payments: `PAYMENT_PROVIDER=mock`.
- Dev seed: must not be set on Railway.

## Decisions still needed from the owner

1. Production mobile bundle id / display name (so staging and production can coexist).
2. APD production hostname or Pages project.
3. Separate staff Auth project vs shared staff Auth with strict membership isolation.
4. Confirmation of Supabase/Railway plan capacity and Singapore region in dashboards.

## Outside this authorization

Creating production projects, billing changes, DNS changes, environment-setup migrations, production activation, rotating credentials, and changing the iPhone app’s environment or identity.

## Related decision log

### Stories views (2026-12-06)

- Historical viewer rows after a block follow post-likers: remain listed/counted with `profileNavigable=false`.
- Home story row is physical **left → right** in English and Arabic: Your story, unseen connections, then fully viewed connections (grey rings) at the right-hand end. The list forces LTR layout so RTL text direction does not reverse card order.
- Own story ring stays pink while stories exist; grey means fully viewed for peers.
