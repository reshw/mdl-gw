import { NextRequest } from "next/server";
import { corsJson, CORS_HEADERS, createGrant, getClient, oauthError, redeemCode, refreshGrant } from "@/lib/oauth";

// 토큰 엔드포인트: authorization_code(PKCE) → 새 연결, refresh_token → 회전.
async function readParams(req: NextRequest): Promise<Record<string, string>> {
  const type = req.headers.get("content-type") ?? "";
  if (type.includes("application/json")) {
    const j = await req.json().catch(() => ({}));
    return Object.fromEntries(Object.entries(j).filter(([, v]) => typeof v === "string")) as Record<string, string>;
  }
  const form = new URLSearchParams(await req.text());
  return Object.fromEntries(form.entries());
}

export async function POST(req: NextRequest) {
  const p = await readParams(req);
  const clientId = p.client_id ?? "";
  const client = await getClient(clientId);
  if (!client) return oauthError("invalid_client", "등록되지 않은 client_id입니다.", 401);

  if (p.grant_type === "authorization_code") {
    const r = await redeemCode(p.code ?? "", clientId, p.redirect_uri ?? "", p.code_verifier ?? "");
    if ("error" in r) return oauthError("invalid_grant", r.error);
    return corsJson(await createGrant(r.email, client, r.scope, r.resource));
  }

  if (p.grant_type === "refresh_token") {
    const r = await refreshGrant(p.refresh_token ?? "", clientId);
    if ("error" in r) return oauthError("invalid_grant", r.error);
    return corsJson(r);
  }

  return oauthError("unsupported_grant_type", "authorization_code 또는 refresh_token만 지원합니다.");
}

export async function OPTIONS() {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
}
