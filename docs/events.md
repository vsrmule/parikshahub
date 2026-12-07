# Events and queues

Everything that crosses a service boundary is an **event** on the RabbitMQ topic exchange `ph.events`, or a **job** on a work queue. Services never read each other's databases.

- Source of truth for names: [`backend/src/shared/events.ts`](../backend/src/shared/events.ts).
- Source of truth for queues: [`backend/src/shared/queues.ts`](../backend/src/shared/queues.ts).

## 1. Envelope

Every message, event or job, has the same envelope:

```json
{
  "id": "5f0c…",                       // unique per message; the dedupe key for every consumer
  "type": "scoring.sheet.scored",       // routing key on ph.events
  "version": 2,                         // payload shape version (see §4)
  "key": "SHEET-…",                     // aggregate id (applicant, sheet, revision…)
  "occurredAt": "2026-12-07T10:00:00.000Z",  // platform clock (can be moved in tests)
  "traceId": "c1d2…",                   // from the x-trace-id of the request that caused it
  "producer": "scoring",
  "payload": { }
}
```

## 2. Delivery guarantees, and how each one is met

| Concern | Mechanism |
|---|---|
| State and announced events never disagree, even across a crash | **Transactional outbox.** Each service writes its events and jobs into its own `outbox` table in the same transaction as the state change. A relay (`FOR UPDATE SKIP LOCKED`) publishes them with **publisher confirms** and only then marks them published. A crash before the confirm means the message is re-published later: at-least-once, never lost. |
| Duplicates (re-publish, broker redelivery, double callbacks) | **Inbox.** Each consumer inserts `(consumer, event.id)` into its `inbox` table inside the same transaction as its effect. A second delivery finds the row and becomes a no-op. On top of that, business keys are unique in the database (one fee per applicant, one score per sheet and key, one delivery per notification and channel, one refund per payment). |
| Out-of-order and late messages | Handlers are written to be order-insensitive: upserts keyed by aggregate id, with "newer wins" comparisons on version or timestamps (attendance, admit-card versions, key versions). Projections that need several pieces (results staging) only become visible once every piece is there. |
| Older or newer payload shapes | Tolerant reader plus upcasters (§4). |
| Poison messages | Retry tiers, then a dead-letter queue and an `ops.alert.raised` (§3). A poison message never blocks the messages behind it: it is acked off the main queue the moment it fails. |
| Tracing | `traceId` is copied from the HTTP `x-trace-id` header into the envelope, onto every outbox row, and into every log line. `GET /api/admin/trace/{id}` shows every archived event plus each service's outbox rows for that id. |

## 3. Queues, consumers, retry rules

Each consumer group owns a durable queue bound to the routing keys it needs. Each work queue is consumed by a worker role that scales on its own (`docker compose up --scale <role>=N`).

**Retry:** when a handler throws, the message is acked off the main queue and sent to `<queue>.retry.<n>`. That queue has a fixed TTL and dead-letters back into `<queue>`. The tiers are **1 s → 10 s → 60 s → 10 min**, and the 10-minute tier repeats. After `maxAttempts` the message goes to **`<queue>.dlq`**, and the service emits `ops.alert.raised` (`code: queue.dead-letter`). That alert shows in `GET /api/notification/admin/alerts` and the admin console.

**Back-pressure:** consumers use a bounded `prefetch`, so a slow downstream (an SMS vendor at 100/s, a down department) leaves work waiting in RabbitMQ instead of in memory. The SMS rate is a Redis per-second counter shared by every notify-worker replica.

**Priority:** `jobs.admitcard` and `jobs.scoring` are priority queues (`x-max-priority 10`). Bulk runs publish at priority 1; urgent work (a reissued card, a candidate's own photo change) publishes at 9 and overtakes the bulk backlog.

### Event consumer queues

| Queue | Owner (role) | Routing keys | Prefetch | Attempts |
|---|---|---|---|---|
| `registration.events` | registration | `scoring.objection.decided`, `scoring.key.published`, `allocation.seat.assigned` | default | 5 |
| `allocation.events` | allocation | `registration.applicant.registered`, `registration.fee.confirmed`, `registration.applicant.photo-updated` | default | 5 |
| `scanning.events` | scanning | `allocation.seat.assigned` | default | 5 |
| `scoring.events` | scoring | `registration.applicant.registered`, `allocation.seat.assigned`, `scanning.sheet.read`, `scanning.sheet.unflagged`, `scanning.sheet.flagged`, `registration.objection.paid`, `scanning.shift.closed` | default | 5 |
| `results.projector` | results | `registration.applicant.registered`, `allocation.seat.assigned`, `allocation.admitcard.{queued,issued,revoked,run-progress}`, `scoring.key.published`, `scoring.sheet.scored`, `scoring.result.batch-staged`, `scoring.result.revision-sealed` | 50 | 5 |
| `notification.events` | notification | `registration.applicant.registered`, `scoring.result.batch-staged`, `allocation.admitcard.issued`, `scoring.selection.published`, `ops.alert.raised` | default | 5 |
| `notification.revisions` | notification | `scoring.result.revision-sealed` | default | 5 |
| `audit.archive` | audit | `#` (everything) | 200 | 5 |

### Work queues (jobs)

| Queue | Producer | Worker role | Priority | Prefetch | Attempts | What one job is |
|---|---|---|---|---|---|---|
| `jobs.allocation` | allocation | `allocation-worker` | – | 1 | 3 | One allocation run (deterministic; re-running is safe) |
| `jobs.admitcard` | allocation | `admitcard-worker` | 0–10 | 4 | 6 | Render one card PDF and store it in S3. The card row is versioned, and a stale job for a superseded card is skipped. |
| `jobs.ingest` | scanning | `ingest-worker` | – | 16 | 5 | Decode and OMR-read one uploaded sheet image. A corrupt image is flagged and alerted, not retried forever. |
| `jobs.scoring` | scoring | `scoring-worker` | 0–10 | 2 | 6 | Score a batch of sheets against one key version (`RESCORE_BATCH`, default 500). `(sheet_id, key_id)` is the primary key, so a batch re-run after a crash only fills gaps. |
| `jobs.refunds` | registration | `refund-worker` | – | 20 | 10 | Ask the gateway for one refund. Idempotent on the refund id, and `refunds` is unique per payment. |
| `jobs.notify.sms` | notification | `notify-worker` | 0–10 | 20 | 8 | Send one SMS. The vendor is idempotent on `clientRef` = delivery id. |
| `jobs.notify.whatsapp` | notification | `notify-worker` | 0–10 | 20 | 8 | Send one WhatsApp message (fallback channel). |

Department webhooks are not a broker queue. They are a per-department **ordered feed** table (`department_feed`) driven by a sweeper, because the order per department matters more than throughput (40 receivers). See §6.

## 4. Versioning rules

1. A new version may only **add** fields. Old fields stay until no consumer reads them, so a consumer built for vN accepts vN+k (tolerant reader: unknown fields are ignored).
2. A consumer on vN **upcasts** older messages through registered upcasters (`registerUpcaster(type, fromVersion, fn)`), so it accepts vN−k.
3. A breaking change gets a **new event type**, never a reused name.

**Live example (scenario 17):** `scoring.sheet.scored` v1 → v2. v2 adds `keyVersion`, `rawQuarters`, `dropped` and `outcomes`, and keeps every v1 field. The `scoring-worker-v1` container (`docker compose --profile legacy up -d scoring-worker-v1`) still emits v1 next to the current v2 workers. The results projector upcasts v1 (`rawQuarters = round(score × 4)`) and both shapes land in the same read model.

## 5. Event catalogue

All are version 1 unless noted. "Key" is the envelope key.

### Registration (producer: `registration`)

| Type | Key | Payload | Consumers |
|---|---|---|---|
| `registration.applicant.registered` | applicantId | `{ applicantId, applicationNo, name, dob, phone, email, districtPrefs[3], deptPrefs[], groundFloor, scribe, appliedAt, category }` | allocation, scoring, results, notification, audit |
| `registration.applicant.photo-updated` | applicantId | `{ applicantId, photoKey, photoVersion }` | allocation (reissues only that card, urgent) |
| `registration.fee.confirmed` | applicantId | `{ applicantId, waived, paymentId, amountPaise }` (once per applicant: unique index) | allocation |
| `registration.payment.refunded` | applicantId | `{ refundId, applicantId, paymentId, objectionId, reason, amountPaise }` | audit |
| `registration.objection.paid` | objectionId | `{ objectionId, applicantId, shift, questionNo, claimedAnswer, reason }` | scoring |
| `registration.objection.refunded` | applicantId | same as `payment.refunded` with `reason: objection_upheld` | audit |

### Allocation (producer: `allocation`)

| Type | Key | Payload | Consumers |
|---|---|---|---|
| `allocation.centre.registered` | centreId | `{ id, name, district, capacity, groundFloorSeats, scribeSlots }` | audit |
| `allocation.run.completed` | runId | `{ runId, inputHash, outputHash, allocated, unallocated, outsidePreference }` | audit |
| `allocation.seat.assigned` | applicantId | `{ assignmentId, applicantId, rollNo, centreId, centreName, district, shift, seatNo, groundFloor, outsidePreference, reason, supersedes? }` | registration, scanning, scoring, results |
| `allocation.centre.cancelled` | centreId | `{ centreId, reason, moved, stranded }` | audit |
| `allocation.admitcard.queued` | applicantId | `{ cardId, applicantId, version, priority, reason }` | results |
| `allocation.admitcard.issued` | applicantId | `{ cardId, applicantId, version, rollNo, centreId, centreName, district, shift, seatNo, objectKey, qrToken, reason, photoVersion }` | results, notification |
| `allocation.admitcard.revoked` | applicantId | `{ cardId, applicantId, qrToken, reason, replacedBy }` (the QR check shows INVALID from then on) | results |
| `allocation.admitcard.run-progress` | `release` | `{ total, issued, queued, failed, at }` | results |

### Scanning (producer: `scanning`)

| Type | Key | Payload | Consumers |
|---|---|---|---|
| `scanning.sheet.accepted` | sheetId | `{ sheetId, sha256, imageKey, batchId }` (first upload only; re-uploads are no-ops) | audit |
| `scanning.sheet.needs-review` | sheetId | `{ sheetId, reason, ambiguous[], shift }` | audit |
| `scanning.sheet.read` | sheetId | `{ sheetId, rollNo, applicantId, shift, answers, readBy: omr\|reviewer, imageKey, sha256 }` | scoring |
| `scanning.sheet.flagged` | sheetId | `{ sheetId, rollNo, shift, reason: absent\|corrupt\|unknown_roll\|duplicate_roll }` | scoring (excludes from scoring) |
| `scanning.sheet.unflagged` | sheetId | `{ sheetId, rollNo, applicantId, shift, answers, imageKey, readBy }` (late attendance says present after all) | scoring |
| `scanning.shift.closed` | shift | `{ shift, version, scoreable, flagged, fingerprint }`: the fingerprint is a hash of every scoreable sheet id, re-checked by scoring before publishing | scoring |
| `ops.alert.raised` | any | `{ code, severity, source, ref, message }` (also emitted by every service for dead letters) | notification (alert list) |

### Scoring (producer: `scoring`)

| Type | Key | Payload | Consumers |
|---|---|---|---|
| `scoring.key.published` | keyId | `{ keyId, shift, version, stage: provisional\|final, questions[{q, accept[], dropped}], reason, changes[], publishedAt, objectionDeadline }` | registration (objection window), results |
| `scoring.objection.decided` | objectionId | `{ objectionId, applicantId, shift, questionNo, upheld, keyId, keyVersion }` (derived from the final key, not typed by hand) | registration (refund once) |
| `scoring.sheet.scored` **v2** | sheetId | `{ sheetId, applicantId, rollNo, shift, keyId, score, correct, wrong, blank, keyVersion, rawQuarters, dropped, outcomes }` (v1 = without the last four) | results |
| `scoring.normalisation.computed` | normalisationId | `{ normalisationId, number, keyIds, params{shift:{mean,sd,n}, overall{mean,sd}}, computed, reason }` | audit |
| `scoring.result.batch-staged` | `rev:chunk` | `{ revision, chunk, rows[≤1000]{applicantId, rollNo, raw, normalised, rank, previous?, explanation} }` | results, notification |
| `scoring.result.revision-sealed` | revision | `{ revision, publishAt, reason, previousRevision, total, ranked, chunks, meritHash, normalisationNumber, normalisationParams, keyVersions }` | results, notification |
| `scoring.selection.published` | `dept:rev` | `{ departmentId, revision, previousRevision, publishAt, reason, vacancies, selected[{rank, rollNo, applicationNo, name, normalised}], added[], removed[], rankChanges }` (only emitted when the department's list actually changed) | notification (department feed) |

## 6. Department notifications, and how a department verifies them

For each `scoring.selection.published`, notification appends a row to that department's **ordered feed** (`seq` increases per department). Delivery rules:

- **Never before the announced minute:** `due_at = publishAt`. This is checked again at send time and covered by invariant check `I6.no-department-delivery-before-minute`.
- **Strict order:** only the lowest undelivered `seq` of a department is attempted, so a department never sees revision 3 before revision 2.
- **Retries:** exponential back-off of 30 s × 2^(attempt−1), capped at 1 h, for up to **7 days**. After 5 failures an `ops.alert.raised` (`department.unreachable`) is raised.
- **Pull fallback:** a department that was down can always catch up with `GET /api/notification/departments/me/feed?afterSeq=N`.

Request sent to the department's registered URL:

```
POST <department url>
content-type: application/json
x-ph-signature: t=1765101600,v1=5b1d…e9      (hex HMAC-SHA256)
x-ph-event-id: <source event id>             (dedupe on this)
x-ph-seq: 7

{"id":"<source event id>","seq":7,"type":"scoring.selection.published","departmentId":"DEPT01","data":{…payload above…}}
```

**To verify** (the department simulator does exactly this, in `backend/src/simulators/department.ts`):

1. Split the header into `t` and `v1`.
2. Compute `HMAC_SHA256(secret, t + "." + rawBody)` over the **raw** request bytes, and compare it to `v1` in constant time.
3. Reject if `t` is too far from your clock (for example more than 5 minutes) to stop replays. The simulator skips this one check, because tests move the platform clock by hours.
4. Process `x-ph-event-id` at most once. Also keep the highest `seq` seen: if a lower one arrives, it is a redelivery.

```ts
import { createHmac, timingSafeEqual } from 'node:crypto';
function verify(secret: string, header: string, rawBody: string) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((kv) => kv.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false;
  const expected = createHmac('sha256', secret).update(`${t}.${rawBody}`).digest();
  const got = Buffer.from(v1, 'hex');
  return got.length === expected.length && timingSafeEqual(got, expected);
}
```

The secret is set per department by an admin (`POST /api/notification/admin/departments/endpoints`). In the demo it is `dept-secret-<DEPT>-0123456789`.

## 7. Candidate notifications (SMS → WhatsApp)

- Each (notification, channel) pair has exactly one `deliveries` row (a unique index), and the vendor is called with `clientRef = delivery id` (vendors are idempotent on it). A retried job therefore cannot send twice on a channel.
- Results notifications are created from the staged batches, but become **due at the announced minute**. The minute comes from `scoring.result.revision-sealed`.
- Sweepers handle the follow-ups:
  - If an SMS has no delivery receipt within `SMS_RECEIPT_TIMEOUT_MS` (the vendor silently drops about 2%), a WhatsApp delivery is created for that notification.
  - If neither channel confirms, the candidate is listed as **unreached** for the helpdesk, and an alert is raised.
