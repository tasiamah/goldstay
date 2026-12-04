// Whether a property can be deleted outright, rather than archived.
//
// Archiving is the normal way a property leaves the portfolio, and it
// is right for a property we genuinely managed: the bookings, the
// statements and the money that moved are history, and history does
// not get deleted because somebody stopped being a client.
//
// But a good share of the rows in here never managed anything. They
// are duplicates — the same flat entered twice under "Grand Premier
// 6B4" and "Grand premier Apartment 6B4", or a test row, or an
// onboarding that was abandoned on the first screen. Archiving those
// does not tidy up, it just moves the mess somewhere quieter, and
// they come back every time someone opens the archive wondering what
// is restorable.
//
// So: a property with no history can be deleted, and the definition
// of "no history" is deliberately strict. Anything a person entered,
// any money, any night sold, any signature — and the answer is no.
//
// What does NOT block it is the management agreement, as long as
// nobody signed it. Every property is issued one the moment it is
// created, so requiring zero agreements would make nothing deletable
// at all. An unsigned agreement is an offer we withdraw, which is
// what cancelling it already means.
//
// The rule itself is pure, so it can be tested without a database and
// so the admin page and the server action cannot disagree about what
// is allowed. loadPropertyActivity at the bottom is what feeds it.

import { prisma } from "@/lib/db";

export type PropertyActivity = {
  // Everything a property can accumulate. Counted including archived
  // and cancelled rows: a soft-deleted transaction is still a record
  // that money moved, and deleting the property would take it with
  // it where archiving would not.
  bookings: number;
  transactions: number;
  leases: number;
  documents: number;
  valuations: number;
  icalFeeds: number;
  coOwners: number;
  signedAgreements: number;
  notes: number;
  // Open tasks a person raised. Deliberately excludes the ones the
  // reminder ladder raises on its own ("WhatsApp X — agreement
  // unsigned"), because those are the predictable consequence of a
  // duplicate sitting unsigned for weeks, and counting them would
  // let a cron veto the cleanup of a row it is itself complaining
  // about. On the live data that alone blocked seven of the
  // duplicates this feature exists to remove.
  openTasks: number;
  hasHandbook: boolean;
  // Set the day the listing was first published. A property that has
  // been live is not a duplicate somebody typed twice, even if no
  // booking ever came of it.
  launchedAt: Date | null;
  // Non-null once a Hostaway listing has answered us at least once,
  // which means the id on this row maps to a real listing somewhere.
  hostawaySyncedAt: Date | null;
};

export type PropertyDeletionCheck =
  | { deletable: true }
  // Every reason, not the first one found. An operator clearing
  // blockers one at a time, redeploying their patience each round,
  // is how a tidy-up gets abandoned half done.
  | { deletable: false; blockers: string[] };

export function checkPropertyDeletable(
  activity: PropertyActivity,
): PropertyDeletionCheck {
  const blockers: string[] = [];

  const count = (n: number, one: string, many: string) => {
    if (n > 0) blockers.push(`${n} ${n === 1 ? one : many}`);
  };

  // Ordered by how strongly each one says "this property is real",
  // because the first line is the one that gets read.
  count(
    activity.signedAgreements,
    "signed management agreement",
    "signed management agreements",
  );
  count(activity.bookings, "booking", "bookings");
  count(activity.transactions, "transaction", "transactions");
  count(activity.leases, "lease", "leases");
  count(activity.documents, "document", "documents");
  count(activity.valuations, "valuation", "valuations");
  count(activity.icalFeeds, "calendar feed", "calendar feeds");
  count(activity.coOwners, "co-owner", "co-owners");
  count(activity.notes, "note", "notes");
  count(activity.openTasks, "open task", "open tasks");

  if (activity.hasHandbook) blockers.push("a property handbook");
  if (activity.launchedAt) blockers.push("a launch date, so it has been live");
  if (activity.hostawaySyncedAt) {
    blockers.push("a Hostaway listing that has synced");
  }

  return blockers.length === 0
    ? { deletable: true }
    : { deletable: false, blockers };
}

// One sentence for the admin card, built from the same list so the
// screen and the refusal message cannot drift.
export function describeDeletionBlockers(blockers: string[]): string {
  if (blockers.length === 0) return "";
  if (blockers.length === 1) return blockers[0]!;
  return `${blockers.slice(0, -1).join(", ")} and ${blockers[blockers.length - 1]}`;
}

// Counts everything the rule asks about.
//
// No archivedAt filters anywhere. Elsewhere in the app an archived
// transaction is invisible, which is correct for a ledger view; here
// it is the opposite, because deleting the property would take that
// row with it for good. The question this answers is "has anything
// ever happened", not "is anything happening".
export async function loadPropertyActivity(
  propertyId: string,
): Promise<PropertyActivity | null> {
  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: { launchedAt: true, hostawaySyncedAt: true },
  });
  if (!property) return null;

  const [
    bookings,
    transactions,
    leases,
    documents,
    valuations,
    icalFeeds,
    coOwners,
    signedAgreements,
    notes,
    openTasks,
    handbook,
  ] = await Promise.all([
    prisma.booking.count({ where: { propertyId } }),
    prisma.transaction.count({ where: { propertyId } }),
    prisma.lease.count({ where: { unit: { propertyId } } }),
    prisma.document.count({ where: { propertyId } }),
    prisma.valuation.count({ where: { propertyId } }),
    prisma.propertyIcalFeed.count({ where: { propertyId } }),
    prisma.propertyCoOwner.count({ where: { propertyId } }),
    prisma.managementAgreement.count({
      where: { propertyId, status: "SIGNED" },
    }),
    prisma.note.count({ where: { entity: "PROPERTY", entityId: propertyId } }),
    // Completed tasks do not block: the work they describe is done.
    // Nor do open ones with no admin behind them — createdByAdminId
    // is null only for SYSTEM_ACTOR, which in practice means the
    // agreement reminder ladder. What blocks is a person having
    // written themselves a note to do something here.
    prisma.task.count({
      where: {
        entity: "PROPERTY",
        entityId: propertyId,
        completedAt: null,
        createdByAdminId: { not: null },
      },
    }),
    prisma.propertyHandbook.findUnique({
      where: { propertyId },
      select: { id: true },
    }),
  ]);

  return {
    bookings,
    transactions,
    leases,
    documents,
    valuations,
    icalFeeds,
    coOwners,
    signedAgreements,
    notes,
    openTasks,
    hasHandbook: handbook !== null,
    launchedAt: property.launchedAt,
    hostawaySyncedAt: property.hostawaySyncedAt,
  };
}
