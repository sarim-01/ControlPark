import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  encodeEscPos,
  EscPosTicketOutput,
  FallbackTicketOutput,
  PreviewTicketOutput,
  buildTicketDocument,
} from '../src/tickets/output.ts';
import { TcpEscPosTransport } from '../src/tickets/tcp.ts';

/**
 * These tests exercise the TCP transport, not a printer. No thermal printer exists in this project,
 * so what is proved here is that the right bytes reach a listening socket, that an absent printer is
 * reported as down instead of crashing the gate, and that a silent socket times out. Whether a real
 * Epson-compatible printer renders the QR is unverified and stays unverified until hardware exists.
 */
let listener: Server | undefined;

afterEach(async () => {
  if (listener) await new Promise<void>((resolve) => listener!.close(() => resolve()));
  listener = undefined;
});

/** A socket that accepts a connection and collects everything written to it. */
function fakePrinter(): Promise<{ port: number; received: Promise<Buffer> }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let settle: (value: Buffer) => void = () => {};
    const received = new Promise<Buffer>((done) => (settle = done));
    listener = createServer((socket) => {
      socket.on('data', (chunk) => chunks.push(chunk));
      socket.on('end', () => settle(Buffer.concat(chunks)));
      socket.on('close', () => settle(Buffer.concat(chunks)));
    });
    listener.listen(0, '127.0.0.1', () => {
      const address = listener!.address();
      resolve({ port: typeof address === 'object' && address ? address.port : 0, received });
    });
  });
}

const ticket = () =>
  buildTicketDocument({
    lotName: 'Test Lot',
    lotId: '01920000-0000-7000-8000-00000000c001',
    sessionId: '01920000-0000-7000-8000-00000000c009',
    plate: 'MNA-1234',
    vehicleType: 'car',
    entryTs: 1_758_000_000_000,
    qr: 'CP1.AAAA.BBBB.MNA-1234.C.abc.DDDD.sig',
    demo: true,
    staffName: 'Attendant',
  });

describe('ESC/POS over TCP', () => {
  it('sends the exact byte stream the encoder produced', async () => {
    const { port, received } = await fakePrinter();
    const transport = new TcpEscPosTransport({ host: '127.0.0.1', port });
    const document = ticket();
    const printed = await new EscPosTicketOutput(transport).print(document);

    const bytes = await received;
    expect(bytes.equals(encodeEscPos(document))).toBe(true);
    expect(printed.output).toBe('escpos');
    expect(printed.bytes).toBe(bytes.length);
    // The QR payload travels verbatim: the slip carries the server's signature, nothing re-encoded.
    expect(bytes.includes(Buffer.from(document.qr, 'utf8'))).toBe(true);
    // ESC @ initialises and GS V performs the partial cut.
    expect(bytes.subarray(0, 2).equals(Buffer.from([0x1b, 0x40]))).toBe(true);
    expect(bytes.subarray(-4).equals(Buffer.from([0x1d, 0x56, 0x42, 0x00]))).toBe(true);
  });

  it('reports a printer that is not there as down', async () => {
    // Port 1 on loopback: nothing listens, and the connection is refused immediately.
    const transport = new TcpEscPosTransport({ host: '127.0.0.1', port: 1, timeoutMs: 500 });
    expect(await transport.probe()).toBe(false);
    const output = new EscPosTicketOutput(transport);
    expect(await output.status()).toEqual({ status: 'down', detail: 'printer not reachable' });
    await expect(output.print(ticket())).rejects.toThrow();
  });

  it('keeps printing tickets when the printer is unreachable', async () => {
    const transport = new TcpEscPosTransport({ host: '127.0.0.1', port: 1, timeoutMs: 500 });
    const output = new FallbackTicketOutput(
      new EscPosTicketOutput(transport),
      new PreviewTicketOutput(),
    );
    const status = await output.status();
    expect(status.status).toBe('degraded'); // degraded, never down: the gate still works

    const printed = await output.print(ticket());
    expect(printed.output).toContain('preview');
    expect(printed.preview).toContain('MNA-1234');
    expect(printed.preview).toContain('CP1.'); // the same signed payload the printer would have got
  });

  it('gives up quickly on a printer that never answers', async () => {
    // 192.0.2.1 is TEST-NET-1 (RFC 5737): reserved for documentation and routed nowhere, so the
    // connection hangs exactly like a printer that has been unplugged from the switch rather than
    // powered off. The gate cannot wait for TCP's own retry schedule (over a minute), so the
    // inactivity timeout must fire first. A host with no route at all fails even faster, which is
    // also fine — the property under test is "never blocks the gate", not the specific errno.
    const transport = new TcpEscPosTransport({ host: '192.0.2.1', port: 9100, timeoutMs: 400 });
    const started = performance.now();
    await expect(transport.send(Buffer.from('test'))).rejects.toThrow();
    const elapsed = performance.now() - started;
    expect(elapsed).toBeLessThan(5_000);
    expect(await transport.probe()).toBe(false);
  });
});
