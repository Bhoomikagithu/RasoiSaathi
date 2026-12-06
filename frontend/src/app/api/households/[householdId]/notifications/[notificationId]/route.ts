import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";

export async function DELETE(
  request: Request,
  context: { params: Promise<{ householdId: string; notificationId: string }> },
) {
  const { householdId, notificationId } = await context.params;
  try {
    const authorization = request.headers.get("authorization");
    const headerHouseholdId = request.headers.get("x-household-id") || householdId;
    const response = await fetch(
      new URL(
        `/api/households/${encodeURIComponent(householdId)}/notifications/${encodeURIComponent(notificationId)}`,
        ADK_BACKEND_URL,
      ),
      {
        method: "DELETE",
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          "X-Household-Id": headerHouseholdId,
        },
        cache: "no-store",
      },
    );
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "application/json",
      },
    });
  } catch (error) {
    console.error("Could not delete household notification:", error);
    return NextResponse.json({ detail: "ADK backend unavailable" }, { status: 502 });
  }
}
