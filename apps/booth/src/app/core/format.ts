/**
 * Display formatting. Nothing here decides anything: every amount the booth shows was calculated by
 * the site server under the tariff version the vehicle entered on. The booth's only job is to put a
 * "Rs." in front of it.
 */

/** `Rs. 1,250`. Fees are whole rupees — there is no paisa in a parking tariff. */
export function money(amountPkr: number | null | undefined): string {
  if (amountPkr === null || amountPkr === undefined) return '—';
  const sign = amountPkr < 0 ? '-' : '';
  return `${sign}Rs. ${Math.abs(amountPkr).toLocaleString('en-PK')}`;
}

/** Signed, for a cash variance where the sign is the message: `+Rs. 50`, `-Rs. 250`, `Rs. 0`. */
export function signedMoney(amountPkr: number | null | undefined): string {
  if (amountPkr === null || amountPkr === undefined) return '—';
  if (amountPkr === 0) return 'Rs. 0';
  return `${amountPkr > 0 ? '+' : '-'}Rs. ${Math.abs(amountPkr).toLocaleString('en-PK')}`;
}

/** `2h 17m`, `45m`, `1d 3h`. Short enough to read at a glance from a metre away. */
export function duration(minutes: number | null | undefined): string {
  if (minutes === null || minutes === undefined) return '—';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (hours < 24) return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`;
  const days = Math.floor(hours / 24);
  return `${days}d ${hours % 24}h`;
}

/** Minutes elapsed since `ts`, for a stay that is still running. */
export function minutesSince(ts: number, now: number = Date.now()): number {
  return Math.max(0, Math.floor((now - ts) / 60_000));
}

/** `20:14` — the only part of a timestamp that matters at a barrier. */
export function clockTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const date = new Date(ts);
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `20 Sep 2026, 20:14` for tickets and reports. */
export function dateTime(ts: number | null | undefined): string {
  if (!ts) return '—';
  const date = new Date(ts);
  const month = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ][date.getMonth()];
  return `${date.getDate()} ${month} ${date.getFullYear()}, ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** `98%` from the permille the ANPR worker reports. */
export function confidencePercent(permille: number): number {
  return Math.round(permille / 10);
}

/** `12s ago`, `3m ago` — for "when did the camera see this". */
export function ago(ts: number, now: number = Date.now()): string {
  const seconds = Math.max(0, Math.round((now - ts) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
}

function pad(value: number): string {
  return value.toString().padStart(2, '0');
}
