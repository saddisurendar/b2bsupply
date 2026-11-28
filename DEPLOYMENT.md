# Cloud deployment preparation

The existing frontend is plain HTML/CSS/JavaScript, not React. There is no React/Vite build or JSX source. This preparation preserves the existing functionality and does not convert the frontend framework. It provides Render static asset hosting plus a Node.js web service and Neon PostgreSQL.

Required deployment changes, explained before implementation: create a public-asset-only build; configure the static site's external rewrite to Node; support system-trusted TLS certificates for Neon; exclude private local files from Git; provide an empty-target copy tool. No local database records are changed by building or configuring deployment files.

## Existing configuration

| Component | Existing implementation |
|---|---|
| Database | PostgreSQL through `pg`; `hotel.db` is a retained SQLite backup, not runtime storage |
| Local database | PostgreSQL 18 on 127.0.0.1:5433, credentials in ignored `.env` |
| Frontend | `index.html`, `supplier-login.html`, browser JS and CSS; dashboards receive the account role in server-generated HTML |
| Backend | `boot.js` -> `server.js`, Node's HTTP server |
| Existing start command | `npm start` |
| Added frontend build | `npm run build:frontend`, output `dist/` |
| API | Relative `/api/...` URLs in browser scripts |
| Authentication | HttpOnly, SameSite=Strict session cookie, Secure for HTTPS public URLs |
| CORS | No cross-origin API CORS headers; browser calls currently use the same origin |
| CSRF/origin checking | `database/security.js`, checks the configured `APP_PUBLIC_URL` |
| Schema deployment | `npm run db:migrate`; checksum-verified SQL migrations; startup verifies them |

## Architecture

Browser -> Render static site -> external rewrite -> Render Node web service -> Neon.

The static site serves the eight explicitly public JS/CSS/logo assets in `dist`. All other paths, including `/`, login, registration, dashboards, invitations and `/api/*`, are rewritten to the backend. The backend retains server-side dashboard role checks and HTML generation. There is intentionally no `dist/index.html`, which would bypass the backend root routing. Do not add a React-style `/* -> /index.html` fallback.

This is static CDN hosting for the existing assets, not a fully standalone React frontend. Moving HTML generation fully to the static site or converting to React would be a separate functional refactor.

The browser continues to use only the frontend origin. The backend sets host-only cookies without a Domain attribute. Keep SameSite=Strict; do not add wildcard CORS, cross-site cookies or credentials to frontend JavaScript. The frontend proxy must forward Set-Cookie responses and Cookie requests. Test this on Render staging before business use. Do not switch fetch calls to the backend hostname directly: that changes the authentication model.

Official references checked on 23 November 2026:

- https://render.com/docs/redirects-rewrites
- https://render.com/articles/how-to-proxy-analytics-through-your-own-domain
- https://render.com/docs/free
- https://render.com/docs/web-services
- https://neon.com/docs/introduction/plans
- https://neon.com/docs/connect/connect-from-any-app
- https://neon.com/docs/connect/connection-pooling

## 1. Check the local project in Windows PowerShell

```powershell
Set-Location -LiteralPath 'C:\Users\saddi\Downloads\b2b-supply-app'
node --version
npm.cmd --version
git --version
npm.cmd run check
npm.cmd run build:frontend
Get-ChildItem -LiteralPath '.\dist' -Name
npm.cmd test
```

The PostgreSQL integration tests require the existing local PostgreSQL server. Keep it running. Node 26.13.1 is pinned in `.node-version`; frontend build uses only Node built-ins. Backend installs omit development dependencies, so Render does not install or start embedded PostgreSQL.

If a command fails, resolve it before deploying. The generated `dist` directory must contain only the listed public assets. It must never contain `.env`, database files, backups or backend source.

## 2. Create a private GitHub repository and push source

Create an empty PRIVATE repository called `b2b-supplydesk` in GitHub. Do not initialize it with a README if you are following these commands. Replace OWNER below with your actual GitHub account or organization. Authenticate using Git Credential Manager's browser prompt. Do not put a token in the URL.

```powershell
git init -b main
git add .
npm.cmd run deploy:check-staged
git diff --cached --stat
git diff --cached --name-only
# Review staged files privately. Stop if any secret or business-data file appears.
git commit -m 'Prepare SupplyDesk for Render and Neon deployment'
git remote add origin 'https://github.com/OWNER/b2b-supplydesk.git'
git push -u origin main
```

The `.gitignore` excludes local credentials, local PostgreSQL data, SQLite copies, business-data backups, historical code backups, logs and generated build output. The staged-file check is a filename guard, not a complete secret scanner. Do not upload the project as an unfiltered ZIP.

These commands assume the current folder still has no Git repository. If `git status` already works, use that repository instead of reinitializing or replacing its remote.

## 3. Create Neon Free PostgreSQL

In the Neon Console:

1. Create a Free project named `b2b-supplydesk`.
2. Choose PostgreSQL 18 where available, and a region close to your intended Render backend region.
3. Use a fresh, empty database, for example `b2b_supply`.
4. Open Connect, choose the database owner's role, and select a DIRECT connection (disable pooling for this initial setup).
5. Keep this connection URL private. It is the migration credential, not the runtime credential.

The existing driver uses normal PostgreSQL TCP connections and supports Neon. For the first small deployment, direct endpoints with a pool of five avoid pooled-endpoint startup/session-parameter differences. A pooled endpoint is an optional later optimization to verify separately. TLS remains certificate-verified with `PGSSLROOTCERT=system`.

## 4. Copy the current PostgreSQL data into empty Neon

Keep local PostgreSQL available. Stop entering new data in the local app during the final copy/cutover. This is a point-in-time copy, not ongoing synchronization. Keep using the local database until the remote copy is verified; then choose one authoritative app for new writes.

The following command asks for the owner URL without displaying it or putting its value into PowerShell command history. It does not change `.env`.

```powershell
$b2bNeonSecret = Read-Host 'Paste the DIRECT Neon owner connection URL' -AsSecureString
$b2bNeonPointer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($b2bNeonSecret)
try {
    $env:NEON_MIGRATION_DATABASE_URL = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b2bNeonPointer)
    npm.cmd run db:cloud-copy -- --confirm-empty-neon
    if ($LASTEXITCODE -ne 0) { throw 'Cloud copy did not complete. Review the message before retrying.' }
}
finally {
    Remove-Item -LiteralPath Env:NEON_MIGRATION_DATABASE_URL -ErrorAction SilentlyContinue
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b2bNeonPointer)
    $b2bNeonSecret.Dispose()
}
```

The tool makes a local consistent backup, applies the existing migrations in Neon, refuses nonempty destination business tables, copies all records, verifies their contents including IDs/ownership, and creates a restricted `b2b_supplydesk_runtime` role. Source records are read only. Data and role changes use a target transaction. It writes runtime and migration URLs to ignored `.env.neon.local`, never to console output.

Open that file only in your private editor:

```powershell
notepad.exe '.\.env.neon.local'
```

Do not paste its contents into chat, logs, GitHub or frontend configuration. For Render, privately copy only the DATABASE_URL value. Keep the migration URL available only to deployment operators.

Do not run the old SQLite importer into Neon. The authoritative source is now PostgreSQL, and the current restore applies the existing schema. Do not edit applied migration SQL files or their checksums. A repeated cloud copy intentionally refuses an existing secret file/runtime role or nonempty destination. Investigate the target rather than dropping tables or clearing data.

## 5. Create the Render Free backend

In Render: New -> Web Service -> connect the private GitHub repository.

| Setting | Value |
|---|---|
| Name | `b2b-supplydesk-api`, or an available name |
| Runtime | Node |
| Root directory | Leave blank |
| Branch | `main` |
| Build command | `npm ci --omit=dev` |
| Start command | `npm start` |
| Instance type | Free |
| Health check | `/healthz` |

Set backend environment variables:

| Variable | Value |
|---|---|
| `DATABASE_URL` | Restricted runtime URL from `.env.neon.local` |
| `PGSSLROOTCERT` | `system` |
| `PGPOOL_MAX` | `5` |
| `PGCONNECT_TIMEOUT_MS` | `20000` |
| `LOCAL_POSTGRES` | `0` |
| `HOST` | `0.0.0.0` |
| `NODE_ENV` | `production` |
| `APP_PUBLIC_URL` | Initially the backend HTTPS URL; replace with the frontend URL in step 7 |

Let Render supply `PORT`; do not hardcode 3100. Never add `LOCAL_PG_PASSWORD`, the local `.env`, or `MIGRATION_DATABASE_URL` to the backend service. No migration command runs at startup. Neon must already have the migrations applied.

Copy the assigned backend URL. Example only: `https://YOUR-BACKEND.onrender.com`.

```powershell
$b2bBackendUrl = 'https://YOUR-BACKEND.onrender.com'
Invoke-RestMethod -Uri "$b2bBackendUrl/healthz"
```

Expected: `ready : True`. Free-service startup can be slow; retry after it finishes waking up.

## 6. Create the Render Free static site

Render: New -> Static Site -> connect the SAME repository.

| Setting | Value |
|---|---|
| Name | `b2b-supplydesk-web`, or an available name |
| Root directory | Leave blank |
| Branch | `main` |
| Build command | `npm run build:frontend` |
| Publish directory | `dist` |

Set a Redirects/Rewrites rule:

| Source | Destination | Action |
|---|---|---|
| `/*` | `https://YOUR-BACKEND.onrender.com/*` | Rewrite |

Replace YOUR-BACKEND with the actual assigned backend hostname. Use Rewrite, not Redirect. Existing dist resources are served by the static site; missing resources and application routes are forwarded to Node.

Add headers to `/*`: `Cache-Control: no-store`, `Referrer-Policy: no-referrer`, and `X-Content-Type-Options: nosniff`. No DATABASE_URL or other secret belongs on the static site. There is no VITE_API_URL or REACT_APP_API_URL in this application.

`render.yaml` supplies the equivalent two-service template. Its rewrite hostname is deliberately a placeholder: replace it before using a Blueprint. Manual creation above is easier for the first deployment because Render may assign a different hostname. If using a Blueprint instead, supply the requested runtime secret/public URL and fix the rewrite before accepting public traffic. Do not create the same services twice.

## 7. Set the final public URL and test cookies

Set backend `APP_PUBLIC_URL` to the exact static-site HTTPS origin, without a path or trailing slash. Example: `https://YOUR-FRONTEND.onrender.com`. Save and redeploy the backend.

```powershell
$b2bFrontendUrl = 'https://YOUR-FRONTEND.onrender.com'
Invoke-RestMethod -Uri "$b2bFrontendUrl/healthz"
Start-Process "$b2bFrontendUrl/login"
```

In the browser:

1. Sign in with an existing account, refresh, and confirm the session remains active.
2. In Network tools, verify API URLs use the FRONTEND origin and return JSON, not a redirect/loading HTML page.
3. Verify login receives the HttpOnly Secure SameSite=Strict cookie and later API calls send it.
4. Verify logout, supplier/customer dashboard routing, item assignments, purchase requests and invoice/stock views.
5. Use separately created staging records if testing writes. Do not delete existing invoices/orders to test deployment.
6. Verify an account cannot access another account's private records.
7. Verify invitation links use the frontend origin.

Render external rewrite cookie behavior is a staging acceptance check; it has not been tested in your account by the local preparation. If Set-Cookie is not preserved, do not weaken cookies or expose tokens. The functionality-preserving fallback is hosting the existing frontend and API together on the backend service URL, with `APP_PUBLIC_URL` set to that URL, until a same-origin proxy is verified.

## 8. Future database migrations and backups from PowerShell

Use the cloud-specific environment file explicitly, never replace the local `.env`:

```powershell
# Apply a NEW reviewed migration to Neon before deploying code that needs it:
node --env-file=.env.neon.local database/migrate.js

# Download a consistent Neon backup to this Windows computer:
node --env-file=.env.neon.local tools/backup-postgres.cjs
```

The first command uses the migration URL in that file. The second uses the restricted runtime URL. Keep `backups/` private and copy backups to secure off-machine storage. Render's ephemeral filesystem is not a durable backup location; the local embedded-database/daily-backup mode is disabled in cloud configuration. Free backend sleep also makes in-process timers unsuitable for guaranteed jobs.

For each code update:

```powershell
npm.cmd run check
npm.cmd test
npm.cmd run build:frontend
git add .
npm.cmd run deploy:check-staged
git diff --cached --stat
git commit -m 'Describe the reviewed change'
git push
```

## Free-tier limits and scope

Render Free web services sleep after idle periods and have cold starts, limited instance hours/build minutes/bandwidth and an ephemeral filesystem. Free service shell access and one-off jobs are unavailable, so migrations above run from Windows. Do not choose Render Free Postgres for durable storage: its free database expires after 30 days. Neon Free is compatible, but also has compute/storage/network quotas and scale-to-zero latency. Check the current dashboards and published plans before use; this setup is appropriate for a demo/pilot, not an availability guarantee for business-critical operations.

Neon and Render resources have not been created, no repository has been pushed, and no real cloud credentials have been used during this preparation. Publishing and the actual cloud data copy are the remaining user-run steps.

Global Item List privacy: every supplier/customer account manages its own catalogue. Other accounts cannot browse, assign or submit those items as new catalogue selections. Items already referenced by authorized orders/receipts remain visible within those documents and received inventory. Existing ownership IDs are preserved; unowned legacy items are not automatically claimed.
