import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import qrcode from 'qrcode-generator';

/**
 * Renders a QR for a payload the *server* produced.
 *
 * This component encodes; it never authors. The string it draws is the CP1 ticket the site server
 * signed with the device's Ed25519 key, byte for byte — the same string the thermal printer would
 * receive. The browser holds no signing key and could not produce a valid ticket if it tried.
 *
 * Drawn as an SVG path rather than a canvas so it stays crisp when an attendant holds a phone
 * camera close to the monitor, which is exactly how the digital ticket gets scanned in a demo.
 */
@Component({
  selector: 'app-qr-code',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <svg
      [attr.viewBox]="viewBox()"
      [style.width.px]="size()"
      [style.height.px]="size()"
      shape-rendering="crispEdges"
      role="img"
      [attr.aria-label]="label()"
      class="bg-white"
    >
      <path [attr.d]="path()" fill="#000" />
    </svg>
  `,
})
export class QrCode {
  readonly value = input.required<string>();
  readonly size = input(200);
  readonly label = input('Parking ticket QR code');

  /** Error correction M, matching the level the ESC/POS encoder asks the printer for. */
  private readonly model = computed(() => {
    const qr = qrcode(0, 'M'); // type 0 = smallest that fits
    qr.addData(this.value());
    qr.make();
    return qr;
  });

  protected readonly viewBox = computed(() => {
    const count = this.model().getModuleCount();
    return `0 0 ${count + 2} ${count + 2}`; // one module of quiet zone each side
  });

  protected readonly path = computed(() => {
    const qr = this.model();
    const count = qr.getModuleCount();
    let d = '';
    for (let row = 0; row < count; row++) {
      for (let column = 0; column < count; column++) {
        if (qr.isDark(row, column)) d += `M${column + 1} ${row + 1}h1v1h-1z`;
      }
    }
    return d;
  });
}
