import { describe, expect, it } from "vitest";

import { parseAirbnbEarnings, parseUsDate } from "./earnings-csv";

const HEADER =
  "Date,Type,Confirmation code,Booking status,Booking date,Start date,End date,Nights,Guest,Contact,Adults,Children,Infants,Listing,Details,Reference code,Currency,Amount,Service fee,Cleaning fee,Gross earnings,Airbnb remitted tax,Earnings year";

function row(fields: Partial<Record<string, string>>): string {
  const base: Record<string, string> = {
    Date: "10/18/2026",
    Type: "Reservation",
    "Confirmation code": "HMRTBE5RNJ",
    "Booking status": "Past guest",
    "Booking date": "10/11/2026",
    "Start date": "10/17/2026",
    "End date": "10/19/2026",
    Nights: "2",
    Guest: "Leslie Okyere",
    Contact: "",
    Adults: "1",
    Children: "0",
    Infants: "0",
    Listing: "Goldstay | Modern 2BR",
    Details: "",
    "Reference code": "",
    Currency: "USD",
    Amount: "79.43",
    "Service fee": "18.33",
    "Cleaning fee": "0.00",
    "Gross earnings": "97.76",
    "Airbnb remitted tax": "0.00",
    "Earnings year": "2026",
    ...fields,
  };
  return HEADER.split(",")
    .map((h) => base[h] ?? "")
    .map((v) => (v.includes(",") ? `"${v}"` : v))
    .join(",");
}

function file(...rows: string[]): string {
  return [HEADER, ...rows].join("\n") + "\n";
}

describe("parseAirbnbEarnings", () => {
  it("reads a reservation, deriving Airbnb's cut from gross less what we receive", () => {
    const { reservations, warnings } = parseAirbnbEarnings(file(row({})));

    expect(warnings).toEqual([]);
    expect(reservations).toHaveLength(1);
    const r = reservations[0];
    expect(r.confirmationCode).toBe("HMRTBE5RNJ");
    expect(r.grossEarnings).toBe(97.76);
    expect(r.received).toBe(79.43);
    expect(r.airbnbFees).toBe(18.33);
    expect(r.nights).toBe(2);
    expect(r.checkIn).toEqual(new Date("2026-10-17T00:00:00.000Z"));
    expect(r.checkOut).toEqual(new Date("2026-10-19T00:00:00.000Z"));
    expect(r.cancelled).toBe(false);
  });

  it("strips the byte-order mark Airbnb puts on the first header", () => {
    const { reservations, warnings } = parseAirbnbEarnings("\ufeff" + file(row({})));
    expect(warnings).toEqual([]);
    expect(reservations).toHaveLength(1);
  });

  it("folds tax withheld into Airbnb's cut rather than showing it separately", () => {
    const { reservations } = parseAirbnbEarnings(
      file(
        row({}),
        row({ Type: "ke_income_tax_withholding", Amount: "-4.89", "Service fee": "0.00", "Gross earnings": "" }),
      ),
    );

    const r = reservations[0];
    expect(r.taxWithheld).toBe(4.89);
    expect(r.received).toBe(74.54);
    // Gross is untouched by the withholding; the cut absorbs it.
    expect(r.grossEarnings).toBe(97.76);
    expect(r.airbnbFees).toBe(23.22);
    // Still adds up: what the guest paid, less what Airbnb took, is
    // what reaches us.
    expect(r.grossEarnings - r.airbnbFees).toBeCloseTo(r.received, 2);
  });

  it("nets a withholding reversal back off", () => {
    const { reservations } = parseAirbnbEarnings(
      file(
        row({}),
        row({ Type: "ke_income_tax_withholding", Amount: "-4.89", "Gross earnings": "" }),
        row({ Type: "ke_income_tax_withholding reversal", Amount: "4.89", "Gross earnings": "" }),
      ),
    );
    expect(reservations[0].taxWithheld).toBe(0);
    expect(reservations[0].received).toBe(79.43);
  });

  it("sums a second Reservation row rather than replacing the first", () => {
    // An alteration appends. Taking the later row would lose the
    // original booking's value, which is most of the money.
    const { reservations } = parseAirbnbEarnings(
      file(
        row({ "Gross earnings": "109.60", Amount: "89.89", "Service fee": "19.71" }),
        row({ "Gross earnings": "140.00", Amount: "114.83", "Service fee": "25.17" }),
      ),
    );
    expect(reservations).toHaveLength(1);
    expect(reservations[0].grossEarnings).toBe(249.6);
    expect(reservations[0].received).toBe(204.72);
  });

  it("ignores Payout rows, which are bank transfers and not income", () => {
    const { reservations, ignored } = parseAirbnbEarnings(
      file(
        row({}),
        [
          "11/05/2026", "Payout", "", "", "", "", "", "", "", "", "", "", "",
          "Transfer to a bank", "", "", "KES", "0.00", "", "", "", "", "",
        ].join(","),
      ),
    );
    expect(reservations).toHaveLength(1);
    expect(ignored).toEqual([{ type: "Payout", rows: 1 }]);
  });

  it("does not add the cleaning fee on top of the amount it is already inside", () => {
    const { reservations } = parseAirbnbEarnings(
      file(row({ "Cleaning fee": "25.00" })),
    );
    expect(reservations[0].channelCleaningFee).toBe(25);
    expect(reservations[0].received).toBe(79.43);
    expect(reservations[0].grossEarnings).toBe(97.76);
  });

  it("keeps an AirCover reimbursement out of gross", () => {
    // It is money owed to the owner, but it is not rent, so Goldstay
    // must not take a management cut of a damage payment.
    const { reservations } = parseAirbnbEarnings(
      file(
        row({}),
        row({ Type: "Resolution Payout", Amount: "17.00", "Gross earnings": "17.00", "Service fee": "" }),
      ),
    );
    expect(reservations[0].resolutionPayout).toBe(17);
    expect(reservations[0].grossEarnings).toBe(97.76);
    expect(reservations[0].received).toBe(79.43);
  });

  it("reduces the stay by an adjustment, inferring the gross it leaves blank", () => {
    const { reservations } = parseAirbnbEarnings(
      file(
        row({ "Gross earnings": "240.00", Amount: "194.98", "Service fee": "42.41" }),
        row({ Type: "Adjustment", Amount: "-64.99", "Service fee": "15.00", "Gross earnings": "" }),
      ),
    );
    expect(reservations[0].grossEarnings).toBe(190.01);
    expect(reservations[0].received).toBe(129.99);
  });

  it("marks a cancelled stay however Airbnb spells it", () => {
    for (const status of ["Canceled by guest", "Cancelled by host"]) {
      const { reservations } = parseAirbnbEarnings(
        file(row({ "Booking status": status })),
      );
      expect(reservations[0].cancelled).toBe(true);
    }
  });

  it("joins the Paid and Upcoming exports on the confirmation code", () => {
    // A reservation settles out of one file and into the other, so
    // its rows arrive split across both.
    const { reservations } = parseAirbnbEarnings(
      file(row({})),
      file(row({ Type: "ke_income_tax_withholding", Amount: "-4.89", "Gross earnings": "" })),
    );
    expect(reservations).toHaveLength(1);
    expect(reservations[0].taxWithheld).toBe(4.89);
  });

  it("flags a booking whose fee column disagrees with the arithmetic", () => {
    // Real export: gross was 2.61 adrift of amount plus service fee,
    // with nothing in the file to account for it.
    const { reservations } = parseAirbnbEarnings(
      file(row({ "Gross earnings": "240.00", Amount: "194.98", "Service fee": "42.41" })),
    );
    expect(reservations[0].feeDiscrepancy).toBeCloseTo(2.61, 2);
  });

  it("does not flag a cent of rounding", () => {
    const { reservations } = parseAirbnbEarnings(
      file(row({ "Gross earnings": "158.40", Amount: "120.78", "Service fee": "37.63" })),
    );
    expect(reservations[0].feeDiscrepancy).toBeNull();
  });

  it("refuses a code that never carried a listing, naming the fix", () => {
    const { reservations, warnings } = parseAirbnbEarnings(
      file(row({ Type: "ke_income_tax_withholding", Listing: "", Amount: "-4.89" })),
    );
    expect(reservations).toEqual([]);
    expect(warnings[0]).toContain("Paid and the Upcoming");
  });

  it("rejects a file that is not an earnings export", () => {
    const { reservations, warnings } = parseAirbnbEarnings(
      "Name,Email\nAda,ada@example.com\n",
    );
    expect(reservations).toEqual([]);
    expect(warnings[0]).toContain("not an Airbnb earnings export");
  });

  it("warns about a row type it has never seen rather than dropping it quietly", () => {
    const { warnings } = parseAirbnbEarnings(
      file(row({ Type: "Mystery Credit", "Gross earnings": "" })),
    );
    expect(warnings.join(" ")).toContain("Mystery Credit");
  });

  it("reads thousands separators", () => {
    const { reservations } = parseAirbnbEarnings(
      file(row({ "Gross earnings": "2,441.00", Amount: "2,002.10", "Service fee": "438.90" })),
    );
    expect(reservations[0].grossEarnings).toBe(2441);
    expect(reservations[0].received).toBe(2002.1);
  });
});

describe("parseUsDate", () => {
  it("reads Airbnb's MM/DD/YYYY as UTC midnight", () => {
    expect(parseUsDate("10/17/2026")).toEqual(new Date("2026-10-17T00:00:00.000Z"));
    expect(parseUsDate("2/3/2027")).toEqual(new Date("2027-02-03T00:00:00.000Z"));
  });

  it("refuses a date that does not exist rather than rolling it forward", () => {
    expect(parseUsDate("02/31/2026")).toBeNull();
    expect(parseUsDate("13/01/2026")).toBeNull();
    expect(parseUsDate("17/10/2026")).toBeNull();
    expect(parseUsDate("not a date")).toBeNull();
  });
});
