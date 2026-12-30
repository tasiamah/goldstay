// /client/properties/[id] — drill-down for a single property in the
// landlord's portfolio. Read-only apart from the handbook: the active
// tenancy, the documents, and the full transaction history (newest
// first) for that one property. The dashboard sends them here when
// they click on a property name.
//
// The handbook is the one thing on this page the client can write,
// and only for a short let. Everything else here is either a
// commercial term we agreed or a number we produced, whereas the
// operating notes are the part of the record where the owner is the
// only person who knows the answer on day one.
//
// We use findFirst with a scoped where clause (id + clientId) so a
// landlord can never load another landlord's property by guessing
// the cuid. Returns notFound() instead of 403 to avoid leaking
// existence.
//
// Goldstay rents each property out as a whole, so we don't surface
// units in the UI even though Lease still FKs into Unit at the
// schema level. The active lease is read by walking the property's
// implicit unit and is presented as a tenancy summary.

import Link from "next/link";
import { notFound } from "next/navigation";
import { requireClient } from "@/lib/auth";
import { prisma } from "@/lib/db";
import { propertiesVisibleTo } from "@/lib/clients/visibility";
import { PropertyTypeBadge } from "@/components/PropertyStatusBadge";
import {
  PropertyReadinessBadge,
  PropertyReadinessSummary,
} from "@/components/client/PropertyReadinessBadge";
import { computePropertyReadiness } from "@/lib/client/property-readiness";
import {
  OccupancyCalendar,
  clampHeatmapMonths,
  heatmapWindowStart,
  heatmapWindowEnd,
  heatmapWindowLabel,
  HEATMAP_MAX_MONTHS,
  HEATMAP_STEP,
} from "@/components/OccupancyCalendar";
import { formatPropertyDisplayName } from "@/lib/format-property";
import { SOURCE_LABEL } from "@/lib/booking-sources";
import { PropertyHandbookForm } from "@/components/properties/PropertyHandbookForm";
import {
  handbookCompleteness,
  handbookValuesFrom,
} from "@/lib/properties/handbook";
import { updateClientHandbookAction } from "./handbook-actions";
import {
  occupancyPercentForPeriod,
  revenueTotalsByCurrency,
  type BookingLike,
} from "@/lib/bookings/aggregate";
export const dynamic = "force-dynamic";

export default async function ClientPropertyDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams?: { heatmap?: string };
}) {
  const { client } = await requireClient();

  // Heatmap window grows in 3-month steps from 3 → 12 via ?heatmap=N.
  // Same logic as the admin view so the URL behaves the same on both
  // sides of the platform.
  const heatmapMonthsBack = clampHeatmapMonths(searchParams?.heatmap);
  const heatmapStart = heatmapWindowStart(new Date(), heatmapMonthsBack);

  // Owned outright or co-owned. The line this page sits on: data
  // scoped to the asset — occupancy, stays, what it earned and spent
  // — belongs to everyone who owns the asset. Data scoped to the
  // person — their statement, their payout method, their KYC — does
  // not, and stays keyed to the client's own id elsewhere.
  // Declared before the query so the co-ownership banner below can
  // name the relationship the operator recorded.
  const property = await prisma.property.findFirst({
    where: { id: params.id, ...propertiesVisibleTo(client.id) },
    include: {
      coOwners: {
        where: { removedAt: null },
        select: { clientId: true, relationship: true },
      },
      client: { select: { id: true, fullName: true } },
      units: {
        orderBy: { createdAt: "asc" },
        include: {
          // Every tenancy overlapping the heatmap window, not just the
          // live one: the board shows history, and a flat that was
          // tenanted until August was not empty in August. The
          // tenancy card below still picks the ACTIVE one.
          leases: {
            where: {
              archivedAt: null,
              OR: [{ endDate: null }, { endDate: { gte: heatmapStart } }],
            },
            orderBy: { startDate: "desc" },
            select: {
              id: true,
              tenantName: true,
              startDate: true,
              endDate: true,
              status: true,
              monthlyRent: true,
              currency: true,
            },
          },
        },
      },
      transactions: {
        // Upcoming stays belong on the calendar. Their money is dated
        // to check-in and is not earned until then.
        where: { occurredOn: { lte: new Date() } },
        orderBy: { occurredOn: "desc" },
        take: 100,
        include: {
          lease: { select: { tenantName: true } },
        },
      },
      // Bookings overlapping the heatmap window — same query feeds the
      // calendar and the recent stays card.
      bookings: {
        where: {
          checkOut: { gte: heatmapStart },
          // Bounded at the far end too, now the board runs forward: a
          // reservation two years out is real but not on this grid.
          checkIn: { lte: heatmapWindowEnd(new Date()) },
        },
        orderBy: { checkIn: "desc" },
      },
      // Most recent management agreement, if any. We highlight the
      // status on the property header so an unsigned contract is
      // visible from the property view as well as the dashboard banner.
      agreements: {
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      // Null until the owner or an operator has saved one. Cheap
      // enough to include unconditionally: it is a 1:1 row on an
      // indexed FK, and branching the include on propertyType would
      // save one index lookup at the cost of two query shapes.
      handbook: true,
    },
  });

  if (!property) notFound();

  // The account checklist used to be read here to feed the readiness
  // badge, at the cost of two queries on every property page load. It
  // no longer gates a listing, so the reads went with it. The
  // checklist still lives on the dashboard, where it belongs: it is
  // about getting the client paid, not about getting the flat let.

  // Is there anything before the window worth widening it for? Both
  // kinds of occupancy count: a long let whose tenancy ended before
  // the window has history to show, and counting only bookings meant
  // the link never appeared for a tenanted flat.
  const olderOccupancyCount =
    heatmapMonthsBack < HEATMAP_MAX_MONTHS
      ? (
          await Promise.all([
            prisma.booking.count({
              where: {
                propertyId: params.id,
                checkOut: { lt: heatmapStart },
                status: { not: "CANCELLED" },
              },
            }),
            prisma.lease.count({
              where: {
                unit: { propertyId: params.id },
                archivedAt: null,
                status: { not: "PENDING" },
                endDate: { lt: heatmapStart },
              },
            }),
          ])
        ).reduce((a, b) => a + b, 0)
      : 0;
  const heatmapLoadMoreHref =
    olderOccupancyCount > 0
      ? `?heatmap=${heatmapMonthsBack + HEATMAP_STEP}`
      : null;

  const isShortTerm = property.propertyType === "SHORT_TERM";
  const leases = property.units.flatMap((u) => u.leases);
  const activeLease = leases.find((l) => l.status === "ACTIVE") ?? null;

  // Short-term occupancy and gross revenue for the last 30 days, used
  // both in the stat row and to colour the calendar.
  const now = new Date();

  // A short let has no lease, so a lease-only label called an
  // occupied flat vacant — which was every short let we manage.
  const currentStay =
    property.bookings.find(
      (b) => b.status === "CONFIRMED" && b.checkIn <= now && b.checkOut > now,
    ) ?? null;
  const occupancyLabel = activeLease || currentStay ? "Occupied" : "Vacant";
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setUTCDate(thirtyDaysAgo.getUTCDate() - 30);
  const period = { start: thirtyDaysAgo, end: now };
  const bookingsForAgg: BookingLike[] = property.bookings.map((b) => ({
    checkIn: b.checkIn,
    checkOut: b.checkOut,
    nights: b.nights,
    grossAmount: Number(b.grossAmount),
    otaCommission: b.otaCommission ? Number(b.otaCommission) : null,
    cleaningFee: b.cleaningFee ? Number(b.cleaningFee) : null,
    netPayout: Number(b.netPayout),
    currency: b.currency,
    status: b.status,
  }));
  const occPct30 = isShortTerm
    ? occupancyPercentForPeriod(bookingsForAgg, period)
    : null;
  const revenue30 = isShortTerm
    ? revenueTotalsByCurrency(bookingsForAgg, period)
    : [];

  const handbookValues = handbookValuesFrom(property.handbook);
  const handbook = handbookCompleteness(handbookValues);

  const latestAgreement = property.agreements[0] ?? null;
  // What the operator wrote down about how these two are related,
  // e.g. "mother". Shown so the banner reads like a sentence about
  // people rather than a permissions notice.
  const coOwnerRelationship =
    property.coOwners.find((c) => c.clientId === client.id)?.relationship ??
    null;
  const isCoOwner = property.client.id !== client.id;
  const agreementPending = latestAgreement?.status === "SENT";

  const readiness = computePropertyReadiness({
    propertyStatus: property.status,
    // One apartment, one signature. The agreement is between Goldstay
    // and the owner of record, and only they can accept it — the
    // accept action refuses anyone else. So a co-owner must not be
    // shown it as something waiting on them, here or in the banner
    // below: it is not theirs to sign, and following the link would
    // only reach a 404.
    hasPendingAgreement: !isCoOwner && agreementPending,
  });

  return (
    <div className="space-y-8">
      <div>
        <Link
          href="/client"
          className="text-sm text-stone-500 hover:text-stone-900"
        >
          ← Overview
        </Link>
        <div className="mt-2 flex flex-wrap items-center gap-3">
          <h2 className="text-2xl font-serif text-stone-900">
            {formatPropertyDisplayName(property.name, property.unitNumber)}
          </h2>
          <PropertyReadinessBadge
            status={property.status}
            clientSideDone={readiness.clientSideDone}
          />
          <PropertyTypeBadge type={property.propertyType} />
        </div>
        <p className="mt-1 text-sm text-stone-500">
          {property.neighbourhood ? `${property.neighbourhood}, ` : ""}
          {property.city} · {property.country === "KE" ? "Kenya" : "Ghana"}
        </p>
        <PropertyReadinessSummary readiness={readiness} />
      </div>

      {isCoOwner ? (
        <section className="rounded-lg border border-stone-200 bg-stone-50 p-5">
          <p className="text-sm text-stone-700">
            You co-own this unit with{" "}
            <strong>{property.client.fullName}</strong>
            {coOwnerRelationship ? ` (${coOwnerRelationship})` : ""}. You can
            see how it is performing here.
          </p>
          <p className="mt-2 text-sm text-stone-600">
            The management agreement is in{" "}
            {property.client.fullName.split(/\s+/)[0]}&rsquo;s name, so the
            monthly statement and the payout for this unit go to them rather
            than to you.{" "}
            {agreementPending
              ? `It is still waiting on ${
                  property.client.fullName.split(/\s+/)[0]
                } to accept it. There is nothing for you to sign.`
              : "It is signed, and there is nothing for you to sign."}
          </p>
        </section>
      ) : null}

      {!isCoOwner && agreementPending && latestAgreement ? (
        <section className="rounded-lg border border-amber-200 bg-amber-50 p-5">
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className="text-xs uppercase tracking-wider text-amber-900/80">
                Action required
              </p>
              <h2 className="mt-1 text-base font-medium text-amber-950">
                Accept your management agreement
              </h2>
              <p className="mt-1 text-sm text-amber-900/80">
                This property can&apos;t go live, and payouts can&apos;t be
                released, until you&apos;ve accepted its agreement. Read it
                through and agree in one click.
              </p>
            </div>
            <Link
              href={`/client/agreements/${latestAgreement.id}`}
              className="shrink-0 rounded-md bg-amber-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-amber-800"
            >
              Review and accept
            </Link>
          </div>
        </section>
      ) : null}

      <section className="grid grid-cols-3 gap-4">
        {isShortTerm ? (
          <>
            <Stat
              label="Occupancy (30d)"
              value={occPct30 === null ? "No bookings" : `${occPct30}%`}
            />
            <Stat label="Bedrooms" value={property.bedrooms ?? "Not set"} />
            <Stat
              label="Gross (30d)"
              value={
                revenue30.length === 0
                  ? "No revenue"
                  : `${revenue30[0].currency} ${fmt(revenue30[0].gross)}`
              }
            />
          </>
        ) : (
          <>
            <Stat label="Status" value={occupancyLabel} />
            <Stat label="Bedrooms" value={property.bedrooms ?? "Not set"} />
            <Stat
              label="Monthly rent"
              value={
                activeLease
                  ? `${activeLease.currency} ${fmt(Number(activeLease.monthlyRent))}`
                  : "No active lease"
              }
            />
          </>
        )}
      </section>

      {/* Drawn for both ways of letting a flat. A short let is
          occupied for the nights of a stay, a long let for the term
          of a tenancy, and the board is the same question either
          way: who was in the property. */}
      <Card
        title={`Occupancy · ${heatmapWindowLabel(new Date(), heatmapMonthsBack)}`}
      >
        <div className="mt-4">
          <OccupancyCalendar
            bookings={property.bookings}
            leases={leases}
            monthsBack={heatmapMonthsBack}
            loadMoreHref={heatmapLoadMoreHref}
          />
        </div>
      </Card>

      {/* Short-let and long-let answer the same question — who is in
          the property — and only one ever renders. Full width rather
          than a two-column grid: the second column was the documents
          card, and a lone half-width card looks like a load failure. */}
      <section>
        {isShortTerm ? (
          <Card title="Stays">
            {property.bookings.length === 0 ? (
              <p className="mt-4 text-sm text-stone-500">
                No bookings recorded yet for this property.
              </p>
            ) : (
              <ul className="mt-4 divide-y divide-stone-100">
                {property.bookings.slice(0, 8).map((b) => (
                  <li
                    key={b.id}
                    className="flex items-start justify-between gap-4 py-3"
                  >
                    <div className="min-w-0">
                      <p className="font-medium text-stone-900">
                        {b.guestName}
                        {b.checkIn > now ? (
                          // The list is newest-first and the window
                          // now reaches into next month, so a guest
                          // who has not arrived sits at the top.
                          <span className="ml-2 rounded-sm bg-stone-100 px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wider text-stone-600">
                            Upcoming
                          </span>
                        ) : null}
                      </p>
                      <p className="mt-0.5 text-xs text-stone-500">
                        {SOURCE_LABEL[b.source]}
                        {" · "}
                        {b.checkIn.toLocaleDateString("en-GB", {
                          day: "2-digit",
                          month: "short",
                        })}{" "}
                        →{" "}
                        {b.checkOut.toLocaleDateString("en-GB", {
                          day: "2-digit",
                          month: "short",
                          year: "numeric",
                        })}{" "}
                        · {b.nights} {b.nights === 1 ? "night" : "nights"}
                      </p>
                    </div>
                    <p className="shrink-0 text-right text-sm tabular-nums text-stone-900">
                      {b.currency} {fmt(Number(b.netPayout))}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        ) : (
          <Card title="Tenancy">
            {activeLease ? (
              <div className="mt-4 space-y-1">
                <p className="font-medium text-stone-900">
                  {activeLease.tenantName}
                </p>
                <p className="text-sm text-stone-500">
                  {activeLease.currency} {fmt(Number(activeLease.monthlyRent))}
                  /mo · since{" "}
                  {activeLease.startDate.toLocaleDateString("en-GB", {
                    day: "2-digit",
                    month: "short",
                    year: "numeric",
                  })}
                  {activeLease.endDate
                    ? ` → ${activeLease.endDate.toLocaleDateString("en-GB", {
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                      })}`
                    : " · ongoing"}
                </p>
              </div>
            ) : (
              <p className="mt-4 text-sm text-stone-500">
                No active tenant. Goldstay will update this once the next lease
                is in place.
              </p>
            )}
          </Card>
        )}
      </section>

      {/* Short lets only, which is what was asked for. A furnished
          long let has a token meter and a gate too, so this is a
          condition worth revisiting rather than a law — but a
          long-let landlord whose tenant has been in place two years
          has no use for a WiFi password field. */}
      {isShortTerm ? (
        <Card title="Property handbook">
          <p className="mt-1 text-sm text-stone-500">
            The things only you know about this unit. Our operations team, the
            cleaners and the people meeting your guests all work from this, so
            it is worth a few minutes now.{" "}
            {handbook.essentialsDone
              ? "The essentials are all filled in."
              : `Still needed: ${handbook.missingEssentialLabels.join(", ")}.`}
          </p>
          {property.handbook ? (
            <p className="mt-2 text-xs text-stone-500">
              Last updated{" "}
              {property.handbook.updatedAt.toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "short",
                year: "numeric",
              })}
              {property.handbook.updatedByAdminId ? " by Goldstay" : ""}. If
              something here has changed, such as the WiFi password, please
              update it.
            </p>
          ) : null}
          <PropertyHandbookForm
            values={handbookValues}
            action={updateClientHandbookAction.bind(null, property.id)}
            audience="client"
          />
        </Card>
      ) : null}

      <Card title="Transaction history">
        <p className="mt-1 text-sm text-stone-500">
          Up to the last 100 transactions for this property. Need a formal
          record? Download the{" "}
          <Link
            href="/client/statements"
            className="text-stone-900 underline-offset-2 hover:underline"
          >
            monthly statement PDF
          </Link>
          .
        </p>
        {property.transactions.length === 0 ? (
          <p className="mt-4 text-sm text-stone-500">
            No transactions recorded yet for this property.
          </p>
        ) : (
          <div className="mt-4 overflow-hidden rounded-md border border-stone-200">
            <table className="min-w-full divide-y divide-stone-200">
              <thead className="bg-stone-50">
                <tr>
                  <Th>Date</Th>
                  <Th>Type</Th>
                  <Th>Detail</Th>
                  <Th align="right">Amount</Th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100 bg-white">
                {property.transactions.map((t) => (
                  <tr key={t.id}>
                    <td className="px-4 py-2.5 text-sm text-stone-700">
                      {t.occurredOn.toLocaleDateString("en-GB", {
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                      })}
                    </td>
                    <td className="px-4 py-2.5 text-sm text-stone-700">
                      {t.type.replace(/_/g, " ")}
                    </td>
                    <td className="px-4 py-2.5 text-sm text-stone-500">
                      {[t.description, t.lease?.tenantName, t.reference]
                        .filter(Boolean)
                        .join(" · ") || (
                        <span className="italic text-stone-400">
                          No description
                        </span>
                      )}
                    </td>
                    <td
                      className={`px-4 py-2.5 text-right text-sm tabular-nums ${
                        t.direction === "INFLOW"
                          ? "text-emerald-700"
                          : "text-red-700"
                      }`}
                    >
                      {t.direction === "INFLOW" ? "+" : "−"}
                      {fmt(Number(t.amount))} {t.currency}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

function Stat({ label, value }: { label: string; value: number | string }) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-5">
      <p className="text-xs uppercase tracking-wider text-stone-500">{label}</p>
      <p className="mt-2 text-xl font-serif text-stone-900">{value}</p>
    </div>
  );
}

function Card({
  title,
  children,
}: {
  title: string;
  children: React.ReactNode;
}) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-6">
      <h3 className="text-base font-medium text-stone-900">{title}</h3>
      {children}
    </div>
  );
}

function Th({
  children,
  align = "left",
}: {
  children: React.ReactNode;
  align?: "left" | "right";
}) {
  return (
    <th
      className={`px-4 py-2 ${align === "right" ? "text-right" : "text-left"} text-xs font-semibold uppercase tracking-wider text-stone-500`}
    >
      {children}
    </th>
  );
}

function fmt(n: number): string {
  return n.toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}
