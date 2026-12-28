import { ChangeDetectionStrategy, Component, computed, input } from '@angular/core';
import type { ComponentStatus } from '../core/contract';

/**
 * A status indicator that never relies on colour alone: the shape changes too (filled / hollow /
 * crossed). A booth monitor with a shifted colour profile, or an attendant with red-green colour
 * blindness, must still be able to tell OK from DOWN.
 */
@Component({
  selector: 'app-status-dot',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <span
      class="inline-flex items-center justify-center leading-none"
      [class]="colour()"
      [style.font-size.rem]="size()"
      [attr.aria-label]="status()"
      role="img"
      >{{ glyph() }}</span
    >
  `,
})
export class StatusDot {
  readonly status = input.required<ComponentStatus>();
  readonly size = input(1);

  protected readonly glyph = computed(() => {
    switch (this.status()) {
      case 'ok':
        return '●';
      case 'degraded':
        return '◐';
      case 'down':
        return '✕';
      case 'offline':
        return '○';
      default:
        return '?';
    }
  });

  protected readonly colour = computed(() => {
    switch (this.status()) {
      case 'ok':
        return 'text-good-400';
      case 'degraded':
        return 'text-warn-400';
      case 'down':
        return 'text-bad-400';
      default:
        return 'text-ink-400';
    }
  });
}
