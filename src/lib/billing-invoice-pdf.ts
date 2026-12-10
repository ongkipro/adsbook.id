/**
 * Zero-dependency pure-TypeScript PDF 1.4 generator for adsbook.id subscription
 * invoices (A4 portrait, 595 x 842 pt). Uses standard PDF Type1 Helvetica /
 * Helvetica-Bold fonts so it works in Cloudflare Workers with zero native/font
 * bundle overhead and opens cleanly across iOS, Android, macOS, and Windows.
 */

export type BillingInvoicePdfInput = {
  invoiceNumber: string;
  cycleLabel: string;
  days: number;
  /** The price billed before PPN (net of a voucher discount). */
  amountIdr: number;
  /** BILL-8: the cycle price and the discount of a voucher invoice; absent or null otherwise. */
  listAmountIdr?: number | null;
  discountIdr?: number | null;
  voucherCode?: string | null;
  vatIdr: number;
  vatLabel: string;
  adminFeeIdr: number;
  totalIdr: number;
  channelLabel: string;
  issuedAtWib: string;
  paidAtWib: string;
  storeName: string;
  storeHost: string;
  ownerName?: string | null;
  ownerEmail?: string | null;
  demo?: boolean;
};

const PAGE_W = 595;
const PAGE_H = 842;
const MARGIN = 48;

/** Sanitize to WinAnsi-safe ASCII for PDF built-in Helvetica (escapes \, (, )). */
function pdfText(input: string): string {
  const safe = input
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return safe.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
}

function formatIdr(value: number): string {
  return `Rp ${new Intl.NumberFormat("id-ID").format(Math.round(value))}`;
}

/** Rough Helvetica character width estimate (in pt) for right-aligned columns. */
function estimateTextWidth(text: string, fontSize: number, bold = false): number {
  const avg = bold ? 0.54 : 0.5;
  return text.length * fontSize * avg;
}

function drawText(
  ops: string[],
  text: string,
  x: number,
  y: number,
  size: number,
  options?: { bold?: boolean; color?: [number, number, number]; align?: "left" | "right" },
) {
  const bold = options?.bold ?? false;
  const [r, g, b] = options?.color ?? [0.09, 0.13, 0.21];
  const clean = pdfText(text);
  const posX = options?.align === "right" ? x - estimateTextWidth(clean, size, bold) : x;
  ops.push(
    `${r.toFixed(3)} ${g.toFixed(3)} ${b.toFixed(3)} rg`,
    `BT /${bold ? "F2" : "F1"} ${size} Tf ${posX.toFixed(2)} ${y.toFixed(2)} Td (${clean}) Tj ET`,
  );
}

function drawRect(
  ops: string[],
  x: number,
  y: number,
  w: number,
  h: number,
  fill?: [number, number, number],
  stroke?: [number, number, number],
) {
  ops.push("q");
  if (fill) ops.push(`${fill[0].toFixed(3)} ${fill[1].toFixed(3)} ${fill[2].toFixed(3)} rg`);
  if (stroke) ops.push(`0.75 w ${stroke[0].toFixed(3)} ${stroke[1].toFixed(3)} ${stroke[2].toFixed(3)} RG`);
  ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${fill && stroke ? "B" : fill ? "f" : "S"}`);
  ops.push("Q");
}

function drawLine(ops: string[], x1: number, y1: number, x2: number, y2: number, color: [number, number, number] = [0.89, 0.91, 0.94]) {
  ops.push(
    "q",
    `0.75 w ${color[0].toFixed(3)} ${color[1].toFixed(3)} ${color[2].toFixed(3)} RG`,
    `${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`,
    "Q",
  );
}

/** Build a complete, valid PDF 1.4 binary buffer for one settled subscription invoice. */
export function buildBillingInvoicePdf(input: BillingInvoicePdfInput): Uint8Array {
  const ops: string[] = [];
  const rightX = PAGE_W - MARGIN;
  const contentW = PAGE_W - MARGIN * 2;
  const brandBlue: [number, number, number] = [0.145, 0.388, 0.922]; // #2563EB
  const ink: [number, number, number] = [0.059, 0.09, 0.165]; // slate-950
  const muted: [number, number, number] = [0.392, 0.455, 0.545]; // slate-500
  const softBg: [number, number, number] = [0.973, 0.98, 0.988]; // slate-50
  const lineGray: [number, number, number] = [0.886, 0.91, 0.941]; // slate-200
  const greenBg: [number, number, number] = [0.863, 0.988, 0.906];
  const greenText: [number, number, number] = [0.086, 0.396, 0.204];
  const amberBg: [number, number, number] = [0.996, 0.953, 0.78];
  const amberText: [number, number, number] = [0.573, 0.251, 0.055];

  // Top accent bar
  drawRect(ops, 0, PAGE_H - 8, PAGE_W, 8, brandBlue);

  // Header left: Brand wordmark + subtitle
  drawText(ops, "adsbook.id", MARGIN, PAGE_H - 54, 22, { bold: true, color: brandBlue });
  drawText(ops, "INVOICE LANGGANAN PLATFORM", MARGIN, PAGE_H - 72, 9, { bold: true, color: muted });

  // Header right: Status pill + Invoice number
  const statusLabel = input.demo ? "CONTOH DEMO" : "LUNAS";
  const badgeW = input.demo ? 96 : 64;
  drawRect(ops, rightX - badgeW, PAGE_H - 60, badgeW, 20, input.demo ? amberBg : greenBg);
  drawText(ops, statusLabel, rightX - badgeW / 2 - estimateTextWidth(statusLabel, 9, true) / 2, PAGE_H - 53, 9, {
    bold: true,
    color: input.demo ? amberText : greenText,
  });
  drawText(ops, input.invoiceNumber, rightX, PAGE_H - 76, 11, { bold: true, color: ink, align: "right" });

  drawLine(ops, MARGIN, PAGE_H - 94, rightX, PAGE_H - 94, lineGray);

  // Two-column Parties & Meta section
  const partyTop = PAGE_H - 120;
  drawText(ops, "DITERBITKAN OLEH", MARGIN, partyTop, 8, { bold: true, color: muted });
  drawText(ops, "adsbook.id", MARGIN, partyTop - 16, 11, { bold: true, color: ink });
  drawText(ops, "Platform Toko Online & Commerce Indonesia", MARGIN, partyTop - 30, 9.5, { color: muted });
  drawText(ops, "https://adsbook.id", MARGIN, partyTop - 44, 9.5, { color: muted });

  const col2X = MARGIN + 260;
  drawText(ops, "DITAGIHKAN KEPADA", col2X, partyTop, 8, { bold: true, color: muted });
  drawText(ops, input.storeName || input.storeHost, col2X, partyTop - 16, 11, { bold: true, color: ink });
  drawText(ops, input.storeHost, col2X, partyTop - 30, 9.5, { color: muted });
  if (input.ownerName || input.ownerEmail) {
    const ownerLine = [input.ownerName, input.ownerEmail].filter(Boolean).join(" - ");
    drawText(ops, ownerLine.slice(0, 56), col2X, partyTop - 44, 9.5, { color: muted });
  }

  // Metadata strip
  const metaY = PAGE_H - 216;
  drawRect(ops, MARGIN, metaY, contentW, 40, softBg, lineGray);
  drawText(ops, "TANGGAL TERBIT", MARGIN + 14, metaY + 25, 8, { bold: true, color: muted });
  drawText(ops, input.issuedAtWib, MARGIN + 14, metaY + 11, 9.5, { bold: true, color: ink });

  drawText(ops, "TANGGAL LUNAS", MARGIN + 185, metaY + 25, 8, { bold: true, color: muted });
  drawText(ops, input.paidAtWib, MARGIN + 185, metaY + 11, 9.5, { bold: true, color: ink });

  drawText(ops, "METODE BAYAR", MARGIN + 355, metaY + 25, 8, { bold: true, color: muted });
  drawText(ops, input.channelLabel.slice(0, 26), MARGIN + 355, metaY + 11, 9.5, { bold: true, color: ink });

  // Line-item table header
  const tableTop = PAGE_H - 252;
  drawRect(ops, MARGIN, tableTop - 24, contentW, 24, softBg, lineGray);
  drawText(ops, "DESKRIPSI LAYANAN", MARGIN + 12, tableTop - 15, 8.5, { bold: true, color: muted });
  drawText(ops, "DURASI", MARGIN + 305, tableTop - 15, 8.5, { bold: true, color: muted });
  drawText(ops, "JUMLAH", rightX - 12, tableTop - 15, 8.5, { bold: true, color: muted, align: "right" });

  // Line-item row
  const rowY = tableTop - 54;
  drawText(ops, `Langganan adsbook.id Pro - ${input.cycleLabel}`, MARGIN + 12, rowY + 10, 10.5, { bold: true, color: ink });
  drawText(ops, "1 langganan = 1 toko & 1 domain sendiri, tanpa potongan transaksi", MARGIN + 12, rowY - 4, 8.5, { color: muted });
  drawText(ops, `${input.days} hari`, MARGIN + 305, rowY + 6, 10, { color: ink });
  const discount = input.discountIdr && input.discountIdr > 0 ? input.discountIdr : 0;
  drawText(ops, formatIdr(input.listAmountIdr ?? input.amountIdr), rightX - 12, rowY + 6, 10.5, { bold: true, color: ink, align: "right" });
  drawLine(ops, MARGIN, rowY - 16, rightX, rowY - 16, lineGray);

  // Totals block (right aligned)
  let sumY = rowY - 40;
  const labelX = MARGIN + 290;
  const valX = rightX - 12;

  // BILL-8: between the cycle price and the subtotal; no other line changes.
  if (discount) {
    drawText(ops, `Diskon voucher (${input.voucherCode ?? "-"})`, labelX, sumY, 9.5, { color: muted });
    drawText(ops, `- ${formatIdr(discount)}`, valX, sumY, 9.5, { color: ink, align: "right" });
    sumY -= 20;
  }

  drawText(ops, "Subtotal Paket", labelX, sumY, 9.5, { color: muted });
  drawText(ops, formatIdr(input.amountIdr), valX, sumY, 9.5, { color: ink, align: "right" });
  sumY -= 20;

  if (input.vatIdr > 0) {
    drawText(ops, input.vatLabel, labelX, sumY, 9.5, { color: muted });
    drawText(ops, formatIdr(input.vatIdr), valX, sumY, 9.5, { color: ink, align: "right" });
    sumY -= 20;
  }

  drawText(ops, "Biaya Layanan Pembayaran", labelX, sumY, 9.5, { color: muted });
  drawText(ops, input.adminFeeIdr > 0 ? formatIdr(input.adminFeeIdr) : "Rp 0 (Platform)", valX, sumY, 9.5, {
    color: input.adminFeeIdr > 0 ? ink : greenText,
    align: "right",
  });
  sumY -= 14;

  drawLine(ops, labelX, sumY, rightX, sumY, lineGray);
  sumY -= 22;

  drawRect(ops, labelX - 10, sumY - 8, rightX - labelX + 10, 30, softBg, lineGray);
  drawText(ops, "Total Dibayar", labelX, sumY + 3, 11, { bold: true, color: ink });
  drawText(ops, formatIdr(input.totalIdr), valX, sumY + 3, 12, { bold: true, color: brandBlue, align: "right" });

  // Footer
  drawLine(ops, MARGIN, 96, rightX, 96, lineGray);
  drawText(
    ops,
    input.demo
      ? "Dokumen ini adalah contoh tampilan Invoice PDF pada toko demo adsbook.id dan bukan bukti transaksi resmi."
      : "Invoice ini diterbitkan secara elektronik oleh sistem adsbook.id dan sah tanpa tanda tangan basah.",
    MARGIN,
    78,
    8.5,
    { color: muted },
  );
  drawText(ops, "Bantuan & pertanyaan tagihan: https://adsbook.id", MARGIN, 62, 8.5, { color: muted });

  // Assemble PDF 1.4 objects with exact byte offsets
  const encoder = new TextEncoder();
  const streamText = ops.join("\n") + "\n";
  const streamBytes = encoder.encode(streamText);

  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    `3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 4 0 R /F2 5 0 R >> >> /Contents 6 0 R >>\nendobj\n`,
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    `6 0 obj\n<< /Length ${streamBytes.length} >>\nstream\n${streamText}endstream\nendobj\n`,
  ];

  const header = "%PDF-1.4\n%\xE2\xE3\xCF\xD3\n";
  const chunks: Uint8Array[] = [encoder.encode(header)];
  let offset = chunks[0].length;
  const offsets: number[] = [0];

  for (const obj of objects) {
    offsets.push(offset);
    const bytes = encoder.encode(obj);
    chunks.push(bytes);
    offset += bytes.length;
  }

  const xrefStart = offset;
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  const trailer = `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefStart}\n%%EOF\n`;
  chunks.push(encoder.encode(xref + trailer));

  const totalLength = chunks.reduce((acc, part) => acc + part.length, 0);
  const out = new Uint8Array(totalLength);
  let cursor = 0;
  for (const part of chunks) {
    out.set(part, cursor);
    cursor += part.length;
  }
  return out;
}
