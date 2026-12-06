"use client";

import { useEffect, useState } from "react";
import { collection, onSnapshot, query, where, type Firestore } from "firebase/firestore";

interface MealProposal {
  id: string;
  status: "pending" | "approved" | "countered" | "snoozed";
  mealSlot: string;
  planDate: string;
  proposedDish: string;
  ownerSelectedDish?: string | null;
  ownerMessage?: string | null;
  snoozeMinutes?: number | null;
  updatedAt?: { seconds?: number };
  createdAt?: { seconds?: number };
}

interface CookMealProposalStatusProps {
  db: Firestore;
  householdId: string;
  cookUid: string;
  houseLabel?: string;
}

export function CookMealProposalStatus({
  db,
  householdId,
  cookUid,
  houseLabel,
}: CookMealProposalStatusProps) {
  const [proposalState, setProposalState] = useState<{
    householdId: string;
    cookUid: string;
    proposals: MealProposal[];
  }>({ householdId: "", cookUid: "", proposals: [] });
  const [errorState, setErrorState] = useState({
    householdId: "",
    cookUid: "",
    message: "",
  });
  const isCurrentHousehold =
    proposalState.householdId === householdId && proposalState.cookUid === cookUid;
  const proposals = isCurrentHousehold ? proposalState.proposals : [];
  const error =
    errorState.householdId === householdId && errorState.cookUid === cookUid
      ? errorState.message
      : "";

  useEffect(() => {
    if (!householdId || !cookUid) return;

    const ownProposals = query(
      collection(db, "households", householdId, "mealApprovals"),
      where("proposedByUid", "==", cookUid),
    );
    return onSnapshot(
      ownProposals,
      (snapshot) => {
        const items = snapshot.docs.map((item) => ({
          id: item.id,
          ...item.data(),
        }) as MealProposal);
        items.sort(
          (left, right) =>
            (right.updatedAt?.seconds ?? right.createdAt?.seconds ?? 0) -
            (left.updatedAt?.seconds ?? left.createdAt?.seconds ?? 0),
        );
        setProposalState({ householdId, cookUid, proposals: items.slice(0, 3) });
        setErrorState({ householdId, cookUid, message: "" });
      },
      (snapshotError) => {
        console.error("Could not load Cook meal proposal status:", snapshotError);
        setErrorState({
          householdId,
          cookUid,
          message: "Your meal proposal status could not be loaded.",
        });
      },
    );
  }, [db, householdId, cookUid]);

  if (!error && proposals.length === 0) return null;

  return (
    <section className="space-y-2 pb-4" aria-label="Your meal proposal status">
      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">
          {error}
        </p>
      )}
      {proposals.map((proposal) => {
        const summary = proposal.status === "pending"
          ? "Waiting for the Owner"
          : proposal.status === "approved"
            ? `Approved: ${proposal.ownerSelectedDish || proposal.proposedDish}`
            : proposal.status === "countered"
              ? `Owner prefers: ${proposal.ownerSelectedDish || "another dish"}`
              : `Please wait ${proposal.snoozeMinutes || 15} minutes`;
        return (
          <article
            key={proposal.id}
            className="rounded-2xl border border-amber-200 bg-amber-50 p-3.5"
          >
            <p className="text-[10px] font-bold uppercase text-amber-800">
              {houseLabel ? `${houseLabel} · ` : ""}{proposal.mealSlot} · {proposal.planDate}
            </p>
            <p className="mt-1 text-xs font-bold text-slate-900">
              {proposal.proposedDish} · {summary}
            </p>
            {proposal.ownerMessage && (
              <p className="mt-1 text-xs text-slate-600">{proposal.ownerMessage}</p>
            )}
          </article>
        );
      })}
    </section>
  );
}
