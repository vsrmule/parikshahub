import { randomUUID } from 'node:crypto';
import { currentTraceId } from './trace.js';

/**
 * Every message on the broker is an Envelope. `type` is the routing key on the
 * topic exchange; `version` is the payload shape version. Rules (docs/events.md):
 *  - A new version may only ADD fields; the old fields stay until no consumer
 *    reads them (tolerant reader). So a consumer on version N accepts N+k.
 *  - A consumer on version N upcasts anything older to N using the upcasters
 *    registered below, so it accepts N-k.
 *  - A truly breaking change gets a new event type, never the same name.
 */
export interface Envelope<P = any> {
  id: string;
  type: string;
  version: number;
  key: string;           // aggregate id; used for per-key ordering checks
  occurredAt: string;
  traceId: string;
  producer: string;
  payload: P;
}

export function makeEnvelope<P>(producer: string, type: string, version: number, key: string, payload: P, occurredAt: Date, id: string = randomUUID()): Envelope<P> {
  return { id, type, version, key, occurredAt: occurredAt.toISOString(), traceId: currentTraceId(), producer, payload };
}

type Upcaster = (payload: any) => any;
const upcasters = new Map<string, Upcaster>(); // `${type}@${fromVersion}` -> payload at fromVersion+1

export function registerUpcaster(type: string, fromVersion: number, fn: Upcaster) {
  upcasters.set(`${type}@${fromVersion}`, fn);
}

/** Bring a payload to `target` version. Newer payloads pass through (additive rule). */
export function upcast<P>(env: Envelope, target: number): P {
  let p = env.payload;
  for (let v = env.version; v < target; v++) {
    const fn = upcasters.get(`${env.type}@${v}`);
    if (!fn) throw new Error(`No upcaster for ${env.type} v${v} -> v${v + 1}`);
    p = fn(p);
  }
  return p as P;
}

// ---- Event catalogue: names in one place (shapes documented in docs/events.md) ----
export const EV = {
  ApplicantRegistered: 'registration.applicant.registered',
  ApplicantPhotoUpdated: 'registration.applicant.photo-updated',
  FeeConfirmed: 'registration.fee.confirmed',
  PaymentRefunded: 'registration.payment.refunded',
  ObjectionPaid: 'registration.objection.paid',
  ObjectionRefunded: 'registration.objection.refunded',

  CentreRegistered: 'allocation.centre.registered',
  CentreCancelled: 'allocation.centre.cancelled',
  AllocationCompleted: 'allocation.run.completed',
  SeatAssigned: 'allocation.seat.assigned',
  AdmitCardQueued: 'allocation.admitcard.queued',
  AdmitCardIssued: 'allocation.admitcard.issued',
  AdmitCardRevoked: 'allocation.admitcard.revoked',
  AdmitCardRunProgress: 'allocation.admitcard.run-progress',

  SheetAccepted: 'scanning.sheet.accepted',
  SheetRead: 'scanning.sheet.read',
  SheetNeedsReview: 'scanning.sheet.needs-review',
  SheetFlagged: 'scanning.sheet.flagged',
  SheetUnflagged: 'scanning.sheet.unflagged',
  AttendanceRecorded: 'scanning.attendance.recorded',
  ShiftScanClosed: 'scanning.shift.closed',
  OpsAlert: 'ops.alert.raised',

  AnswerKeyPublished: 'scoring.key.published',
  ObjectionDecided: 'scoring.objection.decided',
  SheetScored: 'scoring.sheet.scored',
  NormalisationComputed: 'scoring.normalisation.computed',
  ResultBatchStaged: 'scoring.result.batch-staged',
  ResultRevisionSealed: 'scoring.result.revision-sealed',
  SelectionPublished: 'scoring.selection.published',

  NotificationDelivered: 'notification.delivered',
} as const;

/**
 * Scenario 17: SheetScored changed shape.
 *  v1: { sheetId, applicantId, rollNo, shift, keyId, score, correct, wrong, blank }
 *  v2: adds { keyVersion, rawQuarters, dropped, outcomes } and keeps every v1 field,
 *      so v1 consumers keep working; v2 consumers upcast v1 messages here.
 */
registerUpcaster(EV.SheetScored, 1, (p) => ({
  ...p,
  keyVersion: p.keyVersion ?? null,
  rawQuarters: Math.round(p.score * 4),
  dropped: p.dropped ?? 0,
  outcomes: p.outcomes ?? null,
}));
