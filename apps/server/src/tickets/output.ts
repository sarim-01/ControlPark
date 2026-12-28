import { ticketSerial, type VehicleType } from '@controlpark/shared';

/**
 * A ticket is one document with several presentations. The QR payload is the signed CP1 code from
 * the shared codec in every case — the preview is not a "demo format", it is the same ticket
 * rendered as text. That matters because the demo must exercise real signing and real verification.
 */
export interface TicketDocument {
  lotName: string;
  lotId: string;
  sessionId: string;
  serial: string;
  plate: string;
  vehicleType: VehicleType;
  entryTs: number;
  /** Signed CP1 payload that goes into the QR. */
  qr: string;
  demo: boolean;
  staffName?: string;
  gateName?: string;
  footer?: string;
}

export interface TicketPrintResult {
  output: string;
  bytes: number;
  durationMs: number;
  /** Text rendering, present for the preview output and for the print log. */
  preview?: string;
}

export interface TicketOutput {
  readonly name: string;
  print(document: TicketDocument): Promise<TicketPrintResult>;
  status(): Promise<{ status: 'ok' | 'degraded' | 'down'; detail?: string }>;
}

export function buildTicketDocument(input: {
  lotName: string;
  lotId: string;
  sessionId: string;
  plate: string;
  vehicleType: VehicleType;
  entryTs: number;
  qr: string;
  demo: boolean;
  staffName?: string;
  gateName?: string;
}): TicketDocument {
  return {
    ...input,
    serial: ticketSerial(input.sessionId),
    footer: input.demo
      ? 'DEMO TICKET — not valid for payment'
      : 'Keep this slip. Lost slip: see booth.',
  };
}

function formatTimestamp(ts: number): string {
  const date = new Date(ts);
  const pad = (value: number) => value.toString().padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** Plain-text rendering used by the preview output and kept alongside ESC/POS prints for support. */
export function renderTicketText(document: TicketDocument, width = 32): string {
  const centre = (text: string) => {
    const padding = Math.max(0, Math.floor((width - text.length) / 2));
    return ' '.repeat(padding) + text;
  };
  const rule = '-'.repeat(width);
  const lines = [
    centre('CONTROLPARK'),
    ...(document.demo ? [centre('*** DEMO ***')] : []),
    centre(document.lotName),
    rule,
    `PLATE   ${document.plate}`,
    `TYPE    ${document.vehicleType}`,
    `IN      ${formatTimestamp(document.entryTs)}`,
    `TICKET  ${document.serial}`,
    ...(document.gateName ? [`GATE    ${document.gateName}`] : []),
    ...(document.staffName ? [`STAFF   ${document.staffName}`] : []),
    rule,
    centre('[ QR ]'),
    document.qr,
    rule,
    ...(document.footer ? [document.footer] : []),
  ];
  return lines.join('\n');
}

/** Demo and printer-out fallback: the operator sees exactly what would have been printed. */
export class PreviewTicketOutput implements TicketOutput {
  readonly name = 'preview';
  readonly printed: TicketDocument[] = [];

  async print(document: TicketDocument): Promise<TicketPrintResult> {
    const started = performance.now();
    const preview = renderTicketText(document);
    this.printed.push(document);
    return {
      output: this.name,
      bytes: Buffer.byteLength(preview, 'utf8'),
      durationMs: performance.now() - started,
      preview,
    };
  }

  async status(): Promise<{ status: 'ok' }> {
    return { status: 'ok' };
  }
}

const ESC = 0x1b;
const GS = 0x1d;

/** ESC/POS byte stream: the production path, an 80 mm thermal printer on TCP 9100. */
export function encodeEscPos(document: TicketDocument): Buffer {
  const parts: Buffer[] = [];
  const text = (value: string) => parts.push(Buffer.from(value, 'utf8'));
  const raw = (...bytes: number[]) => parts.push(Buffer.from(bytes));

  raw(ESC, 0x40); // initialise
  raw(ESC, 0x61, 0x01); // centre
  raw(ESC, 0x21, 0x30); // double height + width
  text('CONTROLPARK\n');
  raw(ESC, 0x21, 0x00);
  if (document.demo) text('*** DEMO ***\n');
  text(`${document.lotName}\n`);
  raw(ESC, 0x61, 0x00); // left
  text('--------------------------------\n');
  raw(ESC, 0x21, 0x10); // double height for the plate
  text(`${document.plate}\n`);
  raw(ESC, 0x21, 0x00);
  text(`TYPE   ${document.vehicleType}\n`);
  text(`IN     ${formatTimestamp(document.entryTs)}\n`);
  text(`TICKET ${document.serial}\n`);
  if (document.gateName) text(`GATE   ${document.gateName}\n`);
  if (document.staffName) text(`STAFF  ${document.staffName}\n`);
  text('--------------------------------\n');

  // QR: model 2, size 6, error correction M, then store and print the CP1 payload.
  const payload = Buffer.from(document.qr, 'utf8');
  const length = payload.length + 3;
  raw(GS, 0x28, 0x6b, 0x04, 0x00, 0x31, 0x41, 0x32, 0x00);
  raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x43, 0x06);
  raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x45, 0x31);
  raw(GS, 0x28, 0x6b, length & 0xff, (length >> 8) & 0xff, 0x31, 0x50, 0x30);
  parts.push(payload);
  raw(GS, 0x28, 0x6b, 0x03, 0x00, 0x31, 0x51, 0x30);

  raw(ESC, 0x61, 0x01);
  if (document.footer) text(`\n${document.footer}\n`);
  text('\n\n\n');
  raw(GS, 0x56, 0x42, 0x00); // partial cut
  return Buffer.concat(parts);
}

export interface EscPosTransport {
  send(bytes: Buffer): Promise<void>;
  probe(): Promise<boolean>;
}

/**
 * Production output. If the printer is unreachable the caller receives the failure and falls back to
 * the preview: a jammed printer degrades the booth, it does not stop the gate.
 */
export class EscPosTicketOutput implements TicketOutput {
  readonly name = 'escpos';
  private readonly transport: EscPosTransport;

  constructor(transport: EscPosTransport) {
    this.transport = transport;
  }

  async print(document: TicketDocument): Promise<TicketPrintResult> {
    const started = performance.now();
    const bytes = encodeEscPos(document);
    await this.transport.send(bytes);
    return {
      output: this.name,
      bytes: bytes.length,
      durationMs: performance.now() - started,
      preview: renderTicketText(document),
    };
  }

  async status(): Promise<{ status: 'ok' | 'down'; detail?: string }> {
    return (await this.transport.probe())
      ? { status: 'ok' }
      : { status: 'down', detail: 'printer not reachable' };
  }
}

/**
 * Tries the printer first and falls back to the preview, reporting which one produced the slip.
 * The ticket is identical either way, so a session is never blocked by hardware.
 */
export class FallbackTicketOutput implements TicketOutput {
  readonly name = 'fallback';

  private readonly primary: TicketOutput;
  private readonly secondary: TicketOutput;

  constructor(primary: TicketOutput, secondary: TicketOutput) {
    this.primary = primary;
    this.secondary = secondary;
  }

  async print(document: TicketDocument): Promise<TicketPrintResult> {
    try {
      return await this.primary.print(document);
    } catch (error) {
      const result = await this.secondary.print(document);
      return {
        ...result,
        output: `${this.secondary.name} (fallback: ${(error as Error).message})`,
      };
    }
  }

  async status(): Promise<{ status: 'ok' | 'degraded' | 'down'; detail?: string }> {
    const primary = await this.primary.status();
    if (primary.status === 'ok') return primary;
    return {
      status: 'degraded',
      detail: `${this.primary.name} unavailable, using ${this.secondary.name}`,
    };
  }
}
