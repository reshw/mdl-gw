import { NextRequest, NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebase-admin";
import { ScheduleError } from "@/lib/scheduled-mail";
import { UploadError, createUpload } from "@/lib/uploads";
import { s3Put } from "@/lib/attachment-storage";

// /api/scheduled 라우트들의 공통 부분: 인증, 오류 응답, 예전 방식(base64) 첨부 저장.

export interface ScheduleRequest { owner: string; fromName: string; baseUrl: string }

export async function withUser(req: NextRequest, run: (ctx: ScheduleRequest) => Promise<object>) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return NextResponse.json({ error: "인증 필요" }, { status: 401 });
  let owner: string;
  let fromName: string;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    owner = (decoded.mailEmail as string) ?? decoded.email ?? "";
    fromName = decoded.name ?? "";
  } catch {
    return NextResponse.json({ error: "유효하지 않은 토큰" }, { status: 401 });
  }
  if (!owner) return NextResponse.json({ error: "계정 정보 없음" }, { status: 400 });

  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  try {
    return NextResponse.json({ ok: true, ...(await run({ owner, fromName, baseUrl: `${proto}://${host}` })) });
  } catch (e) {
    if (e instanceof ScheduleError) return NextResponse.json({ error: e.message }, { status: e.status });
    if (e instanceof UploadError) return NextResponse.json({ error: e.message }, { status: 400 });
    console.error("[scheduled] 오류:", e);
    return NextResponse.json({ error: `서버 오류: ${e instanceof Error ? e.message : String(e)}` }, { status: 500 });
  }
}

/**
 * 요청 본문. 스토리지 직접 업로드가 막힌 환경에서 작성 창이 보내는 base64 첨부는
 * 여기서 업로드로 저장해, 예약 문서에는 ID만 남긴다.
 */
export async function readScheduleBody(req: NextRequest, owner: string) {
  const body = await req.json().catch(() => ({}));
  const ids: string[] = Array.isArray(body.attachmentIds) ? [...body.attachmentIds] : [];
  for (const a of Array.isArray(body.attachments) ? body.attachments : []) {
    const bytes = Buffer.from(String(a?.content ?? ""), "base64");
    const u = await createUpload(owner.toLowerCase(), String(a?.filename ?? "attachment"), bytes.length, "application/octet-stream");
    await s3Put(u.key, bytes, "application/octet-stream");
    ids.push(u.uploadId);
  }
  return { ...body, attachmentIds: ids };
}
