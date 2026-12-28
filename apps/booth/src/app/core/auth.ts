import { Injectable, computed, inject, signal } from '@angular/core';
import { Router } from '@angular/router';
import type { StaffRole } from '@controlpark/shared';
import type { ApiError } from './api-error';
import { BoothApi } from './api';
import type { LoginResponse } from './contract';

const STORAGE_KEY = 'controlpark.booth.session';

export type AuthState = 'signed-out' | 'signed-in' | 'expired';

/**
 * Who is operating this booth.
 *
 * The role kept here decides only what the interface *offers*. Every refusal that matters is made
 * by the site server, which re-checks the role on each command — an attendant who reaches a void
 * endpoint by any means still gets a 403. The booth hides the button to keep the screen honest,
 * not to keep the system safe.
 *
 * The token lives in `sessionStorage`: it survives the accidental refresh that would otherwise
 * strand an attendant mid-shift, and dies when the tab closes. It is an opaque random value with a
 * 12-hour server-side expiry that logout revokes; the browser never holds anything that could sign
 * a ticket, and no PIN is ever stored.
 */
@Injectable({ providedIn: 'root' })
export class AuthService {
  private readonly api = inject(BoothApi);
  private readonly router = inject(Router);

  private readonly session = signal<LoginResponse | null>(restore());

  readonly state = computed<AuthState>(() => (this.session() ? 'signed-in' : 'signed-out'));
  readonly operator = computed(() => this.session()?.name ?? null);
  readonly role = computed<StaffRole | null>(() => this.session()?.role ?? null);
  readonly staffId = computed(() => this.session()?.staffId ?? null);
  readonly signedIn = computed(() => this.session() !== null);
  /** For the live socket's handshake. Nothing else should need it: the API client holds its own. */
  readonly token = computed(() => this.session()?.token ?? null);

  /** Roles that may void or publish a tariff. The server enforces the same list. */
  readonly isSupervisor = computed(() => {
    const role = this.role();
    return role === 'supervisor' || role === 'owner' || role === 'admin';
  });

  constructor() {
    this.api.setToken(this.session()?.token ?? null);
  }

  async signIn(pin: string): Promise<LoginResponse> {
    const response = await this.api.login(pin);
    this.session.set(response);
    this.api.setToken(response.token);
    persist(response);
    return response;
  }

  async signOut(): Promise<void> {
    // Revoke server-side first, but never strand the operator on this screen if the server is
    // unreachable: locally forgetting the token still ends the session on this device.
    try {
      if (this.session()) await this.api.logout();
    } catch {
      /* expected when the site server is down */
    }
    this.clear();
    await this.router.navigate(['/login']);
  }

  /**
   * Called when a command comes back unauthenticated: the 12-hour token has expired, or the server
   * restarted and forgot it. The operator is sent back to the PIN pad rather than left pressing
   * buttons that silently do nothing.
   */
  async handleAuthFailure(error: ApiError): Promise<void> {
    if (error.kind !== 'unauthenticated') return;
    this.clear();
    await this.router.navigate(['/login'], { queryParams: { expired: 1 } });
  }

  private clear(): void {
    this.session.set(null);
    this.api.setToken(null);
    try {
      sessionStorage.removeItem(STORAGE_KEY);
    } catch {
      /* private mode */
    }
  }
}

function restore(): LoginResponse | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LoginResponse;
    // A token past its stated expiry is not worth a round trip.
    if (!parsed.token || parsed.expiresAt < Date.now()) return null;
    return parsed;
  } catch {
    return null;
  }
}

function persist(session: LoginResponse): void {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session));
  } catch {
    /* private mode: the session simply does not survive a refresh */
  }
}
