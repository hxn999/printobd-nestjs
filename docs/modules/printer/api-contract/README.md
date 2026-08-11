# Printer Module — API Contract

Base path: `/api/printer` (`API_PREFIX` = `api`).

Source: `src/printer/printer.controller.ts`, `src/printer/printer.service.ts`, `src/printer/dto/*.ts`.

A **printer** is the shop-facing record of one machine: the printing point it sits at, the operator account it reports through, and how much paper it is holding. It is not the machine itself — that is a [`Device`](../../devices/api-contract/README.md), which checks in on its own schedule and is identified by a reported `device_id`. One printer, one printing point, one connected operator.

Three things about a printer decide whether it can take an order: its `state` (below), `connectedUserId` (a printer with nobody connected is invisible to every fulfilment path, so an order sent there could never be printed *or* cancelled) and its paper stock (below). They are checked in that order, so a shop that has deliberately closed is reported as closed rather than as low on paper.

## Auth & guards, by route

| Route | Guard | Permission |
|---|---|---|
| `POST /` | `AuthGuard` + `RequirePermissionGuard` | `PRINTER_WRITE` |
| `GET /` | ″ | `PRINTER_READ` |
| `GET /:id` | ″ | `PRINTER_READ` |
| `PATCH /:id` | ″ | `PRINTER_WRITE` |
| `POST /:id/paper` | ″ | `PRINTER_WRITE` |
| `DELETE /:id` | ″ | `PRINTER_WRITE` |

Every route here is administrative — there is **no vendor self-service surface**. A shop operator cannot edit their own printer or record their own refill; both require `PRINTER_WRITE`, which today means an admin. That is a real operational constraint worth knowing about before designing a shop-facing UI on top of this.

> The printer catalogue *is* readable without any of this, indirectly: `POST /api/print-order` looks a printer up unscoped, because which printing points exist is public information. What is not public is anything on this module's responses.

Global pipeline as everywhere else: `ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true })`, CSRF on non-GET, errors normalized to `{ statusCode, message, requestId }`.

## Printer state

`state` is the kill switch: an operator's explicit statement about whether this machine is open for business. Set it through `PATCH /api/printer/:id`.

| `state` | `POST /api/print-order` | `GET /api/print-order/my-printer-orders` (the machine's poll) | `POST /api/print-order/update-status` |
|---|---|---|---|
| `ONLINE` | accepted | the paid queue | works |
| `DRAINING` | **refused `400`** | the paid queue | works |
| `OFFLINE` | **refused `400`** | **empty page** | works |

- **`DRAINING` is the everyday "off".** The shop closes to new business and finishes the jobs customers have already paid for. This is what a normal admin-panel toggle should set — closing time, a queue that needs clearing, a machine about to be serviced.
- **`OFFLINE` is the emergency stop.** New orders are refused *and* the paid queue is withheld from the machine. For a printer that is broken, stolen, or being moved.
- **`update-status` is never gated**, in any state. An operator has to be able to mark work done — including work printed by hand — on a machine that is closed, and the paper deduction has to follow it, or a retired printer's stock is wrong forever.

> ⚠️ **`OFFLINE` strands paying customers.** `PrintOrderService.cancel` refuses to delete any order carrying a `SUCCESS` payment — the money moved, and there is no refund path in this codebase. So a paid `RECEIVED` order on an `OFFLINE` printer can be neither printed, nor cancelled, nor refunded, by anyone, through any endpoint. **Set `DRAINING` first and let the queue empty**; reach for `OFFLINE` only when the machine genuinely cannot print, and expect to resolve any orders left behind by hand.

The empty poll on `OFFLINE` is an empty page, not a `403`: the print client polls on a loop, and a printer being out of service is a normal state to poll during, not an error to retry against.

`state` is **not** the same thing as `connectedUserId = null`. That means no operator account is linked — an incidental condition, and one that also breaks fulfilment, because both the poll and `update-status` resolve the printer *through* that column. Clearing it to close a shop would strand the queue with no way to work it off.

It is also unrelated to [`FleetControl.killSwitch`](../../devices/api-contract/README.md) and `Device.held`, which stop machines **updating their software**. Different lever, different blast radius — hence the different name.

## Paper stock

Two columns govern whether the printer accepts work:

| Field | Meaning |
|---|---|
| `storedPages` | Sheets currently loaded in the tray. |
| `minPageThreshold` | Reserve floor. Orders are refused if fulfilling them would leave the tray below this. |

**Sheets, not pages.** A double-sided print puts two sides on one piece of paper, so a 10-page duplex job consumes 5 sheets. Every order also consumes **one extra sheet for the banner** — the separator carrying the order's `serialNo` — once per order, not once per print.

**Accepted when** `storedPages − (sheets owed by paid-but-unprinted orders) − sheetsRequired >= minPageThreshold`. The floor is inclusive: landing exactly on it is fine. Full rules and worked examples: [print-order contract](../../print-order/api-contract/README.md#paper-availability).

**Decremented on fulfilment.** Moving an order to `PRINTED` or `SENT` via `POST /api/print-order/update-status` subtracts its sheets, exactly once, in the same transaction as the status write. Nothing in *this* module decrements stock.

`storedPages` may go **negative**. A machine that printed on paper the backend did not know about is a real state, and clamping at zero would hide it; the placement check reads a negative value as "no paper", which is the right answer.

> **A printer defaults to `storedPages: 0` and therefore takes no orders.** New printers, and every printer that existed before this feature shipped, start empty. Somebody has to enter the tray count before the machine will accept anything. Defaulting to an optimistic number instead would have made the whole check a no-op that nobody noticed was unconfigured.

## Objects

### Printer

```json
{
  "id": 3,
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "state": "ONLINE",
  "storedPages": 494,
  "minPageThreshold": 30
}
```

`GET /` and `GET /:id` additionally embed the relations:

```json
{
  "id": 3,
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "state": "ONLINE",
  "storedPages": 494,
  "minPageThreshold": 30,
  "printingPoint": { "id": 1, "varsityId": 1, "name": "Central Library" },
  "connectedUser": { "id": 9, "email": "shop@example.com", "fullName": "Front Desk" }
}
```

`connectedUser` is narrowed to those three fields; the rest of the user row never leaves this API. `POST`, `PATCH` and `POST /:id/paper` return the bare printer without relations.

---

## `POST /api/printer`

Create a printer.

**Permission:** `PRINTER_WRITE`

### Body — `CreatePrinterDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `name` | `string` | yes | non-empty |
| `printingPointId` | `number` | yes | integer; must reference an existing printing point that has no printer yet |
| `connectedUserId` | `number` | no | integer; must reference an existing user who is not already connected to another printer |
| `state` | `ONLINE \| DRAINING \| OFFLINE` | no | default `ONLINE` |
| `storedPages` | `number` | no | integer, min `0`, default `0` |
| `minPageThreshold` | `number` | no | integer, min `0`, default `30` |

```json
{
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "state": "ONLINE",
  "storedPages": 500,
  "minPageThreshold": 30
}
```

### Validation sequence (in order)

1. `printingPointId` must reference an existing printing point → `404`.
2. `connectedUserId`, if given, must reference an existing user → `404`.
3. The write must not violate either one-to-one constraint (`printingPointId`, `connectedUserId`) → `409`.

Steps 1–3 run inside one transaction.

### Response — `201 Created`

The created printer (bare, no relations).

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure (missing `name`, non-integer id, negative `storedPages`/`minPageThreshold`) |
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_WRITE` |
| `404` | `printingPointId` or `connectedUserId` doesn't exist |
| `409` | The printing point already has a printer, or the user is already connected to one |

---

## `GET /api/printer`

Every printer, with its printing point and connected user. Unpaginated.

**Permission:** `PRINTER_READ`

### Response — `200 OK`

An array of printers in the embedded shape above.

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_READ` |

---

## `GET /api/printer/:id`

**Permission:** `PRINTER_READ`

### Response — `200 OK`

One printer in the embedded shape above. This is how you read current paper stock.

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_READ` |
| `404` | No such printer |

---

## `PATCH /api/printer/:id`

Partial update. Every field of `CreatePrinterDto` is optional here.

**Permission:** `PRINTER_WRITE`

### Body — `UpdatePrinterDto`

Same fields and constraints as `CreatePrinterDto`, all optional.

```json
{ "storedPages": 500, "minPageThreshold": 30 }
```

**This is the kill switch.** There is no dedicated toggle route — flipping a printer on or off is a one-field `PATCH`:

```json
{ "state": "DRAINING" }
```

See [Printer state](#printer-state) for what each value gates, and read the `OFFLINE` warning there before wiring it to a button.

> **`storedPages` here is absolute — it *sets* the count.** For a refill, use `POST /:id/paper` instead. The difference matters under concurrency: reading 40, loading 500 and writing 540 silently puts back the sheets of any order that printed in between. Reserve this route for an admin correcting a figure that is simply wrong.

### Validation sequence (in order)

1. The printer must exist → `404`.
2. `printingPointId`, if given, must reference an existing printing point → `404`.
3. `connectedUserId`, if given, must reference an existing user → `404`.
4. Neither one-to-one constraint may be violated → `409`.

### Response — `200 OK`

The updated printer (bare, no relations).

### Errors

| Status | Cause |
|---|---|
| `400` | Validation failure |
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_WRITE` |
| `404` | No such printer, printing point or user |
| `409` | Printing point or user already taken by another printer |

---

## `POST /api/printer/:id/paper`

Record a paper refill: `storedPages += addPages`.

**Permission:** `PRINTER_WRITE`

### Body — `AddPrinterPaperDto`

| Field | Type | Required | Constraints |
|---|---|---|---|
| `addPages` | `number` | yes | integer, min `1`, max `100000` |

```json
{ "addPages": 500 }
```

**Relative, not absolute.** The addition happens in the database, so a deduction landing at the same moment survives it. This is the endpoint a "refilled the tray" button should call.

`addPages` must be **positive**. Adding zero is a no-op that reads as a successful refill, and a negative value would be a back door for setting stock without the intent a `PATCH` carries — taking paper *out* of a tray is a correction, not a refill. The `100000` ceiling makes a fat-fingered extra digit a `400` rather than a printer that never runs out again.

### Response — `201 Created`

The updated printer, with its new `storedPages` (bare, no relations).

```json
{
  "id": 3,
  "name": "Front desk HP",
  "printingPointId": 1,
  "connectedUserId": 9,
  "storedPages": 994,
  "minPageThreshold": 30
}
```

### Errors

| Status | Cause |
|---|---|
| `400` | `addPages` missing, not an integer, `< 1`, or `> 100000` |
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_WRITE` |
| `404` | No such printer |

---

## `DELETE /api/printer/:id`

**Permission:** `PRINTER_WRITE`

Deleting a printer cascades to its orders (`PrintOrder.printerId` is `onDelete: Cascade`), its serial counters and its devices. There is no soft delete.

**To take a printer out of service, set `state` — do not delete it, and do not clear `connectedUserId`.** `PATCH /api/printer/:id { "state": "DRAINING" }` stops new orders while the machine finishes its paid queue; `OFFLINE` stops everything. Clearing `connectedUserId` also stops new orders, but it resolves the printer for the poll *and* for `update-status`, so it strands any paid queue with no way to work it off.

### Response — `200 OK`

The deleted printer row.

### Errors

| Status | Cause |
|---|---|
| `401` | Missing/invalid access token |
| `403` | Caller lacks `PRINTER_WRITE` |
| `404` | No such printer |
