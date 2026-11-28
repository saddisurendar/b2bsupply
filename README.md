# B2B SupplyDesk

The application now uses PostgreSQL through the asynchronous `pg` driver. The browser API and the existing account/ownership IDs are preserved. SQLite is used only by the one-time import/rehearsal tools; the running app does not open `hotel.db`.

## Local startup

Use Node.js 26 or a compatible supported Node.js version with `--env-file-if-exists` support.

```text
npm ci
npm start
```

Open http://127.0.0.1:3100. `start-server.bat` also runs the PostgreSQL-backed application. The initial setup has already been performed on this machine. Local PostgreSQL 18 runs on 127.0.0.1:5433 and stores data under `.postgres-data/`. The local development launcher starts it when needed. `embedded-postgres` is development infrastructure, not the recommended production hosting arrangement.

Generated credentials are stored in `.env`, excluded from version control. Do not print, share or commit this file. The runtime uses `b2b_runtime`; schema migrations use the separate `b2b_app` role. `.env.example` contains placeholders only. Preserve `.postgres-data/` across application updates; it is the live database, not a cache.

## Commands

- `npm run check`: JavaScript syntax checks.
- `npm test`: integration, concurrency, backup/restore and browser-handler tests. Tests use disposable schemas on local PostgreSQL with the migration role, never the live business tables.
- `npm run db:migrate`: checksum-verified versioned SQL migrations. Run before deploying application changes. The application verifies migrations at startup and does not run DDL.
- `npm run db:backup`: consistent logical backup under `backups/`. Backups contain sensitive account and business data; restrict access and keep an encrypted off-machine copy.
- `npm run db:restore -- path/to/backup.json`: restore into an EMPTY PostgreSQL destination specified by the migration URL. Refuses existing business data and validates the backup checksum. Do not point this at the running production database.
- `npm run db:rehearse`: verify a read-only SQLite transfer in a disposable local PostgreSQL schema.
- `npm run db:import -- path/to/snapshot.db`: one-time SQLite import into EMPTY business tables. Preserves IDs, owners, timestamps, password hashes, snapshots, and sequence positions. Refuses a nonempty target. Writes `postgres-migration-report.json` containing counts and verification results, without record contents or credentials.

Tests and setup tools must be directed only at development databases. The Windows local setup command `npm run db:local` creates generated credentials and a cluster when absent. Initial provisioning order for a fresh machine is local setup, migrations, optional import, then `node tools/provision-runtime.cjs`.

## Safeguards

- Bound connection pool, connection/statement/lock timeouts, and verified TLS required for remote databases.
- Request-scoped transactions pinned to one PostgreSQL client; business savepoints preserve existing workflows. JSON success responses are sent only after commit. Rejected requests roll back.
- A conservative cross-instance advisory lock serializes business writes. This protects stock and numbering initially, but caps write throughput. Measure contention and replace it with ordered per-account/per-document locks before high-volume deployment.
- Atomic document counters, existing idempotency keys, unique indexes and business-value constraints.
- Exact numeric storage with decimal arithmetic at eight fractional digits, preserving the existing API's numeric values. Currency-specific accounting policy remains a separate business decision.
- Existing account ownership checks retained. Supplier customer-selection and send routes now require an accepted relationship. Global Item List is private to its owner account; existing trading documents retain their item references.
- Durable shared login throttling, hashed sessions/invitations, expiry checks and scheduled session cleanup.
- Append-only audit records for successful API writes; request bodies, passwords and invitation tokens are excluded.
- Daily local logical backups while the app is running, plus manual backup commands and an automated restore test. Copy backups off-machine; local copies cannot protect against device loss.
- `/healthz` checks database connectivity without exposing account data.

## Production / AWS RDS

Use a managed PostgreSQL database in private subnets. Set `LOCAL_POSTGRES=0`, the runtime `DATABASE_URL`, an HTTPS `APP_PUBLIC_URL`, and `PGSSLROOTCERT` pointing to the trusted RDS CA bundle. Remote TLS certificate verification is mandatory. Configure `HOST` for the application container/network and size `PGPOOL_MAX` across all replicas. Never use a superuser or migration role for runtime requests. Supply the migration credential only to the deployment migration job, not the production app process.

Configure Multi-AZ, automated backups/point-in-time recovery, encryption at rest, alerts and restore drills in AWS; these cloud resources are not created by this local migration. Production traffic still requires HTTPS ingress, appropriate proxy/IP handling, and monitoring. All current list endpoints retain their original response format; add pagination/load testing as data volume grows. Database-level row security and a separate organization/membership model are future enhancements, not features claimed by this migration.

## Cutover and rollback

The final source backup is `hotel-final-before-postgresql.db`. `hotel.db` remains unchanged. Original source files are in `backup-before-postgresql/`. The import report verifies each source table and its IDs/ownership fields. A post-cutover PostgreSQL backup exists under `backups/`.

Do not switch back to SQLite after accepting new PostgreSQL writes without reconciling those new records. The retained SQLite file does not receive PostgreSQL updates. Reverting just the connection or restoring old application files would omit post-cutover transactions.

## Render and Neon deployment

See [DEPLOYMENT.md](DEPLOYMENT.md) for the current-project analysis, required preparation changes, and exact Windows PowerShell steps for GitHub, Render and Neon. The existing frontend is plain HTML/CSS/JavaScript, not React. `npm run build:frontend` exports only public assets; authenticated HTML/API routes stay on Node behind the static-site rewrite. Never publish `.env`, database files, backups or migration credentials.

Global Item List privacy: every supplier/customer account manages its own catalogue. Other accounts cannot browse, assign or submit those items as new catalogue selections. Items already referenced by authorized orders/receipts remain visible within those documents and received inventory. Existing ownership IDs are preserved; unowned legacy items are not automatically claimed.

## Receipt invoice confirmation

New GRN/Direct Issue purchase invoices enter Awaiting Supplier Confirmation. The supplier dashboard displays in-app receipt/shortage notifications and Review receipt -> Confirm & Close. Both invoice lists use the same customer-saved snapshot and amount. There is no Disagree action. With multiple received invoices, the PO closes after all are confirmed; recorded but uninvoiced receipt quantities block closure. On final confirmation, the PO totals match the received invoices, short quantities are recorded as cancelled, and original ordered quantities and the provisional supplier invoice remain available as history. Confirmed receipt invoices cannot be deleted. Existing completed invoices are not retroactively reopened. Notifications refresh on focus and every 30 seconds while the dashboard is visible.

Fully matching receipts close automatically once all received quantities have saved GRN/Direct Issue invoices. They do not create a supplier confirmation notification. Fully received split orders with a remaining uninvoiced portion show Awaiting Remaining Invoices. Only shortages require supplier confirmation. The operator-only reconciliation tool supports a read-only preview and an explicit --apply option for already-pending fully matching receipts; it skips completed or short orders.
