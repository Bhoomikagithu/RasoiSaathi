import asyncio
import hashlib
import hmac
import logging
import os
import re
import secrets
from typing import Any

import firebase_admin
from fastapi import Depends, Header, HTTPException
from firebase_admin import auth
from firebase_admin.exceptions import FirebaseError, PermissionDeniedError
from google.api_core.exceptions import GoogleAPICallError
from google.cloud import firestore

from Database.firestore_tools import db

logger = logging.getLogger(__name__)
INVITE_CODE_LENGTH = 4
MAX_INVITE_CODE_ATTEMPTS = 5
PHONE_PATTERN = re.compile(r"^\+[1-9]\d{7,14}$")


def _firebase_app() -> firebase_admin.App:
    try:
        return firebase_admin.get_app()
    except ValueError:
        project_id = os.getenv("FIREBASE_PROJECT_ID")
        if not project_id:
            raise HTTPException(
                status_code=503,
                detail="Firebase Authentication is not configured. Set FIREBASE_PROJECT_ID.",
            )
        options = {"projectId": project_id} if project_id else None
        return firebase_admin.initialize_app(options=options)


def verify_id_token(token: str) -> dict[str, Any]:
    app = _firebase_app()
    try:
        claims = auth.verify_id_token(
            token,
            check_revoked=True,
            clock_skew_seconds=60,
            app=app,
        )
    except auth.RevokedIdTokenError:
        try:
            claims = auth.verify_id_token(
                token,
                check_revoked=False,
                clock_skew_seconds=60,
                app=app,
            )
        except (auth.InvalidIdTokenError, auth.ExpiredIdTokenError, auth.UserDisabledError) as error:
            raise HTTPException(status_code=401, detail="Invalid or expired Firebase ID token") from error
    except (auth.InvalidIdTokenError, auth.ExpiredIdTokenError, auth.UserDisabledError) as error:
        raise HTTPException(status_code=401, detail="Invalid or expired Firebase ID token") from error
    except PermissionDeniedError as error:
        logger.exception("Firebase Identity Toolkit denied the token revocation check")
        raise HTTPException(
            status_code=503,
            detail=(
                "Firebase Authentication permission denied. Verify that Identity Toolkit API "
                "is enabled for FIREBASE_PROJECT_ID and the backend ADC quota project is configured."
            ),
        ) from error
    except FirebaseError as error:
        logger.exception("Firebase token verification is unavailable")
        raise HTTPException(status_code=503, detail="Firebase Authentication is unavailable") from error
    if not isinstance(claims.get("phone_number"), str) or not PHONE_PATTERN.fullmatch(claims["phone_number"]):
        raise HTTPException(status_code=403, detail="Sign in with a verified phone number")
    return claims


async def require_identity(authorization: str | None = Header(default=None)) -> dict[str, Any]:
    if not authorization or not authorization.startswith("Bearer "):
        raise HTTPException(status_code=401, detail="A Firebase ID token is required")
    token = authorization.removeprefix("Bearer ").strip()
    if not token:
        raise HTTPException(status_code=401, detail="A Firebase ID token is required")
    return await asyncio.to_thread(verify_id_token, token)


def get_membership(uid: str, household_id: str) -> dict[str, Any] | None:
    if not household_id:
        return None
    snapshot = (
        db.collection("households")
        .document(household_id)
        .collection("members")
        .document(uid)
        .get()
    )
    if not snapshot.exists:
        return None
    membership = snapshot.to_dict() or {}
    if membership.get("role") not in {"owner", "cook"} or membership.get("status") != "active":
        logger.error("User %s has an invalid membership for household %s", uid, household_id)
        raise HTTPException(status_code=403, detail="Household membership is invalid")
    return {**membership, "uid": uid, "householdId": household_id}


async def require_member(
    identity: dict[str, Any] = Depends(require_identity),
    household_header: str = Header(alias="X-Household-Id"),
) -> dict[str, Any]:
    try:
        membership = await asyncio.to_thread(get_membership, str(identity["uid"]), household_header)
    except GoogleAPICallError as error:
        logger.exception("Could not read Firebase household membership")
        raise HTTPException(status_code=503, detail="Household membership service is unavailable") from error
    if membership is None:
        raise HTTPException(status_code=403, detail="You are not a member of this household")
    return {**membership, "phone_number": str(identity.get("phone_number") or membership.get("phoneNumber") or "")}


def get_user_households(uid: str) -> tuple[list[dict[str, Any]], str | None]:
    user_ref = db.collection("users").document(uid)
    user_snapshot = user_ref.get()
    active_household_id = (user_snapshot.to_dict() or {}).get("activeHouseholdId") if user_snapshot.exists else None
    memberships = []
    for index_doc in user_ref.collection("households").stream():
        household_id = index_doc.id
        member_snapshot = (
            db.collection("households")
            .document(household_id)
            .collection("members")
            .document(uid)
            .get()
        )
        member = member_snapshot.to_dict() or {}
        if (
            not member_snapshot.exists
            or member.get("status") != "active"
            or member.get("role") not in {"owner", "cook"}
        ):
            continue
        household_snapshot = db.collection("households").document(household_id).get()
        if not household_snapshot.exists:
            continue
        household = household_snapshot.to_dict() or {}
        owner_uid = household.get("ownerUid")
        if not isinstance(owner_uid, str) or not owner_uid:
            continue
        owner_snapshot = (
            db.collection("households")
            .document(household_id)
            .collection("members")
            .document(owner_uid)
            .get()
        )
        owner_membership = owner_snapshot.to_dict() or {}
        if (
            not owner_snapshot.exists
            or owner_membership.get("status") != "active"
            or owner_membership.get("role") != "owner"
        ):
            continue
        memberships.append({
            "householdId": household_id,
            "householdName": household.get("householdName", member.get("householdName", "")),
            "ownerName": household.get("ownerName", member.get("ownerName", "")),
            "role": member["role"],
            "displayName": member.get("displayName", ""),
        })
    valid_ids = {membership["householdId"] for membership in memberships}
    has_cook_membership = any(membership["role"] == "cook" for membership in memberships)
    if active_household_id == "ALL" and has_cook_membership:
        return memberships, "ALL"
    if active_household_id not in valid_ids:
        active_household_id = memberships[0]["householdId"] if memberships else None
    return memberships, active_household_id


def get_user_profile(
    uid: str,
    memberships: list[dict[str, Any]],
    active_household_id: str | None,
) -> dict[str, Any]:
    user_snapshot = db.collection("users").document(uid).get()
    user_data = user_snapshot.to_dict() or {} if user_snapshot.exists else {}
    saved_role = user_data.get("role")
    role: str | None = saved_role if saved_role in {"owner", "cook"} else None
    if role is None:
        if active_household_id == "ALL":
            role = "cook"
        elif active_household_id:
            matched = next(
                (m for m in memberships if m.get("householdId") == active_household_id),
                None,
            )
            if matched and matched.get("role") in {"owner", "cook"}:
                role = str(matched["role"])
        if role is None and memberships:
            first_role = memberships[0].get("role")
            if first_role in {"owner", "cook"}:
                role = str(first_role)

    display_name = str(user_data.get("displayName") or "").strip()
    if not display_name and memberships:
        matched = next(
            (
                m
                for m in memberships
                if m.get("householdId") == active_household_id
                and (role is None or m.get("role") == role)
            ),
            next(
                (m for m in memberships if role is None or m.get("role") == role),
                memberships[0],
            ),
        )
        display_name = str(matched.get("displayName") or "").strip()

    return {
        "role": role,
        "displayName": display_name,
        "hasPassword": bool(user_data.get("hasPassword")),
    }


def _phone_to_auth_email(phone_number: str) -> str:
    digits = re.sub(r"\D", "", phone_number)
    return f"{digits}@phone.rasoisaathi.app"


def link_user_password(
    uid: str,
    phone_number: str,
    password: str,
    display_name: str | None = None,
) -> None:
    if len(password) < 6 or len(password) > 128:
        raise HTTPException(
            status_code=422,
            detail="Password must be between 6 and 128 characters",
        )
    update_kwargs: dict[str, Any] = {
        "email": _phone_to_auth_email(phone_number),
        "password": password,
        "email_verified": True,
    }
    if display_name and display_name.strip():
        update_kwargs["display_name"] = display_name.strip()[:80]
    try:
        auth.update_user(uid, app=_firebase_app(), **update_kwargs)
    except FirebaseError as error:
        logger.exception("Could not link password to Firebase user %s", uid)
        raise HTTPException(
            status_code=503,
            detail="Could not save password for this account",
        ) from error


def register_cook_profile(
    uid: str,
    phone_number: str,
    cook_name: str,
    password: str | None = None,
) -> dict[str, Any]:
    cook_name = cook_name.strip()
    if not cook_name or len(cook_name) > 80:
        raise HTTPException(
            status_code=422,
            detail="Cook name must be between 1 and 80 characters",
        )
    if password is not None:
        link_user_password(uid, phone_number, password, cook_name)
    user_ref = db.collection("users").document(uid)
    user_updates: dict[str, Any] = {
        "phoneNumber": phone_number,
        "role": "cook",
        "displayName": cook_name,
        "updatedAt": firestore.SERVER_TIMESTAMP,
    }
    if password is not None:
        user_updates["hasPassword"] = True
    user_ref.set(user_updates, merge=True)
    return {
        "uid": uid,
        "role": "cook",
        "displayName": cook_name,
        "hasPassword": bool(password),
    }


def update_user_password(
    uid: str,
    phone_number: str,
    password: str,
) -> dict[str, Any]:
    link_user_password(uid, phone_number, password)
    db.collection("users").document(uid).set(
        {
            "phoneNumber": phone_number,
            "hasPassword": True,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        },
        merge=True,
    )
    return {"status": "updated", "hasPassword": True}


def create_household(
    uid: str,
    phone_number: str,
    owner_name: str,
    household_name: str,
    password: str | None = None,
) -> dict[str, Any]:
    owner_name = owner_name.strip()
    household_name = household_name.strip()
    if not owner_name or len(owner_name) > 80:
        raise HTTPException(status_code=422, detail="Owner name must be between 1 and 80 characters")
    if not household_name or len(household_name) > 100:
        raise HTTPException(status_code=422, detail="Household name must be between 1 and 100 characters")
    if password is not None:
        link_user_password(uid, phone_number, password, owner_name)

    household_ref = db.collection("households").document()
    household_id = household_ref.id
    member_ref = household_ref.collection("members").document(uid)
    user_ref = db.collection("users").document(uid)
    user_membership_ref = user_ref.collection("households").document(household_id)
    transaction = db.transaction()

    @firestore.transactional
    def create(transaction: Any) -> None:
        transaction.set(
            household_ref,
            {
                "ownerUid": uid,
                "ownerName": owner_name,
                "householdName": household_name,
                "createdAt": firestore.SERVER_TIMESTAMP,
            },
        )
        member_data = {
            "uid": uid,
            "phoneNumber": phone_number,
            "displayName": owner_name,
            "role": "owner",
            "status": "active",
            "householdName": household_name,
            "ownerName": owner_name,
            "createdAt": firestore.SERVER_TIMESTAMP,
        }
        transaction.set(member_ref, member_data)
        transaction.set(user_membership_ref, member_data)
        user_payload: dict[str, Any] = {
            "phoneNumber": phone_number,
            "role": "owner",
            "displayName": owner_name,
            "activeHouseholdId": household_id,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }
        if password is not None:
            user_payload["hasPassword"] = True
        transaction.set(
            user_ref,
            user_payload,
            merge=True,
        )

    create(transaction)
    return {"householdId": household_id, "householdName": household_name, "role": "owner"}


def _invite_code_digest(invite_id: str, code: str) -> str:
    secret = os.getenv("HOUSEHOLD_INVITE_CODE_SECRET", "").strip()
    if len(secret) < 32:
        raise HTTPException(
            status_code=503,
            detail="Household invite verification is not configured",
        )
    message = f"{invite_id}:{code}".encode("ascii")
    return hmac.new(secret.encode("utf-8"), message, hashlib.sha256).hexdigest()


def normalize_cook_phone(phone: str) -> str:
    cook_phone = phone.strip()
    if re.fullmatch(r"\d{10}", cook_phone):
        cook_phone = f"+91{cook_phone}"
    if not PHONE_PATTERN.fullmatch(cook_phone):
        raise HTTPException(
            status_code=422,
            detail="Cook phone number must be a 10-digit Indian number or use international E.164 format",
        )
    return cook_phone


def create_cook_invite(
    uid: str,
    household_id: str,
    cook_phone: str,
    cook_name: str,
) -> dict[str, Any]:
    membership = get_membership(uid, household_id)
    if not membership or membership["role"] != "owner":
        raise HTTPException(status_code=403, detail="Only a household owner can invite a Cook")
    cook_phone = normalize_cook_phone(cook_phone)
    cook_name = cook_name.strip()
    if not cook_name or len(cook_name) > 80:
        raise HTTPException(status_code=422, detail="Cook name must be between 1 and 80 characters")

    cook_phone_hash = hashlib.sha256(cook_phone.encode("utf-8")).hexdigest()
    household = db.collection("households").document(household_id).get()
    household_data = household.to_dict() or {}
    if not household.exists or household_data.get("ownerUid") != uid:
        raise HTTPException(status_code=404, detail="Household was not found")
    if db.collection("households").document(household_id).collection("members").where(
        "cookPhoneHash", "==", cook_phone_hash
    ).limit(1).get():
        raise HTTPException(status_code=409, detail="This Cook is already linked to the household")

    invite_ref = db.collection("householdInvites").document()
    invite_code = f"{secrets.randbelow(9000) + 1000:04d}"
    code_hash = _invite_code_digest(invite_ref.id, invite_code)
    _delete_pending_invites(household_id, cook_phone_hash)
    invite_ref.set({
        "householdId": household_id,
        "householdName": household_data.get("householdName", ""),
        "ownerUid": uid,
        "ownerName": household_data.get("ownerName", ""),
        "cookPhoneHash": cook_phone_hash,
        "cookName": cook_name,
        "codeHash": code_hash,
        "verificationAttempts": 0,
        "status": "pending",
        "createdAt": firestore.SERVER_TIMESTAMP,
    })
    return {
        "inviteId": invite_ref.id,
        "verificationCode": invite_code,
    }


def list_cook_invites(phone_number: str) -> list[dict[str, Any]]:
    phone_hash = hashlib.sha256(phone_number.encode("utf-8")).hexdigest()
    invitations = []
    for invite in db.collection("householdInvites").where(
        "cookPhoneHash", "==", phone_hash
    ).stream():
        data = invite.to_dict() or {}
        if data.get("status") != "pending":
            continue
        invitations.append({
            "inviteId": invite.id,
            "householdName": data.get("householdName", ""),
            "ownerName": data.get("ownerName", ""),
            "cookName": data.get("cookName", ""),
        })
    return invitations


def list_owner_invites(uid: str, household_id: str) -> list[dict[str, Any]]:
    membership = get_membership(uid, household_id)
    if not membership or membership["role"] != "owner":
        raise HTTPException(status_code=403, detail="Only a household owner can view Cook invites")
    invitations = []
    for invite in db.collection("householdInvites").where(
        "householdId", "==", household_id
    ).stream():
        data = invite.to_dict() or {}
        if data.get("status") not in {"pending", "declined", "locked"}:
            continue
        invitations.append({
            "inviteId": invite.id,
            "cookName": data.get("cookName", ""),
            "ownerName": data.get("ownerName", ""),
            "status": data["status"],
            "verificationAttempts": data.get("verificationAttempts", 0),
        })
    return invitations


def accept_cook_invite(
    uid: str,
    phone_number: str,
    invite_id: str,
    code: str,
) -> dict[str, Any]:
    normalized_code = code.strip()
    if not re.fullmatch(rf"\d{{{INVITE_CODE_LENGTH}}}", normalized_code):
        raise HTTPException(status_code=400, detail="Enter the four-digit confirmation code")
    supplied_digest = _invite_code_digest(invite_id, normalized_code)
    invite_ref = db.collection("householdInvites").document(invite_id)
    transaction = db.transaction()

    @firestore.transactional
    def accept(transaction: Any) -> dict[str, Any]:
        invite = invite_ref.get(transaction=transaction)
        if not invite.exists:
            return {"error": "unavailable"}
        invite_data = invite.to_dict() or {}
        if (
            invite_data.get("status") != "pending"
            or invite_data.get("cookPhoneHash") != hashlib.sha256(phone_number.encode("utf-8")).hexdigest()
        ):
            return {"error": "unavailable"}

        attempts = int(invite_data.get("verificationAttempts", 0))
        if attempts >= MAX_INVITE_CODE_ATTEMPTS:
            return {"error": "locked"}
        if not hmac.compare_digest(str(invite_data.get("codeHash", "")), supplied_digest):
            attempts += 1
            transaction.update(invite_ref, {
                "verificationAttempts": attempts,
                "status": "locked" if attempts >= MAX_INVITE_CODE_ATTEMPTS else "pending",
            })
            return {"error": "locked" if attempts >= MAX_INVITE_CODE_ATTEMPTS else "invalid"}

        household_id = str(invite_data["householdId"])
        household_ref = db.collection("households").document(household_id)
        household_snapshot = household_ref.get(transaction=transaction)
        if (
            not household_snapshot.exists
            or (household_snapshot.to_dict() or {}).get("ownerUid") != invite_data.get("ownerUid")
        ):
            return {"error": "unavailable"}
        owner_ref = household_ref.collection("members").document(str(invite_data["ownerUid"]))
        owner_snapshot = owner_ref.get(transaction=transaction)
        owner_data = owner_snapshot.to_dict() or {}
        if (
            not owner_snapshot.exists
            or owner_data.get("status") != "active"
            or owner_data.get("role") != "owner"
        ):
            return {"error": "unavailable"}
        member_ref = household_ref.collection("members").document(uid)
        user_ref = db.collection("users").document(uid)
        user_membership_ref = user_ref.collection("households").document(household_id)
        member_snapshot = member_ref.get(transaction=transaction)
        if member_snapshot.exists:
            return {"error": "already_linked"}

        membership = {
            "uid": uid,
            "phoneNumber": phone_number,
            "cookPhoneHash": hashlib.sha256(phone_number.encode("utf-8")).hexdigest(),
            "displayName": invite_data.get("cookName", ""),
            "role": "cook",
            "status": "active",
            "householdId": household_id,
            "householdName": invite_data.get("householdName", ""),
            "ownerName": invite_data.get("ownerName", ""),
            "createdAt": firestore.SERVER_TIMESTAMP,
        }
        transaction.set(member_ref, membership)
        transaction.set(user_membership_ref, membership)
        transaction.set(
            user_ref,
            {
                "phoneNumber": phone_number,
                "role": "cook",
                "displayName": invite_data.get("cookName", ""),
                "activeHouseholdId": household_id,
            },
            merge=True,
        )
        transaction.delete(invite_ref)
        return {
            "status": "active",
            "householdId": household_id,
            "householdName": invite_data.get("householdName", ""),
            "role": "cook",
        }

    result = accept(transaction)
    errors = {
        "invalid": (400, "That confirmation code is incorrect. You have fewer attempts remaining."),
        "locked": (429, "Too many incorrect codes. Ask the Owner to cancel and resend the invite."),
        "unavailable": (404, "This invitation is no longer available for your phone number."),
        "already_linked": (409, "This account is already linked to this household."),
    }
    if error := result.get("error"):
        status_code, detail = errors[error]
        raise HTTPException(status_code=status_code, detail=detail)
    return result


def decline_cook_invite(phone_number: str, invite_id: str) -> None:
    invite_ref = db.collection("householdInvites").document(invite_id)
    transaction = db.transaction()

    @firestore.transactional
    def decline(transaction: Any) -> str | None:
        invite = invite_ref.get(transaction=transaction)
        if not invite.exists:
            return "unavailable"
        data = invite.to_dict() or {}
        if (
            data.get("status") != "pending"
            or data.get("cookPhoneHash") != hashlib.sha256(phone_number.encode("utf-8")).hexdigest()
        ):
            return "unavailable"
        transaction.update(invite_ref, {
            "status": "declined",
            "declinedAt": firestore.SERVER_TIMESTAMP,
        })
        return None

    if decline(transaction):
        raise HTTPException(status_code=404, detail="This invitation is no longer available.")


def cancel_cook_invite(uid: str, household_id: str, invite_id: str) -> None:
    membership = get_membership(uid, household_id)
    if not membership or membership["role"] != "owner":
        raise HTTPException(status_code=403, detail="Only a household owner can cancel a Cook invite")
    invite_ref = db.collection("householdInvites").document(invite_id)
    invite = invite_ref.get()
    data = invite.to_dict() or {}
    if (
        not invite.exists
        or data.get("householdId") != household_id
        or data.get("ownerUid") != uid
    ):
        raise HTTPException(status_code=404, detail="Cook invite was not found")
    invite_ref.delete()


def set_active_household(uid: str, household_id: str) -> dict[str, Any]:
    if household_id == "ALL":
        memberships, _ = get_user_households(uid)
        if not any(item["role"] == "cook" for item in memberships):
            raise HTTPException(status_code=403, detail="All-houses view is only available for Cooks")
        db.collection("users").document(uid).set(
            {"activeHouseholdId": "ALL", "updatedAt": firestore.SERVER_TIMESTAMP},
            merge=True,
        )
        return {
            "householdId": "ALL",
            "householdName": "All Houses",
            "role": "cook",
        }
    membership = get_membership(uid, household_id)
    if membership is None:
        raise HTTPException(status_code=403, detail="You are not a member of this household")
    db.collection("users").document(uid).set(
        {"activeHouseholdId": household_id, "updatedAt": firestore.SERVER_TIMESTAMP},
        merge=True,
    )
    return {
        "householdId": household_id,
        "householdName": membership.get("householdName", ""),
        "role": membership["role"],
    }


def remove_cook(uid: str, household_id: str, cook_uid: str) -> None:
    owner = get_membership(uid, household_id)
    if not owner or owner["role"] != "owner":
        raise HTTPException(status_code=403, detail="Only a household owner can remove a Cook")
    if cook_uid == uid:
        raise HTTPException(status_code=400, detail="Owners cannot remove themselves")

    household_ref = db.collection("households").document(household_id)
    cook_ref = household_ref.collection("members").document(cook_uid)
    user_ref = db.collection("users").document(cook_uid)
    user_membership_ref = user_ref.collection("households").document(household_id)
    transaction = db.transaction()

    @firestore.transactional
    def remove(transaction: Any) -> str:
        cook = cook_ref.get(transaction=transaction)
        user = user_ref.get(transaction=transaction)
        cook_data = cook.to_dict() or {}
        if not cook.exists or cook_data.get("role") != "cook":
            raise HTTPException(status_code=404, detail="Cook membership was not found")
        transaction.delete(cook_ref)
        transaction.delete(user_membership_ref)
        if user.exists and (user.to_dict() or {}).get("activeHouseholdId") == household_id:
            transaction.set(
                user_ref,
                {"activeHouseholdId": None, "updatedAt": firestore.SERVER_TIMESTAMP},
                merge=True,
            )
        return str(cook_data.get("cookPhoneHash", ""))

    phone_hash = remove(transaction)
    if phone_hash:
        _delete_pending_invites(household_id, phone_hash)


def _delete_pending_invites(household_id: str, cook_phone_hash: str) -> None:
    invites = db.collection("householdInvites").where("householdId", "==", household_id).stream()
    batch = db.batch()
    pending_deletes = 0
    for invite in invites:
        if (invite.to_dict() or {}).get("cookPhoneHash") != cook_phone_hash:
            continue
        batch.delete(invite.reference)
        pending_deletes += 1
        if pending_deletes == 450:
            batch.commit()
            batch = db.batch()
            pending_deletes = 0
    if pending_deletes:
        batch.commit()


def _delete_collection_docs(collection_ref: Any) -> None:
    batch = db.batch()
    count = 0
    for snap in collection_ref.stream():
        batch.delete(snap.reference)
        count += 1
        if count == 400:
            batch.commit()
            batch = db.batch()
            count = 0
    if count:
        batch.commit()


def delete_user_account(uid: str, phone_number: str) -> None:
    user_ref = db.collection("users").document(uid)
    user_households = list(user_ref.collection("households").stream())

    for index_doc in user_households:
        household_id = index_doc.id
        household_ref = db.collection("households").document(household_id)
        household_snap = household_ref.get()
        household_data = household_snap.to_dict() or {} if household_snap.exists else {}

        if household_snap.exists and household_data.get("ownerUid") == uid:
            for member_snap in household_ref.collection("members").stream():
                member_uid = member_snap.id
                member_user_ref = db.collection("users").document(member_uid)
                member_user_ref.collection("households").document(household_id).delete()
                if member_uid != uid:
                    member_user_snap = member_user_ref.get()
                    if (
                        member_user_snap.exists
                        and (member_user_snap.to_dict() or {}).get("activeHouseholdId") == household_id
                    ):
                        member_user_ref.set(
                            {"activeHouseholdId": None, "updatedAt": firestore.SERVER_TIMESTAMP},
                            merge=True,
                        )
            for sub_name in (
                "members",
                "meals",
                "rules",
                "approvals",
                "mealApprovals",
                "notifications",
                "feedbacks",
                "liveCall",
            ):
                _delete_collection_docs(household_ref.collection(sub_name))
            for inv in db.collection("householdInvites").where("householdId", "==", household_id).stream():
                inv.reference.delete()
            household_ref.delete()
        else:
            household_ref.collection("members").document(uid).delete()
        index_doc.reference.delete()

    if phone_number:
        phone_hash = hashlib.sha256(phone_number.encode("utf-8")).hexdigest()
        for inv in db.collection("householdInvites").where("cookPhoneHash", "==", phone_hash).stream():
            inv.reference.delete()
    for inv in db.collection("householdInvites").where("ownerUid", "==", uid).stream():
        inv.reference.delete()

    user_ref.delete()

    try:
        auth.delete_user(uid, app=_firebase_app())
    except auth.UserNotFoundError:
        pass
    except FirebaseError as error:
        logger.exception("Could not delete Firebase Auth user %s", uid)
        raise HTTPException(
            status_code=503,
            detail="Account data was removed, but Firebase Authentication could not complete deletion",
        ) from error
