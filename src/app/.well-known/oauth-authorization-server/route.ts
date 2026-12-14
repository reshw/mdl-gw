import { NextRequest } from "next/server";
import { authServerMetadata, corsJson, CORS_HEADERS, originOf } from "@/lib/oauth";

// RFC 8414 인가 서버 메타데이터.
export async function GET(req: NextRequest) {
  return corsJson(authServerMetadata(originOf(req)));
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
