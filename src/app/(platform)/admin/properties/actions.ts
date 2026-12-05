"use server";

import {
  isPropertyType,
  isPropertyTypeAvailableIn,
  PROPERTY_TYPE_LABEL,
} from "@/lib/property-type";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import {
  AgreementStatus,
  Country,
  PropertyStatus,
  type PropertyType,
} from "@prisma/client";
import { prisma } from "@/lib/db";
import { currentAuditActor, requireRole } from "@/lib/auth";
import { PropertyInput } from "@/lib/validation/schemas";
import { flattenZodErrors } from "@/lib/validation/preprocessors";
import {
  AGREEMENT_ISSUE_PROPERTY_SELECT,
  issueAgreementForProperty,
} from "@/lib/agreements/issue";
import { notifyClientOfAgreement } from "@/lib/agreements/notify";
import { decidePropertyGoLive } from "@/lib/properties/go-live";
import { checkRentalModelChange } from "@/lib/properties/rental-model-change";
import {
  checkPropertyDeletable,
  describeDeletionBlockers,
  loadPropertyActivity,
} from "@/lib/properties/deletable";
import { recordAudit } from "@/lib/audit";
import { formatPropertyDisplayName } from "@/lib/format-property";

export type PropertyActionResult =
  | { ok: true; propertyId: string }
  | { ok: false; error: string; fieldErrors?: Record<string, string> };

function fromForm(formData: FormData) {
  return {
    clientId: String(formData.get("clientId") ?? ""),
    name: String(formData.get("name") ?? ""),
    unitNumber: String(formData.get("unitNumber") ?? ""),
    city: String(formData.get("city") ?? ""),
    neighbourhood: String(formData.get("neighbourhood") ?? ""),
    address: String(formData.get("address") ?? ""),
    description: String(formData.get("description") ?? ""),
    bedrooms: String(formData.get("bedrooms") ?? ""),
    bathrooms: String(formData.get("bathrooms") ?? ""),
    sizeSqm: String(formData.get("sizeSqm") ?? ""),
    status: String(formData.get("status") ?? "ONBOARDING"),
    propertyType: String(formData.get("propertyType") ?? "LONG_TERM"),
    signingCapacity: String(
      formData.get("signingCapacity") ?? "REGISTERED_OWNER",
    ),
    // Schedule 1 of the short-let agreement.
    maxOccupancy: String(formData.get("maxOccupancy") ?? ""),
    startupCostsBudget: String(formData.get("startupCostsBudget") ?? ""),
    operatingReserve: String(formData.get("operatingReserve") ?? ""),
    cleaningFeePerStay: String(formData.get("cleaningFeePerStay") ?? ""),
    // An unticked checkbox submits nothing at all, so absence is false.
    ownCleaner: formData.get("ownCleaner") === "true",
    launchedAt: String(formData.get("launchedAt") ?? ""),
    hostawayListingId: String(formData.get("hostawayListingId") ?? ""),
  };
}

export async function createPropertyAction(
  _prev: PropertyActionResult | null,
  formData: FormData,
): Promise<PropertyActionResult> {
  const actor = await currentAuditActor();

  const parsed = PropertyInput.safeParse(fromForm(formData));
  if (!parsed.success) {
    return {
      ok: false,
      error: "Please fix the highlighted fields.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  // Country is inherited from the client so we don't ask for it twice.
  const client = await prisma.client.findUnique({
    where: { id: parsed.data.clientId },
    select: { country: true },
  });
  if (!client) {
    return { ok: false, error: "Client not found." };
  }

  // Tenant finding is drafted against Kenyan law and has no Ghanaian
  // equivalent; see isPropertyTypeAvailableIn. Caught here rather
  // than in the Zod schema because the rule depends on the client's
  // country, which the form does not carry.
  if (
    !isPropertyTypeAvailableIn(
      parsed.data.propertyType,
      client.country as "KE" | "GH",
    )
  ) {
    return {
      ok: false,
      error:
        "Tenant finding is only available for Kenyan clients. Ghana has no tenant-finding agreement yet.",
      fieldErrors: { propertyType: "Not available in this market." },
    };
  }

  try {
    // Business rule (current): a property is rented out as a whole,
    // never sub-divided. We still keep the Unit table because Lease
    // FKs into it, so we auto-create one implicit unit per property
    // and treat it as the property itself everywhere in the UI. If
    // we ever rent out subparts (a building, a compound) we flip
    // back to the per-unit flow without a migration.
    //
    // The management agreement is issued here too, rather than behind
    // a button, because it gates the property going live and an
    // agreement nobody remembered to send is a property that silently
    // never launches. Atomic on purpose: a property with no agreement
    // is an invalid state, not a stage.
    const issued = await prisma.$transaction(async (tx) => {
      const property = await tx.property.create({
        data: {
          ...parsed.data,
          country: client.country as Country,
          // A property that has just been created cannot have an
          // accepted agreement, so it can never legitimately start
          // life as ACTIVE. Pinning it here means the agreement gate
          // cannot be sidestepped by creating the property live.
          status: PropertyStatus.ONBOARDING,
        },
      });
      await tx.unit.create({
        data: {
          propertyId: property.id,
          label: "Whole property",
          bedrooms: property.bedrooms,
          bathrooms: property.bathrooms,
          sizeSqm: property.sizeSqm,
        },
      });
      return {
        property,
        agreement: await issueAgreementForProperty(tx, property),
      };
    });
    const created = issued.property;
    await recordAudit({
      actor,
      entity: "PROPERTY",
      entityId: created.id,
      action: "property.created",
      summary: `Property ${formatPropertyDisplayName(created.name, created.unitNumber)} created`,
      metadata: {
        clientId: created.clientId,
        country: created.country,
        propertyType: created.propertyType,
      },
    });
    await recordAudit({
      actor,
      entity: "AGREEMENT",
      entityId: issued.agreement.id,
      action: "agreement.issued",
      summary: `Management agreement issued`,
      metadata: { propertyId: created.id },
    });
    // Awaited rather than detached so a Resend timeout can't outlive
    // the request on Vercel. Never throws — see notifyClientOfAgreement.
    await notifyClientOfAgreement({
      agreementId: issued.agreement.id,
      reference: issued.agreement.reference,
      propertyId: created.id,
      actor,
    });
    revalidatePath("/admin");
    revalidatePath("/admin/properties");
    revalidatePath(`/admin/clients/${parsed.data.clientId}`);
    // The client now has an agreement waiting, so their dashboard and
    // notification bell are stale until this lands.
    revalidatePath("/client");
    redirect(`/admin/properties/${created.id}`);
  } catch (e) {
    if ((e as { digest?: string }).digest?.startsWith("NEXT_REDIRECT")) {
      throw e;
    }
    return { ok: false, error: "Could not save the property. Please retry." };
  }
}

export async function updatePropertyAction(
  propertyId: string,
  _prev: PropertyActionResult | null,
  formData: FormData,
): Promise<PropertyActionResult> {
  const actor = await currentAuditActor();

  const parsed = PropertyInput.safeParse(fromForm(formData));
  if (!parsed.success) {
    return {
      ok: false,
      error: "Please fix the highlighted fields.",
      fieldErrors: flattenZodErrors(parsed.error),
    };
  }

  try {
    // Rental model does not move through this form. Switching it
    // rewrites the snapshotted commission rate on any open management
    // agreement and changes how every future booking is treated by
    // the statement aggregator, so it goes through
    // changeRentalModelAction below, which reissues the agreement as
    // part of the switch. The form renders a read-only display in
    // edit mode, and we pin it server-side too so a direct POST or a
    // stale form payload can't slip a switch past the reissue.
    const existing = await prisma.property.findUnique({
      where: { id: propertyId },
      select: { propertyType: true, status: true },
    });
    if (!existing) {
      return { ok: false, error: "Property not found." };
    }

    // Status is owned by the lifecycle actions below, not this form.
    // The form only submits a hidden input echoing the current value,
    // but that made the edit path a way to set ACTIVE directly and
    // skip the agreement gate entirely with one crafted POST. Pin it
    // to the stored value, exactly as we already do for propertyType.
    const {
      clientId: _ignored,
      propertyType: _attempted,
      status: _lifecycleOwned,
      ...rest
    } = parsed.data;
    const updated = await prisma.property.update({
      where: { id: propertyId },
      data: {
        ...rest,
        propertyType: existing.propertyType,
        status: existing.status,
      },
    });
    await recordAudit({
      actor,
      entity: "PROPERTY",
      entityId: propertyId,
      action: "property.updated",
      summary: `Property ${formatPropertyDisplayName(updated.name, updated.unitNumber)} updated`,
    });
    revalidatePath("/admin");
    revalidatePath("/admin/properties");
    revalidatePath(`/admin/properties/${propertyId}`);
    revalidatePath(`/admin/clients/${parsed.data.clientId}`);
    return { ok: true, propertyId };
  } catch {
    return { ok: false, error: "Could not save changes. Please retry." };
  }
}

// ──────────────────────────────────────────────────────────────────
// Lifecycle transitions
//
// Status is not a free-form field. The only paths in/out of ACTIVE
// are the two actions below: a human marks the property live once the
// client has accepted its management agreement, or marks it exited
// when it leaves the portfolio. Both are guarded server-side so the
// UI buttons can't be replayed to skip the rules.
// ──────────────────────────────────────────────────────────────────

export type LifecycleResult =
  | { ok: true; stage: "agreement_issued" | "went_live" | "exited" }
  | { ok: false; error: string };

export async function markPropertyLiveAction(
  propertyId: string,
): Promise<LifecycleResult> {
  const actor = await currentAuditActor();

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: {
      ...AGREEMENT_ISSUE_PROPERTY_SELECT,
      status: true,
      clientId: true,
      name: true,
      unitNumber: true,
    },
  });
  if (!property) return { ok: false, error: "Property not found." };
  if (property.status !== PropertyStatus.ONBOARDING) {
    return {
      ok: false,
      error: "Only onboarding properties can be marked as live.",
    };
  }

  // The document check that used to live here is gone. It required
  // "at least one document (title deed, sale agreement, lease)"
  // before a property could be verified, which is the same
  // prove-you-own-it demand we removed from the client portal — and
  // it was satisfiable by uploading any file at all, so it was never
  // really checking ownership.
  //
  // What gates the property now is the client's acceptance of the
  // management agreement, which is where authority to let is
  // actually recorded.
  const agreements = await prisma.managementAgreement.findMany({
    where: { propertyId, status: { not: AgreementStatus.CANCELLED } },
    select: { status: true },
  });

  const decision = decidePropertyGoLive({
    agreementStatuses: agreements.map((a) => a.status),
  });

  if (decision.kind === "blocked") {
    return { ok: false, error: decision.reason };
  }

  // Recovery path, not a workflow step. Properties created from here
  // on get their agreement at creation, so only ones predating that
  // arrive with none — and they would otherwise be permanently
  // unlaunchable, since launching needs an acceptance and there is
  // nothing to accept. Issue one and stop.
  if (decision.kind === "issue_agreement") {
    const agreement = await prisma.$transaction((tx) =>
      issueAgreementForProperty(tx, property),
    );
    await recordAudit({
      actor,
      entity: "AGREEMENT",
      entityId: agreement.id,
      action: "agreement.issued",
      summary: `Management agreement issued`,
      metadata: { propertyId, reason: "backfill-on-launch" },
    });
    await notifyClientOfAgreement({
      agreementId: agreement.id,
      reference: agreement.reference,
      propertyId,
      actor,
    });
    revalidateAfterLifecycle(propertyId, property.clientId);
    return { ok: true, stage: "agreement_issued" };
  }

  // The client has accepted. Now it can go live.
  await prisma.property.update({
    where: { id: propertyId },
    data: { status: PropertyStatus.ACTIVE },
  });
  await recordAudit({
    actor,
    entity: "PROPERTY",
    entityId: propertyId,
    action: "property.verified",
    summary: `Property marked active`,
    metadata: { clientId: property.clientId },
  });
  revalidateAfterLifecycle(propertyId, property.clientId);
  return { ok: true, stage: "went_live" };
}

function revalidateAfterLifecycle(propertyId: string, clientId: string): void {
  revalidatePath("/admin");
  revalidatePath("/admin/properties");
  revalidatePath(`/admin/properties/${propertyId}`);
  revalidatePath(`/admin/clients/${clientId}`);
  revalidatePath("/client");
}

export async function markPropertyExitedAction(
  propertyId: string,
): Promise<LifecycleResult> {
  const actor = await currentAuditActor();

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: { status: true, clientId: true },
  });
  if (!property) return { ok: false, error: "Property not found." };
  if (property.status === PropertyStatus.EXITED) {
    return { ok: false, error: "Property is already marked as exited." };
  }

  await prisma.property.update({
    where: { id: propertyId },
    data: { status: PropertyStatus.EXITED },
  });
  await recordAudit({
    actor,
    entity: "PROPERTY",
    entityId: propertyId,
    action: "property.exited",
    summary: `Property marked exited`,
    metadata: { clientId: property.clientId },
  });
  revalidateAfterLifecycle(propertyId, property.clientId);
  return { ok: true, stage: "exited" };
}

// ──────────────────────────────────────────────────────────────────
// Rental model
//
// Its own action rather than a field on the edit form, for the same
// reason status is: switching it is not an edit, it is a change of
// contract. The agreement is reissued on the new terms as part of the
// switch, so a property can never sit on a model its contract does
// not describe.
//
// Before this existed the model was fixed at creation and the only
// way to correct a wrong pick was to create the property again, which
// is why Denis Gardens D601 is in the database twice.
// ──────────────────────────────────────────────────────────────────

export type RentalModelResult =
  | { ok: true; propertyId: string; from: PropertyType; to: PropertyType }
  | { ok: false; error: string };

export async function changeRentalModelAction(
  propertyId: string,
  nextType: string,
): Promise<RentalModelResult> {
  const actor = await currentAuditActor();

  if (!isPropertyType(nextType)) {
    return { ok: false, error: "Unknown rental model." };
  }

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: {
      ...AGREEMENT_ISSUE_PROPERTY_SELECT,
      clientId: true,
      status: true,
      name: true,
      unitNumber: true,
      agreements: { select: { status: true } },
      _count: { select: { bookings: true } },
      units: { select: { _count: { select: { leases: true } } } },
    },
  });
  if (!property) return { ok: false, error: "Property not found." };

  // Same derivation the detail page and the go-live guard use, so the
  // consequences quoted in the dialog match what actually happens.
  const liveAgreements = property.agreements.filter(
    (a) => a.status !== AgreementStatus.CANCELLED,
  );
  const agreementStage =
    liveAgreements.length === 0
      ? ("none" as const)
      : liveAgreements.some((a) => a.status === AgreementStatus.SIGNED)
        ? ("accepted" as const)
        : ("awaiting_acceptance" as const);

  const check = checkRentalModelChange({
    from: property.propertyType,
    to: nextType,
    country: property.country,
    bookingCount: property._count.bookings,
    leaseCount: property.units.reduce((n, u) => n + u._count.leases, 0),
    agreementStage,
    status: property.status,
  });
  if (!check.allowed) return { ok: false, error: check.reason };

  const from = property.propertyType;

  // One transaction: the property must never be readable on the new
  // model while its agreement still quotes the old terms.
  const agreement = await prisma.$transaction(async (tx) => {
    await tx.property.update({
      where: { id: propertyId },
      data: { propertyType: nextType },
    });
    await tx.managementAgreement.updateMany({
      where: {
        propertyId,
        status: { in: [AgreementStatus.DRAFT, AgreementStatus.SENT] },
      },
      data: { status: AgreementStatus.CANCELLED },
    });
    // Issued off the new model, not the row we read above. A SIGNED
    // agreement is deliberately left SIGNED: it is the record of what
    // was actually agreed, and this new one supersedes it rather than
    // pretending it never happened.
    return issueAgreementForProperty(tx, {
      ...property,
      propertyType: nextType,
    });
  });

  await recordAudit({
    actor,
    entity: "PROPERTY",
    entityId: propertyId,
    action: "property.rental_model_changed",
    summary: `Rental model changed from ${PROPERTY_TYPE_LABEL[from]} to ${PROPERTY_TYPE_LABEL[nextType]}`,
    metadata: {
      clientId: property.clientId,
      from,
      to: nextType,
      agreementId: agreement.id,
      supersededSignedAgreement: agreementStage === "accepted",
    },
  });
  await recordAudit({
    actor,
    entity: "AGREEMENT",
    entityId: agreement.id,
    action: "agreement.reissued",
    summary: `Management agreement reissued for ${PROPERTY_TYPE_LABEL[nextType]}`,
    metadata: { propertyId, reason: "rental-model-changed" },
  });

  // The client is holding a contract we have just cancelled, so this
  // is not optional. Never throws; see notifyClientOfAgreement.
  await notifyClientOfAgreement({
    agreementId: agreement.id,
    reference: agreement.reference,
    propertyId,
    actor,
  });

  revalidateAfterLifecycle(propertyId, property.clientId);
  revalidatePath(`/client/properties/${propertyId}`);
  return { ok: true, propertyId, from, to: nextType };
}

// ---------------------------------------------------------------------
// Deleting a property outright
// ---------------------------------------------------------------------

export type DeletePropertyResult =
  | { ok: true; label: string; clientId: string }
  | { ok: false; error: string };

// Permanently remove a property that never managed anything.
//
// Archiving is the right answer for a property we actually ran, and
// it stays the default. This is for the other kind: the same flat
// entered twice, a test row, an onboarding abandoned on screen one.
// Archiving those does not tidy anything, it moves them somewhere
// quieter and they resurface every time someone opens the archive.
//
// The eligibility rule is re-read here rather than trusted from the
// page, because the page was rendered at some point in the past and
// a booking may have landed since. checkPropertyDeletable owns the
// definition and both callers ask it.
//
// SUPER_ADMIN only. Every other destructive action in this codebase
// is reversible, and this one is not.
export async function deletePropertyAction(
  propertyId: string,
  typedName: string,
): Promise<DeletePropertyResult> {
  const admin = await requireRole("property.delete");
  const actor = { adminId: admin.id, email: admin.email };

  const property = await prisma.property.findUnique({
    where: { id: propertyId },
    select: {
      id: true,
      name: true,
      unitNumber: true,
      city: true,
      country: true,
      status: true,
      clientId: true,
      createdAt: true,
      client: { select: { fullName: true } },
    },
  });
  if (!property) return { ok: false, error: "Property not found." };

  const label = formatPropertyDisplayName(property.name, property.unitNumber);

  // Typed confirmation. The dialog already asks, but a dialog is one
  // keystroke away from dismissed and the list of properties is full
  // of near-identical names — which is precisely why the duplicates
  // this feature deletes exist in the first place.
  if (typedName.trim() !== property.name.trim()) {
    return {
      ok: false,
      error: `Type the property name exactly — "${property.name}" — to confirm.`,
    };
  }

  const activity = await loadPropertyActivity(propertyId);
  if (!activity) return { ok: false, error: "Property not found." };

  const check = checkPropertyDeletable(activity);
  if (!check.deletable) {
    return {
      ok: false,
      error: `This property has ${describeDeletionBlockers(check.blockers)}, so it can only be archived.`,
    };
  }

  // Written before the delete, not after. recordAudit is a database
  // write that can fail, and a property deleted with no trace of who
  // did it is the one outcome this feature must not produce.
  //
  // Filed against the client, because the property id it describes is
  // about to stop resolving and nobody would ever find the row again.
  // The snapshot in the metadata is all that will be left.
  await recordAudit({
    actor,
    entity: "CLIENT",
    entityId: property.clientId,
    action: "property.deleted",
    summary: `Property "${label}" deleted permanently — no bookings, money or signed agreement against it`,
    metadata: {
      propertyId,
      name: property.name,
      unitNumber: property.unitNumber,
      city: property.city,
      country: property.country,
      status: property.status,
      createdAt: property.createdAt.toISOString(),
      clientName: property.client.fullName,
    },
  });

  await prisma.$transaction([
    // Notes and human-raised open tasks both block deletion, so what
    // is left here is completed work and the reminder ladder's own
    // chase tasks — all of it pinned to something about to stop
    // existing. Nothing renders them once the property is gone, and
    // an open "WhatsApp them about the unsigned agreement" task for a
    // property that no longer exists would arrive every week forever.
    prisma.task.deleteMany({
      where: { entity: "PROPERTY", entityId: propertyId },
    }),
    // Everything hanging off the property — units, the unsigned
    // agreement and its shares and reminders, the handbook — is
    // ON DELETE CASCADE in the schema, so this one statement is the
    // whole deletion. Audit rows are not: they outlive the property
    // on purpose.
    prisma.property.delete({ where: { id: propertyId } }),
  ]);

  revalidateAfterLifecycle(propertyId, property.clientId);
  revalidatePath("/admin/archive");
  return { ok: true, label, clientId: property.clientId };
}
