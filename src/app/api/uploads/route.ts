import { NextRequest, NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebase-admin";
import { createUpload, UploadError } from "@/lib/uploads";

// 작성 창 첨부 업로드 예약: 서명 PUT URL을 받아 브라우저가 스토리지에 직접 올린다.
export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return NextResponse.json({ error: "인증 필요" }, { status: 401 });
  let owner: string;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    owner = ((decoded.mailEmail as string) ?? decoded.email ?? "").toLowerCase();
  } catch {
    return NextResponse.json({ error: "유효하지 않은 토큰" }, { status: 401 });
  }
  if (!owner) return NextResponse.json({ error: "계정 정보 없음" }, { status: 400 });

  const { filename, size, contentType } = await req.json().catch(() => ({}));
  try {
    const u = await createUpload(owner, String(filename ?? ""), Number(size), String(contentType ?? ""));
    return NextResponse.json({ uploadId: u.uploadId, putUrl: u.putUrl, filename: u.filename });
  } catch (e) {
    if (e instanceof UploadError) return NextResponse.json({ error: e.message }, { status: 400 });
    throw e;
  }
}
