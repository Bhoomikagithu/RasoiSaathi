import hashlib
import os
import unittest
from datetime import datetime
from types import SimpleNamespace
from unittest.mock import ANY, patch
from zoneinfo import ZoneInfo

from fastapi import HTTPException

with (
    patch.dict(os.environ, {"FIREBASE_PROJECT_ID": "firebase-test"}),
    patch("google.cloud.firestore.Client"),
):
    from backend import auth_service
    from Database import firestore_tools

from Database import meal_approvals


class FakeSnapshot:
    def __init__(self, data: dict | None):
        self.data = data
        self.exists = data is not None

    def to_dict(self) -> dict:
        return dict(self.data or {})


class FakeDocument:
    def __init__(self, database: "FakeFirestore", path: tuple[str, ...]):
        self.database = database
        self.path = path
        self.id = path[-1]

    def collection(self, name: str) -> "FakeCollection":
        return FakeCollection(self.database, (*self.path, name))

    def document(self, document_id: str | None = None) -> "FakeDocument":
        if document_id is None:
            document_id = f"generated-{len(self.database.documents)}"
        return FakeDocument(self.database, (*self.path, document_id))

    def get(self, transaction=None) -> FakeSnapshot:
        return FakeSnapshot(self.database.documents.get(self.path))

    def to_dict(self) -> dict:
        return dict(self.database.documents.get(self.path, {}))

    def set(self, values: dict, merge: bool = False) -> None:
        current = self.database.documents.get(self.path, {}) if merge else {}
        self.database.documents[self.path] = {**current, **values}

    def update(self, values: dict) -> None:
        self.set(values, merge=True)

    def delete(self) -> None:
        self.database.documents.pop(self.path, None)


class FakeQuery:
    def __init__(self, docs: list[FakeDocument]):
        self.docs = docs

    def where(self, field: str, op: str, value: object) -> "FakeQuery":
        if op == "==":
            return FakeQuery([d for d in self.docs if d.to_dict().get(field) == value])
        return self

    def stream(self) -> list[FakeDocument]:
        return self.docs

    def get(self, transaction=None) -> list[FakeDocument]:
        return self.docs


class FakeCollection:
    def __init__(self, database: "FakeFirestore", path: tuple[str, ...]):
        self.database = database
        self.path = path

    def document(self, document_id: str | None = None) -> FakeDocument:
        if document_id is None:
            document_id = f"generated-{len(self.database.documents)}"
        return FakeDocument(self.database, (*self.path, document_id))

    def stream(self) -> list[FakeDocument]:
        return [
            FakeDocument(self.database, path)
            for path in self.database.documents
            if len(path) == len(self.path) + 1 and path[:-1] == self.path
        ]

    def where(self, field: str, op: str, value: object) -> FakeQuery:
        return FakeQuery(self.stream()).where(field, op, value)

    def add(self, values: dict) -> tuple[FakeDocument, None]:
        reference = self.document(f"generated-{len(self.database.documents)}")
        reference.set(values)
        return reference, None


class FakeTransaction:
    def __init__(self, database: "FakeFirestore"):
        self.database = database

    def update(self, reference: FakeDocument, values: dict) -> None:
        self.database.documents[reference.path].update(values)

    def set(self, reference: FakeDocument, values: dict, merge: bool = False) -> None:
        current = self.database.documents.get(reference.path, {}) if merge else {}
        self.database.documents[reference.path] = {**current, **values}

    def delete(self, reference: FakeDocument) -> None:
        self.database.documents.pop(reference.path, None)


class FakeFirestore:
    def __init__(self, documents: dict[tuple[str, ...], dict]):
        self.documents = documents

    def collection(self, name: str) -> FakeCollection:
        return FakeCollection(self, (name,))

    def transaction(self) -> FakeTransaction:
        return FakeTransaction(self)


class CookInviteAcceptanceTests(unittest.TestCase):
    def setUp(self) -> None:
        self.phone_number = "+15551234567"
        self.phone_hash = hashlib.sha256(self.phone_number.encode()).hexdigest()
        self.invite_id = "invite-test"
        self.code = "4821"
        self.environment = patch.dict(os.environ, {"HOUSEHOLD_INVITE_CODE_SECRET": "test-secret-" * 4})
        self.environment.start()
        self.documents = {
            ("householdInvites", self.invite_id): {
                "status": "pending",
                "cookPhoneHash": self.phone_hash,
                "codeHash": auth_service._invite_code_digest(self.invite_id, self.code),
                "verificationAttempts": 0,
                "householdId": "household-test",
                "householdName": "Test Kitchen",
                "ownerUid": "owner-test",
                "ownerName": "Kitchen Owner",
                "cookName": "Test Cook",
            },
            ("households", "household-test"): {"ownerUid": "owner-test"},
            ("households", "household-test", "members", "owner-test"): {
                "role": "owner",
                "status": "active",
            },
        }
        self.database = FakeFirestore(self.documents)
        self.database_patch = patch.object(auth_service, "db", self.database)
        self.database_patch.start()
        self.transaction_patch = patch.object(
            auth_service.firestore,
            "transactional",
            new=lambda function: function,
        )
        self.transaction_patch.start()

    def tearDown(self) -> None:
        self.transaction_patch.stop()
        self.database_patch.stop()
        self.environment.stop()

    def test_correct_code_creates_cook_membership_and_consumes_invite(self) -> None:
        result = auth_service.accept_cook_invite(
            "cook-test",
            self.phone_number,
            self.invite_id,
            self.code,
        )

        self.assertEqual(result["status"], "active")
        self.assertEqual(
            self.documents[("households", "household-test", "members", "cook-test")]["role"],
            "cook",
        )
        self.assertEqual(
            self.documents[("users", "cook-test")]["activeHouseholdId"],
            "household-test",
        )
        self.assertNotIn(("householdInvites", self.invite_id), self.documents)

    def test_wrong_code_increments_attempts_and_locks_invite_at_limit(self) -> None:
        self.documents[("householdInvites", self.invite_id)]["verificationAttempts"] = (
            auth_service.MAX_INVITE_CODE_ATTEMPTS - 1
        )

        with self.assertRaises(HTTPException) as raised:
            auth_service.accept_cook_invite(
                "cook-test",
                self.phone_number,
                self.invite_id,
                "0000",
            )

        self.assertEqual(raised.exception.status_code, 429)
        invite = self.documents[("householdInvites", self.invite_id)]
        self.assertEqual(invite["verificationAttempts"], auth_service.MAX_INVITE_CODE_ATTEMPTS)
        self.assertEqual(invite["status"], "locked")

    def test_invite_cannot_be_accepted_from_another_phone(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            auth_service.accept_cook_invite(
                "other-cook",
                "+15557654321",
                self.invite_id,
                self.code,
            )

        self.assertEqual(raised.exception.status_code, 404)
        self.assertEqual(self.documents[("householdInvites", self.invite_id)]["verificationAttempts"], 0)


class VoiceHouseholdSwitchTests(unittest.TestCase):
    def test_owner_name_phrase_resolves_linked_household(self) -> None:
        documents = {
            ("households", "current-house", "members", "cook-test"): {
                "status": "active",
                "role": "cook",
            },
            ("users", "cook-test", "households", "target-house"): {
                "householdName": "Maple Kitchen",
                "ownerName": "Sharma",
            },
            ("households", "target-house"): {
                "householdName": "Maple Kitchen",
                "ownerName": "Sharma",
            },
            ("households", "target-house", "members", "cook-test"): {
                "status": "active",
                "role": "cook",
                "householdName": "Maple Kitchen",
            },
        }
        database = FakeFirestore(documents)
        context = SimpleNamespace(state={
            "household_id": "current-house",
            "user_uid": "cook-test",
            "user_role": "cook",
        })

        with patch.object(firestore_tools, "db", database):
            result = firestore_tools.switch_household("Sharma ji ke ghar", context)

        self.assertEqual(result["householdId"], "target-house")
        self.assertEqual(context.state["household_id"], "target-house")
        self.assertEqual(documents[("users", "cook-test")]["activeHouseholdId"], "target-house")

    def test_user_houses_include_only_real_households_with_an_active_owner(self) -> None:
        documents = {
            ("users", "cook-test"): {"activeHouseholdId": "valid-house"},
            ("users", "cook-test", "households", "valid-house"): {},
            ("users", "cook-test", "households", "orphan-house"): {},
            ("users", "cook-test", "households", "inactive-owner-house"): {},
            ("households", "valid-house"): {
                "ownerUid": "owner-test",
                "ownerName": "Asha",
                "householdName": "Asha's Kitchen",
            },
            ("households", "valid-house", "members", "cook-test"): {
                "role": "cook",
                "status": "active",
            },
            ("households", "valid-house", "members", "owner-test"): {
                "role": "owner",
                "status": "active",
            },
            ("households", "orphan-house"): {
                "ownerUid": "missing-owner",
                "householdName": "Unowned Kitchen",
            },
            ("households", "orphan-house", "members", "cook-test"): {
                "role": "cook",
                "status": "active",
            },
            ("households", "inactive-owner-house"): {
                "ownerUid": "inactive-owner",
                "householdName": "Inactive Kitchen",
            },
            ("households", "inactive-owner-house", "members", "cook-test"): {
                "role": "cook",
                "status": "active",
            },
            ("households", "inactive-owner-house", "members", "inactive-owner"): {
                "role": "owner",
                "status": "removed",
            },
        }

        with patch.object(auth_service, "db", FakeFirestore(documents)):
            memberships, active_id = auth_service.get_user_households("cook-test")

        self.assertEqual(active_id, "valid-house")
        self.assertEqual(len(memberships), 1)
        self.assertEqual(memberships[0]["householdName"], "Asha's Kitchen")
        self.assertEqual(memberships[0]["ownerName"], "Asha")


class AgentRoleBoundaryTests(unittest.TestCase):
    def test_cook_cannot_save_a_meal_plan(self) -> None:
        context = SimpleNamespace(state={
            "household_id": "household-test",
            "user_uid": "cook-test",
            "user_role": "cook",
        })

        with patch.object(
            firestore_tools,
            "_session_identity",
            return_value=("household-test", "cook-test", "cook"),
        ):
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.save_planned_meal("Lunch", "Dal", "12:00", context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_remove_planned_meal("Lunch", "today", True, context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.save_household_rule("No Onion", "Avoid onion", "HARD", "everyday", context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_delete_household_rule("No Onion", True, context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_respond_meal_proposal("approved", context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_respond_grocery_approval("approved", context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_invite_cook("Ramesh", "9876543210", context)
            with self.assertRaisesRegex(ValueError, "Only a household owner"):
                firestore_tools.owner_remove_cook(True, context)

    def test_owner_and_cook_agents_have_strictly_isolated_tools_and_instructions(self) -> None:
        from Agent.live_agent import live_cook_coordinator, live_owner_coordinator
        from Agent.text_agents import cook_kitchen_coordinator, owner_kitchen_coordinator

        owner_only_tools = {
            "save_planned_meal",
            "owner_remove_planned_meal",
            "save_household_rule",
            "owner_delete_household_rule",
            "owner_respond_meal_proposal",
            "owner_respond_grocery_approval",
            "owner_invite_cook",
            "owner_remove_cook",
            "get_expense_history",
            "get_household_settings_summary",
            "get_pending_owner_items",
        }
        cook_only_tools = {
            "propose_meal_to_owner",
            "list_cook_households",
            "get_all_houses_overview",
            "switch_household",
            "get_cook_meal_proposals",
            "get_cook_grocery_requests",
            "mark_meal_done",
            "create_grocery_approval",
        }
        for cook_agent in (cook_kitchen_coordinator, live_cook_coordinator):
            cook_tool_names = {t.__name__ for t in cook_agent.tools}
            self.assertTrue(cook_tool_names.isdisjoint(owner_only_tools))
            self.assertIn("ABSOLUTE PROHIBITION ON OWNER ACTIONS", cook_agent.instruction)

        for owner_agent in (owner_kitchen_coordinator, live_owner_coordinator):
            owner_tool_names = {t.__name__ for t in owner_agent.tools}
            self.assertTrue(owner_tool_names.isdisjoint(cook_only_tools))


class CookPhoneNormalizationTests(unittest.TestCase):
    def test_normalizes_ten_digit_indian_number(self) -> None:
        self.assertEqual(auth_service.normalize_cook_phone("9876543210"), "+919876543210")

    def test_keeps_existing_e164_numbers(self) -> None:
        self.assertEqual(auth_service.normalize_cook_phone("+919876543210"), "+919876543210")

    def test_rejects_invalid_phone_number(self) -> None:
        with self.assertRaises(HTTPException) as raised:
            auth_service.normalize_cook_phone("987654321")
        self.assertEqual(raised.exception.status_code, 422)


class GroceryPriceSafetyTests(unittest.TestCase):
    def test_unverified_agent_prices_are_not_saved_as_estimates(self) -> None:
        database = FakeFirestore({
            ("households", "household-test"): {"dailyCap": 500},
        })
        context = SimpleNamespace(state={})
        with (
            patch.object(firestore_tools, "db", database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "cook-test", "cook"),
            ),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda name: name),
        ):
            result = firestore_tools.create_grocery_approval(
                [{"name": "Milk", "quantity": "1 litre", "estimatedPrice": 55}],
                55,
                context,
            )

        saved = next(
            value
            for path, value in database.documents.items()
            if path[:3] == ("households", "household-test", "approvals")
        )
        self.assertIsNone(saved["items"][0]["estimatedPrice"])
        self.assertIsNone(saved["totalAmount"])
        self.assertIsNone(result["totalAmount"])


class HouseholdTimezoneTests(unittest.TestCase):
    def test_household_timezone_is_used_for_server_date_context(self) -> None:
        database = FakeFirestore({
            ("households", "household-test"): {"timezone": "Asia/Dubai"},
        })
        with patch.object(firestore_tools, "db", database):
            now = firestore_tools._household_now("household-test")

        self.assertEqual(now.tzinfo, ZoneInfo("Asia/Dubai"))

    def test_invalid_household_timezone_is_reported(self) -> None:
        database = FakeFirestore({
            ("households", "household-test"): {"timezone": "Not/A_Real_Zone"},
        })
        with patch.object(firestore_tools, "db", database):
            with self.assertRaisesRegex(ValueError, "Unknown household timezone"):
                firestore_tools._household_now("household-test")


class MealApprovalTests(unittest.TestCase):
    def setUp(self) -> None:
        self.documents = {
            ("households", "household-test"): {
                "ownerUid": "owner-test",
                "ownerName": "Asha",
            },
            ("households", "household-test", "members", "cook-test"): {
                "displayName": "Mina",
                "role": "cook",
            },
        }
        self.database = FakeFirestore(self.documents)
        self.fixed_now = datetime(2026, 12, 3, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        self.patches = (
            patch.object(meal_approvals, "db", self.database),
            patch.object(meal_approvals.firestore, "transactional", new=lambda function: function),
            patch.object(meal_approvals, "_household_now", return_value=self.fixed_now),
            patch.object(
                meal_approvals,
                "_get_todays_menu_for_household",
                return_value={"meals": []},
            ),
            patch.object(
                meal_approvals,
                "_session_identity",
                return_value=("household-test", "cook-test", "cook"),
            ),
            patch.object(
                meal_approvals,
                "get_household_rules_for_date",
                return_value={"rules": []},
            ),
            patch.object(meal_approvals, "normalize_item_name", side_effect=lambda dish: dish.strip()),
            patch.object(meal_approvals, "_find_confirmed_meal", return_value=None),
            patch.object(firestore_tools, "create_genai_client", return_value=None),
        )
        for active_patch in self.patches:
            active_patch.start()

    def tearDown(self) -> None:
        for active_patch in reversed(self.patches):
            active_patch.stop()

    def test_proposal_is_idempotent_for_same_cook_and_meal_slot(self) -> None:
        context = SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "cook-test",
                "user_role": "cook",
            }
        )

        first = meal_approvals.propose_meal_to_owner("Lunch", "Dal rice", "", context)
        second = meal_approvals.propose_meal_to_owner("Lunch", "Khichdi", "", context)

        approvals = [
            value
            for path, value in self.documents.items()
            if path[:3] == ("households", "household-test", "mealApprovals")
        ]
        notifications = [
            path
            for path in self.documents
            if path[:3] == ("households", "household-test", "notifications")
        ]
        self.assertTrue(first["ok"])
        self.assertTrue(second["ok"])
        self.assertEqual(len(approvals), 1)
        self.assertEqual(approvals[0]["proposedDish"], "Khichdi")
        self.assertEqual(len(notifications), 1)

    def test_proposal_does_not_replace_a_confirmed_meal(self) -> None:
        context = SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "cook-test",
                "user_role": "cook",
            }
        )
        with patch.object(
            meal_approvals,
            "_find_confirmed_meal",
            return_value={"dishName": "Pulao"},
        ):
            result = meal_approvals.propose_meal_to_owner("Lunch", "Dal rice", "", context)

        self.assertEqual(result["error"], "ALREADY_SET")
        self.assertEqual(result["confirmedDish"], "Pulao")
        self.assertFalse(any(path[:3] == ("households", "household-test", "mealApprovals") for path in self.documents))

    def test_proposal_is_blocked_by_an_active_hard_ingredient_rule(self) -> None:
        context = SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "cook-test",
                "user_role": "cook",
            }
        )
        with (
            patch.object(
                meal_approvals,
                "get_household_rules_for_date",
                return_value={
                    "rules": [{
                        "title": "No eggs Tuesday",
                        "condition": "Do not cook eggs on Tuesday",
                        "severity": "HARD",
                    }]
                },
            ),
            patch.object(
                meal_approvals,
                "find_hard_rule_violation",
                return_value="No eggs Tuesday: Do not cook eggs on Tuesday",
            ),
        ):
            result = meal_approvals.propose_meal_to_owner(
                "Lunch",
                "Egg Bhurji",
                "",
                context,
            )

        self.assertEqual(result["error"], "RULE_VIOLATION")
        self.assertIn("Do not cook eggs", result["violatedRule"])
        self.assertFalse(any(path[:3] == ("households", "household-test", "mealApprovals") for path in self.documents))
        self.assertFalse(any(path[:3] == ("households", "household-test", "notifications") for path in self.documents))

    def test_owner_approval_writes_confirmed_meal_atomically(self) -> None:
        context = SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "cook-test",
                "user_role": "cook",
            }
        )
        proposal = meal_approvals.propose_meal_to_owner("Lunch", "Dal rice", "", context)

        result = meal_approvals.resolve_meal_approval(
            "household-test",
            proposal["approvalId"],
            "approved",
            "owner-test",
        )

        approval = self.documents[
            ("households", "household-test", "mealApprovals", proposal["approvalId"])
        ]
        meal = self.documents[
            ("households", "household-test", "meals", f"meal-approval-{proposal['approvalId']}")
        ]
        self.assertEqual(result["status"], "approved")
        self.assertEqual(approval["resolvedByUid"], "owner-test")
        self.assertEqual(meal["dishName"], "Dal rice")
        self.assertEqual(meal["date"], "2026-12-03")

    def test_owner_approval_rechecks_current_hard_rules(self) -> None:
        context = SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "cook-test",
                "user_role": "cook",
            }
        )
        proposal = meal_approvals.propose_meal_to_owner("Lunch", "Egg Bhurji", "", context)
        with (
            patch.object(
                meal_approvals,
                "get_household_rules_for_date",
                return_value={
                    "rules": [{
                        "title": "No eggs",
                        "condition": "Avoid egg dishes",
                        "severity": "HARD",
                    }]
                },
            ),
            patch.object(
                meal_approvals,
                "find_hard_rule_violation",
                return_value="No eggs: Avoid egg dishes",
            ),
        ):
            with self.assertRaisesRegex(ValueError, "violates an active HARD rule"):
                meal_approvals.resolve_meal_approval(
                    "household-test",
                    proposal["approvalId"],
                    "approved",
                    "owner-test",
                )

        approval = self.documents[
            ("households", "household-test", "mealApprovals", proposal["approvalId"])
        ]
        self.assertEqual(approval["status"], "pending")
        self.assertFalse(any(path[:3] == ("households", "household-test", "meals") for path in self.documents))

    def test_snooze_requires_a_bounded_wait_duration(self) -> None:
        with self.assertRaisesRegex(ValueError, "between 1 and 120 minutes"):
            meal_approvals.resolve_meal_approval(
                "household-test",
                "approval-id",
                "snoozed",
                "owner-test",
                snooze_minutes=0,
            )


class PlannedMealRuleGuardTests(unittest.TestCase):
    def setUp(self) -> None:
        self.database = FakeFirestore({})
        self.fixed_now = datetime(2026, 12, 3, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))

    def _tool_context(self) -> SimpleNamespace:
        return SimpleNamespace(
            state={
                "household_id": "household-test",
                "user_uid": "owner-test",
                "user_role": "owner",
            }
        )

    def test_hard_rule_checker_fails_closed_when_model_is_unavailable(self) -> None:
        with patch.object(firestore_tools, "create_genai_client", return_value=None):
            with self.assertRaises(firestore_tools.RuleCheckUnavailable):
                firestore_tools.find_hard_rule_violation(
                    "Paneer curry",
                    [{
                        "title": "No eggs",
                        "condition": "Avoid egg dishes",
                        "severity": "HARD",
                    }],
                )

    def test_owner_meal_write_is_blocked_by_hard_ingredient_rule(self) -> None:
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=self.fixed_now),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda dish: dish),
            patch.object(
                firestore_tools,
                "get_household_rules_for_date",
                return_value={
                    "rules": [{
                        "title": "No eggs",
                        "condition": "Avoid egg dishes",
                        "severity": "HARD",
                    }]
                },
            ),
            patch.object(
                firestore_tools,
                "find_hard_rule_violation",
                return_value="No eggs: Avoid egg dishes",
            ),
        ):
            with self.assertRaisesRegex(ValueError, "RULE_VIOLATION"):
                firestore_tools.save_planned_meal(
                    "Lunch",
                    "Egg Bhurji",
                    "today",
                    self._tool_context(),
                )

        self.assertFalse(any(path[:3] == ("households", "household-test", "meals") for path in self.database.documents))

    def test_owner_meal_write_is_not_saved_when_hard_rules_cannot_be_checked(self) -> None:
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=self.fixed_now),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda dish: dish),
            patch.object(
                firestore_tools,
                "get_household_rules_for_date",
                return_value={
                    "rules": [{
                        "title": "No eggs",
                        "condition": "Avoid egg dishes",
                        "severity": "HARD",
                    }]
                },
            ),
            patch.object(
                firestore_tools,
                "find_hard_rule_violation",
                side_effect=firestore_tools.RuleCheckUnavailable("checker unavailable"),
            ),
        ):
            result = firestore_tools.save_planned_meal(
                "Lunch",
                "Paneer curry",
                "today",
                self._tool_context(),
            )

        self.assertEqual(result["error"], "RULE_CHECK_UNAVAILABLE")
        self.assertFalse(any(path[:3] == ("households", "household-test", "meals") for path in self.database.documents))

    def test_owner_edit_is_rule_checked_and_updates_the_existing_meal(self) -> None:
        self.database = FakeFirestore({
            ("households", "household-test", "meals", "meal-1"): {
                "dayOfWeek": "Thu",
                "mealType": "Lunch",
                "dishName": "Dal",
                "date": "2026-12-03",
            },
        })
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=self.fixed_now),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda dish: dish),
            patch.object(firestore_tools, "get_household_rules_for_date", return_value={"rules": []}),
            patch.object(firestore_tools, "find_hard_rule_violation", return_value=None),
        ):
            result = firestore_tools.save_planned_meal(
                "Lunch",
                "Paneer curry",
                "today",
                self._tool_context(),
                note="Use less oil",
                tag="Less Oil",
                meal_id="meal-1",
            )

        updated = self.database.documents[
            ("households", "household-test", "meals", "meal-1")
        ]
        self.assertEqual(result["status"], "updated")
        self.assertEqual(updated["dishName"], "Paneer curry")
        self.assertEqual(updated["tag"], "Less Oil")
        self.assertEqual(updated["note"], "Use less oil")

    def test_owner_meal_records_the_active_rules_it_checked(self) -> None:
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=self.fixed_now),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda dish: dish),
            patch.object(firestore_tools, "find_hard_rule_violation", return_value=None),
            patch.object(
                firestore_tools,
                "get_household_rules_for_date",
                return_value={
                    "rules": [
                        {"title": "No eggs", "condition": "Avoid egg dishes", "severity": "HARD"},
                        {"title": "Less oil", "condition": "Use less oil", "severity": "PREFERENCE"},
                    ]
                },
            ),
        ):
            result = firestore_tools.save_planned_meal(
                "Lunch",
                "Paneer curry",
                "today",
                self._tool_context(),
            )

        saved = next(
            value
            for path, value in self.database.documents.items()
            if path[:3] == ("households", "household-test", "meals")
        )
        self.assertEqual(result["status"], "saved")
        self.assertEqual(saved["targetTime"], "")
        self.assertEqual(saved["rulesChecked"], ["No eggs", "Less oil"])

    def test_save_planned_meal_requires_day_and_slot_prevents_duplicates_and_blocks_past_slots(self) -> None:
        night_now = datetime(2026, 12, 4, 23, 5, tzinfo=ZoneInfo("Asia/Kolkata"))
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=night_now),
            patch.object(firestore_tools, "normalize_item_name", side_effect=lambda dish: dish),
            patch.object(firestore_tools, "create_genai_client", return_value=None),
            patch.object(firestore_tools, "get_household_rules_for_date", return_value={"rules": []}),
        ):
            missing_day = firestore_tools.save_planned_meal("Dinner", "Dal", "", self._tool_context())
            self.assertEqual(missing_day["error"], "MISSING_DAY")

            missing_slot = firestore_tools.save_planned_meal("", "Dal", "tomorrow", self._tool_context())
            self.assertEqual(missing_slot["error"], "MISSING_MEAL_SLOT")

            first = firestore_tools.save_planned_meal("Lunch", "Paneer", "tomorrow", self._tool_context())
            self.assertEqual(first["status"], "saved")
            dup = firestore_tools.save_planned_meal("Lunch", "Paneer", "tomorrow", self._tool_context())
            self.assertEqual(dup["status"], "already_planned")
            conflict = firestore_tools.save_planned_meal("Lunch", "Rajma", "tomorrow", self._tool_context())
            self.assertEqual(conflict["error"], "SLOT_ALREADY_PLANNED")
            replaced = firestore_tools.save_planned_meal(
                "Lunch", "Rajma", "tomorrow", self._tool_context(), replace_existing=True
            )
            self.assertEqual(replaced["status"], "replaced")
            meal_docs = [
                v for path, v in self.database.documents.items()
                if path[:3] == ("households", "household-test", "meals")
            ]
            self.assertEqual(len(meal_docs), 1)
            self.assertEqual(meal_docs[0]["dishName"], "Rajma")

        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=night_now),
        ):
            past = firestore_tools.save_planned_meal("Lunch", "Dal", "today", self._tool_context())
            self.assertEqual(past["error"], "PAST_MEAL_SLOT")
            past_breakfast = firestore_tools.save_planned_meal("Breakfast", "Eggs", "today", self._tool_context())
            self.assertEqual(past_breakfast["error"], "PAST_MEAL_SLOT")

    def test_dinner_time_breakfast_request_returns_past_slot_not_slot_already_planned(self) -> None:
        dinner_now = datetime(2026, 12, 6, 19, 30, tzinfo=ZoneInfo("Asia/Kolkata"))
        self.database = FakeFirestore({
            ("households", "household-test", "meals", "existing-bf"): {
                "dayOfWeek": "Sun",
                "mealType": "Breakfast",
                "dishName": "Sandwich",
                "date": "2026-12-06",
            },
        })
        with (
            patch.object(firestore_tools, "db", self.database),
            patch.object(
                firestore_tools,
                "_session_identity",
                return_value=("household-test", "owner-test", "owner"),
            ),
            patch.object(firestore_tools, "_household_now", return_value=dinner_now),
        ):
            res = firestore_tools.save_planned_meal("Breakfast", "Eggs", "today", self._tool_context())
            self.assertEqual(res["error"], "PAST_MEAL_SLOT")
            self.assertIn("Breakfast has already passed", res["message"])

            missing_day_bf = firestore_tools.save_planned_meal("Breakfast", "Eggs", "", self._tool_context())
            self.assertEqual(missing_day_bf["error"], "MISSING_DAY")
            self.assertTrue(missing_day_bf["isSlotPastForToday"])
            self.assertIn("Breakfast has already passed", missing_day_bf["message"])

            missing_dish_dinner = firestore_tools.save_planned_meal("Dinner", "", "today", self._tool_context())
            self.assertEqual(missing_dish_dinner["error"], "MISSING_DISH")


class FirebaseTokenVerificationTests(unittest.TestCase):
    def test_firebase_admin_uses_firebase_project_not_vertex_project(self) -> None:
        with (
            patch.dict(os.environ, {
                "FIREBASE_PROJECT_ID": "firebase-project",
                "GOOGLE_CLOUD_PROJECT": "vertex-billing-project",
            }),
            patch.object(auth_service.firebase_admin, "get_app", side_effect=ValueError),
            patch.object(auth_service.firebase_admin, "initialize_app", return_value=object()) as initialize,
        ):
            auth_service._firebase_app()

        initialize.assert_called_once_with(options={"projectId": "firebase-project"})

    def test_permission_error_explains_identity_toolkit_and_adc_configuration(self) -> None:
        with (
            patch.object(auth_service, "_firebase_app", return_value=object()),
            patch.object(
                auth_service.auth,
                "verify_id_token",
                side_effect=auth_service.PermissionDeniedError("permission denied"),
            ),
        ):
            with self.assertRaises(HTTPException) as raised:
                auth_service.verify_id_token("test-token")

        self.assertEqual(raised.exception.status_code, 503)
        self.assertIn("Identity Toolkit API", raised.exception.detail)
        self.assertIn("FIREBASE_PROJECT_ID", raised.exception.detail)
        self.assertIn("ADC quota project", raised.exception.detail)


class CookMultiOwnerAndRealtimeTests(unittest.TestCase):
    def test_temporal_context_exposes_realtime_clock_without_hardcoded_slots(self) -> None:
        evening_now = datetime(2026, 12, 4, 19, 45, tzinfo=ZoneInfo("Asia/Kolkata"))
        ctx = firestore_tools._temporal_context(evening_now)

        self.assertEqual(ctx["current_time"], "7:45 PM")
        self.assertEqual(ctx["current_time_24h"], "19:45")
        self.assertEqual(ctx["passed_slots_today"], ["Breakfast", "Lunch"])
        self.assertEqual(ctx["upcoming_slots_today"], ["Dinner"])
        self.assertIn("Dinner", ctx["current_meal_period"])
        self.assertEqual(ctx["day"], "Fri")
        self.assertEqual(ctx["today_day"], "Friday")
        self.assertEqual(ctx["date"], "2026-12-04")
        self.assertEqual(ctx["timezone"], "Asia/Kolkata")

    def test_cook_all_houses_overview_returns_complete_per_owner_details(self) -> None:
        fixed_now = datetime(2026, 12, 4, 19, 30, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("users", "cook-1", "households", "house-a"): {},
            ("users", "cook-1", "households", "house-b"): {},
            ("households", "house-a"): {
                "ownerUid": "owner-a",
                "ownerName": "Rajesh Sharma",
                "householdName": "Maple Kitchen",
            },
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-a", "meals", "m1"): {
                "dayOfWeek": "Fri",
                "mealType": "Breakfast",
                "dishName": "Poha",
                "targetTime": "8:00 AM",
                "done": True,
                "date": "2026-12-04",
            },
            ("households", "house-a", "meals", "m2"): {
                "dayOfWeek": "Fri",
                "mealType": "Dinner",
                "dishName": "Dal Tadka",
                "targetTime": "8:30 PM",
                "done": False,
                "date": "2026-12-04",
            },
            ("households", "house-a", "rules", "r1"): {
                "title": "No onion",
                "condition": "Avoid onion in dinner",
                "severity": "HARD",
                "scheduleType": "everyday",
                "enabled": True,
            },
            ("households", "house-b"): {
                "ownerUid": "owner-b",
                "ownerName": "Priya Verma",
                "householdName": "Green Villa",
            },
            ("households", "house-b", "members", "owner-b"): {"role": "owner", "status": "active"},
            ("households", "house-b", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-b", "meals", "m3"): {
                "dayOfWeek": "Fri",
                "mealType": "Dinner",
                "dishName": "Paneer Bhurji",
                "targetTime": "8:30 PM",
                "done": False,
                "date": "2026-12-04",
            },
        }
        database = FakeFirestore(documents)
        context = SimpleNamespace(state={
            "household_id": "ALL",
            "user_uid": "cook-1",
            "user_role": "cook",
        })

        with (
            patch.object(firestore_tools, "db", database),
            patch.object(firestore_tools, "_household_now", return_value=fixed_now),
        ):
            overview = firestore_tools.get_todays_menu(context)

        self.assertEqual(overview["mode"], "all_houses")
        self.assertEqual(overview["houseCount"], 2)
        by_owner = {h["ownerName"]: h for h in overview["houses"]}
        self.assertEqual(by_owner["Rajesh Sharma"]["pending_meals"][0]["dishName"], "Dal Tadka")
        self.assertEqual(by_owner["Rajesh Sharma"]["completed_meals"][0]["dishName"], "Poha")
        self.assertEqual(by_owner["Rajesh Sharma"]["active_rules"][0]["title"], "No onion")
        self.assertEqual(by_owner["Priya Verma"]["pending_meals"][0]["dishName"], "Paneer Bhurji")

    def test_switch_household_supports_partial_owner_name_and_all_mode(self) -> None:
        documents = {
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("users", "cook-1", "households", "house-a"): {},
            ("users", "cook-1", "households", "house-b"): {},
            ("households", "house-a"): {"ownerName": "Rajesh Sharma", "householdName": "Maple Kitchen"},
            ("households", "house-b"): {"ownerName": "Priya Verma", "householdName": "Green Villa"},
            ("households", "house-b", "members", "cook-1"): {"role": "cook", "status": "active"},
        }
        database = FakeFirestore(documents)
        context = SimpleNamespace(state={
            "household_id": "house-a",
            "user_uid": "cook-1",
            "user_role": "cook",
        })

        with patch.object(firestore_tools, "db", database):
            switched = firestore_tools.switch_household("Verma", context)
            self.assertEqual(switched["householdId"], "house-b")
            self.assertEqual(switched["ownerName"], "Priya Verma")
            self.assertEqual(context.state["household_id"], "house-b")

            all_switched = firestore_tools.switch_household("all", context)
            self.assertEqual(all_switched["householdId"], "ALL")
            self.assertEqual(context.state["household_id"], "ALL")

    def test_stale_approved_meal_from_previous_week_is_excluded(self) -> None:
        fixed_now = datetime(2026, 12, 4, 18, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("households", "house-a"): {"householdName": "Maple", "ownerName": "Asha"},
            ("households", "house-a", "meals", "old-approval-meal"): {
                "dayOfWeek": "Fri",
                "mealType": "Dinner",
                "dishName": "Old Approved Khichdi",
                "date": "2026-11-27",
                "sourceApprovalId": "old-approval-1",
            },
            ("households", "house-a", "meals", "current-meal"): {
                "dayOfWeek": "Fri",
                "mealType": "Dinner",
                "dishName": "Fresh Dal",
                "date": "2026-12-04",
            },
        }
        with patch.object(firestore_tools, "db", FakeFirestore(documents)):
            menu = firestore_tools._get_todays_menu_for_household("house-a", fixed_now)

        dishes = [m["dishName"] for m in menu["meals"]]
        self.assertEqual(dishes, ["Fresh Dal"])

    def test_todays_menu_reports_explicit_completion_and_confirmed_cook_only(self) -> None:
        fixed_now = datetime(2026, 12, 3, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("households", "house-a"): {"cookName": "Unconfirmed profile name"},
            ("households", "house-a", "members", "pending-cook"): {
                "role": "cook",
                "status": "pending",
                "displayName": "Asha",
            },
            ("households", "house-a", "meals", "marked-meal"): {
                "dayOfWeek": "Thu",
                "mealType": "Breakfast",
                "dishName": "Sandwich",
                "done": True,
            },
            ("households", "house-a", "meals", "unmarked-meal"): {
                "dayOfWeek": "Thu",
                "mealType": "Lunch",
                "dishName": "Dal",
            },
        }
        with patch.object(firestore_tools, "db", FakeFirestore(documents)):
            menu = firestore_tools._get_todays_menu_for_household("house-a", fixed_now)

        self.assertFalse(menu["cook_confirmed"])
        self.assertEqual(menu["active_cooks"], [])
        self.assertEqual(menu["cookName"], "")
        meals = {meal["dishName"]: meal for meal in menu["meals"]}
        self.assertEqual(meals["Sandwich"]["completion_status"], "marked_complete")
        self.assertEqual(meals["Dal"]["completion_status"], "not_marked_complete")

        documents[("households", "house-a", "members", "active-cook")] = {
            "role": "cook",
            "status": "active",
            "displayName": "Mina",
        }
        with patch.object(firestore_tools, "db", FakeFirestore(documents)):
            confirmed_menu = firestore_tools._get_todays_menu_for_household("house-a", fixed_now)
        self.assertTrue(confirmed_menu["cook_confirmed"])
        self.assertEqual(confirmed_menu["active_cooks"], ["Mina"])
        self.assertEqual(confirmed_menu["cookName"], "Mina")

    def test_household_settings_does_not_treat_profile_cook_name_as_confirmation(self) -> None:
        documents = {
            ("households", "house-a"): {
                "cookName": "Stale profile name",
                "householdName": "Home",
            },
            ("households", "house-a", "members", "owner-a"): {
                "role": "owner",
                "status": "active",
            },
            ("households", "house-a", "members", "pending-cook"): {
                "role": "cook",
                "status": "pending",
                "displayName": "Asha",
            },
        }
        context = SimpleNamespace(
            state={"household_id": "house-a", "user_uid": "owner-a", "user_role": "owner"}
        )
        with patch.object(firestore_tools, "db", FakeFirestore(documents)):
            settings = firestore_tools.get_household_settings_summary(context)

        self.assertFalse(settings["cook_confirmed"])
        self.assertEqual(settings["cookName"], "")
        self.assertEqual(settings["activeCooks"], [])

    def test_saturday_meal_created_today_does_not_block_friday_proposal(self) -> None:
        documents = {
            ("households", "house-a", "meals", "sat-lunch"): {
                "dayOfWeek": "Sat",
                "mealType": "Lunch",
                "dishName": "Saturday Chole",
                "date": "2026-12-04",
            },
        }
        with patch.object(meal_approvals, "db", FakeFirestore(documents)):
            found = meal_approvals._find_confirmed_meal("house-a", "2026-12-04", "Fri", "Lunch")

        self.assertIsNone(found)

    def test_auth_service_preserves_all_mode_only_for_cook(self) -> None:
        documents = {
            ("users", "cook-1"): {"activeHouseholdId": "ALL"},
            ("users", "cook-1", "households", "house-a"): {},
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Asha", "householdName": "Asha Kitchen"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
        }
        with patch.object(auth_service, "db", FakeFirestore(documents)):
            memberships, active_id = auth_service.get_user_households("cook-1")
            self.assertEqual(len(memberships), 1)
            self.assertEqual(active_id, "ALL")

    def test_cook_requests_history_tracks_food_and_groceries_across_owners(self) -> None:
        import asyncio
        from backend import main as backend_main

        documents = {
            ("users", "cook-1", "households", "house-a"): {},
            ("users", "cook-1", "households", "house-b"): {},
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Rahul", "householdName": "Sharma Villa"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-a", "mealApprovals", "ma-1"): {
                "proposedByUid": "cook-1",
                "mealSlot": "Dinner",
                "planDate": "2026-12-04",
                "proposedDish": "Dal Khichdi",
                "status": "approved",
                "ownerName": "Rahul",
            },
            ("households", "house-b"): {"ownerUid": "owner-b", "ownerName": "Priya", "householdName": "Verma Home"},
            ("households", "house-b", "members", "owner-b"): {"role": "owner", "status": "active"},
            ("households", "house-b", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-b", "approvals", "gr-1"): {
                "items": [{"name": "Milk", "quantity": "2L", "estimatedPrice": None}],
                "totalAmount": 120,
                "status": "PENDING",
            },
        }
        database = FakeFirestore(documents)
        with (
            patch.object(auth_service, "db", database),
            patch.object(backend_main, "db", database),
        ):
            all_res = asyncio.run(backend_main.cook_requests_history("ALL", {"uid": "cook-1"}))
            self.assertEqual(all_res["houseCount"], 2)
            categories = {r["category"]: r for r in all_res["requests"]}
            self.assertEqual(categories["food"]["proposedDish"], "Dal Khichdi")
            self.assertEqual(categories["food"]["status"], "approved")
            self.assertEqual(categories["grocery"]["items"][0]["name"], "Milk")
            self.assertNotIn("totalAmount", categories["grocery"])

            only_a = asyncio.run(backend_main.cook_requests_history("house-a", {"uid": "cook-1"}))
            self.assertEqual(len(only_a["requests"]), 1)
            self.assertEqual(only_a["requests"][0]["category"], "food")

    def test_cook_mark_meal_done_by_dish_name_and_past_slot_proposal(self) -> None:
        night_now = datetime(2026, 12, 4, 23, 5, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Rahul", "householdName": "Sharma Villa"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-a", "meals", "m1"): {
                "dayOfWeek": "Fri",
                "mealType": "Dinner",
                "dishName": "Dal Tadka",
                "done": False,
                "date": "2026-12-04",
            },
        }
        database = FakeFirestore(documents)
        context = SimpleNamespace(state={
            "household_id": "house-a",
            "user_uid": "cook-1",
            "user_role": "cook",
        })
        with (
            patch.object(firestore_tools, "db", database),
            patch.object(firestore_tools, "_household_now", return_value=night_now),
            patch.object(firestore_tools, "create_genai_client", return_value=None),
        ):
            updated = firestore_tools.mark_meal_done("Dal Tadka", context, done=True)
            self.assertEqual(updated["status"], "updated")
            self.assertEqual(updated["dishes"], ["Dal Tadka"])
            self.assertTrue(database.documents[("households", "house-a", "meals", "m1")]["done"])

        with (
            patch.object(firestore_tools, "db", database),
            patch.object(meal_approvals, "db", database),
            patch.object(meal_approvals, "_household_now", return_value=night_now),
            patch.object(
                meal_approvals,
                "resolve_meal_slot_and_day",
                return_value={
                    "canonicalMealSlot": "Lunch",
                    "targetDateISO": "2026-12-04",
                    "targetDt": night_now,
                    "isSlotPastForToday": True,
                    "reason": "11:05 PM is past today's Lunch.",
                },
            ),
        ):
            res = meal_approvals.propose_meal_to_owner("Lunch", "Khichdi", "", context)
            self.assertEqual(res["error"], "PAST_MEAL_SLOT")

    def test_owner_expense_history_and_yesterday_menu_and_cook_grocery_status(self) -> None:
        now = datetime(2026, 12, 5, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        yesterday_ts = datetime(2026, 12, 4, 18, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        today_ts = datetime(2026, 12, 5, 9, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("households", "house-a"): {
                "ownerUid": "owner-a",
                "ownerName": "Rahul",
                "householdName": "Sharma Villa",
                "dailyCap": 500,
                "weeklyCap": 2000,
            },
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-a", "meals", "yest-lunch"): {
                "dayOfWeek": "Fri",
                "mealType": "Lunch",
                "dishName": "Rajma Chawal",
                "date": "2026-12-04",
            },
            ("households", "house-a", "approvals", "ord-1"): {
                "items": [{"name": "Milk", "quantity": "2L"}],
                "status": "PURCHASED",
                "totalAmount": 120,
                "purchasedStore": "blinkit",
                "purchasedAt": today_ts,
            },
            ("households", "house-a", "approvals", "ord-2"): {
                "items": [{"name": "Atta", "quantity": "5kg"}],
                "status": "APPROVED",
                "totalAmount": 300,
                "approvedAt": yesterday_ts,
            },
        }
        database = FakeFirestore(documents)
        owner_ctx = SimpleNamespace(state={"household_id": "house-a", "user_uid": "owner-a", "user_role": "owner"})
        cook_ctx = SimpleNamespace(state={"household_id": "house-a", "user_uid": "cook-1", "user_role": "cook"})

        with (
            patch.object(firestore_tools, "db", database),
            patch.object(firestore_tools, "_household_now", return_value=now),
            patch.object(firestore_tools, "create_genai_client", return_value=None),
        ):
            yest_menu = firestore_tools.get_menu_for_day("yesterday", owner_ctx)
            self.assertEqual(yest_menu["date"], "2026-12-04")
            self.assertEqual(yest_menu["meals"][0]["dishName"], "Rajma Chawal")

            expenses = firestore_tools.get_expense_history("month", owner_ctx)
            self.assertEqual(expenses["spentToday"], 120.0)
            self.assertEqual(expenses["spentThisMonth"], 420.0)
            self.assertEqual(expenses["spentLast7Days"], 420.0)
            self.assertEqual(expenses["purchasedCount"], 1)

            with self.assertRaises(ValueError):
                firestore_tools.get_expense_history("month", cook_ctx)

            cook_groceries = firestore_tools.get_cook_grocery_requests(cook_ctx)
            self.assertEqual(len(cook_groceries["grocery_requests"]), 2)
            self.assertNotIn("totalAmount", cook_groceries["grocery_requests"][0])

    def test_cook_requests_history_includes_owner_feedback_and_feedback_endpoint_notifies_cook(self) -> None:
        import asyncio
        from backend import main as backend_main

        documents = {
            ("users", "cook-1", "households", "house-a"): {},
            ("users", "cook-1", "households", "house-b"): {},
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Rahul", "householdName": "Sharma Villa"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-b"): {"ownerUid": "owner-b", "ownerName": "Priya", "householdName": "Verma Home"},
            ("households", "house-b", "members", "owner-b"): {"role": "owner", "status": "active"},
            ("households", "house-b", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-b", "feedbacks", "fb-b"): {
                "ownerName": "Priya",
                "rating": 4,
                "comment": "Good biryani today.",
            },
        }
        database = FakeFirestore(documents)
        membership = {"uid": "owner-a", "householdId": "house-a", "role": "owner"}
        req = backend_main.HouseholdFeedbackRequest(
            rating=5,
            comment="Dal was slightly salty, use less salt tomorrow.",
            extracted_preferences=[{"title": "Less salt", "condition": "Use less salt in dal"}],
        )
        with (
            patch.object(auth_service, "db", database),
            patch.object(backend_main, "db", database),
        ):
            saved = asyncio.run(backend_main.save_household_feedback("house-a", req, membership))
            self.assertTrue(saved["ok"])
            fb_id = saved["feedbackId"]
            self.assertEqual(
                database.documents[("households", "house-a", "feedbacks", fb_id)]["comment"],
                "Dal was slightly salty, use less salt tomorrow.",
            )
            cook_notifs = [
                doc for path, doc in database.documents.items()
                if len(path) == 4 and path[:3] == ("households", "house-a", "notifications")
            ]
            self.assertEqual(len(cook_notifs), 1)
            self.assertEqual(cook_notifs[0]["targetRole"], "cook")
            self.assertEqual(cook_notifs[0]["routeTab"], "requests")
            self.assertEqual(cook_notifs[0]["routeFilter"], "feedback")

            all_res = asyncio.run(backend_main.cook_requests_history("ALL", {"uid": "cook-1"}))
            feedback_items = [r for r in all_res["requests"] if r["category"] == "feedback"]
            self.assertEqual(len(feedback_items), 2)
            only_a = asyncio.run(backend_main.cook_requests_history("house-a", {"uid": "cook-1"}))
            self.assertEqual(len(only_a["requests"]), 1)
            self.assertEqual(only_a["requests"][0]["ownerName"], "Rahul")
            self.assertEqual(only_a["requests"][0]["rating"], 5)

    def test_clear_live_user_utterance_prevents_stale_language_lock(self) -> None:
        firestore_tools.record_live_user_utterance("cook-1", "Aaj kya banana hai?", "hi-IN")
        ctx = SimpleNamespace(state={"user_uid": "cook-1", "user_role": "cook"})
        locked = firestore_tools.build_tool_language_lock(tool_context=ctx, tool_response={"meals": []})
        self.assertIn("Aaj kya banana hai?", locked["_spoken_language_lock"])
        self.assertIn("NEVER default to Hindi", locked["_spoken_language_lock"])

        firestore_tools.clear_live_user_utterance("cook-1")
        cleared = firestore_tools.build_tool_language_lock(tool_context=ctx, tool_response={"meals": []})
        self.assertNotIn("Aaj kya banana hai?", cleared["_spoken_language_lock"])
        self.assertNotIn("hi-IN", cleared["_spoken_language_lock"])

    def test_language_lock_prefers_current_session_transcript_over_user_cache(self) -> None:
        firestore_tools.record_live_user_utterance("cook-1", "Aaj kya banana hai?", "hi-IN")
        ctx = SimpleNamespace(state={
            "user_uid": "cook-1",
            "user_role": "cook",
            "last_user_transcript": "Hello, what is planned for lunch?",
        })
        locked = firestore_tools.build_tool_language_lock(tool_context=ctx, tool_response={"meals": []})
        self.assertIn("Hello, what is planned for lunch?", locked["_spoken_language_lock"])
        self.assertNotIn("Aaj kya banana hai?", locked["_spoken_language_lock"])
        firestore_tools.clear_live_user_utterance("cook-1")

    def test_uncertain_romanized_language_is_not_labeled_english(self) -> None:
        from backend import main as backend_main

        with patch.object(backend_main, "ai_client", None):
            result = backend_main.detect_language_from_text("mala aaj kay banvaycha?")
        self.assertNotEqual(result["languageName"], "English")
        self.assertEqual(result["bcp47Locale"], "")

    def test_delete_household_notification_allows_cook_and_owner(self) -> None:
        import asyncio
        from backend import main as backend_main

        documents = {
            ("households", "house-a"): {"ownerUid": "owner-a"},
            ("households", "house-a", "notifications", "n-cook"): {
                "targetRole": "cook",
                "title": "Meal feedback",
                "message": "Less salt",
            },
            ("households", "house-a", "notifications", "n-owner"): {
                "targetRole": "owner",
                "title": "Grocery request",
                "message": "Milk",
            },
        }
        database = FakeFirestore(documents)
        cook_member = {"uid": "cook-1", "householdId": "house-a", "role": "cook"}
        owner_member = {"uid": "owner-a", "householdId": "house-a", "role": "owner"}
        with patch.object(backend_main, "db", database):
            res_cook = asyncio.run(backend_main.delete_household_notification("house-a", "n-cook", cook_member))
            self.assertEqual(res_cook["status"], "deleted")
            self.assertNotIn(("households", "house-a", "notifications", "n-cook"), database.documents)

            res_owner = asyncio.run(backend_main.delete_household_notification("house-a", "n-owner", owner_member))
            self.assertEqual(res_owner["status"], "deleted")
            self.assertNotIn(("households", "house-a", "notifications", "n-owner"), database.documents)

    def test_get_notifications_and_pending_items_for_cook_and_owner(self) -> None:
        fixed_now = datetime(2026, 12, 6, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        cook_phone = "+919876543210"
        cook_hash = hashlib.sha256(cook_phone.encode("utf-8")).hexdigest()
        documents = {
            ("users", "cook-1"): {"phoneNumber": cook_phone},
            ("users", "cook-1", "households", "house-a"): {},
            ("householdInvites", "inv-1"): {
                "cookPhoneHash": cook_hash,
                "householdId": "house-b",
                "householdName": "Green Villa",
                "ownerName": "Priya",
                "cookName": "Ramesh",
                "status": "pending",
            },
            ("householdInvites", "inv-locked"): {
                "householdId": "house-a",
                "cookName": "Asha",
                "status": "locked",
            },
            ("householdInvites", "inv-pending"): {
                "householdId": "house-a",
                "cookName": "Ramesh",
                "status": "pending",
            },
            ("householdInvites", "inv-declined"): {
                "householdId": "house-a",
                "cookName": "Asha",
                "status": "declined",
            },
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Rahul", "householdName": "Sharma Villa"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active"},
            ("households", "house-a", "notifications", "n1"): {
                "targetRole": "cook",
                "title": "Meal feedback (5★)",
                "message": "Loved the poha",
                "readBy": [],
            },
            ("households", "house-a", "notifications", "n2"): {
                "targetRole": "owner",
                "title": "New proposal",
                "message": "Cook proposed Dal",
                "readBy": [],
            },
            ("households", "house-a", "meals", "m1"): {
                "dayOfWeek": "Sun",
                "mealType": "Lunch",
                "dishName": "Rajma",
                "done": False,
                "date": "2026-12-06",
            },
            ("households", "house-a", "feedbacks", "fb1"): {
                "ownerName": "Rahul",
                "rating": 5,
                "comment": "Loved the poha",
            },
            ("households", "house-a", "mealApprovals", "ma1"): {
                "proposedByUid": "cook-1",
                "mealSlot": "Dinner",
                "planDate": "2026-12-06",
                "proposedDish": "Paneer",
                "status": "pending",
            },
            ("households", "house-a", "approvals", "gr1"): {
                "requestedByUid": "cook-1",
                "items": [{"name": "Milk", "quantity": "1L"}],
                "status": "PENDING",
            },
            ("households", "house-a", "approvals", "gr2"): {
                "requestedByUid": "cook-1",
                "items": [{"name": "Apples", "quantity": "2"}],
                "status": "APPROVED",
            },
        }
        database = FakeFirestore(documents)
        cook_ctx = SimpleNamespace(state={"household_id": "ALL", "user_uid": "cook-1", "user_role": "cook"})
        owner_ctx = SimpleNamespace(state={"household_id": "house-a", "user_uid": "owner-a", "user_role": "owner"})
        with (
            patch.object(firestore_tools, "db", database),
            patch.object(firestore_tools, "_household_now", return_value=fixed_now),
        ):
            cook_summary = firestore_tools.get_notifications_and_pending_items(cook_ctx)
            self.assertEqual(len(cook_summary["pending_invitations"]), 1)
            self.assertEqual(cook_summary["pending_invitations"][0]["ownerName"], "Priya")
            self.assertEqual(cook_summary["unread_notifications_count"], 1)
            self.assertEqual(cook_summary["unread_notifications"][0]["title"], "Meal feedback (5★)")
            self.assertEqual(cook_summary["pending_meals_today"][0]["dishName"], "Rajma")
            self.assertEqual(cook_summary["pending_meal_proposals"][0]["proposedDish"], "Paneer")
            self.assertEqual(len(cook_summary["pending_grocery_requests"]), 1)
            self.assertEqual(cook_summary["pending_grocery_requests"][0]["items"][0]["name"], "Milk")
            self.assertEqual(cook_summary["recent_owner_feedbacks"][0]["comment"], "Loved the poha")

            owner_summary = firestore_tools.get_notifications_and_pending_items(owner_ctx)
            self.assertEqual(len(owner_summary["pending_cook_invitations"]), 1)
            self.assertEqual(owner_summary["pending_cook_invitations"][0]["status"], "pending")
            self.assertEqual(owner_summary["unread_notifications_count"], 1)
            self.assertEqual(owner_summary["unread_notifications"][0]["title"], "New proposal")
            self.assertEqual(owner_summary["pending_meal_proposals"][0]["proposedDish"], "Paneer")
            self.assertEqual(owner_summary["pending_grocery_approvals"][0]["items"][0]["name"], "Milk")

    def test_critical_destructive_tools_require_confirmation_in_user_language(self) -> None:
        fixed_now = datetime(2026, 12, 6, 10, 0, tzinfo=ZoneInfo("Asia/Kolkata"))
        documents = {
            ("households", "house-a"): {"ownerUid": "owner-a", "ownerName": "Rahul", "householdName": "Sharma Villa"},
            ("households", "house-a", "members", "owner-a"): {"role": "owner", "status": "active"},
            ("households", "house-a", "members", "cook-1"): {"role": "cook", "status": "active", "displayName": "Ramesh"},
            ("households", "house-a", "rules", "r1"): {"title": "No Onion", "condition": "Avoid onion"},
            ("households", "house-a", "meals", "m1"): {"dayOfWeek": "Sun", "mealType": "Lunch", "dishName": "Dal"},
            ("households", "house-a", "approvals", "gr1"): {"items": [{"name": "Milk", "quantity": "1L"}], "status": "PENDING"},
        }
        database = FakeFirestore(documents)
        owner_ctx = SimpleNamespace(state={"household_id": "house-a", "user_uid": "owner-a", "user_role": "owner"})
        with (
            patch.object(firestore_tools, "db", database),
            patch.object(firestore_tools, "_household_now", return_value=fixed_now),
        ):
            r_cook = firestore_tools.owner_remove_cook(confirmed=False, tool_context=owner_ctx)
            self.assertTrue(r_cook["requires_confirmation"])
            self.assertIn("CURRENT LANGUAGE", r_cook["message"])

            r_rule = firestore_tools.owner_delete_household_rule("No Onion", confirmed=False, tool_context=owner_ctx)
            self.assertTrue(r_rule["requires_confirmation"])
            self.assertIn("CURRENT LANGUAGE", r_rule["message"])

            r_meal = firestore_tools.owner_remove_planned_meal("Lunch", "today", confirmed=False, tool_context=owner_ctx)
            self.assertTrue(r_meal["requires_confirmation"])
            self.assertIn("CURRENT LANGUAGE", r_meal["message"])

            r_groc = firestore_tools.owner_respond_grocery_approval("rejected", tool_context=owner_ctx, confirmed=False)
            self.assertTrue(r_groc["requires_confirmation"])
            self.assertIn("CURRENT LANGUAGE", r_groc["message"])


class OwnerMealPlanEndpointTests(unittest.TestCase):
    def test_meal_plan_endpoint_rejects_duplicate_slots_before_saving(self) -> None:
        import asyncio
        from backend import main as backend_main

        request = backend_main.OwnerMealPlanRequest(
            day="Mon",
            meals=[
                {"meal_type": "Lunch", "dish_name": "Dal"},
                {"meal_type": "Lunch", "dish_name": "Rajma"},
            ],
        )
        membership = {"uid": "owner-a", "householdId": "house-a", "role": "owner"}
        with patch.object(backend_main, "save_planned_meal") as save_meal:
            with self.assertRaises(HTTPException):
                asyncio.run(backend_main.owner_save_meal_plans(request, membership))
        save_meal.assert_not_called()

    def test_meal_plan_endpoint_notifies_only_after_backend_saved_meals(self) -> None:
        import asyncio
        from backend import main as backend_main

        database = FakeFirestore({})
        request = backend_main.OwnerMealPlanRequest(
            day="Mon",
            meals=[
                {
                    "meal_type": "Lunch",
                    "dish_name": "Paneer",
                    "tag": "High Protein",
                    "meal_id": "meal-1",
                },
                {"meal_type": "Dinner", "dish_name": "Egg Curry", "tag": "Regular"},
            ],
        )
        membership = {"uid": "owner-a", "householdId": "house-a", "role": "owner"}
        with (
            patch.object(backend_main, "db", database),
            patch.object(
                backend_main,
                "save_planned_meal",
                side_effect=[
                    {"ok": True, "status": "saved", "dish": "Paneer"},
                    {"ok": False, "error": "RULE_CHECK_UNAVAILABLE", "message": "Could not verify rules"},
                ],
            ) as save_meal,
        ):
            result = asyncio.run(backend_main.owner_save_meal_plans(request, membership))

        self.assertEqual(result["savedCount"], 1)
        self.assertEqual(len(result["results"]), 2)
        self.assertEqual(result["results"][1]["error"], "RULE_CHECK_UNAVAILABLE")
        save_meal.assert_any_call(
            "Lunch", "Paneer", "Mon", ANY, False, "", "High Protein", "meal-1"
        )
        notifications = [
            data for path, data in database.documents.items()
            if path[:3] == ("households", "house-a", "notifications")
        ]
        self.assertEqual(len(notifications), 1)
        self.assertEqual(notifications[0]["message"], "Lunch: Paneer")


if __name__ == "__main__":
    unittest.main()
