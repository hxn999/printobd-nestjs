# PrintoBD architecture — Mermaid sources

Every diagram from [`../architecture.md`](../architecture.md), split into one
`.mmd` file per diagram.

**Why one file per diagram:** the Mermaid Live Editor renders a single diagram
definition per document. A file containing 13 stacked definitions fails to
parse there. Open a file, copy its contents, paste into <https://mermaid.live>.

| File | Section | Diagram type |
|---|---|---|
| `01-deployment.mmd` | 1. Deployment / infrastructure | `graph TB` |
| `02-module-graph.mmd` | 2. NestJS module graph | `graph TD` |
| `03-classes.mmd` | 3. Controllers, services, guards | `classDiagram` |
| `04-erd.mmd` | 4. Domain model (Prisma) | `erDiagram` |
| `05-workflow-sequence.mmd` | 5. Upload → order → pay → print | `sequenceDiagram` |
| `06-dataflow.mmd` | 6. Dataflow (DFD) | `flowchart LR` |
| `07a-state-fileprocess.mmd` | 7. `FileProcess.status` | `stateDiagram-v2` |
| `07b-state-payment.mmd` | 7. `PaymentTransaction.status` | `stateDiagram-v2` |
| `07c-state-printorder.mmd` | 7. `PrintOrder.status` | `stateDiagram-v2` |
| `08-pricing.mmd` | 8. Pricing algorithm | `flowchart TD` |
| `09-request-pipeline.mmd` | 9. Request pipeline & authz | `flowchart TD` |
| `10-worker-runtime.mmd` | 10. Worker runtime | `flowchart TB` |
| `11-cicd.mmd` | 11. CI/CD & deploy | `flowchart LR` |
| `12-api-surface.mmd` | 12. API surface | `flowchart LR` |
| `13-observations.mmd` | 13. Observations | `flowchart TD` |

## Relationship to `architecture.md`

- Sections 1–11 are the source blocks **verbatim**, with two additions: a `%%`
  header comment naming the section, and — in `03-classes.mmd` only — the
  `note: X_RW satisfies X_R and X_W` line moved out of the
  `RequirePermissionGuard` body into a real `note for` statement. Inside a class
  body Mermaid renders it as a member row labelled `note:`, not as a note.
- Section 7 was three separate diagrams in the source and stays three files.
- Sections **12** (API table) and **13** (observations prose) had no diagram in
  `architecture.md`. They are new: 12 groups every route by the guard that
  protects it, 13 groups the findings by kind. Both use `classDef` to tint the
  unguarded routes and the security gaps.

The prose that surrounded each diagram in `architecture.md` — the isolation
model, the auth token model, why pixel counting beats `gs inkcov` — is preserved
as `%%` comments at the top of the relevant files, since mermaid.live drops
anything outside the diagram definition.

## Rendering locally

```bash
npx -y @mermaid-js/mermaid-cli -i 01-deployment.mmd -o 01-deployment.svg
```

All 15 files were verified to render with `@mermaid-js/mermaid-cli` (the same
renderer mermaid.live uses).
