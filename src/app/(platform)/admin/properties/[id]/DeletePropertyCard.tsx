"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { deletePropertyAction } from "../actions";

// The delete panel on a property page.
//
// Only rendered where the property has no history at all; the page
// works that out and passes the blockers in, so this component never
// has to re-derive the rule. When there are blockers it explains why
// archiving is the only option rather than hiding, because "there is
// no delete button" and "there is a delete button somewhere I cannot
// find" look identical to the person hunting for one.
//
// Typing the name is the confirmation. A dialog alone is too weak
// here: the properties this deletes are near-duplicates with almost
// identical names, which is exactly the situation where confirming
// the wrong row is easy.
export function DeletePropertyCard({
  propertyId,
  propertyName,
  blockers,
}: {
  propertyId: string;
  propertyName: string;
  blockers: string[];
}) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (blockers.length > 0) {
    return (
      <div className="rounded-lg border border-stone-200 bg-white p-6">
        <h3 className="text-base font-medium text-stone-900">
          Deleting this property
        </h3>
        <p className="mt-2 text-sm text-stone-600">
          This property cannot be deleted, because deleting it would take real
          records with it. Archive it instead — it disappears from the
          portfolio, from statements and from the client&rsquo;s portal, and
          what happened on it is kept.
        </p>
        <p className="mt-3 text-sm text-stone-600">
          On file:{" "}
          <span className="font-medium text-stone-900">
            {blockers.join(", ")}
          </span>
          .
        </p>
      </div>
    );
  }

  function onDelete() {
    setError(null);
    start(async () => {
      const res = await deletePropertyAction(propertyId, typed);
      if (!res.ok) {
        setError(res.error);
        return;
      }
      router.push(`/admin/clients/${res.clientId}`);
      router.refresh();
    });
  }

  return (
    <div className="rounded-lg border border-red-200 bg-white p-6">
      <h3 className="text-base font-medium text-stone-900">
        Deleting this property
      </h3>
      <p className="mt-2 text-sm text-stone-600">
        Nothing has ever happened on this property — no bookings, no money, no
        lease, no signed agreement. It can be deleted outright rather than
        archived, which is usually what you want for a duplicate or an abandoned
        onboarding.
      </p>

      {!open ? (
        <button
          type="button"
          onClick={() => setOpen(true)}
          className="mt-4 inline-flex items-center rounded-md border border-red-300 px-3 py-1.5 text-sm font-medium text-red-700 hover:bg-red-50"
        >
          Delete permanently
        </button>
      ) : (
        <div className="mt-4 rounded-md border border-red-200 bg-red-50 p-4">
          <p className="text-sm text-red-900">
            This cannot be undone and there is no archive to recover it from.
            Type <span className="font-medium">{propertyName}</span> to confirm.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={propertyName}
              disabled={pending}
              className="rounded-md border border-red-300 px-3 py-1.5 text-sm text-stone-900 disabled:opacity-60"
            />
            <button
              type="button"
              onClick={onDelete}
              disabled={pending || typed.trim() !== propertyName.trim()}
              className="inline-flex items-center rounded-md bg-red-700 px-3 py-1.5 text-sm font-medium text-white hover:bg-red-800 disabled:opacity-50"
            >
              {pending ? "Deleting..." : "Delete this property"}
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                setTyped("");
                setError(null);
              }}
              disabled={pending}
              className="text-sm text-stone-600 underline-offset-2 hover:underline disabled:opacity-60"
            >
              Cancel
            </button>
          </div>
          {error ? (
            <p className="mt-3 text-sm font-medium text-red-800">{error}</p>
          ) : null}
        </div>
      )}
    </div>
  );
}
