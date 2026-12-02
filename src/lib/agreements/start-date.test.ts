import { describe, expect, it } from "vitest";
import {
  agreementStartDate,
  canSetStartDate,
  hasExplicitStartDate,
  parseAgreementStartDate,
  startDateInputValue,
} from "./start-date";

const generatedAt = new Date("2026-11-04T06:12:00Z");
const sentAt = new Date("2026-11-04T06:13:00Z");

describe("agreementStartDate", () => {
  it("prefers the date somebody chose", () => {
    expect(
      agreementStartDate({
        startsOn: new Date("2027-01-19T00:00:00Z"),
        sentAt,
        generatedAt,
      }).toISOString(),
    ).toBe("2027-01-19T00:00:00.000Z");
  });

  it("falls back to the day the agreement went out", () => {
    // Every row predating the column has startsOn null and must keep
    // printing exactly what it printed before, or contracts already
    // on file change meaning on deploy.
    expect(agreementStartDate({ startsOn: null, sentAt, generatedAt })).toEqual(
      sentAt,
    );
  });

  it("falls back again to generation for a draft never sent", () => {
    expect(
      agreementStartDate({ startsOn: null, sentAt: null, generatedAt }),
    ).toEqual(generatedAt);
  });

  it("distinguishes a chosen date from a defaulted one", () => {
    // The admin card leans on this: a date nobody picked is a default
    // showing through, and offering "reset to the issue date" when it
    // already is the issue date reads as a bug.
    expect(hasExplicitStartDate({ startsOn: null, sentAt, generatedAt })).toBe(
      false,
    );
    expect(
      hasExplicitStartDate({ startsOn: sentAt, sentAt, generatedAt }),
    ).toBe(true);
  });
});

describe("canSetStartDate", () => {
  it("allows an unsigned agreement to be changed", () => {
    expect(canSetStartDate("DRAFT").allowed).toBe(true);
    expect(canSetStartDate("SENT").allowed).toBe(true);
  });

  it("refuses an accepted agreement and says what to do instead", () => {
    // The signed PDF already states a Start Date. Editing the column
    // afterwards would leave the executed contract and the portal
    // disagreeing about a term of a live agreement.
    const check = canSetStartDate("SIGNED");
    expect(check.allowed).toBe(false);
    if (!check.allowed) {
      expect(check.reason).toMatch(/accepted/i);
      expect(check.reason).toMatch(/reissue/i);
    }
  });

  it("refuses a cancelled agreement", () => {
    const check = canSetStartDate("CANCELLED");
    expect(check.allowed).toBe(false);
    if (!check.allowed) expect(check.reason).toMatch(/cancelled/i);
  });
});

describe("parseAgreementStartDate", () => {
  const now = new Date("2026-12-02T08:00:00Z");

  it("reads the date an input[type=date] submits", () => {
    const parsed = parseAgreementStartDate("2027-01-19", now);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      // Anchored to UTC midnight so the contract prints the 19th
      // rather than late on the 18th.
      expect(parsed.value.toISOString()).toBe("2027-01-19T00:00:00.000Z");
    }
  });

  it("accepts a date in the recent past", () => {
    // Backdating is a real case: we sometimes paper an arrangement
    // that started before the landlord got round to accepting.
    expect(parseAgreementStartDate("2026-11-01", now).ok).toBe(true);
  });

  it("rejects an empty or malformed value", () => {
    for (const raw of ["", "   ", "19/01/2027", "2027-1-9", "tomorrow"]) {
      expect(parseAgreementStartDate(raw, now).ok).toBe(false);
    }
  });

  it("rejects a date that does not exist", () => {
    // Date.UTC rolls 31 February into March rather than refusing it,
    // so a contract could silently start on a day the landlord never
    // named.
    const parsed = parseAgreementStartDate("2027-02-31", now);
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toMatch(/does not exist/i);
  });

  it("rejects a mistyped year in either direction", () => {
    const old = parseAgreementStartDate("0227-01-19", now);
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.error).toMatch(/check the year/i);

    const far = parseAgreementStartDate("2227-01-19", now);
    expect(far.ok).toBe(false);
    if (!far.ok) expect(far.error).toMatch(/check the year/i);
  });
});

describe("startDateInputValue", () => {
  it("round-trips through the form field", () => {
    const parsed = parseAgreementStartDate(
      "2027-01-19",
      new Date("2026-12-02T08:00:00Z"),
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(startDateInputValue(parsed.value)).toBe("2027-01-19");
    }
  });

  it("reads the stored instant in UTC", () => {
    // Formatting locally would show the 18th to anyone west of
    // Greenwich for a date saved as the 19th, and saving that back
    // would walk the contract backwards a day at a time.
    expect(startDateInputValue(new Date("2027-01-19T00:00:00Z"))).toBe(
      "2027-01-19",
    );
  });
});
