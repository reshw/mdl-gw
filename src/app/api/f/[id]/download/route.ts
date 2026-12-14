import { NextRequest, NextResponse } from "next/server";
import { countDownload, getBigFile } from "@/lib/uploads";
import { presignDownload } from "@/lib/presign";

// 대용량 첨부 내려받기: 만료를 확인하고 10분짜리 서명 URL로 보낸다.
// 바이트는 스토리지에서 바로 나가므로 Vercel 대역폭·시간 제한에 걸리지 않는다.
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const file = await getBigFile(id);
  if (!file) return NextResponse.json({ error: "파일을 찾을 수 없습니다." }, { status: 404 });
  if (file.expired) return NextResponse.json({ error: "보관 기간이 끝나 삭제된 파일입니다." }, { status: 410 });
  await countDownload(id);
  return NextResponse.redirect(await presignDownload(file.key, file.name), { status: 302, headers: { "Cache-Control": "no-store" } });
}
