// "Welcome aboard" — the email the client gets once they accept.
//
// Until this existed, acceptance was the one moment in the agreement
// lifecycle that sent the client nothing. We chase an unsigned
// agreement up to nine times (see reminder-email.ts), and the instant
// they say yes we go quiet: no confirmation, no copy of what they
// signed, no word on what happens next. Of the first fourteen
// acceptances, one client never even had her PDF rendered, because
// the only thing that triggers the render is her opening a page
// nobody ever sent her a link to.
//
// It carries three things, in this order:
//
//   1. Proof. The reference, the acceptance receipt and the date, in
//      their inbox, where they can find it without logging in. This
//      is a contract; the counterparty should hold a record of it.
//   2. What we do next, which differs by letting model and is written
//      from what the platform actually does rather than from what
//      sounds reassuring.
//   3. What they still have to do, if anything — computed from the
//      same checklist the portal shows, because this is the last
//      moment they are guaranteed to be paying attention, and an
//      incomplete one is what stops us paying them.
//
// Best-effort like every other send here: the acceptance is already
// committed and durable by the time this runs, and a mail failure
// must never surface as a failed acceptance.
//
// Env vars, same conventions as notify.ts:
//   RESEND_API_KEY      → real send; absent means log-only
//   RESEND_FROM_CLIENTS → from address, falling back to
//                         RESEND_FROM_OWNERS (its pre-rename name)
//   PUBLIC_SITE_URL     → base for links

import { prisma } from "@/lib/db";
import { logCommunication } from "@/lib/comms";
import { mintCallbackLink } from "@/lib/supabase/magic-link";
import { formatPropertyDisplayName } from "@/lib/format-property";
import { computeSetupChecklist } from "@/lib/client/setup-status";
import type { SetupStepKey } from "@/lib/client/setup-status";
import { listPayoutMethodsFor } from "@/lib/payouts";
import { launchedCityPhrase } from "@/lib/site";
import { AGREEMENT_TEMPLATE_TITLE } from "./template";
import {
  PHOTOGRAPHY_FEE_TWO_PLUS_BEDS_USD,
  PHOTOGRAPHY_FEE_UP_TO_ONE_BED_USD,
} from "./photography";

const DEFAULT_FROM = "Goldstay <hello@goldstay.co.ke>";
const DEFAULT_SITE = "https://goldstay.co.ke";

export type AgreementWelcomeInput = {
  agreementId: string;
  reference: string | null;
  propertyLabel: string;
  isShortTerm: boolean;
  templateTitle: string;
  client: { id: string; email: string; fullName: string };
  // As executed. For a company this reads "Acme Ltd (accepted by Asha
  // Kimani)", which is not the same as the client's name and is the
  // form that appears on the PDF.
  signedByName: string;
  signedAt: Date;
  acceptanceReference: string | null;
  // Setup steps still incomplete, in checklist order. Empty means we
  // can pay them and the email says so.
  outstanding: ReadonlyArray<SetupStepKey>;
};

// What each unfinished step actually asks of the client. Shorter and
// more concrete than the checklist's own descriptions, which are
// written for a page where the form is directly underneath.
//
// Listed rather than read out in a sentence. Two of the three contain
// an "and" of their own, so joining them into prose produced "your
// passport or national ID and a payout method, and a document showing
// the account is yours", where it is genuinely unclear how many
// things are being asked for.
const OUTSTANDING_ASK: Record<SetupStepKey, string> = {
  details: "Your phone number and postal address",
  legal: "A photo of your passport or national ID",
  bank: "A payout method, plus a document showing the account is yours",
};

// Looks up everything the email needs and sends it. Takes an id and
// reads the facts back off the committed row, so the email reports
// what was actually stored rather than what the caller believed.
//
// Swallows everything, so the acceptance action can treat this as
// fire-and-forget.
export async function notifyClientOfAcceptance(input: {
  agreementId: string;
}): Promise<void> {
  try {
    const agreement = await prisma.managementAgreement.findUnique({
      where: { id: input.agreementId },
      select: {
        reference: true,
        signedAt: true,
        signedByName: true,
        acceptanceReference: true,
        template: true,
        property: {
          select: {
            name: true,
            unitNumber: true,
            propertyType: true,
            client: {
              select: {
                id: true,
                email: true,
                fullName: true,
                phone: true,
                address: true,
                entityType: true,
                companyName: true,
              },
            },
          },
        },
      },
    });
    // No signedAt means this ran against a row nobody has accepted,
    // which would welcome someone aboard something they have not
    // agreed to.
    if (!agreement?.signedAt) return;

    const client = agreement.property.client;

    // Reuse the portal's own rule rather than asking the question a
    // second way here. An email that says we are waiting on an ID
    // while the portal shows that step ticked is worse than an email
    // that says nothing.
    const [payoutMethods, kycCounts] = await Promise.all([
      listPayoutMethodsFor(client.id, { includeArchived: false }),
      prisma.document.groupBy({
        by: ["kind"],
        where: {
          clientId: client.id,
          kind: { in: ["ID_DOCUMENT", "PROOF_OF_PAYOUT_ACCOUNT"] },
        },
        _count: { _all: true },
      }),
    ]);
    const countFor = (kind: string) =>
      kycCounts.find((c) => c.kind === kind)?._count._all ?? 0;

    const checklist = computeSetupChecklist({
      client: {
        fullName: client.fullName,
        phone: client.phone,
        address: client.address,
        entityType: client.entityType,
        companyName: client.companyName,
      },
      hasIdDocument: countFor("ID_DOCUMENT") > 0,
      hasProofOfAccount: countFor("PROOF_OF_PAYOUT_ACCOUNT") > 0,
      payoutMethodCount: payoutMethods.length,
    });

    await sendAgreementWelcomeEmail({
      agreementId: input.agreementId,
      reference: agreement.reference,
      propertyLabel: formatPropertyDisplayName(
        agreement.property.name,
        agreement.property.unitNumber,
      ),
      isShortTerm: agreement.property.propertyType === "SHORT_TERM",
      templateTitle: AGREEMENT_TEMPLATE_TITLE[agreement.template],
      client: { id: client.id, email: client.email, fullName: client.fullName },
      signedByName: agreement.signedByName ?? client.fullName,
      signedAt: agreement.signedAt,
      acceptanceReference: agreement.acceptanceReference,
      outstanding: checklist.steps.filter((s) => !s.done).map((s) => s.key),
    });
  } catch (err) {
    console.error("[agreement-welcome] notify failed", err);
  }
}

// Same ok/delivered split as every other sender here: `ok` means
// nothing failed, `delivered` means Resend accepted it. They diverge
// when RESEND_API_KEY is absent and the send is a no-op.
export async function sendAgreementWelcomeEmail(
  input: AgreementWelcomeInput,
): Promise<{ ok: boolean; delivered: boolean; reason?: string }> {
  const apiKey = process.env.RESEND_API_KEY;
  const from =
    process.env.RESEND_FROM_CLIENTS ||
    process.env.RESEND_FROM_OWNERS ||
    DEFAULT_FROM;
  const siteUrl = process.env.PUBLIC_SITE_URL || DEFAULT_SITE;

  const agreementPath = `/client/agreements/${input.agreementId}`;

  // Signed in on arrival, for the same reason the issued email mints
  // one: the plain deep link bounces a signed-out client to /login
  // without carrying the destination, and the thing we are sending
  // them to is a download button.
  let link = `${siteUrl}${agreementPath}`;
  try {
    const minted = await mintCallbackLink({
      email: input.client.email,
      siteUrl,
      next: agreementPath,
    });
    if (minted) link = minted;
  } catch (err) {
    console.warn("[agreement-welcome] link generation failed", err);
  }

  const { subject, text, html } = renderAgreementWelcomeEmail({
    ...input,
    link,
    accountUrl: `${siteUrl}/client/account`,
  });

  if (!apiKey) {
    console.log(
      `[agreement-welcome] would send to ${input.client.email}\n${text}`,
    );
    await mirrorToComms(input, "QUEUED", null, subject);
    return { ok: true, delivered: false, reason: "logged-only" };
  }

  try {
    const { Resend } = await import("resend");
    const resend = new Resend(apiKey);
    const result = await resend.emails.send({
      from,
      to: [input.client.email],
      subject,
      text,
      html,
    });
    await mirrorToComms(
      input,
      "SENT",
      (result?.data?.id as string | undefined) ?? null,
      subject,
    );
    return { ok: true, delivered: true };
  } catch (err) {
    console.error("[agreement-welcome] Resend send failed", err);
    await mirrorToComms(input, "FAILED", null, subject);
    return { ok: false, delivered: false, reason: "send-failed" };
  }
}

// Mirror into CommunicationLog so the client detail page shows it
// under "Communications". Swallows its own errors: bookkeeping must
// never make a successful send look failed. No actor — the client
// triggered this by accepting, so attributing it to an admin would
// put a name against something nobody at Goldstay did.
async function mirrorToComms(
  input: AgreementWelcomeInput,
  status: "QUEUED" | "SENT" | "FAILED",
  providerId: string | null,
  subject: string,
): Promise<void> {
  try {
    await logCommunication({
      clientId: input.client.id,
      channel: "EMAIL",
      direction: "OUTBOUND",
      subject,
      status,
      providerId,
      actor: null,
    });
  } catch (err) {
    console.warn("[agreement-welcome] logCommunication failed", err);
  }
}

export type RenderedWelcomeEmail = {
  subject: string;
  text: string;
  html: string;
};

// Pure, so the wording can be asserted on without a Resend key or a
// database. Property names are operator free text, and one called
// "Ochieng & Sons <Westlands>" must not be able to break the markup
// of an email we send on their behalf.
export function renderAgreementWelcomeEmail(
  input: AgreementWelcomeInput & { link: string; accountUrl: string },
): RenderedWelcomeEmail {
  return {
    // Distinct from every other agreement subject on purpose. "Your
    // management agreement for X" is the issue email and four of the
    // nine reminders echo it, so a client with that thread in their
    // inbox needs to see at a glance that this one is the good news.
    subject: `Welcome aboard · ${input.propertyLabel}`,
    text: renderText(input),
    html: renderHtml(input),
  };
}

// The three things we do next, by letting model. Written from what
// the platform actually does: bookings and leases land in the portal
// as they happen, and the statement date is clause 5.3 of the
// contract they have just accepted rather than a number picked here.
function nextSteps(isShortTerm: boolean): string[] {
  const shared =
    "By the 5th of each month we send you a statement for the month before and settle what is due to you.";

  return isShortTerm
    ? [
        "We get the property photographed if it needs it, build the listing and put it on the booking channels.",
        "Every booking shows up in your portal as it comes in, with the revenue behind it, so you are not waiting until month end to see how it is doing.",
        shared,
      ]
    : [
        "We market the property, find and vet a tenant, and handle the lease and the rent collection from there.",
        "The tenancy and every payment against it show up in your portal, so you can see where things stand without having to ask.",
        shared,
      ];
}

// Said here rather than left to the first payout. It is in the
// contract they just accepted, but a deduction nobody mentioned is
// the kind of thing that costs more trust than the sum involved. The
// figures come from the rate card the agreement itself prints, so the
// two cannot drift apart.
const PHOTOGRAPHY_NOTE = `One thing worth flagging: if the property needs photography, that is USD ${PHOTOGRAPHY_FEE_UP_TO_ONE_BED_USD} for a studio or one-bedroom and USD ${PHOTOGRAPHY_FEE_TWO_PLUS_BEDS_USD} for two bedrooms or more, taken out of your first payout rather than invoiced.`;

function renderText(
  input: AgreementWelcomeInput & { link: string; accountUrl: string },
): string {
  const record = [
    `Agreement: ${input.templateTitle}`,
    ...(input.reference ? [`Reference: ${input.reference}`] : []),
    `Accepted by: ${input.signedByName}`,
    `On: ${formatSignedAt(input.signedAt)}`,
    ...(input.acceptanceReference
      ? [`Acceptance receipt: ${input.acceptanceReference}`]
      : []),
  ];

  const outstanding =
    input.outstanding.length > 0
      ? [
          "Still to do at your end",
          "",
          "Before we can pay you we need:",
          ...input.outstanding.map((k) => `  • ${OUTSTANDING_ASK[k]}`),
          "",
          "It takes a couple of minutes:",
          input.accountUrl,
        ]
      : [
          "There is nothing else we need from you — your details, your ID",
          "and your payout account are all on file, so your first statement",
          "can be settled as soon as there is something to settle.",
        ];

  return [
    `Hi ${firstNameOf(input.client.fullName)},`,
    "",
    `That is signed, and the contract side of this is done. ${input.propertyLabel} is ours to look after from today.`,
    "",
    "For your records",
    "",
    ...record,
    "",
    "Your countersigned copy is in your portal whenever you want it:",
    input.link,
    "",
    "What happens now",
    "",
    ...nextSteps(input.isShortTerm),
    ...(input.isShortTerm ? ["", PHOTOGRAPHY_NOTE] : []),
    "",
    ...outstanding,
    "",
    "If anything at all is unclear, reply to this email and you will reach",
    "a real person at Goldstay. We answer within one business day.",
    "",
    "Welcome aboard.",
    "",
    "Best,",
    "The Goldstay team",
  ].join("\n");
}

function renderHtml(
  input: AgreementWelcomeInput & { link: string; accountUrl: string },
): string {
  const recordRows = [
    ["Agreement", input.templateTitle],
    ...(input.reference ? [["Reference", input.reference]] : []),
    ["Accepted by", input.signedByName],
    ["On", formatSignedAt(input.signedAt)],
    ...(input.acceptanceReference
      ? [["Acceptance receipt", input.acceptanceReference]]
      : []),
  ]
    .map(
      ([label, value]) =>
        `<tr><td style="color:#78716c;font-size:13px;padding:2px 16px 2px 0;vertical-align:top;white-space:nowrap">${escapeHtml(label!)}</td><td style="color:#44403c;font-size:13px;padding:2px 0">${escapeHtml(value!)}</td></tr>`,
    )
    .join("");

  const steps = nextSteps(input.isShortTerm)
    .map((s) => `<li style="margin:0 0 10px 0">${escapeHtml(s)}</li>`)
    .join("");

  const photography = input.isShortTerm
    ? `<p style="color:#78716c;font-size:13px;line-height:1.55;margin:16px 0 0 0">${escapeHtml(PHOTOGRAPHY_NOTE)}</p>`
    : "";

  const outstanding =
    input.outstanding.length > 0
      ? `<div style="margin:32px 0 0 0;border:1px solid #fde68a;background:#fffbeb;border-radius:8px;padding:20px">
                  <p style="color:#78350f;font-weight:600;font-size:15px;margin:0">Still to do at your end</p>
                  <p style="color:#78350f;line-height:1.55;margin:8px 0 0 0">Before we can pay you we need:</p>
                  <ul style="color:#78350f;line-height:1.55;margin:8px 0 0 0;padding-left:20px">${input.outstanding
                    .map(
                      (k) =>
                        `<li style="margin:0 0 4px 0">${escapeHtml(OUTSTANDING_ASK[k])}</li>`,
                    )
                    .join("")}</ul>
                  <p style="margin:16px 0 0 0"><a href="${escapeAttr(input.accountUrl)}" style="color:#78350f;font-weight:600">Finish my setup &rarr;</a></p>
                </div>`
      : `<p style="color:#44403c;line-height:1.55;margin:32px 0 0 0">There is nothing else we need from you &mdash; your details, your ID and your payout account are all on file, so your first statement can be settled as soon as there is something to settle.</p>`;

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;background:#fafaf9;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Helvetica,Arial,sans-serif;color:#1c1917">
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#fafaf9;padding:40px 16px">
      <tr>
        <td align="center">
          <table role="presentation" width="560" cellspacing="0" cellpadding="0" style="max-width:560px;background:#ffffff;border:1px solid #e7e5e4;border-radius:12px;padding:40px">
            <tr>
              <td>
                <p style="font-size:18px;font-family:Georgia,'Times New Roman',serif;color:#1c1917;margin:0 0 4px 0">Goldstay<span style="color:#b91c1c">.</span></p>
                <h1 style="font-size:24px;font-family:Georgia,'Times New Roman',serif;color:#1c1917;margin:24px 0 0 0;font-weight:normal">Welcome aboard, ${escapeHtml(firstNameOf(input.client.fullName))}.</h1>
                <p style="color:#44403c;line-height:1.55;margin:16px 0 0 0">That is signed, and the contract side of this is done. <strong>${escapeHtml(input.propertyLabel)}</strong> is ours to look after from today.</p>
                <div style="margin:24px 0 0 0;border:1px solid #e7e5e4;border-radius:8px;padding:16px 20px">
                  <table role="presentation" cellspacing="0" cellpadding="0">${recordRows}</table>
                </div>
                <p style="margin:24px 0 0 0;text-align:center"><a href="${escapeAttr(input.link)}" style="background:#1c1917;color:#ffffff;text-decoration:none;padding:14px 28px;border-radius:6px;font-weight:600;font-size:15px;display:inline-block">Download my signed copy &rarr;</a></p>
                <p style="font-size:17px;font-family:Georgia,'Times New Roman',serif;color:#1c1917;margin:36px 0 0 0">What happens now</p>
                <ul style="color:#44403c;line-height:1.55;margin:12px 0 0 0;padding-left:20px">${steps}</ul>
                ${photography}
                ${outstanding}
                <p style="color:#78716c;font-size:13px;line-height:1.55;margin:32px 0 0 0;border-top:1px solid #e7e5e4;padding-top:24px">If anything at all is unclear, reply to this email and you&rsquo;ll reach a real person at Goldstay. We answer within one business day.</p>
                <p style="color:#a8a29e;font-size:12px;margin:24px 0 0 0">Goldstay &middot; Premium property management in ${launchedCityPhrase()}</p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </body>
</html>`;
}

// Nairobi, not UTC. A client in Mombasa reading "22:40 on the 2nd"
// about a click they made at 01:40 on the 3rd would reasonably
// wonder whose acceptance this is.
function formatSignedAt(signedAt: Date): string {
  return signedAt.toLocaleString("en-GB", {
    dateStyle: "long",
    timeStyle: "short",
    timeZone: "Africa/Nairobi",
  });
}

function firstNameOf(fullName: string): string {
  return fullName.split(/\s+/)[0] || "there";
}

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function escapeAttr(s: string): string {
  return escapeHtml(s);
}
