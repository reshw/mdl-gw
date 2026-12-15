import { adminDb } from "@/lib/firebase-admin";
import { sha256 } from "@/lib/hash";
import { ACCESS_PREFIX, READ_SCOPE } from "@/lib/oauth";

// Claude 커넥터(MCP)용 개인 액세스 토큰.
// - 원문은 발급 응답에서 단 한 번만 보여 주고, 서버에는 SHA-256 해시만 저장한다.
// - 토큰은 발급한 사용자 본인 주소로만 발송할 수 있다(발신자는 토큰이 정한다).
// - Firestore 보안 규칙에 이 컬렉션을 열어 두지 않는다 — Admin SDK 전용.

const COLLECTION = "mcpTokens";
const TOKEN_PREFIX = "mlr_";
export const MAX_ACTIVE_TOKENS = 5;

// 발송 상한. 환경변수로 테넌트별 조정 가능.
export const LIMIT_PER_MINUTE = Number(process.env.MCP_SEND_PER_MINUTE ?? 10);
export const LIMIT_RECIPIENTS_PER_DAY = Number(process.env.MCP_SEND_RECIPIENTS_PER_DAY ?? 200);

export interface McpTokenInfo {
  id: string;
  name: string;
  prefix: string;
  createdAt: string;
  lastUsedAt: string | null;
  canRead: boolean;
}

export interface McpPrincipal {
  /** 개인 토큰(mcpTokens) 또는 OAuth 연결(oauthGrants) */
  collection: "mcpTokens" | "oauthGrants";
  tokenId: string;
  email: string;
  tokenName: string;
  /** 받은편지함 읽기·검색·답장 허용 여부(mail.read) */
  canRead: boolean;
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const b64 = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return TOKEN_PREFIX + b64;
}

export async function listTokens(email: string): Promise<McpTokenInfo[]> {
  const snap = await adminDb.collection(COLLECTION).where("email", "==", email).get();
  return snap.docs
    .filter((d) => !d.data().revokedAt)
    .map((d) => {
      const v = d.data();
      return {
        id: d.id,
        name: v.name ?? "",
        prefix: v.prefix ?? "",
        createdAt: v.createdAt ?? "",
        lastUsedAt: v.lastUsedAt ?? null,
        canRead: !!v.canRead,
      };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

/** 새 토큰을 발급한다. 반환된 token 원문은 이 호출이 유일한 기회다. */
export async function createToken(email: string, name: string, canRead = false): Promise<{ token: string; info: McpTokenInfo }> {
  const active = await listTokens(email);
  if (active.length >= MAX_ACTIVE_TOKENS) {
    throw new Error(`토큰은 최대 ${MAX_ACTIVE_TOKENS}개까지 만들 수 있습니다. 안 쓰는 토큰을 먼저 폐기해주세요.`);
  }
  const token = randomToken();
  const now = new Date().toISOString();
  const ref = adminDb.collection(COLLECTION).doc();
  const doc = {
    email,
    name,
    tokenHash: await sha256(token),
    prefix: token.slice(0, TOKEN_PREFIX.length + 4),
    createdAt: now,
    lastUsedAt: null,
    revokedAt: null,
    canRead,
  };
  await ref.set(doc);
  return { token, info: { id: ref.id, name, prefix: doc.prefix, createdAt: now, lastUsedAt: null, canRead } };
}

export async function revokeToken(email: string, id: string): Promise<boolean> {
  const ref = adminDb.collection(COLLECTION).doc(id);
  const snap = await ref.get();
  // 남의 토큰은 존재 여부도 알리지 않는다.
  if (!snap.exists || snap.data()?.email !== email || snap.data()?.revokedAt) return false;
  await ref.update({ revokedAt: new Date().toISOString() });
  return true;
}

/** Authorization 헤더의 Bearer 토큰을 검증한다(OAuth 액세스 토큰 또는 개인 토큰). 유효하지 않으면 null. */
export async function authenticateToken(authHeader: string | null): Promise<McpPrincipal | null> {
  const token = authHeader?.match(/^Bearer\s+(\S+)$/i)?.[1];
  if (!token || token.length > 128) return null;
  if (token.startsWith(ACCESS_PREFIX)) return authenticateOAuth(token);
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const hash = await sha256(token);
  const snap = await adminDb.collection(COLLECTION).where("tokenHash", "==", hash).limit(1).get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  const v = doc.data();
  if (v.revokedAt || !v.email) return null;

  // 마지막 사용 시각은 5분에 한 번만 갱신 — 호출마다 쓰기를 만들지 않는다.
  const last = v.lastUsedAt ? Date.parse(v.lastUsedAt) : 0;
  if (Date.now() - last > 5 * 60_000) {
    doc.ref.update({ lastUsedAt: new Date().toISOString() }).catch(() => {});
  }
  return { collection: "mcpTokens", tokenId: doc.id, email: v.email, tokenName: v.name ?? "", canRead: !!v.canRead };
}

async function authenticateOAuth(token: string): Promise<McpPrincipal | null> {
  const snap = await adminDb.collection("oauthGrants").where("accessHash", "==", await sha256(token)).limit(1).get();
  if (snap.empty) return null;
  const doc = snap.docs[0];
  const g = doc.data();
  if (g.revokedAt || !g.email || Date.now() > (g.accessExpiresAt ?? 0)) return null;
  const last = g.lastUsedAt ? Date.parse(g.lastUsedAt) : 0;
  if (Date.now() - last > 5 * 60_000) {
    doc.ref.update({ lastUsedAt: new Date().toISOString() }).catch(() => {});
  }
  return { collection: "oauthGrants", tokenId: doc.id, email: g.email, tokenName: g.clientName ?? "", canRead: String(g.scope ?? "").split(" ").includes(READ_SCOPE) };
}

export type RateResult = { ok: true } | { ok: false; reason: string };

/** 발송 1건(수신자 n명)을 상한에 반영한다. 넘으면 반영하지 않고 거절. */
export async function consumeSendQuota(p: McpPrincipal, recipients: number): Promise<RateResult> {
  const ref = adminDb.collection(p.collection).doc(p.tokenId);
  const now = new Date();
  const minuteKey = now.toISOString().slice(0, 16); // YYYY-MM-DDTHH:MM (UTC)
  const dayKey = now.toISOString().slice(0, 10);

  return adminDb.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    const u = (snap.data()?.usage ?? {}) as { minuteKey?: string; minuteCount?: number; dayKey?: string; dayRecipients?: number };
    const minuteCount = u.minuteKey === minuteKey ? (u.minuteCount ?? 0) : 0;
    const dayRecipients = u.dayKey === dayKey ? (u.dayRecipients ?? 0) : 0;

    if (minuteCount + 1 > LIMIT_PER_MINUTE) {
      return { ok: false as const, reason: `분당 발송 상한(${LIMIT_PER_MINUTE}통)을 넘었습니다. 1분 뒤에 다시 시도하세요.` };
    }
    if (dayRecipients + recipients > LIMIT_RECIPIENTS_PER_DAY) {
      return {
        ok: false as const,
        reason: `일일 수신자 상한(${LIMIT_RECIPIENTS_PER_DAY}명)을 넘습니다. 오늘 ${dayRecipients}명 발송됨 — 내일(UTC 기준) 다시 시도하세요.`,
      };
    }
    tx.update(ref, { usage: { minuteKey, minuteCount: minuteCount + 1, dayKey, dayRecipients: dayRecipients + recipients } });
    return { ok: true as const };
  });
}
