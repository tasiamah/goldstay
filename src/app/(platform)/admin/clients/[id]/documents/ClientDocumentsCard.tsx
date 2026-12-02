// Client-level documents card (KYC + ID + proof-of-payout-account).
// The only document surface left in the admin UI: per-property
// paperwork was removed, so everything an operator uploads or
// verifies belongs to the *person* rather than a specific asset.
//
// Order is reverse-chronological so the most recently uploaded doc
// (usually the one the operator was just discussing on a call) is
// at the top. Delete is a soft action backed by an audit row.

import { prisma } from "@/lib/db";
import { ClientDocumentUploader } from "./ClientDocumentUploader";
import { ClientDocumentRow } from "./ClientDocumentRow";

const KIND_LABEL: Record<string, string> = {
  ID_DOCUMENT: "ID document",
  KYC: "KYC",
  PROOF_OF_PAYOUT_ACCOUNT: "Proof of payout account",
  OTHER: "Other",
};

export async function ClientDocumentsCard({ clientId }: { clientId: string }) {
  const documents = await prisma.document.findMany({
    where: { clientId },
    orderBy: { createdAt: "desc" },
    select: {
      id: true,
      title: true,
      kind: true,
      mimeType: true,
      sizeBytes: true,
      createdAt: true,
      uploadedBy: true,
      storagePath: true,
      verifiedAt: true,
    },
  });

  const unverified = documents.filter(
    (d) => !d.verifiedAt && d.storagePath !== "pending",
  ).length;

  return (
    <div className="rounded-lg border border-stone-200 bg-white p-6">
      <div className="flex items-start justify-between">
        <div>
          <h3 className="text-base font-medium text-stone-900">
            Client documents
          </h3>
          <p className="mt-1 text-sm text-stone-500">
            Identity (passport / national ID), proof of payout account, and any
            KYC artefacts. These belong to the person, not a single property.
          </p>
        </div>
        <span className="text-xs uppercase tracking-wider text-stone-500">
          {documents.length} {documents.length === 1 ? "doc" : "docs"}
          {unverified > 0 ? ` · ${unverified} to verify` : ""}
        </span>
      </div>

      {documents.length === 0 ? (
        <p className="mt-5 rounded-md border border-dashed border-stone-300 bg-stone-50 p-5 text-sm text-stone-600">
          No client documents on file yet. Upload at least one ID document and a
          proof of payout account before scheduling the first payout.
        </p>
      ) : (
        <ul className="mt-5 divide-y divide-stone-100">
          {documents.map((d) => (
            <li
              key={d.id}
              className="flex items-start justify-between gap-3 py-3"
            >
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm font-medium text-stone-900">
                    {d.title}
                  </p>
                  {d.verifiedAt ? (
                    <span className="inline-flex items-center rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-emerald-800">
                      Verified
                    </span>
                  ) : d.storagePath !== "pending" ? (
                    <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-amber-800">
                      Awaiting review
                    </span>
                  ) : null}
                </div>
                <p className="mt-0.5 text-xs text-stone-500">
                  {KIND_LABEL[d.kind] ?? d.kind} · uploaded{" "}
                  {d.createdAt.toLocaleDateString("en-GB", {
                    day: "2-digit",
                    month: "short",
                    year: "numeric",
                  })}
                  {d.uploadedBy ? ` by ${d.uploadedBy}` : ""}
                  {d.verifiedAt
                    ? ` · verified ${d.verifiedAt.toLocaleDateString("en-GB", {
                        day: "2-digit",
                        month: "short",
                        year: "numeric",
                      })}`
                    : ""}
                </p>
              </div>
              <ClientDocumentRow
                documentId={d.id}
                ready={d.storagePath !== "pending"}
                verified={Boolean(d.verifiedAt)}
              />
            </li>
          ))}
        </ul>
      )}

      <div className="mt-6 border-t border-stone-100 pt-5">
        <ClientDocumentUploader clientId={clientId} />
      </div>
    </div>
  );
}
