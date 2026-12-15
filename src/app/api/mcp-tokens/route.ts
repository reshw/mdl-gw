import { NextRequest, NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebase-admin";
import { listGrants, revokeGrant } from "@/lib/oauth";
import { createToken, listTokens, revokeToken, MAX_ACTIVE_TOKENS, LIMIT_PER_MINUTE, LIMIT_RECIPIENTS_PER_DAY } from "@/lib/mcp-tokens";

// 설정 화면: OAuth로 연결된 앱과 개인 토큰을 조회·폐기하고, 개인 토큰을 발급한다. 로그인한 본인 것만 다룬다.

async function currentEmail(req: NextRequest): Promise<string | null> {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return null;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    return ((decoded.mailEmail as string) ?? decoded.email ?? "") || null;
  } catch {
    return null;
  }
}

function connectorUrl(req: NextRequest): string {
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  return `${proto}://${host}/mcp`;
}

export async function GET(req: NextRequest) {
  const email = await currentEmail(req);
  if (!email) return NextResponse.json({ error: "인증 필요" }, { status: 401 });
  return NextResponse.json({
    tokens: await listTokens(email),
    grants: await listGrants(email),
    url: connectorUrl(req),
    email,
    limits: { max: MAX_ACTIVE_TOKENS, perMinute: LIMIT_PER_MINUTE, recipientsPerDay: LIMIT_RECIPIENTS_PER_DAY },
  });
}

export async function POST(req: NextRequest) {
  const email = await currentEmail(req);
  if (!email) return NextResponse.json({ error: "인증 필요" }, { status: 401 });
  const { name, canRead } = await req.json().catch(() => ({}));
  const label = typeof name === "string" ? name.trim().slice(0, 60) : "";
  if (!label) return NextResponse.json({ error: "토큰 이름을 입력해주세요. (예: 내 노트북 Claude Code)" }, { status: 400 });
  try {
    const { token, info } = await createToken(email, label, canRead === true && process.env.MAIL_TRANSPORT !== "smtp");
    return NextResponse.json({ token, info, url: connectorUrl(req) });
  } catch (e) {
    return NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: 400 });
  }
}

export async function DELETE(req: NextRequest) {
  const email = await currentEmail(req);
  if (!email) return NextResponse.json({ error: "인증 필요" }, { status: 401 });
  const id = req.nextUrl.searchParams.get("id");
  if (!id) return NextResponse.json({ error: "id 필요" }, { status: 400 });
  const kind = req.nextUrl.searchParams.get("kind");
  const ok = kind === "grant" ? await revokeGrant(email, id) : await revokeToken(email, id);
  if (!ok) return NextResponse.json({ error: "토큰을 찾을 수 없습니다." }, { status: 404 });
  return NextResponse.json({ ok: true });
}
