import { NextResponse } from "next/server";
import type { NextRequest } from "next/server";

// 통합 메일함(/hub)이 다른 테넌트(gw.mdl.kr, gw.scnd.kr …)의 공개 로그인 API 를 브라우저에서 부를 수 있게 하는 CORS.
// 허용 대상은 통합 메일함(mail.scnd.kr, + 로컬 개발)로 좁히고, 열어 주는 경로도 아래 둘뿐이다.
//  - /api/app-config     : 이미 인증 없이 공개되는 Firebase 클라이언트 설정
//  - /api/auth/login     : 아이디·비밀번호로 커스텀 토큰을 받는다 (쿠키를 쓰지 않으므로 credentials 불필요)
//  - /api/tenant-firebase : xc(외부 메일) 계정의 메일 저장소 설정 — 로그인 토큰이 있어야 응답한다
// 첨부·발송 API 는 열지 않는다 — 통합 화면에서 답장/첨부는 해당 테넌트 웹메일로 넘긴다.
const ALLOWED_ORIGINS = new Set([
  "https://mail.scnd.kr",
  "http://localhost:3000",
  "http://localhost:3391",
]);

export function proxy(req: NextRequest) {
  const origin = req.headers.get("origin");
  const allowed = origin !== null && ALLOWED_ORIGINS.has(origin);

  if (req.method === "OPTIONS") {
    const res = new NextResponse(null, { status: allowed ? 204 : 403 });
    if (allowed) {
      res.headers.set("Access-Control-Allow-Origin", origin);
      res.headers.set("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.headers.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.headers.set("Access-Control-Max-Age", "86400");
      res.headers.set("Vary", "Origin");
    }
    return res;
  }

  const res = NextResponse.next();
  if (allowed) {
    res.headers.set("Access-Control-Allow-Origin", origin);
    res.headers.set("Vary", "Origin");
  }
  return res;
}

export const config = {
  matcher: ["/api/app-config", "/api/auth/login", "/api/tenant-firebase"],
};
