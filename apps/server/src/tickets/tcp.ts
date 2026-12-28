import { createConnection, type Socket } from 'node:net';
import type { EscPosTransport } from './output.ts';

/**
 * Raw-TCP transport for an 80 mm network thermal printer (ESC/POS on port 9100).
 *
 * "Port 9100" is not a protocol: the printer accepts a byte stream, prints it and says nothing.
 * There is no acknowledgement and no status channel, so `send` can only report that the bytes were
 * written and the socket closed cleanly. A printer that is out of paper accepts the bytes happily.
 * That is the honest limit of this transport, and it is why the booth treats a print as best-effort
 * and always keeps the digital ticket.
 *
 * NOT VALIDATED AGAINST HARDWARE. No thermal printer exists in this project yet. What is tested is
 * the transport: a TCP listener receives the exact ESC/POS byte stream, a closed port reports the
 * printer as down, and a hung connection times out instead of blocking the gate.
 */
export interface TcpPrinterOptions {
  host: string;
  port?: number;
  /** Connect + write budget. A gate cannot wait: past this, fall back to the preview. */
  timeoutMs?: number;
}

export class TcpEscPosTransport implements EscPosTransport {
  readonly host: string;
  readonly port: number;
  private readonly timeoutMs: number;

  constructor(options: TcpPrinterOptions) {
    this.host = options.host;
    this.port = options.port ?? 9100;
    this.timeoutMs = options.timeoutMs ?? 2500;
  }

  get target(): string {
    return `${this.host}:${this.port}`;
  }

  async send(bytes: Buffer): Promise<void> {
    await this.withSocket((socket) => {
      return new Promise<void>((resolve, reject) => {
        socket.write(bytes, (error) => {
          if (error) reject(error);
          // end() flushes; 'close' resolves so a half-written slip is not reported as printed.
          else socket.end(() => resolve());
        });
      });
    });
  }

  /** Is anything listening? A TCP connect is all the printer offers. */
  async probe(): Promise<boolean> {
    try {
      await this.withSocket(async () => undefined);
      return true;
    } catch {
      return false;
    }
  }

  private withSocket<T>(use: (socket: Socket) => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const socket = createConnection({ host: this.host, port: this.port });
      let settled = false;
      const finish = (error?: Error, value?: T): void => {
        if (settled) return;
        settled = true;
        socket.destroy();
        if (error) reject(error);
        else resolve(value as T);
      };
      socket.setTimeout(this.timeoutMs, () =>
        finish(new Error(`printer ${this.target} timed out after ${this.timeoutMs} ms`)),
      );
      socket.on('error', (error) => finish(error));
      socket.on('connect', () => {
        void use(socket).then(
          (value) => finish(undefined, value),
          (error: Error) => finish(error),
        );
      });
    });
  }
}
