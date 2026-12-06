"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { onAuthStateChanged, RecaptchaVerifier, signInWithEmailAndPassword, signInWithPhoneNumber, signOut, type Auth, type ConfirmationResult, type User } from "firebase/auth";
import { addDoc, arrayUnion, collection, deleteDoc, doc, limit, onSnapshot, orderBy, query, serverTimestamp, setDoc, updateDoc } from "firebase/firestore";
import type { Firestore } from "firebase/firestore";
import { AnimatePresence, motion } from "framer-motion";
import { ArrowLeft, AudioWaveform, BarChart3, Bell, CalendarDays, Check, ClipboardList, Copy, ExternalLink, HelpCircle, Home, Menu, Mic, Pencil, PhoneOff, Settings, ShoppingBasket, Sparkles, Star, Trash2, Wallet, X } from "lucide-react";
import { auth as firebaseAuth, db as firebaseDb, firebaseConfigured } from "@/lib/firebase";
import { DynamicFoodImage } from "@/components/DynamicFoodImage";
import { CookDashboard, type CookAgentTurnResult } from "@/components/CookDashboard";
import { CookMealProposalStatus } from "@/components/CookMealProposalStatus";
import { CookRequestsTab, type CookRequestCategoryFilter } from "@/components/CookRequestsTab";
import { OwnerMealApprovals } from "@/components/OwnerMealApprovals";
import { RasoiLogo } from "@/components/RasoiLogo";
import { useLiveVoiceCall } from "@/lib/useLiveVoiceCall";

type Tab = "home" | "today" | "planner" | "agent" | "pantry" | "insights" | "requests";
type UserRole = "owner" | "cook";
type Store = "blinkit" | "zepto" | "instamart";
interface KitchenRule { id: string; title: string; condition: string; severity: "HARD" | "PREFERENCE" | "GUEST"; expiresInDays?: number; scheduleType?: "today" | "everyday" | "days"; days?: string[]; dateISO?: string; enabled?: boolean; createdAt?: { seconds: number } }
interface GroceryItem { name: string; quantity: string; estimatedPrice: number | null; imageUrl?: string | null }
interface ApprovalRequest { id: string; items: GroceryItem[]; totalAmount: number | null; status: "PENDING" | "APPROVED" | "PURCHASED" | "REJECTED"; createdAt?: { seconds: number }; approvedAt?: { seconds: number }; purchasedAt?: { seconds: number }; rejectedAt?: { seconds: number } }
interface MealPlan { id: string; dayOfWeek?: string; mealType: string; dishName: string; targetTime: string; imageUrl?: string | null; date?: string; tag?: string; note?: string; done?: boolean; sourceApprovalId?: string }
interface LiveCallState { isActive: boolean; speaker?: string; text?: string; toolAction?: string }
interface HouseholdNotification { id: string; householdId?: string; householdName?: string; ownerName?: string; targetRole: "owner" | "cook" | "all"; title: string; message: string; spokenSummary?: string; routeTab?: Tab; routeFilter?: CookRequestCategoryFilter; readBy?: string[]; dismissedBy?: string[]; createdAt?: { seconds: number } }
interface HouseholdMembership { householdId: string; householdName: string; ownerName?: string; role: UserRole; displayName?: string; }
interface HouseholdMember { uid: string; displayName?: string; phoneNumber?: string; role: UserRole; status: string; }
interface CookInvite { inviteId: string; householdName: string; ownerName: string; cookName: string; }
interface OwnerCookInvite { inviteId: string; cookName: string; ownerName: string; status: "pending" | "declined" | "locked"; verificationAttempts: number; }
const ADK_URL = "";
const DEFAULT_HOUSEHOLD_TIMEZONE = "Asia/Kolkata";
const DAYS_OF_WEEK = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const STORE_DETAILS: Record<Store, { name: string; estimatedEtaMinutes: number }> = {
  blinkit: { name: "Blinkit", estimatedEtaMinutes: 12 },
  zepto: { name: "Zepto", estimatedEtaMinutes: 10 },
  instamart: { name: "Swiggy Instamart", estimatedEtaMinutes: 15 },
};
const getTodayShortDay = (timeZone = DEFAULT_HOUSEHOLD_TIMEZONE) =>
  new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(new Date());
const formatApprovalAmount = (amount: number | null) =>
  amount === null ? "Price fetched at checkout" : `₹${amount}`;
const normalizeIndianPhoneInput = (raw: string) => {
  const digits = raw.replace(/\D/g, "");
  if (digits.length === 12 && digits.startsWith("91")) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0")) return digits.slice(1);
  return digits.slice(0, 10);
};
const phoneToAuthEmail = (phone10: string) => `91${phone10}@phone.rasoisaathi.app`;

async function authenticatedBackendRequest(
  user: User,
  action: string,
  body?: object,
  householdId?: string,
  preferFreshToken = false,
) {
  const send = async (forceRefresh: boolean) => {
    let token: string;
    try {
      token = await user.getIdToken(forceRefresh);
    } catch {
      token = await user.getIdToken(false);
    }
    return fetch(`/api/auth/${action}`, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
        ...(householdId ? { "X-Household-Id": householdId } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      cache: "no-store",
      signal: typeof AbortSignal !== "undefined" && "timeout" in AbortSignal ? AbortSignal.timeout(10000) : undefined,
    });
  };
  let response = await send(preferFreshToken);
  if (response.status === 401) {
    response = await send(true);
  }
  const data = await response.json();
  if (!response.ok) throw new Error(data.detail || "Could not complete the authentication request");
  return data;
}

function isApprovalWithinDays(
  approval: ApprovalRequest,
  days: number,
  timeZone = DEFAULT_HOUSEHOLD_TIMEZONE,
) {
  const ts = approval.purchasedAt || approval.approvedAt || approval.rejectedAt || approval.createdAt;
  if (!ts || typeof ts.seconds !== "number") return true;
  const itemISO = dateStrInTimezone(new Date(ts.seconds * 1000), timeZone);
  const currentISO = todayStr(timeZone);
  const diffDays = Math.floor(
    (new Date(`${currentISO}T00:00:00Z`).getTime() - new Date(`${itemISO}T00:00:00Z`).getTime()) / 86400000,
  );
  return diffDays >= 0 && diffDays < days;
}

function buildWeeklySpend(approvals: ApprovalRequest[], timeZone = DEFAULT_HOUSEHOLD_TIMEZONE) {
  const approved = approvals.filter((approval) => approval.status === "APPROVED" || approval.status === "PURCHASED");
  const nowMs = Date.now();
  return Array.from({ length: 7 }, (_, index) => {
    const date = new Date(nowMs - (6 - index) * 86400000);
    const dayKey = dateStrInTimezone(date, timeZone);
    const amount = approved
      .filter((approval) => {
        const ts = approval.purchasedAt || approval.approvedAt || approval.createdAt;
        return ts && typeof ts.seconds === "number" && dateStrInTimezone(new Date(ts.seconds * 1000), timeZone) === dayKey;
      })
      .reduce((sum, approval) => sum + (approval.totalAmount || 0), 0);
    return { day: new Intl.DateTimeFormat("en-US", { timeZone, weekday: "short" }).format(date), amount };
  });
}

function buildMonthlySpend(approvals: ApprovalRequest[], timeZone = DEFAULT_HOUSEHOLD_TIMEZONE) {
  const approved = approvals.filter((approval) => approval.status === "APPROVED" || approval.status === "PURCHASED");
  const currentISO = todayStr(timeZone);
  const currentMs = new Date(`${currentISO}T00:00:00Z`).getTime();
  return [
    { label: "Wk 1", startDaysAgo: 29, endDaysAgo: 21 },
    { label: "Wk 2", startDaysAgo: 20, endDaysAgo: 14 },
    { label: "Wk 3", startDaysAgo: 13, endDaysAgo: 7 },
    { label: "This Wk", startDaysAgo: 6, endDaysAgo: 0 },
  ].map((bucket) => {
    const amount = approved
      .filter((approval) => {
        const ts = approval.purchasedAt || approval.approvedAt || approval.createdAt;
        if (!ts || typeof ts.seconds !== "number") return false;
        const itemISO = dateStrInTimezone(new Date(ts.seconds * 1000), timeZone);
        const diffDays = Math.floor((currentMs - new Date(`${itemISO}T00:00:00Z`).getTime()) / 86400000);
        return diffDays >= bucket.endDaysAgo && diffDays <= bucket.startDaysAgo;
      })
      .reduce((sum, approval) => sum + (approval.totalAmount || 0), 0);
    return { day: bucket.label, amount };
  });
}

function isRuleActiveForDay(rule: KitchenRule, dayShort: string, dayISO: string, timeZone: string) {
  if (rule.enabled === false) return false;
  if (rule.scheduleType === "today") return rule.dateISO === dayISO;
  if (rule.scheduleType === "days") return Boolean(rule.days?.includes(dayShort));
  if (rule.expiresInDays && rule.expiresInDays > 0 && rule.createdAt?.seconds) {
    const createdISO = dateStrInTimezone(new Date(rule.createdAt.seconds * 1000), timeZone);
    const diffDays = Math.floor(
      (new Date(`${dayISO}T00:00:00Z`).getTime() - new Date(`${createdISO}T00:00:00Z`).getTime()) / 86400000,
    );
    if (diffDays >= rule.expiresInDays) return false;
  }
  return true;
}
const dateStrInTimezone = (date: Date, timeZone = DEFAULT_HOUSEHOLD_TIMEZONE) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((part) => part.type === type)?.value;
  const year = value("year");
  const month = value("month");
  const day = value("day");
  if (!year || !month || !day) throw new Error("Could not determine the household-local date");
  return `${year}-${month}-${day}`;
};
const todayStr = (timeZone = DEFAULT_HOUSEHOLD_TIMEZONE) =>
  dateStrInTimezone(new Date(), timeZone);

export default function RasoiSaathiRefinedApp() {
  if (!firebaseConfigured || !firebaseAuth || !firebaseDb) {
    return (
      <div className="min-h-screen bg-[#FAFAFA] px-5 py-10 font-sans text-slate-900">
        <main className="mx-auto flex min-h-[80vh] max-w-md flex-col justify-center">
          <div className="mb-8 flex items-center gap-3">
            <RasoiLogo className="h-11 w-11" />
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p>
              <p className="text-sm font-bold text-slate-800">Kitchen Co-Worker</p>
            </div>
          </div>
          <h1 className="font-serif text-2xl font-bold">Firebase setup needed</h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-600">Add your Firebase web app settings to <code>frontend/.env.local</code>, then restart the frontend. Authentication is disabled until those values are configured.</p>
        </main>
      </div>
    );
  }
  return <ConfiguredRasoiSaathiApp auth={firebaseAuth} db={firebaseDb} />;
}

function ConfiguredRasoiSaathiApp({ auth, db }: { auth: Auth; db: Firestore }) {
  const [activeTab, setActiveTab] = useState<Tab>("home");
  const [userRole, setUserRole] = useState<UserRole | null>(null);
  const [firebaseUser, setFirebaseUser] = useState<User | null>(null);
  const [authReady, setAuthReady] = useState(false);
  const [authMode, setAuthMode] = useState<"login" | "signup">("login");
  const [useOtpLogin, setUseOtpLogin] = useState(false);
  const [authPhone, setAuthPhone] = useState("");
  const [authPassword, setAuthPassword] = useState("");
  const [phoneCode, setPhoneCode] = useState("");
  const [confirmationResult, setConfirmationResult] = useState<ConfirmationResult | null>(null);
  const [authError, setAuthError] = useState("");
  const [authBusy, setAuthBusy] = useState(false);
  const [onboardingRole, setOnboardingRole] = useState<UserRole | null>(null);
  const [ownerSetupName, setOwnerSetupName] = useState("");
  const [newHouseholdName, setNewHouseholdName] = useState("");
  const [cookSetupName, setCookSetupName] = useState("");
  const [setupPassword, setSetupPassword] = useState("");
  const [needsPasswordSetup, setNeedsPasswordSetup] = useState(false);
  const isOtpPasswordResetRef = useRef(false);
  const [cookInviteCode, setCookInviteCode] = useState("");
  const [cookInviteId, setCookInviteId] = useState("");
  const [cookInvitePhone, setCookInvitePhone] = useState("");
  const [cookInviteName, setCookInviteName] = useState("");
  const [cookPendingInvites, setCookPendingInvites] = useState<CookInvite[] | null>(null);
  const [ownerCookInvites, setOwnerCookInvites] = useState<OwnerCookInvite[]>([]);
  const [selectedCookInvite, setSelectedCookInvite] = useState<CookInvite | null>(null);
  const [cookVerificationCode, setCookVerificationCode] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);
  const [pairingError, setPairingError] = useState("");
  const [householdMemberships, setHouseholdMemberships] = useState<HouseholdMembership[]>([]);
  const [activeHouseholdId, setActiveHouseholdId] = useState<string | null>(null);
  const [serverActiveHouseholdId, setServerActiveHouseholdId] = useState<string | null>(null);
  const [householdMembers, setHouseholdMembers] = useState<HouseholdMember[]>([]);
  const [todayDayName, setTodayDayName] = useState("");
  const [householdTimezone, setHouseholdTimezone] = useState(DEFAULT_HOUSEHOLD_TIMEZONE);
  const [selectedDay, setSelectedDay] = useState("");
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [householdName, setHouseholdName] = useState("");
  const [cookName, setCookName] = useState("");
  const [dailyCap, setDailyCap] = useState(0);
  const [weeklyCap, setWeeklyCap] = useState(0);
  const [blockOverCap, setBlockOverCap] = useState(true);
  const [rules, setRules] = useState<KitchenRule[]>([]);
  const [approvals, setApprovals] = useState<ApprovalRequest[]>([]);
  const [notifications, setNotifications] = useState<HouseholdNotification[]>([]);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [cookRequestsCategory, setCookRequestsCategory] = useState<CookRequestCategoryFilter>("all");
  const [meals, setMeals] = useState<MealPlan[]>([]);
  const [liveCall, setLiveCall] = useState<LiveCallState>({ isActive: false });
  const [quickAskInput, setQuickAskInput] = useState("");
  const [isQuickAsking, setIsQuickAsking] = useState(false);
  const [quickAskReply, setQuickAskReply] = useState("");
  const [newNoteInput, setNewNoteInput] = useState("");
  const [isAddingNote, setIsAddingNote] = useState(false);
  const [ownerName, setOwnerName] = useState("");
  const [mealDish, setMealDish] = useState("");
  const [mealType, setMealType] = useState("Lunch");
  const [mealTag, setMealTag] = useState("Regular");
  const [mealNote, setMealNote] = useState("");
  const [editingMealId, setEditingMealId] = useState<string | null>(null);
  const [isAddingMeal, setIsAddingMeal] = useState(false);
  const [isSuggestingMenu, setIsSuggestingMenu] = useState(false);
  const [menuError, setMenuError] = useState("");
  const [mealSaveError, setMealSaveError] = useState("");
  const [ruleSchedule, setRuleSchedule] = useState("everyday");
  const [detectedLanguage, setDetectedLanguage] = useState("");
  const [feedbackRating, setFeedbackRating] = useState(5);
  const [feedbackText, setFeedbackText] = useState("");
  const [isSavingFeedback, setIsSavingFeedback] = useState(false);
  const [feedbackSavedNote, setFeedbackSavedNote] = useState("");
  const [showProfileModal, setShowProfileModal] = useState(false);
  const [showSpendCapModal, setShowSpendCapModal] = useState(false);
  const [showHelpModal, setShowHelpModal] = useState(false);
  const [showDeleteAccountModal, setShowDeleteAccountModal] = useState(false);
  const [isDeletingAccount, setIsDeletingAccount] = useState(false);
  const [settingsError, setSettingsError] = useState("");
  const [preferredStore, setPreferredStore] = useState<Store>("blinkit");
  const [checkoutStore, setCheckoutStore] = useState<Store>("blinkit");
  const [approvedCheckoutOrder, setApprovedCheckoutOrder] = useState<ApprovalRequest | null>(null);
  const [pendingBillAmounts, setPendingBillAmounts] = useState<Record<string, string>>({});
  const [checkoutBillAmount, setCheckoutBillAmount] = useState("");
  const [historyBillEdits, setHistoryBillEdits] = useState<Record<string, string>>({});
  const [pantryFilter, setPantryFilter] = useState<"ALL" | "PURCHASED" | "APPROVED" | "REJECTED">("ALL");
  const [insightsPeriod, setInsightsPeriod] = useState<"week" | "month">("week");
  const [showDirectExpenseForm, setShowDirectExpenseForm] = useState(false);
  const [directExpenseItems, setDirectExpenseItems] = useState("");
  const [directExpenseAmount, setDirectExpenseAmount] = useState("");
  const [directExpenseStore, setDirectExpenseStore] = useState<Store>("blinkit");
  const [isSavingDirectExpense, setIsSavingDirectExpense] = useState(false);
  const [copiedList, setCopiedList] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [approvalError, setApprovalError] = useState("");
  const [profileDraft, setProfileDraft] = useState({ ownerName: "", householdName: "", cookName: "", dailyCap: "", weeklyCap: "", blockOverCap: true, autoBriefCook: true, preferredStore: "blinkit" as Store });
  const recaptchaVerifierRef = useRef<RecaptchaVerifier | null>(null);
  const HOUSEHOLD_ID = activeHouseholdId ?? "";
  const cookDisplayName = cookName.trim() || firebaseUser?.displayName?.trim() || "Cook";
  const activeHouseholdIdRef = useRef(activeHouseholdId);
  const serverActiveHouseholdIdRef = useRef(serverActiveHouseholdId);
  const householdMembershipsRef = useRef(householdMemberships);
  const householdTimezoneRef = useRef(householdTimezone);
  const getFirebaseToken = useCallback(async () => {
    if (!firebaseUser) throw new Error("Please sign in before starting a voice call");
    try {
      return await firebaseUser.getIdToken(false);
    } catch {
      return firebaseUser.getIdToken(true);
    }
  }, [firebaseUser]);
  const clearHouseholdData = useCallback(() => {
    setRules([]);
    setApprovals([]);
    setNotifications([]);
    setMeals([]);
    setHouseholdMembers([]);
    setLiveCall({ isActive: false });
    setHouseholdTimezone(DEFAULT_HOUSEHOLD_TIMEZONE);
  }, []);

  const handleVoiceHouseholdSwitched = useCallback(
    (switchedId: string) => {
      if (!switchedId || switchedId === activeHouseholdIdRef.current) return;
      clearHouseholdData();
      activeHouseholdIdRef.current = switchedId;
      serverActiveHouseholdIdRef.current = switchedId;
      setActiveHouseholdId(switchedId);
      setServerActiveHouseholdId(switchedId);
      if (switchedId === "ALL") {
        setHouseholdName("All Houses");
      } else {
        const matched = householdMembershipsRef.current.find((m) => m.householdId === switchedId);
        setHouseholdName(matched?.householdName || "");
      }
    },
    [clearHouseholdData],
  );

  const liveCallHouseholdScope =
    activeHouseholdId || (userRole === "cook" && householdMemberships.some((m) => m.role === "cook") ? "ALL" : "");

  const { isLiveConnected, isLiveConnecting, liveStatusNote, startLiveCall, stopLiveCall } = useLiveVoiceCall(
    ADK_URL,
    liveCallHouseholdScope,
    getFirebaseToken,
    (message) => {
      if (message.language) setDetectedLanguage(message.language);
      setLiveCall({ isActive: true, speaker: message.speaker, text: message.text });
    },
    handleVoiceHouseholdSwitched,
  );

  useEffect(() => {
    let active = true;
    let unsubscribe: (() => void) | null = null;

    const attachAuthListener = () => {
      if (!active) return;
      unsubscribe = onAuthStateChanged(auth, (user) => {
        if (!active) return;
        setFirebaseUser(user);
        setAuthError("");
        setSelectedCookInvite(null);
        setCookVerificationCode("");
        setPairingError("");
        if (!user) {
          setUserRole(null);
          setHouseholdMemberships([]);
          setActiveHouseholdId(null);
          setServerActiveHouseholdId(null);
          setOnboardingRole(null);
          setCookPendingInvites(null);
          setOwnerCookInvites([]);
          clearHouseholdData();
          setConfirmationResult(null);
          setNeedsPasswordSetup(false);
          isOtpPasswordResetRef.current = false;
          setAuthReady(true);
          return;
        }

        setAuthReady(false);
        void authenticatedBackendRequest(user, "me", undefined, undefined, true)
          .then((data) => {
            if (!active) return;
            const memberships = Array.isArray(data.memberships)
              ? data.memberships.filter((item: HouseholdMembership) =>
                  item &&
                  typeof item.householdId === "string" &&
                  (item.role === "owner" || item.role === "cook"),
                )
              : [];
            const savedRole: UserRole | null =
              data.role === "owner" || data.role === "cook"
                ? data.role
                : memberships[0]?.role === "owner" || memberships[0]?.role === "cook"
                  ? memberships[0].role
                  : null;
            const hasCook = memberships.some((item: HouseholdMembership) => item.role === "cook");
            const scopedMemberships = savedRole
              ? memberships.filter((item: HouseholdMembership) => item.role === savedRole)
              : memberships;
            const activeId =
              savedRole === "cook" && data.activeHouseholdId === "ALL" && hasCook
                ? "ALL"
                : scopedMemberships.some((item: HouseholdMembership) => item.householdId === data.activeHouseholdId)
                  ? data.activeHouseholdId
                  : scopedMemberships[0]?.householdId ?? memberships[0]?.householdId ?? null;
            setHouseholdMemberships(memberships);
            setActiveHouseholdId(activeId);
            setServerActiveHouseholdId(activeId);
            if (typeof data.displayName === "string" && data.displayName.trim()) {
              if (savedRole === "cook") {
                setCookName(data.displayName.trim());
                setCookSetupName(data.displayName.trim());
              } else if (savedRole === "owner") {
                setOwnerName(data.displayName.trim());
                setOwnerSetupName(data.displayName.trim());
              }
            }
            if (activeId === "ALL") {
              setHouseholdName("All Houses");
            } else {
              const membership = memberships.find((item: HouseholdMembership) => item.householdId === activeId);
              if (membership) {
                setHouseholdName(membership.householdName || "");
              }
            }
            if (savedRole === "owner") {
              setUserRole("owner");
              setActiveTab("home");
            } else if (savedRole === "cook") {
              setUserRole("cook");
              setActiveTab("home");
            }
            if (isOtpPasswordResetRef.current) {
              isOtpPasswordResetRef.current = false;
              if (savedRole) {
                setNeedsPasswordSetup(true);
              }
            }
          })
          .catch((error: unknown) => {
            if (active) setAuthError(error instanceof Error ? error.message : "Could not verify household membership");
          })
          .finally(() => {
            if (active) setAuthReady(true);
          });
      });
    };

    if (typeof auth.authStateReady === "function") {
      void auth.authStateReady().finally(() => attachAuthListener());
    } else {
      attachAuthListener();
    }

    return () => {
      active = false;
      unsubscribe?.();
    };
  }, [auth, clearHouseholdData]);

  useEffect(() => {
    activeHouseholdIdRef.current = activeHouseholdId;
    serverActiveHouseholdIdRef.current = serverActiveHouseholdId;
    householdMembershipsRef.current = householdMemberships;
    householdTimezoneRef.current = householdTimezone;
  }, [activeHouseholdId, householdMemberships, serverActiveHouseholdId, householdTimezone]);

  useEffect(() => {
    if (!firebaseUser || !authReady) return;
    let active = true;
    const ownerView = userRole === "owner" && Boolean(activeHouseholdId);
    const refreshInvites = async () => {
      try {
        const data = await authenticatedBackendRequest(
          firebaseUser,
          "invite-list",
          undefined,
          ownerView ? activeHouseholdId ?? undefined : undefined,
        );
        if (!active) return;
        if (ownerView) {
          setOwnerCookInvites(Array.isArray(data.invites) ? data.invites : []);
        } else {
          setCookPendingInvites(Array.isArray(data.invites) ? data.invites : []);
        }
        setPairingError("");
      } catch (error) {
        if (active) {
          setPairingError(error instanceof Error ? error.message : "Could not load household invitations.");
        }
      }
    };
    void refreshInvites();
    const interval = window.setInterval(() => void refreshInvites(), 8000);
    return () => {
      active = false;
      window.clearInterval(interval);
    };
  }, [activeHouseholdId, authReady, firebaseUser, userRole]);

  useEffect(() => {
    if (!firebaseUser) return;
    const unsubscribeMemberships = onSnapshot(
      collection(db, "users", firebaseUser.uid, "households"),
      () => {
        void authenticatedBackendRequest(firebaseUser, "me")
          .then((data) => {
            const memberships = Array.isArray(data.memberships)
              ? data.memberships.filter((item: HouseholdMembership) =>
                  item &&
                  typeof item.householdId === "string" &&
                  (item.role === "owner" || item.role === "cook"),
                )
              : [];
            householdMembershipsRef.current = memberships;
            setHouseholdMemberships(memberships);
            if (!userRole) return;
            if (userRole === "cook" && (activeHouseholdIdRef.current === "ALL" || serverActiveHouseholdIdRef.current === "ALL")) {
              return;
            }
            const roleScoped = memberships.filter((m: HouseholdMembership) => m.role === userRole);
            const selected = roleScoped.find(
              (membership: HouseholdMembership) => membership.householdId === serverActiveHouseholdIdRef.current,
            ) ?? roleScoped[0];
            const selectedId = selected?.householdId ?? null;
            if (selectedId && selectedId !== activeHouseholdIdRef.current) {
              clearHouseholdData();
              activeHouseholdIdRef.current = selectedId;
              setActiveHouseholdId(selectedId);
              setHouseholdName(selected?.householdName || "");
            }
          })
          .catch((error: unknown) => {
            console.error("Could not refresh memberships:", error);
          });
      },
    );
    const unsubscribeUser = onSnapshot(doc(db, "users", firebaseUser.uid), (snapshot) => {
      const activeId = snapshot.exists() ? snapshot.data().activeHouseholdId : null;
      const nextId = typeof activeId === "string" ? activeId : null;
      serverActiveHouseholdIdRef.current = nextId;
      setServerActiveHouseholdId(nextId);
      if (!userRole) return;
      if (nextId === "ALL" && userRole === "cook") {
        if (activeHouseholdIdRef.current !== "ALL") {
          clearHouseholdData();
          activeHouseholdIdRef.current = "ALL";
          setActiveHouseholdId("ALL");
          setHouseholdName("All Houses");
        }
        return;
      }
      const selected = householdMembershipsRef.current.find(
        (membership) => membership.householdId === nextId && membership.role === userRole,
      );
      if (selected && selected.householdId !== activeHouseholdIdRef.current) {
        clearHouseholdData();
        activeHouseholdIdRef.current = selected.householdId;
        setActiveHouseholdId(selected.householdId);
        setHouseholdName(selected.householdName || "");
      }
    });
    return () => {
      unsubscribeMemberships();
      unsubscribeUser();
    };
  }, [db, firebaseUser, clearHouseholdData, userRole]);

  useEffect(() => {
    if (!userRole || !activeHouseholdId || activeHouseholdId === "ALL") return;
    const unsubProfile = onSnapshot(doc(db, "households", HOUSEHOLD_ID), (snap) => {
      if (snap.exists()) {
        const d = snap.data();
        setHouseholdTimezone(
          typeof d.timezone === "string" && d.timezone.trim()
            ? d.timezone
            : DEFAULT_HOUSEHOLD_TIMEZONE,
        );
        setOwnerName(d.ownerName || "");
        setHouseholdName(d.householdName || "");
        setCookName(d.cookName || "");
        setDailyCap(d.dailyCap || 0);
        setWeeklyCap(d.weeklyCap || 0);
        setBlockOverCap(d.blockOverCap !== false);
        setPreferredStore(d.preferredStore || "blinkit");
        setProfileDraft({ ownerName: d.ownerName || "", householdName: d.householdName || "", cookName: d.cookName || "", dailyCap: d.dailyCap ? String(d.dailyCap) : "", weeklyCap: d.weeklyCap ? String(d.weeklyCap) : "", blockOverCap: d.blockOverCap !== false, autoBriefCook: d.autoBriefCook !== false, preferredStore: d.preferredStore || "blinkit" });
      }
    });
    const unsubRules = onSnapshot(collection(db, "households", HOUSEHOLD_ID, "rules"), (snap) => {
      const items = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as KitchenRule)
        .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
      setRules(items);
    });
    const unsubApprovals = userRole === "owner"
      ? onSnapshot(collection(db, "households", HOUSEHOLD_ID, "approvals"), (snap) => {
          const currentApprovals = snap.docs
            .map((d) => ({ id: d.id, ...d.data({ serverTimestamps: "estimate" }) }) as ApprovalRequest)
            .sort((a, b) => {
              const aSec = a.purchasedAt?.seconds ?? a.approvedAt?.seconds ?? a.createdAt?.seconds ?? 0;
              const bSec = b.purchasedAt?.seconds ?? b.approvedAt?.seconds ?? b.createdAt?.seconds ?? 0;
              return bSec - aSec;
            });
          setApprovals(currentApprovals);
        })
      : () => undefined;
    const unsubMeals = onSnapshot(collection(db, "households", HOUSEHOLD_ID, "meals"), (snap) => {
      const items = snap.docs
        .map((d) => ({ id: d.id, ...d.data() }) as MealPlan & { createdAt?: { seconds?: number } })
        .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0));
      setMeals(items);
    });
    const unsubLive = onSnapshot(doc(db, "households", HOUSEHOLD_ID, "liveCall", "current"), (snap) => { if (snap.exists()) setLiveCall(snap.data() as LiveCallState); });
    const unsubMembers = userRole === "owner"
      ? onSnapshot(collection(db, "households", HOUSEHOLD_ID, "members"), (snap) =>
          setHouseholdMembers(snap.docs.map((item) => ({ uid: item.id, ...item.data() }) as HouseholdMember)),
        )
      : () => setHouseholdMembers([]);
    return () => { unsubProfile(); unsubRules(); unsubApprovals(); unsubMeals(); unsubLive(); unsubMembers(); };
  }, [db, userRole, activeHouseholdId, HOUSEHOLD_ID]);

  useEffect(() => {
    if (!userRole) return;
    if (userRole === "cook" && activeHouseholdId === "ALL") {
      const cookHouses = householdMemberships.filter((m) => m.role === "cook");
      if (cookHouses.length === 0) return;
      const byHouse: Record<string, HouseholdNotification[]> = {};
      const unsubs = cookHouses.map((house) =>
        onSnapshot(
          query(collection(db, "households", house.householdId, "notifications"), orderBy("createdAt", "desc"), limit(20)),
          (snap) => {
            byHouse[house.householdId] = snap.docs.map((d) => ({
              id: d.id,
              householdId: house.householdId,
              householdName: house.householdName,
              ownerName: house.ownerName,
              ...d.data(),
            }) as HouseholdNotification);
            const merged = Object.values(byHouse)
              .flat()
              .sort((a, b) => (b.createdAt?.seconds ?? 0) - (a.createdAt?.seconds ?? 0))
              .slice(0, 40);
            setNotifications(merged);
          },
          (err) => console.error(`Could not watch notifications for ${house.householdId}:`, err),
        ),
      );
      return () => {
        unsubs.forEach((unsub) => unsub());
      };
    }
    if (!activeHouseholdId || activeHouseholdId === "ALL") return;
    const matchedHouse = householdMemberships.find((m) => m.householdId === HOUSEHOLD_ID);
    const unsubNotifications = onSnapshot(
      query(collection(db, "households", HOUSEHOLD_ID, "notifications"), orderBy("createdAt", "desc"), limit(30)),
      (snap) =>
        setNotifications(
          snap.docs.map((d) => ({
            id: d.id,
            householdId: HOUSEHOLD_ID,
            householdName: matchedHouse?.householdName || householdName || undefined,
            ownerName: matchedHouse?.ownerName || ownerName || undefined,
            ...d.data(),
          }) as HouseholdNotification),
        ),
    );
    return () => {
      unsubNotifications();
    };
  }, [db, userRole, activeHouseholdId, HOUSEHOLD_ID, householdMemberships, householdName, ownerName]);

  useEffect(() => {
    const today = getTodayShortDay(householdTimezone);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setTodayDayName(today);
  }, [householdTimezone]);

  const pendingApprovals = approvals.filter((a) => a.status === "PENDING");
  const roleHouseholds = householdMemberships.filter((membership) => membership.role === userRole);
  const approvedList = approvals.filter((a) => (a.status === "APPROVED" || a.status === "PURCHASED") && isApprovalWithinDays(a, 7, householdTimezone));
  const insightPeriodDays = insightsPeriod === "month" ? 30 : 7;
  const missingBillCount = approvals.filter(
    (a) => (a.status === "APPROVED" || a.status === "PURCHASED") && isApprovalWithinDays(a, insightPeriodDays, householdTimezone) && a.totalAmount == null,
  ).length;
  const last7DaysSpend = useMemo(
    () => buildWeeklySpend(approvals, householdTimezone),
    [approvals, householdTimezone],
  );
  const last30DaysSpend = useMemo(
    () => buildMonthlySpend(approvals, householdTimezone),
    [approvals, householdTimezone],
  );
  const weeklySpentTotal = last7DaysSpend.reduce((sum, day) => sum + day.amount, 0);
  const monthlySpentTotal = approvals
    .filter((a) => (a.status === "APPROVED" || a.status === "PURCHASED") && isApprovalWithinDays(a, 30, householdTimezone))
    .reduce((sum, a) => sum + (a.totalAmount || 0), 0);
  const totalSpentToday = approvedList.filter((a) => {
    const ts = a.purchasedAt || a.approvedAt || a.createdAt;
    return typeof ts?.seconds === "number"
      && dateStrInTimezone(new Date(ts.seconds * 1000), householdTimezone) === todayStr(householdTimezone);
  }).reduce((sum, a) => sum + (a.totalAmount || 0), 0);
  const recentItems = pendingApprovals[0]?.items || approvedList[0]?.items || [];
  const effectiveSelectedDay = selectedDay || todayDayName;
  const currentHouseholdDateISO = todayStr(householdTimezone);
  const mealsForSelectedDay = meals.filter((meal) => {
    if (meal.sourceApprovalId && meal.date && effectiveSelectedDay === todayDayName && meal.date !== currentHouseholdDateISO) {
      return false;
    }
    return (meal.dayOfWeek || todayDayName) === effectiveSelectedDay;
  });
  const todaysMeals = meals.filter((meal) => {
    if (meal.sourceApprovalId && meal.date && meal.date !== currentHouseholdDateISO) {
      return false;
    }
    return (meal.dayOfWeek || todayDayName) === todayDayName;
  });
  const approvedOrders = approvals.filter((approval) => approval.status === "APPROVED" || approval.status === "PURCHASED");
  const declinedOrders = approvals.filter((approval) => approval.status === "REJECTED");
  const visibleNotifications = userRole
    ? notifications.filter(
        (notification) =>
          (notification.targetRole === "all" || notification.targetRole === userRole) &&
          !(firebaseUser?.uid && notification.dismissedBy?.includes(firebaseUser.uid)),
      )
    : [];
  const unreadNotifications = userRole
    ? visibleNotifications.filter((notification) => !notification.readBy?.includes(userRole))
    : [];
  const speakReplyInDetectedLocale = (replyText: string, locale?: string) => {
    if (!replyText || typeof window === "undefined" || !("speechSynthesis" in window)) return;
    window.speechSynthesis.cancel();
    const utterance = new SpeechSynthesisUtterance(replyText);
    if (locale && locale.trim()) {
      utterance.lang = locale.trim();
    }
    window.speechSynthesis.speak(utterance);
  };
  const applyVoiceResponse = (data: { reply?: string; detected_language?: string; voice_locale?: string }) => {
    if (data.detected_language) setDetectedLanguage(data.detected_language);
    if (data.reply) speakReplyInDetectedLocale(data.reply, data.voice_locale);
  };

  const clearRecaptchaVerifier = useCallback(() => {
    if (recaptchaVerifierRef.current) {
      try {
        recaptchaVerifierRef.current.clear();
      } catch {
        // Ignore cleanup errors if DOM container was already unmounted
      }
      recaptchaVerifierRef.current = null;
    }
    if (typeof document !== "undefined") {
      const container = document.getElementById("recaptcha-container");
      if (container) {
        container.replaceChildren();
      }
    }
  }, []);

  const requestPhoneOtp = async (rawPhone: string) => {
    const phone = normalizeIndianPhoneInput(rawPhone.trim());
    if (!/^\d{10}$/.test(phone)) {
      throw new Error("Enter your 10-digit mobile number.");
    }
    setAuthPhone(phone);
    clearRecaptchaVerifier();
    const hostContainer = document.getElementById("recaptcha-container");
    if (!hostContainer) {
      throw new Error("Verification container is not ready. Please try again.");
    }
    const mountNode = document.createElement("div");
    hostContainer.appendChild(mountNode);
    const verifier = new RecaptchaVerifier(auth, mountNode, {
      size: "invisible",
      "expired-callback": () => {
        clearRecaptchaVerifier();
      },
    });
    recaptchaVerifierRef.current = verifier;
    const result = await signInWithPhoneNumber(auth, `+91${phone}`, verifier);
    setConfirmationResult(result);
    setAuthError("");
  };

  const handlePasswordLogin = async (event: React.FormEvent) => {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError("");
    try {
      const phone = normalizeIndianPhoneInput(authPhone.trim());
      if (!/^\d{10}$/.test(phone)) {
        throw new Error("Enter your 10-digit mobile number.");
      }
      if (!authPassword) {
        throw new Error("Enter your password.");
      }
      setAuthPhone(phone);
      await signInWithEmailAndPassword(auth, phoneToAuthEmail(phone), authPassword);
      setAuthPassword("");
    } catch (error) {
      const code = (error as { code?: string }).code;
      setAuthError(
        code === "auth/invalid-credential" || code === "auth/user-not-found" || code === "auth/wrong-password"
          ? "Incorrect mobile number or password. If you are new or haven't set a password yet, use Sign Up or Verify with OTP below."
          : code === "auth/too-many-requests"
            ? "Too many login attempts. Please wait a moment or sign in with OTP."
            : error instanceof Error
              ? error.message
              : "Could not sign in with password.",
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAuthentication = async (event: React.FormEvent) => {
    event.preventDefault();
    setAuthBusy(true);
    setAuthError("");
    try {
      if (!confirmationResult) {
        await requestPhoneOtp(authPhone);
      } else {
        if (!/^\d{6}$/.test(phoneCode.trim())) throw new Error("Enter the six-digit verification code.");
        if (authMode === "login" && useOtpLogin) {
          isOtpPasswordResetRef.current = true;
        }
        await confirmationResult.confirm(phoneCode.trim());
        clearRecaptchaVerifier();
        setConfirmationResult(null);
        setPhoneCode("");
      }
    } catch (error) {
      const code = (error as { code?: string }).code;
      clearRecaptchaVerifier();
      const host = typeof window !== "undefined" ? window.location.hostname : "this domain";
      setAuthError(
        code === "auth/invalid-verification-code"
          ? "That verification code is incorrect."
          : code === "auth/code-expired"
            ? "That verification code has expired. Tap Resend code to request a new one."
            : code === "auth/invalid-phone-number"
              ? "Enter a valid 10-digit Indian mobile number."
              : code === "auth/billing-not-enabled"
                ? "Real SMS OTP requires the Firebase Blaze billing plan, or add your phone number under Firebase Console → Authentication → Sign-in method → Phone → Phone numbers for testing."
                : code === "auth/unauthorized-domain"
                  ? `Domain "${host}" is not authorized for Firebase Phone Auth. Add "${host}" in Firebase Console → Authentication → Settings → Authorized domains.`
                  : code === "auth/operation-not-allowed"
                    ? "Phone Authentication or the India (+91) SMS region policy is disabled in Firebase Console → Authentication."
                    : code === "auth/quota-exceeded"
                      ? "Firebase daily SMS quota exceeded. Try again later or use a configured Firebase test phone number."
                      : code === "auth/captcha-check-failed" || code === "auth/invalid-app-credential" || code === "auth/missing-client-identifier"
                        ? `reCAPTCHA verification could not complete. Ensure "${host}" is in Firebase Authorized domains and disable any ad/tracker blockers.`
                        : code === "auth/too-many-requests"
                          ? "Too many attempts. Wait a while before requesting another code."
                          : error instanceof Error
                            ? error.message
                            : "Could not verify this phone number.",
      );
    } finally {
      setAuthBusy(false);
    }
  };

  const handleResendOtp = async () => {
    if (authBusy || !authPhone) return;
    setAuthBusy(true);
    setAuthError("");
    try {
      setPhoneCode("");
      await requestPhoneOtp(authPhone);
    } catch (error) {
      clearRecaptchaVerifier();
      setAuthError(error instanceof Error ? error.message : "Could not resend verification code.");
    } finally {
      setAuthBusy(false);
    }
  };

  const loadHouseholdMemberships = async (user: User, preferredHouseholdId?: string, preserveTab = false) => {
    const data = await authenticatedBackendRequest(user, "me");
    const memberships = Array.isArray(data.memberships)
      ? data.memberships.filter((item: HouseholdMembership) =>
          item &&
          typeof item.householdId === "string" &&
          (item.role === "owner" || item.role === "cook"),
        )
      : [];
    const hasCook = memberships.some((item: HouseholdMembership) => item.role === "cook");
    const candidateId = [preferredHouseholdId, data.activeHouseholdId].find(
      (candidate) =>
        (candidate === "ALL" && hasCook) ||
        memberships.some((item: HouseholdMembership) => item.householdId === candidate),
    );
    const selectedId = candidateId ?? memberships[0]?.householdId ?? null;
    if (selectedId === "ALL") {
      setHouseholdMemberships(memberships);
      setActiveHouseholdId("ALL");
      setServerActiveHouseholdId("ALL");
      setUserRole("cook");
      setHouseholdName("All Houses");
      if (!preserveTab) setActiveTab("home");
      return;
    }
    const selected = memberships.find((item: HouseholdMembership) => item.householdId === selectedId);
    const savedRole: UserRole | null =
      data.role === "owner" || data.role === "cook" ? data.role : null;
    setHouseholdMemberships(memberships);
    setActiveHouseholdId(selectedId);
    setServerActiveHouseholdId(selectedId);
    setUserRole(selected?.role ?? savedRole);
    setHouseholdName(selected?.householdName || "");
    if ((selected || savedRole) && !preserveTab) setActiveTab("home");
  };

  const handleChooseRole = async (role: UserRole) => {
    const membership = householdMemberships.find(
      (item) => item.role === role && item.householdId === activeHouseholdId,
    ) ?? householdMemberships.find((item) => item.role === role);
    if (!membership || !firebaseUser) {
      setAuthError("");
      setOnboardingRole(role);
      return;
    }

    setAuthBusy(true);
    setAuthError("");
    try {
      const targetId =
        role === "cook" && activeHouseholdId === "ALL"
          ? "ALL"
          : membership.householdId;
      const active = await authenticatedBackendRequest(firebaseUser, "active-household", {
        household_id: targetId,
      });
      await loadHouseholdMemberships(firebaseUser, active.householdId);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not open this household.");
    } finally {
      setAuthBusy(false);
    }
  };

  const refreshSessionAfterPasswordUpdate = async (user: User, password: string): Promise<User> => {
    const phone10 = normalizeIndianPhoneInput(user.phoneNumber || authPhone);
    if (phone10.length === 10 && password) {
      try {
        const credential = await signInWithEmailAndPassword(auth, phoneToAuthEmail(phone10), password);
        await credential.user.getIdToken(true);
        return credential.user;
      } catch {
        await user.getIdToken(true).catch(() => undefined);
      }
    }
    return user;
  };

  const handleCreateHousehold = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!firebaseUser) return;
    if (setupPassword.length < 6) {
      setAuthError("Password must be at least 6 characters.");
      return;
    }
    setAuthBusy(true);
    setAuthError("");
    try {
      const savedPassword = setupPassword;
      const membership = await authenticatedBackendRequest(firebaseUser, "households", {
        owner_name: ownerSetupName,
        household_name: newHouseholdName,
        password: savedPassword,
      });
      const refreshedUser = await refreshSessionAfterPasswordUpdate(firebaseUser, savedPassword);
      await loadHouseholdMemberships(refreshedUser, membership.householdId);
      setOwnerSetupName("");
      setNewHouseholdName("");
      setSetupPassword("");
      setOnboardingRole(null);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not create the household.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleCreateCookAccount = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!firebaseUser) return;
    if (!cookSetupName.trim()) {
      setAuthError("Enter your name.");
      return;
    }
    if (setupPassword.length < 6) {
      setAuthError("Password must be at least 6 characters.");
      return;
    }
    setAuthBusy(true);
    setAuthError("");
    try {
      const savedPassword = setupPassword;
      await authenticatedBackendRequest(firebaseUser, "cook-profile", {
        cook_name: cookSetupName.trim(),
        password: savedPassword,
      });
      await refreshSessionAfterPasswordUpdate(firebaseUser, savedPassword);
      clearHouseholdData();
      activeHouseholdIdRef.current = null;
      setActiveHouseholdId(null);
      setHouseholdName("");
      setCookName(cookSetupName.trim());
      setSetupPassword("");
      setOnboardingRole(null);
      setUserRole("cook");
      setActiveTab("home");
      setDrawerOpen(true);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not create the Cook account.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleSaveNewPassword = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!firebaseUser) return;
    if (setupPassword.length < 6) {
      setAuthError("Password must be at least 6 characters.");
      return;
    }
    setAuthBusy(true);
    setAuthError("");
    try {
      const savedPassword = setupPassword;
      await authenticatedBackendRequest(firebaseUser, "password", {
        password: savedPassword,
      });
      await refreshSessionAfterPasswordUpdate(firebaseUser, savedPassword);
      setSetupPassword("");
      setNeedsPasswordSetup(false);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not update password.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!firebaseUser || isDeletingAccount) return;
    setIsDeletingAccount(true);
    setAuthError("");
    try {
      stopLiveCall();
      await authenticatedBackendRequest(firebaseUser, "delete-account", {});
      setShowDeleteAccountModal(false);
      setDrawerOpen(false);
      clearHouseholdData();
      setUserRole(null);
      setOnboardingRole(null);
      await signOut(auth).catch(() => undefined);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not delete your account.");
    } finally {
      setIsDeletingAccount(false);
    }
  };

  const handleAcceptCookInvite = async () => {
    if (!firebaseUser || !selectedCookInvite) return;
    setPairingBusy(true);
    setPairingError("");
    try {
      const membership = await authenticatedBackendRequest(firebaseUser, "invite-accept", {
        invite_id: selectedCookInvite.inviteId,
        verification_code: cookVerificationCode.trim(),
      });
      setSelectedCookInvite(null);
      setCookVerificationCode("");
      await loadHouseholdMemberships(firebaseUser, membership.householdId);
      setDrawerOpen(false);
    } catch (error) {
      setPairingError(error instanceof Error ? error.message : "Could not accept this invitation.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleDeclineCookInvite = async (inviteId: string) => {
    if (!firebaseUser) return;
    setPairingBusy(true);
    setPairingError("");
    try {
      await authenticatedBackendRequest(firebaseUser, "invite-decline", { invite_id: inviteId });
      setCookPendingInvites((invites) => invites?.filter((invite) => invite.inviteId !== inviteId) ?? []);
      if (selectedCookInvite?.inviteId === inviteId) setSelectedCookInvite(null);
    } catch (error) {
      setPairingError(error instanceof Error ? error.message : "Could not decline this invitation.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCancelCookInvite = async (inviteId: string) => {
    if (!firebaseUser || !activeHouseholdId) return;
    setPairingBusy(true);
    setPairingError("");
    try {
      await authenticatedBackendRequest(
        firebaseUser,
        "invite-cancel",
        { invite_id: inviteId },
        activeHouseholdId,
      );
      setOwnerCookInvites((invites) => invites.filter((invite) => invite.inviteId !== inviteId));
      if (cookInviteId === inviteId) {
        setCookInviteId("");
        setCookInviteCode("");
      }
    } catch (error) {
      setPairingError(error instanceof Error ? error.message : "Could not cancel this invitation.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleCreateCookInvite = async () => {
    if (!firebaseUser || !activeHouseholdId) return;
    setPairingError("");
    setPairingBusy(true);
    try {
      if (!cookInviteName.trim()) {
        throw new Error("Enter the Cook's name.");
      }
      if (!/^\d{10}$/.test(cookInvitePhone.trim())) {
        throw new Error("Enter the Cook's 10-digit mobile number.");
      }
      const invite = await authenticatedBackendRequest(
        firebaseUser,
        "invites",
        { cook_phone: `+91${cookInvitePhone.trim()}`, cook_name: cookInviteName.trim() },
        activeHouseholdId,
      );
      setCookInviteId(invite.inviteId);
      setCookInviteCode(invite.verificationCode);
      setCookInvitePhone("");
      setCookInviteName("");
      setOwnerCookInvites((invites) => [
        {
          inviteId: invite.inviteId,
          cookName: cookInviteName.trim(),
          ownerName: ownerName,
          status: "pending",
          verificationAttempts: 0,
        },
        ...invites.filter((item) => item.inviteId !== invite.inviteId),
      ]);
    } catch (error) {
      setPairingError(error instanceof Error ? error.message : "Could not create an invite.");
    } finally {
      setPairingBusy(false);
    }
  };

  const handleSwitchHousehold = async (householdId: string, preserveTab = false) => {
    if (!firebaseUser || !householdId || householdId === activeHouseholdId) return;
    try {
      const result = await authenticatedBackendRequest(firebaseUser, "active-household", {
        household_id: householdId,
      });
      await loadHouseholdMemberships(firebaseUser, result.householdId, preserveTab);
      setDrawerOpen(false);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not switch households.");
    }
  };

  const handleRemoveCook = async (cookUid: string) => {
    if (!firebaseUser || !activeHouseholdId) return;
    try {
      const token = await firebaseUser.getIdToken();
      const response = await fetch(
        `/api/auth/households/${encodeURIComponent(activeHouseholdId)}/members/${encodeURIComponent(cookUid)}`,
        {
          method: "DELETE",
          headers: { Authorization: `Bearer ${token}`, "X-Household-Id": activeHouseholdId },
        },
      );
      const result = await response.json();
      if (!response.ok) throw new Error(result.detail || "Could not remove the Cook.");
      setCookInviteId("");
      setCookInviteCode("");
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Could not remove the Cook.");
    }
  };

  const handleSaveProfile = async (event: React.FormEvent) => {
    event.preventDefault();
    const savedDailyCap = Number(profileDraft.dailyCap);
    const savedWeeklyCap = Number(profileDraft.weeklyCap);
    if (!Number.isFinite(savedDailyCap) || savedDailyCap < 0 || !Number.isFinite(savedWeeklyCap) || savedWeeklyCap < 0) {
      setSettingsError("Spend caps must be valid non-negative amounts.");
      return;
    }
    setSettingsError("");
    try {
      await setDoc(doc(db, "households", HOUSEHOLD_ID), { ownerName: profileDraft.ownerName.trim(), householdName: profileDraft.householdName.trim(), cookName: profileDraft.cookName.trim(), dailyCap: savedDailyCap, weeklyCap: savedWeeklyCap, blockOverCap: profileDraft.blockOverCap, autoBriefCook: profileDraft.autoBriefCook, preferredStore: profileDraft.preferredStore }, { merge: true });
      setOwnerName(profileDraft.ownerName.trim());
      setPreferredStore(profileDraft.preferredStore);
      setDailyCap(savedDailyCap);
      setWeeklyCap(savedWeeklyCap);
      setBlockOverCap(profileDraft.blockOverCap);
      setShowProfileModal(false);
    } catch (error) {
      console.error("Could not save household settings:", error);
      setSettingsError("Could not save settings. Check your connection and try again.");
    }
  };

  const handleSaveSpendCap = async (event: React.FormEvent) => {
    event.preventDefault();
    const cap = Number(profileDraft.dailyCap);
    const weekCap = Number(profileDraft.weeklyCap);
    if (!Number.isFinite(cap) || cap < 0 || !Number.isFinite(weekCap) || weekCap < 0) {
      setSettingsError("Spend caps must be valid non-negative amounts.");
      return;
    }
    setSettingsError("");
    try {
      await setDoc(doc(db, "households", HOUSEHOLD_ID), { dailyCap: cap, weeklyCap: weekCap, blockOverCap: profileDraft.blockOverCap }, { merge: true });
      setDailyCap(cap);
      setWeeklyCap(weekCap);
      setBlockOverCap(profileDraft.blockOverCap);
      setShowSpendCapModal(false);
    } catch (error) {
      console.error("Could not save spending limits:", error);
      setSettingsError("Could not save spending limits. Check your connection and try again.");
    }
  };

  const createNotification = async (
    targetRole: HouseholdNotification["targetRole"],
    title: string,
    message: string,
    routeTab: Tab,
    spokenSummary = message,
    routeFilter?: CookRequestCategoryFilter,
  ) => {
    try {
      await addDoc(collection(db, "households", HOUSEHOLD_ID, "notifications"), {
        targetRole,
        title,
        message,
        spokenSummary,
        routeTab,
        ...(routeFilter ? { routeFilter } : {}),
        readBy: [],
        createdAt: serverTimestamp(),
      });
    } catch (error) {
      console.error("Could not save household notification:", error);
    }
  };

  const handleNotificationTap = async (notification: HouseholdNotification) => {
    if (!userRole) return;
    const targetHouseholdId = notification.householdId || HOUSEHOLD_ID;
    try {
      if (targetHouseholdId && targetHouseholdId !== "ALL") {
        await updateDoc(doc(db, "households", targetHouseholdId, "notifications", notification.id), {
          readBy: arrayUnion(userRole),
        });
      }
    } catch (error) {
      console.error("Could not mark notification as read:", error);
    }
    setNotificationsOpen(false);
    const requestedTab = notification.routeTab || "home";
    if (userRole === "cook") {
      const nextTab = requestedTab === "pantry" || requestedTab === "requests"
        ? "requests"
        : requestedTab === "agent"
          ? "agent"
          : "home";
      if (nextTab === "requests") {
        const isFeedback =
          notification.routeFilter === "feedback" ||
          notification.title.toLowerCase().includes("feedback");
        setCookRequestsCategory(isFeedback ? "feedback" : notification.routeFilter || "all");
      }
      setActiveTab(nextTab);
    } else {
      setActiveTab(requestedTab);
    }
    const spoken = notification.spokenSummary || notification.message;
    speakReplyInDetectedLocale(spoken);
  };

  const handleDeleteNotification = async (notification: HouseholdNotification) => {
    const targetHouseholdId = notification.householdId || HOUSEHOLD_ID;
    if (!firebaseUser || !targetHouseholdId || targetHouseholdId === "ALL") return;
    setNotifications((prev) =>
      prev.filter(
        (item) => !(item.id === notification.id && (item.householdId || HOUSEHOLD_ID) === targetHouseholdId),
      ),
    );
    try {
      const token = await firebaseUser.getIdToken();
      const response = await fetch(
        `/api/households/${encodeURIComponent(targetHouseholdId)}/notifications/${encodeURIComponent(notification.id)}`,
        {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
            "X-Household-Id": targetHouseholdId,
          },
          cache: "no-store",
        },
      );
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        throw new Error(data.detail || "Could not delete notification");
      }
    } catch (error) {
      console.error("Could not delete notification:", error);
    }
  };

  const callADK = async (
    text: string,
    sessionId: string,
    speak = false,
  ): Promise<CookAgentTurnResult> => {
    const scopeId = activeHouseholdId || (userRole === "cook" ? "ALL" : "");
    if (!firebaseUser || !scopeId) throw new Error("Please join a household before asking the assistant");
    const token = await firebaseUser.getIdToken();
    const response = await fetch("/api/cook-turn", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "X-Household-Id": scopeId,
      },
      body: JSON.stringify({ household_id: scopeId, session_id: sessionId, transcript: text }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(error.detail || "ADK backend unavailable");
    }
    const result = (await response.json()) as CookAgentTurnResult;
    if (speak) applyVoiceResponse(result);
    else if (result.detected_language) setDetectedLanguage(result.detected_language);
    return result;
  };

  const getOwnerAuthorizationHeader = async () => {
    if (!firebaseUser || userRole !== "owner" || !activeHouseholdId) throw new Error("Owner sign-in is required for this action");
    return {
      Authorization: `Bearer ${await firebaseUser.getIdToken()}`,
      "X-Household-Id": activeHouseholdId,
    };
  };

  const ownerSessionIdRef = useRef("");

  const handleQuickAsk = async (promptText?: string) => {
    const text = promptText || quickAskInput;
    if (!text.trim()) return;
    if (!ownerSessionIdRef.current) {
      ownerSessionIdRef.current = `owner-${crypto.randomUUID()}`;
    }
    setIsQuickAsking(true);
    try {
      const result = await callADK(text, ownerSessionIdRef.current, false);
      setQuickAskReply(result.reply || "");
      setQuickAskInput("");
    } catch (error) {
      console.error("Could not process the owner's kitchen request:", error);
      setQuickAskReply(
        error instanceof Error ? error.message : "Could not complete the kitchen request.",
      );
    }
    finally { setIsQuickAsking(false); }
  };

  const handleAddInstruction = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!newNoteInput.trim()) return;
    setIsAddingNote(true);
    try {
      const response = await fetch("/api/parse-instruction", { method: "POST", headers: { "Content-Type": "application/json", ...await getOwnerAuthorizationHeader() }, body: JSON.stringify({ instruction: newNoteInput, mode: "rule" }) });
      if (!response.ok) throw new Error(`Rule parsing failed with status ${response.status}`);
      const data = await response.json();
      const scheduleType = ruleSchedule === "today" ? "today" : ruleSchedule === "selected-day" || ruleSchedule === "weekends" ? "days" : "everyday";
      const scheduledDays = ruleSchedule === "selected-day"
        ? [effectiveSelectedDay]
        : ruleSchedule === "weekends"
          ? ["Sat", "Sun"]
          : ruleSchedule === "today"
            ? [todayDayName]
            : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
      const addedRules = data.rules || [];
      for (const rule of addedRules) {
        await addDoc(collection(db, "households", HOUSEHOLD_ID, "rules"), {
          ...rule,
          scheduleType,
          days: scheduledDays,
          dateISO: ruleSchedule === "today" ? todayStr(householdTimezone) : null,
          enabled: true,
          createdAt: serverTimestamp(),
        });
      }
      if (addedRules.length > 0) {
        await createNotification("cook", "New kitchen instruction", newNoteInput.trim(), "agent");
      }
      setNewNoteInput("");
    } catch (error) {
      console.error("Could not add rule:", error);
      setMealSaveError(error instanceof Error ? error.message : "Could not save rule. Please try again.");
    } finally { setIsAddingNote(false); }
  };

  const handleDeleteRule = async (id: string) => deleteDoc(doc(db, "households", HOUSEHOLD_ID, "rules", id));

  const handleAddMeal = async (event: React.FormEvent, dayOverride?: string) => {
    event.preventDefault();
    if (!mealDish.trim()) return;
    const dish = mealDish.trim();
    const note = mealNote.trim();
    const day = dayOverride || (activeTab === "today" ? todayDayName : effectiveSelectedDay);
    const mealBeingEditedId = editingMealId;
    const existingSlotMeal = !mealBeingEditedId
      ? meals.find(
          (m) =>
            (m.dayOfWeek || todayDayName) === day &&
            m.mealType === mealType &&
            (!m.sourceApprovalId || !m.date || m.date === todayStr(householdTimezone)),
        )
      : undefined;
    if (existingSlotMeal) {
      setMealSaveError(
        `${existingSlotMeal.dishName} is already planned for ${day} ${mealType}. Edit that meal to change it.`,
      );
      return;
    }

    setMealDish("");
    setMealNote("");
    setMealTag("Regular");
    setEditingMealId(null);
    setMealSaveError("");
    setIsAddingMeal(true);
    try {
      const response = await fetch("/api/owner/meal-plans", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...await getOwnerAuthorizationHeader() },
        body: JSON.stringify({
          day,
          meals: [{
            meal_type: mealType,
            dish_name: dish,
            tag: mealTag,
            cook_note: note,
            ...(mealBeingEditedId ? { meal_id: mealBeingEditedId } : {}),
          }],
        }),
      });
      const resultData = await response.json();
      if (!response.ok) {
        throw new Error(resultData.detail || "Could not save this meal");
      }
      const saveResult = Array.isArray(resultData.results) ? resultData.results[0] : null;
      if (saveResult?.status === "already_planned") {
        setMealSaveError(saveResult.message || "This meal is already planned.");
        return;
      }
      if (!saveResult?.ok) {
        throw new Error(saveResult?.message || saveResult?.error || "Could not save this meal");
      }
      if (typeof resultData.notificationError === "string" && resultData.notificationError) {
        setMealSaveError(resultData.notificationError);
      }
    } catch (error) {
      console.error("Could not save meal:", error);
      setMealDish(dish);
      setMealNote(note);
      setMealTag(mealTag);
      setEditingMealId(mealBeingEditedId);
      setMealSaveError(error instanceof Error ? error.message : "Could not save this meal.");
    } finally {
      setIsAddingMeal(false);
    }
  };

  const handleEditMeal = (meal: MealPlan) => {
    setEditingMealId(meal.id);
    setMealType(meal.mealType);
    setMealDish(meal.dishName);
    setMealTag(meal.tag || "Regular");
    setMealNote(meal.note || "");
  };

  const handleSmartFillDay = async (dayOverride?: string) => {
    const targetDay = dayOverride || (activeTab === "today" ? todayDayName : effectiveSelectedDay);
    const targetDayMeals = meals.filter((meal) => (meal.dayOfWeek || todayDayName) === targetDay);
    setIsSuggestingMenu(true);
    setMenuError("");
    try {
      const todayISO = todayStr(householdTimezone);
      const relevantRules = rules
        .filter((rule) => {
          if (rule.enabled === false) return false;
          if (rule.scheduleType === "today") return targetDay === todayDayName && rule.dateISO === todayISO;
          if (rule.scheduleType === "days") return rule.days?.includes(targetDay);
          if (rule.expiresInDays && rule.expiresInDays > 0 && rule.createdAt?.seconds) {
            const createdISO = dateStrInTimezone(new Date(rule.createdAt.seconds * 1000), householdTimezone);
            const diffDays = Math.floor(
              (new Date(`${todayISO}T00:00:00Z`).getTime() - new Date(`${createdISO}T00:00:00Z`).getTime()) / 86400000,
            );
            if (diffDays >= rule.expiresInDays) return false;
          }
          return true;
        })
        .map((rule) => `${rule.severity}: ${rule.title} — ${rule.condition}`);
      const response = await fetch("/api/suggest-menu", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...await getOwnerAuthorizationHeader() },
        body: JSON.stringify({
          day: targetDay,
          rules: relevantRules,
          existingMeals: targetDayMeals.map((m) => `${m.mealType}: ${m.dishName}`),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not generate menu suggestions");

      const existingSlots = new Set(targetDayMeals.map((meal) => meal.mealType));
      const seenSuggestionSlots = new Set<string>();
      const missingMeals = (Array.isArray(data.meals)
        ? data.meals as Array<{ mealType: string; dishName: string; tag: string; cookNote: string }>
        : [])
        .filter((suggestion) => {
          if (existingSlots.has(suggestion.mealType) || seenSuggestionSlots.has(suggestion.mealType)) {
            return false;
          }
          seenSuggestionSlots.add(suggestion.mealType);
          return true;
        })
        .slice(0, 3);
      if (missingMeals.length === 0) {
        setMenuError("This day already has meals planned for every suggested slot. Edit or remove a meal first.");
        return;
      }

      const saveResponse = await fetch("/api/owner/meal-plans", {
        method: "POST",
        headers: { "Content-Type": "application/json", ...await getOwnerAuthorizationHeader() },
        body: JSON.stringify({
          day: targetDay,
          meals: missingMeals.map((suggestion) => ({
            meal_type: suggestion.mealType,
            dish_name: suggestion.dishName,
            tag: suggestion.tag,
            cook_note: suggestion.cookNote,
          })),
        }),
      });
      const saveData = await saveResponse.json();
      if (!saveResponse.ok) throw new Error(saveData.detail || "Could not save menu suggestions");

      const saveResults = Array.isArray(saveData.results) ? saveData.results as Array<{
        ok?: boolean;
        status?: string;
        error?: string;
        message?: string;
      }> : [];
      const nonPastFailedSave = saveResults.find((result) => !result.ok && result.error !== "PAST_MEAL_SLOT");
      const failedSave = nonPastFailedSave || saveResults.find((result) => !result.ok);
      if (saveData.savedCount === 0) {
        setMenuError(
          failedSave?.error === "PAST_MEAL_SLOT"
            ? "Today's earlier meal slots have already passed. Use the Weekly Planner tab to smart-fill tomorrow or upcoming days."
            : failedSave?.message || "No new suggestions were saved. Check the existing menu and active household rules.",
        );
      } else if (nonPastFailedSave?.message) {
        setMenuError(`${saveData.savedCount} meal(s) saved. Another suggestion was not saved: ${nonPastFailedSave.message}`);
      } else if (typeof saveData.notificationError === "string" && saveData.notificationError) {
        setMenuError(saveData.notificationError);
      }
    } catch (error) {
      console.error("Could not smart-fill the selected day:", error);
      setMenuError(error instanceof Error ? error.message : "Could not generate menu suggestions");
    } finally {
      setIsSuggestingMenu(false);
    }
  };

  const handleApproveOrder = async (request: ApprovalRequest) => {
    setApprovalError("");
    const rawBill = (pendingBillAmounts[request.id] ?? "").trim();
    const parsedBill = rawBill ? Number(rawBill) : request.totalAmount;
    if (rawBill && (!Number.isFinite(parsedBill) || (parsedBill ?? -1) < 0)) {
      setApprovalError("Enter a valid non-negative bill amount (₹).");
      return;
    }
    const effectiveAmount = rawBill ? Number(parsedBill) : request.totalAmount;
    if (
      effectiveAmount === null
      && blockOverCap
      && (dailyCap > 0 || weeklyCap > 0)
    ) {
      setApprovalError("Enter the bill/estimated amount (₹) above to check against your spend cap before approving.");
      return;
    }
    if (effectiveAmount !== null && blockOverCap && dailyCap > 0 && totalSpentToday + effectiveAmount > dailyCap) {
      setApprovalError(`Blocked: this order would exceed the daily cap of ₹${dailyCap}.`);
      return;
    }
    const weeklySpent = last7DaysSpend.reduce((sum, day) => sum + day.amount, 0);
    if (effectiveAmount !== null && blockOverCap && weeklyCap > 0 && weeklySpent + effectiveAmount > weeklyCap) {
      setApprovalError(`Blocked: this order would exceed the weekly cap of ₹${weeklyCap}.`);
      return;
    }
    const clipboardWrite = navigator.clipboard
      ? navigator.clipboard.writeText(request.items.map((item) => `${item.name} (${item.quantity})`).join(", ")).then(() => true).catch(() => false)
      : Promise.resolve(false);
    try {
      await updateDoc(doc(db, "households", HOUSEHOLD_ID, "approvals", request.id), {
        status: "APPROVED",
        totalAmount: effectiveAmount,
        approvedAt: serverTimestamp(),
      });
      const updatedOrder: ApprovalRequest = { ...request, status: "APPROVED", totalAmount: effectiveAmount };
      setCopyError("");
      setCheckoutStore(preferredStore);
      setCheckoutBillAmount(effectiveAmount !== null ? String(effectiveAmount) : "");
      setApprovedCheckoutOrder(updatedOrder);
      const copied = await clipboardWrite;
      setCopiedList(copied);
      if (!copied) setCopyError("Clipboard access is unavailable. You can still copy the item list below.");
      await createNotification("cook", "Grocery request approved", `Your grocery request was approved. ${formatApprovalAmount(effectiveAmount)}.`, "requests");
    } catch (error) {
      console.error("Could not approve grocery request:", error);
      setApprovalError("Could not approve this order. Check your connection and try again.");
    }
  };

  const handleRejectOrder = async (request: ApprovalRequest) => {
    setApprovalError("");
    try {
      await updateDoc(doc(db, "households", HOUSEHOLD_ID, "approvals", request.id), {
        status: "REJECTED",
        rejectedAt: serverTimestamp(),
      });
      await createNotification("cook", "Grocery request declined", `The grocery request was declined. ${formatApprovalAmount(request.totalAmount)}.`, "requests");
    } catch (error) {
      console.error("Could not decline grocery request:", error);
      setApprovalError("Could not decline this order. Check your connection and try again.");
    }
  };

  const handleConfirmPurchase = async () => {
    if (!approvedCheckoutOrder) return;
    const rawCheckout = checkoutBillAmount.trim();
    const parsedCheckout = rawCheckout ? Number(rawCheckout) : approvedCheckoutOrder.totalAmount;
    if (rawCheckout && (!Number.isFinite(parsedCheckout) || (parsedCheckout ?? -1) < 0)) {
      setApprovalError("Enter a valid non-negative checkout amount (₹).");
      return;
    }
    const finalAmount = rawCheckout ? Number(parsedCheckout) : approvedCheckoutOrder.totalAmount;
    const storeDetails = STORE_DETAILS[checkoutStore];
    setApprovalError("");
    try {
      await updateDoc(doc(db, "households", HOUSEHOLD_ID, "approvals", approvedCheckoutOrder.id), {
        status: "PURCHASED",
        totalAmount: finalAmount,
        purchasedStore: checkoutStore,
        purchasedAt: serverTimestamp(),
      });
      const purchaseMessage = `The approved grocery order has been purchased. ${formatApprovalAmount(finalAmount)}. Delivery may take about ${storeDetails.estimatedEtaMinutes} minutes via ${storeDetails.name}; check the store app for its current ETA.`;
      await createNotification(
        "cook",
        `Groceries purchased · estimated ${storeDetails.estimatedEtaMinutes} min`,
        purchaseMessage,
        "requests",
        `Your approved groceries have been purchased through ${storeDetails.name}. Delivery is estimated at about ${storeDetails.estimatedEtaMinutes} minutes; please check the store app for the current ETA.`,
      );
      setCheckoutBillAmount("");
      setApprovedCheckoutOrder(null);
    } catch (error) {
      console.error("Could not mark order purchased:", error);
      setApprovalError("Could not save purchase bill. Check your connection and try again.");
    }
  };

  const handleSaveHistoryBill = async (approvalId: string) => {
    const raw = (historyBillEdits[approvalId] ?? "").trim();
    const value = Number(raw);
    if (!raw || !Number.isFinite(value) || value < 0) {
      setApprovalError("Enter a valid non-negative amount (₹) to save the expense.");
      return;
    }
    setApprovalError("");
    try {
      await updateDoc(doc(db, "households", HOUSEHOLD_ID, "approvals", approvalId), {
        totalAmount: value,
      });
      setHistoryBillEdits((prev) => {
        const next = { ...prev };
        delete next[approvalId];
        return next;
      });
    } catch (error) {
      console.error("Could not update grocery bill:", error);
      setApprovalError("Could not update the saved bill amount.");
    }
  };

  const handleLogDirectExpense = async (event: React.FormEvent) => {
    event.preventDefault();
    const itemNames = directExpenseItems
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const amount = Number(directExpenseAmount.trim());
    if (itemNames.length === 0) {
      setApprovalError("Enter at least one grocery item (comma-separated).");
      return;
    }
    if (!directExpenseAmount.trim() || !Number.isFinite(amount) || amount < 0) {
      setApprovalError("Enter a valid non-negative bill amount (₹).");
      return;
    }
    setApprovalError("");
    setIsSavingDirectExpense(true);
    try {
      await addDoc(collection(db, "households", HOUSEHOLD_ID, "approvals"), {
        items: itemNames.map((name) => ({ name: name.slice(0, 120), quantity: "1 pack", estimatedPrice: null })),
        totalAmount: amount,
        status: "PURCHASED",
        purchasedStore: directExpenseStore,
        purchasedAt: serverTimestamp(),
        createdAt: serverTimestamp(),
      });
      setDirectExpenseItems("");
      setDirectExpenseAmount("");
      setShowDirectExpenseForm(false);
    } catch (error) {
      console.error("Could not log direct grocery purchase:", error);
      setApprovalError("Could not save grocery expense. Check your connection and try again.");
    } finally {
      setIsSavingDirectExpense(false);
    }
  };

  const openQuickCommerceApp = (store: Store, items: GroceryItem[]) => {
    setCheckoutStore(store);
    const search = encodeURIComponent(items.map((item) => item.name).join(" "));
    const urls: Record<Store, string> = {
      blinkit: `https://blinkit.com/s/?q=${search}`,
      zepto: `https://www.zeptonow.com/search?query=${search}`,
      instamart: `https://www.swiggy.com/instamart/search?custom_back=true&query=${search}`,
    };
    window.open(urls[store], "_blank", "noopener,noreferrer");
  };

  const handleSaveEveningFeedback = async (event: React.FormEvent) => {
    event.preventDefault();
    const rawFeedback = feedbackText.trim();
    if (!rawFeedback || !HOUSEHOLD_ID) return;
    setIsSavingFeedback(true);
    setFeedbackSavedNote("");
    try {
      const authHeaders = await getOwnerAuthorizationHeader();
      let added: Array<{ title?: string; condition?: string }> = [];
      try {
        const response = await fetch("/api/parse-instruction", {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          body: JSON.stringify({ instruction: rawFeedback, mode: "feedback", rating: feedbackRating }),
        });
        if (response.ok) {
          const data = await response.json();
          added = Array.isArray(data.rules) ? data.rules : [];
        }
      } catch (parseError) {
        console.warn("Could not extract culinary preference from feedback:", parseError);
      }

      const extractedPreferences = added.map((r) => ({
        title: typeof r.title === "string" ? r.title : "",
        condition: typeof r.condition === "string" ? r.condition : "",
      }));

      const feedbackResponse = await fetch(
        `/api/households/${encodeURIComponent(HOUSEHOLD_ID)}/feedback`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json", ...authHeaders },
          body: JSON.stringify({
            rating: feedbackRating,
            comment: rawFeedback,
            extracted_preferences: extractedPreferences,
          }),
        },
      );
      const feedbackData = await feedbackResponse.json().catch(() => ({}));
      if (!feedbackResponse.ok) {
        throw new Error(feedbackData.detail || "Could not save meal feedback.");
      }

      setFeedbackText("");
      setFeedbackSavedNote(
        added.length > 0
          ? `Feedback shared with Cook & saved ${added.length} preference(s) to Kitchen Memory.`
          : "Feedback shared with Cook.",
      );
    } catch (error) {
      console.error("Could not save feedback:", error);
      setFeedbackSavedNote(error instanceof Error ? error.message : "Could not save feedback.");
    } finally {
      setIsSavingFeedback(false);
    }
  };

  const activeInsightSeries = insightsPeriod === "month" ? last30DaysSpend : last7DaysSpend;
  const maxChartSpend = Math.max(...activeInsightSeries.map((day) => day.amount), 1);
  const title = { home: householdName || "Your Kitchen", today: "Today's Kitchen", planner: "Weekly Planner", agent: "Voice Agent", pantry: "Groceries & Expenses", insights: "Kitchen Insights", requests: "Cook Requests" }[activeTab];
  const inviteAcceptanceDialog = selectedCookInvite && (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-sm">
      <div role="dialog" aria-modal="true" aria-labelledby="invite-accept-title" className="w-full max-w-sm space-y-4 rounded-3xl bg-white p-6 shadow-2xl">
        <div>
          <h2 id="invite-accept-title" className="text-lg font-extrabold">Confirm your household invite</h2>
          <p className="mt-1 text-sm text-slate-600">
            Enter the four-digit code shared by {selectedCookInvite.ownerName || "the Owner"} for{" "}
            {selectedCookInvite.householdName || "this household"}.
          </p>
        </div>
        <label className="block text-xs font-bold">
          Confirmation code
          <input
            autoFocus
            inputMode="numeric"
            autoComplete="one-time-code"
            maxLength={4}
            value={cookVerificationCode}
            onChange={(event) => setCookVerificationCode(event.target.value.replace(/\D/g, "").slice(0, 4))}
            className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-3 text-center font-mono text-xl tracking-[0.5em]"
          />
        </label>
        {pairingError && <p role="alert" className="text-xs text-red-700">{pairingError}</p>}
        <div className="flex gap-2">
          <button
            type="button"
            disabled={pairingBusy}
            onClick={() => { setSelectedCookInvite(null); setCookVerificationCode(""); setPairingError(""); }}
            className="flex-1 rounded-xl border border-slate-200 py-2.5 text-sm font-semibold disabled:opacity-50"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={pairingBusy || cookVerificationCode.length !== 4}
            onClick={() => void handleAcceptCookInvite()}
            className="flex-1 rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-2.5 text-sm font-bold text-white disabled:opacity-50"
          >
            {pairingBusy ? "Checking…" : "Confirm & join"}
          </button>
        </div>
      </div>
    </div>
  );

  if (!authReady) {
    return (
      <div className="min-h-screen bg-[#FAFAFA] px-5 py-10 font-sans text-slate-900">
        <main className="mx-auto flex min-h-[80vh] max-w-md flex-col justify-center">
          <div className="mb-6 flex items-center gap-3">
            <RasoiLogo className="h-11 w-11" />
            <div>
              <p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p>
              <p className="text-sm font-bold text-slate-800">Kitchen Co-Worker</p>
            </div>
          </div>
          <div className="rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
            <p className="text-sm font-bold text-slate-800">Checking your sign-in…</p>
            <p className="mt-1 text-xs text-slate-500">Connecting to your kitchen workspace.</p>
          </div>
        </main>
      </div>
    );
  }

  if (!firebaseUser) {
    const isPasswordLoginView = authMode === "login" && !useOtpLogin && !confirmationResult;
    return (
      <div className="min-h-screen bg-[#FAFAFA] px-5 py-10 font-sans text-slate-900">
        <main className="mx-auto flex min-h-[80vh] max-w-md flex-col justify-center">
          <div className="mb-8 flex items-center gap-3"><RasoiLogo className="h-11 w-11" /><div><p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p><p className="text-sm font-bold text-slate-800">Kitchen Co-Worker</p></div></div>
          <p className="text-[10px] font-extrabold tracking-[0.18em] text-[#B84A39]">SECURE HOUSEHOLD ACCESS</p>
          <h1 className="mt-2 font-serif text-3xl font-bold">{confirmationResult ? "Verify your phone" : authMode === "login" ? "Welcome back" : "Create your account"}</h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-500">
            {confirmationResult ? `Enter the 6-digit OTP sent to +91 ${authPhone}.` : isPasswordLoginView ? "Log in directly with your registered mobile number and password." : "Verify your 10-digit mobile number with a one-time SMS code to get started."}
          </p>
          {!confirmationResult && (
            <div className="mt-6 grid grid-cols-2 gap-1.5 rounded-2xl border border-[#F1D4C9] bg-white p-1.5 shadow-sm">
              <button type="button" onClick={() => { setAuthMode("login"); setUseOtpLogin(false); setAuthError(""); }} className={`rounded-xl py-2.5 text-xs font-extrabold transition ${authMode === "login" ? "bg-gradient-to-r from-[#D93829] to-[#B82D20] text-white shadow-sm" : "text-slate-600 hover:bg-slate-50"}`}>Log In</button>
              <button type="button" onClick={() => { setAuthMode("signup"); setUseOtpLogin(false); setAuthError(""); }} className={`rounded-xl py-2.5 text-xs font-extrabold transition ${authMode === "signup" ? "bg-gradient-to-r from-[#D93829] to-[#B82D20] text-white shadow-sm" : "text-slate-600 hover:bg-slate-50"}`}>Sign Up</button>
            </div>
          )}
          {isPasswordLoginView ? (
            <form onSubmit={handlePasswordLogin} className="mt-4 space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
              <label className="block text-xs font-bold">10-digit mobile number<input type="tel" autoComplete="tel-national" inputMode="numeric" placeholder="9876543210" maxLength={14} pattern="[0-9]{10}" required value={authPhone} onChange={(event) => setAuthPhone(normalizeIndianPhoneInput(event.target.value))} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
              <label className="block text-xs font-bold">Password<input type="password" autoComplete="current-password" placeholder="Enter your password" required value={authPassword} onChange={(event) => setAuthPassword(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
              {authError && <p role="alert" className="text-xs text-red-700">{authError}</p>}
              <button disabled={authBusy} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white disabled:opacity-60">{authBusy ? "Signing in…" : "Log In"}</button>
              <button type="button" onClick={() => { setUseOtpLogin(true); setAuthError(""); }} className="w-full pt-1 text-center text-xs font-semibold text-[#B84A39] underline">Use OTP instead / Reset password</button>
            </form>
          ) : (
            <form onSubmit={handleAuthentication} className="mt-4 space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
            {!confirmationResult ? (
              <label className="block text-xs font-bold">10-digit mobile number<input type="tel" autoComplete="tel-national" inputMode="numeric" placeholder="9876543210" maxLength={14} pattern="[0-9]{10}" required value={authPhone} onChange={(event) => setAuthPhone(normalizeIndianPhoneInput(event.target.value))} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /><span className="mt-1 block text-[10px] font-normal text-slate-500">We&apos;ll send a verification code to +91 {authPhone || "your number"}.</span></label>
            ) : (
              <label className="block text-xs font-bold">Six-digit verification code<input type="text" inputMode="numeric" autoComplete="one-time-code" maxLength={6} pattern="[0-9]{6}" required value={phoneCode} onChange={(event) => setPhoneCode(event.target.value.replace(/\D/g, "").slice(0, 6))} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal tracking-[0.3em]" /></label>
            )}
            {authError && <p role="alert" className="text-xs text-red-700">{authError}</p>}
            <button disabled={authBusy} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white disabled:opacity-60">{authBusy ? "Please wait…" : confirmationResult ? "Verify and continue" : "Send verification code"}</button>
            {authMode === "login" && useOtpLogin && !confirmationResult && (
              <button type="button" onClick={() => { setUseOtpLogin(false); setAuthError(""); }} className="w-full pt-1 text-center text-xs font-semibold text-slate-600 underline">← Back to password login</button>
            )}
          </form>
          )}
          {confirmationResult && (
            <div className="mt-4 flex items-center justify-between gap-3">
              <button type="button" disabled={authBusy} onClick={() => { clearRecaptchaVerifier(); setConfirmationResult(null); setPhoneCode(""); setAuthError(""); }} className="text-sm font-semibold text-[#B84A39] disabled:opacity-50">Use a different phone number</button>
              <button type="button" disabled={authBusy} onClick={() => void handleResendOtp()} className="text-sm font-semibold text-slate-600 underline disabled:opacity-50">Resend code</button>
            </div>
          )}
          <div id="recaptcha-container" />
        </main>
      </div>
    );
  }

  if (needsPasswordSetup && userRole) {
    return (
      <div className="min-h-screen bg-[#FAFAFA] px-5 py-10 font-sans text-slate-900">
        <main className="mx-auto flex min-h-[80vh] max-w-md flex-col justify-center">
          <div className="mb-8 flex items-center gap-3"><RasoiLogo className="h-11 w-11" /><div><p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p><p className="text-sm font-bold text-slate-800">Verified phone: {firebaseUser.phoneNumber}</p></div></div>
          <h1 className="font-serif text-3xl font-bold">Set your password</h1>
          <p className="mt-2 text-sm leading-relaxed text-slate-500">Save a password so you can log in directly with your mobile number next time without waiting for an OTP.</p>
          <form onSubmit={handleSaveNewPassword} className="mt-6 space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
            <label className="block text-xs font-bold">New password (min 6 characters)<input type="password" autoComplete="new-password" minLength={6} maxLength={128} required value={setupPassword} onChange={(event) => setSetupPassword(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
            {authError && <p role="alert" className="text-xs text-red-700">{authError}</p>}
            <button disabled={authBusy} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white disabled:opacity-60">{authBusy ? "Saving…" : "Save password & continue"}</button>
            <button type="button" disabled={authBusy} onClick={() => { setSetupPassword(""); setNeedsPasswordSetup(false); }} className="w-full pt-1 text-center text-xs font-semibold text-slate-500 underline">Skip for now</button>
          </form>
        </main>
      </div>
    );
  }

  if (!userRole) {
    return (
      <>
        <div className="min-h-screen bg-[#FAFAFA] px-5 py-10 font-sans text-slate-900">
          <main className="mx-auto flex min-h-[80vh] max-w-md flex-col justify-center">
            <div className="mb-8 flex items-center gap-3"><RasoiLogo className="h-11 w-11" /><div><p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p><p className="text-sm font-bold text-slate-800">Verified phone: {firebaseUser.phoneNumber}</p></div></div>
            <h1 className="font-serif text-3xl font-bold">{onboardingRole ? "Set up your household" : "How will you use Rasoi Saathi?"}</h1>
            <p className="mt-2 text-sm leading-relaxed text-slate-500">{onboardingRole ? "Your verified phone number is ready. Continue with the matching setup." : "Choose your role to see the right next step."}</p>
            {!onboardingRole ? (
              <section className="mt-6 space-y-3">
                <button type="button" disabled={authBusy} onClick={() => void handleChooseRole("owner")} className="flex w-full items-center gap-4 rounded-2xl border border-[#F1D4C9] bg-white p-5 text-left shadow-sm hover:border-[#D93829] disabled:opacity-60">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-[#FFF1ED] text-[#B84A39]"><Home size={20} /></span>
                  <span><span className="block text-sm font-extrabold">I am an Owner</span><span className="mt-1 block text-xs text-slate-500">Create my household &amp; manage kitchen rules</span></span>
                </button>
                <button type="button" disabled={authBusy} onClick={() => void handleChooseRole("cook")} className="flex w-full items-center gap-4 rounded-2xl border border-slate-200 bg-white p-5 text-left shadow-sm hover:border-[#D93829] disabled:opacity-60">
                  <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-slate-100 text-slate-700"><AudioWaveform size={20} /></span>
                  <span><span className="block text-sm font-extrabold">I am a Cook</span><span className="mt-1 block text-xs text-slate-500">Create my Cook profile &amp; join invited kitchens</span></span>
                </button>
              </section>
            ) : onboardingRole === "owner" ? (
              <section className="mt-6">
                <button type="button" onClick={() => { setOnboardingRole(null); setAuthError(""); }} className="mb-3 text-xs font-semibold text-[#B84A39]">← Change role</button>
                <form onSubmit={handleCreateHousehold} className="space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
                  <h2 className="text-sm font-extrabold">Create household · Owner</h2>
                  <label className="block text-xs font-bold">Your name<input required maxLength={80} value={ownerSetupName} onChange={(event) => setOwnerSetupName(event.target.value)} placeholder="e.g. Rahul Sharma" className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
                  <label className="block text-xs font-bold">Household name<input required maxLength={100} value={newHouseholdName} onChange={(event) => setNewHouseholdName(event.target.value)} placeholder="e.g. Sharma Kitchen" className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
                  <label className="block text-xs font-bold">Create password (for direct login)<input type="password" autoComplete="new-password" required minLength={6} maxLength={128} value={setupPassword} onChange={(event) => setSetupPassword(event.target.value)} placeholder="At least 6 characters" className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
                  <button disabled={authBusy} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white disabled:opacity-60">{authBusy ? "Creating account…" : "Create Owner account"}</button>
                </form>
              </section>
            ) : (
              <section className="mt-6">
                <button type="button" onClick={() => { setOnboardingRole(null); setAuthError(""); }} className="mb-3 text-xs font-semibold text-[#B84A39]">← Change role</button>
                <form onSubmit={handleCreateCookAccount} className="space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
                  <h2 className="text-sm font-extrabold">Create profile · Cook</h2>
                  <label className="block text-xs font-bold">Your name (Cook name)<input required maxLength={80} value={cookSetupName} onChange={(event) => setCookSetupName(event.target.value)} placeholder="e.g. Sunita Devi" className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
                  <label className="block text-xs font-bold">Create password (for direct login)<input type="password" autoComplete="new-password" required minLength={6} maxLength={128} value={setupPassword} onChange={(event) => setSetupPassword(event.target.value)} placeholder="At least 6 characters" className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
                  <button disabled={authBusy} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white disabled:opacity-60">{authBusy ? "Creating profile…" : "Create Cook account"}</button>
                </form>
              </section>
            )}
            {authError && <p role="alert" className="mt-4 text-sm text-red-700">{authError}</p>}
            <button type="button" onClick={() => void signOut(auth)} className="mt-5 text-sm font-semibold text-slate-500">Sign out</button>
          </main>
        </div>
        {inviteAcceptanceDialog}
      </>
    );
  }

  return (
    <div className="relative min-h-screen overflow-hidden bg-[#FAFAFA] font-sans text-slate-900">
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -right-20 -top-24 z-0 h-72 w-72 rounded-full opacity-50 blur-3xl"
        style={{ background: "radial-gradient(circle, #FFD6CC 0%, rgba(255,255,255,0) 70%)" }}
      />
      {inviteAcceptanceDialog}
      <AnimatePresence>
        {drawerOpen && <>
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setDrawerOpen(false)} className="fixed inset-0 z-40 bg-black/30 backdrop-blur-[2px]" />
          <motion.aside initial={{ x: "-100%" }} animate={{ x: 0 }} exit={{ x: "-100%" }} transition={{ type: "spring", damping: 26, stiffness: 280 }} className="fixed bottom-0 left-0 top-0 z-50 flex w-72 flex-col border-r border-slate-100 bg-white p-6 shadow-2xl">
            <div className="min-h-0 flex-1 overflow-y-auto">
              <div className="mb-8 flex items-center justify-between"><div className="flex items-center gap-3"><RasoiLogo className="h-9 w-9" /><div><p className="text-[10px] font-extrabold tracking-widest text-[#B84A39]">RASOI SAATHI</p><p className="text-xs font-bold text-[#1E1B18]">{userRole === "cook" ? "Cook Workspace" : "Owner Manager"}</p></div></div><button onClick={() => setDrawerOpen(false)}><X size={18} /></button></div>
              {userRole === "cook" ? (
                <div className="mb-5 flex items-center gap-3 rounded-2xl bg-[#FFF5F3] p-3.5 text-left">
                  <div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#FDE2DC] font-serif text-[#B84A39]">C</div>
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold">{activeHouseholdId === "ALL" ? "All Houses" : householdName || cookDisplayName}</p>
                    <p className="truncate text-[10px] text-[#8C3A2D]">{firebaseUser.phoneNumber || "Cook Mode"}</p>
                  </div>
                </div>
              ) : (
                <button onClick={() => { setDrawerOpen(false); setShowProfileModal(true); }} className="mb-5 flex w-full items-center gap-3 rounded-2xl bg-[#F2ECE4] p-3.5 text-left"><div className="flex h-9 w-9 items-center justify-center rounded-full bg-[#DFCFC0] font-serif">{(householdName || "H").charAt(0).toUpperCase()}</div><div><p className="text-sm font-semibold">{householdName || "Your Household"}</p><p className="text-[10px] text-[#8C8175]">{cookName ? `Cook: ${cookName}` : "Owner Settings"}</p></div></button>
              )}
              {userRole === "cook" && <section className="mb-4 rounded-xl border border-[#F1D4C9] bg-[#FFF9F7] p-3">
                <div className="mb-2 flex items-center justify-between">
                  <p className="text-[10px] font-bold text-[#8C3A2D]">INVITATIONS</p>
                  {cookPendingInvites?.length ? <span className="rounded-full bg-[#F1D4C9] px-2 py-0.5 text-[9px] font-bold text-[#8C3A2D]">{cookPendingInvites.length}</span> : null}
                </div>
                {cookPendingInvites === null ? (
                  <p className="text-[10px] text-slate-500">Checking for invitations…</p>
                ) : cookPendingInvites.length ? (
                  cookPendingInvites.map((invite) => (
                    <div key={invite.inviteId} className="border-t border-[#F1D4C9] py-2 first:border-0 first:pt-0 last:pb-0">
                      <p className="truncate text-xs font-bold">{invite.householdName || "Household"}</p>
                      <p className="text-[10px] text-slate-500">Invited by {invite.ownerName || "Owner"}</p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" disabled={pairingBusy} onClick={() => { setSelectedCookInvite(invite); setCookVerificationCode(""); setPairingError(""); }} className="flex-1 rounded-lg bg-[#B84A39] py-1.5 text-[10px] font-bold text-white disabled:opacity-50">Accept</button>
                        <button type="button" disabled={pairingBusy} onClick={() => void handleDeclineCookInvite(invite.inviteId)} className="flex-1 rounded-lg border border-slate-200 py-1.5 text-[10px] font-bold text-slate-700 disabled:opacity-50">Decline</button>
                      </div>
                    </div>
                  ))
                ) : (
                  <p className="text-[10px] leading-relaxed text-slate-500">No pending invitations. New Owner invitations for this verified number will appear here.</p>
                )}
              </section>}
              {(roleHouseholds.length > 0 || userRole === "cook") && <section className="mb-4 rounded-xl border border-slate-100 bg-white p-3">
                <p className="mb-2 px-1 text-[10px] font-bold text-slate-500">{userRole === "cook" ? "ALL HOUSES" : "HOUSES · ACTIVE MEMBERSHIPS"}</p>
                {roleHouseholds.length ? (
                  <div className="space-y-1">
                    {userRole === "cook" && (
                      <button
                        type="button"
                        onClick={() => void handleSwitchHousehold("ALL")}
                        className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs ${activeHouseholdId === "ALL" ? "bg-[#FFF5F3] font-bold text-[#B84A39]" : "text-slate-700 hover:bg-slate-50"}`}
                      >
                        <span className="truncate">All Houses (Overview)</span>
                        <span className="ml-2 text-[9px] uppercase text-slate-400">ALL</span>
                      </button>
                    )}
                    {roleHouseholds.map((membership) => (
                      <button
                        type="button"
                        key={membership.householdId}
                        disabled={membership.householdId === activeHouseholdId}
                        onClick={() => void handleSwitchHousehold(membership.householdId)}
                        className={`flex w-full items-center justify-between rounded-xl px-3 py-2 text-left text-xs ${membership.householdId === activeHouseholdId ? "bg-[#FFF5F3] font-bold text-[#B84A39]" : "text-slate-700 hover:bg-slate-50"}`}
                      >
                        <span className="flex min-w-0 flex-col items-start">
                          <span className="max-w-full truncate">{membership.householdName || membership.householdId}</span>
                          {userRole === "cook" && membership.ownerName && <span className="max-w-full truncate text-[9px] text-slate-500">Owner: {membership.ownerName}</span>}
                        </span>
                        <span className="ml-2 flex shrink-0 items-center gap-1.5">
                          <span className="text-[8px] font-bold uppercase text-emerald-700">Active</span>
                          <span className="text-[9px] uppercase text-slate-400">{membership.role}</span>
                        </span>
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="px-1 text-[10px] leading-relaxed text-slate-500">No linked houses yet. Accept an Owner&apos;s invitation to add that verified household here.</p>
                )}
              </section>}
              <nav className="space-y-1">
                {userRole === "owner" && (
                  <>
                    <button onClick={() => { setActiveTab("planner"); setDrawerOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold hover:bg-[#FFF5F3]"><CalendarDays size={16} className="text-[#D93829]" />Weekly Menu Planner</button>
                    <button onClick={() => { setActiveTab("planner"); setDrawerOpen(false); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold hover:bg-[#FFF5F3]"><Settings size={16} className="text-[#D93829]" />Guardrails</button>
                    <button onClick={() => { setDrawerOpen(false); setShowSpendCapModal(true); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold hover:bg-[#FFF5F3]"><Wallet size={16} className="text-[#D93829]" />Spend Caps</button>
                    <button onClick={() => { setDrawerOpen(false); setShowProfileModal(true); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold hover:bg-[#FFF5F3]"><Settings size={16} className="text-[#D93829]" />Cook Settings</button>
                    <button onClick={() => { setDrawerOpen(false); setShowProfileModal(true); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold text-[#B84A39] hover:bg-[#FFF5F3]"><ExternalLink size={16} />Invite Cook</button>
                  </>
                )}
                <button onClick={() => { setDrawerOpen(false); setShowHelpModal(true); }} className="flex w-full items-center gap-3 rounded-xl px-3.5 py-2.5 text-left text-sm font-semibold hover:bg-[#FFF5F3]"><HelpCircle size={16} className="text-[#D93829]" />Help</button>
              </nav>
              {authError && <p role="alert" className="mt-3 text-xs text-red-700">{authError}</p>}
              {pairingError && <p role="alert" className="mt-3 text-xs text-red-700">{pairingError}</p>}
            </div>
            <div className="space-y-2">
              <p className="text-center text-[10px] font-semibold text-slate-400">{userRole === "cook" ? `Cook Mode · ${roleHouseholds.length} linked house(s)` : `Store handoff: ${preferredStore} · owner`}</p>
              <button onClick={() => void signOut(auth)} className="w-full rounded-xl border border-slate-200 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-50">Sign out</button>
              <button
                type="button"
                onClick={() => {
                  setDrawerOpen(false);
                  setShowDeleteAccountModal(true);
                }}
                className="flex w-full items-center justify-center gap-1.5 rounded-xl border border-red-200 bg-red-50/70 py-2 text-xs font-bold text-red-700 hover:bg-red-100"
              >
                <Trash2 size={13} />
                Delete my account
              </button>
            </div>
          </motion.aside>
        </>}
      </AnimatePresence>

      {showDeleteAccountModal && (
        <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/50 p-4 backdrop-blur-sm">
          <div role="dialog" aria-modal="true" aria-labelledby="delete-account-title" className="w-full max-w-sm space-y-4 rounded-3xl bg-white p-6 shadow-2xl">
            <div>
              <h2 id="delete-account-title" className="text-lg font-extrabold text-slate-900">Delete your account?</h2>
              <p className="mt-1 text-xs leading-relaxed text-slate-600">
                {userRole === "owner"
                  ? "This permanently deletes your Owner account, your household, menus, rules, and any linked Cook memberships."
                  : "This permanently deletes your Cook account and removes you from all linked households."}
              </p>
            </div>
            {authError && <p role="alert" className="text-xs text-red-700">{authError}</p>}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={isDeletingAccount}
                onClick={() => setShowDeleteAccountModal(false)}
                className="flex-1 rounded-xl border border-slate-200 py-2.5 text-xs font-bold text-slate-700 disabled:opacity-50"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isDeletingAccount}
                onClick={() => void handleDeleteAccount()}
                className="flex-1 rounded-xl bg-red-600 py-2.5 text-xs font-bold text-white hover:bg-red-700 disabled:opacity-50"
              >
                {isDeletingAccount ? "Deleting…" : "Yes, delete account"}
              </button>
            </div>
          </div>
        </div>
      )}

      {showProfileModal && userRole === "owner" && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm">
          <form onSubmit={handleSaveProfile} className="max-h-[90vh] w-full max-w-sm space-y-4 overflow-y-auto rounded-3xl border border-slate-100 bg-white p-6 shadow-2xl">
            <div className="mb-2 flex items-center justify-between">
              <h2 className="text-lg font-extrabold">Cook & Household Settings</h2>
              <button type="button" onClick={() => setShowProfileModal(false)} aria-label="Close settings"><X size={18} /></button>
            </div>
            <label className="block text-xs font-bold">
              Owner Name
              <input value={profileDraft.ownerName} onChange={(event) => setProfileDraft({ ...profileDraft, ownerName: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" />
            </label>
            <label className="block text-xs font-bold">
              Household Name
              <input value={profileDraft.householdName} onChange={(event) => setProfileDraft({ ...profileDraft, householdName: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" />
            </label>
            <label className="block text-xs font-bold">
              Domestic Cook Name
              <input value={profileDraft.cookName} onChange={(event) => setProfileDraft({ ...profileDraft, cookName: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" />
            </label>
            <label className="block text-xs font-bold">
              Default Quick-Commerce App
              <select value={profileDraft.preferredStore} onChange={(event) => setProfileDraft({ ...profileDraft, preferredStore: event.target.value as Store })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm">
                <option value="blinkit">Blinkit</option>
                <option value="zepto">Zepto</option>
                <option value="instamart">Swiggy Instamart</option>
              </select>
            </label>
            <label className="block text-xs font-bold">
              Daily Spend Cap (₹)
              <input type="number" min="0" value={profileDraft.dailyCap} onChange={(event) => setProfileDraft({ ...profileDraft, dailyCap: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" />
            </label>
            <label className="block text-xs font-bold">
              Weekly Spend Cap (₹)
              <input type="number" min="0" value={profileDraft.weeklyCap} onChange={(event) => setProfileDraft({ ...profileDraft, weeklyCap: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" />
            </label>
            <label className="flex items-center gap-2 text-xs font-semibold">
              <input type="checkbox" checked={profileDraft.blockOverCap} onChange={(event) => setProfileDraft({ ...profileDraft, blockOverCap: event.target.checked })} />
              Block approvals that exceed either cap
            </label>
            <div className="border-t border-slate-100 pt-3">
              <p className="mb-2 text-xs font-bold">Cook preferences</p>
              <label className="flex items-center gap-2 text-xs">
                <input type="checkbox" checked={profileDraft.autoBriefCook} onChange={(event) => setProfileDraft({ ...profileDraft, autoBriefCook: event.target.checked })} />
                Give cook an automatic briefing on switch
              </label>
            </div>
            <div className="border-t border-slate-100 pt-3">
              <p className="mb-2 text-xs font-bold">Invite Cook to this household</p>
              <label className="mb-2 block text-xs font-semibold">Cook name<input maxLength={80} value={cookInviteName} onChange={(event) => setCookInviteName(event.target.value)} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm font-normal" /></label>
              <label className="block text-xs font-semibold">Cook phone number
                <span className="mt-1 flex items-center overflow-hidden rounded-xl border border-slate-200 bg-slate-50 text-sm font-normal">
                  <span className="border-r border-slate-200 px-3.5 py-2.5 text-slate-500">+91</span>
                  <input
                    type="tel"
                    inputMode="numeric"
                    autoComplete="tel-national"
                    maxLength={10}
                    placeholder="10-digit mobile number"
                    value={cookInvitePhone}
                    onChange={(event) => {
                      const digits = event.target.value.replace(/\D/g, "");
                      const localNumber = digits.length === 12 && digits.startsWith("91")
                        ? digits.slice(2)
                        : digits.slice(0, 10);
                      setCookInvitePhone(localNumber);
                    }}
                    className="min-w-0 flex-1 bg-transparent px-3.5 py-2.5 outline-none"
                  />
                </span>
              </label>
              <button type="button" disabled={pairingBusy} onClick={() => void handleCreateCookInvite()} className="mt-2 w-full rounded-xl border border-[#E8C4B8] py-2.5 text-xs font-bold text-[#B84A39] disabled:opacity-50">{pairingBusy ? "Please wait…" : "Invite Cook"}</button>
              <p className="mt-2 text-[10px] leading-relaxed text-slate-500">The Cook signs in with this verified phone number. The invite remains pending until accepted, declined, or cancelled.</p>
              {pairingError && <p role="alert" className="mt-2 text-xs text-red-700">{pairingError}</p>}
              <div className="mt-3 space-y-2">
                {ownerCookInvites.map((invite) => (
                  <div key={invite.inviteId} className="rounded-xl border border-amber-200 bg-amber-50 p-3">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="truncate text-xs font-bold">{invite.cookName || "Cook"}</p>
                        <p className="mt-0.5 text-[10px] font-semibold capitalize text-amber-900">{invite.status === "pending" ? "Waiting for Cook to accept" : invite.status === "declined" ? "Cook declined the invitation" : "Confirmation attempts exceeded"}</p>
                      </div>
                      <button type="button" disabled={pairingBusy} onClick={() => void handleCancelCookInvite(invite.inviteId)} className="shrink-0 rounded-lg px-2 py-1 text-[10px] font-bold text-red-700 hover:bg-red-100 disabled:opacity-50">Cancel Invite</button>
                    </div>
                    {invite.status === "pending" && cookInviteId === invite.inviteId && cookInviteCode ? (
                      <div className="mt-2 rounded-lg border border-emerald-200 bg-white p-2.5">
                        <p className="text-[10px] font-semibold text-emerald-900">Share this four-digit confirmation code with the Cook. It is shown only once.</p>
                        <p className="mt-1 font-mono text-xl font-extrabold tracking-[0.35em] text-emerald-800">{cookInviteCode}</p>
                        <button type="button" onClick={() => void navigator.clipboard.writeText(cookInviteCode)} className="mt-1 text-[10px] font-bold text-emerald-900 underline">Copy confirmation code</button>
                      </div>
                    ) : invite.status === "pending" ? (
                      <p className="mt-2 text-[10px] leading-relaxed text-slate-600">The code is no longer available on this screen. Cancel this invitation and invite again if the Cook needs a new code.</p>
                    ) : invite.status === "locked" ? (
                      <p className="mt-2 text-[10px] leading-relaxed text-slate-600">Cancel and resend the invitation to issue a fresh code.</p>
                    ) : null}
                  </div>
                ))}
              </div>
              <div className="mt-3 space-y-2">
                {householdMembers.filter((member) => member.role === "cook" && member.status === "active").map((member) => (
                  <div key={member.uid} className="flex items-center justify-between gap-2 rounded-xl bg-slate-50 p-2.5">
                    <div className="min-w-0"><p className="truncate text-xs font-bold">{member.displayName || "Cook"}</p><p className="truncate text-[10px] text-slate-500">{member.phoneNumber || "Verified phone"}</p></div>
                    <button type="button" onClick={() => { if (window.confirm(`Remove ${member.displayName || "this Cook"} from this household?`)) void handleRemoveCook(member.uid); }} className="shrink-0 rounded-lg px-2 py-1 text-[10px] font-bold text-red-700 hover:bg-red-50">Remove</button>
                  </div>
                ))}
              </div>
            </div>
            {settingsError && <p role="alert" className="text-xs text-red-700">{settingsError}</p>}
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setShowProfileModal(false)} className="rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold">Cancel</button>
              <button className="rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] px-5 py-2.5 text-sm font-bold text-white">Save</button>
            </div>
          </form>
        </div>
      )}
      {showSpendCapModal && <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"><form onSubmit={handleSaveSpendCap} className="max-h-[90vh] w-full max-w-sm space-y-4 overflow-y-auto rounded-3xl bg-white p-6 shadow-2xl"><div className="flex items-center justify-between"><h2 className="text-lg font-extrabold">Spend Caps</h2><button type="button" onClick={() => setShowSpendCapModal(false)} aria-label="Close spend cap settings"><X size={18} /></button></div><p className="text-xs text-slate-500">Set daily and weekly grocery budgets.</p><label className="block text-xs font-bold">Daily Spend Cap (₹)<input type="number" min="0" value={profileDraft.dailyCap} onChange={(event) => setProfileDraft({ ...profileDraft, dailyCap: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" /></label><label className="block text-xs font-bold">Weekly Spend Cap (₹)<input type="number" min="0" value={profileDraft.weeklyCap} onChange={(event) => setProfileDraft({ ...profileDraft, weeklyCap: event.target.value })} className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-sm" /></label><label className="flex items-center gap-2 text-xs font-semibold"><input type="checkbox" checked={profileDraft.blockOverCap} onChange={(event) => setProfileDraft({ ...profileDraft, blockOverCap: event.target.checked })} />Block approvals that exceed either cap</label>{settingsError && <p role="alert" className="text-xs text-red-700">{settingsError}</p>}<div className="flex justify-end gap-2"><button type="button" onClick={() => setShowSpendCapModal(false)} className="rounded-xl border border-slate-200 px-4 py-2.5 text-sm font-semibold">Cancel</button><button className="rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] px-5 py-2.5 text-sm font-bold text-white">Save Limits</button></div></form></div>}
      {showHelpModal && <div className="fixed inset-0 z-[60] flex items-center justify-center bg-slate-900/40 p-4 backdrop-blur-sm"><div className="w-full max-w-sm space-y-4 rounded-3xl bg-white p-6 shadow-2xl"><h2 className="text-lg font-extrabold">How Rasoi Saathi Works</h2><ul className="list-disc space-y-2 pl-5 text-sm text-slate-600">{userRole === "owner" ? <li>Plan meals for each day in Menu Planner.</li> : null}<li>Add dietary and spice rules in plain language.</li><li>Use the center Agent button for voice help.</li>{userRole === "owner" ? <li>Approve grocery requests and continue checkout in your preferred store.</li> : null}</ul><button onClick={() => setShowHelpModal(false)} className="w-full rounded-xl bg-slate-900 py-2.5 text-xs font-bold text-white">Got it</button></div></div>}
      <AnimatePresence>
        {approvedCheckoutOrder && (
          <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setApprovedCheckoutOrder(null)} className="fixed inset-0 z-[70] flex items-end justify-center bg-slate-900/45 p-4 backdrop-blur-sm">
            <motion.section initial={{ y: 80, opacity: 0 }} animate={{ y: 0, opacity: 1 }} exit={{ y: 80, opacity: 0 }} onClick={(event) => event.stopPropagation()} className="w-full max-w-md space-y-4 rounded-3xl border border-slate-100 bg-white p-6 shadow-2xl">
              <div className="flex items-start justify-between"><div><p className="text-lg font-extrabold">Order approved · {formatApprovalAmount(approvedCheckoutOrder.totalAmount)}</p><p className="mt-1 text-xs text-slate-500">Confirm the current price in your quick-commerce app.</p></div><button onClick={() => setApprovedCheckoutOrder(null)} aria-label="Close checkout options" className="rounded-full p-1.5 text-slate-500 hover:bg-slate-100"><X size={18} /></button></div>
              <div className="flex flex-wrap gap-2 rounded-2xl bg-slate-50 p-3 text-xs text-slate-600">{approvedCheckoutOrder.items.map((item, index) => <span key={`${item.name}-${index}`} className="rounded-full border border-slate-200 bg-white px-2.5 py-1">{item.name} · {item.quantity}</span>)}</div>
              <button onClick={async () => { try { await navigator.clipboard.writeText(approvedCheckoutOrder.items.map((item) => `${item.name} (${item.quantity})`).join(", ")); setCopiedList(true); setCopyError(""); } catch { setCopyError("Clipboard access is unavailable in this browser."); } }} className="flex w-full items-center justify-center gap-2 rounded-xl border border-slate-200 py-2.5 text-xs font-bold text-slate-700">{copiedList ? <Check size={15} /> : <Copy size={15} />}{copiedList ? "Item list copied" : "Copy item list"}</button>
              {copyError && <p role="status" className="text-xs text-amber-700">{copyError}</p>}
              <div className="space-y-2">
                <button onClick={() => openQuickCommerceApp("blinkit", approvedCheckoutOrder.items)} className="flex w-full items-center justify-between rounded-2xl bg-[#F8CB46] px-4 py-3 text-sm font-extrabold text-slate-950">Open in Blinkit <ExternalLink size={16} /></button>
                <button onClick={() => openQuickCommerceApp("zepto", approvedCheckoutOrder.items)} className="flex w-full items-center justify-between rounded-2xl bg-[#3C006B] px-4 py-3 text-sm font-extrabold text-white">Open in Zepto <ExternalLink size={16} /></button>
                <button onClick={() => openQuickCommerceApp("instamart", approvedCheckoutOrder.items)} className="flex w-full items-center justify-between rounded-2xl bg-[#FC8019] px-4 py-3 text-sm font-extrabold text-white">Open in Swiggy Instamart <ExternalLink size={16} /></button>
                <label className="block pt-1 text-[11px] font-bold text-slate-700">
                  Actual Bill Paid (₹) for Expense Tracking
                  <input
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="Enter total ₹ paid at checkout"
                    value={checkoutBillAmount}
                    onChange={(event) => setCheckoutBillAmount(event.target.value)}
                    className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-normal outline-none focus:border-[#D93829]"
                  />
                </label>
                <button onClick={() => void handleConfirmPurchase()} className="w-full rounded-xl border border-emerald-200 bg-emerald-50 py-2.5 text-xs font-bold text-emerald-800">Save Bill &amp; Mark Purchased</button>
              </div>
            </motion.section>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="relative z-10 mx-auto min-h-screen max-w-md pb-24">
        <header className="sticky top-0 z-30 flex h-16 items-center justify-between gap-2 bg-white/85 px-5 pb-3 pt-5 backdrop-blur-xl">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <button
              type="button"
              onClick={() => setDrawerOpen(true)}
              aria-label={userRole === "cook" ? "Open Cook menu" : "Open Owner menu"}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-700 shadow-sm hover:border-[#D93829]"
            >
              <Menu size={17} />
            </button>
            {activeTab === "home" ? (
              <button
                onClick={() => setDrawerOpen(true)}
                className="group flex min-w-0 items-center gap-2.5 text-left focus:outline-none"
                aria-label="Open menu"
              >
                <RasoiLogo className="h-9 w-9 transition group-hover:scale-105" />
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold uppercase tracking-widest text-[#B84A39]">RASOI SAATHI</div>
                  <div className="truncate text-base font-bold leading-tight text-[#111827]">{userRole === "cook" ? (activeHouseholdId === "ALL" ? "All Houses" : householdName || cookDisplayName) : (householdName || "Your kitchen")}</div>
                </div>
              </button>
            ) : (
              <div className="flex min-w-0 items-center gap-2">
                <button
                    onClick={() => setActiveTab("home")}
                  className="rounded-xl p-1.5 transition hover:bg-[#EFE8DF]"
                    aria-label="Back to home"
                >
                  <ArrowLeft className="h-5 w-5 text-[#1E1B18]" />
                </button>
                <RasoiLogo className="h-8 w-8" />
                <div className="min-w-0">
                  <div className="text-[10px] font-extrabold uppercase tracking-widest text-[#B84A39]">RASOI SAATHI</div>
                  <div className="truncate text-sm font-bold leading-tight text-[#111827]">{title}</div>
                </div>
              </div>
            )}
          </div>
          <motion.button whileTap={{ scale: 0.92 }} onClick={() => setNotificationsOpen((open) => !open)} aria-label="Notifications" aria-expanded={notificationsOpen} className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-full border border-slate-200 bg-white text-slate-700 shadow-sm">
            <Bell size={17} />
            {unreadNotifications.length > 0 && <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-[#D93829] px-1 text-[9px] font-bold text-white">{unreadNotifications.length}</span>}
          </motion.button>
        </header>
        <AnimatePresence>
          {notificationsOpen && (
            <motion.section initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -6 }} className="absolute right-3 top-16 z-50 max-h-[60vh] w-[calc(100%-24px)] max-w-md overflow-y-auto rounded-2xl border border-slate-200 bg-white p-3 shadow-xl">
              <div className="mb-2 flex items-center justify-between">
                <h2 className="text-sm font-bold">Kitchen notifications</h2>
                <button onClick={() => setNotificationsOpen(false)} aria-label="Close notifications" className="rounded-full p-1 text-slate-500 hover:bg-slate-100"><X size={16} /></button>
              </div>
              {visibleNotifications.length === 0 ? (
                <p className="rounded-xl bg-slate-50 p-4 text-center text-xs text-slate-500">No notifications for this role yet.</p>
              ) : visibleNotifications.map((notification) => userRole === "cook" ? (
                <div
                  key={`${notification.householdId || HOUSEHOLD_ID}-${notification.id}`}
                  className={`mb-2 flex items-start gap-2 rounded-xl border p-3 ${userRole && notification.readBy?.includes(userRole) ? "border-slate-100 bg-white" : "border-[#F2CFC5] bg-[#FFF7F5]"}`}
                >
                  <button
                    type="button"
                    onClick={() => void handleNotificationTap(notification)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="flex items-center justify-between gap-2 text-xs font-bold">
                      <span>{notification.title}</span>
                      <span className="text-[9px] font-medium text-slate-400">{notification.targetRole}</span>
                    </span>
                    <span className="mt-1 block text-[11px] leading-relaxed text-slate-600">{notification.message}</span>
                    <span className="mt-2 block text-[10px] font-semibold text-[#B84A39]">Tap to open and hear</span>
                    {(notification.ownerName || notification.householdName) && (
                      <span className="mt-1 block text-[9px] text-slate-400">
                        {notification.ownerName || "Owner"}{notification.householdName ? ` · ${notification.householdName}` : ""}
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteNotification(notification)}
                    aria-label={`Delete notification ${notification.title}`}
                    className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-[#D93829]"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ) : (
                <div
                  key={`${notification.householdId || HOUSEHOLD_ID}-${notification.id}`}
                  className={`mb-2 flex items-start gap-2 rounded-xl border p-3 ${userRole && notification.readBy?.includes(userRole) ? "border-slate-100 bg-white" : "border-[#F2CFC5] bg-[#FFF7F5]"}`}
                >
                  <button
                    type="button"
                    onClick={() => void handleNotificationTap(notification)}
                    className="min-w-0 flex-1 text-left"
                  >
                    <span className="flex items-center justify-between gap-2 text-xs font-bold">
                      <span className="truncate">{notification.title}</span>
                      <span className="shrink-0 text-[9px] font-medium text-slate-400">{notification.targetRole}</span>
                    </span>
                    <span className="mt-1 block text-[11px] leading-relaxed text-slate-600">{notification.message}</span>
                    <span className="mt-2 block text-[10px] font-semibold text-[#B84A39]">Tap to open and hear</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleDeleteNotification(notification)}
                    aria-label={`Delete notification ${notification.title}`}
                    className="shrink-0 rounded-lg p-1.5 text-slate-400 transition hover:bg-red-50 hover:text-[#D93829]"
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </motion.section>
          )}
        </AnimatePresence>
        <main className="px-5">
          {userRole === "cook" && firebaseUser && activeHouseholdId && activeHouseholdId !== "ALL" && activeTab !== "home" && activeTab !== "agent" && (
            <CookMealProposalStatus
              db={db}
              householdId={activeHouseholdId}
              cookUid={firebaseUser.uid}
            />
          )}
          {userRole === "cook" && activeTab === "home" ? (
            firebaseUser && (
              <CookDashboard
                db={db}
                user={firebaseUser}
                cookHouseholds={roleHouseholds}
                activeHouseholdId={activeHouseholdId}
                onSelectHousehold={handleSwitchHousehold}
                onSyncSwitchedHousehold={handleVoiceHouseholdSwitched}
                onOpenAgentTab={() => setActiveTab("agent")}
                onOpenDrawer={() => setDrawerOpen(true)}
                liveCall={liveCall}
                onAskCookAgent={(transcript, sessionId) => callADK(transcript, sessionId, true)}
              />
            )
          ) : userRole === "cook" && !activeHouseholdId && activeTab !== "agent" ? (
            <section className="mt-8 space-y-3 rounded-2xl border border-[#F1D4C9] bg-white p-5 shadow-sm">
              <p className="text-[10px] font-extrabold tracking-[0.18em] text-[#B84A39]">COOK ACCOUNT</p>
              <h1 className="font-serif text-2xl font-bold">Your linked kitchens</h1>
              <p className="text-sm leading-relaxed text-slate-600">
                Accept an Owner&apos;s invitation from the menu to join a kitchen. Only accepted, active houses appear in All Houses.
              </p>
              <button
                type="button"
                onClick={() => setDrawerOpen(true)}
                className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-sm font-bold text-white"
              >
                Open invitations and houses
              </button>
              {pairingError && <p role="alert" className="text-xs text-red-700">{pairingError}</p>}
            </section>
          ) : (
          <>
          {activeTab === "home" && userRole === "owner" && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
              {activeHouseholdId && (
                <OwnerMealApprovals
                  auth={auth}
                  db={db}
                  householdId={activeHouseholdId}
                  backendUrl={ADK_URL}
                />
              )}
              <section><p className="text-[10px] font-bold tracking-[0.18em] text-[#B84A39]">OWNER WORKSPACE</p><h1 className="mt-1 text-3xl font-bold leading-tight tracking-tight">Less to manage.<br />More peace of mind.</h1></section>
              <motion.button whileHover={{ y: -2 }} whileTap={{ scale: 0.98 }} onClick={() => setActiveTab("agent")} className="flex w-full items-center justify-between rounded-2xl border border-slate-100 bg-white p-4 text-left shadow-[0_8px_30px_rgb(0,0,0,0.04)] transition"><div className="flex items-center gap-3"><div className="relative flex h-11 w-11 items-center justify-center rounded-full bg-gradient-to-br from-[#FFF5F3] to-[#FDE2DC] text-lg font-semibold text-[#B84A39]">R<span className="absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full border-2 border-white bg-emerald-500" /></div><div><p className="text-sm font-bold">{liveCall.isActive ? "Rasoi Saathi · On call" : "Rasoi Saathi"}</p><p className="mt-0.5 text-[11px] text-slate-500">{liveCall.text || (todaysMeals[0] ? `Today's menu: ${todaysMeals[0].dishName}` : "Tap to open voice assistant")}</p></div></div><Mic size={17} className="text-[#D93829]" /></motion.button>
              <section className="space-y-3">
                <div className="flex items-center justify-between">
                  <h2 className="text-lg font-bold">My Kitchen</h2>
                  <span className="text-[11px] font-semibold text-slate-400">{todayDayName}</span>
                </div>
                <div className="grid grid-cols-2 gap-2.5">
                  <div className="rounded-2xl border border-slate-100 bg-white p-3.5 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                    <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#D93829]">Today&apos;s Food</p>
                    <p className="mt-1 truncate text-sm font-bold text-slate-900">{todaysMeals.length > 0 ? todaysMeals.map((m) => m.dishName).join(", ") : "No meals set"}</p>
                    <p className="mt-0.5 text-[10px] text-slate-500">{todaysMeals.length > 0 ? `${todaysMeals.length} meal(s) planned` : "Not planned yet"}</p>
                  </div>
                  <div className="rounded-2xl border border-slate-100 bg-white p-3.5 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                    <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">Planner &amp; Rules</p>
                    <p className="mt-1 truncate text-sm font-bold text-slate-900">{rules.filter((r) => r.enabled !== false).length} active rule(s)</p>
                    <p className="mt-0.5 text-[10px] text-slate-500">{meals.length} weekly meal(s)</p>
                  </div>
                  <div className="rounded-2xl border border-slate-100 bg-white p-3.5 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                    <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">Groceries</p>
                    <p className="mt-1 truncate text-sm font-bold text-slate-900">{pendingApprovals.length > 0 ? `${pendingApprovals.length} awaiting approval` : `${approvedList.length} recent order(s)`}</p>
                    <p className="mt-0.5 text-[10px] text-slate-500">{recentItems.length} item(s)</p>
                  </div>
                  <div className="rounded-2xl border border-slate-100 bg-white p-3.5 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                    <p className="text-[10px] font-extrabold uppercase tracking-wider text-[#B84A39]">Expenses</p>
                    <p className="mt-1 truncate text-sm font-bold text-slate-900">₹{totalSpentToday} today</p>
                    <p className="mt-0.5 text-[10px] text-slate-500">₹{weeklySpentTotal} in 7 days</p>
                  </div>
                </div>
                {todaysMeals.length > 0 && (
                  <div className="grid grid-cols-3 gap-2">
                    {todaysMeals.slice(0, 3).map((meal, index) => (
                      <motion.div initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} transition={{ delay: index * 0.05 }} key={meal.id} className="overflow-hidden rounded-2xl border border-slate-100 bg-white p-2 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                        <div className="h-20 overflow-hidden rounded-xl"><DynamicFoodImage name={meal.dishName} householdId={HOUSEHOLD_ID} savedUrl={meal.imageUrl} /></div>
                        <p className="mt-2 truncate text-xs font-bold">{meal.dishName}</p>
                        <p className="text-[10px] text-[#D93829]">{meal.mealType}</p>
                      </motion.div>
                    ))}
                  </div>
                )}
                {recentItems.length > 0 && (
                  <div className="grid grid-cols-3 gap-2">
                    {recentItems.slice(0, 3).map((item, index) => (
                      <motion.div initial={{ opacity: 0, scale: 0.92 }} animate={{ opacity: 1, scale: 1 }} transition={{ delay: index * 0.06 }} key={index} className="overflow-hidden rounded-2xl border border-slate-100 bg-white p-2 text-left shadow-[0_6px_20px_rgb(0,0,0,0.04)]">
                        <div className="h-20 overflow-hidden rounded-xl"><DynamicFoodImage name={item.name} householdId={HOUSEHOLD_ID} savedUrl={item.imageUrl} /></div>
                        <p className="mt-2 truncate text-xs font-bold">{item.name}</p>
                        <p className="text-[10px] text-slate-500">{item.quantity} · {item.estimatedPrice == null ? "Pantry" : `₹${item.estimatedPrice}`}</p>
                      </motion.div>
                    ))}
                  </div>
                )}
              </section>
              {quickAskReply && <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="rounded-2xl border border-[#FDE2DC] bg-white p-4 text-xs leading-relaxed text-slate-700 shadow-sm"><span className="font-bold text-[#D93829]">Rasoi Saathi: </span>{quickAskReply}</motion.div>}
              <form onSubmit={(event) => { event.preventDefault(); handleQuickAsk(); }} className="flex items-center gap-2 rounded-full border border-slate-200 bg-white py-1.5 pl-4 pr-1.5 shadow-[0_8px_25px_rgb(0,0,0,0.05)]"><input value={quickAskInput} onChange={(event) => setQuickAskInput(event.target.value)} placeholder="Ask Saathi or command a meal/rule in any language..." className="min-w-0 flex-1 bg-transparent text-xs font-medium outline-none" /><button type="button" onClick={() => setActiveTab("agent")} className="rounded-full p-2 text-slate-400 hover:text-[#D93829]"><Mic size={16} /></button><motion.button whileTap={{ scale: 0.9 }} type="submit" disabled={isQuickAsking} aria-label="Send message" className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-to-tr from-[#D93829] to-[#E85D4A] text-white shadow-sm"><span className="text-lg leading-none">↑</span></motion.button></form>
            </motion.div>
          )}

          {activeTab === "today" && userRole === "owner" && (
            <motion.div key="today" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.22 }} className="space-y-5">
              {activeHouseholdId && (
                <OwnerMealApprovals
                  auth={auth}
                  db={db}
                  householdId={activeHouseholdId}
                  backendUrl={ADK_URL}
                />
              )}
              <section>
                <div className="mb-3 flex items-end justify-between">
                  <div>
                    <p className="text-[10px] font-extrabold uppercase tracking-widest text-[#D93829]">TODAY ONLY · {todayDayName}</p>
                    <h1 className="mt-1 text-2xl font-extrabold">Today&apos;s Meals</h1>
                  </div>
                  <button type="button" onClick={() => setActiveTab("planner")} className="text-xs font-bold text-[#B84A39] underline">Weekly planner →</button>
                </div>
                <div className="mb-2 flex justify-end">
                  <button type="button" onClick={() => void handleSmartFillDay(todayDayName)} disabled={isSuggestingMenu} className="flex items-center gap-1.5 rounded-full border border-[#F1D4C9] bg-[#FFF7F4] px-3 py-1.5 text-[10px] font-bold text-[#B84A39] disabled:opacity-50">
                    <Sparkles size={13} />{isSuggestingMenu ? "Planning..." : "AI fill today's meals"}
                  </button>
                </div>
                {menuError && <p role="alert" className="mb-2 rounded-xl bg-amber-50 p-2.5 text-[10px] text-amber-800">{menuError}</p>}
                {mealSaveError && <p role="alert" className="mb-2 rounded-xl bg-red-50 p-2.5 text-[10px] text-red-800">{mealSaveError}</p>}
                <form onSubmit={(event) => void handleAddMeal(event, todayDayName)} className="space-y-2 rounded-2xl border border-slate-100 bg-white p-3 shadow-sm">
                  <div className="flex w-full items-center gap-2">
                    <select value={mealType} onChange={(event) => setMealType(event.target.value)} className="shrink-0 rounded-xl border border-slate-200 bg-white px-2.5 py-2.5 text-xs font-bold text-slate-700"><option>Lunch</option><option>Dinner</option><option>Breakfast</option></select>
                    <input value={mealDish} onChange={(event) => setMealDish(event.target.value)} placeholder={`Add today's (${todayDayName}) dish...`} className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium focus:border-[#D93829] focus:outline-none" />
                    <motion.button whileTap={{ scale: 0.95 }} type="submit" disabled={isAddingMeal} className="shrink-0 rounded-xl bg-gradient-to-r from-[#D93829] to-[#E85D4A] px-3.5 py-2.5 text-xs font-bold text-white shadow-sm">{isAddingMeal ? "..." : editingMealId ? "Save" : "Add"}</motion.button>
                  </div>
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-2">
                    <select value={mealTag} onChange={(event) => setMealTag(event.target.value)} aria-label="Meal preference tag" className="min-w-0 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[10px] font-semibold">
                      <option>Regular</option><option>Less Spice</option><option>Less Oil</option><option>High Protein</option>
                    </select>
                    <input value={mealNote} onChange={(event) => setMealNote(event.target.value)} placeholder="Cook note (optional)" className="min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[10px] focus:border-[#D93829] focus:outline-none" />
                  </div>
                  {editingMealId && <button type="button" onClick={() => { setEditingMealId(null); setMealDish(""); setMealNote(""); setMealTag("Regular"); }} className="text-[10px] font-semibold text-slate-500 underline">Cancel edit</button>}
                </form>
                <div className="mt-3 space-y-2">
                  {todaysMeals.length === 0 ? <p className="rounded-2xl border border-slate-100 bg-white p-4 text-xs text-slate-500 shadow-sm">No meals planned for today ({todayDayName}) yet. Add breakfast, lunch, or dinner above.</p> : todaysMeals.map((meal) => (
                    <motion.div key={meal.id} initial={{ opacity: 0, x: -10 }} animate={{ opacity: 1, x: 0 }} className="flex items-center justify-between rounded-2xl border border-slate-100 bg-white p-3.5 shadow-[0_6px_20px_rgb(0,0,0,0.03)]">
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl"><DynamicFoodImage name={meal.dishName} householdId={HOUSEHOLD_ID} savedUrl={meal.imageUrl} /></div>
                        <div className="min-w-0">
                          <p className="text-[10px] font-extrabold uppercase text-[#D93829]">{meal.mealType}</p>
                          <p className="truncate text-sm font-bold">{meal.dishName}</p>
                          <p className="text-[10px] text-slate-500">{meal.tag || "Regular"}{meal.note ? ` · ${meal.note}` : ""}</p>
                        </div>
                      </div>
                      <div className="ml-1 flex shrink-0 items-center">
                        <button onClick={() => handleEditMeal(meal)} aria-label={`Edit ${meal.dishName}`} className="p-1.5 text-slate-400 hover:text-[#D93829]"><Pencil size={15} /></button>
                        <button onClick={() => deleteDoc(doc(db, "households", HOUSEHOLD_ID, "meals", meal.id))} aria-label={`Delete ${meal.dishName}`} className="p-1.5 text-slate-300 hover:text-[#D93829]"><Trash2 size={15} /></button>
                      </div>
                    </motion.div>
                  ))}
                </div>
              </section>
              <section>
                <h2 className="mb-3 font-serif text-lg">Today&apos;s Active Guardrails</h2>
                <div className="space-y-2">
                  {rules.filter((rule) => isRuleActiveForDay(rule, todayDayName, todayStr(householdTimezone), householdTimezone)).length === 0 ? <p className="rounded-2xl bg-white p-4 text-xs text-[#7A7167]">No active rules for today.</p> : rules.filter((rule) => isRuleActiveForDay(rule, todayDayName, todayStr(householdTimezone), householdTimezone)).map((rule) => (
                    <div key={rule.id} className="flex items-start justify-between rounded-2xl bg-white p-3.5">
                      <div className="flex gap-2">
                        <span className={`mt-0.5 h-fit rounded-md px-2 py-0.5 text-[10px] font-bold ${rule.severity === "HARD" ? "bg-[#B84A39]/15 text-[#B84A39]" : "bg-[#EAE2D6] text-[#5C5349]"}`}>{rule.severity}</span>
                        <div><p className="text-sm font-semibold">{rule.title}</p><p className="text-xs text-[#7A7167]">{rule.condition}</p></div>
                      </div>
                      <button onClick={() => handleDeleteRule(rule.id)} aria-label={`Delete rule ${rule.title}`} className="text-[#9E9387]"><Trash2 size={15} /></button>
                    </div>
                  ))}
                </div>
              </section>
            </motion.div>
          )}
          {activeTab === "planner" && userRole === "owner" && (
            <motion.div key="planner" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.22 }} className="space-y-5">
              <section>
                <div className="mb-3 flex items-end justify-between">
                  <div><p className="text-[10px] font-extrabold uppercase tracking-widest text-[#D93829]">WEEKLY PLANNER</p><h1 className="mt-1 text-2xl font-extrabold">{effectiveSelectedDay === todayDayName ? `Today (${effectiveSelectedDay})` : `${effectiveSelectedDay}'s Meal Plan`}</h1></div>
                  <span className="text-xs font-semibold text-slate-500">{effectiveSelectedDay}</span>
                </div>
                <div className="mb-4 grid grid-cols-7 gap-1 rounded-2xl border border-slate-100 bg-white p-1.5 shadow-sm">
                  {DAYS_OF_WEEK.map((day) => { const selected = effectiveSelectedDay === day; const isToday = todayDayName === day; return <button key={day} onClick={() => setSelectedDay(day)} className={`relative flex flex-col items-center rounded-xl py-2 text-xs font-extrabold ${selected ? "text-white" : "text-slate-600 hover:bg-slate-50"}`}>{selected && <motion.span layoutId="planner-day-pill" transition={{ type: "spring", stiffness: 380, damping: 28 }} className="absolute inset-0 rounded-xl bg-gradient-to-tr from-[#D93829] to-[#E85D4A]" />}<span className="relative z-10">{day}</span>{isToday && <span className={`relative z-10 mt-0.5 h-1 w-1 rounded-full ${selected ? "bg-white" : "bg-[#D93829]"}`} />}</button>; })}
                </div>
                <div className="mb-2 flex justify-end">
                  <button type="button" onClick={() => void handleSmartFillDay(effectiveSelectedDay)} disabled={isSuggestingMenu} className="flex items-center gap-1.5 rounded-full border border-[#F1D4C9] bg-[#FFF7F4] px-3 py-1.5 text-[10px] font-bold text-[#B84A39] disabled:opacity-50">
                    <Sparkles size={13} />{isSuggestingMenu ? "Planning..." : `AI fill ${effectiveSelectedDay}`}
                  </button>
                </div>
                {menuError && <p role="alert" className="mb-2 rounded-xl bg-amber-50 p-2.5 text-[10px] text-amber-800">{menuError}</p>}
                {mealSaveError && <p role="alert" className="mb-2 rounded-xl bg-red-50 p-2.5 text-[10px] text-red-800">{mealSaveError}</p>}
                <form onSubmit={(event) => void handleAddMeal(event, effectiveSelectedDay)} className="space-y-2 rounded-2xl border border-slate-100 bg-white p-3 shadow-sm">
                  <div className="flex w-full items-center gap-2">
                    <select value={mealType} onChange={(event) => setMealType(event.target.value)} className="shrink-0 rounded-xl border border-slate-200 bg-white px-2.5 py-2.5 text-xs font-bold text-slate-700"><option>Lunch</option><option>Dinner</option><option>Breakfast</option></select>
                    <input value={mealDish} onChange={(event) => setMealDish(event.target.value)} placeholder={`Add ${effectiveSelectedDay} dish...`} className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-white px-3 py-2.5 text-xs font-medium focus:border-[#D93829] focus:outline-none" />
                    <motion.button whileTap={{ scale: 0.95 }} type="submit" disabled={isAddingMeal} className="shrink-0 rounded-xl bg-gradient-to-r from-[#D93829] to-[#E85D4A] px-3.5 py-2.5 text-xs font-bold text-white shadow-sm">{isAddingMeal ? "..." : editingMealId ? "Save" : "Add"}</motion.button>
                  </div>
                  <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] gap-2">
                    <select value={mealTag} onChange={(event) => setMealTag(event.target.value)} aria-label="Meal preference tag" className="min-w-0 rounded-xl border border-slate-200 bg-white px-2.5 py-2 text-[10px] font-semibold">
                      <option>Regular</option><option>Less Spice</option><option>Less Oil</option><option>High Protein</option>
                    </select>
                    <input value={mealNote} onChange={(event) => setMealNote(event.target.value)} placeholder="Cook note (optional)" className="min-w-0 rounded-xl border border-slate-200 bg-white px-3 py-2 text-[10px] focus:border-[#D93829] focus:outline-none" />
                  </div>
                  {editingMealId && <button type="button" onClick={() => { setEditingMealId(null); setMealDish(""); setMealNote(""); setMealTag("Regular"); }} className="text-[10px] font-semibold text-slate-500 underline">Cancel edit</button>}
                </form>
                <div className="mt-3 space-y-2">
                  {mealsForSelectedDay.length === 0 ? <p className="rounded-2xl border border-slate-100 bg-white p-4 text-xs text-slate-500 shadow-sm">No meals planned for {effectiveSelectedDay} yet.</p> : mealsForSelectedDay.map((meal) => (
                    <div key={meal.id} className={`flex items-center justify-between rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm ${meal.done ? "opacity-70" : ""}`}>
                      <div className="flex min-w-0 items-center gap-3">
                        <div className="h-14 w-14 shrink-0 overflow-hidden rounded-xl"><DynamicFoodImage name={meal.dishName} householdId={HOUSEHOLD_ID} savedUrl={meal.imageUrl} /></div>
                        <div className="min-w-0">
                          <p className="text-[10px] font-extrabold uppercase text-[#D93829]">{meal.mealType}</p>
                          <p className={`truncate text-sm font-bold ${meal.done ? "line-through" : ""}`}>{meal.dishName}</p>
                          <p className="text-[10px] text-slate-500">{meal.tag || "Regular"}{meal.note ? ` · ${meal.note}` : ""}</p>
                        </div>
                      </div>
                      <div className="ml-1 flex shrink-0 items-center">
                        <button onClick={() => handleEditMeal(meal)} aria-label={`Edit ${meal.dishName}`} className="p-1.5 text-slate-400 hover:text-[#D93829]"><Pencil size={15} /></button>
                        <button onClick={() => deleteDoc(doc(db, "households", HOUSEHOLD_ID, "meals", meal.id))} aria-label={`Delete ${meal.dishName}`} className="p-1.5 text-slate-300 hover:text-[#D93829]"><Trash2 size={15} /></button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
              <section>
                <h2 className="mb-3 font-serif text-lg">All Guardrails &amp; Rules</h2>
                <div className="space-y-2">
                  {rules.length === 0 ? <p className="rounded-2xl bg-white p-4 text-xs text-[#7A7167]">No rules added yet.</p> : rules.map((rule) => (
                    <div key={rule.id} className="flex items-start justify-between rounded-2xl bg-white p-3.5">
                      <div className="flex gap-2">
                        <span className={`mt-0.5 h-fit rounded-md px-2 py-0.5 text-[10px] font-bold ${rule.severity === "HARD" ? "bg-[#B84A39]/15 text-[#B84A39]" : "bg-[#EAE2D6] text-[#5C5349]"}`}>{rule.severity}</span>
                        <div><p className="text-sm font-semibold">{rule.title}</p><p className="text-xs text-[#7A7167]">{rule.condition}</p><p className="mt-1 text-[9px] text-slate-400">{rule.scheduleType === "today" ? "Today only" : rule.scheduleType === "days" ? `Repeats: ${(rule.days || []).join(", ")}` : "Every day"}</p></div>
                      </div>
                      <button onClick={() => handleDeleteRule(rule.id)} aria-label={`Delete rule ${rule.title}`} className="text-[#9E9387]"><Trash2 size={15} /></button>
                    </div>
                  ))}
                </div>
                <form onSubmit={handleAddInstruction} className="mt-3 space-y-2 rounded-2xl bg-[#EFE8DF] p-3">
                  <input value={newNoteInput} onChange={(event) => setNewNoteInput(event.target.value)} placeholder="Add a rule or weekly note for the cook..." className="w-full rounded-xl bg-white px-3 py-2.5 text-xs outline-none" />
                  <div className="flex gap-2">
                    <select value={ruleSchedule} onChange={(event) => setRuleSchedule(event.target.value)} aria-label="Instruction schedule" className="min-w-0 flex-1 rounded-xl border border-[#E4D9CD] bg-white px-2.5 py-2 text-[10px] font-semibold">
                      <option value="today">Today only</option><option value="everyday">Every day</option><option value="selected-day">Every {effectiveSelectedDay}</option><option value="weekends">Weekends</option>
                    </select>
                    <button disabled={isAddingNote} className="rounded-xl bg-[#B84A39] px-4 py-2 text-xs font-bold text-white disabled:opacity-50">{isAddingNote ? "Saving..." : "Add rule"}</button>
                  </div>
                </form>
              </section>
            </motion.div>
          )}

          {activeTab === "agent" && (
            <motion.div key="agent" initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -12 }} transition={{ duration: 0.25 }} className="space-y-5">
              <div className="flex items-center justify-center gap-2"><span className="h-2 w-2 animate-pulse rounded-full bg-emerald-500 shadow-[0_0_10px_rgba(16,185,129,0.75)]" /><p className="text-[10px] font-extrabold tracking-[0.12em] text-[#D93829]">{detectedLanguage ? `Auto-Detected: ${detectedLanguage}` : "Auto Language Detection · Speak Any Language"}</p></div>
              <div className="relative mx-auto flex h-72 w-full items-center justify-center overflow-hidden">
                {[0, 1, 2].map((wave) => <motion.div key={wave} animate={{ scaleX: isLiveConnected || isLiveConnecting ? [1, 1.25, 0.9, 1.15, 1] : [1, 1.08, 0.96, 1], scaleY: isLiveConnected || isLiveConnecting ? [1, 1.45, 0.8, 1.3, 1] : [1, 1.12, 0.92, 1], rotate: wave === 0 ? [-6, 6, -6] : wave === 1 ? [8, -8, 8] : [-3, 5, -3], x: wave % 2 === 0 ? [-14, 14, -14] : [14, -14, 14] }} transition={{ repeat: Infinity, duration: isLiveConnected || isLiveConnecting ? 1.8 + wave * 0.3 : 3.4 + wave * 0.6, ease: "easeInOut" }} className="absolute h-24 w-72 rounded-full blur-md" style={{ opacity: 0.55 - wave * 0.1, background: wave === 0 ? "linear-gradient(90deg, #FF9A8B 0%, #D93829 50%, #FF6A88 100%)" : wave === 1 ? "linear-gradient(90deg, #FBC2EB 0%, #F59E0B 50%, #D93829 100%)" : "linear-gradient(90deg, #FED7AA 0%, #FB7185 100%)" }} />)}
                <div className="relative z-10 flex h-16 w-16 items-center justify-center rounded-full border border-[#FDE2DC] bg-white text-[#D93829] shadow-[0_10px_30px_rgba(217,56,41,0.28)]">{isLiveConnected ? <AudioWaveform className="h-7 w-7" /> : <Mic className="h-7 w-7" />}</div>
              </div>
              {liveStatusNote && <p role="status" className="rounded-xl bg-white px-3 py-2 text-center text-[10px] text-slate-600">{liveStatusNote}</p>}
              <div className="space-y-2 rounded-2xl border border-slate-100 bg-white p-4 text-xs shadow-[0_8px_30px_rgb(0,0,0,0.04)]">
                {liveCall.text ? (
                  <motion.div initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} className="space-y-1.5">
                    <p className="font-bold text-slate-800">{liveCall.speaker || "Rasoi Saathi"}:</p>
                    <p className="leading-relaxed text-slate-700">{liveCall.text}</p>
                    {liveCall.toolAction && <p className="pt-1 text-[10px] font-semibold text-emerald-700">✓ Guardrail / Tool: {liveCall.toolAction}</p>}
                  </motion.div>
                ) : (
                  <p className="text-slate-500">
                    {isLiveConnected
                      ? "Listening now. Speak naturally in your language."
                      : "Start a live voice session to speak with your kitchen assistant."}
                  </p>
                )}
              </div>
              <motion.button whileTap={{ scale: 0.97 }} onClick={() => isLiveConnected ? stopLiveCall() : void startLiveCall()} disabled={isLiveConnecting || (userRole === "cook" && roleHouseholds.length === 0)} className="mx-auto flex min-h-12 w-full max-w-xs items-center justify-center gap-2 rounded-full bg-gradient-to-r from-[#D93829] to-[#E85D4A] px-5 py-3 text-sm font-bold text-white shadow-[0_8px_24px_rgba(217,56,41,0.25)] disabled:opacity-70" aria-label={isLiveConnecting ? "Connecting to live voice" : isLiveConnected ? "End live voice call" : "Start live voice call"}>{isLiveConnecting ? <><AudioWaveform size={17} className="animate-pulse" />Connecting...</> : isLiveConnected ? <><PhoneOff size={16} />End Call</> : userRole === "cook" && roleHouseholds.length === 0 ? "Join a house to call" : <><Mic size={17} />Start Voice Call</>}</motion.button>
            </motion.div>
          )}

          {activeTab === "pantry" && userRole === "owner" && (
            <motion.div key="pantry" initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
              <div className="flex items-end justify-between">
                <div><p className="text-[10px] font-extrabold uppercase tracking-widest text-[#D93829]">{preferredStore} sync</p><h1 className="text-2xl font-extrabold">Groceries &amp; Expenses</h1></div>
                <button type="button" onClick={() => setShowDirectExpenseForm((prev) => !prev)} className="rounded-full border border-[#F1D4C9] bg-[#FFF5F3] px-3 py-1.5 text-[10px] font-bold text-[#B84A39]">{showDirectExpenseForm ? "Close" : "+ Log Bill ₹"}</button>
              </div>
              <section className="grid grid-cols-2 gap-2.5">
                <div className="rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
                  <p className="text-[10px] font-bold uppercase text-slate-400">Spent Today</p>
                  <p className="mt-1 text-xl font-extrabold text-slate-900">₹{totalSpentToday}</p>
                  {dailyCap > 0 && <p className={`mt-0.5 text-[10px] ${totalSpentToday > dailyCap ? "font-bold text-red-700" : "text-slate-500"}`}>Cap: ₹{dailyCap}{totalSpentToday > dailyCap ? " (Over cap)" : ""}</p>}
                </div>
                <div className="rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
                  <p className="text-[10px] font-bold uppercase text-slate-400">7-Day Spend</p>
                  <p className="mt-1 text-xl font-extrabold text-slate-900">₹{weeklySpentTotal}</p>
                  {weeklyCap > 0 && <p className={`mt-0.5 text-[10px] ${weeklySpentTotal > weeklyCap ? "font-bold text-red-700" : "text-slate-500"}`}>Cap: ₹{weeklyCap}{weeklySpentTotal > weeklyCap ? " (Over cap)" : ""}</p>}
                </div>
              </section>
              {showDirectExpenseForm && (
                <form onSubmit={handleLogDirectExpense} className="space-y-2.5 rounded-2xl border border-[#F1D4C9] bg-white p-4 shadow-sm">
                  <p className="text-xs font-extrabold text-slate-800">Record Direct Grocery Purchase</p>
                  <input value={directExpenseItems} onChange={(event) => setDirectExpenseItems(event.target.value)} placeholder="Items purchased (e.g. Milk, Spinach, Atta)" required className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-[#D93829]" />
                  <div className="flex gap-2">
                    <input type="number" min="0" step="0.01" value={directExpenseAmount} onChange={(event) => setDirectExpenseAmount(event.target.value)} placeholder="Total ₹ paid" required className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs outline-none focus:border-[#D93829]" />
                    <select value={directExpenseStore} onChange={(event) => setDirectExpenseStore(event.target.value as Store)} className="rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-2 text-xs font-bold">
                      <option value="blinkit">Blinkit</option>
                      <option value="zepto">Zepto</option>
                      <option value="instamart">Instamart</option>
                    </select>
                  </div>
                  <button type="submit" disabled={isSavingDirectExpense} className="w-full rounded-xl bg-gradient-to-r from-[#D93829] to-[#B82D20] py-2.5 text-xs font-bold text-white disabled:opacity-50">{isSavingDirectExpense ? "Saving..." : "Save Grocery Expense"}</button>
                </form>
              )}
              {approvalError && <p role="alert" className="rounded-xl border border-red-200 bg-red-50 p-3 text-xs font-semibold text-red-800">{approvalError}</p>}
              <section className="space-y-3">
                <h2 className="text-sm font-extrabold text-slate-800">Awaiting Approval</h2>
                {pendingApprovals.length === 0 ? (
                  <div className="rounded-2xl border border-slate-100 bg-white p-4 text-xs text-slate-500 shadow-sm">
                    No pending grocery carts right now. Carts requested by your cook appear here automatically.
                  </div>
                ) : pendingApprovals.map((request) => (
                  <div key={request.id} className="rounded-3xl border border-slate-100 bg-white p-4 shadow-[0_8px_24px_rgb(0,0,0,0.04)]">
                    <div className="space-y-2.5">
                      {request.items.map((item, index) => (
                        <div key={`${item.name}-${index}`} className="flex items-center gap-3 rounded-2xl border border-slate-100 p-2.5">
                          <div className="h-14 w-14 overflow-hidden rounded-xl"><DynamicFoodImage name={item.name} householdId={HOUSEHOLD_ID} savedUrl={item.imageUrl} /></div>
                          <div><p className="text-sm font-bold">{item.name}</p><p className="text-xs text-slate-500">{item.quantity} · {item.estimatedPrice == null ? "Enter bill below or at checkout" : `₹${item.estimatedPrice}`}</p></div>
                        </div>
                      ))}
                    </div>
                    <label className="mt-3 block text-[11px] font-bold text-slate-700">
                      Bill / Estimated Amount (₹)
                      <input
                        type="number"
                        min="0"
                        step="0.01"
                        placeholder={request.totalAmount !== null ? String(request.totalAmount) : "Optional ₹ amount before checkout"}
                        value={pendingBillAmounts[request.id] ?? ""}
                        onChange={(event) => setPendingBillAmounts((prev) => ({ ...prev, [request.id]: event.target.value }))}
                        className="mt-1 w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs font-normal outline-none focus:border-[#D93829]"
                      />
                    </label>
                    <div className="mt-3 flex gap-2">
                      <motion.button whileTap={{ scale: 0.97 }} onClick={() => void handleApproveOrder(request)} className="flex-1 rounded-full bg-gradient-to-r from-[#D93829] to-[#B82D20] py-3 text-xs font-extrabold text-white shadow-md">Approve &amp; Checkout</motion.button>
                      <button onClick={() => void handleRejectOrder(request)} className="rounded-full border border-slate-200 px-4 py-3 text-xs font-bold text-slate-600 hover:border-red-200 hover:text-red-700">Decline</button>
                    </div>
                  </div>
                ))}
              </section>
              <section className="space-y-3">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-extrabold text-slate-800">Grocery History &amp; Expenses</h2>
                  <div className="flex gap-1">
                    {(["ALL", "PURCHASED", "APPROVED", "REJECTED"] as const).map((statusKey) => (
                      <button
                        key={statusKey}
                        type="button"
                        onClick={() => setPantryFilter(statusKey)}
                        className={`rounded-full px-2.5 py-1 text-[9px] font-bold ${pantryFilter === statusKey ? "bg-[#D93829] text-white" : "bg-slate-100 text-slate-600"}`}
                      >
                        {statusKey === "ALL" ? "All" : statusKey === "PURCHASED" ? "Purchased" : statusKey === "APPROVED" ? "Approved" : "Declined"}
                      </button>
                    ))}
                  </div>
                </div>
                {approvals.filter((a) => a.status !== "PENDING" && (pantryFilter === "ALL" || a.status === pantryFilter)).length === 0 ? (
                  <p className="rounded-2xl border border-slate-100 bg-white p-4 text-xs text-slate-500">No grocery history recorded for this filter yet.</p>
                ) : (
                  <div className="space-y-2.5">
                    {approvals
                      .filter((a) => a.status !== "PENDING" && (pantryFilter === "ALL" || a.status === pantryFilter))
                      .map((order) => {
                        const dateLabel = order.createdAt ? dateStrInTimezone(new Date(order.createdAt.seconds * 1000), householdTimezone) : "Recent";
                        return (
                          <article key={order.id} className="space-y-2 rounded-2xl border border-slate-100 bg-white p-3.5 shadow-sm">
                            <div className="flex items-center justify-between gap-2">
                              <span className={`rounded-full px-2.5 py-0.5 text-[10px] font-bold ${
                                order.status === "PURCHASED" ? "bg-emerald-50 text-emerald-700"
                                  : order.status === "APPROVED" ? "bg-amber-50 text-amber-800"
                                    : "bg-slate-100 text-slate-600"
                              }`}>
                                {order.status} · {dateLabel}
                              </span>
                              <span className="text-xs font-extrabold text-slate-900">
                                {order.totalAmount !== null ? `₹${order.totalAmount}` : "No bill saved"}
                              </span>
                            </div>
                            <p className="text-xs text-slate-700">
                              {order.items.map((i) => `${i.name} (${i.quantity})`).join(", ")}
                            </p>
                            {order.status !== "REJECTED" && (
                              <div className="flex items-center gap-2 pt-1">
                                <input
                                  type="number"
                                  min="0"
                                  step="0.01"
                                  placeholder={order.totalAmount !== null ? `Update ₹${order.totalAmount}` : "Record bill ₹"}
                                  value={historyBillEdits[order.id] ?? ""}
                                  onChange={(event) => setHistoryBillEdits((prev) => ({ ...prev, [order.id]: event.target.value }))}
                                  className="min-w-0 flex-1 rounded-xl border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-[11px] outline-none"
                                />
                                <button type="button" onClick={() => void handleSaveHistoryBill(order.id)} className="rounded-xl border border-slate-200 px-3 py-1.5 text-[10px] font-bold text-slate-700 hover:border-[#D93829]">Save ₹</button>
                                {order.status === "APPROVED" && (
                                  <button type="button" onClick={() => { setCheckoutBillAmount(order.totalAmount !== null ? String(order.totalAmount) : ""); setApprovedCheckoutOrder(order); }} className="rounded-xl bg-[#FFF5F3] px-3 py-1.5 text-[10px] font-bold text-[#D93829]">Checkout</button>
                                )}
                              </div>
                            )}
                          </article>
                        );
                      })}
                  </div>
                )}
              </section>
            </motion.div>
          )}

          {activeTab === "insights" && userRole === "owner" && (
            <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="space-y-5">
              <section className="flex items-start justify-between gap-3">
                <div>
                  <p className="text-[10px] font-bold tracking-[0.18em] text-[#B84A39]">KITCHEN INSIGHTS · {todayDayName}</p>
                  <h1 className="mt-1 font-serif text-2xl font-bold">Insights</h1>
                </div>
                <div className="flex shrink-0 rounded-full border border-slate-200 bg-white p-1 shadow-sm">
                  <button
                    type="button"
                    onClick={() => setInsightsPeriod("week")}
                    className={`rounded-full px-3 py-1 text-[10px] font-extrabold transition ${insightsPeriod === "week" ? "bg-[#D93829] text-white" : "text-slate-600"}`}
                  >
                    Week
                  </button>
                  <button
                    type="button"
                    onClick={() => setInsightsPeriod("month")}
                    className={`rounded-full px-3 py-1 text-[10px] font-extrabold transition ${insightsPeriod === "month" ? "bg-[#D93829] text-white" : "text-slate-600"}`}
                  >
                    Month
                  </button>
                </div>
              </section>
              <section className="grid grid-cols-2 gap-2.5">
                {[
                  { value: `${todaysMeals.length}`, label: "Meals Planned Today" },
                  { value: `${rules.filter((r) => isRuleActiveForDay(r, todayDayName, todayStr(householdTimezone), householdTimezone)).length}`, label: "Active Rules Today" },
                  { value: `₹${totalSpentToday}`, label: dailyCap > 0 ? `Spent Today / ₹${dailyCap}` : "Spent Today" },
                  insightsPeriod === "month"
                    ? { value: `₹${monthlySpentTotal}`, label: "Monthly Spend (30d)" }
                    : { value: `₹${weeklySpentTotal}`, label: weeklyCap > 0 ? `7-Day / ₹${weeklyCap}` : "7-Day Spend" },
                ].map((metric) => (
                  <div key={metric.label} className="rounded-2xl bg-white p-3.5 text-center shadow-sm">
                    <p className="font-serif text-xl font-bold">{metric.value}</p>
                    <p className="mt-1 text-[10px] text-[#7A7167]">{metric.label}</p>
                  </div>
                ))}
              </section>
              <section className="rounded-2xl bg-white p-4 shadow-sm">
                <h2 className="font-serif text-lg">Grocery &amp; Expense Summary</h2>
                <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-xl bg-emerald-50 p-2.5">
                    <p className="font-serif text-lg text-emerald-800">{approvedOrders.filter((a) => isApprovalWithinDays(a, insightsPeriod === "month" ? 30 : 7, householdTimezone)).length}</p>
                    <p className="mt-0.5 text-[9px] text-emerald-800">Approved / Bought</p>
                  </div>
                  <div className="rounded-xl bg-amber-50 p-2.5">
                    <p className="font-serif text-lg text-amber-800">{pendingApprovals.length}</p>
                    <p className="mt-0.5 text-[9px] text-amber-800">Pending</p>
                  </div>
                  <div className="rounded-xl bg-stone-100 p-2.5">
                    <p className="font-serif text-lg text-stone-700">{declinedOrders.filter((a) => isApprovalWithinDays(a, insightsPeriod === "month" ? 30 : 7, householdTimezone)).length}</p>
                    <p className="mt-0.5 text-[9px] text-stone-700">Declined</p>
                  </div>
                </div>
                {missingBillCount > 0 && (
                  <div className="mt-3 flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-[11px] text-amber-900">
                    <span>{missingBillCount} order(s) have no bill ₹ saved yet.</span>
                    <button type="button" onClick={() => setActiveTab("pantry")} className="shrink-0 font-bold underline">Add in Pantry</button>
                  </div>
                )}
              </section>
              <section className="rounded-2xl bg-white p-4 shadow-sm">
                <div className="mb-4 flex items-center justify-between">
                  <h2 className="font-serif text-lg">{insightsPeriod === "month" ? "Monthly Expense Trend" : "7-Day Expense Trend"}</h2>
                  <span className="text-[10px] font-semibold text-[#7A7167]">
                    {insightsPeriod === "month"
                      ? `Total (30d): ₹${monthlySpentTotal}`
                      : weeklyCap > 0
                        ? `₹${weeklySpentTotal} / ₹${weeklyCap}`
                        : `Total (7d): ₹${weeklySpentTotal}`}
                  </span>
                </div>
                <div className="flex h-36 items-end gap-3">
                  {activeInsightSeries.map((day) => (
                    <div key={day.day} className="flex h-full flex-1 flex-col items-center">
                      {day.amount > 0 && <span className="mb-1 text-[9px] font-bold text-slate-600">₹{day.amount}</span>}
                      <div className="flex w-full flex-1 items-end">
                        <div className="w-full rounded-t-md bg-[#B84A39] transition-all" style={{ height: `${Math.max((day.amount / maxChartSpend) * 100, day.amount > 0 ? 15 : 4)}%` }} />
                      </div>
                      <p className="mt-2 text-[9px] text-[#7A7167]">{day.day}</p>
                    </div>
                  ))}
                </div>
              </section>
              <section className="rounded-2xl border border-[#E5DDD0] bg-[#F2ECE4] p-4">
                <h2 className="mb-2 font-serif text-lg">Meal feedback &amp; memory</h2>
                <div className="mb-2 flex gap-1">
                  {[1, 2, 3, 4, 5].map((star) => (
                    <button key={star} type="button" onClick={() => setFeedbackRating(star)} className={star <= feedbackRating ? "text-amber-500" : "text-stone-300"}>
                      <Star size={18} fill={star <= feedbackRating ? "currentColor" : "none"} />
                    </button>
                  ))}
                </div>
                <form onSubmit={handleSaveEveningFeedback}>
                  <textarea rows={2} value={feedbackText} onChange={(event) => setFeedbackText(event.target.value)} placeholder="Share feedback on today's meal..." className="w-full rounded-xl border border-[#E5DDD0] bg-[#FAF7F2] p-2.5 text-xs outline-none" />
                  <button type="submit" disabled={isSavingFeedback} className="mt-2 w-full rounded-full bg-[#B84A39] py-2.5 text-xs font-bold text-white disabled:opacity-60">{isSavingFeedback ? "Learning preference..." : "Save to Kitchen Memory"}</button>
                </form>
                {feedbackSavedNote && <p className="mt-2 text-xs font-semibold text-emerald-800">{feedbackSavedNote}</p>}
              </section>
            </motion.div>
          )}
          {activeTab === "requests" && userRole === "cook" && firebaseUser && (
            <CookRequestsTab
              db={db}
              user={firebaseUser}
              cookHouseholds={roleHouseholds}
              activeHouseholdId={activeHouseholdId}
              requestedCategory={cookRequestsCategory}
              onCategoryChange={setCookRequestsCategory}
              onSelectHousehold={(id) => handleSwitchHousehold(id, true)}
            />
          )}
          </>
          )}
        </main>

        <nav className="fixed bottom-0 left-1/2 z-30 flex w-full max-w-md -translate-x-1/2 items-end justify-around border-t border-slate-100 bg-white/95 px-2 pb-3 pt-2 shadow-[0_-8px_24px_rgba(15,23,42,0.06)] backdrop-blur-xl">
          <button onClick={() => setActiveTab("home")} className={`flex flex-1 flex-col items-center gap-1 py-1 text-[10px] font-extrabold ${activeTab === "home" ? "text-[#D93829]" : "text-slate-400"}`}><Home size={19} />Home</button>
          {userRole === "owner" && <button onClick={() => setActiveTab("today")} className={`flex flex-1 flex-col items-center gap-1 py-1 text-[10px] font-extrabold ${activeTab === "today" ? "text-[#D93829]" : "text-slate-400"}`}><CalendarDays size={19} />Today</button>}
          <div className="relative -mt-7 flex flex-1 flex-col items-center">
            {activeTab === "agent" && <motion.span layoutId="center-agent-glow" className="absolute inset-x-4 top-0 h-12 rounded-full bg-[#D93829]/20 blur-lg" />}
            <motion.button whileHover={{ scale: 1.06 }} whileTap={{ scale: 0.92 }} onClick={() => setActiveTab("agent")} aria-label="Open Voice Agent" className={`relative flex h-13 w-13 items-center justify-center rounded-full border-4 border-white shadow-lg transition ${activeTab === "agent" ? "bg-gradient-to-tr from-[#D93829] to-[#F06452] text-white shadow-[#D93829]/35" : "bg-slate-900 text-white shadow-slate-900/20"}`}><AudioWaveform size={21} /></motion.button>
            <span className={`mt-0.5 text-[10px] font-extrabold ${activeTab === "agent" ? "text-[#D93829]" : "text-slate-500"}`}>Agent</span>
          </div>
          {userRole === "owner" ? (
            <>
              <button onClick={() => setActiveTab("pantry")} className={`relative flex flex-1 flex-col items-center gap-1 py-1 text-[10px] font-extrabold ${activeTab === "pantry" ? "text-[#D93829]" : "text-slate-400"}`}><ShoppingBasket size={19} />Pantry{pendingApprovals.length > 0 && <span className="absolute right-5 top-0 h-2 w-2 rounded-full bg-[#D93829]" />}</button>
              <button onClick={() => setActiveTab("insights")} className={`flex flex-1 flex-col items-center gap-1 py-1 text-[10px] font-extrabold ${activeTab === "insights" ? "text-[#D93829]" : "text-slate-400"}`}><BarChart3 size={19} />Insights</button>
            </>
          ) : (
            <button onClick={() => setActiveTab("requests")} className={`flex flex-1 flex-col items-center gap-1 py-1 text-[10px] font-extrabold ${activeTab === "requests" ? "text-[#D93829]" : "text-slate-400"}`}><ClipboardList size={19} />Requests</button>
          )}
        </nav>
      </div>
    </div>
  );
}
