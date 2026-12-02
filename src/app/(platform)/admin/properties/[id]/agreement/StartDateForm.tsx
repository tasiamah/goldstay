"use client";

import { useState, useTransition } from "react";
import { setAgreementStartDateAction } from "./actions";
import { startDateInputValue } from "@/lib/agreements/start-date";

// The Start Date control on the agreement card.
//
// Shown only where the date is still ours to change; the page asks
// canSetStartDate and renders the reason instead when it is not, so
// this component never has to explain a refusal.
//
// Two states worth distinguishing. An agreement with no explicit date
// prints the day it was issued, which is a default rather than a
// decision — so the field starts filled with the date the contract
// currently shows, and "Reset to the issue date" only appears once
// somebody has actually chosen one. Otherwise an operator cannot tell
// whether the date on screen was agreed with the landlord or is just
// what the clock said when the property was created.
export function StartDateForm({
  agreementId,
  effectiveStartDate,
  isExplicit,
}: {
  agreementId: string;
  effectiveStartDate: Date;
  isExplicit: boolean;
}) {
  const [value, setValue] = useState(startDateInputValue(effectiveStartDate));
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function save(next: string) {
    setError(null);
    start(async () => {
      const res = await setAgreementStartDateAction(agreementId, next);
      if (!res.ok) setError(res.error);
    });
  }

  return (
    <div className="rounded-md border border-stone-200 bg-stone-50 p-4">
      <div className="flex flex-wrap items-end gap-3">
        <div>
          <label
            htmlFor={`start-date-${agreementId}`}
            className="block text-xs font-medium text-stone-700"
          >
            Start date on the contract
          </label>
          <input
            id={`start-date-${agreementId}`}
            type="date"
            value={value}
            onChange={(e) => setValue(e.target.value)}
            disabled={pending}
            className="mt-1 rounded-md border border-stone-300 px-3 py-1.5 text-sm text-stone-900 disabled:opacity-60"
          />
        </div>
        <button
          type="button"
          onClick={() => save(value)}
          disabled={pending || value === ""}
          className="inline-flex items-center rounded-md bg-stone-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-stone-800 disabled:opacity-60"
        >
          {pending ? "Saving..." : "Save"}
        </button>
        {isExplicit ? (
          <button
            type="button"
            onClick={() => {
              setValue("");
              save("");
            }}
            disabled={pending}
            className="text-xs text-stone-500 underline-offset-2 hover:underline disabled:opacity-60"
          >
            Reset to the issue date
          </button>
        ) : null}
      </div>
      <p className="mt-2 text-xs text-stone-500">
        {isExplicit
          ? "Set by hand. The client sees this date on the agreement they are being asked to accept."
          : "Defaulting to the day the agreement was issued. Change it if the landlord has asked to start on a particular date."}
      </p>
      {error ? (
        <p className="mt-2 text-xs font-medium text-red-700">{error}</p>
      ) : null}
    </div>
  );
}
