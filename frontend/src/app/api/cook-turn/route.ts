import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";

export async function POST(request: Request) {
  try {
    const authorization = request.headers.get("authorization");
    const householdId = request.headers.get("x-household-id");
    const response = await fetch(new URL("/api/cook-turn", ADK_BACKEND_URL), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(authorization ? { Authorization: authorization } : {}),
        ...(householdId ? { "X-Household-Id": householdId } : {}),
      },
      body: await request.text(),
      cache: "no-store",
    });
    const body = await response.arrayBuffer();
    return new Response(body, {
      status: response.status,
      headers: {
        "Content-Type": response.headers.get("Content-Type") || "application/json",
      },
    });
  } catch (error) {
    console.error("Could not reach the ADK backend:", error);
    return NextResponse.json({ error: "ADK backend unavailable" }, { status: 502 });
  }
}
