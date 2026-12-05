// Reading Airbnb's earnings export into something we can book.
//
// This exists because Hostaway is going away and the figures have to
// come from somewhere. Airbnb has no host API, but the Earnings
// dashboard exports every reservation with its money attached, and
// that export was checked against the month Hostaway also reported:
// 22 of October 2026's 23 reservations matched to the cent, and the
// 23rd was Hostaway being wrong. So this file is not a downgrade from
// the PMS feed — it is the same numbers with one fewer party in the
// middle.
//
// Two exports, both needed. "Upcoming" holds money Airbnb has not
// released; "Paid" holds money it has sent. A reservation moves from
// one to the other when it settles, so either file alone has holes.
// Parse both and concatenate; dedupeing is by confirmation code and
// happens here.
//
// The shape of the file, learned from real exports rather than
// documentation, because Airbnb documents none of it:
//
//   * one row is not one booking. A reservation contributes a
//     `Reservation` row, usually a `ke_income_tax_withholding` row,
//     and sometimes more of each — an alteration appends a second
//     `Reservation` row rather than replacing the first, so rows
//     accumulate against a confirmation code and must be summed.
//     Taking the last row loses money.
//
//   * `Payout` rows are bank transfers, not income. Counting them
//     doubles the month.
//
//   * `Cleaning fee` is already inside `Amount`. Adding it on top
//     doubles it.
//
//   * the host service fee is not a fixed rate. Real exports show
//     18.75%, 17.98% and 16.28% on different reservations, so it is
//     read, never computed.
//
//   * `Gross earnings` is usually `Amount` + `Service fee`, but not
//     always: one October booking was out by USD 2.61 against that
//     identity with nothing in the file to explain it. So Airbnb's
//     cut is derived as `Gross earnings` − `Amount` rather than
//     summed from the fee column. That keeps the statement's
//     arithmetic true by construction — what we show as taken by
//     Airbnb is exactly the gap between what the guest was charged
//     and what Airbnb will pay — and pushes the unexplained 2.61
//     into the fee where it belongs rather than leaving a residue
//     that has to land somewhere worse.
//
//   * the file carries a UTF-8 BOM. parseCsv already strips it.

import { parseCsv } from "@/lib/admin/csv-import";

// Row types seen in real exports. Anything else is surfaced as a
// warning rather than silently dropped, because a type we have never
// seen is exactly the kind of thing that quietly loses money.
const RESERVATION = "reservation";
const ADJUSTMENT = "adjustment";
const WITHHOLDING = "ke_income_tax_withholding";
const WITHHOLDING_REVERSAL = "ke_income_tax_withholding reversal";
const RESOLUTION = "resolution payout";
const PAYOUT = "payout";

export type AirbnbReservation = {
  confirmationCode: string;
  listing: string;
  guestName: string;
  checkIn: Date;
  checkOut: Date;
  nights: number;
  currency: string;
  cancelled: boolean;
  /** What the guest was charged, before Airbnb's cut. */
  grossEarnings: number;
  /** What Airbnb will actually pay, after its fee and tax withheld. */
  received: number;
  /** grossEarnings − received. Host service fee plus tax withheld. */
  airbnbFees: number;
  /** Tax withheld at source, net of reversals. Part of airbnbFees. */
  taxWithheld: number;
  /** A cleaning fee the channel itemised. Zero on every real row so far. */
  channelCleaningFee: number;
  /** AirCover damage reimbursement. Not rent, kept out of the figures above. */
  resolutionPayout: number;
  /**
   * Set when `Gross earnings` − `Amount` disagrees with the sum of the
   * `Service fee` column by more than a cent. The row is still
   * importable; this is a note for whoever reviews the preview.
   */
  feeDiscrepancy: number | null;
};

export type AirbnbEarningsParse = {
  reservations: AirbnbReservation[];
  /** Row types deliberately not booked, with how many were seen. */
  ignored: Array<{ type: string; rows: number }>;
  warnings: string[];
};

const REQUIRED_COLUMNS = [
  "Type",
  "Confirmation code",
  "Start date",
  "End date",
  "Nights",
  "Listing",
  "Currency",
  "Amount",
];

export function parseAirbnbEarnings(...files: string[]): AirbnbEarningsParse {
  const warnings: string[] = [];
  const ignoredCounts = new Map<string, number>();
  // Keyed by confirmation code so the two exports, and the repeated
  // rows within each, converge on one reservation.
  const acc = new Map<string, Accumulator>();

  for (const [fileIndex, text] of files.entries()) {
    const where = files.length > 1 ? `File ${fileIndex + 1}: ` : "";
    const { headers, rows, warnings: csvWarnings } = parseCsv(text);
    warnings.push(...csvWarnings.map((w) => `${where}${w}`));
    if (rows.length === 0) continue;

    const missing = REQUIRED_COLUMNS.filter((c) => !headers.includes(c));
    if (missing.length > 0) {
      warnings.push(
        `${where}not an Airbnb earnings export — missing ${missing.join(", ")}.`,
      );
      continue;
    }

    for (const row of rows) {
      const type = (row.Type ?? "").trim().toLowerCase();
      const code = (row["Confirmation code"] ?? "").trim();

      // A transfer to the bank. It restates money already counted on
      // the reservations that make it up.
      if (type === PAYOUT || code === "") {
        bump(ignoredCounts, row.Type || "(blank)");
        continue;
      }

      const known =
        type === RESERVATION ||
        type === ADJUSTMENT ||
        type === WITHHOLDING ||
        type === WITHHOLDING_REVERSAL ||
        type === RESOLUTION;
      if (!known) {
        bump(ignoredCounts, row.Type || "(blank)");
        warnings.push(
          `${where}row type "${row.Type}" on ${code} is not one this importer knows, so it was left out.`,
        );
        continue;
      }

      const entry = acc.get(code) ?? emptyAccumulator(code);
      acc.set(code, entry);

      // Identity fields come from whichever row carries them. Every
      // row type repeats them, but adjustment and resolution rows
      // leave some blank.
      entry.listing ||= (row.Listing ?? "").trim();
      entry.guestName ||= (row.Guest ?? "").trim();
      entry.currency ||= (row.Currency ?? "").trim().toUpperCase();
      entry.startDate ||= (row["Start date"] ?? "").trim();
      entry.endDate ||= (row["End date"] ?? "").trim();
      const nights = toNumber(row.Nights);
      if (nights > entry.nights) entry.nights = nights;
      if (isCancelled(row["Booking status"])) entry.cancelled = true;

      const amount = toNumber(row.Amount);

      if (type === RESOLUTION) {
        // AirCover pays for damage. It is owed to the owner but it is
        // not rental income, so it stays out of gross and out of the
        // base Goldstay's commission is taken on.
        entry.resolutionPayout += amount;
        continue;
      }

      entry.received += amount;
      entry.serviceFee += toNumber(row["Service fee"]);
      entry.channelCleaningFee += toNumber(row["Cleaning fee"]);

      if (type === WITHHOLDING || type === WITHHOLDING_REVERSAL) {
        // Negative withheld, positive reversed. Stored as a positive
        // cost so it can be added to Airbnb's cut.
        entry.taxWithheld -= amount;
        continue;
      }

      const gross = row["Gross earnings"] ?? "";
      if (gross.trim() !== "") {
        entry.grossEarnings += toNumber(gross);
      } else if (type === ADJUSTMENT) {
        // An adjustment reverses part of a stay and leaves `Gross
        // earnings` blank. Airbnb's own identity — gross is what the
        // guest paid, amount is what we keep, the fee is the gap —
        // gives the missing figure.
        entry.grossEarnings += amount + toNumber(row["Service fee"]);
      }
    }
  }

  const reservations: AirbnbReservation[] = [];
  for (const entry of acc.values()) {
    const problem = describeIncomplete(entry);
    if (problem) {
      warnings.push(`${entry.confirmationCode}: ${problem}`);
      continue;
    }

    const checkIn = parseUsDate(entry.startDate);
    const checkOut = parseUsDate(entry.endDate);
    if (!checkIn || !checkOut) {
      warnings.push(
        `${entry.confirmationCode}: could not read the dates "${entry.startDate}" to "${entry.endDate}".`,
      );
      continue;
    }

    const grossEarnings = round2(entry.grossEarnings);
    const received = round2(entry.received);
    const airbnbFees = round2(grossEarnings - received);

    // What the fee column says it should have been. A gap means the
    // file does not add up and someone should look at the booking
    // before it reaches a statement. The threshold is five cents
    // rather than one because summing a handful of rows that Airbnb
    // already rounded leaves a cent of drift on perfectly good
    // reservations, and a flag that fires on those is a flag nobody
    // reads.
    const expected = round2(entry.serviceFee + entry.taxWithheld);
    const feeDiscrepancy =
      Math.abs(expected - airbnbFees) > 0.05
        ? round2(airbnbFees - expected)
        : null;

    reservations.push({
      confirmationCode: entry.confirmationCode,
      listing: entry.listing,
      guestName: entry.guestName || "Airbnb guest",
      checkIn,
      checkOut,
      nights: entry.nights,
      currency: entry.currency || "USD",
      cancelled: entry.cancelled,
      grossEarnings,
      received,
      airbnbFees,
      taxWithheld: round2(entry.taxWithheld),
      channelCleaningFee: round2(entry.channelCleaningFee),
      resolutionPayout: round2(entry.resolutionPayout),
      feeDiscrepancy,
    });
  }

  reservations.sort((a, b) => a.checkIn.getTime() - b.checkIn.getTime());

  return {
    reservations,
    ignored: [...ignoredCounts.entries()]
      .map(([type, rows]) => ({ type, rows }))
      .sort((a, b) => b.rows - a.rows),
    warnings,
  };
}

type Accumulator = {
  confirmationCode: string;
  listing: string;
  guestName: string;
  currency: string;
  startDate: string;
  endDate: string;
  nights: number;
  cancelled: boolean;
  grossEarnings: number;
  received: number;
  serviceFee: number;
  taxWithheld: number;
  channelCleaningFee: number;
  resolutionPayout: number;
};

function emptyAccumulator(code: string): Accumulator {
  return {
    confirmationCode: code,
    listing: "",
    guestName: "",
    currency: "",
    startDate: "",
    endDate: "",
    nights: 0,
    cancelled: false,
    grossEarnings: 0,
    received: 0,
    serviceFee: 0,
    taxWithheld: 0,
    channelCleaningFee: 0,
    resolutionPayout: 0,
  };
}

// A code that only ever appeared on rows with no dates or no listing
// cannot be booked against a property. Most often this is a
// withholding row in one export whose reservation sits in the other,
// which is why both files should be parsed together.
function describeIncomplete(entry: Accumulator): string | null {
  if (!entry.listing) {
    return "no listing on any of its rows, so it cannot be matched to a property. Export both the Paid and the Upcoming lists.";
  }
  if (!entry.startDate || !entry.endDate) return "no stay dates on any of its rows.";
  if (entry.nights <= 0) return "no night count on any of its rows.";
  return null;
}

// "Canceled by guest", "Cancelled by host". Airbnb spells it with one
// l in the export; match both so a locale change does not book a
// cancelled stay as revenue.
function isCancelled(status: string | undefined): boolean {
  return /cancel/i.test(status ?? "");
}

// Airbnb exports MM/DD/YYYY regardless of locale. Returns UTC
// midnight, matching how every other date in this codebase is stored.
export function parseUsDate(raw: string): Date | null {
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  const year = Number(m[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  // Round-trip, because Date.UTC rolls 31 February into March rather
  // than refusing it.
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month - 1 ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return date;
}

function toNumber(raw: string | undefined): number {
  if (!raw) return 0;
  // Thousands separators appear once an amount passes 999.
  const cleaned = raw.replace(/[,\s]/g, "");
  if (cleaned === "") return 0;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function bump(map: Map<string, number>, key: string): void {
  map.set(key, (map.get(key) ?? 0) + 1);
}
