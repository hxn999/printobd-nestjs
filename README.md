# PrintoBD API

The backend of **PrintoBD**, an on-demand printing service for students in Bangladesh. A customer uploads a file, pays online, and collects the printout from a printing point where an unattended machine has already printed it.

Built with NestJS, Prisma (PostgreSQL), BullMQ (Redis), Cloudflare R2 and the aamarPay payment gateway.

| Repository | Role |
|---|---|
| **printobd-nestjs** (this one) | API and background worker |
| [printobd-frontend](https://github.com/hxn999/printobd-frontend) | Web app for customers and staff |
| [printo-print-client](https://github.com/hxn999/printo-print-client) | Software on each printing machine |

## The system at a glance

```mermaid
flowchart LR
    C([Customer]) --> FE[Web app<br/>Next.js]
    S([Staff]) --> FE
    FE -->|REST + cookies| API[NestJS API]
    DEV[Print client<br/>on each machine] -->|orders, check-in, logs| API
    API --> DB[(PostgreSQL)]
    API --> R2[(Cloudflare R2<br/>files)]
    API --> Q[(Redis / BullMQ)]
    Q --> W[Worker<br/>Ghostscript, LibreOffice, sharp]
    W --> R2
    W --> DB
    API <-->|sessions, callbacks,<br/>verification| PAY[aamarPay]
```

## From upload to printout

```mermaid
sequenceDiagram
    autonumber
    actor U as Customer
    participant API
    participant R2
    participant W as Worker
    participant AP as aamarPay
    participant M as Print client

    U->>API: Upload file
    API->>R2: Store file
    API->>W: Queue analysis job
    W->>W: Count pages and measure ink coverage
    U->>API: Poll until analysis is DONE
    U->>API: Create order (copies, colour, sides, pages)
    API->>AP: Open payment session
    API-->>U: Gateway URL
    U->>AP: Pay
    AP->>API: Callback / IPN
    API->>AP: Verify server to server
    API->>API: Mark paid, assign serial number
    M->>API: Poll for paid orders
    M->>M: Print
    M->>API: Mark as printed
```

Two rules protect the money path:

1. A callback is never trusted by itself. The payment is confirmed only by a server-to-server lookup, including a check of the amount.
2. An order cannot be printed until that verification succeeds.

## Order and payment states

```mermaid
stateDiagram-v2
    direction LR
    [*] --> AWAITING_PAYMENT: order created
    AWAITING_PAYMENT --> RECEIVED: payment verified
    RECEIVED --> PRINTED: machine or operator
    PRINTED --> SENT: operator
    SENT --> [*]
```

```mermaid
stateDiagram-v2
    direction LR
    [*] --> INITIATED
    INITIATED --> PENDING: session opened
    INITIATED --> FAILED: gateway error
    PENDING --> PENDING: not confirmed yet, retry queued
    PENDING --> SUCCESS: verified
    PENDING --> FAILED: declined
    PENDING --> CANCELLED: cancelled or abandoned
    PENDING --> INVALID: id or amount mismatch
```

## Modules

| Area | What it does |
|---|---|
| `auth`, `user`, `rbac` | Cookie-based JWT sessions with rotating refresh tokens, Google sign-in, roles and permissions |
| `printing` | File analysis, pricing, orders, prints and customer feedback |
| `payments` | aamarPay sessions, verification and reconciliation |
| `location`, `printer` | Universities, printing points and printers |
| `devices` | Machine check-in, remote logs and software releases |
| `installer` | Serves the one-line installer for new machines |
| `health` | Liveness and dependency checks at `/health` |

All routes are under `/api`, except `/health` and `/installer.sh`.

## Running locally

You need Node.js 20+, PostgreSQL, Redis and an S3-compatible bucket. The worker also needs Ghostscript and LibreOffice.

```bash
npm install
cp .env.local.example .env.local   # then fill in the values
npm run prisma:generate
npm run prisma:migrate:deploy
npm run dev
```

```bash
npm test            # unit tests
npm run test:cov    # with coverage thresholds
npm run typecheck
npm run lint:ci
```

## Delivery pipeline

```mermaid
flowchart LR
    B[Feature branch] -->|push| CI[CI checks]
    CI --> PR[Pull request]
    PR --> MAIN[main]
    MAIN -->|push, docs excluded| BUILD[Test and build<br/>Docker images]
    BUILD --> DEPLOY[Deploy to server<br/>behind Traefik]
    DEPLOY --> HEALTH{Healthy?}
    HEALTH -->|no| RB[Roll back]
```

## Documentation

More detail lives in [`docs/`](docs): [architecture](docs/architecture.md), [authentication](docs/auth), [API reference](docs/api), [per-module notes](docs/modules) and [diagrams](docs/mermaid).
