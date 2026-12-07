import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface CardData {
  cardId: string; version: number; applicationNo: string; rollNo: string; name: string; dob: string;
  centreName: string; centreAddress: string; district: string; shift: number; shiftTime: string; seatNo: number;
  groundFloor: boolean; scribe: boolean; verifyUrl: string; photo?: Buffer;
}

/** Renders one admit card PDF (photo, centre, shift, QR that links to the public check). */
export async function renderAdmitCard(c: CardData): Promise<Buffer> {
  const qr = await QRCode.toBuffer(c.verifyUrl, { margin: 1, width: 160 });
  const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Admit card ${c.rollNo}`, CreationDate: new Date(0) } as any });
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((res) => doc.on('end', () => res(Buffer.concat(chunks))));
  doc.fontSize(18).text('Saptagiri State Recruitment Board', { align: 'center' });
  doc.fontSize(13).text('Combined Written Examination — Admit Card', { align: 'center' }).moveDown();
  if (c.photo) {
    try { doc.image(c.photo, 420, 120, { width: 110, height: 130 }); } catch { doc.rect(420, 120, 110, 130).stroke().fontSize(8).text('photo unreadable', 430, 180); }
  } else doc.rect(420, 120, 110, 130).stroke().fontSize(8).text('no photo on file', 435, 180);
  doc.fontSize(11).text('', 48, 120);
  const row = (k: string, v: string) => doc.font('Helvetica-Bold').text(`${k}: `, { continued: true }).font('Helvetica').text(v);
  row('Roll number', c.rollNo);
  row('Application no', c.applicationNo);
  row('Name', c.name);
  row('Date of birth', c.dob);
  row('Centre', c.centreName);
  row('Address', `${c.centreAddress}, ${c.district}`);
  row('Shift', `${c.shift} (${c.shiftTime})`);
  row('Seat', `${c.seatNo}${c.groundFloor ? ' (ground floor)' : ''}${c.scribe ? ' — scribe provided' : ''}`);
  row('Card', `version ${c.version} — ${c.cardId}`);
  doc.image(qr, 48, 330, { width: 140 });
  doc.fontSize(9).text('Scan to check this card is current. A replaced or withdrawn card shows as INVALID.', 200, 380, { width: 330 });
  doc.end();
  return done;
}
