# Module architecture

This server is a modular monolith. It runs as one process, but each domain in
`src/app/modules/<name>/` is kept separate enough that it can later be
rewritten on its own or moved to a separate service without breaking the rest.

## The rule

A module is used from outside only through its public entry points:

| Entry point | Who imports it | What it holds |
| :--- | :--- | :--- |
| `index.ts` | other modules, helpers, middlewares | models, types and functions other code may call |
| `jobs.ts` | `src/worker/*` only | background-job handlers (export files, bulk assign, duty flush, broadcasts) |
| `*.route(s).ts` | `src/app/routes/index.ts` only | the HTTP API |

Inside its own folder, a module can import any of its files.

```ts
// ✅ other module or helper
import { Booking, emitBookingStatus } from "../booking";

// ❌ reaching into another module's internals
import { Booking } from "../booking/booking.model";
```

`tests/architecture/moduleBoundaries.test.ts` enforces this, and `npm test`
fails on any deep import.

### Why `jobs.ts` is separate

Job handlers load BullMQ queues, which open Redis connections as soon as they
are imported. `index.ts` stays light, so importing `Booking` or `User` does
not pull in the queues and the export pipeline.

## Inside a module

Files keep the existing naming (`<module>.<role>.ts`). A large service is
split by use case. The `<module>.service.ts` file then only assembles the
service object the controller uses, so controllers and routes do not change.

```text
booking/
├── index.ts                       public API
├── jobs.ts                        worker entry points
├── booking.route.ts               HTTP surface
├── booking.controller.ts
├── booking.service.ts             assembles BookingServices
├── booking.create.service.ts      create single / recurring booking
├── booking.read.service.ts        lists and lookups
├── booking.update.service.ts      status flow, re-pricing, no-show
├── booking.tripHistory.service.ts trip history + export file
├── booking.pricing.service.ts     fare quote for the form
├── booking.dispatch.service.ts    bulk assign (queued)
├── booking.copay.ts               co-pay collection (Stripe)
├── booking.presenter.ts           per-role response shaping, notification copy
└── pricing/
    ├── tripPricing.ts             pure formulas (no DB)
    ├── tripDistance.ts            straight-line / Google route miles
    ├── pricingCounty.ts           which county tariff applies
    ├── rateCard.ts                rate card for zone + billing class
    ├── tripQuote.ts               getTripPrice
    └── fareAdjustments.ts         apply quote / cancel & no-show outcomes
```

`user/` and `auth/` follow the same layout:

- `user.account`, `user.directory`, `user.dispatcher` and `user.admin` services, plus `user.fields.ts`
- `auth.session`, `auth.password`, `auth.verification` and `auth.account` services

## Adding code

1. **New feature in an existing module.** Put it in the file for that use
   case, or add a new `<module>.<useCase>.service.ts` and register it in
   `<module>.service.ts`.
2. **Another module needs it.** Export it from that module's `index.ts`. Keep
   the export small: a function or a model, not the whole service object.
3. **A worker needs it.** Export it from `jobs.ts`.
4. **Naming.** Use names that say what something is (`fundingSourceId`,
   `isRiderFullyCovered`, `claimAuthorization`) and avoid abbreviations or
   generic names like `data2` or `tmp`.

## Moving a module to its own service

Because every outside caller goes through `index.ts`, extracting a module
takes four steps:

1. Run the module's folder as a new service (its routes, models and workers).
2. Replace the body of `index.ts` in the monolith with a client (HTTP or
   queue) that keeps the same function signatures.
3. Replace exported models that other modules query directly, such as `User`
   and `Booking`, with client calls. `grep -r 'from "../<module>"'` lists
   every caller.
4. Point `src/app/routes/index.ts` at the new service (or the API gateway).

Good first candidates, since they have few inbound dependencies:
`notification`, `broadcast_notification`, `systemLog`, `payment` and the
pricing engine (`booking/pricing`).
