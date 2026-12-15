import { NextRequest, NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebase-admin";
import { getClient, issueCode, originOf, READ_SCOPE, redirectMatches, SCOPE } from "@/lib/oauth";

// 동의 화면(/oauth/authorize)의 백엔드.
// GET  — 화면에 보여 줄 클라이언트 정보 확인(이름, 돌아갈 곳). 잘못된 요청이면 리다이렉트 없이 오류.
// POST — 로그인한 사용자의 Firebase ID 토큰으로 허용/거부를 받아 리다이렉트 주소를 돌려준다.

const USE_SMTP = process.env.MAIL_TRANSPORT === "smtp";

async function validate(req: NextRequest, q: Record<string, string | undefined>) {
  const client = await getClient(q.client_id ?? "");
  if (!client) return { error: "등록되지 않은 앱입니다(client_id)." } as const;
  const redirectUri = q.redirect_uri ?? "";
  if (!redirectMatches(client.redirectUris, redirectUri)) return { error: "등록된 redirect_uri와 일치하지 않습니다." } as const;
  // 여기부터는 redirect_uri를 믿을 수 있으므로 오류도 클라이언트로 돌려보낼 수 있다.
  const back = (params: Record<string, string>) => {
    const u = new URL(redirectUri);
    for (const [k, v] of Object.entries(params)) u.searchParams.set(k, v);
    if (q.state) u.searchParams.set("state", q.state);
    return u.toString();
  };
  if ((q.response_type ?? "code") !== "code") return { client, redirectError: back({ error: "unsupported_response_type" }) } as const;
  const challenge = q.code_challenge ?? "";
  if (q.code_challenge_method !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
    return { client, redirectError: back({ error: "invalid_request", error_description: "PKCE(S256)가 필요합니다." }) } as const;
  }
  const origin = originOf(req);
  const resource = q.resource ?? `${origin}/mcp`;
  if (!resource.startsWith(origin)) {
    return { client, redirectError: back({ error: "invalid_target", error_description: "이 서버의 리소스가 아닙니다." }) } as const;
  }
  return { client, redirectUri, challenge, resource, back } as const;
}

export async function GET(req: NextRequest) {
  const q = Object.fromEntries(req.nextUrl.searchParams.entries());
  const v = await validate(req, q);
  if ("error" in v) return NextResponse.json({ error: v.error }, { status: 400 });
  if ("redirectError" in v) return NextResponse.json({ redirect: v.redirectError });
  return NextResponse.json({ clientName: v.client.clientName, redirectHost: new URL(v.redirectUri).host, readAvailable: !USE_SMTP });
}

export async function POST(req: NextRequest) {
  const idToken = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!idToken) return NextResponse.json({ error: "로그인이 필요합니다." }, { status: 401 });
  let email: string;
  try {
    const decoded = await adminAuth.verifyIdToken(idToken);
    email = ((decoded.mailEmail as string) ?? decoded.email ?? "").toLowerCase();
  } catch {
    return NextResponse.json({ error: "로그인이 만료됐습니다. 다시 로그인해주세요." }, { status: 401 });
  }

  const body = (await req.json().catch(() => ({}))) as Record<string, string | undefined>;
  const v = await validate(req, body);
  if ("error" in v) return NextResponse.json({ error: v.error }, { status: 400 });
  if ("redirectError" in v) return NextResponse.json({ redirect: v.redirectError });

  if (body.decision !== "allow") return NextResponse.json({ redirect: v.back({ error: "access_denied" }) });

  const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN ?? "mdl.kr";
  if (!email || (!USE_SMTP && !email.endsWith(`@${MAIL_DOMAIN}`))) {
    return NextResponse.json({ error: `@${MAIL_DOMAIN} 메일 계정으로 로그인해야 연결할 수 있습니다.` }, { status: 403 });
  }

  const code = await issueCode(email, {
    clientId: v.client.clientId,
    redirectUri: v.redirectUri,
    codeChallenge: v.challenge,
    // 읽기 권한은 동의 화면에서 사용자가 체크했을 때만. SMTP 테넌트는 받은편지함이 개인 DB라 제공하지 않는다.
    scope: body.allowRead === "1" && !USE_SMTP ? `${SCOPE} ${READ_SCOPE}` : SCOPE,
    resource: v.resource,
  });
  return NextResponse.json({ redirect: v.back({ code }) });
}
