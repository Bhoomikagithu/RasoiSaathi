import { NextResponse } from "next/server";

const ADK_BACKEND_URL = process.env.ADK_BACKEND_URL || "http://127.0.0.1:8000";
const AUTH_ACTIONS: Record<string, { method: "GET" | "POST"; path: string }> = {
  me: { method: "GET", path: "/api/auth/me" },
  "invite-list": { method: "GET", path: "/api/auth/invites" },
  households: { method: "POST", path: "/api/auth/households" },
  "cook-profile": { method: "POST", path: "/api/auth/cook-profile" },
  password: { method: "POST", path: "/api/auth/password" },
  "delete-account": { method: "POST", path: "/api/auth/delete-account" },
  invites: { method: "POST", path: "/api/auth/invites" },
  "invite-accept": { method: "POST", path: "/api/auth/invites/accept" },
  "invite-decline": { method: "POST", path: "/api/auth/invites/decline" },
  "invite-cancel": { method: "POST", path: "/api/auth/invites/cancel" },
  "active-household": { method: "POST", path: "/api/auth/active-household" },
};

type RouteContext = { params: Promise<{ action: string }> };

async function forwardAuthRequest(request: Request, context: RouteContext, method: "GET" | "POST") {
  const { action } = await context.params;
  const endpoint = AUTH_ACTIONS[action];
  if (!endpoint || endpoint.method !== method) {
    return NextResponse.json({ detail: "Not found" }, { status: 404 });
  }
  const authorization = request.headers.get("authorization");
  if (!authorization?.startsWith("Bearer ")) {
    return NextResponse.json({ detail: "Authentication is required" }, { status: 401 });
  }

  try {
    const response = await fetch(new URL(endpoint.path, ADK_BACKEND_URL), {
      method,
      headers: {
        Authorization: authorization,
        ...(request.headers.get("x-household-id")
          ? { "X-Household-Id": request.headers.get("x-household-id")! }
          : {}),
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
      },
      ...(method === "POST" ? { body: await request.text() } : {}),
      cache: "no-store",
    });
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: { "Content-Type": response.headers.get("Content-Type") || "application/json" },
    });
  } catch (error) {
    console.error("Could not reach the authentication backend:", error);
    return NextResponse.json({ detail: "Authentication backend unavailable" }, { status: 502 });
  }
}

export async function GET(request: Request, context: RouteContext) {
  return forwardAuthRequest(request, context, "GET");
}

export async function POST(request: Request, context: RouteContext) {
  return forwardAuthRequest(request, context, "POST");
}
