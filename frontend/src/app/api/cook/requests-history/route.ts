import { NextResponse } from "next/server";

const ADK_URL =
  process.env.ADK_BACKEND_URL ||
  "http://127.0.0.1:8000";

export async function GET(req: Request) {
  const auth = req.headers.get("authorization");
  if (!auth) {
    return NextResponse.json({ detail: "Authorization header is required" }, { status: 401 });
  }
  const reqUrl = new URL(req.url);
  const householdId = reqUrl.searchParams.get("household_id") || "ALL";

  try {
    const response = await fetch(
      `${ADK_URL}/api/cook/requests-history?household_id=${encodeURIComponent(householdId)}`,
      {
        headers: { Authorization: auth },
        cache: "no-store",
      },
    );
    const data = await response.json().catch(() => ({ detail: "Invalid backend response" }));
    return NextResponse.json(data, { status: response.status });
  } catch (error) {
    console.error("Failed to fetch cook request history:", error);
    return NextResponse.json({ detail: "ADK backend is unreachable" }, { status: 502 });
  }
}
