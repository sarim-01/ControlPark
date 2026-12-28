import { describe, expect, it } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { PlateField } from './plate-field';

/**
 * The plate field is where the booth and the server have to agree about what a driver's plate *is*.
 * It uses the shared Pakistani parser for exactly that reason, and these tests pin the two
 * behaviours that are easy to get wrong: it must advise without vetoing, and it must not touch a
 * scanned ticket.
 */
function field(initial = '') {
  const fixture = TestBed.createComponent(PlateField);
  fixture.componentRef.setInput('value', initial);
  return fixture;
}

describe('PlateField', () => {
  it('normalises what an attendant types the way the server will store it', async () => {
    const fixture = field('mna 1234');
    await fixture.whenStable();
    expect(fixture.componentInstance.normalized()).toBe('MNA-1234');
  });

  it('handles the messy readings Pakistani plates actually produce', async () => {
    const cases: [string, string | null][] = [
      ['LEA-1234', 'LEA-1234'],
      ['MNA 06 1234', 'MNA-1234'], // the registration year is not part of the matching key
      ['ict ab 123', 'AB-123'],
      ['', null],
    ];
    for (const [typed, expected] of cases) {
      const fixture = field(typed);
      await fixture.whenStable();
      expect(fixture.componentInstance.normalized(), typed).toBe(expected);
    }
  });

  it('does not veto a plate it cannot parse', async () => {
    // Pakistan has no single plate standard. A field that refused an unfamiliar format would stop
    // the gate; it may warn, but the attendant decides and the server rules.
    const fixture = field('SOMETHING-ODD-99');
    await fixture.whenStable();
    expect(fixture.componentInstance.normalized()).toBeNull();
    expect(fixture.componentInstance.value()).toBe('SOMETHING-ODD-99');
  });

  it('leaves a scanned ticket exactly as the scanner typed it', async () => {
    // A CP1 payload is base64url and case-sensitive: upper-casing it would break the signature it
    // carries, and the exit lookup would reject a perfectly good ticket as malformed.
    const code =
      'CP1.AZIAAAAACACAAAAAAADQAQ.AAC_7AKJDGCHH5UNNHXX7A.MNA-4321.C.MUA3WSCP.AZIAAAAACACAAAAAAADQAG.sig';
    const fixture = field('');
    fixture.componentRef.setInput('acceptTicket', true);
    await fixture.whenStable();

    fixture.componentInstance.value.set(code);
    await fixture.whenStable();
    expect(fixture.componentInstance.value()).toBe(code);
    expect(fixture.componentInstance.normalized()).toBeNull(); // it is a ticket, not a plate
  });
});
