import { NextRequest, NextResponse } from "next/server";
import { cleanupExpiredUploads } from "@/lib/uploads";

// 매일 1회(vercel.json crons) — 만료된 업로드·대용량 첨부 객체를 스토리지에서 지운다.
// 테넌트마다 버킷이 달라도(R2/B2) 각 Vercel 프로젝트가 자기 버킷을 정리한다.
// CRON_SECRET이 설정돼 있으면 Vercel이 보내는 Bearer 값을 확인한다. 없어도 만료된 것만 지우므로 무해하다.
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  const secret = process.env.CRON_SECRET;
  if (secret && req.headers.get("authorization") !== `Bearer ${secret}`) {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
  const result = await cleanupExpiredUploads();
  console.log("[cron/cleanup]", result);
  return NextResponse.json({ ok: true, ...result });
}
