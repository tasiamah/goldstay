// Turning a parsed Airbnb earnings row into a Booking and its
// Transaction rows.
//
// The sibling of lib/hostaway/ingest.ts, and deliberately shaped like
// it: the same four transactions, the same cleaning rule, the same
// 20% commission on the same base, dated to the same day. A property
// that moves off Hostaway and onto this importer should produce a
// statement that reads identically, because the only thing that
// changed is which door the figures came through.
//
// Three things it does that the Hostaway ingest does not, all of
// them consequences of being a file an operator uploads rather than
// a webhook that fires once:
//
//   It rewrites. The Hostaway ingest emits transactions only on
//   first sight and leaves them alone afterwards, because an upstream
//   edit arriving by webhook is usually noise. Here a re-upload is an
//   operator deliberately saying "these are the right numbers now",
//   so the derived rows are rebuilt from scratch. Everything this
//   importer writes is derived; nothing hand-entered is touched.
//
//   It adopts. The same stay may already exist as an iCal placeholder
//   with no money, or as a Hostaway row with the wrong money. Creating
//   a second booking beside either would double the month. So a
//   matching stay on the same property is taken over — re-keyed to the
//   Airbnb confirmation code and corrected — rather than duplicated.
//
//   It never emails. Every row in an export is a stay the owner was
//   told about long ago, or one that already ended.

import {
  BookingSource,
  BookingStatus,
  type PrismaClient,
  TransactionDirection,
  TransactionType,
} from "@prisma/client";

import { applyStandardCleaning } from "@/lib/bookings/cleaning";
import { SHORT_TERM_COMMISSION_RATE } from "@/lib/commission";
import type { AirbnbReservation } from "./earnings-csv";

// Distinguishes a row this importer owns from a Hostaway reservation
// id or an iCal uid, all three of which live in Booking.externalId
// under source AIRBNB.
export const AIRBNB_CSV_PREFIX = "airbnb:";

export function airbnbExternalId(confirmationCode: string): string {
  return `${AIRBNB_CSV_PREFIX}${confirmationCode}`;
}

export type AirbnbIngestOutcome =
  | { status: "unknown_listing"; listing: string }
  | {
      status: "ingested";
      bookingId: string;
      propertyId: string;
      /** How the booking row was arrived at. Drives the preview wording. */
      action: "created" | "updated" | "adopted";
      /** Zero-value calendar rows removed because this stay replaced them. */
      placeholdersRemoved: number;
    };

export async function ingestAirbnbReservation({
  prisma,
  reservation,
}: {
  prisma: PrismaClient;
  reservation: AirbnbReservation;
}): Promise<AirbnbIngestOutcome> {
  const property = await prisma.property.findUnique({
    where: { airbnbListingName: reservation.listing },
    select: { id: true, cleaningFeePerStay: true, ownCleaner: true },
  });
  if (!property) return { status: "unknown_listing", listing: reservation.listing };

  const externalId = airbnbExternalId(reservation.confirmationCode);
  const status = reservation.cancelled
    ? BookingStatus.CANCELLED
    : BookingStatus.CONFIRMED;

  // Airbnb itemises a cleaning fee on some listings and bakes it into
  // the nightly rate on others. Where it did not charge one, the
  // turnover still happened, so our standard rate stands in — the
  // same call the Hostaway path makes, so the two cannot price a
  // clean differently.
  const cleaning = applyStandardCleaning({
    currency: reservation.currency,
    grossAmount: reservation.grossEarnings,
    cleaningFee: reservation.channelCleaningFee,
    netPayout: reservation.received,
    propertyFee: property.cleaningFeePerStay
      ? Number(property.cleaningFeePerStay)
      : null,
    ownCleaner: property.ownCleaner,
  });

  const financials = {
    guestName: reservation.guestName,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
    nights: reservation.nights,
    grossAmount: reservation.grossEarnings,
    // Host service fee and Kenyan tax withheld at source, together.
    // The statement prints them as one line, "Host service fee & tax
    // withheld at source", because both are taken by Airbnb before
    // the money moves and neither is ours to itemise.
    otaCommission: reservation.airbnbFees,
    cleaningFee: cleaning.cleaningFee,
    netPayout: cleaning.netPayout,
    currency: reservation.currency,
    status,
  };

  const existing = await findExisting({ prisma, propertyId: property.id, externalId, reservation });

  let bookingId: string;
  let action: "created" | "updated" | "adopted";

  if (!existing) {
    const created = await prisma.booking.create({
      data: {
        propertyId: property.id,
        source: BookingSource.AIRBNB,
        externalId,
        ...financials,
      },
      select: { id: true },
    });
    bookingId = created.id;
    action = "created";
  } else {
    await prisma.booking.update({
      where: { id: existing.id },
      data: { source: BookingSource.AIRBNB, externalId, ...financials },
    });
    bookingId = existing.id;
    action = existing.externalId === externalId ? "updated" : "adopted";
  }

  const placeholdersRemoved = await removeSupersededPlaceholders({
    prisma,
    propertyId: property.id,
    keepBookingId: bookingId,
    checkIn: reservation.checkIn,
    checkOut: reservation.checkOut,
  });

  await rewriteTransactions({
    prisma,
    propertyId: property.id,
    bookingId,
    reservation,
    cleaningFee: cleaning.cleaningFee,
    cleaningApplied: cleaning.applied,
    cancelled: reservation.cancelled,
  });

  return {
    status: "ingested",
    bookingId,
    propertyId: property.id,
    action,
    placeholdersRemoved,
  };
}

// Finds the row this reservation should become, in order of how
// certain the match is.
//
// The confirmation code is exact and survives a re-upload. Failing
// that, a stay on the same property with the same check-in is the
// same stay: a property cannot have two guests arriving on one day,
// and check-in is the field both Hostaway and the iCal feed get
// right even when they get the money wrong.
//
// Check-out is deliberately not part of the match. Hostaway recorded
// one November stay as three nights that Airbnb says was one, and
// requiring both dates would have created a duplicate rather than
// correcting it.
async function findExisting({
  prisma,
  propertyId,
  externalId,
  reservation,
}: {
  prisma: PrismaClient;
  propertyId: string;
  externalId: string;
  reservation: AirbnbReservation;
}): Promise<{ id: string; externalId: string | null } | null> {
  const byCode = await prisma.booking.findUnique({
    where: { source_externalId: { source: BookingSource.AIRBNB, externalId } },
    select: { id: true, externalId: true },
  });
  if (byCode) return byCode;

  const sameArrival = await prisma.booking.findMany({
    where: {
      propertyId,
      checkIn: reservation.checkIn,
      // Never adopt a row another Airbnb confirmation code already
      // owns, or two reservations on one day would fight over it.
      NOT: { externalId: { startsWith: AIRBNB_CSV_PREFIX } },
    },
    select: { id: true, externalId: true, grossAmount: true },
    orderBy: { createdAt: "asc" },
  });
  if (sameArrival.length === 0) return null;

  // Prefer a row that already carries money: that is the PMS record
  // for this stay, and correcting it keeps whatever an operator
  // attached to it. A zero-value placeholder is the fallback, and if
  // it is not adopted here it is removed as superseded below.
  const withMoney = sameArrival.find((b) => Number(b.grossAmount) > 0);
  return withMoney ?? sameArrival[0];
}

// Rebuilds the derived transaction rows for a booking.
//
// Only rows this importer could have written are cleared: a
// transaction with no bookingId, or one of a type we never emit, was
// put there by a person and is none of our business. A cancelled
// stay keeps its booking row — the owner may have been told about it
// — but carries no money.
const DERIVED_TYPES = [
  TransactionType.RENT,
  TransactionType.OTA_COMMISSION,
  TransactionType.CLEANING_FEE,
  TransactionType.GOLDSTAY_COMMISSION,
] as const;

async function rewriteTransactions({
  prisma,
  propertyId,
  bookingId,
  reservation,
  cleaningFee,
  cleaningApplied,
  cancelled,
}: {
  prisma: PrismaClient;
  propertyId: string;
  bookingId: string;
  reservation: AirbnbReservation;
  cleaningFee: number;
  cleaningApplied: boolean;
  cancelled: boolean;
}): Promise<void> {
  const rows: Array<{
    type: TransactionType;
    direction: TransactionDirection;
    amount: number;
    description: string;
  }> = [];

  if (!cancelled) {
    if (reservation.grossEarnings > 0) {
      rows.push({
        type: TransactionType.RENT,
        direction: TransactionDirection.INFLOW,
        amount: reservation.grossEarnings,
        description: `Gross from ${reservation.guestName}`,
      });
    }
    if (reservation.airbnbFees > 0) {
      rows.push({
        type: TransactionType.OTA_COMMISSION,
        direction: TransactionDirection.OUTFLOW,
        amount: reservation.airbnbFees,
        description:
          reservation.taxWithheld > 0
            ? `Airbnb host service fee and ${formatAmount(reservation.taxWithheld)} tax withheld at source`
            : "Airbnb host service fee",
      });
    }
    if (cleaningFee > 0) {
      rows.push({
        type: TransactionType.CLEANING_FEE,
        direction: TransactionDirection.OUTFLOW,
        amount: cleaningFee,
        description: cleaningApplied
          ? "Turnover cleaning (standard rate)"
          : "Turnover cleaning",
      });
    }
    const commission =
      Math.round(reservation.grossEarnings * SHORT_TERM_COMMISSION_RATE * 100) / 100;
    if (commission > 0) {
      rows.push({
        type: TransactionType.GOLDSTAY_COMMISSION,
        direction: TransactionDirection.OUTFLOW,
        amount: commission,
        description: `Goldstay commission (${Math.round(SHORT_TERM_COMMISSION_RATE * 100)}%)`,
      });
    }
    // AirCover money for damage. An inflow the owner is owed, but not
    // rental income: it is outside gross, so Goldstay's commission is
    // not taken on it.
    if (reservation.resolutionPayout > 0) {
      rows.push({
        type: TransactionType.RENT,
        direction: TransactionDirection.INFLOW,
        amount: reservation.resolutionPayout,
        description: "Airbnb AirCover reimbursement",
      });
    }
  }

  await prisma.$transaction([
    prisma.transaction.deleteMany({
      where: { bookingId, type: { in: [...DERIVED_TYPES] } },
    }),
    ...rows.map((row) =>
      prisma.transaction.create({
        data: {
          propertyId,
          bookingId,
          // Dated to check-in, matching buildShortTermSummary's rule
          // that a stay's money belongs whole to the month it began
          // in — and, as it happens, matching Airbnb's own payout
          // schedule of check-in plus one day.
          occurredOn: reservation.checkIn,
          type: row.type,
          direction: row.direction,
          amount: row.amount,
          currency: reservation.currency,
          description: row.description,
        },
      }),
    ),
  ]);
}

// Drops calendar-only rows left by an iCal feed for a stay we now
// hold real figures for. Same rule as the Hostaway path: exact dates
// so a neighbour's placeholder is not caught by a shared changeover
// day, and never a row with transactions against it, because that is
// somebody's reconciliation rather than a placeholder.
async function removeSupersededPlaceholders({
  prisma,
  propertyId,
  keepBookingId,
  checkIn,
  checkOut,
}: {
  prisma: PrismaClient;
  propertyId: string;
  keepBookingId: string;
  checkIn: Date;
  checkOut: Date;
}): Promise<number> {
  const placeholders = await prisma.booking.findMany({
    where: {
      propertyId,
      id: { not: keepBookingId },
      checkIn,
      checkOut,
      grossAmount: 0,
      OR: [{ externalId: { startsWith: "ical:" } }, { externalId: null }],
    },
    select: { id: true, _count: { select: { transactions: true } } },
  });

  const deletable = placeholders
    .filter((p) => p._count.transactions === 0)
    .map((p) => p.id);
  if (deletable.length === 0) return 0;

  await prisma.booking.deleteMany({ where: { id: { in: deletable } } });
  return deletable.length;
}

function formatAmount(n: number): string {
  return n.toFixed(2);
}
