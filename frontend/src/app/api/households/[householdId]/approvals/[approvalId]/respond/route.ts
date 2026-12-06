import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";

export async function POST(
  request: Request,
  context: { params: Promise<{ householdId: string; approvalId: string }> },
) {
  const { householdId, approvalId } = await context.params;
  try {
    const authorization = request.headers.get("authorization");
    const headerHouseholdId = request.headers.get("x-household-id") || householdId;
    const response = await fetch(
      new URL(
        `/api/households/${encodeURIComponent(householdId)}/approvals/${encodeURIComponent(approvalId)}/respond`,
        ADK_BACKEND_URL,
      ),
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(authorization ? { Authorization: authorization } : {}),
          "X-Household-Id": headerHouseholdId,
        },
        body: await request.text(),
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
    console.error("Could not proxy meal approval response:", error);
    return NextResponse.json({ detail: "ADK backend unavailable" }, { status: 502 });
  }
}
