// The Start Date printed on a management agreement.
//
// Until this module existed there was no such field. Every contract
// said "Start Date: <the day we generated it>", derived inline at
// three separate render sites from `sentAt ?? generatedAt`. That is
// right by accident and only when the client accepts straight away:
// a landlord who asks to start on 19 January, or who signs in
// December for a property we take over in the new year, had no way to
// say so, and an operator had no way to record it. The only lever was
// to delay issuing the agreement until the date they wanted, which
// also delays the signature it is waiting on.
//
// So `startsOn` is now a column, and null means "the day it went
// out" — exactly what every existing row already prints, which is why
// the migration needs no backfill.
//
// Pure, so the rule can be tested without a database and so the admin
// form and the server action cannot disagree about what is allowed.

import type { AgreementStatus } from "@prisma/client";

export type AgreementStartDateSource = {
  startsOn: Date | null;
  sentAt: Date | null;
  generatedAt: Date;
};

// What the contract prints. The fallback chain is the behaviour this
// module replaced, kept intact so an agreement nobody has set a date
// on reads today exactly as it read yesterday.
export function agreementStartDate(input: AgreementStartDateSource): Date {
  return input.startsOn ?? input.sentAt ?? input.generatedAt;
}

export function hasExplicitStartDate(input: AgreementStartDateSource): boolean {
  return input.startsOn !== null;
}

export type StartDateEditCheck =
  | { allowed: true }
  | { allowed: false; reason: string };

// Whether the date is still ours to change.
//
// An accepted agreement is not. The client clicked accept on a page
// that stated a Start Date, and the countersigned PDF in their
// documents says the same thing — editing the column afterwards would
// leave the portal and the executed contract disagreeing about a term
// of a live contract, which is the one outcome worse than not having
// the feature. Reissuing is the honest route and we already have it.
export function canSetStartDate(status: AgreementStatus): StartDateEditCheck {
  if (status === "SIGNED") {
    return {
      allowed: false,
      reason:
        "This agreement has been accepted, and its start date is part of what the client signed. Reissue the agreement to change it — they will need to accept the new one.",
    };
  }
  if (status === "CANCELLED") {
    return {
      allowed: false,
      reason:
        "This agreement was cancelled, so its start date no longer governs anything. Set the date on the agreement that replaced it.",
    };
  }
  return { allowed: true };
}

// How far either side of today a start date can plausibly land.
// A date picker makes an off-by-a-day easy and an off-by-two-centuries
// hard, but the field also accepts typing, and "19/01/0227" is a
// silent disaster on a contract nobody rereads. Anything outside this
// window is a mistake rather than an unusual arrangement.
export const START_DATE_MAX_YEARS_BACK = 2;
export const START_DATE_MAX_YEARS_AHEAD = 2;

export type ParsedStartDate =
  | { ok: true; value: Date }
  | { ok: false; error: string };

// Parses the YYYY-MM-DD an <input type="date"> submits.
//
// Anchored to UTC midnight, matching how Lease.startDate is stored and
// how the contract renderers format it. A date is a calendar fact
// rather than an instant: the landlord means the 19th of January in
// Nairobi, not 21:00 on the 18th somewhere else.
export function parseAgreementStartDate(
  raw: string,
  now: Date = new Date(),
): ParsedStartDate {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return { ok: false, error: "Pick a date." };
  }

  const [, y, m, d] = match;
  const value = new Date(
    Date.UTC(Number(y), Number(m) - 1, Number(d), 0, 0, 0, 0),
  );

  // Date.UTC rolls 31 February forward into March rather than
  // rejecting it, so the only way to catch an impossible date is to
  // check that what came back is what went in.
  if (
    value.getUTCFullYear() !== Number(y) ||
    value.getUTCMonth() !== Number(m) - 1 ||
    value.getUTCDate() !== Number(d)
  ) {
    return { ok: false, error: "That date does not exist." };
  }

  const earliest = new Date(now);
  earliest.setUTCFullYear(
    earliest.getUTCFullYear() - START_DATE_MAX_YEARS_BACK,
  );
  const latest = new Date(now);
  latest.setUTCFullYear(latest.getUTCFullYear() + START_DATE_MAX_YEARS_AHEAD);

  if (value < earliest) {
    return {
      ok: false,
      error: `That is more than ${START_DATE_MAX_YEARS_BACK} years ago. Check the year.`,
    };
  }
  if (value > latest) {
    return {
      ok: false,
      error: `That is more than ${START_DATE_MAX_YEARS_AHEAD} years away. Check the year.`,
    };
  }

  return { ok: true, value };
}

// YYYY-MM-DD for an <input type="date">, read in UTC to match how the
// value was stored. Reading it locally would show the 18th to anyone
// west of Greenwich for a date saved as the 19th.
export function startDateInputValue(date: Date): string {
  return date.toISOString().slice(0, 10);
}
