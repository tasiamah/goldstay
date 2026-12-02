import { describe, expect, it } from "vitest";
import { renderAgreementWelcomeEmail } from "./welcome-email";
import {
  PHOTOGRAPHY_FEE_TWO_PLUS_BEDS_USD,
  PHOTOGRAPHY_FEE_UP_TO_ONE_BED_USD,
} from "./photography";

const base = {
  agreementId: "agr_1",
  reference: "GS-2026-014",
  propertyLabel: "Riverside Apartments 4B",
  isShortTerm: true,
  templateTitle: "Short-let property management agreement",
  client: {
    id: "cl_1",
    email: "asha@example.com",
    fullName: "Asha Wanjiru",
  },
  signedByName: "Asha Wanjiru",
  signedAt: new Date("2026-09-06T08:29:00Z"),
  acceptanceReference: "GS-A-7F3K2Q",
  outstanding: [] as const,
  link: "https://goldstay.co.ke/auth/callback?token_hash=abc&next=%2Fclient",
  accountUrl: "https://goldstay.co.ke/client/account",
};

describe("renderAgreementWelcomeEmail", () => {
  it("is distinguishable from the issue email and the reminders", () => {
    // Nine of the other emails in this flow lead with "Your management
    // agreement". Sitting in the same thread, this one has to read as
    // the good news from the inbox list alone.
    expect(renderAgreementWelcomeEmail(base).subject).toBe(
      "Welcome aboard · Riverside Apartments 4B",
    );
  });

  it("greets the client by first name only", () => {
    const { text, html } = renderAgreementWelcomeEmail(base);
    expect(text).toContain("Hi Asha,");
    expect(html).toContain("Welcome aboard, Asha.");
  });

  it("falls back to a greeting when the name is unusable", () => {
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      client: { ...base.client, fullName: "   " },
    });
    expect(text).toContain("Hi there,");
  });

  it("carries the acceptance record so the inbox copy stands alone", () => {
    // The point of the email is that the client holds proof without
    // having to log in. If this is all they kept, it should still
    // answer what was accepted, by whom and when.
    const { text, html } = renderAgreementWelcomeEmail(base);
    for (const body of [text, html]) {
      expect(body).toContain("Short-let property management agreement");
      expect(body).toContain("GS-2026-014");
      expect(body).toContain("GS-A-7F3K2Q");
      expect(body).toContain("Asha Wanjiru");
    }
  });

  it("reports the acceptance time in Nairobi, not UTC", () => {
    // 08:29 UTC is 11:29 in Nairobi. A client reading a UTC timestamp
    // for a click they made over lunch would wonder whose it was.
    const { text } = renderAgreementWelcomeEmail(base);
    expect(text).toContain("11:29");
  });

  it("omits records we do not have rather than printing null", () => {
    // Agreements predating references, and acceptances from before
    // receipts were minted.
    const { text, html } = renderAgreementWelcomeEmail({
      ...base,
      reference: null,
      acceptanceReference: null,
    });
    expect(text).not.toContain("null");
    expect(html).not.toContain("null");
    expect(text).not.toContain("Reference:");
    expect(text).not.toContain("Acceptance receipt:");
  });

  it("distinguishes the executing name from the client's name", () => {
    // A company accepts as "Acme Ltd (accepted by Asha)", and that is
    // the form printed on the PDF this email links to.
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      signedByName: "Acme Holdings Ltd (accepted by Asha Wanjiru)",
    });
    expect(text).toContain(
      "Accepted by: Acme Holdings Ltd (accepted by Asha Wanjiru)",
    );
  });

  it("links to the signed copy in both halves", () => {
    const { text, html } = renderAgreementWelcomeEmail(base);
    expect(text).toContain(base.link);
    // Ampersands in the query string have to be entity-encoded in the
    // href or the token_hash param is silently truncated by strict
    // clients — the exact failure that makes a link look expired.
    expect(html).toContain("token_hash=abc&amp;next=%2Fclient");
  });

  it("describes letting the property out for a short-let", () => {
    const { text } = renderAgreementWelcomeEmail(base);
    expect(text).toMatch(/booking channels/i);
    expect(text).not.toMatch(/find and vet a tenant/i);
  });

  it("describes finding a tenant for a long-let", () => {
    // The same email for both would promise a long-let landlord
    // listings and bookings that are never coming.
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      isShortTerm: false,
    });
    expect(text).toMatch(/find and vet a tenant/i);
    expect(text).not.toMatch(/booking channels/i);
  });

  it("promises the statement date the contract promises", () => {
    // Clause 5.3: "By the 5th day of each month". An email naming a
    // different date would contradict the agreement it is confirming.
    for (const isShortTerm of [true, false]) {
      const { text } = renderAgreementWelcomeEmail({ ...base, isShortTerm });
      expect(text).toContain("By the 5th of each month");
    }
  });

  it("warns a short-let client about the photography deduction", () => {
    // It is in the contract, but a deduction nobody mentioned costs
    // more trust than the sum involved. Pinned to the rate card so
    // the email cannot drift from what the agreement prints.
    const { text, html } = renderAgreementWelcomeEmail(base);
    for (const body of [text, html]) {
      expect(body).toContain(`USD ${PHOTOGRAPHY_FEE_UP_TO_ONE_BED_USD}`);
      expect(body).toContain(`USD ${PHOTOGRAPHY_FEE_TWO_PLUS_BEDS_USD}`);
    }
  });

  it("does not mention photography to a long-let client", () => {
    // Startup Costs are a short-let concept; the long-term agreement
    // has no such clause, so quoting the rate would invent a charge.
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      isShortTerm: false,
    });
    expect(text).not.toMatch(/photography/i);
  });

  it("names what is still missing before we can pay them", () => {
    const { text, html } = renderAgreementWelcomeEmail({
      ...base,
      outstanding: ["legal", "bank"],
    });
    for (const body of [text, html]) {
      expect(body).toMatch(/before we can pay you/i);
      expect(body).toContain("passport or national ID");
      expect(body).toContain("payout method");
      // The one thing they already did must not be asked for again.
      expect(body).not.toContain("postal address");
    }
    expect(text).toContain(base.accountUrl);
  });

  it("lists several outstanding items rather than running them together", () => {
    // Two of the three asks contain an "and" of their own, so prose
    // made it unclear how many things were being requested.
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      outstanding: ["details", "legal", "bank"],
    });
    expect(text).toContain("  • Your phone number and postal address");
    expect(text).toContain("  • A photo of your passport or national ID");
    expect(text).toContain(
      "  • A payout method, plus a document showing the account is yours",
    );
  });

  it("says so plainly when nothing is outstanding", () => {
    // An empty "one thing left" box reads as a bug, and a client who
    // has done everything should be told they have.
    const { text, html } = renderAgreementWelcomeEmail(base);
    expect(text).toContain("There is nothing else we need from you");
    expect(html).toContain("There is nothing else we need from you");
    expect(text).not.toMatch(/before we can pay you/i);
    expect(html).not.toMatch(/Still to do at your end/);
  });

  it("escapes a property name that looks like markup", () => {
    const { html } = renderAgreementWelcomeEmail({
      ...base,
      propertyLabel: 'Ochieng & Sons <script>alert("x")</script>',
    });
    expect(html).not.toContain("<script>");
    expect(html).toContain("Ochieng &amp; Sons &lt;script&gt;");
  });

  it("leaves the plain-text body unescaped", () => {
    // Text bodies render literally, so an escaped entity here shows
    // up as "&amp;" in the client's inbox.
    const { text } = renderAgreementWelcomeEmail({
      ...base,
      propertyLabel: "Ochieng & Sons",
    });
    expect(text).toContain("Ochieng & Sons");
  });
});
