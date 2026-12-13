import { NextRequest, NextResponse } from "next/server";
import { adminDb } from "@/lib/firebase-admin";
import { recoveryAddressOf, sendPasswordResetMail } from "@/lib/password-reset";

// 사용자용 "비밀번호 찾기". 아이디를 받아 members 문서의 복구 메일로 재설정 링크를 보낸다.
// 가입 여부가 드러나지 않게, 아이디가 없거나 발송을 건너뛰어도 항상 같은 응답을 준다.
// SMTP 모드(exchange)는 계정 구조가 달라(IMAP 비밀번호) 지원하지 않는다.

const USE_SMTP = process.env.MAIL_TRANSPORT === "smtp";
const COOLDOWN_MS = 60 * 1000;
const OK = { ok: true };

export async function POST(req: NextRequest) {
  if (USE_SMTP) {
    return NextResponse.json({ error: "이 서비스에서는 비밀번호 찾기를 지원하지 않습니다." }, { status: 400 });
  }

  const { id } = await req.json().catch(() => ({ id: "" }));
  const cleanId = typeof id === "string" ? id.trim().toLowerCase() : "";
  if (!/^[a-z0-9]{2,20}$/.test(cleanId)) {
    return NextResponse.json({ error: "아이디를 확인해 주세요." }, { status: 400 });
  }

  const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN || "mdl.kr";
  const mailAddress = `${cleanId}@${MAIL_DOMAIN}`;

  try {
    const doc = await adminDb.collection("members").doc(mailAddress).get();
    if (!doc.exists) return NextResponse.json(OK);

    const member = doc.data()!;
    const authEmail: string = member.personalEmail ?? "";
    const to = recoveryAddressOf(member);
    if (!authEmail || !to) {
      console.warn(`forgot-password: ${mailAddress} 복구 정보 없음`);
      return NextResponse.json(OK);
    }

    // 연타·남용 방지: 계정당 1분에 한 번
    const throttleRef = adminDb.collection("password_reset_requests").doc(mailAddress);
    const last = (await throttleRef.get()).data()?.lastSentAtMs ?? 0;
    if (Date.now() - last < COOLDOWN_MS) return NextResponse.json(OK);
    await throttleRef.set({ lastSentAtMs: Date.now(), lastSentAt: new Date().toISOString() });

    await sendPasswordResetMail({
      authEmail,
      to,
      mailAddress,
      origin: req.nextUrl.origin,
      name: member.name,
    });
  } catch (e) {
    // 실패도 밖으로는 같은 응답. 원인은 로그로만 남긴다.
    console.error("forgot-password 실패:", e instanceof Error ? e.message : e);
  }

  return NextResponse.json(OK);
}
