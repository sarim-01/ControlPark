import { loadConfig } from '../config.ts';
import { Site } from '../site.ts';

/**
 * Diagnostic: walks the whole local chain and reports the first broken link.
 *   pnpm --filter @controlpark/server site:verify-events
 * Exit code 0 = PASS, 1 = FAIL (so a supervisor cron can alert on it).
 */
const site = new Site(loadConfig());
const report = site.verifyEvents();
const head = report.head;
if (report.ok) {
  console.log(
    `PASS  ${report.checked} events verified (schema, hash, signature, sequence, prevHash)`,
  );
  console.log(`      head: seq=${head.seq} hash=${head.hash.slice(0, 16)}…`);
} else {
  const issue = report.issues[0];
  console.error(`FAIL  ${report.checked} events verified, then the chain breaks`);
  console.error(
    `      first bad event: index=${issue?.index} seq=${issue?.seq ?? '?'} id=${issue?.eventId ?? '?'}`,
  );
  console.error(`      reason: ${issue?.reason}${issue?.detail ? ` (${issue.detail})` : ''}`);
  console.error(`      last trustworthy head: seq=${head.seq} hash=${head.hash.slice(0, 16)}…`);
}
await site.close();
process.exit(report.ok ? 0 : 1);
