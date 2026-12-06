"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import type { User } from "firebase/auth";
import { collection, doc, onSnapshot, updateDoc, type Firestore } from "firebase/firestore";
import { motion } from "framer-motion";
import { CheckCircle2, Clock, Home, Layers, Mic, Sparkles } from "lucide-react";
import { DynamicFoodImage } from "@/components/DynamicFoodImage";
import { CookMealProposalStatus } from "@/components/CookMealProposalStatus";

interface CookHouseholdMembership {
  householdId: string;
  householdName: string;
  ownerName?: string;
  role: "owner" | "cook";
  displayName?: string;
}

interface CookMealPlan {
  id: string;
  dayOfWeek?: string;
  mealType: string;
  dishName: string;
  targetTime: string;
  imageUrl?: string | null;
  date?: string;
  tag?: string;
  note?: string;
  done?: boolean;
  sourceApprovalId?: string;
}

interface CookKitchenRule {
  id: string;
  title: string;
  condition: string;
  severity: "HARD" | "PREFERENCE" | "GUEST";
  expiresInDays?: number;
  scheduleType?: "today" | "everyday" | "days";
  days?: string[];
  dateISO?: string | null;
  enabled?: boolean;
  createdAt?: { seconds: number };
}

interface HouseLiveSnapshot {
  timezone: string;
  ownerName: string;
  householdName: string;
  meals: CookMealPlan[];
  rules: CookKitchenRule[];
}

export interface CookAgentTurnResult {
  reply?: string;
  detected_language?: string;
  voice_locale?: string;
  tools_triggered?: string[];
  active_household_id?: string;
  latency_ms?: number;
}

interface CookDashboardProps {
  db: Firestore;
  user: User;
  cookHouseholds: CookHouseholdMembership[];
  activeHouseholdId: string | null;
  onSelectHousehold: (householdId: string) => void | Promise<void>;
  onSyncSwitchedHousehold: (householdId: string) => void;
  onOpenAgentTab: () => void;
  onOpenDrawer: () => void;
  liveCall: { isActive: boolean; speaker?: string; text?: string; toolAction?: string };
  onAskCookAgent: (transcript: string, sessionId: string) => Promise<CookAgentTurnResult>;
}

const DEFAULT_TZ = "Asia/Kolkata";

function getDateParts(now: Date, timeZone: string) {
  const shortDay = new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(now);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const get = (t: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === t)?.value || "";
  const iso = `${get("year")}-${get("month")}-${get("day")}`;
  const formattedTime = new Intl.DateTimeFormat("en-IN", {
    timeZone,
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  }).format(now);
  return { shortDay, iso, formattedTime };
}

function isRuleActiveToday(rule: CookKitchenRule, timeZone: string, todayShort: string, todayISO: string) {
  if (rule.enabled === false) return false;
  if (rule.scheduleType === "today" && rule.dateISO !== todayISO) return false;
  if (rule.scheduleType === "days" && !rule.days?.includes(todayShort)) return false;
  if (rule.expiresInDays && rule.expiresInDays > 0 && rule.createdAt?.seconds) {
    const createdISO = getDateParts(new Date(rule.createdAt.seconds * 1000), timeZone).iso;
    const diffDays = Math.floor(
      (new Date(`${todayISO}T00:00:00Z`).getTime() - new Date(`${createdISO}T00:00:00Z`).getTime()) / 86400000,
    );
    if (diffDays >= rule.expiresInDays) return false;
  }
  return true;
}
export function CookDashboard({
  db,
  user,
  cookHouseholds,
  activeHouseholdId,
  onSelectHousehold,
  onSyncSwitchedHousehold,
  onOpenAgentTab,
  onOpenDrawer,
  liveCall,
  onAskCookAgent,
}: CookDashboardProps) {
  const [houseDataMap, setHouseDataMap] = useState<Record<string, HouseLiveSnapshot>>({});
  const [nowTick, setNowTick] = useState<Date>(() => new Date());
  const [askInput, setAskInput] = useState("");
  const [isAsking, setIsAsking] = useState(false);
  const [agentResponse, setAgentResponse] = useState<CookAgentTurnResult | null>(null);
  const [askError, setAskError] = useState("");
  const sessionIdRef = useRef("");

  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(new Date()), 30000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (cookHouseholds.length === 0) return;
    const unsubs: Array<() => void> = [];

    for (const membership of cookHouseholds) {
      const hid = membership.householdId;
      unsubs.push(
        onSnapshot(doc(db, "households", hid), (snap) => {
          const d = snap.data() || {};
          setHouseDataMap((prev) => ({
            ...prev,
            [hid]: {
              timezone: typeof d.timezone === "string" && d.timezone.trim() ? d.timezone : DEFAULT_TZ,
              ownerName: d.ownerName || membership.ownerName || "Owner",
              householdName: d.householdName || membership.householdName || "Household",
              meals: prev[hid]?.meals || [],
              rules: prev[hid]?.rules || [],
            },
          }));
        }),
      );
      unsubs.push(
        onSnapshot(
          collection(db, "households", hid, "meals"),
          (snap) => {
            const meals = snap.docs
              .map((item) => ({ id: item.id, ...item.data() }) as CookMealPlan & { createdAt?: { seconds?: number } })
              .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
            setHouseDataMap((prev) => ({
              ...prev,
              [hid]: {
                timezone: prev[hid]?.timezone || DEFAULT_TZ,
                ownerName: prev[hid]?.ownerName || membership.ownerName || "Owner",
                householdName: prev[hid]?.householdName || membership.householdName || "Household",
                meals,
                rules: prev[hid]?.rules || [],
              },
            }));
          },
          (err) => console.error(`Could not load meals for ${hid}:`, err),
        ),
      );
      unsubs.push(
        onSnapshot(
          collection(db, "households", hid, "rules"),
          (snap) => {
            const rules = snap.docs
              .map((item) => ({ id: item.id, ...item.data() }) as CookKitchenRule)
              .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
            setHouseDataMap((prev) => ({
              ...prev,
              [hid]: {
                timezone: prev[hid]?.timezone || DEFAULT_TZ,
                ownerName: prev[hid]?.ownerName || membership.ownerName || "Owner",
                householdName: prev[hid]?.householdName || membership.householdName || "Household",
                meals: prev[hid]?.meals || [],
                rules,
              },
            }));
          },
          (err) => console.error(`Could not load rules for ${hid}:`, err),
        ),
      );
    }

    return () => {
      unsubs.forEach((unsub) => unsub());
    };
  }, [cookHouseholds, db]);

  const isAllHousesMode = !activeHouseholdId || activeHouseholdId === "ALL";
  const displayedHouses = useMemo(
    () =>
      isAllHousesMode
        ? cookHouseholds
        : cookHouseholds.filter((h) => h.householdId === activeHouseholdId),
    [activeHouseholdId, cookHouseholds, isAllHousesMode],
  );

  const primaryTz = useMemo(() => {
    const firstId = displayedHouses[0]?.householdId;
    return (firstId && houseDataMap[firstId]?.timezone) || DEFAULT_TZ;
  }, [displayedHouses, houseDataMap]);

  const primaryTime = useMemo(() => getDateParts(nowTick, primaryTz), [nowTick, primaryTz]);

  const handleToggleMealDone = async (householdId: string, meal: CookMealPlan) => {
    await updateDoc(doc(db, "households", householdId, "meals", meal.id), { done: !meal.done });
  };

  const handleAsk = async (promptText?: string) => {
    const queryText = (promptText ?? askInput).trim();
    if (!queryText) return;
    if (!sessionIdRef.current) {
      sessionIdRef.current = `cook-${user.uid.slice(0, 8)}-${crypto.randomUUID()}`;
    }
    setIsAsking(true);
    setAskError("");
    try {
      const result = await onAskCookAgent(queryText, sessionIdRef.current);
      setAgentResponse(result);
      if (!promptText) setAskInput("");
      if (result.active_household_id && result.active_household_id !== activeHouseholdId) {
        onSyncSwitchedHousehold(result.active_household_id);
      }
    } catch (error) {
      setAskError(error instanceof Error ? error.message : "Could not reach the Cook assistant.");
    } finally {
      setIsAsking(false);
    }
  };
  if (cookHouseholds.length === 0) {
    return (
      <section className="mt-8 space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
        <p className="text-[10px] font-extrabold tracking-[0.18em] text-[#B84A39]">COOK ACCOUNT</p>
        <h1 className="font-serif text-2xl font-bold">Your linked kitchens</h1>
        <p className="text-sm leading-relaxed text-slate-600">
          Accept an Owner&apos;s invitation from the menu to join a kitchen. Only accepted, active houses appear in All Houses.
        </p>
        <button
          type="button"
          onClick={onOpenDrawer}
          className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white"
        >
          Open invitations and houses
        </button>
      </section>
    );
  }

  return (
    <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
      <section>
        <div className="flex items-center justify-between">
          <p className="text-[10px] font-bold tracking-[0.18em] text-[#B84A39]">COOK VIEW</p>
          <span className="inline-flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-semibold text-slate-600">
            <Clock size={11} />
            {primaryTime.shortDay} · {primaryTime.formattedTime}
          </span>
        </div>
        <h1 className="mt-1 text-3xl font-bold leading-tight tracking-tight">
          Your kitchen,<br />all in one place.
        </h1>
      </section>

      <motion.button
        whileHover={{ y: -2 }}
        whileTap={{ scale: 0.98 }}
        onClick={onOpenAgentTab}
        className="flex w-full items-center justify-between rounded-2xl border border-slate-100 bg-white p-4 text-left shadow-[0_8px_30px_rgb(0,0,0,0.04)] transition"
      >
        <div className="flex min-w-0 items-center gap-3">
          <div className="relative flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-gradient-to-br from-[#FFF5F3] to-[#FDE2DC] text-lg font-semibold text-[#B84A39]">
            R
            <span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white bg-emerald-500" />
          </div>
          <div className="min-w-0">
            <p className="text-sm font-bold">
              {liveCall.isActive ? "Rasoi Saathi · On call" : "Rasoi Saathi"}
            </p>
            <p className="mt-0.5 truncate text-[11px] text-slate-500">
              {liveCall.text || "Tap to open voice assistant"}
            </p>
          </div>
        </div>
        <Mic size={17} className="shrink-0 text-[#D93829]" />
      </motion.button>

      <section aria-label="Switch Owner or House" className="flex gap-2 overflow-x-auto pb-1">
        <button
          type="button"
          onClick={() => void onSelectHousehold("ALL")}
          className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
            isAllHousesMode
              ? "bg-[#D93829] text-white shadow-sm"
              : "border border-slate-200 bg-white text-slate-700 hover:border-[#D93829]"
          }`}
        >
          <Layers size={12} />
          All Houses ({cookHouseholds.length})
        </button>
        {cookHouseholds.map((house) => {
          const selected = activeHouseholdId === house.householdId;
          const liveOwner = houseDataMap[house.householdId]?.ownerName || house.ownerName;
          const liveName = houseDataMap[house.householdId]?.householdName || house.householdName;
          return (
            <button
              key={house.householdId}
              type="button"
              onClick={() => void onSelectHousehold(house.householdId)}
              className={`inline-flex shrink-0 items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-bold transition ${
                selected
                  ? "bg-[#D93829] text-white shadow-sm"
                  : "border border-slate-200 bg-white text-slate-700 hover:border-[#D93829]"
              }`}
            >
              <Home size={12} />
              <span>{liveOwner ? `${liveOwner} · ${liveName}` : liveName}</span>
            </button>
          );
        })}
      </section>

      <form
        onSubmit={(event) => {
          event.preventDefault();
          void handleAsk();
        }}
        className="flex items-center gap-2 rounded-full border border-slate-200 bg-white py-1.5 pl-4 pr-1.5 shadow-[0_8px_25px_rgb(0,0,0,0.05)]"
      >
        <input
          value={askInput}
          onChange={(event) => setAskInput(event.target.value)}
          placeholder={isAllHousesMode ? "Ask Saathi anything across all houses..." : "Ask Saathi anything..."}
          className="min-w-0 flex-1 bg-transparent text-xs font-medium outline-none"
        />
        <button type="button" onClick={onOpenAgentTab} aria-label="Open voice assistant" className="rounded-full p-2 text-slate-400 hover:text-[#D93829]">
          <Mic size={16} />
        </button>
        <motion.button
          whileTap={{ scale: 0.9 }}
          type="submit"
          disabled={isAsking}
          aria-label="Send message"
          className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-tr from-[#D93829] to-[#E85D4A] text-white shadow-sm disabled:opacity-60"
        >
          <span className="text-lg leading-none">{isAsking ? "…" : "↑"}</span>
        </motion.button>
      </form>

      {askError && (
        <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-800">
          {askError}
        </p>
      )}

      {agentResponse?.reply && (
        <motion.div
          initial={{ opacity: 0, y: 6 }}
          animate={{ opacity: 1, y: 0 }}
          className="space-y-2 rounded-2xl border border-[#F1D4C9] bg-[#FFF8F6] p-4 text-xs shadow-sm"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-1 font-bold text-[#B84A39]">
              <Sparkles size={13} />
              Rasoi Saathi
              {agentResponse.detected_language ? ` · ${agentResponse.detected_language}` : ""}
            </span>
            {typeof agentResponse.latency_ms === "number" && (
              <span className="text-[10px] font-semibold text-slate-500">
                {agentResponse.latency_ms} ms
              </span>
            )}
          </div>
          <p className="whitespace-pre-line leading-relaxed text-slate-800">{agentResponse.reply}</p>
          {agentResponse.tools_triggered && agentResponse.tools_triggered.length > 0 && (
            <p className="text-[10px] font-semibold text-emerald-700">
              ✓ Grounded tools: {agentResponse.tools_triggered.join(", ")}
            </p>
          )}
        </motion.div>
      )}
      {!isAllHousesMode && activeHouseholdId && (
        <CookMealProposalStatus db={db} householdId={activeHouseholdId} cookUid={user.uid} />
      )}

      <section className="space-y-3">
        {displayedHouses.map((house) => {
          const snapshot = houseDataMap[house.householdId];
          const tz = snapshot?.timezone || DEFAULT_TZ;
          const dateParts = getDateParts(nowTick, tz);
          const todaysMeals = (snapshot?.meals || []).filter((meal) => {
            if (meal.sourceApprovalId && meal.date !== dateParts.iso) return false;
            return (meal.dayOfWeek || dateParts.shortDay) === dateParts.shortDay;
          });
          const activeRules = (snapshot?.rules || []).filter((rule) =>
            isRuleActiveToday(rule, tz, dateParts.shortDay, dateParts.iso),
          );

          return (
            <article key={house.householdId} className="space-y-3 rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">
                    Owner: {snapshot?.ownerName || house.ownerName || "Owner"}
                  </p>
                  <h2 className="text-sm font-bold text-slate-900">
                    {snapshot?.householdName || house.householdName}
                  </h2>
                </div>
                <span className="rounded-full bg-slate-50 px-2.5 py-1 text-[10px] font-semibold text-slate-500">
                  {dateParts.formattedTime}
                </span>
              </div>

              {todaysMeals.length === 0 ? (
                <p className="rounded-xl bg-slate-50 p-3 text-xs text-slate-500">
                  No meals planned yet for {dateParts.shortDay}. Ask Saathi to suggest or propose a dish to {snapshot?.ownerName || "the Owner"}.
                </p>
              ) : (
                <div className="space-y-2">
                  {todaysMeals.map((meal) => (
                    <div
                      key={meal.id}
                      className={`flex items-center justify-between rounded-xl border border-slate-100 p-2.5 ${meal.done ? "opacity-60" : ""}`}
                    >
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="h-11 w-11 shrink-0 overflow-hidden rounded-lg">
                          <DynamicFoodImage name={meal.dishName} householdId={house.householdId} savedUrl={meal.imageUrl} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-[10px] font-extrabold uppercase text-[#D93829]">
                            {meal.mealType}
                          </p>
                          <p className={`truncate text-xs font-bold ${meal.done ? "line-through" : ""}`}>
                            {meal.dishName}
                          </p>
                          <p className="truncate text-[10px] text-slate-500">
                            {meal.tag || "Regular"}{meal.note ? ` · ${meal.note}` : ""}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleToggleMealDone(house.householdId, meal)}
                        aria-label={meal.done ? `Mark ${meal.dishName} not cooked` : `Mark ${meal.dishName} cooked`}
                        className={`p-1.5 ${meal.done ? "text-emerald-600" : "text-slate-300 hover:text-emerald-600"}`}
                      >
                        <CheckCircle2 size={17} />
                      </button>
                    </div>
                  ))}
                </div>
              )}

              {activeRules.length > 0 && (
                <div className="space-y-1.5 border-t border-slate-100 pt-2.5">
                  <p className="text-[10px] font-bold uppercase tracking-wider text-slate-500">Active Rules Today</p>
                  <div className="flex flex-wrap gap-1.5">
                    {activeRules.map((rule) => (
                      <span
                        key={rule.id}
                        className={`rounded-lg px-2 py-1 text-[10px] font-semibold ${
                          rule.severity === "HARD"
                            ? "bg-[#B84A39]/12 text-[#B84A39]"
                            : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {rule.severity}: {rule.title} — {rule.condition}
                      </span>
                    ))}
                  </div>
                </div>
              )}
            </article>
          );
        })}
      </section>
    </motion.div>
  );
}
