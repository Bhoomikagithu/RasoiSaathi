import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";
type RouteContext = { params: Promise<{ householdId: string; cookUid: string }> };

export async function DELETE(request: Request, context: RouteContext) {
  const authorization = request.headers.get("authorization");
  const householdId = request.headers.get("x-household-id");
  if (!authorization?.startsWith("Bearer ")) {
    return NextResponse.json({ detail: "Authentication is required" }, { status: 401 });
  }
  if (!householdId) {
    return NextResponse.json({ detail: "Select a household first" }, { status: 400 });
  }

  const params = await context.params;
  if (params.householdId !== householdId) {
    return NextResponse.json({ detail: "Household selection does not match the request" }, { status: 403 });
  }

  try {
    const response = await fetch(
      new URL(
        `/api/auth/households/${encodeURIComponent(params.householdId)}/members/${encodeURIComponent(params.cookUid)}`,
        ADK_BACKEND_URL,
      ),
      {
        method: "DELETE",
        headers: { Authorization: authorization, "X-Household-Id": householdId },
        cache: "no-store",
      },
    );
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: { "Content-Type": response.headers.get("Content-Type") || "application/json" },
    });
  } catch (error) {
    console.error("Could not reach the authentication backend:", error);
    return NextResponse.json({ detail: "Authentication backend unavailable" }, { status: 502 });
  }
}
