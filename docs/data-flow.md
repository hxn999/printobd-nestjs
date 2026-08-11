# Data Flow — Upload → Order → Cost

Traced from `src/printing/file-process`, `src/printing/print-order`, `src/lib/cost.ts`, `src/payments`.

## 1. End-to-end pipeline

```mermaid
flowchart TD
  classDef upload fill:#e7edfb,stroke:#2454b8,color:#12233f,stroke-width:1px;
  classDef worker fill:#fbeddc,stroke:#b3690a,color:#3a2306,stroke-width:1px;
  classDef order fill:#efe7fa,stroke:#6a3fb0,color:#241238,stroke-width:1px;
  classDef cost fill:#e3f3ea,stroke:#1c7a52,color:#0d2e1e,stroke-width:1px;
  classDef pay fill:#fae5e9,stroke:#b0243f,color:#3a0d16,stroke-width:1px;
  classDef store fill:#f4f5f2,stroke:#9aa0a6,color:#1a1d1f,stroke-dasharray: 2 2;

  A["Client<br/>selects a file"]:::upload --> B["POST /file-process<br/>(multipart, optional anonId)"]:::upload
  B --> C["FileProcessService.create()"]:::upload
  C --> C1["R2Service.uploadFile()<br/>→ Cloudflare R2"]:::upload
  C1 --> C2[("FileProcess row<br/>status = PROCESSING")]:::store
  C2 --> C3["enqueue BullMQ job<br/>queue: file-process"]:::upload
  C3 --> D["API responds<br/>{id, queueJobId, fileUrl, status}"]:::upload

  C3 -.async.-> W0["Worker process<br/>(processor.ts, separate container)"]:::worker
  W0 --> W1{"getFileType()"}:::worker
  W1 -->|pdf| W2["Ghostscript rasterize<br/>pnggray @ 150 DPI"]:::worker
  W1 -->|image| W3["sharp: flatten + grayscale"]:::worker
  W1 -->|office doc/xls/ppt| W4["LibreOffice --convert-to pdf"]:::worker
  W4 --> W2
  W2 --> W5["sharp raw pixel read<br/>per rasterized page"]:::worker
  W3 --> W5
  W5 --> W6["computeAreaCoverage()<br/>% pixels darker than threshold 240"]:::worker
  W6 --> W7[("FileProcess.update<br/>inkCoveragePct[], totalPages,<br/>status = DONE / FAILED")]:::store

  D --> E["Client polls<br/>POST /file-process/status"]:::upload
  E -.until DONE.-> W7

  W7 --> F["Client: POST /print-order<br/>{printerId, name, prints[]}"]:::order
  F --> G["PrintOrderService.create()"]:::order
  G --> G1{"all referenced<br/>FileProcess = DONE?"}:::order
  G1 -->|no| G1F["400 — file still processing"]:::order
  G1 -->|yes| H["per print line:<br/>calculateCostWithCoverages()"]:::cost
  H --> H2["see diagram 2<br/>for the pricing tree"]:::cost
  H2 --> I["sum line costs → totalCost"]:::cost
  I --> J["Prisma $transaction:<br/>create PrintOrder + nested Print rows<br/>(status = RECEIVED)"]:::order
  J --> K["PaymentsService.createPaymentSession()"]:::pay
  K --> K1[("PaymentTransaction row<br/>status = INITIATED")]:::store
  K1 --> K2["AamarPayProvider.createSession()<br/>POST to aamarPay sandbox/live"]:::pay
  K2 --> K3[("PaymentTransaction updated<br/>status = PENDING, gatewayPageUrl")]:::store
  K3 --> L["API responds<br/>{orderId, paymentId, tranId, gateway_url}"]:::pay
  L --> M["Browser redirected<br/>to aamarPay gateway_url"]:::pay
  M --> N["User completes payment<br/>on aamarPay"]:::pay
  N --> O["see diagram 3<br/>for verification handshake"]:::pay
  O --> P["Redirect to<br/>FRONTEND_URL/your-prints?status=..."]:::pay

  O --> Q["Printer operator:<br/>GET /print-order/my-printer-orders"]:::order
  Q --> Q1["filter: printerId = connected printer<br/>AND has a SUCCESS payment"]:::order
  Q1 --> R["POST /print-order/update-status<br/>RECEIVED → PRINTED → SENT"]:::order
```

## 2. Pricing decision tree (`src/lib/cost.ts` → `calculateCostWithCoverages()`)

Runs once per `Print` line at order-creation time. Varsity/PrintingPoint/Printer only decide
**where** an order routes — they carry no pricing fields anywhere in the schema.

```mermaid
flowchart TD
  classDef cost fill:#e3f3ea,stroke:#1c7a52,color:#0d2e1e,stroke-width:1px;
  classDef input fill:#f4f5f2,stroke:#9aa0a6,color:#1a1d1f,stroke-dasharray: 2 2;
  classDef decision fill:#efe7fa,stroke:#6a3fb0,color:#241238,stroke-width:1px;

  IN["Inputs: totalPages, copies, sides,<br/>printColor, printPages, pagesPerSlide,<br/>pageRange, coverages[] (per-page ink %)"]:::input --> S1{"printPages?"}:::decision
  S1 -->|ALL| S2["select every page index<br/>0 .. totalPages-1"]:::cost
  S1 -->|CUSTOM| S3["parse pageRange string<br/>'1-3,5,7-' → start-end / open-ended / single"]:::cost
  S3 --> S4["clamp to totalPages,<br/>dedupe, sort ascending"]:::cost
  S2 --> S5["group selected pages into<br/>chunks of size = pagesPerSlide<br/>(1 chunk = 1 physical printed side)"]:::cost
  S4 --> S5
  S5 --> S6["per chunk: average the member<br/>pages' ink coverage<br/>(missing coverage defaults to 100%)"]:::cost
  S6 --> S7{"coverage tier?"}:::decision
  S7 -->|"≤ 10%"| T0["tier 0 — light"]:::cost
  S7 -->|"10–50%"| T1["tier 1 — medium"]:::cost
  S7 -->|"> 50%"| T2["tier 2 — heavy"]:::cost
  T0 --> RC{"lookup rate card<br/>[printColor_sides][tier]"}:::decision
  T1 --> RC
  T2 --> RC
  RC --> ODD{"DOUBLE_SIDED and an<br/>odd number of sides?"}:::decision
  ODD -->|no| SUM
  ODD -->|yes| LAST["last side only:<br/>use [printColor_SINGLE_SIDED][tier]<br/>— its back is blank"]:::cost
  LAST --> SUM
  SUM["sum rate across every<br/>physical side"]:::cost --> MUL["× copies"]:::cost
  MUL --> OUT["line cost (float)<br/>→ rounded for storage,<br/>unrounded float summed into order total"]:::cost
```

**The odd last side of a duplex job.** When a `DOUBLE_SIDED` line item works out
to an odd number of physical sides, the final side is charged from the
`SINGLE_SIDED` row of the same colour: that sheet has a blank back and went
through the machine as a single-sided print. Oddness is decided on physical
sides *after* N-up grouping, not on `totalPages` — 6 pages 2-up is 3 sides. The
tier is unaffected; only which row is read changes. Full rules:
[pricing contract](modules/pricing/api-contract/README.md#the-odd-last-side-of-a-double-sided-job).

### Rate card — Tk per physical printed side, by ink-coverage tier

| printColor_sides    | tier 0 (≤10%) | tier 1 (10–50%) | tier 2 (>50%) |
|----------------------|---------------|-----------------|---------------|
| B_W_SINGLE_SIDED     | 2.0           | 4.0             | 6.0           |
| B_W_DOUBLE_SIDED     | 1.5           | 3.5             | 5.5           |
| COLOR_SINGLE_SIDED   | 3.0           | 5.0             | 8.0           |
| COLOR_DOUBLE_SIDED   | 2.5           | 4.5             | 7.5           |

## 3. Payment verification handshake (`src/payments`)

aamarPay's redirect carries the browser back to the user, but the service re-confirms the
transaction server-to-server before marking anything `SUCCESS`.

```mermaid
sequenceDiagram
  autonumber
  participant U as User's browser
  participant AP as aamarPay
  participant API as PaymentsController
  participant SVC as PaymentsService
  participant DB as PaymentTransaction (DB)

  U->>AP: completes payment
  AP-->>U: redirect to /payments/success (or /fail, /cancel)
  AP-->>API: POST /payments/ipn (server-to-server, in parallel)
  U->>API: GET /payments/success?tran_id=...
  API->>SVC: validateAndFinalize(tranId, payload)
  SVC->>AP: searchTransaction(tranId) — re-verify, don't trust payload
  AP-->>SVC: authoritative transaction status + amount
  SVC->>SVC: check tranId matches & |amount diff| <= 1.0
  alt amount/tranId mismatch
    SVC->>DB: status = INVALID
  else pay_status successful
    SVC->>DB: status = SUCCESS, paidAt set
    SVC->>DB: touch linked PrintOrder.status
  else cancelled
    SVC->>DB: status = CANCELLED
  else anything else
    SVC->>DB: status = FAILED
  end
  SVC-->>API: result
  API-->>U: redirect to FRONTEND_URL/your-prints?status=...
```

## Notes worth knowing

- **Unit mismatch, flagged not fixed.** The worker stores `inkCoveragePct` as a 0–1 fraction; `coverageTier()` compares against 10/50 as if the scale were 0–100. Every page currently lands in tier 0 unless this is reconciled.
- **Rounding drift.** Each `Print.cost` is stored rounded to an integer, but the amount sent to aamarPay is the unrounded float sum — the two can differ by a few paisa on multi-line orders.
- **No location-based pricing.** Varsity and PrintingPoint carry zero pricing fields anywhere in the schema — they only determine which Printer/operator an order is routed to.
- **Placeholder customer data.** `createPaymentSession` is called with a hard-coded email/phone/address, not the real customer's.
- **Duplex is cheaper per side.** The rate card charges less per physical side for double-sided printing than single-sided, at every tier and color.
- **Dead code kept for reference.** `processor-inkcov.ts` implements a Ghostscript `inkcov`-based alternative but is not wired into the module — pixel-counting was chosen deliberately over density averaging.
