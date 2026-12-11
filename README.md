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
- Set `MAILER_API_URL` to the PHP mailer endpoint base URL and `MAILER_API_KEY` to the same secret as `API_KEY` in the mailer's `.env`.
- Add any required SMTP environment variables in Render; never commit `.env`.

The frontend must set `VITE_API_URL` to this service URL ending in `/api`.

## Account security

The customer security page records sign-in and security-change activity. Email two-factor authentication is enabled only after a code is verified; when enabled, email/password sign-ins require that code before a session token is issued. Codes expire after 10 minutes, allow up to five attempts, and can be requested once per minute.

Set `MAILER_API_URL` and `MAILER_API_KEY` in the backend environment for verification emails. `MAILER_API_KEY` must match `API_KEY` on the PHP mailer service.

## Customer services

The backend creates a MongoDB `services` collection with schema validation for
domain, hosting, and SSL records. Each record belongs to a `userId` and may
include a `price`, `details`, and service `status`.

- `GET /api/services` returns only the authenticated user's services. An
  optional `?type=domain|hosting|ssl` filter is supported.
- `POST /api/services` creates a record and requires
  `Authorization: Bearer <ADMIN_API_KEY>`. Its JSON body requires `userId`,
  `type`, `name`, and `status`; `price` and `details` are optional.
