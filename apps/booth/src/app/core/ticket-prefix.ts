/**
 * The wire prefix of a signed ControlPark ticket, mirrored from @controlpark/shared's ticket codec.
 *
 * It is four characters, and it is copied rather than imported because importing it would pull the
 * shared barrel — zod, the Ed25519 implementation, the whole signing path — into the browser bundle
 * for the sake of a constant. The booth has no business shipping signing code.
 *
 * `packages/shared/test/ticket.test.ts` is the guard: the codec's own tests fail if this ever
 * changes, and the booth's E2E scans a real server-issued ticket, so a drift here cannot pass.
 */
export const TICKET_PREFIX = 'CP1';
