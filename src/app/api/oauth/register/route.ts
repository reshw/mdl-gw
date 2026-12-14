import { NextRequest } from "next/server";
import { corsJson, CORS_HEADERS, isAllowedRedirectUri, oauthError, registerClient } from "@/lib/oauth";

// RFC 7591 동적 클라이언트 등록. Claude는 커넥터를 처음 연결할 때 여기서 client_id를 받는다.
// 공개 클라이언트만 받는다(비밀값 없음) — 보안은 PKCE와 사용자 동의 화면이 맡는다.
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return oauthError("invalid_client_metadata", "JSON 본문이 필요합니다.");

  const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter((u: unknown) => typeof u === "string") : [];
  if (uris.length === 0 || uris.length > 10) return oauthError("invalid_redirect_uri", "redirect_uris가 1~10개 필요합니다.");
  const bad = uris.find((u: string) => !isAllowedRedirectUri(u));
  if (bad) return oauthError("invalid_redirect_uri", `허용되지 않는 redirect_uri: ${bad} (https 또는 localhost만)`);

  const method = body.token_endpoint_auth_method ?? "none";
  if (method !== "none") return oauthError("invalid_client_metadata", "공개 클라이언트(token_endpoint_auth_method=none)만 지원합니다.");

  const name = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : "MCP 클라이언트";
  const client = await registerClient(name, uris);

  return corsJson(
    {
      client_id: client.clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    },
    201
  );
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
