<!-- PORTFOLIO_STAR_V1 -->
# Chairly — Secure Multi-Tenant Appointment SaaS

**Engineering case study — STAR framework**

### Situation
Public booking in a multi-tenant system creates risks around tenant boundaries, abusive traffic and duplicate submissions.

### Task
Design an appointment platform with explicit authorization boundaries and safe retry behavior.

### Action
Implemented a Next.js/PostgreSQL application with OIDC, tenant-/role-aware authorization, validation contracts, request IDs, rate limits, trusted-proxy HMAC checks, idempotency handling and browser E2E tests.

## Run the booking slice

Prerequisites: Git, Bash (WSL on Windows), and a running Docker engine with Compose v2.20+; allow 4 GB RAM and 8 GB free disk. Internet access is needed for the first image/package/browser downloads. No host Node, PostgreSQL, auth account, or `.env` edits are needed.

From the checkout root:

```sh
bash tooling/booking-slice/run.sh up
```

This builds the production app, starts an isolated PostgreSQL database and local demo sign-in gateway, applies migrations, seeds two businesses, and runs formatting, lint, types, setup-failure checks, unit/database tests, four real browser scenarios, and the existing browser regressions. Wait for **Booking slice PASSED**; any failed stage exits nonzero and names the failing step. First-run download speed affects the ten-minute target; cached runs are faster.

1. Open <http://127.0.0.1:3310/sign-in>, continue to sign in, choose **Luma Studio**, and enter `booking-demo`.
2. In another tab open <http://127.0.0.1:3310/luma-studio>, choose **Book an appointment**, and select **Signature silk press**.
3. Enter a fictional name and email, and choose a future time between 08:00 and 17:00 in **Africa/Lagos**, within 90 days. Tests reserve 10:00, 12:00 and 14:00 three days ahead; choose another slot.
4. Submit. The confirmation appears and the owner's **Pending appointments** list refreshes automatically. Submit again to see the duplicate message and a single appointment. Submit an empty form to see field-specific corrections.

The second demo owner, **Ember Studio**, uses the same password and sees only that business's appointments. The local identity provider signs real OIDC tokens; the app resolves the seeded membership and uses a separate PostgreSQL runtime role with tenant RLS. The gateway and database are disposable local infrastructure, not production services. Only the gateway is exposed, on loopback port 3310. Never put real customer data in this setup.

Re-run checks (resets demo appointments first):

```sh
bash tooling/booking-slice/run.sh test
```

Completely remove containers, database data, appointments, and sign-in state, then reproduce the run:

The route streams and enforces its 8 KiB JSON limit without buffering an unbounded request body. A self-hosted reverse proxy should enforce the same or a stricter payload limit before traffic reaches Next.js.

## Sprint verification

Run `pnpm verify:local` after installing Chromium with
`pnpm --filter @chairly/e2e exec playwright install --with-deps chromium`.
This provisions an isolated, disposable PostgreSQL 16 database and runs the
required checks, including the real booking path and tenant isolation.
See [booking regression guarantees](tests/e2e/README.md) for setup, the five
acceptance criteria, pinned validation rules, and CI behaviour.

Invalid booking fields additionally return `error.fieldErrors`: a mapping
from field names to safe human-readable message arrays. Customer input is not
echoed in error responses. Existing response codes and generic messages remain
compatible.
```sh
bash tooling/booking-slice/run.sh down
bash tooling/booking-slice/run.sh up
```

Images/build caches are retained for speed; no application state is retained. The four scenarios cover actionable validation errors, a persisted pending request visible to the owner, cross-tenant service/read rejection, and duplicate replay retaining one appointment. Tests use the running app, real PostgreSQL and local OIDC; they do not mock booking responses. Two businesses with one owner, service, location and staff member each are the minimum isolation fixture. The existing synthetic browser regressions run in a disposable container from the same image so their build cannot replace the running real app.

Troubleshooting:

- Docker prerequisite failure: start Docker and verify `docker info` works for your user.
- Download/build failure: check network access and free disk, then repeat `up`.
- Port 3310 already allocated: stop the process using it and repeat `up`.
- Readiness/migration failure: run `docker compose -p chairly-booking-slice -f compose.booking-slice.yml logs --tail=80`; use `down` then `up` to recreate this disposable database.
- Test failure: the runner names the check and Playwright reports the failing scenario/assertion; repeat `test` to retry the existing image, or `up` after changing source files. A failed run never prints PASSED. Every Docker stage has a timeout, including an unresponsive Docker engine. Runs exceeding ten minutes explicitly report that the timing target was missed.

## Isolated verification and preserved legacy work

Set `CHAIRLY_SLICE_PROJECT` to a unique Compose project name when checking a
fresh database without replacing the normal demo volume:

```sh
CHAIRLY_SLICE_PROJECT=chairly-check bash tooling/booking-slice/run.sh up
CHAIRLY_SLICE_PROJECT=chairly-check bash tooling/booking-slice/run.sh down
```

The gateway still uses loopback port 3310, so run only one slice at a time on
that port. Use the same project name for teardown. The independent nested
`Blacksmithexp/` checkout is excluded from this repository and its formatting
checks; its source is preserved separately on
`checkpoint/legacy-booking-20260920` in the same GitHub repository.

## Other development setups

For development outside the isolated slice, install Node.js 22+ and pnpm 11+, configure `.env.example` values, provision PostgreSQL migration/runtime roles and an OIDC provider, run `pnpm install`, `pnpm db:migrate`, then `pnpm dev`. The slice above requires none of these manual steps.
### Result
The repository documents 201 responses for new bookings and 200 for idempotent replays, alongside security-oriented verification commands. These are implementation properties documented in the codebase, not evidence of an externally audited production service.

**Evidence and technical detail:** [Architecture](Architecture.md) · [Product requirements](PRD.md)

> **Accuracy note:** Outcomes refer to documented implementation and verification. Unmeasured user impact, production reliability, and commercial success are not implied.

---

## Full technical documentation

# Chairly — Multi-Tenant Appointment SaaS

**Secure multi-tenant appointment platform designed around tenant isolation, authorization and reliable public booking.**

`POST /api/public/{tenantSlug}/appointments` requires an `Idempotency-Key` header (8–200 letters, digits, `.`, `_`, `:`, or `-`; reuse it when retrying the same request) and accepts JSON containing `serviceId`, `customerName`, `contactDetail`, and a timezone-local `preferredTime` in `YYYY-MM-DDTHH:mm` form. A newly created request returns `201` with `outcome: "created"`; an idempotent replay returns `200` with `outcome: "duplicate"`. Both responses include the original appointment ID and `pending` status. Invalid, unmatched, conflicting, rate-limited, and internal failures use the safe customer message documented in the product requirements and include a request ID; `429` responses include `Retry-After`.
Chairly is a portfolio engineering project focused on the parts of SaaS systems that become difficult at scale: tenant-aware authorization, database boundaries, abuse prevention, idempotent APIs and end-to-end verification.

## Engineering highlights

- Next.js App Router application
- PostgreSQL persistence with an explicit database boundary
- Managed OIDC authentication
- Tenant- and role-aware authorization
- Shared validation and error contracts
- Public appointment booking API with idempotency
- Rate limiting and request-size limits
- HMAC trusted-proxy client identity with fail-closed behavior
- Constant-time signature comparison
- Request IDs for operational traceability
- Safe customer-facing error messages
- Retry-After handling for 429 responses
- Browser E2E coverage
- Architecture, PRD and agent-development documentation

## Core reliability behavior

The public booking endpoint is designed to make retries safe:

- `201 Created` when a new booking is accepted
- `200 OK` when an idempotent duplicate request is replayed

The system also treats security boundaries explicitly rather than relying on framework defaults or client-provided identity headers.

## Architecture

Browser → Next.js application → authentication / authorization / validation / rate limiting → PostgreSQL

See `Architecture.md` for the full system model and security boundaries.

## Local development

Requirements: Node.js 22+, pnpm 11+, PostgreSQL.

    pnpm install
    pnpm db:migrate
    pnpm dev

## Verification

    pnpm format:check
    pnpm lint
    pnpm typecheck
    pnpm test
    pnpm test:e2e

## Security model

The project intentionally documents tenant isolation, authorization boundaries, trusted-proxy assumptions, request identity handling, abuse controls, idempotency, error disclosure and database security boundaries.

It is a portfolio project and should not be deployed with production credentials without a deployment-specific security review.

## Portfolio focus

**Multi-tenancy → authorization → database security → API reliability → abuse prevention → automated testing**

---

**Chinwendu Onyeani**  
Software / DevOps Engineer  
GitHub: https://github.com/Ecstasywonder  
Email: chinwenduonyeani@gmail.com
