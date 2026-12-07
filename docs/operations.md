# Operations

**Contents**
1. Deployed setup
2. Measured costs of the bulk steps
3. Admit card release
4. Result day
5. How marks and money stay correct
6. Monitoring and alerts
7. Load test
8. Rough monthly cost

---

## 1. Deployed setup

**One image, many roles.** `ROLE` decides what a container is:

| Kind | Roles | Scales by |
|---|---|---|
| Edge | `gateway`, which serves the React build and proxies `/api/<service>` | replicas behind a load balancer (stateless) |
| Services (API + event consumers + sweepers) | `registration`, `allocation`, `scanning`, `scoring`, `results`, `notification`, `audit` | replicas. Consumers compete on the service's queue; sweepers use `SKIP LOCKED` or idempotent steps, so they are safe to run in several replicas. |
| Workers | `allocation-worker`, `admitcard-worker`, `ingest-worker`, `scoring-worker`, `refund-worker`, `notify-worker` | replicas (`--scale`), plus `prefetch` per queue |
| Data | Postgres 16 (7 databases, one per service), RabbitMQ 3.13, Redis 7, S3 (MinIO locally) | managed services in production |
| Simulators | `sim-payment`, `sim-sms`, `sim-whatsapp`, `sim-department`, `sim-hub` | demo only |

**Production shape I'd deploy:**
- Containers on a managed container service (ECS Fargate, Cloud Run or a small Kubernetes cluster) behind a load balancer.
- Managed Postgres: one instance hosting the seven databases, so each service can be moved to its own instance when it needs to be.
- Managed RabbitMQ (Amazon MQ or CloudAMQP), and managed Redis.
- S3 for objects, with a CDN in front of the static web app.
- Set `EDGE_PROXY_HOPS=1` on the gateway and `TRUST_PROXY_HOPS=2` on services, so client IPs survive the load balancer.

**Configuration:**
- **Secrets:** `JWT_SECRET`, `GATEWAY_SECRET`, department secrets. **Must** be set.
- `ALLOW_CLOCK_CONTROL=false`.
- `SMS_PER_SECOND` (the vendor contract), plus `SMS_RECEIPT_TIMEOUT_MS` and `WHATSAPP_RECEIPT_TIMEOUT_MS`.
- `RESCORE_BATCH` (default 500).
- `LOOKUP_RATE_PER_MIN`: failed lookups per IP per minute (default 120).
- `DB_POOL`.

**Crash-only.**
- Every process connects, migrates (serialised with a Postgres advisory lock) and starts consuming.
- If anything fails it exits, and the orchestrator restarts it.
- Unacked messages go back to the queue. Unpublished outbox rows are published by the next relay.

## 2. Measured costs of the bulk steps

`npx tsx scripts/bench.ts`, one core of a laptop (Windows, Node 22), run while the test suite was also running, so these are pessimistic:

| Step | Measured | Notes |
|---|---|---|
| Allocation, **9,00,000 candidates / 450 centres** | **5.2 s** | pure function; the worker then writes 9 lakh seats in chunks of 5,000 with `unnest` |
| Admit card PDF with QR (no photo) | **11.4 ms per card**, about 88 per second per core | a photo adds decode and embed time; budget about 20 ms |
| Sheet decode + OMR read | about **15,000 sheets per second per core** | synthetic format; a real OMR engine would be the cost |
| Scoring a sheet against a key | about **235,000 sheets per second per core** | integer quarter-points |

So CPU is never the bottleneck for scoring or allocation: **the database writes and the queues are**. The numbers below follow from that.

## 3. Admit card release (9 lakh cards, about 9 lakh downloads in 48 h)

**How it runs.**
1. `POST /admin/admit-cards/release` inserts one card row per candidate.
2. The `card-dispatcher` sweeper turns pending rows into `jobs.admitcard` jobs at **priority 1**, in pages. That keeps the broker backlog bounded rather than 9 lakh messages at once.
3. A worker renders the PDF, puts it in S3, and in one transaction marks the card issued and writes `allocation.admitcard.issued` to the outbox.
4. Urgent work goes in at **priority 9** and overtakes the bulk backlog: a photo change, or a reissue after a cancelled centre (scenarios 3 and 5).

**What scales:** `admitcard-worker` replicas. Each worker process holds 4 jobs in flight.

| Workers | Rough throughput (render + S3 put + one transaction ≈ 25 ms) | 9 lakh cards in |
|---|---|---|
| 4 | about 160 per second | about 95 min |
| 12 | about 480 per second | about 31 min |
| 24 | about 900 per second | about 17 min (the database writes start to matter) |

**What breaks first:** the allocation database's write rate. Each card means an update, two outbox inserts and the relay's update, so about 4 writes; 900 per second means about 3,600 writes per second. That is fine for a managed instance with provisioned IOPS, and it is the ceiling. Past it, partition cards across workers by shift, or move cards to their own database.

S3 puts (thousands per second) and RabbitMQ (well below 10,000 messages per second) are not the limit.

**Downloads while generating (scenario 6):**
- Card status and downloads are served by the **results read model**, not by allocation.
- `GET /admit-cards/me` answers from the projected status (`queued`, with position, `issued` or `revoked`), so pressure on allocation never reaches candidates.
- 9 lakh downloads in 48 h is about 5 per second on average. A morning-after peak of 50× is about 250 per second. That is 2–3 `results` replicas, PDFs streamed from S3.
- At larger scale, redirect to short-lived pre-signed S3/CDN URLs instead of streaming. Not implemented; the API shape allows it.

**How the queue drains:**
- With workers at full speed, the backlog falls linearly. `GET /admin/admit-cards/progress` shows issued, queued and failed.
- **A worker killed mid-job** (scenario 4): its unacked jobs return to the queue. The card row is only marked issued in the same transaction as the outbox event, so a re-run overwrites the same S3 key and finds the row already issued if the commit had happened. No gaps, no duplicates.
- **Poison jobs:** after 6 attempts a job goes to `jobs.admitcard.dlq` and raises an alert. The card stays `pending` and visible on the progress page.

## 4. Result day (about 20 lakh lookups in the first hour, about 9 lakh notifications)

**Before the minute:**
1. The admin announces the minute (`POST /admin/results/revisions`).
2. At T−30 s the publication driver checks the **gate**: a final key for every shift, scanning closed with an unchanged fingerprint, and every scoreable sheet scored against the final key. If it fails, the revision is **blocked** and a critical alert is raised. Nothing partial is ever staged.
3. Rows are staged into the read model in 1,000-row chunks. 9 lakh rows is 900 events, a few seconds of projection.
4. The `cache-warmer` loads every result into Redis as soon as all chunks are there.
5. Notifications are created with `due_at = minute`. Department feeds too.

**At the minute.** Visibility is computed per request (`publish_at ≤ now` and all chunks present). There is no switch-over job to be late, and every replica flips at the same clock tick.

**Lookup path:**
- gateway, then results: rate check (failed attempts only), then the roll → identity lookup in Postgres (primary key), then the result from Redis (falls back to Postgres).
- No other service is involved. **Scoring, allocation and registration can all be stopped (scenario 12).**

**Sizing:**
- 20 lakh in an hour is about **560 per second on average**. Plan for **about 3,000 per second** in the first minutes (people refresh).
- The measured single-process numbers are in §7. Plan on about 1,000–1,500 per second per `results` replica (Redis hit + one primary-key query), so **4–6 `results` replicas and 4–6 gateway replicas**, plus a CDN for the static app.
- `GET /results/meta` is cacheable (`max-age=5`).

**What breaks first, in order:**
1. **Gateway CPU.** Node proxying is the most expensive hop per request. It scales horizontally, and the real fix at higher scale is to let the load balancer route `/api/results` straight to the results service.
2. **The results Postgres connection pool.** About 20 per replica; the identity lookup is the only query on a cache hit. Next step: cache identity too, or a read replica.
3. **Redis.** Not a concern at this rate: one instance handles more than 50,000 GETs per second.

**Notifications.** 9 lakh at the **contracted SMS rate of 100 per second takes 2.5 hours**. That is in direct conflict with "within 30 minutes". The platform respects the vendor limit by design: a Redis per-second permit shared by every notify-worker, with workers waiting rather than flooding. Two levers meet the target, and both are configuration, not code:
- **(a)** A higher SMS throughput contract (`SMS_PER_SECOND=500`).
- **(b)** Sending SMS to as many as the limit allows in 30 minutes (about 1.8 lakh) and WhatsApp to the rest at once. Today WhatsApp is only a fallback after a missing receipt, so (b) would need a small routing change.

I would put this choice to the board: it is a cost decision. Meanwhile the result is on the website at the minute for everyone, which is what invariant 6 and the chairman require.
- **Silent drops (about 2%):** no receipt within `SMS_RECEIPT_TIMEOUT_MS` → WhatsApp. No receipt on either → **unreached** list and an alert, for the helpdesk to call.
- Never twice on one channel: a unique delivery row per channel, and vendors are idempotent on our delivery id.

**Departments (about 40):** a signed push in strict order. A department that is down is retried with back-off for 7 days and can pull `/departments/me/feed`; scenario 14 runs it for a simulated day.

## 5. How marks and money stay correct

**Money:**
- **One fee per applicant** and one open attempt per applicant: partial unique indexes.
- Gateway callbacks and status queries go through the same idempotent `applyGatewayStatus`.
- A second success on another attempt becomes a refund; `refunds.payment_id` is unique, and the refund call is idempotent on the refund id.
- The `payment-reconciler` sweeper resolves attempts that stay pending after a timeout, by status query.
- `GET /admin/finance/summary` shows fees paid and waived, pending attempts, duplicate charges refunded, objection refunds and refunds in flight. A net double charge is caught by the invariant check `I1.fee-charged-at-most-once`.

**Objections:** paid like the fee. Whether one is upheld is derived from the final key, and the refund is queued once per objection.

**Marks:**
- The score primary key is `(sheet_id, key_id)`, so a re-run after a crash only fills gaps (scenario 11).
- Scores are integers ×4. Normalisation parameters are a versioned row with exact sums.
- Every result row records the key versions, the normalisation number and its sheet. The merit list's hash is sealed and can be rebuilt from history and compared (scenario 18).

**The proof run:** `GET /api/admin/invariants` (admin) runs every check in every service. Run it after any incident, and after any manual intervention.

## 6. Monitoring and alerts

| Signal | Where | Alert when |
|---|---|---|
| Queue depth and consumers per queue | RabbitMQ management or Prometheus plugin | depth growing for 5 min with consumers > 0 (workers too slow); consumers = 0 on a job queue |
| **Dead-letter queues** (`*.dlq`) | RabbitMQ, plus `ops.alert.raised` code `queue.dead-letter` | any message, critical |
| Outbox lag per service | `GET /internal/outbox/lag` (unpublished count, oldest) | oldest > 60 s (broker down or relay stuck) |
| Invariant checks | `GET /api/admin/invariants` | any `ok: false`, page someone |
| Blocked revision | `ops.alert.raised` code `results.blocked` | always critical; the announced minute will be missed |
| Corrupt or absent sheets, review backlog | alerts and `/admin/scanning/status` | per shift, before closing |
| Unreached candidates, unreachable departments | alerts, `/admin/notifications/unreached` | count > 0 after the fallback window |
| Latency and errors at the edge | gateway logs (pino JSON with `traceId`) | p99 > 1 s or 5xx > 0.5% on `/api/results` |
| Payments | `/admin/finance/summary` and invariant `I1.*` | `payments_pending` old > 1 h; `refunds_in_flight` not draining; any `I1` check failing |

**Logs** are JSON with `traceId` on every line. One id from a support ticket gets everything that request caused, through `/api/admin/trace/<id>` or a log search.

## 7. Load test

`scripts/loadtest.ts` uses autocannon. It sends real roll/DOB pairs to `POST /results/lookup`, alternating with `GET /results/meta`, through the gateway, stepping up concurrency.

**Measured:** in-process platform, 2,000 candidates, published revision 1, 15 s per step. One laptop process runs **everything**: the gateway, all seven services, the simulators, and every database as Postgres compiled to WASM (PGlite, single-threaded). The load generator runs on the same machine.

```
npx tsx scripts/loadtest.ts --inprocess --applicants 2000 --steps 10,25,50,100,200,400 --duration 15
```

| Connections | Requests/s | p50 | p99 | 5xx | Connection errors |
|---|---|---|---|---|---|
| 10 | 536 | 18 ms | 34 ms | 0 | 0 |
| 25 | 654 | 38 ms | 123 ms | 0 | 0 |
| 50 | 620 | 82 ms | 172 ms | 0 | 0 |
| 100 | 678 | 169 ms | 261 ms | 0 | 0 |
| 200 | 666 | 305 ms | 753 ms | 0 | 0 |
| 400 | 596 | 756 ms | 4,721 ms | 0 | 624 `ECONNREFUSED` |

**Where it starts to struggle.**
- Throughput plateaus at about **650 requests per second from 25 connections up**. Past that point extra concurrency only adds queueing latency: the single event loop is saturated.
- At 400 connections, p99 climbs to about 4.7 s and new connections start being refused. The server stays correct under that load: **no 5xx and no wrong answers**.
- Four requests at the top step returned 4xx. I didn't investigate them; candidates with no result (absent or flagged sheets) are the likely cause.

**What this means for production.**
- The bottleneck here is one CPU core shared by the proxy, the service, the database engine and the load generator.
- In the deployed shape these are separate processes on separate cores, and lookups hit Redis plus one primary-key query on real Postgres. That is why §4 plans on 1,000–1,500 requests per second per `results` replica, and 4–6 replicas for the first-minute peak.

**Not yet measured:** the same test against the container stack (`docker compose --profile tools run --rm loadtest --steps 50,100,200,400,800`). It is the next number to take, and the first place I'd expect to see the gateway hop as the limit.

**A bug the load test found.** The first run showed `ECONNRESET` on every request and p50 = 1.3 s at 20 connections. The gateway's proxy opened a fresh upstream socket per request and passed the upstream's `Connection: close` back to the client. A keep-alive agent fixed it: at the same load, p50 dropped from 1,347 ms to 33 ms and throughput went from 152 to 652 requests per second.

## 8. Rough monthly cost

This is an estimate for one exam cycle at the brief's scale, on AWS (Mumbai) at list prices. The steady months run small; scale up for release week and result day.

| Item | Steady month | Release / result week (pro-rated) |
|---|---|---|
| Containers: about 16 small tasks steady (0.25–0.5 vCPU); about 60 at peak | about $250 | +$100 |
| Postgres (db.r6g.large, Multi-AZ, 200 GB gp3) | about $450 | – |
| RabbitMQ (Amazon MQ mq.m5.large, single) | about $220 | – |
| Redis (cache.r6g.large) | about $160 | – |
| S3: about 2 lakh sheet images per night ×3 nights at about 200 KB, about 120 GB, plus 9 lakh cards at about 100 KB, about 90 GB | about $10 | – |
| Data transfer and CDN (90 GB of card downloads, result-day traffic) | about $20 | +$30 |
| Load balancer, logs, monitoring | about $80 | +$20 |
| **Infrastructure** | **about $1,200 per month** | **about +$150** |
| SMS at about ₹0.15 × 9.5 lakh (results, cards, objections) | | about ₹1.5 lakh (≈ $1,750) |
| WhatsApp fallback at about ₹0.80 × about 30,000 | | about ₹24,000 (≈ $290) |

Messaging, not infrastructure, is the biggest variable cost: routing everyone to WhatsApp to meet the 30-minute target would cost about ₹7 lakh more per result day.
