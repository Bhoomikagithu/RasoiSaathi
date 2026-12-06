import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";

interface Membership {
  householdId: string;
  role: "owner" | "cook";
}

export async function requireBackendMembership(request: Request, role?: Membership["role"]) {
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return {
      response: NextResponse.json({ error: "Authentication is required" }, { status: 401 }),
    };
  }
  const householdId = request.headers.get("x-household-id");
  if (!householdId) {
    return {
      response: NextResponse.json({ error: "Select a household first" }, { status: 400 }),
    };
  }

  try {
    const response = await fetch(new URL("/api/auth/me", ADK_BACKEND_URL), {
      headers: { Authorization: authorization },
      cache: "no-store",
    });
    if (!response.ok) {
      return {
        response: NextResponse.json(
          { error: response.status === 401 ? "Sign in again" : "Could not verify household access" },
          { status: response.status === 401 ? 401 : response.status === 403 ? 403 : 503 },
        ),
      };
    }

    const data = await response.json();
    const memberships = Array.isArray(data.memberships) ? data.memberships as Membership[] : [];
    const membership = memberships.find((item) => item.householdId === householdId) ?? null;
    if (!membership) {
      return { response: NextResponse.json({ error: "Join a household first" }, { status: 403 }) };
    }
    if (role && membership.role !== role) {
      return { response: NextResponse.json({ error: "This action is not available for your role" }, { status: 403 }) };
    }
    return { membership };
  } catch (error) {
    console.error("Could not verify the authenticated backend user:", error);
    return {
      response: NextResponse.json({ error: "Authentication backend unavailable" }, { status: 503 }),
    };
  }
}
