# PrintoBD — System Architecture

Generated from the codebase at `main`. Every diagram below reflects actual code,
not an intended design.

**Stack:** NestJS 11 · Prisma 7 (PostgreSQL / Neon, `pg` driver adapter) ·
BullMQ + Redis · Cloudflare R2 (S3 API) · aamarPay · Traefik + Docker on EC2.

---

## 1. Deployment / Infrastructure Architecture

```mermaid
graph TB
    subgraph clients["Clients"]
        BROWSER["Web frontend<br/>FRONTEND_URL"]
        OPERATOR["Printing-point operator<br/>(printer-connected user)"]
    end

    subgraph external["External services"]
        AAMARPAY["aamarPay gateway<br/>sandbox / live"]
        R2[("Cloudflare R2<br/>bucket: R2_BUCKET")]
        NEONDEV[("Neon Postgres<br/>dev project")]
        NEONPROD[("Neon Postgres<br/>prod project")]
    end

    subgraph ec2["EC2 host"]
        subgraph edge["compose project: printobd-edge"]
            TRAEFIK["Traefik v3.6<br/>:80 → :443, ACME HTTP-01"]
        end

        subgraph devstack["compose project: printobd-dev — network 'internal'"]
            APIDEV["api · printo-dev<br/>NestJS :3005"]
            WORKDEV["worker · worker-dev<br/>BullMQ, mem_limit 1g"]
            REDISDEV[("redis-dev<br/>appendonly, 256mb")]
        end

        subgraph prodstack["compose project: printobd-prod — network 'internal'"]
            APIPROD["api · printo-prod<br/>NestJS :3005"]
            WORKPROD["worker · worker-prod<br/>BullMQ, mem_limit 1g"]
            REDISPROD[("redis-prod<br/>appendonly, 256mb")]
        end

        subgraph obsstack["compose project: printobd-obs — network 'obs'"]
            ALLOY["alloy<br/>reads /var/run/docker.sock :ro"]
            LOKI[("loki<br/>filesystem, 7d retention")]
            GRAFANA["grafana<br/>binds 127.0.0.1:3000 ONLY"]
        end
    end

    BROWSER --> TRAEFIK
    OPERATOR --> TRAEFIK
    AAMARPAY -- "success / fail / cancel / ipn" --> TRAEFIK

    TRAEFIK -- "Host(dev-api.printobd.com)" --> APIDEV
    TRAEFIK -- "Host(api.printobd.com)" --> APIPROD

    APIDEV --> REDISDEV
    WORKDEV --> REDISDEV
    APIPROD --> REDISPROD
    WORKPROD --> REDISPROD

    APIDEV --> NEONDEV
    WORKDEV --> NEONDEV
    APIPROD --> NEONPROD
    WORKPROD --> NEONPROD

    APIDEV --> R2
    APIPROD --> R2
    WORKDEV -- "HTTPS GET file" --> R2
    WORKPROD -- "HTTPS GET file" --> R2

    APIDEV --> AAMARPAY
    APIPROD --> AAMARPAY

    ALLOY -- "docker logs API" --> APIDEV
    ALLOY -- "docker logs API" --> WORKDEV
    ALLOY -- "docker logs API" --> APIPROD
    ALLOY -- "docker logs API" --> WORKPROD
    ALLOY -- "docker logs API" --> TRAEFIK
    ALLOY -- "push, labelled stack/service/container" --> LOKI
    LOKI --> GRAFANA
    OPS["Operator's laptop"] -- "aws ssm start-session<br/>AWS-StartPortForwardingSession :3000<br/>no public host, no TLS, IAM-gated" --> GRAFANA

    SSM[("AWS Parameter Store<br/>/printobd/{dev,prod,obs}/{KEY}")]
    SSM -- "render-env.sh, EC2 instance role<br/>→ .env.{stack} on the host" --> ec2

    classDef ext fill:#f5f0e8,stroke:#8a7a5c
    class AAMARPAY,R2,NEONDEV,NEONPROD,SSM ext
```

**Isolation model.** `docker/docker-compose.app.yml` is a single parameterized stack
deployed twice under different compose project names (`printobd-dev`,
`printobd-prod`). The project name namespaces container names, the `internal`
network and the `redis_data` volume — dev and prod share only the host kernel
and the Traefik edge. Only the `api` service joins the external `web` network;
the worker and Redis are unroutable from outside.

---

## 2. NestJS Module Graph

```mermaid
graph TD
    APP["AppModule"]

    APP --> CONFIG["ConfigModule.forRoot<br/>isGlobal, validate: validateEnv"]
    APP --> BULL["BullModule.forRoot<br/>connection: redisConnection"]
    APP --> HTTP["HttpModule"]

    APP --> AUTH["AuthModule"]
    APP --> USER["UserModule"]
    APP --> PRISMA["PrismaModule (global)"]
    APP --> PAY["PaymentsModule"]
    APP --> HEALTH["HealthModule"]
    APP --> VARSITY["VarsityModule"]
    APP --> PPOINT["PrintingPointModule"]
    APP --> PRINTER["PrinterModule"]
    APP --> PRINT["PrintModule"]
    APP --> PORDER["PrintOrderModule"]
    APP --> ROLE["RoleModule"]
    APP --> PERM["PermissionModule"]
    APP --> FPROC["FileProcessModule"]
    APP --> R2M["R2Module"]

    AUTH --> USER
    AUTH --> JWT["JwtModule.registerAsync<br/>JWT_SECRET / JWT_EXPIRATION_TIME"]
    AUTH -. "MailModule commented out<br/>(SMTP disconnected)" .-> MAIL["MailModule"]

    PORDER --> PAY
    PORDER --> COST["lib/cost.ts<br/>calculateCostWithCoverages"]
    FPROC --> R2M
    FPROC --> QUEUE["BullModule.registerQueue<br/>'file-process'"]
    HEALTH --> QUEUE
    PAY --> AAMAR["AamarPayProvider"]

    PRISMA --> DB[("PostgreSQL")]

    style MAIL stroke-dasharray: 5 5
```

---

## 3. Class Diagram — Controllers, Services, Guards

```mermaid
classDiagram
    direction LR

    class AuthController {
        +login(res, SigninDto)
        +logOut(req, res)
        +refreshAccessToken(req, res)
        +getCurrentUser(req) AuthGuard
        +changePassword(req, dto) AuthGuard
        +forgotPassword(dto)
        +resetPassword(token, dto)
    }

    class AuthService {
        -isProduction: boolean
        +login(email, password, res)
        +logout(req, res)
        +refreshAccessToken(req, res)
        +getCurrentUser(userId)
        +changePassword(userId, dto)
        +forgotPassword(email)
        +resetPassword(token, newPassword)
        -getCookieOptions(expires)
    }

    class RefreshTokenService {
        +createToken(userId, expiresInDays=30)
        +validateAndRotate(cookieValue)
        +revoke(idStr)
        +revokeAllForUser(userId)
    }

    class AuthGuard {
        <<CanActivate>>
        +canActivate(ctx) boolean
        -extractTokenFromHeader(req) cookies.accessToken
    }

    class PublicAuthGuard {
        <<CanActivate>>
        +canActivate(ctx) always true
    }

    class RequirePermissionGuard {
        <<CanActivate>>
        +canActivate(ctx) boolean
        note: X_RW satisfies X_R and X_W
    }

    class UserService {
        +create(dto) bcrypt hash + roles
        +findAll(query)
        +findOne(id)
        +findByEmail(email)
        +getUserPermissions(userId) string[]
        +update(id, dto)
        +remove(id)
    }

    class FileProcessController {
        +create(file, anonId?)
        +findAll(page, limit)
        +findOne(id)
        +getStatus(dto) POST /status
        +update(id) / remove(id)
    }

    class FileProcessService {
        -fileProcessQueue: Queue
        +create(file, anonId) upload→row→enqueue
        +findManyByIds(ids)
    }

    class R2Service {
        -s3: S3Client
        +uploadFile(file, key) publicUrl
    }

    class PrintOrderController {
        +create(dto) PublicAuthGuard
        +findAll() / findOne(id)
        +findByAnonId(anonId)
        +findPrinterOrders(req) AuthGuard
        +updateStatus(req, dto) AuthGuard
    }

    class PrintOrderService {
        +create(dto) validate→cost→tx→pay
        +findAll(page, limit)
        +findByAnonId(anonId)
        +findPrinterOrders(userId)
        +updateStatuses(userId, dto)
    }

    class PaymentsController {
        +initialize(dto) POST /payments/init
        +paymentSuccess(body, res)
        +failedPayment(body, res)
        +canceledPayment(body, res)
        +aamarPayIPN(body)
        -flattenPayload(body)
    }

    class PaymentsService {
        +createPaymentSession(params)
        +validateAndFinalize(tranId, payload)
        +updatePaymentFromPayload(id, payload, status)
        +handleFailed(tranId, payload)
        +handleCancelled(tranId, payload)
    }

    class AamarPayProvider {
        +storeId / signatureKey / baseUrl / searchUrl
        +createSession(postBody)
        +searchTransaction(requestId)
    }

    class PrismaService {
        <<OnModuleInit>>
        +onModuleInit() $connect
    }

    class HealthController {
        +check() database + redis
    }

    AuthController --> AuthService
    AuthService --> UserService
    AuthService --> RefreshTokenService
    AuthService --> PrismaService
    AuthGuard ..> AuthService : UserPayload
    RequirePermissionGuard ..> AuthService : UserPayload

    FileProcessController --> FileProcessService
    FileProcessService --> R2Service
    FileProcessService --> PrismaService

    PrintOrderController --> PrintOrderService
    PrintOrderService --> PaymentsService
    PrintOrderService --> PrismaService

    PaymentsController --> PaymentsService
    PaymentsService --> AamarPayProvider
    PaymentsService --> PrismaService

    UserService --> PrismaService
    HealthController --> PrismaService
```

---

## 4. Domain Model (Prisma ERD)

```mermaid
erDiagram
    User ||--o{ UserRole : has
    Role ||--o{ UserRole : "granted to"
    Role ||--o{ RolePermission : has
    Permission ||--o{ RolePermission : "granted via"
    User ||--o{ RefreshToken : issues
    User ||--o{ PasswordResetToken : issues

    Varsity ||--o{ PrintingPoint : contains
    PrintingPoint ||--o| Printer : "has one"
    User ||--o| Printer : "operates (connectedUserId)"

    User ||--o{ PrintOrder : places
    Printer ||--o{ PrintOrder : fulfills
    PrintOrder ||--o{ Print : "contains"
    FileProcess ||--o| Print : "priced by (1:1)"
    PrintOrder ||--o{ PaymentTransaction : "paid by"
    User ||--o{ PaymentTransaction : pays

    User {
        int id PK
        string email UK
        string fullName
        string password "bcrypt"
        bool isActive
    }
    Role {
        string name PK
        string code UK
        string description
    }
    Permission {
        int id PK
        string code UK "PP_R, PR_W, VS_RW…"
        string module
    }
    RefreshToken {
        int id PK
        int userId FK
        string tokenHash "bcrypt"
        bool revoked
        datetime expiresAt
    }
    PasswordResetToken {
        int id PK
        int userId FK
        string tokenHash "sha256"
        datetime expiresAt
    }
    Varsity {
        int id PK
        string name UK
    }
    PrintingPoint {
        int id PK
        int varsityId FK
        string name UK
    }
    Printer {
        int id PK
        int printingPointId FK,UK
        int connectedUserId FK,UK "nullable"
        string name
    }
    PrintOrder {
        int id PK
        int userId FK "nullable"
        string anonId "nullable UUID"
        int printerId FK
        string name
        enum status "RECEIVED|PRINTED|SENT"
        int platformFee
        datetime createdAt
    }
    Print {
        int id PK
        int printOrderId FK
        int fileProcessId FK,UK
        int copies
        enum sides "SINGLE|DOUBLE_SIDED"
        enum printColor "B_W|COLOR"
        enum printPages "ALL|CUSTOM"
        string pageRange
        int pagesPerSlide
        int cost
    }
    FileProcess {
        int id PK
        string jobId UK "randomUUID"
        string anonId
        string fileUrl "R2 public URL"
        float_arr inkCoveragePct "per page, 0–1"
        int totalPages
        enum status "PROCESSING|DONE|FAILED"
    }
    PaymentTransaction {
        int id PK
        int userId FK
        int printOrderId FK
        enum kind "ONE_TIME|SUBSCRIPTION"
        string gateway "AAMARPAY"
        decimal amount
        string tranId UK
        string gatewayPageUrl
        enum status "INITIATED|PENDING|SUCCESS|FAILED|CANCELLED|INVALID|REFUNDED"
        json initResponse
        json callbackPayload
        json validationResponse
        datetime paidAt
    }
```

---

## 5. End-to-End Workflow — Upload → Order → Pay → Print

```mermaid
sequenceDiagram
    autonumber
    actor U as User (anon or logged in)
    participant FE as Frontend
    participant API as NestJS API
    participant R2 as Cloudflare R2
    participant DB as PostgreSQL
    participant Q as Redis / BullMQ
    participant W as Worker (Ghostscript + LibreOffice + sharp)
    participant AP as aamarPay
    actor OP as Printing-point operator

    rect rgb(242,246,252)
    Note over U,W: Phase 1 — file upload & ink-coverage analysis (async)
    U->>FE: pick file
    FE->>API: POST /file-process?anonId=… (multipart)
    API->>R2: PutObject uploads/{jobId}-{name}
    R2-->>API: public URL
    API->>DB: INSERT FileProcess (status=PROCESSING)
    API->>Q: queue.add('process-file', {fileUrl, id})
    Note right of API: enqueue failure → row set FAILED,<br/>503 ServiceUnavailable
    API-->>FE: {id, queueJobId, status}
    Q-->>W: dequeue (concurrency 2)
    W->>R2: fetch(fileUrl) → /tmp
    alt PDF
        W->>W: gs -sDEVICE=pnggray -r150 → page-NNN.png
        W->>W: sharp raw → count px < 240 per page
    else Image
        W->>W: flatten white → grayscale → count px
    else Office
        W->>W: libreoffice --headless --convert-to pdf
        W->>W: then the PDF pipeline above
    end
    W->>DB: UPDATE FileProcess {inkCoveragePct[], totalPages, status=DONE}
    Note right of W: any throw → status=FAILED, tmp files unlinked
    FE->>API: POST /file-process/status {fileProcessIds}
    API-->>FE: poll until DONE
    end

    rect rgb(246,243,236)
    Note over U,AP: Phase 2 — order creation & pricing
    U->>FE: choose printer, copies, colour, sides, page range
    FE->>API: POST /print-order (CreatePrintOrderDto)
    API->>DB: SELECT FileProcess WHERE id IN (…)
    alt any missing
        API-->>FE: 404 FileProcess records not found
    else any status != DONE
        API-->>FE: 400 file is still processing
    end
    API->>API: calculateCostWithCoverages() per print
    API->>DB: TX — INSERT PrintOrder + nested Prints (status=RECEIVED)
    end

    rect rgb(240,246,240)
    Note over API,AP: Phase 3 — payment
    API->>DB: INSERT PaymentTransaction (status=INITIATED, tranId=UUID)
    API->>AP: POST createSession (store_id, signature_key, success/fail/cancel URLs)
    AP-->>API: {payment_url}
    API->>DB: UPDATE PaymentTransaction {gatewayPageUrl, status=PENDING}
    API-->>FE: {orderId, paymentId, tranId, gateway_url}
    FE->>U: redirect to gateway_url
    U->>AP: pay
    AP->>API: POST /payments/success (and/or /payments/ipn)
    API->>AP: GET searchTransaction(tranId)  — server-to-server re-verify
    AP-->>API: authoritative record
    API->>API: assert tranId match & |amount diff| <= 1.0
    alt verified successful
        API->>DB: PaymentTransaction status=SUCCESS, paidAt=now
        API->>DB: PrintOrder status=RECEIVED
        API-->>U: 302 FRONTEND_URL/your-prints?status=success
    else mismatch
        API->>DB: status=INVALID
        API-->>U: 302 …?status=failed&reason=…
    else declined / cancelled
        API->>DB: status=FAILED | CANCELLED
        API-->>U: 302 …?status=failed|cancelled
    end
    end

    rect rgb(250,244,248)
    Note over OP,DB: Phase 4 — fulfilment
    OP->>API: GET /print-order/my-printer-orders (AuthGuard)
    API->>DB: printer by connectedUserId, then orders WHERE payments.some(SUCCESS)
    API-->>OP: paid orders only
    OP->>API: POST /print-order/update-status (bulk)
    API->>DB: verify ownership → TX update RECEIVED → PRINTED → SENT
    end
```

---

## 6. Dataflow (DFD)

```mermaid
flowchart LR
    subgraph ext["External entities"]
        USER([Customer])
        OPER([Operator])
        GW([aamarPay])
        ADMIN([Admin])
    end

    subgraph proc["Processes"]
        P1["1.0 Upload &<br/>store file"]
        P2["2.0 Analyse ink<br/>coverage (worker)"]
        P3["3.0 Price order<br/>lib/cost.ts"]
        P4["4.0 Initiate<br/>payment"]
        P5["5.0 Verify &<br/>finalize payment"]
        P6["6.0 Fulfil &<br/>update status"]
        P7["7.0 Authenticate<br/>& authorise"]
        P8["8.0 Admin CRUD<br/>varsity/point/printer/user/role"]
    end

    subgraph stores["Data stores"]
        D1[("D1 R2 object store")]
        D2[("D2 FileProcess")]
        D3[("D3 PrintOrder + Print")]
        D4[("D4 PaymentTransaction")]
        D5[("D5 User/Role/Permission")]
        D6[("D6 RefreshToken /<br/>PasswordResetToken")]
        D7[["D7 BullMQ queue<br/>'file-process' (Redis)"]]
        D8[("D8 Varsity /<br/>PrintingPoint / Printer")]
    end

    USER -- "file + anonId" --> P1
    P1 -- "object bytes" --> D1
    P1 -- "row PROCESSING" --> D2
    P1 -- "{fileUrl, id}" --> D7

    D7 -- "job" --> P2
    D1 -- "file bytes" --> P2
    P2 -- "inkCoveragePct[], totalPages, DONE|FAILED" --> D2

    USER -- "print options + fileProcessIds" --> P3
    D2 -- "coverage + page count" --> P3
    D8 -- "printerId" --> P3
    P3 -- "order + priced prints" --> D3
    P3 -- "total + PLATFORM_FEE" --> P4

    P4 -- "INITIATED → PENDING" --> D4
    P4 -- "session request" --> GW
    GW -- "payment_url" --> P4
    P4 -- "gateway_url" --> USER

    GW -- "callback / IPN payload" --> P5
    P5 -- "searchTransaction(tranId)" --> GW
    P5 -- "SUCCESS|FAILED|CANCELLED|INVALID" --> D4
    P5 -- "order status" --> D3
    P5 -- "redirect" --> USER

    OPER -- "JWT cookie" --> P7
    USER -- "credentials" --> P7
    P7 -- "verify / permissions" --> D5
    P7 -- "rotate refresh token" --> D6
    P7 -- "UserPayload{id, permissions}" --> P6
    P7 -- "UserPayload" --> P8

    D3 -- "orders with SUCCESS payment" --> P6
    P6 -- "RECEIVED→PRINTED→SENT" --> D3
    P6 --> OPER

    ADMIN --> P8
    P8 <--> D8
    P8 <--> D5
```

---

## 7. State Machines

```mermaid
stateDiagram-v2
    direction LR
    state "FileProcess.status" as FP {
        [*] --> PROCESSING : POST /file-process<br/>row created + job enqueued
        PROCESSING --> DONE : worker computed coverage
        PROCESSING --> FAILED : download / gs / libreoffice error<br/>or enqueue failed
        DONE --> [*]
        FAILED --> [*]
    }
```

```mermaid
stateDiagram-v2
    direction LR
    state "PaymentTransaction.status" as PT {
        [*] --> INITIATED : row created with tranId
        INITIATED --> PENDING : aamarPay returned payment_url
        INITIATED --> FAILED : createSession threw
        PENDING --> SUCCESS : verified (pay_status=successful<br/>or status_code=2) + amount match
        PENDING --> INVALID : tranId mismatch or amount drift > 1.0
        PENDING --> FAILED : POST /payments/fail
        PENDING --> CANCELLED : POST /payments/cancel
        SUCCESS --> REFUNDED : enum only — no code path
        SUCCESS --> SUCCESS : replay → "Already processed"
    }
```

```mermaid
stateDiagram-v2
    direction LR
    state "PrintOrder.status" as PO {
        [*] --> RECEIVED : created (and re-set on payment SUCCESS)
        RECEIVED --> PRINTED : operator bulk update
        PRINTED --> SENT : operator bulk update
        SENT --> [*]
    }
```

> Note: `PrintOrder` transitions are not enforced server-side — `updateStatuses`
> writes whatever status the DTO carries after verifying printer ownership.

---

## 8. Pricing Algorithm — `lib/cost.ts`

```mermaid
flowchart TD
    A["calculateCostWithCoverages(<br/>totalPages, copies, sides, printColor,<br/>printPages, pagesPerSlide, pageRange, coverages)"] --> B{printPages}
    B -- ALL --> C["selectedIndices = 0 … totalPages-1"]
    B -- CUSTOM --> D["parse pageRange tokens:<br/>'a-b', 'a-', '-b', 'n'<br/>→ dedup, clamp to totalPages, sort"]
    C --> E
    D --> E{"selectedIndices empty?"}
    E -- yes --> F["return 0"]
    E -- no --> G["coveragePercents = coverages.map(c → round(c*100))"]
    G --> H["chunk selectedIndices by pagesPerSlide<br/>→ physical side = mean coverage of its pages<br/>(unknown page ⇒ assume 100%)"]
    H --> I["per side: coverageTier()<br/>≤10% → 0 · ≤50% → 1 · else 2"]
    I --> J["rate = RATE_CARD[printColor_sides][tier]<br/>B_W = 2.0 Tk · COLOR = 3.0 Tk (all tiers)"]
    J --> K["totalCost = Σ rate"]
    K --> L["return totalCost × copies"]
    L --> M["caller adds PLATFORM_FEE = 1 Tk once per order"]
```

The rate card is tiered by ink coverage, but every tier currently holds the same
value per colour mode — the tiering machinery is wired and inert.

---

## 9. Request Pipeline & Authorization

```mermaid
flowchart TD
    REQ["HTTP request"] --> CORS["CORS<br/>prod: CORS_ORIGINS allowlist<br/>dev: allow all"]
    CORS --> CP["cookie-parser"]
    CP --> CSRF["doubleCsrf — commented out"]
    CSRF --> VP["Global ValidationPipe<br/>transform: true"]
    VP --> ROUTE{Route guards}

    ROUTE -- "no guard" --> H["Handler<br/>(e.g. /file-process, GET /print-order)"]
    ROUTE -- "PublicAuthGuard" --> PAG["Decode accessToken cookie if present;<br/>never rejects → req.user optional"]
    ROUTE -- "AuthGuard" --> AG{"accessToken cookie<br/>valid JWT?"}
    ROUTE -- "AuthGuard + RequirePermissionGuard" --> AG

    AG -- no --> U401["401 Unauthorized"]
    AG -- yes --> SETU["req.user = {id, permissions[]}"]
    SETU --> RPG{"@RequirePermissions present?"}
    RPG -- no --> H
    RPG -- "yes" --> CHK{"every code satisfied?<br/>exact match OR base_RW"}
    CHK -- no --> F403["403 Insufficient permissions"]
    CHK -- yes --> H
    PAG --> H

    H --> SVC["Service layer"]
    SVC --> PRISMA["PrismaService → Postgres"]
    SVC --> BULLQ["BullMQ → Redis"]
    SVC --> S3["R2Service → S3 API"]
    SVC --> APAY["AamarPayProvider → fetch"]

    style CSRF stroke-dasharray: 5 5
```

**Auth token model.** Access token = JWT in an `httpOnly` `accessToken` cookie
(15 min). Refresh token = `httpOnly` `refresh_token` cookie holding
`"<rowId>.<64-byte-hex>"`, stored bcrypt-hashed, rotated on every `/auth/refresh`
(old row deleted, new one issued). A hash mismatch is treated as reuse and
revokes every token for that user. In production, cookies are `secure`,
`sameSite=lax`, `domain=.miskbd.com`.

**Permission codes.** `{MODULE}_{R|W|RW}` — `PP` printing point, `PR` printer,
`VS` varsity, `US` user, `RL` role, `PM` payment, `PO` print order, `PT` print.
`X_RW` implicitly grants `X_R` and `X_W`.

---

## 10. Worker Runtime (component view)

```mermaid
flowchart TB
    subgraph container["worker container — Dockerfile.worker"]
        BOOT["bootstrap<br/>dotenv (local only) → validateEnv() → fail fast"]
        WRK["BullMQ Worker 'file-process'<br/>concurrency: 2"]
        PRC["processJob(job)"]
        GS["Ghostscript<br/>-sDEVICE=pnggray -r150"]
        LO["LibreOffice --headless<br/>--convert-to pdf"]
        SH["sharp<br/>grayscale raw buffer"]
        HB["heartbeat every 15s<br/>worker.isRunning() && redis PING<br/>→ write WORKER_HEARTBEAT_FILE"]
        SD["SIGTERM/SIGINT handler<br/>worker.close() drains active jobs<br/>→ prisma.$disconnect()"]
        PC["PrismaClient (PrismaPg adapter)"]
    end

    REDIS[("Redis")] <--> WRK
    WRK --> PRC
    PRC -- "office" --> LO --> GS
    PRC -- "pdf" --> GS --> SH
    PRC -- "image" --> SH
    SH --> COUNT["computeAreaCoverage:<br/>fraction of pixels < 240"]
    COUNT --> PC --> DB[("Postgres")]
    BOOT --> WRK
    HB --> DOCKER["Docker HEALTHCHECK<br/>stale > 60s ⇒ restart"]
    WRK -.-> HB
    WRK -.-> SD
```

**Why pixel counting, not `gs inkcov`:** `inkcov` reports average ink *density*
per CMYK channel, so a page washed in light grey and a page with one black dot
misreport badly. `computeAreaCoverage` measures true inked *area* — the fraction
of pixels darker than `WHITE_THRESHOLD` (240) at `RASTER_DPI` (150) — which is
what the tiered rate card is meant to price.

---

## 11. CI/CD & Deploy Flow

```mermaid
flowchart TB
    subgraph gh["GitHub Actions"]
        TRIG["push to dev<br/>merge to main"] --> GATES["gates<br/>lint · typecheck · test:cov · audit"]
        GATES --> BUILD["build API + worker<br/>container-test, THEN push<br/>{stack}-{sha} → Docker Hub"]
        BUILD --> APPROVE{"Environment gate<br/>production = required reviewer"}
        APPROVE --> MIG["prisma migrate deploy<br/>secrets.DIRECT_URL, unpooled"]
        MIG --> OIDC["assume AWS_DEPLOY_ROLE_ARN<br/>via OIDC — no SSH key, no stored keys"]
    end

    OIDC -- "ssm send-command:<br/>compose.yml + roll.sh + render-env.sh<br/>NO SECRETS" --> ROLL

    subgraph ec2["EC2 host — /home/ubuntu/printobd"]
        ROLL["roll.sh {stack} {tag}"] --> PULL["docker pull printo:{tag}"]
        PULL --> RENDER["render-env.sh {stack} apply"]
        RENDER --> VAL{"validateEnv&#40;&#41;<br/>run inside the NEW image"}
        VAL -- "fail" --> ABORT["abort · .env untouched<br/>nothing restarted"]
        VAL -- "ok" --> WRITE[".env.{stack} 0600<br/>previous kept as .env.{stack}.bak"]
        WRITE --> UP["docker compose -p printobd-{stack}<br/>up -d --remove-orphans"]
    end

    SSM[("AWS Parameter Store<br/>/printobd/{stack}/{KEY}<br/>SecureString + String")]
    SSM -- "GetParametersByPath + kms:Decrypt<br/>EC2 INSTANCE role, not the runner" --> RENDER

    UP --> HC{"runner polls<br/>https://{API_HOST}/health<br/>database + redis"}
    HC -- "green" --> GOOD["record .last-good-{stack}"]
    HC -- "red" --> LOGS["capture compose logs --tail 200"]
    LOGS --> RBK["roll.sh {previous tag}"]
    RBK --> RECHECK{"health again"}
    RECHECK -- "green" --> REVERTED["rolled back · run fails"]
    RECHECK -- "red" --> DOWN["DOWN · intervene on the host"]

    subgraph manual["Manual workflows — workflow_dispatch"]
        AENV["Apply env<br/>diff-only → apply<br/>redacted diff, key names only"]
        RB2["Rollback<br/>blank tag = .last-good"]
        EDGE["Deploy edge · Traefik"]
        OBS["Deploy observability<br/>Loki + Alloy + Grafana"]
    end

    AENV -. "edit a value in the AWS console,<br/>then run this" .-> SSM
    AENV -. "FORCE_RECREATE=true" .-> ROLL
    RB2 -.-> ROLL

    classDef store fill:#f5f0e8,stroke:#8a7a5c
    classDef bad fill:#f8e3e3,stroke:#b05656
    class SSM store
    class ABORT,DOWN,REVERTED bad
```

**Nothing secret travels with a deploy.** GitHub holds no SSH key: the runner
assumes an IAM role via OIDC and sends a shell script through SSM, whose text is
readable in CloudTrail for 30 days — so it carries only the compose file, the
scripts and an image tag. Env values are fetched from Parameter Store **by the
EC2 instance role, on the box**, and never pass through the runner. The Actions
log shows which keys changed, never their values.

`validateEnv()` runs **twice**: once in `render-env.sh` against the very image
about to run it, so a bad parameter aborts before anything restarts; and again
at boot in both the API and the worker, so a malformed `.env` kills the
container instead of serving traffic that 500s on the first payment callback —
which is what makes the health-check gate above able to trigger an automatic
rollback.

`deploy/deploy.ps1` still exists as the break-glass path for when GitHub or SSM
is unavailable. It renders the env from the same Parameter Store path, so the
two routes cannot disagree about what the environment contains.

---

## 12. API Surface

| Method | Path | Guard | Purpose |
|---|---|---|---|
| POST | `/auth/login` | — | Sets `accessToken` + `refresh_token` cookies |
| DELETE | `/auth/logout` | — | Revokes refresh token, clears cookies |
| POST | `/auth/refresh` | — | Rotates refresh token, reissues access token |
| GET | `/auth/me` | AuthGuard | Current user + permissions |
| POST | `/auth/change-password` | AuthGuard | bcrypt compare + rehash |
| POST | `/auth/forgot-password` | — | Creates sha256 reset token (**email send disabled**) |
| POST | `/auth/reset-password?token=` | — | Consumes reset token |
| POST | `/file-process` | — | Multipart upload → R2 → enqueue |
| POST | `/file-process/status` | — | Batch poll by ids |
| GET/PATCH/DELETE | `/file-process/:id` | — | CRUD |
| POST | `/print-order` | PublicAuthGuard | Price, persist, open payment session |
| GET | `/print-order/my-prints?anonId=` | — | Anonymous order history |
| GET | `/print-order/my-printer-orders` | AuthGuard | Operator queue (paid orders only) |
| POST | `/print-order/update-status` | AuthGuard | Bulk status update, ownership-checked |
| GET | `/print-order`, `/print-order/:id` | — | Listing / detail |
| POST | `/payments/init` | PublicAuthGuard | Standalone payment session |
| POST | `/payments/success\|fail\|cancel` | — | Gateway browser callbacks → 302 to frontend |
| POST | `/payments/ipn` | — | Server-to-server callback |
| CRUD | `/printer` | AuthGuard + `PR_R`/`PR_W` | Printer registry |
| CRUD | `/printing-point` | AuthGuard + `PP_R`/`PP_W` | Printing points |
| CRUD | `/varsity` | AuthGuard + `VS_R`/`VS_W` | Universities |
| CRUD | `/user` | AuthGuard + `US_R`/`US_W` | User admin |
| CRUD | `/role`, `/permission` | AuthGuard + `RL_R`/`RL_W` | RBAC admin |
| GET | `/health` | — | Terminus: Postgres ping + Redis PING |

---

## 13. Observations

These are read off the code as-is, for whoever maintains it next:

- **Unguarded surfaces.** `GET /print-order`, `GET /print-order/:id`,
  `GET /print-order/my-prints?anonId=` and every `/file-process` route carry no
  guard — any caller can enumerate all orders and file records. Only the
  operator routes and the admin CRUD modules are protected.
- **`PrintService` is scaffolding.** `src/printing/print/print.service.ts` still
  returns the Nest CLI placeholder strings; `Print` rows are only ever written
  nested inside `PrintOrderService.create`.
- **Hardcoded customer info.** `PrintOrderService.create` passes
  `customer@printobd.com` / `01700000000` / `Dhaka` to the gateway rather than
  real user data.
- **Payment ≠ order state.** On `SUCCESS` the order is set to `RECEIVED` — the
  same value it already had at creation — so `PrintOrder.status` carries no
  paid/unpaid signal. Paid-ness lives entirely in
  `payments.some(status = SUCCESS)`, which is what the operator query filters on.
- **Upload filter vs. worker capability.** `multerConfig` allows only
  jpg/jpeg/png/pdf at 5 MB, while the worker also handles webp/tiff/bmp/gif and
  the full Office set via LibreOffice. Note `multerConfig` is not actually
  applied to `FileInterceptor('file')` in `FileProcessController`, so neither the
  type filter nor the size limit is currently enforced.
- **Mail is disconnected.** `MailModule` is commented out of `AuthModule` and
  `SMTP_*` was dropped from `validateEnv`'s required list, so
  `forgot-password` creates a valid reset token and never delivers it.
- **CSRF is off.** `doubleCsrf` is imported and its wiring commented out in
  `main.ts` while auth runs on cookies.
- **Port is hardcoded.** `main.ts` listens on `3005` literally, though
  `BACKEND_PORT` is validated as an optional numeric env key.
