import { NextRequest } from "next/server";
import { CORS_HEADERS, revokeByToken } from "@/lib/oauth";

// RFC 7009 토큰 폐기. 클라이언트가 연결을 끊을 때 부른다. 결과와 무관하게 200.
export async function POST(req: NextRequest) {
  const type = req.headers.get("content-type") ?? "";
  const token = type.includes("application/json")
    ? ((await req.json().catch(() => ({}))).token ?? "")
    : (new URLSearchParams(await req.text()).get("token") ?? "");
  if (typeof token === "string" && token) await revokeByToken(token);
  return new Response(null, { status: 200, headers: CORS_HEADERS });
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
