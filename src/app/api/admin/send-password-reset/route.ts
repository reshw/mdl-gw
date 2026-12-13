import { NextRequest, NextResponse } from "next/server";
import { adminDb, assertAdmin } from "@/lib/firebase-admin";
import { recoveryAddressOf, sendPasswordResetMail } from "@/lib/password-reset";

// 관리자용 일괄 발송: 모든 회원의 복구 메일로 재설정 링크를 보낸다.
export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return NextResponse.json({ error: "인증 필요" }, { status: 401 });

  try {
    if (!await assertAdmin(token)) return NextResponse.json({ error: "권한 없음" }, { status: 403 });
  } catch {
    return NextResponse.json({ error: "유효하지 않은 토큰" }, { status: 401 });
  }

  const snap = await adminDb.collection("members").get();
  const results: { email: string; recoveryEmail: string; status: string }[] = [];

  for (const doc of snap.docs) {
    const member = doc.data();
    const email: string = member.email ?? doc.id;
    const authEmail: string = member.personalEmail ?? "";
    const to = recoveryAddressOf(member);
    if (!authEmail || !to) {
      results.push({ email, recoveryEmail: "", status: "skipped (no personalEmail/recoveryEmail)" });
      continue;
    }

    try {
      await sendPasswordResetMail({
        authEmail,
        to,
        mailAddress: email,
        origin: req.nextUrl.origin,
        name: member.name,
        notice: "서비스 보안 개선으로 비밀번호를 다시 정해 주셔야 해요.",
      });
      results.push({ email, recoveryEmail: to, status: "sent" });
    } catch (e) {
      results.push({ email, recoveryEmail: to, status: `error: ${e instanceof Error ? e.message : e}` });
    }
  }

  return NextResponse.json({ ok: true, results });
}
