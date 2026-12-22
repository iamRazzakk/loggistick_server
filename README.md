# Loggistick — NEMT Transportation Server

Backend for a **Non-Emergency Medical Transportation (NEMT)** platform: riders book medical trips, dispatchers plan and assign them, drivers run them, and funding sources (insurance, programs, counties) pay for them.

**Stack:** Node.js · Express 4 · TypeScript · MongoDB (Mongoose 9) · Redis · BullMQ 6 · Zod 4 · Socket.IO · Stripe · Firebase (Auth + Cloud Messaging) · Nodemailer · Twilio (SMS) · Google Maps Platform (Routes, Places (New), Geocoding)

Clients: **Rider app** and **Driver app** (Flutter), **Admin / Dispatcher dashboard** (React).

---

## Contents

1. [Quick start](#1-quick-start)
2. [Architecture](#2-architecture)
3. [Project structure](#3-project-structure)
4. [Authentication & roles](#4-authentication--roles)
5. [Security](#5-security)
6. [Bookings and contract rules](#6-bookings-and-contract-rules)
7. [Trip pricing](#7-trip-pricing)
8. [Payments (Stripe)](#8-payments-stripe)
9. [Background jobs (BullMQ)](#9-background-jobs-bullmq)
10. [Real-time (Socket.IO)](#10-real-time-socketio)
11. [Database](#11-database)
12. [API reference](#12-api-reference)
13. [Environment variables](#13-environment-variables)
14. [Testing](#14-testing)
15. [Deployment](#15-deployment)

---

## 1. Quick start

**Requirements:** Node.js 20+, MongoDB 6+, Redis 7+.

```bash
npm install                 # use npm, not yarn (package-lock.json + "overrides")
cp .env.example .env        # then fill in the values (see section 13)
npm run dev                 # ts-node-dev with auto-reload
```

- API: `http://localhost:<PORT>/api/v1`
- Health page: `http://localhost:<PORT>/`
- On first start a `SUPER_ADMIN` is created from `ADMIN_EMAIL` / `ADMIN_PASSWORD` if none exists.

| Script | What it does |
| :--- | :--- |
| `npm run dev` | Development server with auto-reload |
| `npm run build` | Compile TypeScript to `dist/` |
| `npm start` | Run the compiled server (`dist/server.js`) |
| `npm test` | Run all Jest tests |
| `npm run create-module` | Scaffold a new module (`src/gen/gm.ts`) |
| `npm run bench` / `bench:booking` | Load-test scripts in `bench/` |
| `npm run redis:clear` | Flush the Redis container (`loggistick-redis`) |

> ⚠️ Use **npm** for this repo. The `qs` security fix is an npm `overrides` entry that yarn ignores, and `yarn.lock` is not committed.

`npm run dev`, `npm run build` and `npm start` first run the malware guard (`scripts/security/scan-malware.cjs`) and stop if it finds anything (see section 5). `npm install` runs `prepare`, which turns on the git hooks in `.githooks/`.

---

## 2. Architecture

Clients never talk to MongoDB, Redis, Stripe or Firebase directly. Every request goes through the Express pipeline (security → auth → role/scope check → module). Slow work (emails, push, recurring bookings, exports) is handed to BullMQ workers.

```mermaid
flowchart TB
    subgraph Clients["Clients"]
        Rider["Rider app"]
        Driver["Driver app"]
        Admin["Admin and dispatcher dashboard"]
    end

    subgraph Server["Express server"]
        Pipeline["Security pipeline"]
        Router["API router /api/v1"]
        Socket["Socket.IO with token auth"]
        Modules["Domain modules"]
    end

    subgraph Workers["BullMQ workers"]
        W1["Recurring bookings"]
        W2["Email"]
        W3["Push and broadcast"]
        W4["File export and reports"]
    end

    subgraph Storage["Storage and providers"]
        Mongo[("MongoDB")]
        Redis[("Redis")]
        Disk["uploads folder"]
        Stripe["Stripe"]
        Firebase["Firebase Auth and FCM"]
    end

    Clients --> Pipeline --> Router --> Modules
    Clients <--> Socket
    Modules --> Mongo
    Modules --> Redis
    Modules --> Disk
    Modules --> Stripe
    Modules --> Workers
    Workers --> Mongo
    Workers --> Firebase
    Socket --> Mongo
```

**Core domains**

| Domain | What it covers |
| :--- | :--- |
| Booking & scheduling | One-way, round-trip and recurring trips, approval, driver assignment, no-show and cancellation |
| Coverage & tariffs | County geofences (GeoJSON), funding-source rate cards, zone pricing, passenger copay |
| Fleet | Vehicles, vehicle-to-driver assignment, driver on/off duty |
| Payments | Stripe Checkout for copay, saved cards, webhook settlement |
| Communication | Chat, in-app notifications, FCM push, broadcasts, email |
| Admin | Dispatcher accounts with per-page access, system audit logs, reports, CMS (FAQ, rules) |

---

## 3. Project structure

```text
src/
├── app.ts                  # Express app: security pipeline, routes, error handler
├── server.ts               # Boot: Redis, MongoDB, seed admin, HTTP + Socket.IO, workers
├── app/
│   ├── builder/            # QueryBuilder (safe filter / search / sort / paginate)
│   ├── middlewares/        # auth, checkDispatcherRoute, validateRequest,
│   │                       # sanitizeMongo, sanitizeInput, fileUploaderHandlar
│   ├── modules/<name>/     # one folder per domain (see below)
│   └── routes/index.ts     # mounts every module under /api/v1
├── config/                 # env config, Redis, BullMQ, Stripe
├── helpers/                # JWT, sockets, Stripe copay, file security, notifications
├── queue/  worker/         # BullMQ queues and their workers
├── shared/  util/          # logger, response helpers, parsers
└── firebase.ts             # Firebase Admin (Auth + Messaging)
tests/
├── security/               # security regression tests
├── pricing/                # contract rules, inside/outside pricing, round-trip zones
└── riders/                 # rider home address
scripts/security/           # malware guard scanner
.githooks/                  # pre-commit, pre-push, post-merge (malware guard)
.github/workflows/          # malware-scan.yml (CI), deploy.yaml
docs/                       # pricing spec, API changes, client hand-off notes
```

Booking-specific files: `booking.contractRules.ts` (contract rules), `pricing/tripQuote.ts` (county resolution, price quote), `pricing/tripPricing.ts` (formulas), `booking.copay.ts` (co-pay collection), `booking.bulkAssign.ts` (bulk driver assignment).

Modules talk to each other only through their `index.ts` (and workers through `jobs.ts`). See [ARCHITECTURE.md](ARCHITECTURE.md) for the rules and how to move a module to its own service.

Each module follows the same pattern:

| File | Role |
| :--- | :--- |
| `*.interface.ts` | TypeScript types |
| `*.model.ts` | Mongoose schema and indexes |
| `*.validation.ts` | Zod schemas (used by `validateRequest`) |
| `*.route.ts` | Router: `auth(...)` → `checkDispatcherRoute(...)` → upload → validation → controller |
| `*.controller.ts` | HTTP handler (`catchAsync` + `sendResponse`) |
| `*.service.ts` | Business logic and database access |

---

## 4. Authentication & roles

### Roles

| Role | Who |
| :--- | :--- |
| `SUPER_ADMIN` | Full access |
| `DISPATCHER` | Dashboard staff; access limited per page by `accessScope` |
| `DRIVER` | Driver app; must be approved by an admin (`isAdminVerifiedDriver`) before login |
| `USER` | Rider app |

### Tokens

- **Access token** (JWT, HS256, with issuer + audience) — send as `Authorization: Bearer <token>`.
- **Refresh token** — `POST /auth/refresh-token` with `{ token }` or the `refresh_token` cookie.
- Login also sets HttpOnly cookies `access_token`, `refresh_token` and a readable `csrf_token`.
- Every request re-checks the user in MongoDB: banned users, changed roles and old sessions are rejected.
- **Session revocation:** each user has a `tokenVersion`. Changing or resetting the password increments it, which logs out **all** existing sessions (REST, refresh and sockets).

### Login methods

| Method | Endpoint | Notes |
| :--- | :--- | :--- |
| Email + password | `POST /auth/login` | `{ email, password, fcmToken }` — `fcmToken` required for all roles except `SUPER_ADMIN` |
| Social (Google / Apple / Facebook) | `POST /auth/social-login` | `{ token, fcmToken, role?, social_type?, name?, picture? }` — `token` is a **Firebase ID token**, verified server-side with `verifyIdToken` |

Social login creates the account on the first login (`role` = `USER` or `DRIVER`, default `USER`) and only logs in afterwards. An existing email/password account with the same verified email is linked, not duplicated. Admin and dispatcher accounts can't use social login.

### Dispatcher page access

A dispatcher has `accessScope: string[]` — the dashboard pages they may use. Routes guarded with `checkDispatcherRoute("<page>")` return `403 DISPATCHER_ROUTE_DENIED` when the page is missing. Scopes are cached in memory per process.

Available pages: `/dashboard`, `/operations`, `/bookings`, `/live`, `/drivers`, `/riders`, `/applications`, `/reports`, `/trips`, `/schedule`, `/coverage`, `/fleet`, `/fleet/:id`, `/notifications`, `/settings`, `/profile`, `/finance`, `/transactions`, `/staff`, `/cms`, `/support`, `/push`.

Rules for managing dispatchers (`/staff` page):
- A dispatcher can only grant pages they have themselves.
- A dispatcher can't change their own scope.
- A dispatcher's `middleName` is shown as their role label in system logs, so dispatchers can't edit it themselves.

```mermaid
flowchart TD
    A["Request"] --> B{"Valid token, user not banned, tokenVersion matches?"}
    B -- "No" --> E1["401 Unauthorized"]
    B -- "Yes" --> C{"Role allowed on this route?"}
    C -- "No" --> E2["403 Forbidden"]
    C -- "Yes" --> D{"Role is DISPATCHER?"}
    D -- "No" --> OK["Controller"]
    D -- "Yes" --> F{"Page in accessScope?"}
    F -- "Yes" --> OK
    F -- "No" --> E3["403 DISPATCHER_ROUTE_DENIED"]
```

---

## 5. Security

Request pipeline in `src/app.ts`, in order:

| Layer | What it does |
| :--- | :--- |
| `helmet` | Security headers |
| CORS | `CORS_ORIGINS` set → only those origins, with cookies. Not set → any origin, **without** cookies (Bearer tokens and mobile apps are unaffected) |
| Body parsers | `express.json()` — 100 KB body limit |
| `sanitizeMongo` | Removes keys starting with `$` and `__proto__` / `constructor` / `prototype` at any depth (blocks NoSQL operator injection such as `{"$ne": …}` or `{"$set": …}`) |
| `sanitizeInput` | Removes `<script>`, `<iframe>`, `<svg>`, event handlers (`onerror=`) and `javascript:` links from text input; keeps safe formatting for CMS rich text; never touches passwords or tokens |
| Rate limits | All `/api/v1`: 200 req / 15 min · `/auth/*`: 10 / 15 min · broadcasts: 20 / 15 min |
| `auth(...)` | Token, ban, role and `tokenVersion` checks (+ CSRF check for cookie-authenticated `POST`/`PATCH`/`PUT`/`DELETE`: header `X-CSRF-Token` must equal the `csrf_token` cookie) |
| `checkDispatcherRoute(...)` | Dispatcher page access |

Data rules enforced in services:
- **Mass assignment:** signup, profile update and admin driver creation only accept whitelisted fields. Signup only allows `USER` / `DRIVER`.
- **Ownership:** riders and drivers can only update their own bookings, read/send messages in their own chats, and edit their own ratings.
- **Query strings:** `QueryBuilder` only accepts plain values as filters, escapes `searchTerm`, and blocks `password` / `tokenVersion` in filter, sort and `fields`.

### File uploads

Uploads are stored in `uploads/<folder>/` with a random file name and served at `/<folder>/<file>`.

| Field | Folder | Allowed extensions | Max size |
| :--- | :--- | :--- | :--- |
| `image`, `driverData.licenseImage`, `driverData[licenseImage]` | `image` | `.jpg` `.jpeg` `.png` | 20 MB |
| `doc` | `docs` | `.pdf` `.doc` `.txt` `.json` `.geojson` `.kml` `.zip` | 50 MB |
| `file` | `files` | `.txt` `.json` `.geojson` `.kml` `.zip` | 50 MB |
| `media` | `media` | `.mp4` `.mp3` | 500 MB |

The public signup route only accepts the image fields (20 MB). Uploads always run **after** authentication.

**Malware check** (`src/helpers/fileSecurity.ts`) — every uploaded file is inspected before the route uses it. If any file is unsafe, **all files of that request are deleted**, the request gets `400 File rejected — <reason>`, and the attempt is logged with IP and user.

1. Real content must match the extension (magic bytes) — a renamed `.exe` is not a `.png`.
2. No executables (Windows, Linux, macOS, Java) or `#!` scripts.
3. No embedded code: `<?php`, `<script>`, `<iframe>`, `javascript:`, `onerror=` … (blocks polyglot images and stored XSS).
4. PDF: no JavaScript, launch actions, embedded files or rich media.
5. Word `.doc`: no VBA macros.
6. ZIP: no executables / scripts / HTML inside and no `../` paths.
7. **Optional ClamAV** virus scan when `CLAMAV_HOST` is set. If it is set but unreachable, uploads are rejected (fail closed).

> Built-in checks catch disguised and script-carrying files. Recognising actual virus signatures (for example inside compressed PDF streams or ZIP entries) needs ClamAV — enable it in production.

### Repository malware guard

In November 2026 injected code was found in this repository: a root `init` loader, `node init &&` added to npm scripts, obfuscated code hidden after long runs of spaces in config files, and `.env` removed from `.gitignore`. `scripts/security/scan-malware.cjs` looks for these patterns, plus `eval(`, `new Function(`, install-time scripts and `curl … | sh`. It only reads files and has no dependencies.

| When | Where | On failure |
| :--- | :--- | :--- |
| `git commit` | `.githooks/pre-commit` (staged files) | Commit is refused |
| `git push` | `.githooks/pre-push` (every commit not yet on the remote) | Push is refused |
| `git pull` | `.githooks/post-merge` | The pull is undone (`reset --hard ORIG_HEAD`) |
| `npm run dev` / `build` / `start` | `predev` / `prebuild` / `prestart` | The command does not run |
| GitHub push / PR | `.github/workflows/malware-scan.yml` | The check fails |

Run it by hand with `node scripts/security/scan-malware.cjs`. Large data folders it skips are listed in `EXTRA_SKIP_PATHS`.

---

## 6. Bookings and contract rules

A **county** in this codebase is a funding-source contract: its service area (geofences), pricing rules, eligibility rules and program rules. Every booking belongs to one county.

### Which county a booking uses

1. `countyId` in the request body (dashboard bookings send it).
2. Otherwise the rider's profile `county` (set at sign-up). Rider-app bookings use this.
3. Otherwise the active county whose geofence contains the pickup point.

The county must be active, and the service date must fall between `effectiveFrom` and `effectiveTo`.

### Booking fields with fixed values

| Field | Values |
| :--- | :--- |
| `tripType` | `one-way` or `round-trip` (round trip adds `returnTime` and a second billable leg) |
| `tripReason` | Free text, 1–100 characters. When the county has a trip reason list, it must match one of the names (case-insensitive, trimmed) |
| `bookingStatus` | `pending`, `assigned`, `confirmed`, `in-progress`, `trip-started`, `trip-completed`, `completed`, `cancelled`, `no-show` |
| `pickupLocation`, `dropOffLocation`, `stopAddress` | `[longitude, latitude]` |
| `serviceDate` | `yyyy-MM-dd` |
| `driverArrivedAt`, `driverPicupAt`, `driverDropOffAt` | `yyyy-MM-dd HH:mm:ss`, stamped by the server on status changes. Staff may correct them; `yyyy-MM-dd HH:mm` is accepted and gets `:00` |

No-show is allowed only from `assigned`, `confirmed` or `in-progress`, and needs a `noShowReason`.

### Authorization IDs and 100% free funding sources

- **Authorization IDs.** The rider types their authorization ID on signup, on
  the app's "complete profile" step, or staff enter it when creating a rider.
  It is saved as typed (`User.authorizationID`); there is no uploaded ID list
  to check it against. A county whose eligibility has
  `authorizationIdRequired` blocks bookings for riders without an ID.
- **100% free.** `FundingSources.isFullyCovered = true` sets the co-pay to 0
  for every rider under that source. No Stripe checkout URL is created and the
  app does not ask for a card (`cardRequired: false`). This works like the
  per-rider `isCoPayExempt` flag.

### Contract rules (checked before pricing)

Code: `src/app/modules/booking/booking.contractRules.ts`. A trip that breaks a rule is **blocked**; no price is calculated for it.

| Rule | County field | Blocks when |
| :--- | :--- | :--- |
| Authorization ID | `eligibility.authorizationIdRequired` | The rider has no `authorizationID` |
| Monthly trip limit | `eligibility.monthlyTripLimit` (0 = no limit) | The rider's non-cancelled trips this month reach the limit |
| Daily trip limit | `eligibility.dailyTripLimit` (0 = no limit) | The rider's non-cancelled trips on the service date reach the limit |
| Trip reason | `programRules.tripReasons[]` | The reason is not in the list, or is `blocked` for the trip's zone (`inside` / `outside`) |
| Trip reason max miles | `tripReasons[].maxMiles` | Billed miles exceed it (a hard stop, not extra-mile pricing) |
| Extra stops | `programRules.extraStopsAllowed` | A stop is sent while it is `false` |
| Companions | `programRules.companionsAllowed`, `maximumCompanions` | `passengerSeats − 1` companions are not allowed or exceed the maximum |

When `eligibility.allowAdminOverride` is on, staff can book anyway with `adminOverride: true` and an `adminOverrideReason`.

`POST /booking/check-rules` runs the same checks without creating a booking and returns `{ countyId, zone, violations[], allowAdminOverride }`, so forms can show problems as soon as a field changes. Apps load a county's trip reasons from the public `GET /counties?countyId=<id>&fields=name,programRules.tripReasons`.

---

## 7. Trip pricing

Code: `src/app/modules/booking/pricing/tripPricing.ts` (formulas) and `booking.utils.ts` (`getTripPrice`). The price is always calculated **on the server**; fare fields sent by a client are ignored. Full spec with worked examples: [`docs/PRICE_CALCULATION.md`](docs/PRICE_CALCULATION.md).

Order: contract rules (section 6) → zone → billing class → billed miles → pricing rule → funding-source charge → passenger copay → companion fee.

### Step 1 — Zone

```math
\text{zone} = \begin{cases} \text{inside} & \text{if pickup, stop and drop-off are all inside the county geofence} \\ \text{outside} & \text{otherwise} \end{cases}
```

A round trip is priced as two legs (`outbound`, `return`). The return leg is classified again with its ends swapped. Each leg gets its own zone, charge and copay; the legs are stored in `pricingLegs`.

### Step 2 — Billing class

The county's `mobilityBillingMap` maps the rider's mobility / space type (Walker, WAV, …) to a **billing class**. Rows with `status: "disabled"` are skipped. Each county can map the same mobility to a different class.

### Step 3 — Billed miles

The county's `mileageSource` decides which distance is billed:

| `mileageSource` | Billed miles |
| :--- | :--- |
| `calculated_route` | Driving distance from the routing service |
| `actual_gps` | Distance recorded during the trip |
| `straight_line` | Haversine distance |

If the chosen value is missing, the straight-line distance is used and `billingMileageSource` is set to `straight_line_fallback`. All three distances are stored when available.

The straight-line distance uses the Haversine formula, with φ = latitude and λ = longitude in radians and R = 3958.8 miles:

```math
a = \sin^2\left(\frac{\Delta\varphi}{2}\right) + \cos\varphi_1 \cos\varphi_2 \sin^2\left(\frac{\Delta\lambda}{2}\right)
```

```math
d = 2R \cdot \text{atan2}\left(\sqrt{a},\ \sqrt{1-a}\right)
```

The miles are then rounded **before** any formula with `mileageRounding` (`none`, `nearest`, `up`, `down`) to `mileagePrecision` decimal places. Example: 8.3 miles, `up`, precision 0 → 9 miles.

### Step 4 — Pricing rule

The admin sets `pricingRules[]` on the county. Each rule has a `billingClass`, an `area` (`inside`, `outside` or `both`) and a `method`. On save they are synced into `zonePricing.inside` / `zonePricing.outside` (`counties.pricingRules.utils.ts`).

At quote time the engine takes the zone's card, then the `classRates` row for the trip's billing class. If there is none, it uses the zone-level card, then the county's legacy top-level fields (`priceMethod`, `flat_rate_price`, …).

| Contract method (dashboard) | Engine method |
| :--- | :--- |
| `flat_rate` | `flat_rate` |
| `per_mile` | `per_mile` |
| `base_plus_additional_mileage` | `first_x_miles` |
| `mileage_brackets` | `mileage_based` |

### Step 5 — Funding-source charge

Symbols used below:

| Symbol | Meaning |
| :--- | :--- |
| *m* | billed miles (after rounding) |
| *F* | flat rate |
| *B* | base rate |
| *r* | per-mile rate |
| *I* | charge for the included miles |
| *n* | included miles |
| *p* | rate per additional mile |

**`flat_rate`**

```math
C = F
```

**`per_mile`**

```math
C = B + m \cdot r
```

**`first_x_miles`**: the first *n* miles are included in *I*.

```math
C = I + \max(0,\ m - n) \cdot p
```

**`mileage_based`**: the fixed charge of the bracket that contains *m* (not cumulative).

```math
C = \text{charge of the bracket where } \text{min} < m \le \text{max}
```

The first bracket also includes its minimum. An exact `max` belongs to the lower bracket. Brackets must not overlap or leave gaps, and only the last one may be open-ended. Miles beyond the last closed bracket are a pricing error.

**Companion fee** is added to the funding-source charge:

```math
\text{companionFee} = \max(0,\ \text{passengerSeats} - 1) \cdot \text{companionCharge}
```

It is 0 when `companionsAllowed` is `false`. All money values are rounded to 2 decimals.

### Step 6 — Split and totals

```math
\text{organizationContribution} = C + \text{companionFee}
```

```math
\text{totalPrice} = \text{organizationContribution} + \text{passengerCoPay}
```

The passenger copay comes from the zone (`passengerCopayInside` / `passengerCopayOutside`) and is **not** subtracted from the funding-source charge. For a round trip, both are the sum of the legs. When the copay is `0`, the booking is created with `paymentStatus: "paid"`.

Example: WAV, outside, `first_x_miles` with the first 5 miles = $30 and $4 per extra mile, 9 miles, outside copay $10 → `organizationContribution` = 30 + 4 × 4 = **$46**, `passengerCoPay` = **$10**, `totalPrice` = **$56**.

For cancellations and no-shows, the county's `cancellationNoShow` amounts and `chargeRules` pick an outcome:

| Outcome | Funding source pays | Passenger pays |
| :--- | :--- | :--- |
| `none` | 0 | 0 |
| `passenger_only` | 0 | passenger amount |
| `funding_source_only` | funding amount | 0 |
| `both` | funding amount | passenger amount |

Riders never see `organizationContribution` or `totalPrice`, only their copay.

---

## 8. Payments (Stripe)

Only the **passenger copay** is charged through Stripe; the funding-source share is billed outside the app.

```mermaid
stateDiagram-v2
    [*] --> Pending: Booking created copay above 0
    [*] --> Paid: Copay is 0
    Pending --> Checkout: Trip completed
    Checkout --> Paid: Webhook checkout.session.completed
    Pending --> Paid: Saved card charged payment_intent.succeeded
    Checkout --> Failed: Webhook async_payment_failed
    Failed --> Checkout: Retry
    Paid --> [*]
```

- The first copay goes through **Stripe Checkout**. The card is saved on a Stripe Customer (`stripeCustomerId`, `stripeDefaultPaymentMethodId`) and later trips can charge it directly.
- Webhook: `POST /api/stripe/webhook` (outside `/api/v1`, raw body). The `stripe-signature` header is verified with `STRIPE_WEBHOOK_SECRET`. Handled events: `checkout.session.completed`, `payment_intent.succeeded`, `checkout.session.async_payment_failed`.
- A settled copay upserts one `Payment` per booking.

---

## 9. Background jobs (BullMQ)

Queues live in Redis (`BULLMQIP` / `BULLMQPORT`). Workers are started by `server.ts` in the same process.

| Queue | Worker | Job |
| :--- | :--- | :--- |
| `booking` | `booking.worker.ts` | Create the bookings of a recurring series; bulk driver assignment |
| `send-email` | `email.worker.ts` | OTP, account and notice emails |
| `broadcast-notification` | `notification.worker.ts` | Admin broadcasts to a role / everyone |
| push queue | `pushNotification.worker.ts` | FCM push; removes dead device tokens |
| `file-export` | `export.worker.ts` | Excel / CSV exports |
| `report-assigned` | `report.worker.ts` | Report assignment follow-up |
| driver duty queue | `driverduty.worker.ts` | Driver on/off-duty sessions |
| notify queue | `notify.jobs.ts` / `notify.scheduler.ts` | Notification Management: event deliveries (push, email, SMS, dashboard), reminders, escalations, retries |
| driver location flush | `drivertracking.processor.ts` | Moves buffered GPS points from Redis into `DriverLocation` every 5 minutes |

---

## 10. Real-time (Socket.IO)

**A valid access token is required** — connections without one are refused.

```js
// JavaScript
io(BASE_URL, { auth: { token: accessToken } });
```

```dart
// Flutter (socket_io_client)
IO.io(baseUrl, IO.OptionBuilder()
    .setTransports(['websocket'])
    .setAuth({'token': accessToken})
    .build());
```

The token can also be sent as an `Authorization: Bearer` header or `?token=`. The server applies the same checks as REST (ban, role, `tokenVersion`). After a token refresh, reconnect with the new token. Each socket joins the private room `user:<userId>`.

| Event | Direction | Payload | Notes |
| :--- | :--- | :--- | :--- |
| `booking:join` | client → server | `{ bookingId }` | The user comes from the token. Only the booking's rider or driver can join; closed trips are refused. Joins room `booking:<id>` |
| `booking:leave` | client → server | `{ bookingId }` | Leaves the room |
| `location:share` | driver → server | `{ bookingId, lat, lng, heading?, speed? }` | Must have joined first; `lat` in −90…90, `lng` in −180…180 |
| `location:share` | server → room | `{ bookingId, fromUserId, role, location: { lat, lng, heading, speed, updatedAt } }` | Sent to the other members of the booking room |
| `getMessage::<chatId>` | server → client | Message document | Sent only to the chat's participants |
| `get-notification::<userId>` | server → client | Notification document | New in-app notification |

All join/leave/share events reply through an acknowledgement: `{ success, message?, data? }`.

```mermaid
sequenceDiagram
    autonumber
    participant D as Driver app
    participant S as Socket.IO server
    participant DB as MongoDB
    participant R as Rider app

    D->>S: connect with auth token
    S->>DB: verify user, ban, tokenVersion
    D->>S: booking:join bookingId
    S->>DB: is this user the booking's driver or rider?
    S-->>D: ack, joined room booking:id
    R->>S: booking:join bookingId
    S-->>R: ack
    loop During the trip
        D->>S: location:share lat lng
        S->>R: location:share relayed to the room
    end
    D->>S: booking:leave bookingId
```

---

## 11. Database

MongoDB is the system of record; each module owns one collection. Lines are Mongoose `ObjectId` references, labelled with the field that holds them. The diagram shows key fields only.

```mermaid
erDiagram
    User {
        ObjectId _id PK
        string role
        string email UK
        string firstName
        string middleName
        string lastName
        string password
        string authProvider
        string socialId
        int tokenVersion
        array accessScope
        boolean verified
        boolean isBanned
        boolean isAdminVerifiedDriver
        object driverData
        string fcmToken
        string stripeCustomerId
        ObjectId county FK
        string authorizationID
        object homeAddress
    }
    Booking {
        ObjectId _id PK
        ObjectId userId FK
        ObjectId driverId FK
        ObjectId countyId FK
        string tripType
        string tripReason
        string serviceDate
        string driverDropOffAt
        string bookingStatus
        string isApproved
        string paymentStatus
        float passengerCoPay
        float organizationContribution
        float totalPrice
        float billingMileage
        array pricingLegs
    }
    County {
        ObjectId _id PK
        ObjectId payersId FK
        ObjectId fundingSourceId FK
        object coversAreasGeoJSON
        string priceMethod
        string mileageSource
        float passengerCopayInside
        float passengerCopayOutside
        array geofences
        array pricingRules
        object zonePricing
        array mobilityBillingMap
        object eligibility
        object programRules
        object cancellationNoShow
        string effectiveFrom
        string effectiveTo
        boolean isActive
    }
    Payers {
        ObjectId _id PK
    }
    FundingSource {
        ObjectId _id PK
    }
    Mobility {
        ObjectId _id PK
    }
    Vehicle {
        ObjectId _id PK
    }
    VehicleAssign {
        ObjectId _id PK
    }
    DriverDuty {
        ObjectId _id PK
    }
    Payment {
        ObjectId _id PK
    }
    Driverrating {
        ObjectId _id PK
    }
    Reports {
        ObjectId _id PK
    }
    Chat {
        ObjectId _id PK
    }
    Message {
        ObjectId _id PK
    }
    Notification {
        ObjectId _id PK
    }
    SystemLog {
        ObjectId _id PK
    }

    User ||--o{ Booking : "userId"
    User |o--o{ Booking : "driverId"
    County |o--o{ Booking : "countyId"
    County |o--o{ User : "county"
    Mobility |o--o{ Booking : "mobilityRequirements"
    Payers ||--o{ County : "payersId"
    FundingSource |o--o{ County : "fundingSourceId"
    User ||--o{ VehicleAssign : "driverId"
    Vehicle ||--o{ VehicleAssign : "vehicleId"
    User ||--o{ DriverDuty : "driverId"
    Booking ||--o{ Payment : "bookingId"
    Booking ||--o{ Driverrating : "tripId"
    User ||--o{ Driverrating : "userId"
    Booking ||--o{ Reports : "tripId"
    User }o--o{ Chat : "participants"
    Chat ||--o{ Message : "chatId"
    User ||--o{ Notification : "receiver"
    User ||--o{ SystemLog : "actorId"
```

Other collections without relationships: `Faq`, `Rule`, `Facility`, `CompanySupport`, `PushNotification`, `BroadcastNotification`, `EmergencyContact`, `Bankcard`, `ResetToken`.

| Concern | Choice |
| :--- | :--- |
| Coordinates | Booking points are `[lng, lat]` arrays. County areas are GeoJSON `Polygon` / `MultiPolygon` |
| Auth lookups | `users.email` unique; `role` indexed; passwords are bcrypt hashes with `select: false`; social accounts have no password |
| Bookings | Indexed by `userId`, `driverId`, `serviceDate`, `bookingStatus`, `recurringBatchId` and schedule compounds |
| Audit trail | `systemlogs` stores who changed what (`CREATE` / `UPDATE` / `DELETE` with before/after values) for admin and dispatcher actions |
| Redis | OTPs (3 min), cached lookup lists, BullMQ jobs |
| Files | Local disk under `uploads/` |

---

## 12. API reference

### Conventions

- **Base URL:** `/api/v1` (Stripe webhook: `/api/stripe/webhook`)
- **Auth:** `Authorization: Bearer <accessToken>`
- **Uploads:** `multipart/form-data`; other fields may be sent as one JSON string in a `data` field.
- **List queries:** `page`, `limit`, `sort` (e.g. `-createdAt`), `searchTerm`, `fields`, plus plain `field=value` filters (repeat a key for "any of").

Success response:

```json
{ "success": true, "message": "…", "data": {}, "pagination": { "page": 1, "limit": 10, "total": 0, "totalPage": 0 } }
```

Error response:

```json
{ "success": false, "message": "…", "errorMessages": [{ "path": "…", "message": "…" }] }
```

The HTTP status code is the response status. `pagination` is only present on list endpoints. Outside production, errors also include `stack`.

In the tables: **Roles** `SA` = `SUPER_ADMIN`, `DP` = `DISPATCHER`, `DR` = `DRIVER`, `US` = `USER`. **Scope** = dispatcher page required (section 4). 📎 = accepts file upload.

### Auth — `/auth`

All `/auth` routes have the strict auth rate limit.

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| POST | `/auth/login` | Public | | `{ email, password, fcmToken }` → `{ role, accessToken, refreshToken }` |
| POST | `/auth/social-login` | Public | | `{ token, fcmToken, role?, social_type? }` — Firebase ID token |
| POST | `/auth/refresh-token` | Public | | `{ token }` or cookie → new token pair |
| POST | `/auth/forgot-password` | Public | | `{ email }` → emails a 6-digit OTP |
| POST | `/auth/resend-otp` | Public | | `{ email }` |
| POST | `/auth/verify-email` | Public | | `{ email, oneTimeCode }` → verifies account, or returns a reset token |
| POST | `/auth/reset-password` | Reset token | | Header `Authorization: <resetToken>`, `{ newPassword, confirmPassword }` — logs out all sessions |
| POST | `/auth/change-password` | SA DP DR US | `/profile` | `{ currentPassword, newPassword, confirmPassword }` — logs out all sessions |
| GET | `/auth/user/:id` | SA DP | `/riders` | User details with trip totals |
| DELETE | `/auth/delete-account` | SA | | Delete account |

### Users — `/user`, `/user-management`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| POST | `/user` 📎 | Public | | Sign up as `USER` or `DRIVER` (images only) |
| GET | `/user/profile` | SA DP DR US | `/profile` | Own profile |
| PATCH | `/user` 📎 | SA DP DR US | `/profile` | Update own profile (name, contact, location, photo, push setting) |
| PATCH | `/user/banned/:id` | SA DP | | Ban / unban a user or driver |
| POST | `/user/dispatcher` | SA DP | `/staff` | Create dispatcher `{ …, accessScope }` |
| GET | `/user/dispatcher` | SA DP | `/staff` | List dispatchers |
| PATCH | `/user/dispatcher/:id/routes` | SA DP | `/staff` | `{ accessScope }` |
| POST | `/user/driver` 📎 | SA DP | `/drivers` | Create an approved driver |
| GET | `/user/drivers` | SA DP US | `/drivers` | Driver list (riders get public fields only) |
| GET | `/user/riders` | SA DP | `/riders` | Rider list |
| GET | `/user/driver-applications` | SA DP | `/applications` | Pending driver applications |
| PATCH | `/user/driver-application` 📎 | DR | | Driver updates own application |
| POST | `/user-management` | SA DP | `/riders` | Create rider with generated password (emailed); optional `county`, `authorizationID`, `homeAddress: { address, coordinates: [lng, lat] }` |

### Bookings — `/booking`, `/bookings`, `/my-ongoing-bookings`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| POST | `/booking/check-rules` | SA DP US | | Contract-rule check without creating a booking → `{ countyId, zone, violations, allowAdminOverride }` (section 6) |
| POST | `/booking/calculate-price` | SA DP US | | Price quote (section 7) |
| POST | `/booking/bulk-assign` | SA DP | `/bookings` | Assign on-duty drivers to unassigned approved bookings (queued) |
| POST | `/booking` | SA DP US | | Create booking; recurring: `recurringBooking: true, selectedDate: ["monday", …], endDate` |
| GET | `/booking` | SA DP DR | | Pending bookings |
| GET | `/booking/approved` | SA DP | `/bookings` | Approved, ready to assign |
| GET | `/booking/my` | SA DP DR US | `/bookings` | Caller's bookings |
| GET | `/booking/scheduled` | SA DP DR | `/schedule` | Scheduled trips |
| GET | `/booking/history` | SA DP DR US | `/trips` | Trip history |
| GET | `/booking/history/export-fields` | SA DP DR US | `/trips` | Columns available for export |
| GET / POST | `/booking/history/export` | SA DP DR US | `/trips` | Export history (`/history/excel` is the old path) |
| GET | `/booking/:id` | SA DP DR US | `/bookings` | Booking details |
| PATCH | `/booking/:id` | SA DP DR US | `/bookings` | Update status / details. Riders and drivers: own booking only; fare fields are server-set |
| GET | `/booking/rider/:id` | SA | | A rider's bookings |
| GET | `/bookings/schedule` | SA DP | | Today's trips |
| GET | `/bookings/schedule/onboarding` | SA DP | | Today's counts by status |
| GET | `/my-ongoing-bookings` | SA DR US | | Ongoing bookings (mobile) |
| GET | `/my-ongoing-bookings/upcoming` | SA DR US | | Upcoming |
| GET | `/my-ongoing-bookings/recent-activity` | SA DR US | | Recent activity |
| GET | `/my-ongoing-bookings/:id` | SA DR US | | Booking details (mobile) |
| GET | `/my-ongoing-bookings/current` | DR | | Driver's current trip |
| GET | `/my-ongoing-bookings/next-trip` | DR | | Driver's next trip |
| GET | `/my-ongoing-bookings/all-trips` | DR | | Driver's trips |
| GET | `/my-ongoing-bookings/driver-overview-data` | SA DR | | Driver KPIs (`/overview-data` is an alias) |
| GET | `/my-ongoing-bookings/today` | US | | Rider's trip today |
| GET | `/my-ongoing-bookings/user/profile` | US | | Rider trip totals |

### Coverage & tariffs — `/counties`, `/mobility`, `/payers`, `/funding-sources`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/counties` | Public | | Active counties. `?countyId=<id>[,<id>]` filters, `?fields=a,b.c` selects fields (e.g. `name,programRules.tripReasons`) |
| GET | `/counties/check-location` | SA DP DR US | `/coverage` | `?lat=&lng=` — is the point covered? |
| GET | `/counties/:id` | SA DP DR US | `/coverage` | County details |
| GET | `/counties/admin/:id` | SA DP | `/coverage` | Admin view |
| POST | `/counties` 📎 | SA DP | `/coverage` | Create county (geofence as GeoJSON in `file` / `doc`) |
| PATCH | `/counties/:id` 📎 | SA DP | `/coverage` | Update county / rates |
| DELETE | `/counties/:id` | SA DP | `/coverage` | Delete county |
| GET | `/mobility`, `/mobility/:id` | SA DP DR US | `/settings` | Mobility types (wheelchair, stretcher …) |
| POST | `/mobility` 📎 | SA DP | `/settings` | Create (`image` → icon) |
| PATCH / DELETE | `/mobility/:id` | SA DP | `/settings` | Update / delete |
| GET | `/payers` | SA DP DR US | | Active payers |
| GET | `/payers/admin` | SA DP | `/finance` | All payers |
| GET | `/payers/:id` | SA DP DR US | `/finance` | Payer details |
| POST | `/payers` | SA DP | `/finance` | Create payer |
| PATCH / DELETE | `/payers/:id` | SA DP | `/finance` | Update / delete |
| GET | `/funding-sources`, `/funding-sources/:id` | SA DP DR US | `/finance` | Funding sources |
| POST | `/funding-sources` | SA | | Create |
| PATCH / DELETE | `/funding-sources/:id` | SA | | Update / delete |

### Fleet & drivers — `/vehicle`, `/vehicle-assign`, `/driver-duty`, `/applications`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/vehicle` | SA DP DR US | | Vehicles |
| GET | `/vehicle/:id` | SA DP DR US | `/fleet/:id` | Vehicle details |
| POST | `/vehicle` | SA | | Create vehicle |
| PATCH / DELETE | `/vehicle/:id` | SA | | Update / delete |
| GET | `/vehicle-assign`, `/vehicle-assign/:id` | SA DP | `/operations` | Assignments |
| POST | `/vehicle-assign` | SA | | `{ driverId, vehicleId }` |
| PATCH / DELETE | `/vehicle-assign/:id` | SA | | Update / delete |
| POST | `/driver-duty` | DR | | Toggle on / off duty |
| GET | `/driver-duty` | DR | | Current duty status |
| GET | `/driver-duty/history` | DR | | Own duty history |
| GET | `/driver-duty/active` | SA DP | | Drivers on duty now |
| GET | `/driver-duty/logs` | SA DP | `/drivers` | All duty logs |
| GET | `/applications/drivers` | SA DP | `/drivers` | Driver applications |
| PATCH | `/applications/:id` | SA | | Approve / reject a driver |

### Payments — `/payment`, `/bankcard`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/payment` | SA | | Payments |
| GET | `/payment/overview` | SA | | Revenue overview |
| GET | `/payment/export` | SA | | Excel export |
| POST / GET | `/bankcard` | SA US | | Save / get card details |
| POST | `/api/stripe/webhook` | Stripe | | Signature-verified webhook (section 8) |

### Communication — `/chat`, `/message`, `/notification`, `/notifications`, `/push-notification`

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| POST | `/chat/:id` | SA DR US | | Open / create chat with user `:id` |
| GET | `/chat` | US | | Own chats (`?search=`) |
| POST | `/message` 📎 | SA DP DR US | `/support` | `{ chatId, text, receiver? }` + optional `image`; participants only |
| GET | `/message/:chatId` | SA DP DR US | `/support` | Chat history; participants only (staff: any chat) |
| GET | `/notification` | SA DP DR US | `/notifications` | Own notifications |
| GET | `/notification/count-unread` | SA DP DR US | | Unread count |
| POST | `/notification` | SA DP DR US | `/notifications` | Create notification |
| PATCH | `/notification/read-all` | SA DP DR US | `/notifications` | Mark all read |
| PATCH | `/notification/:id` | SA DP DR US | `/notifications` | Mark one read |
| POST | `/notifications/send` | SA | | Broadcast `{ title, description, audience }` (queued) |
| GET | `/notifications` | SA | | Broadcast history |
| POST / GET | `/push-notification` | SA | | Send / list FCM push by role |

### Notification Management — `/notify`

Event-driven notifications (catalog in `notify.catalog.ts`). Settings are saved field by field, so two admins editing different events do not overwrite each other.

| Method | Path | Roles | Description |
| :--- | :--- | :--- | :--- |
| GET / PATCH | `/notify/settings` | SA | Event catalog + settings (enabled, urgency, channels, templates, timing, routing, test mode) |
| POST | `/notify/preview` | SA | Render a template with sample data |
| POST | `/notify/test-send` | SA | Send one test message to the admin |
| GET | `/notify/deliveries` | SA | Delivery history |
| POST | `/notify/deliveries/:id/resend` | SA | Resend one delivery |
| GET / PATCH | `/notify/preferences` | any signed-in user | Own channel preferences |
| GET / PATCH | `/notify/preferences/:userId` | SA DP (`/riders`) | A rider's preferences |
| POST | `/notify/acknowledge/:id` | SA DP | Acknowledge an urgent alert |
| POST | `/notify/sms/inbound` | Twilio | Inbound SMS (STOP / START) |

### Maps & driver tracking — `/maps`, `/driver-tracking`

The dashboard calls Google through these endpoints, so the browser key only needs **Maps JavaScript API**. All Google calls use the server key `GOOGLE_MAPS_API_KEY`; the key is never returned or logged. `/maps` has its own rate limiter (`mapsLimiter`) because address typing sends many requests.

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/maps/places/autocomplete` | SA DP | map pages | Address suggestions (Places API (New)) |
| GET | `/maps/places/:placeId` | SA DP | map pages | Address + coordinates for a suggestion |
| GET | `/maps/reverse-geocode` | SA DP | map pages | Street address for a point (Geocoding API; plus codes removed) |
| GET | `/maps/route` | SA DP | map pages | Street route with live traffic (Routes API) |
| POST | `/driver-tracking/locations` | DR | | Upload GPS points (on duty only) |
| GET | `/driver-tracking/live` | SA DP | `/live` or `/operations` | Latest position of active drivers |
| GET | `/driver-tracking/:driverId/track` | SA DP | `/driver-tracking` | GPS track for a time window (max 24 h) |

**Coordinates:** stored and sent as GeoJSON order `[longitude, latitude]`. Text shown to people is `lat, lng`.

**Google Cloud APIs the platform needs:** Maps JavaScript API (dashboard), Places API (New), Routes API, Geocoding API (server), Maps SDK for Android / iOS (apps). The legacy Places, Directions and Distance Matrix APIs are **not** used.

GPS points: the driver app sends a point about once a minute while on duty (uploaded every 5 minutes), and live trip positions (socket `location:share`) are also saved to the track. Points are buffered in Redis, then stored in hourly `DriverLocation` documents with a 90-day TTL. Days are counted in `BUSINESS_TIME_ZONE`.

### Admin, reports & content

| Method | Path | Roles | Scope | Description |
| :--- | :--- | :--- | :--- | :--- |
| GET | `/dashboard/statistics` | SA DP | | Overview numbers |
| GET | `/dashboard/admin/dashboard-overview` | SA DP | | Dashboard overview |
| GET | `/dashboard/active-trips` | SA DP | | Active trips |
| GET | `/dashboard/pending-trips` | SA DP | | Pending trips |
| GET | `/dashboard/pending-bookings` | SA DP | | Latest 5 pending bookings |
| GET | `/dashboard/admin/trip-distribution` | SA DP | | Trip distribution |
| GET | `/dashboard/rider/trip-history/:id` | SA DP | `/riders` | A rider's trip history |
| GET | `/system-logs` | SA DP | | Audit log. Filters: `module`, `action`, `entityId`, `actorRole` (`SUPER_ADMIN` or a dispatcher middle name) |
| GET | `/system-logs/actor-roles` | SA DP | | Options for the `actorRole` filter |
| POST | `/reports` | SA DP DR US | `/reports` | File a trip report |
| GET | `/reports/my` | SA DP DR US | `/reports` | Own reports |
| GET | `/reports`, `/reports/:id` | SA DP | `/reports` | All reports / details |
| PATCH | `/reports/:id` | SA DP | `/reports` | Update report |
| DELETE | `/reports/:id` | SA | | Delete report |
| POST | `/ratings` | SA US | | `{ tripId, rating, comment }` — own completed trip; driver taken from the trip |
| GET | `/ratings`, `/ratings/:id` | SA US | | Ratings |
| PATCH | `/ratings/:id` | SA US | | Edit own rating (`rating`, `comment`) |
| POST / GET | `/emergency-contact` | SA DR US | | Save / get own emergency contact |
| GET | `/contuct-dispatcher` | SA DP DR US | | Support contact numbers |
| POST | `/company-support` | SA | | Save support contact info |
| GET | `/company-support` | SA DP DR US | `/support` | Support contact info |
| GET | `/facilities-and-programs`, `…/:id` | SA DP DR US | `/cms` | Facilities and programs |
| POST | `/facilities-and-programs` | SA | | Create |
| PATCH / DELETE | `/facilities-and-programs/:id` | SA | | Update / delete |
| GET | `/faq` | Public | | FAQs (`?role=`) |
| POST | `/faq` | SA | | Create FAQ |
| PATCH / DELETE | `/faq/:id` | SA | | Update / delete |
| GET | `/rule/:type` | Public | | Legal / CMS page (e.g. `privacy`, `terms`, `about`) |
| POST | `/rule` | SA | | Create / update a page (rich text) |

---

## 13. Environment variables

Copy `.env.example` to `.env`. Never commit `.env`.

| Variable | Required | Description |
| :--- | :--- | :--- |
| `NODE_ENV` | yes | `development` / `production` / `test` |
| `IP`, `PORT` | yes | Bind address and port (e.g. `0.0.0.0`, `5000`) |
| `LOG_LEVEL` | | Winston level |
| `DATABASE_URL` | yes | MongoDB connection string |
| `BCRYPT_SALT_ROUNDS` | yes | e.g. `12` |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | yes | Long random secrets (32+ chars) |
| `JWT_ACCESS_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN` | yes | e.g. `1d`, `30d` |
| `JWT_ISSUER`, `JWT_AUDIENCE` | yes | Checked on every token |
| `COOKIE_SECURE` | | `true` in production (HTTPS) |
| `COOKIE_SAME_SITE` | | `lax` / `strict` / `none` |
| `CORS_ORIGINS` | | Comma-separated browser origins allowed to use cookies (e.g. the dashboard URL) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | yes | First `SUPER_ADMIN` |
| `EMAIL_FROM`, `EMAIL_USER`, `EMAIL_PASS`, `EMAIL_HOST`, `EMAIL_PORT` | yes | SMTP |
| `APP_DOWNLOAD_URL` | | Link used in emails |
| `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | yes | Stripe |
| `PAYMENT_SUCCESS_URL`, `PAYMENT_CANCEL_URL` | yes | Stripe Checkout redirects |
| `REDIS_HOST`, `REDIS_PORT` | yes | Redis (cache, OTP, Socket.IO adapter for live events across instances) |
| `BULLMQIP`, `BULLMQPORT` | yes | Redis for BullMQ (usually the same) |
| `FIREBASE_PROJECT_ID`, `FIREBASE_CLIENT_EMAIL`, `FIREBASE_PRIVATE_KEY` | yes | Firebase Admin service account — push **and** social login. Must be the same Firebase project the apps sign in with |
| `GOOGLE_MAPS_API_KEY` | yes | Server-side Google key (restrict by server IP): Routes API (route line, distance, pickup suggestion, dashboard routes), Places API (New) and Geocoding API (dashboard address search and addresses) |
| `BUSINESS_TIME_ZONE` | | Time zone for service days, fees and reports (default `America/New_York`) |
| `DASHBOARD_URL` | | Dashboard link used in emails and notifications |
| `DISPATCH_EMAIL` | | Fallback inbox for staff notifications when routing lists are empty |
| `EMAIL_FROM_NAME`, `EMAIL_REPLY_TO` | | Sender name and reply-to address |
| `SMS_ENABLED`, `SMS_PROVIDER`, `SMS_INBOUND_URL` | | Turn on SMS (needs Twilio A2P registration) |
| `TWILIO_MESSAGING_SERVICE_SID` | | Twilio Messaging Service (preferred over `TWILIO_NUMBER`) |
| `MFA_ENCRYPTION_KEY`, `MFA_ISSUER`, `MFA_REQUIRED` | | Staff two-factor sign-in (key required when MFA is used) |
| `BULLMQ_PREFIX` | | Queue name prefix (separate environments on one Redis) |
| `TRUST_PROXY` | | Set when running behind Nginx / a load balancer |
| `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_NUMBER` | | SMS |
| `CLAMAV_HOST`, `CLAMAV_PORT` | | Enable ClamAV upload scanning (default port `3310`) |

`tokenVersion`, `GOOGLE_CLIENT_*` and `FACEBOOK_CLIENT_*` in `.env.example` are no longer used (sessions use the per-user `tokenVersion`; social login uses Firebase).

---

## 14. Testing

```bash
npm test                                  # everything
npx jest tests/security --forceExit       # security suite
npx jest tests/pricing --runInBand        # pricing and contract rules
```

`npm run test:pricing` points to `jest.pricing.config.js`, which is not in the repo; use the `npx jest tests/pricing` command above.

| Folder | Covers |
| :--- | :--- |
| `tests/pricing/` | Contract rules (trip reasons, limits, stops, companions), inside / outside pricing, round-trip zones |
| `tests/riders/` | Rider home address |
| `tests/security/` | See below |

The security suite covers signup and profile mass assignment, dispatcher scope escalation, NoSQL injection, booking / chat / rating ownership, socket authentication, CSRF, session revocation, upload extension rules, malware detection (including a fake ClamAV server and the EICAR test file) and script removal from text input. The tests mock MongoDB, Redis and Firebase, so no services are needed.

Type check: `npx tsc --noEmit`.

---

## 15. Deployment

### Docker Compose

`docker-compose.yml` runs the **app** and **Redis**. MongoDB is **not** included — point `DATABASE_URL` at your MongoDB server.

```bash
docker compose up -d --build
docker compose ps
docker compose logs -f app
```

- The image (`node:20-alpine`) exposes and health-checks port **9999**, so set `PORT=9999` in `.env` when using Docker.
- The compose file publishes no app port; put a reverse proxy (e.g. Nginx with TLS) in front, or add a `ports` mapping.
- Inside a container `127.0.0.1` is the container itself: use `REDIS_HOST=redis` (already set by compose) and a reachable host for MongoDB.
- Mount `uploads/` as a volume if uploaded files must survive container rebuilds.
- **Several API instances** (behind a load balancer): live socket alerts reach users on every instance through the Socket.IO Redis adapter, which uses the same Redis as BullMQ. If Redis is not configured or not reachable when the server starts, the log shows a warning and Socket.IO stays in-memory, so live events only reach users on that one instance. Keep a single instance in that case. The load balancer also needs sticky sessions unless clients connect with `transports: ["websocket"]` only.

### Without Docker

After every `git fetch`, scan the incoming code **before** installing or building:

```bash
git fetch origin <branch>
node scripts/security/scan-malware.cjs --ref FETCH_HEAD
git merge --ff-only FETCH_HEAD
```

Then:

```bash
npm ci
npm run build
NODE_ENV=production npm start
```

### Production checklist

- [ ] `NODE_ENV=production`, `COOKIE_SECURE=true`, HTTPS in front of the server
- [ ] Strong `JWT_SECRET` / `JWT_REFRESH_SECRET` and a changed `ADMIN_PASSWORD`
- [ ] `CORS_ORIGINS` set to the dashboard URL(s)
- [ ] Stripe webhook endpoint registered with `STRIPE_WEBHOOK_SECRET`
- [ ] Firebase service account from the same project as the mobile apps
- [ ] ClamAV running and `CLAMAV_HOST` set (raise ClamAV `StreamMaxLength` for large media)
- [ ] Mobile apps send the access token when connecting to Socket.IO
- [ ] Regular MongoDB and `uploads/` backups
