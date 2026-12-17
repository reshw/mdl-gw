import { NextRequest, NextResponse } from "next/server";
import { runScheduler } from "@/lib/scheduled-mail";

// 매분(vercel.json crons) — 예약 시각이 된 메일을 보낸다. 테넌트마다 각 Vercel 프로젝트가 자기 것을 처리한다.
// CRON_SECRET이 설정돼 있으면 Vercel이 보내는 Bearer 값을 확인한다. 없어도 때가 된 예약만 한 번 보내므로
// 누가 더 불러도 결과는 같다.
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  // 통합 메일함(mail-hub) 배포는 보낼 것이 없고 서버 Firebase 자격증명도 없다.
  if (process.env.NEXT_PUBLIC_HUB_MODE) return NextResponse.json({ ok: true, skipped: "hub" });
  const result = await runScheduler();
  if (result.sent || result.failed) console.log("[cron/scheduled]", result);
  return NextResponse.json({ ok: true, ...result });
}
