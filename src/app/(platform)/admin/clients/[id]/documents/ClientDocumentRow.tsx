"use client";

import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  deleteClientDocumentAction,
  getClientDocumentDownloadUrlAction,
  setClientDocumentVerifiedAction,
} from "./actions";

export function ClientDocumentRow({
  documentId,
  ready,
  verified,
}: {
  documentId: string;
  ready: boolean;
  verified: boolean;
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);

  return (
    <div className="flex items-center gap-2">
      {ready ? (
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              setError(null);
              const r = await getClientDocumentDownloadUrlAction(documentId);
              if (!r.ok) {
                setError(r.error);
                return;
              }
              window.open(r.url, "_blank", "noopener,noreferrer");
            })
          }
          className="text-xs font-medium text-stone-700 underline-offset-2 hover:text-stone-900 hover:underline disabled:opacity-50"
        >
          Download
        </button>
      ) : (
        <span className="text-xs text-stone-400">Uploading…</span>
      )}

      {/* Verifying a file nobody has opened is the failure mode worth
          designing against, so the control only appears once there is
          something to download. */}
      {ready ? (
        <button
          type="button"
          disabled={pending}
          onClick={() =>
            startTransition(async () => {
              setError(null);
              if (
                verified &&
                !window.confirm(
                  "Mark this document unverified? The client will be told we are still reviewing it.",
                )
              ) {
                return;
              }
              const r = await setClientDocumentVerifiedAction(
                documentId,
                !verified,
              );
              if (!r.ok) {
                setError(r.error);
                return;
              }
              router.refresh();
            })
          }
          className={
            verified
              ? "text-xs text-stone-600 underline-offset-2 hover:text-stone-900 hover:underline disabled:opacity-50"
              : "rounded-md bg-emerald-700 px-2 py-1 text-xs font-medium text-white hover:bg-emerald-800 disabled:opacity-50"
          }
        >
          {pending ? "Saving…" : verified ? "Un-verify" : "Verify"}
        </button>
      ) : null}

      <button
        type="button"
        disabled={pending}
        onClick={() =>
          startTransition(async () => {
            setError(null);
            const ok = window.confirm("Delete this document?");
            if (!ok) return;
            const r = await deleteClientDocumentAction(documentId);
            if (!r.ok) setError(r.error);
            else router.refresh();
          })
        }
        className="text-xs text-red-700 hover:text-red-900 disabled:opacity-50"
      >
        Delete
      </button>
      {error ? <p className="ml-2 text-xs text-red-700">{error}</p> : null}
    </div>
  );
}
