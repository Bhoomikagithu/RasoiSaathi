"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { User } from "firebase/auth";
import { collection, onSnapshot, query, where, type Firestore } from "firebase/firestore";
import { motion } from "framer-motion";
import { CheckCircle2, Clock, RefreshCw, ShoppingBasket, Star, UtensilsCrossed } from "lucide-react";

interface CookHouseOption {
  householdId: string;
  householdName: string;
  ownerName?: string;
}

interface FoodHistoryEntry {
  id: string;
  category: "food";
  householdId: string;
  householdName: string;
  ownerName: string;
  mealSlot: string;
  planDate: string;
  proposedDish: string;
  ownerSelectedDish?: string | null;
  notes?: string;
  ownerMessage?: string;
  snoozeMinutes?: number | null;
  status: "pending" | "approved" | "countered" | "snoozed" | string;
  timestamp: number;
}

interface GroceryHistoryEntry {
  id: string;
  category: "grocery";
  householdId: string;
  householdName: string;
  ownerName: string;
  items: Array<{ name: string; quantity: string }>;
  status: "PENDING" | "APPROVED" | "PURCHASED" | "REJECTED" | string;
  purchasedStore?: string | null;
  timestamp: number;
}

interface FeedbackHistoryEntry {
  id: string;
  category: "feedback";
  householdId: string;
  householdName: string;
  ownerName: string;
  rating: number;
  comment: string;
  extractedPreferences?: Array<{ title?: string; condition?: string }>;
  timestamp: number;
}

type RequestHistoryEntry = FoodHistoryEntry | GroceryHistoryEntry | FeedbackHistoryEntry;

export type CookRequestCategoryFilter = "all" | "food" | "grocery" | "feedback";

interface CookRequestsTabProps {
  db: Firestore;
  user: User;
  cookHouseholds: CookHouseOption[];
  activeHouseholdId: string | null;
  requestedCategory?: CookRequestCategoryFilter;
  onCategoryChange?: (category: CookRequestCategoryFilter) => void;
  onSelectHousehold?: (householdId: string) => void | Promise<void>;
}

function formatHistoryDate(tsSeconds: number, fallbackDate?: string) {
  if (tsSeconds > 0) {
    return new Intl.DateTimeFormat("en-IN", {
      day: "numeric",
      month: "short",
      hour: "numeric",
      minute: "2-digit",
      hour12: true,
    }).format(new Date(tsSeconds * 1000));
  }
  return fallbackDate || "Recent";
}

function foodStatusMeta(entry: FoodHistoryEntry) {
  const s = (entry.status || "").toLowerCase();
  if (s === "approved") {
    return { label: "Approved", badge: "bg-emerald-50 text-emerald-700" };
  }
  if (s === "countered") {
    return {
      label: entry.ownerSelectedDish ? `Countered · Make ${entry.ownerSelectedDish}` : "Countered",
      badge: "bg-indigo-50 text-indigo-700",
    };
  }
  if (s === "snoozed") {
    return {
      label: entry.snoozeMinutes ? `Wait ${entry.snoozeMinutes} min` : "Snoozed",
      badge: "bg-amber-50 text-amber-800",
    };
  }
  return { label: "Waiting for Owner", badge: "bg-amber-50 text-amber-800" };
}

function groceryStatusMeta(entry: GroceryHistoryEntry) {
  const s = (entry.status || "").toUpperCase();
  if (s === "PURCHASED") {
    return {
      label: entry.purchasedStore ? `Purchased · ${entry.purchasedStore}` : "Purchased",
      badge: "bg-emerald-50 text-emerald-700",
    };
  }
  if (s === "APPROVED") {
    return { label: "Approved by Owner", badge: "bg-emerald-50 text-emerald-700" };
  }
  if (s === "REJECTED") {
    return { label: "Declined", badge: "bg-slate-100 text-slate-600" };
  }
  return { label: "Waiting for Owner", badge: "bg-amber-50 text-amber-800" };
}

export function CookRequestsTab({
  db,
  user,
  cookHouseholds,
  activeHouseholdId,
  requestedCategory,
  onCategoryChange,
}: CookRequestsTabProps) {
  const [houseFilter, setHouseFilter] = useState<string>(activeHouseholdId || "ALL");
  const [localCategoryFilter, setLocalCategoryFilter] = useState<CookRequestCategoryFilter>("all");
  const categoryFilter = requestedCategory ?? localCategoryFilter;
  const setCategoryFilter = useCallback(
    (next: CookRequestCategoryFilter) => {
      if (onCategoryChange) onCategoryChange(next);
      else setLocalCategoryFilter(next);
    },
    [onCategoryChange],
  );
  const [requests, setRequests] = useState<RequestHistoryEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");

  const effectiveHouseFilter = useMemo(() => {
    if (houseFilter === "ALL") return "ALL";
    if (cookHouseholds.some((h) => h.householdId === houseFilter)) return houseFilter;
    if (activeHouseholdId && activeHouseholdId !== "ALL") return activeHouseholdId;
    return "ALL";
  }, [activeHouseholdId, cookHouseholds, houseFilter]);

  const fetchHistory = useCallback(async () => {
    if (cookHouseholds.length === 0) return;
    try {
      const token = await user.getIdToken();
      const response = await fetch("/api/cook/requests-history?household_id=ALL", {
        headers: { Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.detail || "Could not load request history.");
      setRequests(Array.isArray(data.requests) ? data.requests : []);
      setError("");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load request history.");
    } finally {
      setLoading(false);
    }
  }, [cookHouseholds.length, user]);

  useEffect(() => {
    if (cookHouseholds.length === 0) return;
    const initialTimer = window.setTimeout(() => {
      void fetchHistory();
    }, 0);

    const unsubs = cookHouseholds.flatMap((house) => [
      onSnapshot(
        query(
          collection(db, "households", house.householdId, "mealApprovals"),
          where("proposedByUid", "==", user.uid),
        ),
        () => {
          void fetchHistory();
        },
        (err) => console.error(`Could not watch meal approvals for ${house.householdId}:`, err),
      ),
      onSnapshot(
        collection(db, "households", house.householdId, "feedbacks"),
        () => {
          void fetchHistory();
        },
        (err) => console.warn(`Could not watch feedbacks directly for ${house.householdId}:`, err),
      ),
      onSnapshot(
        collection(db, "households", house.householdId, "notifications"),
        () => {
          void fetchHistory();
        },
        (err) => console.warn(`Could not watch notifications for ${house.householdId}:`, err),
      ),
    ]);
    const interval = window.setInterval(() => {
      void fetchHistory();
    }, 12000);

    return () => {
      window.clearTimeout(initialTimer);
      unsubs.forEach((unsub) => unsub());
      window.clearInterval(interval);
    };
  }, [cookHouseholds, db, fetchHistory, user.uid]);

  const filteredRequests = useMemo(
    () =>
      requests.filter((entry) => {
        if (effectiveHouseFilter !== "ALL" && entry.householdId !== effectiveHouseFilter) return false;
        if (categoryFilter !== "all" && entry.category !== categoryFilter) return false;
        return true;
      }),
    [categoryFilter, effectiveHouseFilter, requests],
  );

  const foodCount = useMemo(
    () =>
      requests.filter(
        (r) => r.category === "food" && (effectiveHouseFilter === "ALL" || r.householdId === effectiveHouseFilter),
      ).length,
    [effectiveHouseFilter, requests],
  );
  const groceryCount = useMemo(
    () =>
      requests.filter(
        (r) => r.category === "grocery" && (effectiveHouseFilter === "ALL" || r.householdId === effectiveHouseFilter),
      ).length,
    [effectiveHouseFilter, requests],
  );
  const feedbackCount = useMemo(
    () =>
      requests.filter(
        (r) => r.category === "feedback" && (effectiveHouseFilter === "ALL" || r.householdId === effectiveHouseFilter),
      ).length,
    [effectiveHouseFilter, requests],
  );
  if (cookHouseholds.length === 0) {
    return (
      <section className="mt-6 rounded-2xl border border-[#F1D4C9] bg-white p-5 text-sm text-slate-600 shadow-sm">
        Accept an Owner&apos;s invitation first to view your food, grocery, and feedback history.
      </section>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-4">
      <section className="flex items-end justify-between gap-2">
        <div>
          <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#D93829]">REQUEST HISTORY</p>
          <h1 className="mt-1 text-2xl font-extrabold">Owner Approvals</h1>
          <p className="mt-0.5 text-[11px] text-slate-500">
            Track food suggestions, grocery requests &amp; owner meal feedback.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            setLoading(true);
            void fetchHistory();
          }}
          aria-label="Refresh request history"
          className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-600 shadow-sm hover:border-[#D93829] hover:text-[#D93829]"
        >
          <RefreshCw size={15} className={loading ? "animate-spin" : ""} />
        </button>
      </section>

      <section aria-label="Filter by Owner" className="flex gap-2 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => setHouseFilter("ALL")}
          className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
            effectiveHouseFilter === "ALL"
              ? "bg-[#D93829] text-white shadow-sm"
              : "border border-slate-200 bg-white text-slate-700 hover:border-[#D93829]"
          }`}
        >
          All Owners ({cookHouseholds.length})
        </button>
        {cookHouseholds.map((house) => (
          <button
            key={house.householdId}
            type="button"
            onClick={() => setHouseFilter(house.householdId)}
            className={`shrink-0 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
              effectiveHouseFilter === house.householdId
                ? "bg-[#D93829] text-white shadow-sm"
                : "border border-slate-200 bg-white text-slate-700 hover:border-[#D93829]"
            }`}
          >
            {house.ownerName ? `${house.ownerName} · ${house.householdName}` : house.householdName}
          </button>
        ))}
      </section>

      <section aria-label="Filter by Request Type" className="grid grid-cols-4 gap-1 rounded-2xl border border-slate-100 bg-white p-1.5 shadow-sm">
        <button
          type="button"
          onClick={() => setCategoryFilter("all")}
          className={`rounded-xl px-1 py-2 text-[11px] font-bold transition ${
            categoryFilter === "all" ? "bg-[#FFF5F3] text-[#D93829]" : "text-slate-600 hover:bg-slate-50"
          }`}
        >
          All ({foodCount + groceryCount + feedbackCount})
        </button>
        <button
          type="button"
          onClick={() => setCategoryFilter("food")}
          className={`flex items-center justify-center gap-1 rounded-xl px-1 py-2 text-[11px] font-bold transition ${
            categoryFilter === "food" ? "bg-[#FFF5F3] text-[#D93829]" : "text-slate-600 hover:bg-slate-50"
          }`}
        >
          <UtensilsCrossed size={11} />
          Food ({foodCount})
        </button>
        <button
          type="button"
          onClick={() => setCategoryFilter("grocery")}
          className={`flex items-center justify-center gap-1 rounded-xl px-1 py-2 text-[11px] font-bold transition ${
            categoryFilter === "grocery" ? "bg-[#FFF5F3] text-[#D93829]" : "text-slate-600 hover:bg-slate-50"
          }`}
        >
          <ShoppingBasket size={11} />
          Groceries ({groceryCount})
        </button>
        <button
          type="button"
          onClick={() => setCategoryFilter("feedback")}
          className={`flex items-center justify-center gap-1 rounded-xl px-1 py-2 text-[11px] font-bold transition ${
            categoryFilter === "feedback" ? "bg-[#FFF5F3] text-[#D93829]" : "text-slate-600 hover:bg-slate-50"
          }`}
        >
          <Star size={11} />
          Feedback ({feedbackCount})
        </button>
      </section>

      {error && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-800">
          {error}
        </p>
      )}

      {loading && requests.length === 0 ? (
        <div className="rounded-2xl border border-slate-100 bg-white p-5 text-center text-xs text-slate-500 shadow-sm">
          Loading request history…
        </div>
      ) : filteredRequests.length === 0 ? (
        <div className="rounded-2xl border border-slate-100 bg-white p-5 text-xs leading-relaxed text-slate-500 shadow-sm">
          {categoryFilter === "feedback" ? (
            <>
              No owner feedback yet{effectiveHouseFilter === "ALL" ? "." : " for this Owner."} Feedback shared by an Owner from their Insights page will appear here.
            </>
          ) : (
            <>
              No {categoryFilter === "food" ? "food suggestions" : categoryFilter === "grocery" ? "grocery requests" : "requests"} yet
              {effectiveHouseFilter === "ALL" ? "." : " for this Owner."} Ask Rasoi Saathi in Voice or Chat to suggest a dish or request groceries.
            </>
          )}
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredRequests.map((entry) => {
            if (entry.category === "feedback") {
              return (
                <article
                  key={`feedback-${entry.householdId}-${entry.id}`}
                  className="space-y-2 rounded-2xl border border-[#F1D4C9] bg-[#FFFDFB] p-3.5 shadow-sm"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-amber-50 text-amber-600">
                        <Star size={13} fill="currentColor" />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">
                          Feedback · {entry.ownerName} ({entry.householdName})
                        </p>
                        <p className="text-[10px] text-slate-500">
                          {formatHistoryDate(entry.timestamp)}
                        </p>
                      </div>
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-[10px] font-bold text-amber-800">
                      <Star size={10} fill="currentColor" />
                      {entry.rating}/5
                    </span>
                  </div>
                  <p className="text-sm font-medium leading-relaxed text-slate-900">{entry.comment}</p>
                  {entry.extractedPreferences && entry.extractedPreferences.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 pt-0.5">
                      {entry.extractedPreferences.map((pref, idx) => (
                        <span
                          key={`${pref.title || "pref"}-${idx}`}
                          className="rounded-full border border-[#F1D4C9] bg-[#FFF5F3] px-2.5 py-0.5 text-[10px] font-semibold text-[#B84A39]"
                        >
                          {pref.title ? `${pref.title}: ` : ""}{pref.condition || ""}
                        </span>
                      ))}
                    </div>
                  )}
                </article>
              );
            }

            if (entry.category === "food") {
              const meta = foodStatusMeta(entry);
              const isApproved = entry.status.toLowerCase() === "approved";
              return (
                <article
                  key={`food-${entry.householdId}-${entry.id}`}
                  className="space-y-2 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-2">
                      <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#FFF5F3] text-[#D93829]">
                        <UtensilsCrossed size={13} />
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">
                          Food · {entry.ownerName} ({entry.householdName})
                        </p>
                        <p className="text-[10px] text-slate-500">
                          {entry.mealSlot || "Meal"} · {formatHistoryDate(entry.timestamp, entry.planDate)}
                        </p>
                      </div>
                    </div>
                    <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${meta.badge}`}>
                      {isApproved ? <CheckCircle2 size={11} /> : <Clock size={11} />}
                      {meta.label}
                    </span>
                  </div>
                  <p className="text-sm font-bold text-slate-900">{entry.proposedDish}</p>
                  {entry.notes && (
                    <p className="text-[11px] text-slate-500">Your note: {entry.notes}</p>
                  )}
                  {entry.ownerMessage && (
                    <p className="rounded-xl bg-slate-50 px-3 py-2 text-[11px] font-medium text-slate-700">
                      {entry.ownerName}: &ldquo;{entry.ownerMessage}&rdquo;
                    </p>
                  )}
                </article>
              );
            }

            const meta = groceryStatusMeta(entry);
            const isApproved = ["APPROVED", "PURCHASED"].includes((entry.status || "").toUpperCase());
            return (
              <article
                key={`grocery-${entry.householdId}-${entry.id}`}
                className="space-y-2 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm"
              >
                <div className="flex items-start justify-between gap-2">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-[#FFF5F3] text-[#D93829]">
                      <ShoppingBasket size={13} />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">
                        Groceries · {entry.ownerName} ({entry.householdName})
                      </p>
                      <p className="text-[10px] text-slate-500">
                        {formatHistoryDate(entry.timestamp)}
                      </p>
                    </div>
                  </div>
                  <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2.5 py-0.5 text-[10px] font-bold ${meta.badge}`}>
                    {isApproved ? <CheckCircle2 size={11} /> : <Clock size={11} />}
                    {meta.label}
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {entry.items.map((item, idx) => (
                    <span
                      key={`${item.name}-${idx}`}
                      className="rounded-full border border-slate-200 bg-slate-50 px-2.5 py-1 text-[11px] font-semibold text-slate-700"
                    >
                      {item.name} · {item.quantity}
                    </span>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      )}
    </motion.div>
  );
}