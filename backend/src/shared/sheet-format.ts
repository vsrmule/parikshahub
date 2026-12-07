import { sha256 } from './hash.js';

/**
 * Simulated scanned answer sheet. A real hub sends a TIFF/JPEG; here an "image"
 * is a small binary file carrying what an OMR scanner would measure:
 * the printed sheet serial (barcode), the roll-number grid, and the darkness
 * (0-255) of each of the 4 bubbles for 150 questions. A checksum trailer lets
 * us tell a corrupt/truncated file from an unreadable-but-intact one.
 *
 *   PHSHEET1\n<json>\n<sha256(json)>
 */
export const QUESTIONS = 150;
const MAGIC = 'PHSHEET1\n';
export const OPTIONS = ['A', 'B', 'C', 'D'] as const;

export interface SheetImage {
  sheetId: string;
  rollNo: string | null;   // null = roll-number grid unreadable
  shift: number;
  bubbles: number[][];     // [150][4] darkness 0..255
}

export function encodeSheet(s: SheetImage): Buffer {
  const json = JSON.stringify(s);
  return Buffer.from(`${MAGIC}${json}\n${sha256(json)}`);
}

export class CorruptSheetError extends Error {}

export function decodeSheet(buf: Buffer): SheetImage {
  const text = buf.toString('utf8');
  if (!text.startsWith(MAGIC)) throw new CorruptSheetError('bad header');
  const body = text.slice(MAGIC.length);
  const nl = body.lastIndexOf('\n');
  if (nl < 0) throw new CorruptSheetError('truncated');
  const json = body.slice(0, nl);
  if (sha256(json) !== body.slice(nl + 1)) throw new CorruptSheetError('checksum mismatch');
  let s: SheetImage;
  try { s = JSON.parse(json); } catch { throw new CorruptSheetError('unparseable'); }
  if (!Array.isArray(s.bubbles) || s.bubbles.length !== QUESTIONS) throw new CorruptSheetError('wrong question count');
  return s;
}

/**
 * OMR reading. Dark (>=160) = marked, light (<80) = empty, anything between is
 * ambiguous and needs a person. Answers: 'A'-'D', '-' blank, '*' more than one
 * option marked (scored as a wrong answer).
 */
export interface OmrResult { rollNo: string | null; answers: string; ambiguous: number[] }

export function readOmr(s: SheetImage): OmrResult {
  const ambiguous: number[] = [];
  let answers = '';
  s.bubbles.forEach((q, i) => {
    if (q.some((v) => v >= 80 && v < 160)) { ambiguous.push(i + 1); answers += '?'; return; }
    const marked = q.map((v, j) => (v >= 160 ? OPTIONS[j] : '')).filter(Boolean);
    answers += marked.length === 0 ? '-' : marked.length === 1 ? marked[0] : '*';
  });
  return { rollNo: s.rollNo, answers, ambiguous };
}

/** Build a sheet image from intended answers (used by the hub simulator and tests). */
export function makeSheet(sheetId: string, rollNo: string | null, shift: number, answers: string, faintQuestions: number[] = []): SheetImage {
  const bubbles = Array.from({ length: QUESTIONS }, (_, i) => {
    const a = answers[i] ?? '-';
    const row = [12, 9, 15, 11];
    if (a === '*') { row[0] = 220; row[1] = 210; }
    else if (a !== '-') row[OPTIONS.indexOf(a as any)] = 230;
    if (faintQuestions.includes(i + 1)) row[1] = 120;
    return row;
  });
  return { sheetId, rollNo, shift, bubbles };
}
