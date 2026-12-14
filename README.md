# WedPlan — Server

Express 5 API for the WedPlan wedding marketplace. Hosts **Better Auth**
(email/password + Google), MongoDB persistence, Stripe Premium checkout
verification and ImgBB image uploads. The Next.js client calls this server for
every backend operation.

## Stack

- Node.js 20+ (ES modules), Express 5
- Better Auth 1.7 with the MongoDB adapter + bearer plugin
- MongoDB (`mongodb` driver, cached singleton connection)
- Stripe Checkout (one-time payment, verified server-side, **no webhooks**)
- ImgBB REST upload (API key never reaches the browser)
- Multer (in-memory, 5 MB limit) + Zod validators

## Getting started

```bash
npm install
cp .env.example .env    # fill in the values below
npm run seed            # demo users + 10 wedding services
npm run dev             # http://localhost:5000 (watch mode)
```

Health check: `GET http://localhost:5000/api/health` pings MongoDB and
returns `{ ok, service, database, uptimeSeconds, latencyMs, time }` — `503` with
`ok: false` if the database is unreachable. The process also logs each request
(`[http] METHOD path -> status (ms)`) and closes the HTTP server + Mongo client on
`SIGINT`/`SIGTERM` for clean deploys.

### Smoke test

With the server running and the demo data seeded:

```bash
npm run smoke
```

The suite exercises the public endpoints, sign-in for all three roles, role
guards, the booking lifecycle, duplicate/self-booking rules, the free-plan
limit, Stripe checkout creation and fake-session rejection, admin approvals and
block/unblock with session revocation. Bookings it creates are deleted from
MongoDB at the end. Point it at another deployment with `SMOKE_BASE_URL` (and
optional `CLIENT_URL` / demo credential overrides).

### Environment variables

| Variable | Required | Example | Purpose |
| --- | --- | --- | --- |
| `MONGODB_URI` | yes | `mongodb+srv://…` | MongoDB connection string |
| `MONGODB_DB` | no | `wedplan` | Database name (defaults to `wedplan`) |
| `BETTER_AUTH_URL` | yes | `http://localhost:5000` | Public base URL of this server (cookies + OAuth callbacks) |
| `BETTER_AUTH_SECRET` | yes | long random string | Better Auth signing secret |
| `CLIENT_URL` | yes | `http://localhost:3000` | Frontend origin used for CORS + Stripe return URLs |
| `CLIENT_URLS` | no | comma-separated | Additional trusted frontend origins |
| `GOOGLE_CLIENT_ID` | no | `….apps.googleusercontent.com` | Enables the Google button |
| `GOOGLE_CLIENT_SECRET` | no | `GOCSPX-…` | Google OAuth secret |
| `STRIPE_SECRET_KEY` | yes | `sk_test_…` | Stripe API key (must own the price below) |
| `STRIPE_PRICE_ID` | yes | `price_1UmEbC2OqoijypTXMLY5eWPq` | One-time Premium price (quantity 1) |
| `IMGBB_API_KEY` | yes | 32-char key | Server-side image host |
| `PORT` | no | `5000` | HTTP port |

`.env` is git-ignored. Never commit real credentials.

### Demo accounts (created by `npm run seed`)

| Role | Email | Password |
| --- | --- | --- |
| Admin | `admin@wedplan.com` | `Admin1234` |
| Premium vendor | `studio@wedplan.com` | `Studio1234` |
| Free vendor | `vendor@wedplan.com` | `Vendor1234` |
| Customer | `customer@wedplan.com` | `Customer1234` |

### Promoting an admin

Admins can never be created through signup (the role validator only accepts
`customer` / `vendor`). Promote an existing account:

```bash
npm run promote-admin -- you@example.com
```

or directly in MongoDB:

```js
db.user.updateOne({ email: "you@example.com" }, { $set: { role: "admin" } })
```

Better Auth stores users in the `user` collection, so that is the collection to
inspect when promoting an account.

## API

All responses are JSON. Authenticated endpoints accept the Better Auth session
cookie or an `Authorization: Bearer <token>` header. Errors look like
`{ "error": "message" }` and use meaningful status codes.

### Public

| Method | Endpoint | Description |
| --- | --- | --- |
| `GET` | `/` | Service banner |
| `GET` | `/api/health` | MongoDB ping, uptime and latency (503 when the DB is down) |
| `GET` | `/api/categories` | Categories with approved-listing counts |
| `GET` | `/api/services` | Approved + active services (`search`, `category`, `location`, `minPrice`, `maxPrice`, `sort`, `limit`) |
| `GET` | `/api/services/featured` | Six featured services |
| `GET` | `/api/services/:id` | Service detail |
| `POST` | `/api/upload` | Multipart `image` field → ImgBB URL (auth required) |

### Auth (Better Auth, mounted at `/api/auth/*`)

`POST /api/auth/sign-up/email`, `POST /api/auth/sign-in/email`,
`POST /api/auth/sign-out`, `GET /api/auth/get-session`,
`POST /api/auth/sign-in/social` (Google), plus the OAuth callback at
`/api/auth/callback/google`.

### Users

| Method | Endpoint | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/users/me` | any | Current profile + role/plan/block state |
| `PATCH` | `/api/users/me` | any | Update name, image, phone, city, bio, businessName |

Role, premium and block state are server-owned and cannot be written here.

### Vendor services

| Method | Endpoint | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/vendor/services` | vendor | Own services (including pending/rejected) |
| `POST` | `/api/services` | vendor | Create a service (starts `pending`) |
| `PATCH` | `/api/services/:id` | vendor | Update own service |
| `DELETE` | `/api/services/:id` | vendor | Delete own service |

Free vendors are limited to **3 active** services; exceeding it returns
`403 { upgradeRequired: true }`. Premium vendors are unlimited.

### Bookings

| Method | Endpoint | Role | Description |
| --- | --- | --- | --- |
| `POST` | `/api/bookings` | customer | Request a booking (blocks duplicates, self-booking and inactive services) |
| `GET` | `/api/bookings/mine` | customer | Own requests |
| `PATCH` | `/api/bookings/:id/cancel` | customer | Cancel a **pending** request |
| `GET` | `/api/vendor/bookings` | vendor | Requests for own services |
| `PATCH` | `/api/vendor/bookings/:id` | vendor | `accepted` / `rejected` + optional note |

### Stripe Premium

| Method | Endpoint | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/stripe/status` | vendor | Premium flag + plan |
| `POST` | `/api/stripe/create-checkout-session` | vendor | Creates a one-time Checkout session (price quantity 1) |
| `POST` | `/api/stripe/verify-payment` | vendor | Verifies the session and activates Premium |
| `GET` | `/api/vendor/transactions` | vendor | Own payment history |

### Stats & admin

| Method | Endpoint | Role | Description |
| --- | --- | --- | --- |
| `GET` | `/api/stats/vendor` | vendor | Listings, requests, Premium revenue |
| `GET` | `/api/stats/customer` | customer | Request counts |
| `GET` | `/api/stats/admin` | admin | Platform-wide counters + revenue |
| `GET` | `/api/admin/users` | admin | Search/filter users |
| `PATCH` | `/api/admin/users/:id/block` | admin | Block/unblock (blocks revoke sessions; admins are protected) |
| `GET` | `/api/admin/services` | admin | All services with status filters |
| `PATCH` | `/api/admin/services/:id/status` | admin | `pending` / `approved` / `rejected` |
| `DELETE` | `/api/admin/services/:id` | admin | Remove a listing |
| `GET` | `/api/admin/transactions` | admin | Verified Premium ledger |

## Stripe verification without webhooks

`POST /api/stripe/verify-payment` performs every check on the server:

1. Validates the Better Auth session and vendor role.
2. Retrieves the Checkout Session from Stripe with the line-item price expanded.
3. Requires `mode === "payment"`, `status === "complete"` and
   `payment_status === "paid"`.
4. Requires `metadata.userId` to equal the signed-in user — a stolen session id
   cannot upgrade another account.
5. Requires exactly one line item whose `price.id` equals `STRIPE_PRICE_ID` with
   `quantity === 1`.
6. Upserts a `transaction` keyed uniquely by `stripeSessionId` (idempotent), then
   sets `premium: true` / `subscriptionPlan: "premium"` on the user.

A missing or fabricated session returns `400`; repeated valid calls return
`alreadyVerified: true` and never charge or activate twice.

> The Stripe key and price must belong to **the same Stripe account**. If the
> price is not found, checkout responds with `code: "STRIPE_PRICE_UNAVAILABLE"`
> and the server log names the missing price.

## Image uploads (ImgBB)

`POST /api/upload` is authenticated, accepts one multipart field named `image`
(max 5 MB, images only), forwards it to ImgBB using `IMGBB_API_KEY`, and returns
`{ url, displayUrl, thumb, deleteUrl }`. The key stays on the server; the browser
never sees it.

1. Create a free account at <https://imgbb.com>.
2. Go to **API** in the dashboard and generate a key.
3. Put it in `.env` as `IMGBB_API_KEY` and restart the server.

## Data model (MongoDB)

Better Auth collections: `user`, `session`, `account`, `verification`.
Application collections:

- `service` — vendor listing, status (`pending`/`approved`/`rejected`),
  `isActive`, images, price, category, location.
- `booking` — service snapshot, customer/vendor ids, event date, status.
- `transaction` — verified Stripe payment, unique `stripeSessionId`.
- `checkout_session` — created/completed checkout bookkeeping.

The Mongo client is cached on `globalThis` so watch-mode reloads do not create
new topologies (`MongoTopologyClosedError`).

## Security notes

- Passwords: at least 6 characters, one uppercase and one lowercase letter
  (Better Auth hook; mirrored in the client form).
- Route guards read the user from MongoDB on every request, so role changes and
  blocks take effect immediately.
- Blocking a user deletes their sessions.
- Login/signup attempts against a blocked account are rejected.
- Role, premium and block fields are stripped from generic profile updates.
- CORS only allows `CLIENT_URL` / `CLIENT_URLS`.

## Deployment

1. Create a MongoDB Atlas database and copy the SRV URI.
2. Deploy the server (Render, Railway, Fly.io, VPS…) with the env vars above.
3. Set `BETTER_AUTH_URL` to the public HTTPS URL and `CLIENT_URL(S)` to the
   deployed frontend origin.
4. In Google Cloud Console add
   `${BETTER_AUTH_URL}/api/auth/callback/google` as an authorized redirect URI.
5. Configure the Stripe price in the same account as the secret key.
6. Run `npm run seed` once (optional, demo data) and
   `npm run promote-admin -- you@example.com` for the submission admin account.
