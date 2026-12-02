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
- Add any required SMTP environment variables in Render; never commit `.env`.

The frontend must set `VITE_API_URL` to this service URL ending in `/api`.

## Customer services

The backend creates a MongoDB `services` collection with schema validation for
domain, hosting, and SSL records. Each record belongs to a `userId` and may
include a `price`, `details`, and service `status`.

- `GET /api/services` returns only the authenticated user's services. An
  optional `?type=domain|hosting|ssl` filter is supported.
- `POST /api/services` creates a record and requires
  `Authorization: Bearer <ADMIN_API_KEY>`. Its JSON body requires `userId`,
  `type`, `name`, and `status`; `price` and `details` are optional.
