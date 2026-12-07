# ParikshaHub

ParikshaHub is a recruitment-exam platform that covers the whole journey from application to final selection. Applications, fees, centre allocation, admit cards, answer-sheet scanning, scoring, answer-key objections, result publication, and SMS/WhatsApp and department notifications. It is built as services that own their data and talk through events on RabbitMQ. Workers are fed by queues, and simulators stand in for every outside party.

> **Live demo:** _<add your public URL here>_ · **Walkthrough video (≤3 min):** _<add your Drive/Loom link here>_

**Stack:**
- Frontend: React + Vite.
- Backend: Node.js, Express and TypeScript.
- Data: PostgreSQL with Drizzle migrations, Redis, and RabbitMQ.
- Object storage: MinIO (S3).

---

## Run it: one command

You need Docker with Compose v2. Nothing else.

```bash
git clone <this repo> parikshahub && cd parikshahub
docker compose up --build
```

Then open **http://localhost:8080**.

The one-shot `seed` container loads demo data through the public API: 1,000 applicants with fees paid, allocation, admit cards, the exam, keys, objections and a **published result**. Watch it with `docker compose logs -f seed`; it prints a candidate login and a roll number + DOB for the result lookup. Options:

| Variable | Default | Meaning |
|---|---|---|
| `SEED_APPLICANTS` | `1000` | how many demo applicants |
| `SEED_STAGE` | `published` | `none`, `registered`, `allocated`, `cards`, `exam`, `keys` or `published` |
| `ALLOW_CLOCK_CONTROL` | `true` | lets the admin console and the scenario runner move the platform clock. **Set it to false in a real deployment.** |
| `DEMO_PASSWORD` | `demo123` | password for every demo login |
| `JWT_SECRET`, `GATEWAY_SECRET` | dev values | set real ones anywhere public |

Other consoles on the host:
- RabbitMQ management: http://localhost:15672 (`ph` / `ph`)
- MinIO: http://localhost:9001 (`minio` / `minio-secret`)
- Simulators: http://localhost:8081 (payment), 8082 (SMS), 8083 (WhatsApp), 8084 (department), 8085 (hub)

### Without Docker (quick look)

```bash
cd web && npm ci && npm run build && cd ../backend && npm ci
npm run dev:all        # whole platform in ONE process on :8080, with demo data
```

`dev:all` runs every service with its own embedded Postgres (PGlite) and an in-memory broker with RabbitMQ's semantics. It is the same code the tests run.

## Demo logins

Every password is `demo123`.

| Role | Login | Where |
|---|---|---|
| Candidate | the application number printed by the seed (e.g. `APP420000000`) | `/candidate` |
| Result lookup (no login) | roll number + DOB printed by the seed | `/results` |
| Admin (clock, invariants, traces, revisions, alerts) | `admin` | `/staff` |
| Controller of examinations | `controller` | `/staff` |
| Finance | `finance` | `/staff` |
| Subject expert | `expert` | `/staff` |
| Sheet reviewer | `reviewer` | `/review` |
| Helpdesk | `helpdesk` | `/staff` |
| Exam centre | `centre-C0101` (`centre-<centreId>`) | `/staff` |
| Scanning hub | `hub-HUB01` | API / hub simulator |
| Recruiting department | `dept-DEPT01` (`dept-<id>`) | `/department` |

## Tests

```bash
docker compose --profile tools run --rm tests          # in a container
cd backend && npm test                                 # or locally (Node 22)
```

`npm test` runs:
- **all 18 scenarios** end to end against a fresh in-process platform, each finishing with every invariant check;
- unit tests, including the full-size **9-lakh allocation**;
- **property tests**: random allocation inputs, and random action sequences with duplicated and reordered delivery, checking invariants 2–4.

Run some scenarios only: `SCENARIOS=4,11 npm test -- scenarios`.

## Scenario runner

It runs any scenario against the **running containers**:
1. It resets the platform: databases, broker vhost, Redis.
2. It plays the scenario with real faults. That includes `docker compose stop/kill`, and a worker that crashes inside a job via `CRASH_AFTER_JOBS`.
3. It checks every invariant of every service.

Runs are repeatable from a seed.

```bash
docker compose --profile tools run --rm scenarios --scenario 4 --seed 7
docker compose --profile tools run --rm scenarios --all --scale 2000 --report /tmp/report.json
# from the host instead (Node 22):  cd backend && npx tsx scripts/scenario-runner.ts --scenario 11
# no Docker at all:                  cd backend && npx tsx scripts/scenario-runner.ts --all --inprocess
```

With no arguments it lists the scenarios.

## Load test

This measures result lookups (`POST /results/lookup` with real roll/DOB pairs, plus `GET /results/meta`) through the gateway. It needs a published result, which the seed provides.

```bash
docker compose --profile tools run --rm loadtest --steps 25,50,100,200,400 --duration 20
# no Docker:  cd backend && npx tsx scripts/loadtest.ts --inprocess --applicants 2000 --steps 25,50,100,200
```

Measured numbers and where it starts to struggle are in [docs/operations.md](docs/operations.md#7-load-test).

## Scale, stop, kill, restart

```bash
docker compose up -d --scale admitcard-worker=4 --scale scoring-worker=3 --scale notify-worker=2
docker compose stop scoring scoring-worker          # results lookups keep working (read model)
docker compose kill -s SIGKILL admitcard-worker     # in-flight jobs are redelivered; no gaps, no duplicates
docker compose start admitcard-worker
docker compose --profile legacy up -d scoring-worker-v1   # an old worker emitting SheetScored v1 next to v2
```

Every component is crash-only. It retries its dependencies on start, migrations are serialised with an advisory lock, and `restart: on-failure` brings it back. After any of this, run `GET /api/admin/invariants` as admin, or use the admin console.

**Tracing:** every response carries `x-trace-id`. `GET /api/admin/trace/<id>` shows every event and job that request caused, across services.

## Repository layout

```
backend/
  src/services/<svc>/   registration, allocation, scanning, scoring, results, notification, audit
                        (schema.ts = Drizzle schema, service.ts = API + consumers + workers + sweepers + invariant checks)
  src/shared/           outbox/inbox, RabbitMQ + in-memory bus, clock, tracing, auth, object store
  src/gateway/          edge proxy, staff login, clock control, cross-service invariants/trace
  src/simulators/       payment gateway, SMS, WhatsApp, department endpoint, scanning hub (each with fault switches)
  src/scenarios/        the 18 scenarios (shared by tests and the runner)
  migrations/<svc>/     Drizzle-generated SQL (+ capacity trigger)
  scripts/              scenario-runner, loadtest, seed, dev-all, bench
  test/                 scenario, unit and property tests
web/                    React + Vite app (candidate, staff, reviewer, department screens)
docs/                   the documents below
Dockerfile, docker-compose.yml, deploy/
```

## Documents

| Document | What is in it |
|---|---|
| [docs/solution.md](docs/solution.md) | requirements derived, conflicts and decisions, architecture diagram, service and worker boundaries, decision records, scenario pass table, known limitations, AI usage |
| [docs/openapi.yaml](docs/openapi.yaml) | every public, staff and department endpoint |
| [docs/events.md](docs/events.md) | every event and queue: shapes, versions, producers, consumers, retry rules, and how a department verifies a notification |
| [docs/operations.md](docs/operations.md) | deployed setup, admit-card release and result day (what scales, what breaks first, how queues drain, how marks and money stay correct), monitoring, cost, measured numbers |

## Honest status

All 18 scenarios, the unit tests and the property tests pass against the in-process platform.

The Docker Compose setup and the live scenario runner are written and type-checked, but they were **not run end to end on the development machine**, which had no container runtime. See [solution.md §8](docs/solution.md#8-known-bugs-and-limitations).
