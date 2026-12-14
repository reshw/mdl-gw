import { NextRequest, NextResponse } from "next/server";
import { adminAuth } from "@/lib/firebase-admin";
import { sendMailCore } from "@/lib/send-mail";
import { markInlineUploadsUsed, prepareAttachments, UploadError, type PreparedAttachments } from "@/lib/uploads";

export const maxDuration = 120;

export async function POST(req: NextRequest) {
  const token = req.headers.get("authorization")?.replace("Bearer ", "");
  if (!token) return NextResponse.json({ error: "인증 필요" }, { status: 401 });

  let fromEmail: string;
  let fromName: string;
  try {
    const decoded = await adminAuth.verifyIdToken(token);
    fromEmail = (decoded.mailEmail as string) ?? decoded.email ?? "";
    fromName = decoded.name ?? "";
  } catch {
    return NextResponse.json({ error: "유효하지 않은 토큰" }, { status: 401 });
  }

  // 트래킹 픽셀 베이스 URL
  const host = req.headers.get("x-forwarded-host") ?? req.headers.get("host") ?? "";
  const proto = req.headers.get("x-forwarded-proto") ?? "https";
  const baseUrl = `${proto}://${host}`;

  const body = await req.json();

  // 작성 창은 첨부를 스토리지에 직접 올리고 ID만 보낸다(attachmentIds). 큰 파일은 대용량 링크가 된다.
  // 예전 방식(attachments에 base64)도 그대로 받는다.
  let prepared: PreparedAttachments = { attachments: [], links: [], inlineIds: [] };
  const ids: string[] = Array.isArray(body.attachmentIds) ? body.attachmentIds.filter((x: unknown) => typeof x === "string") : [];
  if (ids.length) {
    try {
      prepared = await prepareAttachments(fromEmail.toLowerCase(), ids, baseUrl);
    } catch (e) {
      if (e instanceof UploadError) return NextResponse.json({ error: e.message }, { status: 400 });
      throw e;
    }
  }

  const result = await sendMailCore(
    { fromEmail, fromName, baseUrl },
    { ...body, attachments: [...(body.attachments ?? []), ...prepared.attachments], links: prepared.links }
  );
  if (!result.ok) return NextResponse.json({ error: result.error }, { status: result.status });
  if (prepared.inlineIds.length) await markInlineUploadsUsed(prepared.inlineIds);
  return NextResponse.json({ ok: true, sentMail: result.sentMail });
}
