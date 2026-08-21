# Print-order — architecture

Components, wiring, and what this module hands to the rest of the app.
Back to the [index](./README.md).

---

## 1. Files and responsibilities

| File | Role |
|---|---|
| `print-order.controller.ts` | The nine routes. No `@Throttle` anywhere — everything runs on the global 100/min-per-IP baseline (`app.module.ts:44`). |
| `print-order.service.ts` | 1381 lines and the whole module's weight: owner scoping, order creation, pricing orchestration, paper accounting, the shop queue, the forward-only status walk, progress upsert, cancellation, and the admin cost breakdown (`findOneForAdmin`). |
| `order-serial.service.ts` | Mints the counter-facing `DD-XXX` number. **Called by payments, never from this module.** |
| `order-serial.module.ts` | Exists only to break a module cycle — see [§3](#3-the-cycle-this-wiring-avoids). |
| `dto/create-print-order.dto.ts` | `CreatePrintOrderDto` + `CreatePrintDto`. Carries **no** `userId`/`anonId` and **no** amount. `MAX_PRINTS_PER_ORDER = 50` (`:19`). |
| `dto/update-order-status.dto.ts` | `PrintOrderStatus` — the statuses a shop may *set*, deliberately excluding `AWAITING_PAYMENT` (`:11`). |
| `dto/report-progress.dto.ts` | snake_case telemetry from the Go print client. |
| `dto/update-print-order.dto.ts` | Dead — see [§5](#5-dead-and-disconnected-code). |
| `entities/print-order.entity.ts` | Dead — an empty class. See [§5](#5-dead-and-disconnected-code). |
| `print-order.module.ts` | Wiring. Exports nothing. |

### The service split

`PrintOrderService` owns everything about an order **except** two things, and
both exclusions are deliberate:

- **The price formula** lives in `src/lib/cost.ts` — a pure function of
  `(job, rateCard)` with no I/O and no ambient state, which is what keeps it
  exhaustively testable (`cost.spec.ts`). `PricingService.getActiveCard`
  (`pricing.service.ts:104`) resolves the DB rows into the `ResolvedRateCard`
  that function takes. `PrintOrderService` reads the card **once per order**
  (`print-order.service.ts:309`), outside the per-line-item loop: prices are
  editable at runtime now, and fetching per line item would let a card activated
  mid-request price half an order at the old rates and half at the new — while
  the order carried a single `rateCardId` that explained neither.
- **The `AWAITING_PAYMENT → RECEIVED` transition** lives in `PaymentsService`.
  See the one rule on the [index](./README.md).

Within the service, `create` is deliberately split into three private methods so
the transaction has a seam:

| Method | Line | Why it is separate |
|---|---|---|
| `assertPaperAvailable` | `:447` | Runs **after** pricing, because both walk the same resolved line-item options and an unpriceable job should fail as unpriceable, not as out of paper. |
| `createOrderRows` | `:525` | Wraps `createOrderTransaction` and converts a Prisma `P2002` back into the 400 the pre-check would have given. |
| `createOrderTransaction` | `:555` | The `$transaction` itself: order + all line items, atomically. |

`loadPrinterOrdersPage` (`:886`) is split out of `findPrinterOrders` for a
cache-specific reason: the cached value must be **exactly the response body**,
already mapped and flattened, so nothing downstream depends on a Prisma row
surviving a JSON round trip (`Decimal` and `Date` both come back as strings).
See [caching §2](./caching.md#2-what-is-cached).

---

## 2. Dependencies

```mermaid
flowchart TD
    subgraph PO["src/printing/print-order"]
        C[PrintOrderController] --> S[PrintOrderService]
        OS[OrderSerialService]
    end

    S --> PR[PrismaService]
    S --> PAY[PaymentsService]
    S --> DI["DeviceIdentityService (devices/)"]
    S --> PRC["PricingService (printing/pricing)"]
    S --> CA["CacheService (lib/cache)"]

    S -.->|pure fn| COST["lib/cost.ts<br/>calculateCostWithCoverages · sheetsForPrint"]
    PRC --> COST

    C --> G1["PublicAuthGuard (auth/)"]
    C --> G2["AuthGuard (auth/)"]
    C --> G3["RequirePermissionGuard (auth/)"]
    C --> OW["@Owner() → OwnerContext (common/)"]

    PAY --> OS
    PAY --> CA
    OS --> PR2[PrismaService]
    DI --> CA

    style OS fill:#1f6feb22,stroke:#1f6feb
```

| Dependency | Used for |
|---|---|
| `PrismaService` | `printOrder`, `print`, `fileProcess`, `printer`, `printOrderProgress`, `user` |
| `PaymentsService` | `createPaymentSession` (`:374`) and the `ABANDONED_AFTER_MS` constant used by `cancel` (`:769`) |
| `DeviceIdentityService` | `resolvePrinterIdentity(userId)` in `findPrinterOrders` (`:837`) and `updateStatuses` (`:958`); `resolve(userId, deviceId)` in `reportProgress` (`:1121`) |
| `PricingService` | `getActiveCard()` — the one read of the active rate card per order |
| `CacheService` | The `queue` namespace only. See [caching.md](./caching.md) |
| `src/lib/cost.ts` | `calculateCostWithCoverages`, `sheetsForPrint`, `BANNER_SHEETS`, `ResolvedRateCard` — imported directly, not injected; it is a pure module |

Note the arrow that **does not** exist: `PrintOrderService` never calls
`OrderSerialService`. The serial is minted from the payments side.

---

## 3. The cycle this wiring avoids

`PrintOrderModule` imports `PaymentsModule` (it opens payment sessions).
`PaymentsModule` needs to mint a serial the moment a payment settles. If
`assignSerial` were a method on `PrintOrderService`, `PaymentsModule` would have
to import `PrintOrderModule`, and the two would close a cycle.

`OrderSerialModule` (`order-serial.module.ts:9`) is the escape hatch: it lives in
this folder, holds one provider, and depends on nothing but Prisma.

```mermaid
flowchart LR
    POM[PrintOrderModule] --> PAYM[PaymentsModule]
    PAYM --> OSM[OrderSerialModule]
    OSM --> PRM[PrismaModule]
    POM -.->|"NOT imported —<br/>this is what keeps it acyclic"| OSM

    style OSM fill:#23863622,stroke:#238636
```

> **Do not move `assignSerial` onto `PrintOrderService`, and do not add
> `OrderSerialModule` to `PrintOrderModule.imports` "for tidiness".** The first
> closes the cycle; the second is harmless today but is the step that makes the
> first look reasonable. The docblock on `order-serial.service.ts:9` records this.

---

## 4. Module wiring (`print-order.module.ts`)

```ts
imports: [PrismaModule, AuthModule, ConfigModule, PaymentsModule,
          DevicesModule, PricingModule],
controllers: [PrintOrderController],
providers: [PrintOrderService],
```

- **`DevicesModule`** is imported for `DeviceIdentityService` alone. Progress
  reporting needs the same *(authenticated printer, reported device id)*
  resolution the device endpoints use, and duplicating that lookup is how the
  two would drift apart (`print-order.module.ts:8`).
- **`PricingModule`** because prices are database rows now, not constants in
  `src/lib/cost.ts` (`print-order.module.ts:12`).
- **`ConfigModule`** is imported but nothing in this module injects
  `ConfigService`. Harmless; see [§5](#5-dead-and-disconnected-code).
- **`CacheService`** is not in `imports` because `CacheModule` is `@Global()`
  (`src/lib/cache/cache.module.ts`).

**Exports: nothing.** `PrintOrderService` is deliberately not exported — no other
module should be creating, pricing or transitioning orders. Everything another
module legitimately needs is either a Prisma read of its own (payments) or the
separately-exported `OrderSerialService`.

---

## 5. Dead and disconnected code

Worth knowing before you go looking for a bug in it.

| Thing | Status |
|---|---|
| `entities/print-order.entity.ts` | `export class PrintOrder {}` — an empty class from the Nest CLI generator. Nothing imports it. The real model is Prisma's. |
| `dto/update-print-order.dto.ts` | `UpdatePrintOrderDto extends PartialType(CreatePrintOrderDto)`. **Nothing imports it and there is no update route.** That is correct: a PATCH on an order would let a caller alter a line item — and therefore the price — of an order that may already be paid. If you delete it, do not add the route back. |
| `ConfigModule` in `print-order.module.ts` | Imported; no `ConfigService` injection anywhere in the module. |
| `Printer.storedPages` / `minPageThreshold` | Superseded by `storedPlainPages`/`minPlainPageThreshold`. Kept because `deploy.ps1` never rolls the database back (expand/contract, `prisma/MIGRATIONS.md`). **No code reads or writes them.** |
| `PrintOrder.sheetsRequired` | Same: superseded by `plainSheetsRequired` + `bannerSheetsRequired`, kept for the same rollback rule, read by nothing. |
| `PaymentStatus.REFUNDED` | Enum member with no writer. There is **no refund path in this codebase** — which is why `cancel` refuses anything with a `SUCCESS` payment. |
| The `CreatePrintDto` field initialisers | Not dead, but **not the only defaulting either**. `copies = 1`, `sides = SINGLE_SIDED`, … are declared on the DTO *and* re-applied as `?? 1` / `?? 'SINGLE_SIDED'` in three places: pricing (`:312`–`:329`), the paper check (`:460`–`:470`) and the persisted rows (`:588`–`:597`). The redundancy is load-bearing — those three must agree about a line item that omits a field, and the comment at `:459` says so. Change one, change all three. |

---

Next: [workflows.md](./workflows.md) · [domain-rules.md](./domain-rules.md) ·
back to the [index](./README.md).
