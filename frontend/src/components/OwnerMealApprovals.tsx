"use client";

import { useEffect, useState } from "react";
import { collection, onSnapshot, query, where, type Firestore } from "firebase/firestore";
import type { Auth } from "firebase/auth";

interface MealApproval {
  id: string;
  mealSlot: string;
  planDate: string;
  proposedDish: string;
  cookName: string;
  notes?: string;
  createdAt?: { seconds?: number };
}

interface OwnerMealApprovalsProps {
  auth: Auth;
  db: Firestore;
  householdId: string;
  backendUrl?: string;
}

export function OwnerMealApprovals({
  auth,
  db,
  householdId,
}: OwnerMealApprovalsProps) {
  const [approvalState, setApprovalState] = useState<{
    householdId: string;
    items: MealApproval[];
  }>({ householdId: "", items: [] });
  const [counterDishes, setCounterDishes] = useState<Record<string, string>>({});
  const [waitNotes, setWaitNotes] = useState<Record<string, string>>({});
  const [waitMinutes, setWaitMinutes] = useState<Record<string, number>>({});
  const [submittingId, setSubmittingId] = useState<string | null>(null);
  const [errorState, setErrorState] = useState({ householdId: "", message: "" });
  const approvals = approvalState.householdId === householdId ? approvalState.items : [];
  const error = errorState.householdId === householdId ? errorState.message : "";

  useEffect(() => {
    if (!householdId) return;

    const pendingApprovals = query(
      collection(db, "households", householdId, "mealApprovals"),
      where("status", "==", "pending"),
    );
    return onSnapshot(
      pendingApprovals,
      (snapshot) => {
        const items = snapshot.docs.map((item) => ({
          id: item.id,
          ...item.data(),
        }) as MealApproval);
        items.sort((left, right) => (right.createdAt?.seconds ?? 0) - (left.createdAt?.seconds ?? 0));
        setApprovalState({ householdId, items });
        setErrorState({ householdId, message: "" });
      },
      (snapshotError) => {
        console.error("Could not load meal proposals:", snapshotError);
        setErrorState({
          householdId,
          message: "Meal proposals could not be loaded. Check Firestore access and try again.",
        });
      },
    );
  }, [db, householdId]);

  const sendDecision = async (
    approvalId: string,
    decision: "approved" | "countered" | "snoozed",
    details: Record<string, string | number> = {},
  ) => {
    const user = auth.currentUser;
    if (!user) {
      setErrorState({ householdId, message: "Sign in again before responding to a meal proposal." });
      return;
    }
    setSubmittingId(approvalId);
    setErrorState({ householdId, message: "" });
    try {
      const token = await user.getIdToken();
      const response = await fetch(
        `/api/households/${encodeURIComponent(householdId)}/approvals/${encodeURIComponent(approvalId)}/respond`,
        {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
            "X-Household-Id": householdId,
          },
          body: JSON.stringify({ decision, ...details }),
        },
      );
      const result = await response.json();
      if (!response.ok) {
        throw new Error(result.detail || "Could not respond to the meal proposal.");
      }
      if (decision === "countered") {
        setCounterDishes((prev) => ({ ...prev, [approvalId]: "" }));
      } else if (decision === "snoozed") {
        setWaitNotes((prev) => ({ ...prev, [approvalId]: "" }));
      }
    } catch (requestError) {
      console.error("Could not respond to meal proposal:", requestError);
      setErrorState({
        householdId,
        message: requestError instanceof Error ? requestError.message : "Could not respond to the meal proposal.",
      });
    } finally {
      setSubmittingId(null);
    }
  };

  if (approvals.length === 0 && !error) return null;

  return (
    <section className="space-y-3 pb-4" aria-label="Meal proposals awaiting approval">
      {error && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-800">{error}</p>}
      {approvals.map((approval) => (
        <article key={approval.id} className="space-y-3 rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-sm">
          <div className="flex items-center justify-between gap-2 text-[10px] font-bold uppercase text-amber-800">
            <span>{approval.mealSlot} · {approval.planDate}</span>
            <span>Needs approval</span>
          </div>
          <p className="text-sm font-bold text-slate-900">
            {approval.cookName || "Cook"} suggests {approval.proposedDish}
          </p>
          {approval.notes && <p className="text-xs leading-relaxed text-slate-600">{approval.notes}</p>}
          <button
            type="button"
            disabled={submittingId === approval.id}
            onClick={() => void sendDecision(approval.id, "approved")}
            className="w-full rounded-xl bg-emerald-700 px-3 py-2.5 text-xs font-bold text-white disabled:opacity-50"
          >
            Approve · {approval.proposedDish}
          </button>
          <div className="flex gap-2">
            <input
              value={counterDishes[approval.id] || ""}
              onChange={(event) => setCounterDishes((previous) => ({ ...previous, [approval.id]: event.target.value }))}
              aria-label="Preferred meal"
              placeholder="Or enter your preferred dish"
              maxLength={120}
              className="min-w-0 flex-1 rounded-xl border border-amber-200 bg-white px-3 py-2 text-xs"
            />
            <button
              type="button"
              disabled={submittingId === approval.id || !counterDishes[approval.id]?.trim()}
              onClick={() => void sendDecision(approval.id, "countered", {
                owner_selected_dish: counterDishes[approval.id].trim(),
              })}
              className="rounded-xl bg-indigo-700 px-3 py-2 text-xs font-bold text-white disabled:opacity-50"
            >
              Set dish
            </button>
          </div>
          <div className="flex gap-2">
            <select
              aria-label="Wait duration"
              value={waitMinutes[approval.id] ?? 15}
              onChange={(event) => setWaitMinutes((previous) => ({ ...previous, [approval.id]: Number(event.target.value) }))}
              className="rounded-xl border border-amber-200 bg-white px-2 py-2 text-xs"
            >
              <option value={10}>10 min</option>
              <option value={15}>15 min</option>
              <option value={30}>30 min</option>
            </select>
            <input
              value={waitNotes[approval.id] || ""}
              onChange={(event) => setWaitNotes((previous) => ({ ...previous, [approval.id]: event.target.value }))}
              aria-label="Message for the Cook"
              placeholder="Optional note for the Cook"
              maxLength={300}
              className="min-w-0 flex-1 rounded-xl border border-amber-200 bg-white px-3 py-2 text-xs"
            />
            <button
              type="button"
              disabled={submittingId === approval.id}
              onClick={() => void sendDecision(approval.id, "snoozed", {
                snooze_minutes: waitMinutes[approval.id] ?? 15,
                owner_message: waitNotes[approval.id] || "",
              })}
              className="rounded-xl border border-amber-300 bg-white px-3 py-2 text-xs font-bold text-amber-900 disabled:opacity-50"
            >
              Wait
            </button>
          </div>
        </article>
      ))}
    </section>
  );
}
