# ParikshaHub — solution document

**Contents**
1. Requirements I derived
2. Conflicts and open questions, and what I decided
3. Architecture
4. Service and worker boundaries
5. Decision records
6. How each invariant is enforced
7. Scenarios: what passes
8. Known bugs and limitations
9. Where I used AI and how I checked it

---

## 1. Requirements I derived

The brief gives facts and what people said. These are the requirements I took from them. Each one is testable, and the test or check that covers it is named.

| # | Requirement | Comes from | Checked by |
|---|---|---|---|
| R1 | A fee is charged at most once per applicant, whatever the gateway does (timeouts, duplicate or late callbacks, a status query that disagrees). Any extra charge is refunded automatically, exactly once. | Finance, I1 | S1, invariant `I1.*`, unique indexes |
| R2 | Offline (challan) payments go through the same settle path as online ones. | Finance, scale | S9 fixtures |
| R3 | An objection costs ₹100 per question. It is refunded exactly once if upheld, and "upheld" is derived from the final key, not typed in by hand. | Finance, experts | S9 |
| R4 | Allocation is deterministic. The order is: accessibility needs first, then application time, then district preference 1 → 2 → 3. The same input gives the same output hash, whatever the row order. | Controller, I2, I3 | S2, property test, 9-lakh unit test |
| R5 | Ground-floor and scribe needs are hard constraints. A candidate who cannot be placed in their preferences is placed elsewhere **and flagged**, never silently dropped. | Controller | S2, invariant `accessibility` |
| R6 | When a centre cancels, only its candidates move. Everyone else keeps their seat and card. The moved candidates get a new card at urgent priority, their old card is revoked (QR shows INVALID), and they are notified once. | Controller, I8 | S3 |
| R7 | One current admit card per candidate. A card always shows the latest photo; a photo change regenerates only that card, ahead of the bulk run. | Last year, I8 | S4, S5 |
| R8 | A candidate can always see where their card is (queued with position, issued or revoked), even while generation is running. | Helpdesk | S6 |
| R9 | Uploads resume: a hub declares a batch with checksums, uploads what is missing, and can repeat any step. A sheet is stored once, by id + sha256. | Scanning agency, I4 | S7 |
| R10 | Sheets the machine can't read go to a human review queue. Scoring of the other sheets does not wait; only **publication** waits (see C5). | Scanning agency | S8 |
| R11 | Answer keys are versioned data: provisional, then final, with multiple accepted answers and drops. Every mark records the key version and normalisation version that produced it. | Experts, I5 | S10, invariant `I5` |
| R12 | A changed key re-scores exactly the affected sheets, recomputes normalisation, and gives each candidate a per-question explanation of the change. | Experts, helpdesk | S10, S11 |
| R13 | A result goes live at an announced whole minute, for everyone at once, and only if the gate holds: every shift has a final key, scanning is closed, and every scoreable sheet is scored against the final key. Otherwise it does not go live at all, and an alert is raised. | Chairman, I6 | S12, invariant `I6` |
| R14 | Result lookups are served from a read model that keeps working with scoring, allocation and registration down. | IT cell | S12 (scoring stopped) |
| R15 | Corrections are new numbered revisions with a reason. Candidates see the history; affected departments get a signed, ordered notification and can pull what they missed. | Chairman, departments, I7 | S14 |
| R16 | Every candidate is reached on at least one channel: SMS first, then WhatsApp if there is no receipt in time, and the unreached are listed for the helpdesk. Never twice on the same channel. The SMS vendor's 100/s limit is respected across every worker. | IT cell, I9 | S13 |
| R17 | Attendance may arrive late and out of order. A sheet for an absent candidate is flagged, not scored. If later attendance says "present", the sheet is unflagged and scored. | Implied by S15 | S15 |
| R18 | A corrupt image is flagged and alerted. It never blocks other work. | S16 | S16 |
| R19 | Events can change shape without a coordinated deploy. | S17 | S17, unit tests |
| R20 | The merit list can be rebuilt from history, and its hash must match the sealed one. | S18, I5 | S18 |
| R21 | Nobody sees another candidate's data. Public endpoints show only a masked name, and anonymous lookups need roll number + DOB and are rate limited on failures. | I10 | invariant checks, S12 |
| R22 | Time can be set, so deadlines and the publication minute are testable. | Architecture | every scenario |

## 2. Conflicts and open questions, and what I decided

| | Conflict / question | Decision |
|---|---|---|
| C1 | "A QR code that **anyone** can check" vs invariant 10 "no one sees another candidate's personal details". | The QR leads to a public check that shows **valid / invalid**, roll number, centre, shift and a **masked name** (`R**** K****`). No photo, DOB or contact details. Enough for a gate officer; useless to a scraper. |
| C2 | Helpdesk: "why their marks changed between the **provisional and the final result**" vs invariant 6: nobody sees any result before the announced minute. | There is no provisional *result*. Candidates see a **provisional score** against the published provisional key (they could work it out themselves from the published key). No rank and no normalisation. The explanation of changes compares key versions per question, then normalisation. |
| C3 | Who decides whether an objection is upheld? | It is derived from the final key: the objection is upheld if the claimed answer is accepted in the final key and wasn't in the provisional one, or if the question was dropped. That avoids a second source of truth that could disagree with the key, and it makes the refund automatic. |
| C4 | Absent candidate, but a sheet arrives. | The sheet is flagged `absent`, not scored, and an alert is raised (S15). If later attendance (latest `recordedAt` wins) says present, the sheet is unflagged and scored. |
| C5 | S8: "the rest of scoring does not wait unless it must. Decide when it must." | Scoring never waits: every readable sheet is scored as soon as it is read. **Normalisation and publication must wait**, because shift mean and SD over an incomplete set would be wrong for everyone (I6). The gate is "scanning closed" per shift: the review queue for that shift is empty, attendance is final, and a fingerprint of the scoreable sheet set is frozen. |
| C6 | "Exact minute for everyone at once" vs 20 lakh lookups and 9 lakh notifications. | The revision is **sealed 30 s before** the minute: all rows are staged into the read model in chunks. Visibility is computed at read time as `publish_at ≤ now AND every chunk present`, so there is no "flip" step that could happen late for some users. Notifications are queued in advance with `due_at = minute`. |
| C7 | Departments "need to know at once" vs a department being down for a day. | Push with retries for 7 days, **strictly in order** per department, plus a pull feed (`/departments/me/feed`). A department that was down catches up from its last `seq`. |
| C8 | "Charged twice" — which source of truth: callback or status query? | Both feed the same idempotent `applyGatewayStatus`. A periodic reconciler queries pending attempts. The first success settles the fee; any other success on a different attempt is refunded (refund unique per payment). |
| C9 | Allocation "fair" — what does fair mean? | Accessibility needs first (they are hard constraints), then application time, then the preferences in order. Within a district, the candidate goes to the unit with the most free seats (spreads load). Fully deterministic and documented (`alloc-v1`), with the input and output hashes stored per run. |
| C10 | A centre cancels: "without disturbing anyone else who does not need to move". | Only the cancelled centre's candidates are re-placed, into free seats in their preference order. Nobody else is bumped, even if that would be "fairer" in an absolute sense. Those who can't be placed are reported as `stranded` to the controller. |
| C11 | WhatsApp "more reliable but costs more". | SMS is always first. WhatsApp is used only where there is no SMS receipt within a timeout, which keeps the cost down. |
| C12 | Normalisation when a shift SD is 0 (degenerate). | That shift maps to the overall mean, so there is no division by zero. Tested. |
| C13 | Ties beyond DOB. | Then by application number. Total order, so the merit list is reproducible. |
| C14 | Selection across ~40 departments. | Serial dictatorship: in merit order, each candidate goes to their highest-preference department that still has vacancies. Deterministic and explainable. |
| C15 | Results-day traffic from one IP (a cyber café, or my load test) vs brute force on roll+DOB. | Only **failed** identity matches are rate limited per client IP. Successful lookups aren't. |
| C16 | 9 lakh notifications "within 30 minutes" vs an SMS vendor limited to 100/s (that is 2.5 hours). | The limit is respected; workers wait, and nothing floods or is lost. Meeting 30 minutes is a cost decision for the board: a higher SMS rate (`SMS_PER_SECOND`), or WhatsApp for the overflow. See [operations.md §4](operations.md#4-result-day-about-20-lakh-lookups-in-the-first-hour-about-9-lakh-notifications). Meanwhile the result is on the site at the minute for everyone. |

Open questions I'd ask the board: reserved-category merit lists (not modelled), re-exam for a cancelled centre with no capacity left (we report the stranded candidates), and the retention period for sheet images.

## 3. Architecture

```mermaid
flowchart LR
  subgraph Edge
    W[React app] --> G[gateway<br/>proxy, staff login,<br/>trace id, clock]
  end
  G --> REG[registration]
  G --> ALL[allocation]
  G --> SCN[scanning]
  G --> SCO[scoring]
  G --> RES[results<br/>read model]
  G --> NOT[notification]
  G --> AUD[audit]

  REG -. outbox .-> X{{RabbitMQ<br/>topic ph.events}}
  ALL -. outbox .-> X
  SCN -. outbox .-> X
  SCO -. outbox .-> X
  NOT -. outbox .-> X
  X --> REG & ALL & SCN & SCO & RES & NOT & AUD

  ALL -- jobs.allocation --> AW[allocation-worker]
  ALL -- jobs.admitcard prio --> CW[admitcard-worker ×N]
  SCN -- jobs.ingest --> IW[ingest-worker ×N]
  SCO -- jobs.scoring prio --> SW[scoring-worker ×N]
  REG -- jobs.refunds --> FW[refund-worker]
  NOT -- jobs.notify.sms / whatsapp --> NW[notify-worker ×N]

  CW --> S3[(MinIO / S3<br/>cards, photos, sheets)]
  IW --> S3
  RES --> R[(Redis cache)]
  NW --> R

  FW <--> PAY[[payment sim]]
  REG <--> PAY
  NW --> SMS[[SMS sim]] & WA[[WhatsApp sim]]
  NOT --> DEP[[department sim]]
  HUB[[hub sim]] --> G
```

- Every service has **its own Postgres database** (one server, seven databases; no cross-database access) with an `outbox` and an `inbox` table.
- Workers are the same image as their service with a different `ROLE`. They share the service's database, because they are part of that service, but they scale on their own.

**One candidate, end to end** (all of it visible with `GET /api/admin/trace/{id}`):

1. **Apply.** `POST /applicants` inserts the applicant and writes `registration.applicant.registered` to the outbox in the same transaction.
2. **Pay.** `POST /payments/exam-fee` calls the gateway, which times out. The duplicate callbacks arrive; `applyGatewayStatus` settles the fee once and emits `registration.fee.confirmed`.
3. **Allocate.** allocation consumes the fee confirmation, so the candidate becomes eligible. The controller starts a run, which goes on `jobs.allocation`. The allocation-worker computes the run, writes the seats and emits `allocation.seat.assigned`.
4. **Fan-out from the seat.** scanning adds the candidate to the roster, scoring adds them to the candidate table, the results read model shows the seat, and registration records the roll number.
5. **Admit card.** Release puts one `jobs.admitcard` job per card. The admitcard-worker renders the PDF, stores it in S3 and emits `allocation.admitcard.issued`. The results read model shows the card; notification sends an SMS.
6. **Scan.** The hub declares a batch and uploads the sheets. scanning stores each image in S3 and puts a `jobs.ingest` job. The ingest-worker reads the sheet and emits `scanning.sheet.read`.
7. **Provisional key and objections.** The expert publishes the provisional key (`scoring.key.published`). The candidate sees a provisional score and files an objection: `registration.objection.paid`.
8. **Final key.** It triggers `jobs.scoring` batches. The scoring-worker scores the sheet against the final key and emits `scoring.sheet.scored` (v2). scoring also emits `scoring.objection.decided`; registration then puts a `jobs.refunds` job and the refund-worker refunds the fee once.
9. **Shift closed.** scanning emits `scanning.shift.closed` once that shift's review queue is empty and its attendance is final.
10. **Revision announced.** The admin announces revision 1 for a minute. At T−30 s scoring checks the gate and emits `scoring.result.batch-staged` ×N, then `scoring.result.revision-sealed`, then `scoring.selection.published`.
11. **Go live.** The results read model stages the rows; at the minute, lookups return them. Notification makes the SMS due at the minute; SMS rows that get no receipt fall back to WhatsApp. Each department's feed is signed and delivered in order.

## 4. Service and worker boundaries

| Service | Owns (its database) | Why it is separate |
|---|---|---|
| registration | applicants, payment attempts, gateway events, objections, refunds | Everything about **money and identity** sits behind one transactional boundary: "charged once" and "refunded once" are unique indexes in one database, not a distributed agreement. |
| allocation | centres, runs, seat assignments, admit cards | Capacity (I2), one seat (I3) and one current card (I8) are **constraints in one database**, including a capacity trigger. Cards are here because a card *is* a seat assignment rendered. |
| scanning | roster, attendance, batches, sheets, review tasks, shift closures | An unreliable outside world (hubs, offline centres, humans) is absorbed here and turned into clean `sheet.read` / `shift.closed` facts. |
| scoring | keys, sheet scores (sheet × key), normalisations, revisions, results, departments | Marks, keys and normalisation versions together make up I5, and the publication gate (I6) needs all three in one place. |
| results | a **read model** only: identities, revisions, staged chunks, cards, keys, provisional scores | Results day: it must stay up when everything behind it is down (S12) and be rebuildable from history. It has no write path except its event projector. |
| notification | contacts, notifications, deliveries, department feed and endpoints, alerts | Vendors and departments are slow and unreliable; their retries, rates and fallbacks must not leak into the services that produce the facts. |
| audit | an archive of every event | The history the read model and merit list are rebuilt from; also the trace view. |
| gateway | nothing | The single origin and a dumb proxy. Business logic in the gateway would be a second place to keep consistent. |

**Workers** exist where the work is bulk, slow, or has to be throttled: allocation (one long run), admit cards (9 lakh PDFs), ingest (2 lakh images a night), scoring (re-score 3 lakh sheets), refunds (an external call), notifications (vendor rate limits). Each has its own queue, its own role and its own scale knob. Everything else is a fast event handler inside the service.

**What I did not split:** payments versus applicants (the "once" invariants want one database), and cards versus allocation (same reason). Fewer services means fewer places where two databases have to agree.

## 5. Decision records

**ADR-1: RabbitMQ as broker and job queue.**
- The work is task-shaped: per-message ack, priorities (urgent cards and scoring), TTL-based delayed retry, dead-letter queues, and competing consumers that scale per queue. RabbitMQ does all of this natively.
- Kafka would give replay, but we keep our own history: every service's outbox is retained, and audit archives every event. Kafka would make priorities and per-message retry awkward.
- Redis streams would mix cache and durable messaging in one failure domain.
- Rejected: a Postgres-backed queue. It's simpler, but couples throughput to the busiest database on results day.

**ADR-2: Transactional outbox + inbox, not distributed transactions.**
- State and the events about it are written in one local transaction, and a relay publishes with publisher confirms. This gives at-least-once delivery.
- Consumers dedupe in an inbox table inside their own transaction, which gives effectively-once effects.
- The "once" invariants are *also* unique indexes, so a bug in dedupe fails loudly (a constraint violation, retried, then a DLQ alert) instead of charging twice.

**ADR-3: Invariants live in the database.**
- These invariants are partial unique indexes:
  - one fee per applicant
  - one open payment attempt
  - one active seat per candidate
  - one candidate per seat
  - one current card
  - one refund per payment
  - one delivery per notification and channel
- A trigger enforces centre capacity.
- `(sheet_id, key_id)` is the primary key of scores.
- Code can be wrong under concurrency; constraints cannot. Each service also exposes `/internal/invariants`, which queries for violations. The scenario runner checks them all after every scenario.

**ADR-4: Deterministic allocation as a pure function.**
- `allocate(candidates, centres)` is pure, sorts its inputs canonically, and is versioned (`alloc-v1`).
- It runs in a worker and stores input and output hashes. `verify` mode re-runs it and compares.
- It places 9 lakh candidates in about 5 s on one core, so there is no need to partition.

**ADR-5: Publication as an event-driven saga with a hard gate, and visibility computed at read time.**
- Announce, then gate check at T−30 s, then stage chunks, then seal, then selection events.
- If the gate fails, nothing is staged, the revision is marked **blocked**, and a critical alert is raised; the admin announces a new minute.
- Readers never see a half-published result: the read model shows a revision only when `now ≥ publish_at` *and* every chunk has arrived.

**ADR-6: Marks in integer quarter-points.**
- +1 / −0.25 / 0 are exact as integers ×4.
- Sums, mean and SD are computed from exact integer sums, and rounding is half away from zero on a corrected decimal. Floating-point drift therefore cannot change a rank between a run and a rebuild (S18 compares hashes).

**ADR-7: Clock injection.**
- Every service reads time from a `Clock`. In containers this is the system time plus an offset stored in Redis, settable through `/api/admin/clock` only when `ALLOW_CLOCK_CONTROL=true`. In tests it is a shared in-process offset.
- Deadlines, the publication minute and the vendor timeouts are therefore testable in seconds.

**ADR-8: Event versioning by additive change + upcasters.** See [events.md §4](events.md#4-versioning-rules). A breaking change means a new event name.

**ADR-9: Drizzle for schema and migrations; plain parameterised SQL for queries.**
- Drizzle owns the schema and generates per-service migrations, with one hand-written migration for the capacity trigger.
- Hot paths (bulk `unnest` inserts, `SKIP LOCKED`, partial-index upserts) are clearer and faster as SQL behind a tiny `Db` interface.
- That interface also runs on PGlite (Postgres compiled to WASM), so **the full platform runs in-process for tests, with real Postgres semantics**.

**ADR-10: Same scenario code against two harnesses.**
- Scenarios only use the public API, the simulators' control endpoints and a `Harness` (stop / kill / start / settle).
- The tests run them in-process (a fast, deterministic broker with duplicate and reorder injection).
- The scenario runner runs the same code against the containers, with real `docker compose stop/kill`, and a worker that dies mid-job via `CRASH_AFTER_JOBS`.

## 6. How each invariant is enforced

| Invariant | Structural guarantee | Live checks (`GET /api/admin/invariants`) |
|---|---|---|
| 1 fee once, refund once | partial unique "fee confirmed per applicant"; one open attempt per applicant; `refunds.payment_id` unique; refund call idempotent on refund id | `I1.fee-charged-at-most-once`, `I1.objection-charged-at-most-once`, `I1.upheld-refunded-exactly-once` |
| 2 no overfill | capacity trigger on every seat write; seat numbers within 1..capacity | `I2.no-centre-shift-overfilled` |
| 3 one seat, reproducible | partial unique active seat per candidate and per seat; pure allocation with stored hashes | `I3.exactly-one-seat-each`, `I3.rerun-identical`, `allocation.accessibility-met` |
| 4 no sheet lost or double-scored | sheet id + sha256 upsert; batch manifest; PK `(sheet_id, key_id)`; ingest-requeue sweeper | `I4.no-sheet-lost`, `I4.one-scoreable-sheet-per-roll`, `I4.never-scored-twice`, `S15.absent-never-scoreable` |
| 5 traceable marks | every score row carries sheet id, image key, key id/version, normalisation id | `I5.marks-traceable` |
| 6 complete and never early | gate at seal time; read-time visibility; webhooks and SMS held until `due_at` | `I6.only-final-keys-and-sealed-before-minute`, `I6.future-revisions-hidden`, `I6.no-department-delivery-before-minute` |
| 7 no silent change | results append-only per revision; revisions numbered with a mandatory reason; selection diffs to departments | `I7.revisions-numbered-with-reason` |
| 8 replaced = invalid everywhere | one current card; revocation event; QR check served from the read model | `I8.current-card-matches-seat-and-photo`, `I8.one-valid-qr-per-candidate` |
| 9 at least one channel, no duplicates | unique `(notification, channel)`; vendor idempotent on clientRef; fallback sweeper; unreached list | `I9.no-duplicate-on-a-channel`, `I9.results-notified` |
| 10 privacy | candidate routes resolve "me" from the token (no ids in the path); public views masked; sheet image readable only by its candidate and reviewers; failed-lookup rate limit | scenario assertions (no generic query can prove absence of a leak) |

## 7. Scenarios: what passes

All 18 are automated in [`backend/src/scenarios/scenarios.ts`](../backend/src/scenarios/scenarios.ts). Each finishes by asserting that every invariant holds.

- `npm test` runs them against a fresh in-process platform.
- `scripts/scenario-runner.ts` runs them against the containers.

The in-process run uses 300 applicants and 40-way bursts by default; the runner defaults to 1,000 applicants and takes `--scale`. The 9-lakh claims of S2 are covered by a full-size unit test (9,00,000 candidates, 450 centres) on the pure allocation function.

| # | Scenario | In-process (`npm test`) | Against containers |
|---|---|---|---|
| 1 | Gateway timeout + duplicate + late callback | ✅ pass | not run (see §8) |
| 2 | Allocation: no overfill, accessibility, identical re-run | ✅ pass (+ 9-lakh unit test) | not run |
| 3 | Centre cancelled: move, reissue, revoke, notify once | ✅ pass | not run |
| 4 | Admit card worker killed halfway | ✅ pass | not run |
| 5 | Photo update jumps the bulk queue | ✅ pass | not run |
| 6 | Downloads during generation | ✅ pass | not run |
| 7 | Broken and duplicate uploads | ✅ pass | not run |
| 8 | 3,000 unreadable sheets → review (scaled) | ✅ pass | not run |
| 9 | Objections, refund once | ✅ pass | not run |
| 10 | Revised key: 3 changed, 1 dropped | ✅ pass | not run |
| 11 | Scoring worker crashes mid re-score | ✅ pass | not run |
| 12 | Live at the minute; lookups with scoring stopped | ✅ pass | not run |
| 13 | SMS 100/s, 2% silent drop → WhatsApp | ✅ pass | not run |
| 14 | Corrected revision; department down a day | ✅ pass | not run |
| 15 | Late, out-of-order attendance; absent → flagged | ✅ pass | not run |
| 16 | Corrupt image | ✅ pass | not run |
| 17 | Mixed event versions | ✅ pass | not run |
| 18 | Merit list deleted and rebuilt | ✅ pass | not run |

The property tests also pass:
- **Pure allocation:** 300 random inputs, checking no overfill, one seat each, accessibility, and order-independence.
- **Running platform:** random action sequences (register, pay, duplicate callbacks, allocate, cancel centres, upload duplicates) with 30% duplicate delivery and reordering, checking invariants 2–4.

## 8. Known bugs and limitations

Honest list. The first item matters most.

- **The container setup has not been run end to end by me.** My development machine had no container runtime. The Dockerfile, `docker-compose.yml`, the live harness (`docker compose stop/kill/run`) and RabbitMQ/S3/Redis adapters are written and type-checked, and the same service code passes every scenario in-process. But the "against containers" column above is unverified, and the first `docker compose up` may need fixes. The in-process platform (`npm run dev:all`) is the verified way to see it working.
- In-process the broker is an in-memory implementation with RabbitMQ's semantics (ack, retry tiers, DLQ, priorities, duplicates and reordering injectable). It is not RabbitMQ itself, so broker-specific behaviour (connection loss mid-confirm, for example) is covered only by the code's crash-only reconnect logic, not by a test.
- Scale in tests: scenarios run with hundreds to a thousand candidates. Full scale is proven only for allocation (the pure function) and estimated for the rest in [operations.md](operations.md).
- Reserved categories, cut-offs per category and multi-post eligibility rules are not modelled. Selection is one merit list with department preferences.
- Staff authentication is demo-grade: fixed usernames and one demo password, with JWTs signed with a shared secret. A real deployment needs an identity provider and per-service keys.
- The OMR "image" is a synthetic format (a JSON payload with mark intensities and a checksum), not a real scan. Reading real images would replace `readOmr` only.
- The candidate UI is plain, as the brief allows.
- Department webhook replay protection is the receiver's job (we send a timestamp); the simulator verifies the signature but not its age (see events.md §6).

## 9. Where I used AI and how I checked it

I used Claude (an AI coding assistant) throughout: deriving requirements from the brief, drafting services, the scenario library, the simulators, the React screens and these documents. The safeguards:

- **Invariants first, as database constraints and executable checks.** Generated code has to pass `/internal/invariants` after every scenario, so a plausible-looking but wrong handler fails a test rather than a review.
- **Scenarios against the public API only**, with faults injected (duplicates, reordering, crashes mid-job, services stopped). Several real bugs surfaced this way and were fixed. Examples:
  - The department simulator's body parser swallowed its own control switch.
  - Revision staging could race ahead of sealing in the notification service.
  - A projection overwrote identity data with placeholders.
  - A migration raced between a service and its worker (fixed with an advisory lock).
  - Bursts were refused by a small listen backlog.
- **The load test found a production bug:** the gateway proxy sent `Connection: close` on every response, because it had no keep-alive agent. That produced `ECONNRESET` on every request and 40× worse latency.
- **Property tests** for the parts where hand-picked cases are weakest (allocation, and ordering of delivery).
- I read and can explain every file. Where the AI and I disagreed about the brief's intent (C1–C15), the decision and reasoning are mine and written above.
