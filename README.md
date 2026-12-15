# PClouds Backend

Node.js and Express API for the separately hosted PClouds frontend.
The frontend lives in `sammypoundz/pcloudsfrontend`.

## Local development

1. Install dependencies with `npm install`.
2. Copy `.env.example` to `.env` and set `MONGODB_URI`, a strong `JWT_SECRET`, and `FRONTEND_URL`.
3. Run the API with `npm run dev` or `npm start`.

The API listens on `PORT` (default `3001`). `GET /api/health` pings MongoDB and is suitable as the Render health check path.

## Render deployment

- Import `sammypoundz/pclouds`.
- Build command: `npm install`
- Start command: `npm start`
- Health check path: `/api/health`
- Set `MONGODB_URI` and `JWT_SECRET` as Render environment secrets.
- Set `FRONTEND_URL` to the exact deployed Vercel origin. Multiple comma-separated origins are supported.
- Set `GITHUB_CLIENT_ID` and `GITHUB_CLIENT_SECRET` from the GitHub OAuth App in Render. Register `https://pclouds.onrender.com/api/auth/github/callback` as the app's authorization callback URL.
- Set `MAILER_API_URL` to the PHP mailer endpoint base URL and `MAILER_API_KEY` to the same secret as `API_KEY` in the mailer's `.env`.
- Set `CLUSTER_ADMIN_EMAIL` to the verified account permitted to manage all clusters (defaults to `sagbo4120@gmail.com`).
- Set `RESOURCE_TRANSFER_SECRET` to a separate, strong random secret used to hash transfer verification codes.
- Never commit `.env` or provider credentials.

The frontend must set `VITE_API_URL` to this service URL ending in `/api`.

## Account security

The customer security page records sign-in and security-change activity. Email two-factor authentication is enabled only after a code is verified; when enabled, email/password sign-ins require that code before a session token is issued. Codes expire after 10 minutes, allow up to five attempts, and can be requested once per minute.

Set `MAILER_API_URL` and `MAILER_API_KEY` in the backend environment for verification emails. `MAILER_API_KEY` must match `API_KEY` on the PHP mailer service.

Email/password accounts may use the app while signed in, but must verify their address before requesting or accepting resource transfers. GitHub OAuth email is marked verified only when GitHub returns its verified primary email. Welcome messages are sent only after verification (or after a new verified GitHub registration); a delivery failure does not roll back account creation.

## Cluster access and transfers

MongoDB stores clusters in `clusters`, attached infrastructure in `clusterResources`, and audit entries in `clusterAuditLogs`. On startup, the API ensures indexes for cluster ownership, invoices, transfers, and expiring transfer challenges; no manual schema migration is required. The former frontend-only demo cluster records are not automatically imported.

- `GET /api/clusters` lists all live clusters for the verified configured administrator and only owned/assigned clusters for other signed-in users.
- `GET /api/clusters/:id`, `/health`, `/activity`, and `/billing` are restricted to the administrator or the assigned owner.
- `POST`, `PUT`, `DELETE /api/clusters/:id` and `POST`/`DELETE /api/clusters/:id/resources...` require the configured, verified administrator email. The ownership check is server-side; UI visibility is not the security boundary.
- Administrators may assign a cluster to an existing account with `ownerId`; cluster resources inherit that owner. External resources can store provider, category, service type, original-currency price, billing cycle/duration, specifications, and an idempotency key. `PUT /api/clusters/:id/resources/:resourceId` is administrator-only for resource edits, including pricing.
- Cluster billing responses include the cluster's subscriptions and annual totals grouped by original currency. These amounts are not combined or converted; cluster-linked invoices and Paystack payments remain separately account- and currency-scoped.
- User service inventory supports `external` records. Services linked to a cluster are excluded from standalone transfer selection and follow the cluster owner when an administrator-approved cluster transfer completes.
- Invoices marked `annualPeriodTotal` represent a full annual charge and require the annual Paystack plan; recurring invoices preserve that period total and use the invoice's stored NGN equivalent when applicable.
- `GET /api/resource-transfers/resources`, `/pending`, and `/history` provide account-scoped inventory and transfer state. `POST /api/resource-transfers` starts a request; `POST /:id/resend` and `/verify` are authorized to either the request sender or recipient as appropriate; only the sender may `POST /:id/confirm`.
- Recipient verification uses a six-digit random code, an HMAC digest, a ten-minute expiry, five attempts, a one-minute resend delay, and at most three resends. Codes are not returned to the browser or written to application logs.
- Resource transfers use a MongoDB transaction. The database must support transactions (MongoDB Atlas/replica set). If the transaction cannot run, the API returns an error without applying partial ownership changes. Historical invoices and transaction records remain with the account that incurred them; cluster-linked future recurring invoices use the cluster's current owner.
- Admin invoice creation may supply `clusterId`; the API derives and validates its owner rather than trusting a client-supplied account ID. Cluster-linked invoice creation and recurring invoice creation serialize against ownership transfers, so future invoices use the cluster's current owner. Existing invoice list, PDF, and Paystack payment routes remain account-scoped.

The app has no infrastructure telemetry agent/provider or separate subscription processor. Cluster health responses explicitly indicate when telemetry is unavailable rather than showing simulated CPU/memory/latency. Cluster billing configuration is stored on the cluster and cluster-linked invoices/payment history are exposed when present; provider telemetry and automatic subscription provisioning still require an integration.

Run focused backend checks with `npm run check` and security helper tests with `npm test`.

## Developer workspace APIs

The Developers Dashboard uses the existing user, service, cluster, invoice, and cluster-resource collections. Developer-only routes are mounted under `/api/developer` and require the signed-in user to have `accountType: "developer"`. Customer approval routes also use the existing authentication middleware and always scope access records to the signed-in customer.

- `GET /api/developer/overview`, `/monitoring`, `/activity`, `/clients`, `/applications`, `/deployments`, `/integrations`, and `/catalog` provide account-scoped dashboard data.
- `POST /api/developer/clients/invite` creates a pending access request. The customer lists requests with `GET /api/developer/access`, approves only selected requested permissions with `POST /api/developer/access/:id/approve`, and can revoke at any time with `POST /api/developer/access/:id/revoke`.
- Delegated resource, cluster detail, monitoring, activity, and billing routes validate the matching active relationship and permission on every request.
- Applications can be configured through `PATCH /api/developer/applications/:id`. Environment variable values are managed at `/api/developer/applications/:id/environment-variables`; secret values are AES-256-GCM encrypted and never returned. Configure `DEVELOPER_SECRET_ENCRYPTION_KEY` as a base64-encoded 32-byte key. Keep it stable and backed up; losing or changing the key makes stored secrets unreadable.
- The Resource Bank reads only published, non-archived entries from `developerCatalog`. It supports paginated search/filtering (`q`, `category`, `provider`, `pricingModel`, `currency`, `commercialStatus`, `availability`, `featured`), product details, categories/providers, bookmarks, personal collections, and developer recommendations.
- The verified cluster administrator manages products through `/api/developer/admin/catalog` and product CRUD under `/api/developer/catalog`. CSV import is `POST /api/developer/admin/catalog/import` with `{ "csv": "<CSV text>" }`; descriptive pricing models normalize to supported catalog models while original labels and source notes remain private admin notes. Unknown availability and integration labels become `not-configured` and `not-supported`, respectively. Rows without explicit publication values remain unpublished, prices are not inferred from free-form text, and pricing defaults to `needs-verification`. CSV export is `/api/developer/admin/catalog/export?format=csv`. The admin interface is `/platform-admin/resource-bank`.
- Products can only be ordered when they are published, available, commercially eligible, have an active pricing plan, and have a pricing verification date less than 180 days old. Orders require an active delegated client relationship with `manageResources`, `manageSubscriptions`, and `viewBilling`, and `manageIntegrations` to connect. The client's existing cluster is required; the client remains the resource and invoice owner.
- Paid product orders create an unpaid NGN invoice in the existing `invoices` collection for the selected client and cluster. USD fixed-price plans are converted server-side at order creation using the same cached exchangerate-api.com USD/NGN rate served to the customer dashboard; the rate, source, timestamp, original USD amount, and converted NGN amount are stored on the order and invoice. Paystack charges the stored NGN invoice total, including VAT. Existing payment verification/webhooks transition manual orders to `awaiting-integration` with `manual-fulfillment-pending`; an invoice alone never marks an order paid. Zero-price plans do not create a payment or a paid invoice and are marked `paymentStatus: "not-required"`.
- Vendor-cost Resource Bank plans have no PClouds markup and require manual fulfillment after verified payment. The platform administrator records fulfillment from the Resource Bank admin page; this is a fulfillment record, not a claim that an external vendor API provisioned a resource. Products without a fixed vendor price can receive quote requests, which are visible to the platform administrator.
- Product integration adapters are registered in `server/productIntegrations.js`. Only the explicit `mock` adapter is available. The sandbox accepts `PCLMOCK_<product-slug>_VALID` or the failure-test form `PCLMOCK_<product-slug>_FAIL`; tokens are not stored or logged. A successful result is labelled `mock-connected` and attaches a record to the client cluster without claiming third-party provisioning. API/OAuth/manual provider modes return unavailable until a real adapter and provider configuration are installed.
- Product assignments use `clusterResources` with a deterministic order key so retries do not duplicate resources. Connection activity is stored separately without credential values; disconnecting preserves the order and invoice history. Customer-owned cluster resource APIs expose assigned resources under the existing ownership checks.
- GitHub repository access uses a separate OAuth App from the existing PClouds sign-in OAuth App. Configure `GITHUB_DEVELOPER_CLIENT_ID`, `GITHUB_DEVELOPER_CLIENT_SECRET`, `GITHUB_DEVELOPER_CALLBACK_URL` (the registered callback must be `/api/developer/github/callback`), and the encryption key. The connection requests `read:user` and `repo` scopes so authorized private repositories can be listed. Tokens are encrypted at rest, never sent to the frontend, and removed after provider revocation.
- Personal API keys can be created, rotated, and revoked at `/api/developer/api-keys`. The secret is returned only once. Supported scopes are `applications:read`, `resources:read`, and `billing:read`; use them with the scoped `/api/developer/api/v1/applications`, `/resources`, and `/billing/invoices` endpoints. API key hashes, not plaintext keys, are stored.
- Deployment requests return `503` until an actual deployment-provider adapter is installed. Monitoring returns current cluster health records only; time-series metrics, build logs, and live application logs require provider integrations. These routes never create pretend successful deployments or metrics.

## Customer services

The backend creates a MongoDB `services` collection with schema validation for
domain, hosting, and SSL records. Each record belongs to a `userId` and may
include a `price`, `details`, and service `status`.

- `GET /api/services` returns only the authenticated user's services. An
  optional `?type=domain|hosting|ssl` filter is supported.
- `POST /api/services` creates a record and requires
  `Authorization: Bearer <ADMIN_API_KEY>`. Its JSON body requires `userId`,
  `type`, `name`, and `status`; `price` and `details` are optional.
