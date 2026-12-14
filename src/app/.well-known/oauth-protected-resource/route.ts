import { NextRequest } from "next/server";
import { corsJson, CORS_HEADERS, originOf, resourceMetadata } from "@/lib/oauth";

// RFC 9728 보호 리소스 메타데이터 — MCP 클라이언트가 401을 받은 뒤 여기서 인가 서버 위치를 찾는다.
export async function GET(req: NextRequest) {
  return corsJson(resourceMetadata(originOf(req)));
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
