import { Resend } from "resend";
import { adminAuth } from "@/lib/firebase-admin";

// 비밀번호 재설정 — 로그인 열쇠(Firebase Auth 이메일)와 링크를 받는 주소(복구 메일)를 분리한다.
//
//   members/{메일주소}.personalEmail  = Firebase Auth 로그인 이메일 (로그인 열쇠, 프로젝트 내 유일)
//   members/{메일주소}.recoveryEmail  = 재설정 링크를 받을 주소 (중복 허용)
//
// 사람 계정은 두 값이 같다. 서비스 대표메일(kind: "service")은 personalEmail = 자기 메일주소,
// recoveryEmail = 담당자 개인메일이다. 그래서 개인메일 하나로 여러 서비스 메일을 복구할 수 있다.
//
// 비밀번호는 Firebase만 갖는다. 여기서는 Firebase가 만든 일회용 코드(oobCode)를 우리 화면
// 주소(/auth/reset)에 실어 우리 디자인의 메일로 보낼 뿐이다. Firebase 기본 메일(영어)은 쓰지 않는다.
// 클라이언트 SDK의 sendPasswordResetEmail 을 쓰면 링크가 로그인 이메일로 가 버리니 쓰지 말 것.

const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN || "mdl.kr";

export function recoveryAddressOf(member: { personalEmail?: string; recoveryEmail?: string }): string {
  return (member.recoveryEmail || member.personalEmail || "").trim();
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** Firebase가 만든 링크에서 oobCode만 꺼내 우리 재설정 화면 주소로 바꾼다. */
async function buildResetUrl(authEmail: string, origin: string): Promise<string> {
  const firebaseLink = await adminAuth.generatePasswordResetLink(authEmail);
  const oobCode = new URL(firebaseLink).searchParams.get("oobCode");
  if (!oobCode) throw new Error("재설정 링크에서 oobCode를 찾지 못함");
  return `${origin.replace(/\/$/, "")}/auth/reset?oobCode=${encodeURIComponent(oobCode)}`;
}

function renderResetMail(opts: { mailAddress: string; name?: string; resetUrl: string; notice?: string }): string {
  const appName = escapeHtml(process.env.NEXT_PUBLIC_APP_NAME || `${MAIL_DOMAIN} 메일`);
  const who = escapeHtml(opts.name ? `${opts.name}님` : opts.mailAddress);
  const mailAddress = escapeHtml(opts.mailAddress);
  const notice = opts.notice
    ? `<p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#3f3f46;">${escapeHtml(opts.notice)}</p>`
    : "";
  return `<!DOCTYPE html>
<html lang="ko"><body style="margin:0;padding:0;background:#f4f4f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f4f5;padding:40px 16px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;background:#ffffff;border:1px solid #e4e4e7;border-radius:16px;font-family:-apple-system,BlinkMacSystemFont,'Apple SD Gothic Neo','Malgun Gothic','Segoe UI',sans-serif;">
<tr><td style="padding:32px 32px 8px;">
  <p style="margin:0 0 24px;font-size:13px;font-weight:600;color:#71717a;letter-spacing:0.02em;">${appName}</p>
  <h1 style="margin:0 0 12px;font-size:20px;font-weight:700;color:#18181b;">비밀번호 재설정</h1>
  <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#3f3f46;">${who}, 아래 메일 계정의 비밀번호를 새로 정할 수 있는 링크예요.</p>
  ${notice}
  <div style="margin:0 0 24px;padding:12px 16px;background:#f4f4f5;border-radius:10px;font-size:15px;font-weight:600;color:#18181b;">${mailAddress}</div>
  <a href="${escapeHtml(opts.resetUrl)}" style="display:block;text-align:center;background:#18181b;color:#ffffff;text-decoration:none;font-size:15px;font-weight:600;padding:14px 0;border-radius:10px;">새 비밀번호 정하기</a>
  <p style="margin:20px 0 0;font-size:12px;line-height:1.6;color:#a1a1aa;">링크는 1시간 동안, 한 번만 쓸 수 있어요.<br>직접 요청하지 않았다면 이 메일은 무시하세요. 비밀번호는 바뀌지 않아요.</p>
</td></tr>
<tr><td style="padding:20px 32px 28px;">
  <p style="margin:0;padding-top:16px;border-top:1px solid #f4f4f5;font-size:11px;color:#d4d4d8;">이 메일은 ${mailAddress} 계정의 복구 메일로 등록된 주소로 발송됐어요.</p>
</td></tr>
</table>
</td></tr>
</table>
</body></html>`;
}

/**
 * 재설정 링크를 만들어 복구 메일로 보낸다.
 * @param authEmail Firebase Auth 로그인 이메일 (members.personalEmail)
 * @param to        받을 주소 (members.recoveryEmail, 없으면 personalEmail)
 * @param mailAddress 사용자에게 보여 줄 메일 계정 주소 (예: gosi@scnd.kr)
 * @param origin    재설정 화면이 있는 사이트 주소 (예: https://gw.scnd.kr)
 */
export async function sendPasswordResetMail(opts: {
  authEmail: string;
  to: string;
  mailAddress: string;
  origin: string;
  name?: string;
  notice?: string;
}): Promise<void> {
  const resetUrl = await buildResetUrl(opts.authEmail, opts.origin);
  const resend = new Resend(process.env.RESEND_API_KEY);
  const { error } = await resend.emails.send({
    from: `${process.env.NEXT_PUBLIC_APP_NAME || MAIL_DOMAIN} <noreply@${MAIL_DOMAIN}>`,
    to: opts.to,
    subject: `[${MAIL_DOMAIN}] ${opts.mailAddress} 비밀번호 재설정`,
    html: renderResetMail({ mailAddress: opts.mailAddress, name: opts.name, resetUrl, notice: opts.notice }),
  });
  if (error) throw new Error(`Resend 발송 실패: ${error.message}`);
}
