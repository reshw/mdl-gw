import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase-admin";
import { sha256 } from "@/lib/hash";

// Claude 커넥터용 OAuth 2.1 인가 서버 (MCP Authorization 스펙).
// - 공개 클라이언트 + PKCE(S256) 필수, 동적 클라이언트 등록(RFC 7591)
// - 사용자 인증은 기존 Firebase 로그인을 그대로 쓴다: 동의 화면이 Firebase ID 토큰을 들고 코드를 받아 간다.
// - 액세스·리프레시 토큰은 불투명 문자열이고 서버에는 SHA-256 해시만 저장한다.
// - 연결 1건 = oauthGrants 문서 1개. 설정 화면에서 폐기하면 그 연결의 토큰이 전부 끊긴다.
// 이 컬렉션들은 Firestore 보안 규칙에 열려 있지 않다(Admin SDK 전용).

export const SCOPE = "mail";
/** 받은편지함 읽기·검색·답장. 동의 화면에서 사용자가 따로 체크해야 붙는다. */
export const READ_SCOPE = "mail.read";
export const ACCESS_TTL_SEC = 60 * 60; // 1시간
export const REFRESH_TTL_SEC = 90 * 24 * 60 * 60; // 90일(갱신할 때마다 다시 90일)
const CODE_TTL_SEC = 5 * 60;

export const ACCESS_PREFIX = "mat_";
const REFRESH_PREFIX = "mrt_";

// ── 공통 ────────────────────────────────────────────────────

export function originOf(req: NextRequest): string {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  return `${proto}://${host}`;
}

export const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, MCP-Protocol-Version",
};

export function corsJson(body: unknown, status = 200, extra: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { ...CORS_HEADERS, "Cache-Control": "no-store", ...extra } });
}

export function oauthError(error: string, description: string, status = 400) {
  return corsJson({ error, error_description: description }, status);
}

function randomString(prefix = "", bytes = 32): string {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return prefix + btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(digest))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// ── 메타데이터 ──────────────────────────────────────────────

export function resourceMetadata(origin: string) {
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [SCOPE, READ_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Mailer",
  };
}

export function authServerMetadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    revocation_endpoint: `${origin}/api/oauth/revoke`,
    scopes_supported: [SCOPE, READ_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    revocation_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
  };
}

// ── 클라이언트 등록 ─────────────────────────────────────────

export function isAllowedRedirectUri(uri: string): boolean {
  let u: URL;
  try { u = new URL(uri); } catch { return false; }
  if (u.hash) return false;
  if (u.protocol === "https:") return true;
  // 네이티브/CLI 클라이언트(Claude Code 등)는 로컬 루프백으로 콜백을 받는다.
  return u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
}

export interface OAuthClient { clientId: string; clientName: string; redirectUris: string[] }

export async function registerClient(clientName: string, redirectUris: string[]): Promise<OAuthClient> {
  const clientId = randomString("mcl_", 16);
  await adminDb.collection("oauthClients").doc(clientId).set({
    clientName,
    redirectUris,
    createdAt: new Date().toISOString(),
  });
  return { clientId, clientName, redirectUris };
}

export async function getClient(clientId: string): Promise<OAuthClient | null> {
  if (!clientId || clientId.length > 100 || clientId.includes("/")) return null;
  const snap = await adminDb.collection("oauthClients").doc(clientId).get();
  if (!snap.exists) return null;
  const v = snap.data()!;
  return { clientId, clientName: v.clientName ?? "", redirectUris: v.redirectUris ?? [] };
}

// 루프백 주소는 포트가 실행마다 바뀌므로(RFC 8252 §7.3) 포트를 빼고 비교한다.
export function redirectMatches(registered: string[], uri: string): boolean {
  if (registered.includes(uri)) return true;
  try {
    const u = new URL(uri);
    if (u.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname)) return false;
    return registered.some((r) => {
      try {
        const rr = new URL(r);
        return rr.protocol === u.protocol && rr.hostname === u.hostname && rr.pathname === u.pathname;
      } catch { return false; }
    });
  } catch { return false; }
}

// ── 인가 코드 ───────────────────────────────────────────────

export interface AuthorizeParams {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
}

export async function issueCode(email: string, p: AuthorizeParams): Promise<string> {
  const code = randomString("mac_");
  await adminDb.collection("oauthCodes").doc(await sha256(code)).set({
    email,
    clientId: p.clientId,
    redirectUri: p.redirectUri,
    codeChallenge: p.codeChallenge,
    scope: p.scope,
    resource: p.resource,
    expiresAt: Date.now() + CODE_TTL_SEC * 1000,
  });
  return code;
}

/** 코드를 1회용으로 소비한다. 검증에 실패하면 이유 문자열. */
export async function redeemCode(
  code: string, clientId: string, redirectUri: string, verifier: string
): Promise<{ error: string } | { email: string; scope: string; resource: string }> {
  const ref = adminDb.collection("oauthCodes").doc(await sha256(code));
  const data = await adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    tx.delete(ref); // 성공·실패와 무관하게 한 번 제시된 코드는 버린다
    return snap.data()!;
  });
  if (!data) return { error: "코드가 없거나 이미 사용됐습니다." };
  if (Date.now() > data.expiresAt) return { error: "코드가 만료됐습니다." };
  if (data.clientId !== clientId) return { error: "client_id가 일치하지 않습니다." };
  if (data.redirectUri !== redirectUri) return { error: "redirect_uri가 일치하지 않습니다." };
  if (!verifier || (await s256(verifier)) !== data.codeChallenge) return { error: "PKCE 검증 실패" };
  return { email: data.email as string, scope: data.scope as string, resource: data.resource as string };
}

// ── 연결(grant)과 토큰 ──────────────────────────────────────

export interface TokenSet { access_token: string; token_type: "Bearer"; expires_in: number; refresh_token: string; scope: string }

async function mintTokens() {
  const access = randomString(ACCESS_PREFIX);
  const refresh = randomString(REFRESH_PREFIX);
  const now = Date.now();
  return {
    access,
    refresh,
    fields: {
      accessHash: await sha256(access),
      accessExpiresAt: now + ACCESS_TTL_SEC * 1000,
      refreshHash: await sha256(refresh),
      refreshExpiresAt: now + REFRESH_TTL_SEC * 1000,
    },
  };
}

export async function createGrant(email: string, client: OAuthClient, scope: string, resource: string): Promise<TokenSet> {
  const t = await mintTokens();
  await adminDb.collection("oauthGrants").add({
    email,
    clientId: client.clientId,
    clientName: client.clientName,
    scope,
    resource,
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
    revokedAt: null,
    ...t.fields,
  });
  return { access_token: t.access, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: t.refresh, scope };
}

/** 리프레시 토큰을 돌려 새 토큰 쌍을 준다(회전). 이전 리프레시 토큰은 즉시 무효. */
export async function refreshGrant(refreshToken: string, clientId: string): Promise<TokenSet | { error: string }> {
  if (!refreshToken.startsWith(REFRESH_PREFIX)) return { error: "올바르지 않은 refresh_token" };
  const hash = await sha256(refreshToken);
  const q = await adminDb.collection("oauthGrants").where("refreshHash", "==", hash).limit(1).get();
  if (q.empty) return { error: "refresh_token이 없거나 이미 교체됐습니다." };
  const doc = q.docs[0];
  const g = doc.data();
  if (g.revokedAt) return { error: "연결이 해제됐습니다." };
  if (g.clientId !== clientId) return { error: "client_id가 일치하지 않습니다." };
  if (Date.now() > g.refreshExpiresAt) return { error: "refresh_token이 만료됐습니다." };
  const t = await mintTokens();
  await doc.ref.update(t.fields);
  return { access_token: t.access, token_type: "Bearer", expires_in: ACCESS_TTL_SEC, refresh_token: t.refresh, scope: g.scope };
}

/** RFC 7009: 토큰 하나를 받아 그 연결 전체를 끊는다. 모르는 토큰이어도 성공으로 답한다. */
export async function revokeByToken(token: string): Promise<void> {
  const hash = await sha256(token);
  for (const field of ["accessHash", "refreshHash"]) {
    const q = await adminDb.collection("oauthGrants").where(field, "==", hash).limit(1).get();
    if (!q.empty) {
      await q.docs[0].ref.update({ revokedAt: new Date().toISOString() });
      return;
    }
  }
}

export interface GrantInfo { id: string; clientName: string; createdAt: string; lastUsedAt: string | null; canRead: boolean }

export async function listGrants(email: string): Promise<GrantInfo[]> {
  const snap = await adminDb.collection("oauthGrants").where("email", "==", email).get();
  return snap.docs
    .filter((d) => !d.data().revokedAt && Date.now() < (d.data().refreshExpiresAt ?? 0))
    .map((d) => ({ id: d.id, clientName: d.data().clientName ?? "", createdAt: d.data().createdAt ?? "", lastUsedAt: d.data().lastUsedAt ?? null, canRead: String(d.data().scope ?? "").split(" ").includes(READ_SCOPE) }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function revokeGrant(email: string, id: string): Promise<boolean> {
  const ref = adminDb.collection("oauthGrants").doc(id);
  const snap = await ref.get();
  if (!snap.exists || snap.data()?.email !== email || snap.data()?.revokedAt) return false;
  await ref.update({ revokedAt: new Date().toISOString() });
  return true;
}
