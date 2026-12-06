import hashlib
import logging
from datetime import datetime
from typing import Any

from google.adk.tools import ToolContext
from google.cloud import firestore

from Database.firestore_tools import (
    _get_todays_menu_for_household,
    _household_now,
    _session_identity,
    db,
    find_hard_rule_violation,
    get_household_rules_for_date,
    normalize_item_name,
    resolve_meal_slot_and_day,
    RuleCheckUnavailable,
)

logger = logging.getLogger(__name__)
MEAL_SLOTS = {"breakfast": "Breakfast", "lunch": "Lunch", "dinner": "Dinner"}


def _find_confirmed_meal(
    household_id: str,
    plan_date: str,
    day_short: str,
    meal_slot: str,
    transaction: Any = None,
) -> dict | None:
    meals = db.collection("households").document(household_id).collection("meals")
    queries = (
        meals.where("dayOfWeek", "==", day_short).where("mealType", "==", meal_slot),
        meals.where("date", "==", plan_date).where("mealType", "==", meal_slot),
    )
    snapshots = []
    for query in queries:
        snapshots.extend(query.get(transaction=transaction) if transaction else query.get())
    for snapshot in snapshots:
        data = snapshot.to_dict() or {}
        if data.get("dayOfWeek") not in (None, day_short):
            continue
        if data.get("sourceApprovalId") and data.get("date") != plan_date:
            continue
        dish = data.get("dishName")
        if isinstance(dish, str) and dish.strip():
            return data
    return None


def propose_meal_to_owner(
    meal_slot: str,
    proposed_dish: str,
    notes: str,
    tool_context: ToolContext,
    target_house: str = "",
) -> dict[str, Any]:
    from Database.firestore_tools import (
        _get_cook_linked_households,
        _resolve_cook_target_household,
    )

    household_id, user_uid, role = _session_identity(
        tool_context,
        allow_unselected_cook=True,
    )
    if role != "cook":
        raise ValueError("Only a Cook can propose a meal to the Owner")
    if target_house and target_house.strip():
        resolved = _resolve_cook_target_household(user_uid, target_house)
        household_id = resolved["householdId"]
    elif household_id == "ALL":
        linked = _get_cook_linked_households(user_uid)
        if len(linked) == 1:
            household_id = linked[0]["householdId"]
        elif not linked:
            raise ValueError("You have no linked households yet")
        else:
            names = ", ".join(
                f"{h['householdName']} (Owner: {h['ownerName']})" if h.get("ownerName") else h["householdName"]
                for h in linked
            )
            raise ValueError(
                f"No specific household is selected. Ask which Owner/household this meal proposal is for: {names}"
            )

    dish = proposed_dish.strip()
    if not dish or len(dish) > 120:
        raise ValueError("Proposed dish must be between 1 and 120 characters")
    clean_notes = notes.strip()
    if len(clean_notes) > 300:
        raise ValueError("Meal proposal notes must not exceed 300 characters")

    now = _household_now(household_id)
    plan_date = now.strftime("%Y-%m-%d")
    day_short = now.strftime("%a")
    timing_check = resolve_meal_slot_and_day(meal_slot, plan_date, now)
    canonical_slot = timing_check.get("canonicalMealSlot") or MEAL_SLOTS.get(meal_slot.strip().casefold())
    if not canonical_slot:
        raise ValueError("Meal slot must be Breakfast, Lunch, or Dinner")
    if timing_check.get("isSlotPastForToday"):
        formatted_time = now.strftime("%I:%M %p").lstrip("0") or now.strftime("%I:%M %p")
        return {
            "ok": False,
            "error": "PAST_MEAL_SLOT",
            "currentTime": formatted_time,
            "today": day_short,
            "requestedSlot": canonical_slot,
            "message": timing_check.get("reason") or (
                f"It is currently {formatted_time} on {now.strftime('%A')}. "
                f"Today's {canonical_slot} has already passed."
            ),
        }
    existing_meals = _get_todays_menu_for_household(household_id, now)
    confirmed = next(
        (
            meal
            for meal in existing_meals["meals"]
            if str(meal.get("mealType", "")).casefold() == canonical_slot.casefold()
            and str(meal.get("dishName", "")).strip()
        ),
        None,
    )
    if confirmed:
        return {
            "ok": False,
            "error": "ALREADY_SET",
            "confirmedDish": confirmed["dishName"],
        }

    dish = normalize_item_name(dish).strip()
    rules = get_household_rules_for_date(household_id, now).get("rules", [])
    try:
        violated_rule = find_hard_rule_violation(dish, rules)
    except RuleCheckUnavailable as exc:
        return {
            "ok": False,
            "error": "RULE_CHECK_UNAVAILABLE",
            "message": str(exc),
        }
    if violated_rule:
        return {
            "ok": False,
            "error": "RULE_VIOLATION",
            "violatedRule": violated_rule,
        }

    household_ref = db.collection("households").document(household_id)
    household = household_ref.get()
    household_data = household.to_dict() or {}
    member = household_ref.collection("members").document(user_uid).get()
    member_data = member.to_dict() or {}
    owner_name = str(household_data.get("ownerName") or "Owner")
    cook_name = str(member_data.get("displayName") or "Cook")

    approval_id = hashlib.sha256(
        f"{household_id}:{plan_date}:{canonical_slot}:{user_uid}".encode()
    ).hexdigest()[:32]
    approval_ref = household_ref.collection("mealApprovals").document(approval_id)
    notification_ref = household_ref.collection("notifications").document(
        f"meal-proposal-{approval_id}"
    )
    payload = {
        "approvalId": approval_id,
        "householdId": household_id,
        "planDate": plan_date,
        "dayOfWeek": day_short,
        "mealSlot": canonical_slot,
        "proposedDish": dish,
        "proposedByUid": user_uid,
        "cookName": cook_name,
        "ownerName": owner_name,
        "notes": clean_notes,
        "status": "pending",
        "ownerSelectedDish": None,
        "ownerMessage": None,
        "snoozeMinutes": None,
        "createdAt": firestore.SERVER_TIMESTAMP,
        "updatedAt": firestore.SERVER_TIMESTAMP,
    }

    @firestore.transactional
    def create_or_update(transaction: Any) -> dict[str, Any]:
        existing = approval_ref.get(transaction=transaction)
        if existing.exists:
            current = existing.to_dict() or {}
            if current.get("status") not in {"pending", "snoozed"}:
                return {"ok": False, "error": "ALREADY_RESOLVED"}
            transaction.update(approval_ref, {
                "proposedDish": dish,
                "notes": clean_notes,
                "status": "pending",
                "ownerSelectedDish": None,
                "ownerMessage": None,
                "snoozeMinutes": None,
                "updatedAt": firestore.SERVER_TIMESTAMP,
            })
            transaction.set(notification_ref, {
                "targetRole": "owner",
                "title": "Meal suggestion updated",
                "message": f"{cook_name} suggested {dish} for {canonical_slot}.",
                "spokenSummary": f"{cook_name} suggested {dish} for {canonical_slot}.",
                "routeTab": "home",
                "readBy": [],
                "createdAt": firestore.SERVER_TIMESTAMP,
            })
        else:
            scheduled = _find_confirmed_meal(
                household_id,
                plan_date,
                day_short,
                canonical_slot,
                transaction,
            )
            if scheduled:
                return {
                    "ok": False,
                    "error": "ALREADY_SET",
                    "confirmedDish": scheduled.get("dishName", ""),
                }
            transaction.set(approval_ref, payload)
            transaction.set(notification_ref, {
                "targetRole": "owner",
                "title": "Meal suggestion needs approval",
                "message": f"{cook_name} suggested {dish} for {canonical_slot}.",
                "spokenSummary": f"{cook_name} suggested {dish} for {canonical_slot}.",
                "routeTab": "home",
                "readBy": [],
                "createdAt": firestore.SERVER_TIMESTAMP,
            })
        return {
            "ok": True,
            "status": "pending",
            "approvalId": approval_id,
            "ownerName": owner_name,
            "cookName": cook_name,
            "mealSlot": canonical_slot,
            "proposedDish": dish,
        }

    result = create_or_update(db.transaction())
    if result.get("ok"):
        tool_context.state["pending_approval_id"] = approval_id
    return result


def resolve_meal_approval(
    household_id: str,
    approval_id: str,
    decision: str,
    owner_uid: str,
    owner_selected_dish: str | None = None,
    owner_message: str | None = None,
    snooze_minutes: int | None = None,
) -> dict[str, Any]:
    if decision not in {"approved", "countered", "snoozed"}:
        raise ValueError("Unsupported meal approval decision")
    if decision == "countered" and not (owner_selected_dish and owner_selected_dish.strip()):
        raise ValueError("A preferred dish is required for a counteroffer")
    if decision == "snoozed" and snooze_minutes is None:
        raise ValueError("A wait duration is required when snoozing")
    if decision == "snoozed" and not 1 <= snooze_minutes <= 120:
        raise ValueError("Wait duration must be between 1 and 120 minutes")

    household_ref = db.collection("households").document(household_id)
    approval_ref = household_ref.collection("mealApprovals").document(approval_id)
    now = _household_now(household_id)
    normalized_counter_dish: str | None = None
    proposal_snapshot = approval_ref.get()
    proposal_data = (proposal_snapshot.to_dict() or {}) if proposal_snapshot.exists else {}
    if (
        decision in {"approved", "countered"}
        and proposal_data
        and proposal_data.get("status") == "pending"
    ):
        target_dish = str(
            owner_selected_dish
            if decision == "countered"
            else proposal_data.get("proposedDish") or ""
        ).strip()
        if decision == "countered":
            normalized_counter_dish = normalize_item_name(target_dish).strip()
            if not normalized_counter_dish:
                raise ValueError("A preferred dish is required for a counteroffer")
            target_dish = normalized_counter_dish
        plan_date = str(proposal_data.get("planDate") or now.strftime("%Y-%m-%d"))
        try:
            target_dt = datetime.fromisoformat(f"{plan_date}T12:00:00").replace(
                tzinfo=now.tzinfo
            )
        except ValueError as exc:
            raise ValueError(
                "The meal proposal has an invalid plan date and cannot be approved"
            ) from exc
        rules = get_household_rules_for_date(household_id, target_dt).get("rules", [])
        try:
            violated_rule = find_hard_rule_violation(target_dish, rules)
        except RuleCheckUnavailable as exc:
            return {"ok": False, "error": "RULE_CHECK_UNAVAILABLE", "message": str(exc)}
        if violated_rule:
            raise ValueError(
                f"Meal cannot be approved because it violates an active HARD rule: {violated_rule}"
            )

    @firestore.transactional
    def resolve(transaction: Any) -> dict[str, Any]:
        snapshot = approval_ref.get(transaction=transaction)
        if not snapshot.exists:
            raise KeyError("Meal approval was not found")
        current = snapshot.to_dict() or {}
        if current.get("householdId") != household_id:
            raise KeyError("Meal approval was not found")
        if current.get("status") != "pending":
            raise ValueError("Meal approval has already been resolved")

        final_dish = (
            normalized_counter_dish
            if decision == "countered" and normalized_counter_dish
            else str(current.get("proposedDish") or "").strip()
        )
        if decision in {"approved", "countered"} and not final_dish:
            raise ValueError("A confirmed dish is required")

        day_short = current.get("dayOfWeek") or now.strftime("%a")
        meal_slot = str(current.get("mealSlot") or "")
        if decision in {"approved", "countered"}:
            scheduled = _find_confirmed_meal(
                household_id,
                str(current.get("planDate") or ""),
                day_short,
                meal_slot,
                transaction,
            )
            if scheduled:
                raise ValueError("A meal is already planned for this slot; the approval was not applied")

        clean_owner_message = (owner_message or "").strip()
        updates = {
            "status": decision,
            "resolvedByUid": owner_uid,
            "ownerSelectedDish": final_dish if decision in {"approved", "countered"} else None,
            "ownerMessage": clean_owner_message,
            "snoozeMinutes": snooze_minutes if decision == "snoozed" else None,
            "respondedAt": firestore.SERVER_TIMESTAMP,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }
        transaction.update(approval_ref, updates)

        owner_name = str(current.get("ownerName") or "Owner")
        cook_notification_ref = household_ref.collection("notifications").document(
            f"meal-decision-{approval_id}"
        )
        if decision == "approved":
            notif_title = f"{meal_slot} approved: {final_dish}"
            notif_msg = f"{owner_name} approved {final_dish} for {meal_slot}."
        elif decision == "countered":
            notif_title = f"{meal_slot} updated: {final_dish}"
            notif_msg = f"{owner_name} prefers {final_dish} for {meal_slot}."
        else:
            notif_title = f"Please wait {snooze_minutes} min for {meal_slot}"
            notif_msg = f"{owner_name} asked to wait {snooze_minutes} minutes before preparing {meal_slot}."
        if clean_owner_message:
            notif_msg = f"{notif_msg} Note: {clean_owner_message}"
        transaction.set(cook_notification_ref, {
            "targetRole": "cook",
            "title": notif_title,
            "message": notif_msg,
            "spokenSummary": notif_msg,
            "routeTab": "requests",
            "readBy": [],
            "createdAt": firestore.SERVER_TIMESTAMP,
        })

        if decision in {"approved", "countered"}:
            meal_ref = household_ref.collection("meals").document(
                f"meal-approval-{approval_id}"
            )
            transaction.set(meal_ref, {
                "dayOfWeek": day_short,
                "date": current.get("planDate"),
                "mealType": meal_slot,
                "dishName": final_dish,
                "targetTime": "",
                "tag": "Regular",
                "note": (owner_message or current.get("notes") or "").strip(),
                "done": False,
                "sourceApprovalId": approval_id,
                "createdAt": firestore.SERVER_TIMESTAMP,
            })
        return {
            "approvalId": approval_id,
            "status": decision,
            "ownerSelectedDish": updates["ownerSelectedDish"],
            "ownerMessage": updates["ownerMessage"],
            "snoozeMinutes": updates["snoozeMinutes"],
            "proposedDish": current.get("proposedDish"),
            "mealSlot": current.get("mealSlot"),
            "planDate": current.get("planDate"),
            "ownerName": current.get("ownerName"),
        }

    return resolve(db.transaction())
