import { describe, expect, it } from "vitest";
import {
  checkPropertyDeletable,
  describeDeletionBlockers,
  type PropertyActivity,
} from "./deletable";

// A property that exists and has never done anything: the duplicate
// row this feature is for.
const empty: PropertyActivity = {
  bookings: 0,
  transactions: 0,
  leases: 0,
  documents: 0,
  valuations: 0,
  icalFeeds: 0,
  coOwners: 0,
  signedAgreements: 0,
  notes: 0,
  openTasks: 0,
  hasHandbook: false,
  launchedAt: null,
  hostawaySyncedAt: null,
};

describe("checkPropertyDeletable", () => {
  it("allows deleting a property nothing has ever happened on", () => {
    expect(checkPropertyDeletable(empty)).toEqual({ deletable: true });
  });

  it("does not count the unsigned agreement against it", () => {
    // Every property is issued one at creation, so a rule that
    // required zero agreements would make nothing deletable at all.
    // Only a signature turns it into history.
    expect(checkPropertyDeletable(empty).deletable).toBe(true);
    expect(
      checkPropertyDeletable({ ...empty, signedAgreements: 1 }).deletable,
    ).toBe(false);
  });

  it.each([
    ["bookings", { bookings: 2 }, /2 bookings/],
    ["transactions", { transactions: 1 }, /1 transaction$/],
    ["leases", { leases: 1 }, /1 lease$/],
    ["documents", { documents: 3 }, /3 documents/],
    ["valuations", { valuations: 1 }, /1 valuation$/],
    ["calendar feeds", { icalFeeds: 1 }, /1 calendar feed$/],
    ["co-owners", { coOwners: 2 }, /2 co-owners/],
    ["notes", { notes: 1 }, /1 note$/],
    ["open tasks", { openTasks: 1 }, /1 open task$/],
    ["a handbook", { hasHandbook: true }, /property handbook/],
  ])("refuses on %s", (_label, patch, expected) => {
    const check = checkPropertyDeletable({ ...empty, ...patch });
    expect(check.deletable).toBe(false);
    if (!check.deletable) {
      expect(check.blockers.some((b) => expected.test(b))).toBe(true);
    }
  });

  it("refuses a property that has ever been live", () => {
    // No booking ever came of it, but a published listing is not a
    // row somebody typed twice by accident.
    const check = checkPropertyDeletable({
      ...empty,
      launchedAt: new Date("2026-10-01"),
    });
    expect(check.deletable).toBe(false);
    if (!check.deletable) {
      expect(check.blockers.join(" ")).toMatch(/has been live/i);
    }
  });

  it("refuses a property whose Hostaway listing has answered", () => {
    const check = checkPropertyDeletable({
      ...empty,
      hostawaySyncedAt: new Date("2026-10-01"),
    });
    expect(check.deletable).toBe(false);
    if (!check.deletable) {
      expect(check.blockers.join(" ")).toMatch(/hostaway/i);
    }
  });

  it("counts only tasks a person raised", () => {
    // openTasks is already filtered to human-created rows by the
    // loader, so the rule sees nothing for a property whose only
    // tasks are the reminder ladder chasing an unsigned agreement.
    // Seven of the live duplicates were blocked by exactly that.
    expect(checkPropertyDeletable({ ...empty, openTasks: 0 }).deletable).toBe(
      true,
    );
    expect(checkPropertyDeletable({ ...empty, openTasks: 1 }).deletable).toBe(
      false,
    );
  });

  it("reports every blocker, not just the first", () => {
    // Clearing them one at a time, with a round trip to find out
    // about the next, is how a tidy-up gets abandoned half done.
    const check = checkPropertyDeletable({
      ...empty,
      bookings: 1,
      transactions: 4,
      notes: 2,
    });
    expect(check.deletable).toBe(false);
    if (!check.deletable) expect(check.blockers).toHaveLength(3);
  });

  it("leads with the reason that most clearly says the property is real", () => {
    const check = checkPropertyDeletable({
      ...empty,
      notes: 1,
      signedAgreements: 1,
      bookings: 1,
    });
    expect(check.deletable).toBe(false);
    if (!check.deletable) {
      expect(check.blockers[0]).toMatch(/signed management agreement/);
    }
  });
});

describe("describeDeletionBlockers", () => {
  it("reads as a sentence", () => {
    expect(describeDeletionBlockers(["1 booking"])).toBe("1 booking");
    expect(describeDeletionBlockers(["1 booking", "4 transactions"])).toBe(
      "1 booking and 4 transactions",
    );
    expect(
      describeDeletionBlockers(["1 booking", "4 transactions", "2 notes"]),
    ).toBe("1 booking, 4 transactions and 2 notes");
  });

  it("is empty when there is nothing to report", () => {
    expect(describeDeletionBlockers([])).toBe("");
  });
});
