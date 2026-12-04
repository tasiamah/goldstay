import { writeFileSync } from "node:fs";
import { PrismaClient } from "@prisma/client";
const prisma = new PrismaClient();

const properties = await prisma.property.findMany({
  select: {
    id: true,
    name: true,
    unitNumber: true,
    status: true,
    archivedAt: true,
    createdAt: true,
    launchedAt: true,
    hostawaySyncedAt: true,
    client: { select: { fullName: true } },
  },
  orderBy: { createdAt: "asc" },
});

const tally = async (rows, key = "propertyId") => {
  const m = new Map();
  for (const r of rows) m.set(r[key], (m.get(r[key]) ?? 0) + r._count._all);
  return m;
};
const g = (model, where) =>
  prisma[model].groupBy({ by: ["propertyId"], where, _count: { _all: true } });

const [bk, tx, doc, val, ical, co, sig, hb, leases, notes, tasks] =
  await Promise.all([
    g("booking", {}),
    g("transaction", {}),
    g("document", { propertyId: { not: null } }),
    g("valuation", {}),
    g("propertyIcalFeed", {}),
    g("propertyCoOwner", {}),
    g("managementAgreement", { status: "SIGNED" }),
    prisma.propertyHandbook.findMany({ select: { propertyId: true } }),
    prisma.unit.findMany({
      select: { propertyId: true, _count: { select: { leases: true } } },
    }),
    prisma.note.groupBy({
      by: ["entityId"],
      where: { entity: "PROPERTY" },
      _count: { _all: true },
    }),
    prisma.task.groupBy({
      by: ["entityId"],
      where: { entity: "PROPERTY", completedAt: null },
      _count: { _all: true },
    }),
  ]);

const maps = {
  bookings: await tally(bk),
  transactions: await tally(tx),
  documents: await tally(doc),
  valuations: await tally(val),
  "calendar feeds": await tally(ical),
  "co-owners": await tally(co),
  "signed agreements": await tally(sig),
  notes: await tally(notes, "entityId"),
  "open tasks": await tally(tasks, "entityId"),
};
const leaseMap = new Map();
for (const u of leases) {
  leaseMap.set(u.propertyId, (leaseMap.get(u.propertyId) ?? 0) + u._count.leases);
}
maps.leases = leaseMap;
const handbooks = new Set(hb.map((h) => h.propertyId));

const yes = [];
const no = [];
for (const p of properties) {
  const blockers = [];
  for (const [label, m] of Object.entries(maps)) {
    const n = m.get(p.id) ?? 0;
    if (n > 0) blockers.push(`${n} ${label}`);
  }
  if (handbooks.has(p.id)) blockers.push("handbook");
  if (p.launchedAt) blockers.push("has been live");
  if (p.hostawaySyncedAt) blockers.push("hostaway synced");

  const label = `${p.client.fullName.padEnd(26)} ${p.name} ${p.unitNumber ?? ""}`.trim();
  const state = `${p.status}${p.archivedAt ? "/arch" : ""}`;
  if (blockers.length === 0) {
    yes.push(`  ${p.createdAt.toISOString().slice(0, 10)}  ${state.padEnd(12)} ${label}`);
  } else {
    no.push(`  ${label.padEnd(62)} ${blockers.join(", ")}`);
  }
}

writeFileSync(
  "/tmp/deletable.txt",
  [
    `DELETABLE (${yes.length} of ${properties.length})`,
    ...yes,
    "",
    `KEPT (${no.length})`,
    ...no,
  ].join("\n"),
);
await prisma.$disconnect();
