# Client issues 2026-12-14 — Backend (loggistick)

Status: analysis only, nothing below is implemented yet (except §0).
Sister files: `../logiss-admin-dashboard/CLIENT_ISSUES_2026-12-14.md`, `../kabirnazari/CLIENT_ISSUES_2026-12-14.md`.
Legend: **CONFIRMED** = code read proves it, **SUSPECTED** = likely, needs a check (often prod data).

---

## 0. Appointment time / pickup time / minimum notice — DONE (uncommitted)

- New `POST /booking/suggest-pickup` → `booking.pickupSuggestion.ts` (Routes API, TRAFFIC_AWARE, 2 passes).
- New `programRules.arrivalBufferMinutes` (default 5) on counties.
- Minimum notice already existed: `advanceBookingHoursInside/Outside`, measured from pickup.
- Tests: `tests/booking/pickupSuggestion.test.ts` (28 pass).

---

## 1. Recent addresses / address history

### Existing
- `User.homeAddress {address, coordinates}` — one address per rider (`user/user.model.ts:168-179`). Set only on staff rider create (`user-management/user-management.service.ts:63-67`). No update path, not read by booking code.
- `GET /booking/rider/:id` (rider's bookings) — **SUPER_ADMIN only** (`booking/booking.route.ts:150-155`).

### Bugs / gaps in existing
| # | Status | Problem |
|---|---|---|
| 1.1 | CONFIRMED | Bookings store **coordinates only** (`booking.model.ts:13-25`). No address text anywhere → history cannot show labels without reverse geocoding. |
| 1.2 | CONFIRMED | `homeAddress` cannot be edited after the rider is created. |
| 1.3 | CONFIRMED | Only one stop is stored (`stopAddress: [Number]`); extra stops are lost. |
| 1.4 | CONFIRMED | `userId ?? user.id` (`booking.create.service.ts:107`): a staff booking without `userId` is saved under the dispatcher, not a passenger (admin UI blocks this; direct API does not). |
| 1.5 | CONFIRMED | Dispatchers cannot read a rider's booking history (route is SUPER_ADMIN only). |

### New (to build)
- Booking: optional `pickupAddress`, `dropOffAddress`, `stopAddresses[]` text (schema + zod).
- Per-passenger history store (`{address, coordinates, lastUsedAt, useCount}`), dedupe on normalized text + rounded coordinates.
- Upsert **after** the booking is saved, always under the passenger (`payload.userId`), never the actor.
- `GET /user/me/recent-addresses` (rider) and `GET /user/:id/recent-addresses` (staff with bookings route), most recent first, capped (~10).
- Optional backfill from old bookings (needs reverse geocoding).

---

## 2. Trip reason × inside/outside (Funding Source policy)

The rule engine itself is correct: `evaluateContractRules` blocks a reason with `outside: "blocked"` when the route leaves the geofence (`booking.contractRules.ts:220-239`, tests in `tests/pricing/contractRules.test.ts` pass). The client's miss comes from config defaults and paths that skip the check.

### Existing
- Reason match is case/space-insensitive; unknown reason is a violation (`booking.contractRules.ts:221-230`).
- Zone uses the same route (pickup → stop → dropoff) as pricing.
- Enforced on `POST /booking/calculate-price` (`booking.pricing.service.ts:28`) and `POST /booking` (`booking.create.service.ts:116`), riders and staff, recurring included.
- Admin override needs `eligibility.allowAdminOverride` + a reason.

### Bugs in existing
| # | Status | Problem | Effect |
|---|---|---|---|
| 2.1 | SUSPECTED (prod data) | `tripReasons.outside` schema default is `"allowed"` (`serviceAndTariff/counties/counties.model.ts:63-67`, validation `:95-96`); `.lean()` reads don't apply defaults, so a missing value is "not blocked". | A funding source saved via API/seed/old version allows Personal outside. **Check Chesterfield in prod DB first.** |
| 2.2 | CONFIRMED | No `tripReasons` configured → reason check skipped entirely (`booking.contractRules.ts:221`, `:367`). | Any reason allowed anywhere. |
| 2.3 | CONFIRMED | `PATCH /booking/:id` never runs contract rules (`booking.update.service.ts:350-371`); `tripReason` is not in `PRICING_INPUTS` (`:39-48`). | Staff can edit a booking to Personal + outside dropoff. |
| 2.4 | CONFIRMED | County lookup by pickup point ignores effective date in rules (`booking.contractRules.ts:74-80`) but pricing filters it (`pricing/pricingCounty.ts:39-47`). | With overlapping contracts, rules and copay can come from different contracts. |
| 2.5 | CONFIRMED (low) | Round-trip return leg is priced but its zone is not rule-checked (`pricing/tripQuote.ts:92-94`). | Same route reversed in practice. |
| 2.6 | CONFIRMED | Message wording differs from client text. | — |

### New (to build)
- Exact message: `Booking not permitted. {Reason} trips outside {Funding Source} are not allowed under this Funding Source policy.` (+ inside variant).
- Run `assertContractRulesBeforePrice` on PATCH when reason / addresses / stop / county / date change.
- Decide + migrate: default `outside` for new reasons = `"blocked"`, and store explicit values on all existing funding sources.
- Tests: calculate-price without reason, PATCH re-check, missing-value defaults.

---

## 3. Notifications + driver applications

### Existing
- `Notification` model: `text, sender, receiver (one user), referenceId, screen (booking/chat/push_notification), read, description, type (admin/user)` (`notification/notification.model.ts:6-41`). Non-unique indexes.
- Sockets: each user joins only `user:<id>` (`helpers/socketHelper.ts:257`). No role rooms.
- `sendNotifications` saves + emits `get-notification::<id>` (`helpers/notificationsHelper.ts:51-61`).
- `notifyAdmins` → **one** SUPER_ADMIN via `findOne` (`:71-96`). `notifyAllAdmins` → all SUPER_ADMINs on `admin:notification`, used only by copay (`helpers/stripeCopay.ts:191`).
- APIs: list own, mark one read, mark all read, count unread (`notification/notification.service.ts:72-131`).
- Push via BullMQ queue; driver assign push (`booking.create.service.ts:224`, `booking.update.service.ts:590`), rider push on assign/arrive only.
- Driver applications: list `GET /user/driver-applications`; decision `PATCH /applications/:id` **SUPER_ADMIN only**, approved/rejected, email only (`applications/applications.route.ts:16-19`, `applications.service.ts:27-75`).

### Bugs in existing
| # | Status | Problem | Client symptom |
|---|---|---|---|
| 3.1 | CONFIRMED | `notifyAdminOfPendingBooking` returns when the booking is approved (`booking.create.service.ts:184`); staff bookings are auto-approved. | Only rider bookings notify → "some bookings missing". |
| 3.2 | CONFIRMED | `notifyAdmins` uses `findOne` → one random SUPER_ADMIN; dispatchers never receive. | Missing notifications. |
| 3.3 | CONFIRMED | Booking notice emits `get-notification::<id>`, the dashboard only listens to `admin:notification`. | Nothing live; appears only after reload. |
| 3.4 | CONFIRMED | Recurring series: one notice per batch, `referenceId` = batch UUID, not a booking id (`booking.create.service.ts:300`); worker sends none (`worker/booking.worker.ts:113-144`). | Recurring trips missing / not clickable. |
| 3.5 | CONFIRMED | Recurring notice only after `waitUntilFinished`; on timeout the batch is deleted and no notice (`booking.create.service.ts:296-307`). | Missing notifications. |
| 3.6 | CONFIRMED | Broadcast audience "ALL" includes DISPATCHER and stores rows for them (`broadcast/broadcast.service.ts:33-36`, `:139-153`). | Driver/rider messages on Dispatch Dashboard. |
| 3.7 | SUSPECTED | Staff booking without `userId` → rider notices go to the staff account (see 1.4). | Rider notices on dashboard. |
| 3.8 | CONFIRMED | No recipient role / event type / redirect link on notifications. | Cannot filter by role or open the record. |
| 3.9 | CONFIRMED | `count-unread` route lacks `checkDispatcherRoute` while list/read-all have it (`notification/notification.routes.ts:46-54`). | Inconsistent dispatcher access. |
| 3.10 | CONFIRMED | Rejecting a driver does not end an open duty session; assign checks duty only (`booking.update.service.ts:255-262`, `booking.bulkAssign.ts:56-68`). | Rejected driver still assignable. |
| 3.11 | CONFIRMED | Booking create does not validate `driverId` (role / approval / duty) (`booking.create.service.ts:93-98`, `:235`). | Unapproved driver assignable at create. |
| 3.12 | CONFIRMED | Application decision is SUPER_ADMIN only; frontend also sends `isAdminVerifiedDriver` which is ignored. | Dispatcher gets 403 → "no approve/reject". |
| 3.13 | SUSPECTED | Staff recurring booking with a driver forced to `pending` (`booking.create.service.ts:291`). | — |

### New (to build)
1. **Model**: `recipientRole`, `eventType` (enum), `entityType` + `entityId`, `link`, `dedupeKey` (unique per recipient) — idempotent create.
2. **Fan-out**: dispatch/admin room (`role:dispatch`) + per-user rows for every active SUPER_ADMIN and DISPATCHER (respect dispatcher route/county scope).
3. **Events (dispatch)**: new booking (every booking incl. staff, each recurring occurrence, round-trip), rider cancellation, will-call request (concept not present yet), new driver application, driver status change, operational alerts.
4. **Events (driver)**: assignment, reassignment, trip modification, cancellation, instructions — socket + push.
5. **Events (rider)**: booking confirmation, driver assigned, driver arrived, status updates, cancellation, payment confirmation.
6. **Driver applications**: statuses `pending / approved / rejected / info_requested`, `rejectionReason`, `infoRequest` note, allow dispatchers (permission), notify applicant (push + in-app + email), end duty on reject/ban, assignment check = role DRIVER + approved + verified + not banned + on duty (single, bulk and create).
7. Tests: one notification per booking (single, multi, recurring, round-trip), role isolation, dedupe, link/entity correctness.

---

## Implementation status (2026-12-14)

Full handover / progress tracker: `../IMPLEMENTATION_PROGRESS.md`. Nothing is committed yet.

| # | Item | Status |
|---|------|--------|
| 2 | Trip reason × outside county: client message, checked before price/payment/confirmation, re-checked on PATCH | Done, tested |
| 3 | Every booking notifies dispatch (single, recurring summary, round trip, will-call); rider gets "received"/"confirmed" | Done, tested |
| 3 | Notification fields: recipientRole, event, entityType, entityId, link, dedupeKey (unique per receiver) | Done, tested |
| 3 | Role routing: super admins + dispatchers by page access (`notifyStaff`); broadcast "ALL" = riders + drivers | Done, tested |
| 3 | Driver applications: approve / reject (reason required) / request info (note required); dispatchers with `/applications`; applicant gets in-app + push + email; duty ended on reject / info request / ban | Done, tested |
| 3 | Application re-sent → back to pending + dispatch told; duty on/off → dispatch told | Done, tested |
| 3 | Only approved, verified, not banned drivers can be assigned (create / PATCH / bulk) | Done, tested |
| 1 | Address text on bookings + `recentAddress` module, `GET /recent-addresses/me`, `GET /recent-addresses/:userId` | Done, tested |

Also fixed: the 2 old failing tests in `sys-booking.test.ts` (unmocked TripActivity) and the `driverApplications.test.ts` timeouts (unmocked email).

New tests: `tests/notifications/*`, `tests/recentAddress/*`, `tests/pricing/tripReasonPolicy.test.ts`, `tests/booking/pickupSuggestion.test.ts`, more cases in `tests/security/sys-booking.test.ts`, `driverApplications.test.ts`, `sys-fleet-duty-reports.test.ts`.

Production note: the Chesterfield funding source must have Personal / Shopping / Community-Recreation set to `outside: blocked` in its config on the VPS (local DB fixes do not reach production).
