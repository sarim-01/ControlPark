import { Injectable, signal } from '@angular/core';
import type { PaymentMethod, StaffRole } from '@controlpark/shared';
import { ApiError } from './api-error';
import type {
  CloseExitRequest,
  CloseExitResponse,
  ConfirmEntryRequest,
  ConfirmEntryResponse,
  CurrentShiftResponse,
  ExitLookupResponse,
  HealthResponse,
  LoginResponse,
  LostTicketResponse,
  PaymentResponse,
  PendingResponse,
  PlateCorrectionResponse,
  PrintResult,
  SessionDetailResponse,
  SessionRow,
  ShiftResponse,
  SiteInfo,
  TicketResponse,
  VoidResponse,
} from './contract';

/**
 * The single place the booth talks to the site server.
 *
 * All URLs are relative. That is a security property, not a convenience: the booth cannot be
 * pointed at another host by a query string or a stored setting, because it has no notion of a host
 * at all. In the kiosk the site server serves this app and its own API from one origin; in
 * development `ng serve` proxies to the same server. Either way the browser only ever talks to the
 * machine it loaded the page from, and there is no CORS surface to misconfigure.
 */
@Injectable({ providedIn: 'root' })
export class BoothApi {
  /**
   * Whether the last call reached the site server at all. This is *not* internet connectivity: a
   * plaza with a cut fibre has a perfectly healthy site server, and parking must carry on.
   */
  readonly reachable = signal(true);

  private token: string | null = null;

  setToken(token: string | null): void {
    this.token = token;
  }

  // ---- session -------------------------------------------------------------------------------

  login(pin: string): Promise<LoginResponse> {
    return this.send<LoginResponse>('POST', '/auth/login', { body: { pin } });
  }

  logout(): Promise<{ ok: boolean }> {
    return this.send<{ ok: boolean }>('POST', '/auth/logout', {});
  }

  // ---- site and health ------------------------------------------------------------------------

  site(): Promise<SiteInfo> {
    return this.send<SiteInfo>('GET', '/site', {});
  }

  health(): Promise<HealthResponse> {
    return this.send<HealthResponse>('GET', '/health', {});
  }

  // ---- entry ---------------------------------------------------------------------------------

  pending(direction: 'in' | 'out' = 'in'): Promise<PendingResponse> {
    return this.send<PendingResponse>('GET', `/entry/pending?direction=${direction}`, {});
  }

  dismissPending(sightingId: string): Promise<{ ok: boolean }> {
    return this.send<{ ok: boolean }>('POST', `/entry/${sightingId}/dismiss`, {});
  }

  confirmEntry(
    request: ConfirmEntryRequest,
    idempotencyKey: string,
  ): Promise<ConfirmEntryResponse> {
    return this.send<ConfirmEntryResponse>('POST', '/entry/confirm', {
      body: request,
      idempotencyKey,
    });
  }

  correctPlate(
    request: { toPlate: string; sightingId?: string; sessionId?: string },
    idempotencyKey: string,
  ): Promise<PlateCorrectionResponse> {
    return this.send<PlateCorrectionResponse>('POST', '/plates/correct', {
      body: request,
      idempotencyKey,
    });
  }

  // ---- exit ----------------------------------------------------------------------------------

  lookupByPlate(plate: string): Promise<ExitLookupResponse> {
    return this.send<ExitLookupResponse>(
      'GET',
      `/exit/lookup?plate=${encodeURIComponent(plate)}`,
      {},
    );
  }

  lookupByTicket(code: string): Promise<ExitLookupResponse> {
    return this.send<ExitLookupResponse>(
      'GET',
      `/exit/lookup?ticket=${encodeURIComponent(code)}`,
      {},
    );
  }

  session(sessionId: string): Promise<SessionDetailResponse> {
    return this.send<SessionDetailResponse>('GET', `/sessions/${sessionId}`, {});
  }

  openSessions(): Promise<{ sessions: SessionRow[] }> {
    return this.send<{ sessions: SessionRow[] }>('GET', '/sessions?status=open', {});
  }

  recordPayment(
    request: { sessionId: string; amountPkr: number; method: PaymentMethod; reference?: string },
    idempotencyKey: string,
  ): Promise<PaymentResponse> {
    return this.send<PaymentResponse>('POST', '/payments', {
      body: request,
      idempotencyKey,
    });
  }

  closeExit(request: CloseExitRequest, idempotencyKey: string): Promise<CloseExitResponse> {
    return this.send<CloseExitResponse>('POST', '/exit/close', { body: request, idempotencyKey });
  }

  resolveLostTicket(
    sessionId: string,
    body: { cnicLast4?: string; phone?: string; note?: string },
    idempotencyKey: string,
  ): Promise<LostTicketResponse> {
    return this.send<LostTicketResponse>('POST', `/sessions/${sessionId}/lost-ticket`, {
      body,
      idempotencyKey,
    });
  }

  voidSession(sessionId: string, reason: string, idempotencyKey: string): Promise<VoidResponse> {
    return this.send<VoidResponse>('POST', `/sessions/${sessionId}/void`, {
      body: { reason },
      idempotencyKey,
    });
  }

  // ---- tickets -------------------------------------------------------------------------------

  ticket(sessionId: string): Promise<TicketResponse> {
    return this.send<TicketResponse>('GET', `/tickets/${sessionId}`, {});
  }

  reprint(sessionId: string): Promise<PrintResult> {
    return this.send<PrintResult>('POST', `/tickets/${sessionId}/reprint`, {});
  }

  // ---- shifts --------------------------------------------------------------------------------

  currentShift(): Promise<CurrentShiftResponse> {
    return this.send<CurrentShiftResponse>('GET', '/shifts/current', {});
  }

  openShift(openingFloatPkr: number, gateId: string | null, key: string): Promise<ShiftResponse> {
    return this.send<ShiftResponse>('POST', '/shifts/open', {
      body: { openingFloatPkr, ...(gateId ? { gateId } : {}) },
      idempotencyKey: key,
    });
  }

  closeShift(shiftId: string, countedCashPkr: number, key: string): Promise<ShiftResponse> {
    return this.send<ShiftResponse>('POST', `/shifts/${shiftId}/close`, {
      body: { countedCashPkr },
      idempotencyKey: key,
    });
  }

  // ---- transport -----------------------------------------------------------------------------

  private async send<T>(
    method: string,
    path: string,
    options: { body?: unknown; idempotencyKey?: string },
  ): Promise<T> {
    const headers: Record<string, string> = {};
    if (this.token) headers['authorization'] = `Bearer ${this.token}`;
    if (options.body !== undefined) headers['content-type'] = 'application/json';
    // The same key on a retry is what makes a timed-out CONFIRM safe to press again: the server
    // returns the session it already opened instead of opening a second one.
    if (options.idempotencyKey) headers['idempotency-key'] = options.idempotencyKey;

    let response: Response;
    try {
      response = await fetch(path, {
        method,
        headers,
        ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      });
    } catch (cause) {
      // fetch only rejects when the request never got an answer: the server is down, the cable is
      // out, the process is restarting. The command may or may not have been committed, which is
      // precisely why every command carries an idempotency key.
      this.reachable.set(false);
      throw ApiError.offline((cause as Error).message || 'site server unreachable');
    }
    this.reachable.set(true);

    const text = await response.text();
    const payload: unknown = text ? safeJson(text) : null;
    if (!response.ok) throw ApiError.fromResponse(response.status, payload);
    return payload as T;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return { error: { code: 'bad_response', message: text.slice(0, 200) } };
  }
}

export type { StaffRole };
