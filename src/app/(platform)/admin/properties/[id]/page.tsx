import Link from "next/link";
import { notFound } from "next/navigation";
import type {
  AgreementTemplate,
  PropertyType,
  SigningCapacity,
} from "@prisma/client";
import { prisma } from "@/lib/db";
import { PropertyForm } from "../PropertyForm";
import { updatePropertyAction } from "../actions";
import { PropertyLifecycleActions } from "./PropertyLifecycleActions";
import { ChangeRentalModelCard } from "./ChangeRentalModelCard";
import { PROPERTY_TYPE_ORDER } from "@/lib/property-type";
import { checkRentalModelChange } from "@/lib/properties/rental-model-change";
import { CoOwnersCard } from "./CoOwnersCard";
import {
  PropertyStatusBadge,
  PropertyTypeBadge,
} from "@/components/PropertyStatusBadge";
import { formatPropertyDisplayName } from "@/lib/format-property";
import { formatClientDisplayName } from "@/lib/format-client";
import {
  OccupancyCalendar,
  clampHeatmapMonths,
  heatmapWindowStart,
  heatmapWindowEnd,
  heatmapWindowLabel,
  HEATMAP_MAX_MONTHS,
  HEATMAP_STEP,
} from "@/components/OccupancyCalendar";
import { IcalFeedManager } from "./ical/IcalFeedManager";
import { requireAdmin, can } from "@/lib/auth";
import { ReissueAgreementButton } from "./agreement/ReissueButton";
import { StartDateForm } from "./agreement/StartDateForm";
import { DeletePropertyCard } from "./DeletePropertyCard";
import {
  checkPropertyDeletable,
  loadPropertyActivity,
} from "@/lib/properties/deletable";
import { SharePanel, type ShareRow } from "./agreement/SharePanel";
import {
  agreementStartDate,
  canSetStartDate,
  hasExplicitStartDate,
} from "@/lib/agreements/start-date";
import {
  AGREEMENT_STATUS_CLASSES,
  AGREEMENT_STATUS_LABEL,
  agreementTermSummary,
  formatCommissionPct,
  formatMoney,
} from "@/lib/agreements/format";
import { AGREEMENT_TEMPLATE_TITLE } from "@/lib/agreements/template";
import { SIGNING_CAPACITY_LABEL } from "@/lib/signing-capacity";
import { SOURCE_LABEL } from "@/lib/booking-sources";
import {
  occupancyPercentForPeriod,
  revenueTotalsByCurrency,
  type BookingLike,
} from "@/lib/bookings/aggregate";
import { ArchiveButton } from "@/components/admin/ArchiveButton";
import {
  ARCHIVE_RESTORE_WINDOW_DAYS,
  isWithinRestoreWindow,
} from "@/lib/admin/archive";
import { Breadcrumbs } from "@/components/admin/Breadcrumbs";
import { Tip } from "@/components/admin/Tip";
import { NotesPanel } from "@/components/admin/notes/NotesPanel";
import { TasksPanel } from "@/components/admin/tasks/TasksPanel";
import { ActivityTimeline } from "@/components/admin/ActivityTimeline";
import { HostawayImportButton } from "../HostawayImportButton";
import { importHostawayAction } from "../hostaway-actions";
import { PropertyCostsCard } from "@/components/admin/finance/PropertyCostsCard";
import { PropertyFinanceCard } from "@/components/admin/finance/PropertyFinanceCard";
import { PropertyHandbookForm } from "@/components/properties/PropertyHandbookForm";
import {
  handbookCompleteness,
  handbookValuesFrom,
} from "@/lib/properties/handbook";
import { updateAdminHandbookAction } from "./handbook-actions";

export const dynamic = "force-dynamic";

export default async function PropertyDetailPage({
  params,
  searchParams,
}: {
  params: { id: string };
  searchParams?: { heatmap?: string };
}) {
  // The heatmap window grows in 3-month steps from 3 → 12 via a
  // ?heatmap=N query param. We fetch bookings overlapping that window
  // and pass the same monthsBack to the calendar so the fetch and
  // the render line up exactly.
  const heatmapMonthsBack = clampHeatmapMonths(searchParams?.heatmap);
  const heatmapStart = heatmapWindowStart(new Date(), heatmapMonthsBack);

  // Needed only to decide whether the delete panel is rendered at
  // all. The layout has already established that this is an admin;
  // this reads which one, because deleting is SUPER_ADMIN-only and
  // showing a button that redirects to a denial is worse than not
  // showing one.
  const admin = await requireAdmin();

  const property = await prisma.property.findUnique({
    where: { id: params.id },
    include: {
      client: {
        select: {
          id: true,
          fullName: true,
          companyName: true,
          country: true,
        },
      },
      // We don't surface units in the UI any more (one property is
      // one rental) but we still walk them to find the active lease,
      // because Lease FKs into Unit, not Property.
      units: {
        orderBy: { createdAt: "asc" },
        include: {
          // Every tenancy overlapping the heatmap window rather than
          // just the live one, so the board can show the nights a
          // past tenant was in the flat. The tenancy card below still
          // picks the ACTIVE one.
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
      // All bookings whose stay overlaps the heatmap window. The
      // BookingsCard then takes the most recent slice for display,
      // so one query feeds both views.
      bookings: {
        where: {
          checkOut: { gte: heatmapStart },
          // Bounded at the far end too, now the board runs forward: a
          // reservation two years out is real but not on this grid.
          checkIn: { lte: heatmapWindowEnd(new Date()) },
        },
        orderBy: { checkIn: "desc" },
      },
      icalFeeds: {
        orderBy: { source: "asc" },
      },
      // Most recent agreement first; UI surfaces the latest one.
      // Older rows stay around for audit history.
      agreements: {
        orderBy: { createdAt: "desc" },
        include: {
          // Read-only copies given to third parties, newest first.
          // Deliberately not selecting `token`: it is a bearer
          // credential and the admin card has no need to render it,
          // so it should not travel to the client component at all.
          shares: {
            orderBy: { createdAt: "desc" },
            select: {
              id: true,
              recipientEmail: true,
              recipientName: true,
              recipientRelationship: true,
              expiresAt: true,
              revokedAt: true,
              createdByEmail: true,
              firstViewedAt: true,
              lastViewedAt: true,
              viewCount: true,
              createdAt: true,
            },
          },
        },
      },
      // Null until the owner or an operator has saved one.
      handbook: true,
      // Unwindowed totals. `bookings` and `units.leases` above are both
      // clipped to the heatmap window, so neither answers "has this
      // property ever let", which is what the rental-model switch
      // needs to warn about.
      _count: { select: { bookings: true } },
    },
  });

  if (!property) notFound();

  const leaseCount = await prisma.lease.count({
    where: { unit: { propertyId: property.id } },
  });

  // Only surface the "Show 3 more months" link when both conditions
  // hold: there's actually older data to reveal AND the window hasn't
  // already hit its cap. Cheap count, scoped by property.
  // Both kinds of occupancy count, or the link never appears for a
  // flat that was tenanted rather than let by the night.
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

  const handbookValues = handbookValuesFrom(property.handbook);
  const handbook = handbookCompleteness(handbookValues);

  // Which step of the go-live sequence this property is at. Derived
  // from the same rule the server action enforces, so the button can
  // never offer an action that will be refused. Cancelled agreements
  // are withdrawn offers and must not hold a property back.
  const liveAgreements = property.agreements.filter(
    (a) => a.status !== "CANCELLED",
  );
  const agreementStage: "none" | "awaiting_acceptance" | "accepted" =
    liveAgreements.length === 0
      ? "none"
      : liveAgreements.some((a) => a.status === "SIGNED")
        ? "accepted"
        : "awaiting_acceptance";

  // Whether this property can be deleted rather than archived, and
  // what stands in the way when it cannot. Null for anyone without
  // the permission, which hides the panel entirely and skips the
  // eleven counting queries behind it for every other operator.
  const deletionActivity = can(admin.role, "property.delete")
    ? await loadPropertyActivity(property.id)
    : null;
  const deletionCheck = deletionActivity
    ? checkPropertyDeletable(deletionActivity)
    : null;
  const deletion = deletionCheck
    ? { blockers: deletionCheck.deletable ? [] : deletionCheck.blockers }
    : null;

  // What switching to each other model would mean, worked out here so
  // the dialog shows the same thing changeRentalModelAction enforces
  // rather than its own copy of the rules. Models the market does not
  // offer are left out, which is how the card knows not to list them.
  const rentalModelConsequences: Partial<Record<PropertyType, string[]>> = {};
  for (const candidate of PROPERTY_TYPE_ORDER) {
    const check = checkRentalModelChange({
      from: property.propertyType,
      to: candidate,
      country: property.country,
      bookingCount: property._count.bookings,
      leaseCount,
      agreementStage,
      status: property.status,
    });
    if (check.allowed) rentalModelConsequences[candidate] = check.consequences;
  }

  // Last-30-day occupancy stat for short-term properties. Anchored to
  // UTC midnight so it lines up with the booking aggregation.
  const now = new Date();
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

  const boundUpdate = updatePropertyAction.bind(null, property.id);

  return (
    <div className="space-y-8">
      <div>
        <Breadcrumbs
          items={[
            { label: "Properties", href: "/admin/properties" },
            {
              label: formatClientDisplayName(property.client),
              href: `/admin/clients/${property.client.id}`,
            },
            {
              label: formatPropertyDisplayName(
                property.name,
                property.unitNumber,
              ),
            },
          ]}
        />
        <div className="mt-2 flex flex-wrap items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-3">
              <h2 className="text-xl font-medium text-stone-900">
                {formatPropertyDisplayName(property.name, property.unitNumber)}
              </h2>
              <Tip term={<PropertyStatusBadge status={property.status} />}>
                ONBOARDING: verifying documents. ACTIVE: under management;
                statements run. EXITED: left the portfolio; data retained.
              </Tip>
              <Tip term={<PropertyTypeBadge type={property.propertyType} />}>
                LONG_TERM rents to a single tenant under a Lease. SHORT_TERM
                lights up the calendar from Bookings (Airbnb, Booking.com,
                direct).
              </Tip>
              {/* Beside the status badges rather than buried in the
                  agreement terms, because the question it answers —
                  "do we bill this owner for turnovers?" — comes up
                  while looking at a booking or a statement, not while
                  editing the property. */}
              {property.ownCleaner ? (
                <Tip
                  term={
                    <span className="inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium uppercase tracking-wider text-amber-800">
                      Own cleaner
                    </span>
                  }
                >
                  The owner arranges and pays for turnovers themselves, so no
                  cleaning charge is deducted from this property&rsquo;s stays.
                  Do not add one by hand.
                </Tip>
              ) : null}
            </div>
            <p className="mt-1 text-sm text-stone-500">
              {property.neighbourhood ? `${property.neighbourhood}, ` : ""}
              {property.city} · {property.country === "KE" ? "Kenya" : "Ghana"}
            </p>
          </div>
          <div className="flex shrink-0 flex-wrap items-start justify-end gap-2">
            <PropertyLifecycleActions
              propertyId={property.id}
              status={property.status}
              agreementStage={agreementStage}
            />
            {/* Archiving sends the operator to the client rather than
                to /admin/properties. The reason to archive a property
                is almost always that it does not belong to this
                client, so the next thing they need is that client's
                page, not the global list. */}
            {property.archivedAt ? null : (
              <ArchiveButton
                entity="PROPERTY"
                id={property.id}
                returnPath={`/admin/properties/${property.id}`}
                redirectAfter={`/admin/clients/${property.client.id}`}
                label="Archive property"
              />
            )}
          </div>
        </div>
      </div>

      {/* This page is reachable while archived: the query is a
          findUnique on the id with no archivedAt filter, and
          /admin/archive links straight here. Without this the page
          renders identically to a live property, so an operator could
          archive, follow a link back, and see no sign it had worked. */}
      {property.archivedAt ? (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-4">
          <p className="text-sm font-medium text-amber-900">
            This property is archived.
          </p>
          <p className="mt-1 text-sm text-amber-800">
            It is hidden from the portfolio, from statements and from the
            client&rsquo;s own portal.{" "}
            {isWithinRestoreWindow(property.archivedAt) ? (
              <>
                You can restore it from{" "}
                <Link href="/admin/archive" className="underline">
                  the archive
                </Link>
                .
              </>
            ) : (
              <>
                It is past the {ARCHIVE_RESTORE_WINDOW_DAYS} day restore window,
                so the archive no longer offers a restore button.
              </>
            )}
          </p>
        </div>
      ) : null}

      {/* Drawn for both ways of letting a flat: a short let is
          occupied for the nights of a stay, a long let for the term
          of a tenancy. The percentage and gross beside it stay
          short-let only — they are derived from bookings, and rent
          does not arrive a night at a time. */}
      <section className="space-y-4 rounded-lg border border-stone-200 bg-white p-6">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <h3 className="text-base font-medium text-stone-900">
            Occupancy · {heatmapWindowLabel(new Date(), heatmapMonthsBack)}
          </h3>
          {isShortTerm ? (
            <div className="flex flex-wrap items-baseline gap-6 text-sm">
              <span className="text-stone-500">
                Occupancy (30d){" "}
                <span className="ml-1 text-base font-serif text-stone-900">
                  {occPct30 === null ? (
                    <span className="text-sm font-sans text-stone-400">
                      No bookings yet
                    </span>
                  ) : (
                    `${occPct30}%`
                  )}
                </span>
              </span>
              {revenue30.map((r) => (
                <span key={r.currency} className="text-stone-500">
                  Gross {r.currency}{" "}
                  <span className="ml-1 text-base font-serif text-stone-900">
                    {r.gross.toLocaleString("en-GB", {
                      maximumFractionDigits: 0,
                    })}
                  </span>
                </span>
              ))}
            </div>
          ) : null}
        </div>
        <OccupancyCalendar
          bookings={property.bookings}
          leases={leases}
          monthsBack={heatmapMonthsBack}
          loadMoreHref={heatmapLoadMoreHref}
        />
      </section>

      <section className="grid gap-8 lg:grid-cols-2">
        <div className="space-y-6">
          <div className="rounded-lg border border-stone-200 bg-white p-6">
            <h3 className="text-base font-medium text-stone-900">Details</h3>
            <p className="mt-1 text-sm text-stone-500">
              Updates are visible to the client on next page load.
            </p>
            <div className="mt-5">
              <PropertyForm
                action={boundUpdate}
                clientCountry={property.client.country}
                isEditing
                defaults={{
                  clientId: property.client.id,
                  name: property.name,
                  unitNumber: property.unitNumber,
                  city: property.city,
                  neighbourhood: property.neighbourhood,
                  address: property.address,
                  description: property.description,
                  bedrooms: property.bedrooms,
                  bathrooms: property.bathrooms,
                  sizeSqm: property.sizeSqm,
                  status: property.status,
                  propertyType: property.propertyType,
                  signingCapacity: property.signingCapacity,
                  maxOccupancy: property.maxOccupancy,
                  startupCostsBudget: property.startupCostsBudget?.toString(),
                  cleaningFeePerStay: property.cleaningFeePerStay?.toString(),
                  ownCleaner: property.ownCleaner,
                  operatingReserve: property.operatingReserve?.toString(),
                  // A date input needs yyyy-mm-dd, and the column is a
                  // calendar date rather than an instant, so slice off
                  // the UTC time rather than going through local time.
                  launchedAt:
                    property.launchedAt?.toISOString().slice(0, 10) ?? null,
                  hostawayListingId: property.hostawayListingId,
                }}
                submitLabel="Save changes"
              />
            </div>
          </div>
          <ChangeRentalModelCard
            propertyId={property.id}
            current={property.propertyType}
            country={property.country}
            consequences={rentalModelConsequences}
          />
        </div>

        <div className="space-y-6">
          {isShortTerm ? (
            <>
              <BookingsCard
                propertyId={property.id}
                hostawayListingId={property.hostawayListingId}
                hostawaySyncedAt={property.hostawaySyncedAt}
                isLive={property.status === "ACTIVE"}
                bookings={property.bookings.slice(0, 25)}
              />
              <div className="rounded-lg border border-stone-200 bg-white p-6">
                <h3 className="text-base font-medium text-stone-900">
                  Channel calendars
                </h3>
                <p className="mt-1 text-sm text-stone-500">
                  Connect this property&rsquo;s public iCal feeds so the
                  occupancy calendar updates automatically every 15 minutes.
                  Free alternative to a paid PMS: dates only, no guest data or
                  money. Operators backfill financials manually.
                </p>
                <div className="mt-5">
                  <IcalFeedManager
                    propertyId={property.id}
                    feeds={property.icalFeeds.map((f) => ({
                      id: f.id,
                      source: f.source,
                      url: f.url,
                      lastSyncedAt: f.lastSyncedAt,
                      lastSuccessAt: f.lastSuccessAt,
                      lastError: f.lastError,
                    }))}
                  />
                </div>
              </div>
              {/* The same row the client edits on their own property
                  page. Editable here rather than read-only because
                  most of it arrives verbally: an owner walks an
                  operator through the gate procedure on a handover
                  call, and asking them to go and type it in later is
                  how a handbook stays empty. */}
              <div className="rounded-lg border border-stone-200 bg-white p-6">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <h3 className="text-base font-medium text-stone-900">
                    Property handbook
                  </h3>
                  <span
                    className={`rounded px-2 py-0.5 text-xs ${
                      handbook.essentialsDone
                        ? "bg-emerald-50 text-emerald-700"
                        : "bg-amber-50 text-amber-800"
                    }`}
                  >
                    {handbook.essentialsDone
                      ? "Essentials complete"
                      : `${handbook.essentialFilled}/${handbook.essentialTotal} essentials`}
                  </span>
                </div>
                <p className="mt-1 text-sm text-stone-500">
                  Access, WiFi, tokens, water, security and building rules. The
                  client edits the same row from their portal.{" "}
                  {handbook.essentialsDone
                    ? null
                    : `Missing: ${handbook.missingEssentialLabels.join(", ")}.`}
                </p>
                <p className="mt-2 text-xs text-stone-500">
                  {property.handbook
                    ? `Last updated ${property.handbook.updatedAt.toLocaleDateString(
                        "en-GB",
                        { day: "2-digit", month: "short", year: "numeric" },
                      )}${
                        property.handbook.updatedByEmail
                          ? ` by ${property.handbook.updatedByEmail}`
                          : ""
                      }${property.handbook.updatedByAdminId ? " (Goldstay)" : ""}`
                    : "Never filled in."}
                </p>
                <PropertyHandbookForm
                  values={handbookValues}
                  action={updateAdminHandbookAction.bind(null, property.id)}
                  audience="admin"
                />
              </div>
            </>
          ) : (
            <div className="rounded-lg border border-stone-200 bg-white p-6">
              <div className="flex items-center justify-between gap-4">
                <h3 className="text-base font-medium text-stone-900">
                  Tenancy
                </h3>
                {activeLease ? (
                  <Link
                    href={`/admin/leases/${activeLease.id}`}
                    className="text-sm text-stone-600 hover:text-stone-900"
                  >
                    Manage lease
                  </Link>
                ) : (
                  <Link
                    href={`/admin/properties/${property.id}/leases/new`}
                    className="inline-flex items-center rounded-md bg-stone-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-stone-800"
                  >
                    + Start lease
                  </Link>
                )}
              </div>
              {activeLease ? (
                <div className="mt-4 space-y-1">
                  <p className="font-medium text-stone-900">
                    {activeLease.tenantName}
                  </p>
                  <p className="text-sm text-stone-500">
                    {activeLease.currency}{" "}
                    {Number(activeLease.monthlyRent).toLocaleString("en-GB")}/mo
                    {" · since "}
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
                  No active lease. Click{" "}
                  <span className="font-medium text-stone-700">
                    Start lease
                  </span>{" "}
                  to record a new tenant.
                </p>
              )}
            </div>
          )}

          {property.status === "ACTIVE" || property.agreements.length > 0 ? (
            <AgreementCard
              propertyId={property.id}
              agreements={property.agreements.map((a) => ({
                id: a.id,
                status: a.status,
                termMonths: a.termMonths,
                commissionRate: a.commissionRate.toString(),
                earlyExitFee: a.earlyExitFee.toString(),
                earlyExitFeeCurrency: a.earlyExitFeeCurrency,
                noticePeriodDays: a.noticePeriodDays,
                signingCapacity: a.signingCapacity,
                template: a.template,
                reference: a.reference,
                startsOn: a.startsOn,
                generatedAt: a.generatedAt,
                sentAt: a.sentAt,
                signedAt: a.signedAt,
                signedByName: a.signedByName,
                acceptanceReference: a.acceptanceReference,
                documentId: a.documentId,
                shares: a.shares,
              }))}
              propertySigningCapacity={property.signingCapacity}
            />
          ) : null}
        </div>
      </section>

      <PropertyCostsCard propertyId={property.id} />

      <PropertyFinanceCard propertyId={property.id} />

      <section className="grid gap-8 lg:grid-cols-2">
        <CoOwnersCard
          propertyId={property.id}
          ownerOfRecord={property.client.fullName}
        />
        <NotesPanel
          entity="PROPERTY"
          entityId={property.id}
          returnPath={`/admin/properties/${property.id}`}
        />
        <TasksPanel
          entity="PROPERTY"
          entityId={property.id}
          returnPath={`/admin/properties/${property.id}`}
        />
      </section>
      <ActivityTimeline
        entity="PROPERTY"
        entityId={property.id}
        clientId={property.client.id}
      />

      {/* Last on the page on purpose. Nobody should meet the delete
          panel before they have seen what is on the property. */}
      {deletion ? (
        <DeletePropertyCard
          propertyId={property.id}
          propertyName={property.name}
          blockers={deletion.blockers}
        />
      ) : null}
    </div>
  );
}

// Says out loud whether reservations are actually reaching us.
//
// Two different mistakes produce the same silence — a listing id
// nobody entered, and one entered against which nothing ever ran —
// and both look identical to "this flat has no bookings yet". Six
// live units were in the second state at once, which is why this is
// stated on the page rather than left to be inferred from an empty
// list.
function SyncState({
  hostawayListingId,
  hostawaySyncedAt,
  isLive,
}: {
  hostawayListingId: string | null;
  hostawaySyncedAt: Date | null;
  isLive: boolean;
}) {
  if (!hostawayListingId) {
    return (
      <p
        className={`mt-3 rounded-md border p-3 text-sm ${
          isLive
            ? "border-red-200 bg-red-50 text-red-900"
            : "border-stone-200 bg-stone-50 text-stone-600"
        }`}
      >
        <strong className="font-medium">No Hostaway listing ID.</strong>{" "}
        {isLive
          ? "This unit is live, so bookings are being taken that will never reach Goldstay: no stays, no occupancy, and no booking email to the owner. Add the ID in Details."
          : "Add it in Details before this unit goes live."}
      </p>
    );
  }

  if (!hostawaySyncedAt) {
    return (
      <p
        className={`mt-3 rounded-md border p-3 text-sm ${
          isLive
            ? "border-amber-200 bg-amber-50 text-amber-900"
            : "border-stone-200 bg-stone-50 text-stone-600"
        }`}
      >
        <strong className="font-medium">
          Listing {hostawayListingId} is set, but nothing has ever synced.
        </strong>{" "}
        The ID alone does not pull anything. Run the import below for past
        stays, and check the webhook is registered so new ones arrive on their
        own.
      </p>
    );
  }

  return (
    <p className="mt-3 text-xs text-stone-500">
      Listing {hostawayListingId} · last synced{" "}
      {hostawaySyncedAt.toLocaleString("en-GB", {
        day: "2-digit",
        month: "short",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "UTC",
      })}{" "}
      UTC
    </p>
  );
}

function BookingsCard({
  propertyId,
  hostawayListingId,
  hostawaySyncedAt,
  isLive,
  bookings,
}: {
  propertyId: string;
  hostawayListingId: string | null;
  hostawaySyncedAt: Date | null;
  isLive: boolean;
  bookings: Array<{
    id: string;
    source: string;
    guestName: string;
    checkIn: Date;
    checkOut: Date;
    nights: number;
    grossAmount: unknown;
    netPayout: unknown;
    currency: string;
    status: string;
  }>;
}) {
  return (
    <div className="rounded-lg border border-stone-200 bg-white p-6">
      <div className="flex items-center justify-between gap-4">
        <h3 className="text-base font-medium text-stone-900">Bookings</h3>
        <Link
          href={`/admin/properties/${propertyId}/bookings/new`}
          className="inline-flex items-center rounded-md bg-stone-900 px-3 py-1.5 text-sm font-medium text-white hover:bg-stone-800"
        >
          + Add booking
        </Link>
      </div>
      <p className="mt-1 text-sm text-stone-500">
        Bookings synced from Hostaway land here automatically. You can also
        record direct bookings manually. Importing pulls the last 12 months of
        reservations with their real figures, and replaces any calendar-only
        rows an iCal feed left behind for the same stay.
      </p>
      <SyncState
        hostawayListingId={hostawayListingId}
        hostawaySyncedAt={hostawaySyncedAt}
        isLive={isLive}
      />
      <HostawayImportButton
        action={importHostawayAction.bind(null, propertyId)}
        disabled={!hostawayListingId}
        disabledReason="Set a Hostaway listing ID in Details to import past bookings with their real figures."
      />
      {bookings.length === 0 ? (
        <p className="mt-4 text-sm text-stone-500">
          No bookings yet for this property.
        </p>
      ) : (
        <ul className="mt-4 divide-y divide-stone-100">
          {bookings.map((b) => {
            const isPlaceholder = Number(b.grossAmount) === 0;
            return (
              <li key={b.id}>
                <Link
                  href={`/admin/bookings/${b.id}`}
                  className="-mx-2 flex items-start justify-between gap-4 rounded-md px-2 py-3 hover:bg-stone-50"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-stone-900">{b.guestName}</p>
                    <p className="mt-0.5 text-xs text-stone-500">
                      {SOURCE_LABEL[b.source as keyof typeof SOURCE_LABEL] ??
                        b.source}{" "}
                      ·{" "}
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
                      {b.status !== "CONFIRMED"
                        ? ` · ${b.status.toLowerCase()}`
                        : ""}
                    </p>
                  </div>
                  <p
                    className={`shrink-0 text-right text-sm tabular-nums ${
                      isPlaceholder ? "italic text-amber-700" : "text-stone-900"
                    }`}
                  >
                    {isPlaceholder
                      ? "needs financials →"
                      : `${b.currency} ${Number(b.grossAmount).toLocaleString(
                          "en-GB",
                          { maximumFractionDigits: 0 },
                        )}`}
                  </p>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

// Surfaces the management agreement lifecycle to the operator. Most
// of the time there'll be exactly one row (the auto-issued one);
// older CANCELLED rows are listed under a small "history" line so the
// audit trail is visible without dominating the card. Reissue lives
// on a small button at the top so changing terms before signature is
// a single click.
type AgreementRow = {
  id: string;
  status: "DRAFT" | "SENT" | "SIGNED" | "CANCELLED";
  termMonths: number;
  commissionRate: string;
  earlyExitFee: string;
  earlyExitFeeCurrency: string;
  noticePeriodDays: number;
  signingCapacity: SigningCapacity;
  template: AgreementTemplate;
  reference: string | null;
  startsOn: Date | null;
  generatedAt: Date;
  sentAt: Date | null;
  signedAt: Date | null;
  signedByName: string | null;
  acceptanceReference: string | null;
  documentId: string | null;
  shares: ShareRow[];
};

function AgreementCard({
  propertyId,
  agreements,
  propertySigningCapacity,
}: {
  propertyId: string;
  agreements: AgreementRow[];
  // The property's current capacity, which can differ from the one
  // snapshotted on the agreement if someone corrected it after issue.
  // We show the drift rather than hide it, because the fix is to
  // reissue and the operator needs to know that.
  propertySigningCapacity: SigningCapacity;
}) {
  const current =
    agreements.find((a) => a.status !== "CANCELLED") ?? agreements[0] ?? null;
  const cancelledHistory = agreements.filter((a) => a.status === "CANCELLED");
  const hasOpen =
    !!current && (current.status === "DRAFT" || current.status === "SENT");

  return (
    <div className="rounded-lg border border-stone-200 bg-white p-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h3 className="text-base font-medium text-stone-900">
            {current
              ? AGREEMENT_TEMPLATE_TITLE[current.template]
              : "Management agreement"}
          </h3>
          <p className="mt-1 text-sm text-stone-500">
            Auto-issued on verification; the client accepts it in one click
            through their portal.
            {current?.reference ? ` Reference ${current.reference}.` : ""}
          </p>
        </div>
        <ReissueAgreementButton
          propertyId={propertyId}
          hasOpenAgreement={hasOpen}
        />
      </div>

      {!current ? (
        <p className="mt-5 text-sm text-stone-500">
          No agreement on file. Properties now get one automatically at
          creation, so this one predates that — click reissue above, or “Mark as
          live”, to send the client an agreement.
        </p>
      ) : (
        <div className="mt-5 space-y-4">
          <div className="flex flex-wrap items-center gap-3">
            <span
              className={`inline-flex items-center rounded-full border px-3 py-1 text-xs font-medium uppercase tracking-wider ${AGREEMENT_STATUS_CLASSES[current.status]}`}
            >
              {AGREEMENT_STATUS_LABEL[current.status]}
            </span>
            <span className="text-xs text-stone-500">
              Issued{" "}
              {current.generatedAt.toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "short",
                year: "numeric",
              })}
              {current.signedAt
                ? ` · signed ${current.signedAt.toLocaleDateString("en-GB", {
                    day: "2-digit",
                    month: "short",
                    year: "numeric",
                  })} by ${current.signedByName ?? "(unknown)"}`
                : current.sentAt
                  ? ` · sent ${current.sentAt.toLocaleDateString("en-GB", {
                      day: "2-digit",
                      month: "short",
                    })}`
                  : ""}
            </span>
          </div>
          <dl className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm sm:grid-cols-4">
            {agreementTermSummary({
              template: current.template,
              termMonths: current.termMonths,
              commissionPct: formatCommissionPct(current.commissionRate),
              noticePeriodDays: current.noticePeriodDays,
              earlyExitFeeFormatted: formatMoney(
                current.earlyExitFee,
                current.earlyExitFeeCurrency,
              ),
            }).map((t) => (
              <Term key={t.label} label={t.label} value={t.value} />
            ))}
            <Term
              label="Signed as"
              value={SIGNING_CAPACITY_LABEL[current.signingCapacity]}
            />
            <Term
              label="Start date"
              value={agreementStartDate(current).toLocaleDateString("en-GB", {
                day: "2-digit",
                month: "short",
                year: "numeric",
                timeZone: "UTC",
              })}
            />
          </dl>

          {/* The date is a term of the contract, so it stops being
              ours to edit the moment the client accepts. canSetStartDate
              owns that rule and the server action asks it too, so the
              form cannot be shown where saving would be refused. */}
          {canSetStartDate(current.status).allowed ? (
            <StartDateForm
              agreementId={current.id}
              effectiveStartDate={agreementStartDate(current)}
              isExplicit={hasExplicitStartDate(current)}
            />
          ) : current.status === "SIGNED" ? (
            <p className="text-xs text-stone-500">
              Start date is part of the accepted contract. Reissue the agreement
              to change it.
            </p>
          ) : null}

          {current.signingCapacity !== propertySigningCapacity ? (
            <p className="rounded-md border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900">
              This agreement carries the authority clause for{" "}
              <strong>
                {SIGNING_CAPACITY_LABEL[current.signingCapacity].toLowerCase()}
              </strong>
              , but the property is now set to{" "}
              <strong>
                {SIGNING_CAPACITY_LABEL[propertySigningCapacity].toLowerCase()}
              </strong>
              . Reissue the agreement so the clause matches the paperwork.
            </p>
          ) : null}
          {current.status === "SIGNED" && current.documentId ? (
            <a
              href={`/admin/documents/${current.documentId}/download`}
              target="_blank"
              rel="noopener"
              className="inline-flex items-center text-sm font-medium text-stone-700 underline-offset-2 hover:underline"
            >
              Download signed PDF →
            </a>
          ) : current.status === "SENT" ? (
            <p className="text-xs text-stone-500">
              Client can accept at /client/agreements/{current.id}
            </p>
          ) : null}

          {current.acceptanceReference ? (
            <p className="text-xs text-stone-500">
              Acceptance receipt{" "}
              <span className="font-mono">{current.acceptanceReference}</span>
            </p>
          ) : null}

          {/* Available on unsigned agreements too, which is the point:
              clients ask for this so their advocate can read the
              contract before they accept it. */}
          <SharePanel agreementId={current.id} shares={current.shares} />
        </div>
      )}

      {cancelledHistory.length > 0 ? (
        <p className="mt-4 border-t border-stone-100 pt-3 text-xs text-stone-500">
          {cancelledHistory.length} earlier{" "}
          {cancelledHistory.length === 1 ? "version" : "versions"} cancelled and
          superseded.
        </p>
      ) : null}
    </div>
  );
}

function Term({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt className="text-xs uppercase tracking-wider text-stone-500">
        {label}
      </dt>
      <dd className="mt-1 font-serif text-base text-stone-900">{value}</dd>
    </div>
  );
}
