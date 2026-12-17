import { Resend } from "resend";
import { adminDb } from "@/lib/firebase-admin";
import { notify } from "@/lib/notify";
import { s3Put, DEFAULT_BUCKET } from "@/lib/attachment-storage";

// 메일 발송 코어. /api/send(웹앱)와 /api/mcp(Claude 커넥터)가 같은 경로를 타도록 한 곳에 둔다.
// 발신자 신원(fromEmail·fromName)은 호출자가 인증으로 확정해서 넘긴다 — 입력으로 받지 않는다.

const USE_SMTP = process.env.MAIL_TRANSPORT === "smtp";

export interface SendAttachment {
  filename?: string;
  /** base64 */
  content?: string;
  content_type?: string;
}

export interface SendInput {
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  subject: string;
  text?: string;
  html?: string;
  attachments?: SendAttachment[];
  /** 대용량 첨부 — 파일 대신 다운로드 링크로 보낸다 */
  links?: LinkAttachment[];
}

export interface LinkAttachment {
  id: string;
  name: string;
  size: number;
  contentType: string;
  /** 공개 다운로드 페이지 주소 */
  url: string;
  /** 만료 시각(ms) */
  expiresAt: number;
}

function fmtSize(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 본문 끝에 붙이는 "대용량 첨부" 안내 블록(외부 수신자용 — 메일 클라이언트마다 첨부 표시가 다르므로 본문에 넣는다). */
export function linkBlockHtml(links: LinkAttachment[]): string {
  if (!links.length) return "";
  const until = new Date(Math.min(...links.map((l) => l.expiresAt))).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric" });
  const rows = links
    .map(
      (l) =>
        `<tr><td style="padding:8px 0;border-top:1px solid #eee;"><a href="${l.url}" style="color:#18181b;font-weight:600;text-decoration:none;">${escapeHtml(l.name)}</a>` +
        `<span style="color:#71717a;font-size:12px;"> &nbsp;${fmtSize(l.size)}</span></td>` +
        `<td style="padding:8px 0;border-top:1px solid #eee;text-align:right;"><a href="${l.url}" style="font-size:12px;color:#2563eb;">다운로드</a></td></tr>`
    )
    .join("");
  return (
    `<div style="margin-top:24px;padding:14px 16px;border:1px solid #e4e4e7;border-radius:10px;font-family:sans-serif;font-size:14px;max-width:560px;">` +
    `<div style="font-weight:700;margin-bottom:4px;">대용량 첨부 ${links.length}개</div>` +
    `<div style="color:#71717a;font-size:12px;margin-bottom:6px;">${until}까지 내려받을 수 있습니다(${7}일 보관 후 자동 삭제).</div>` +
    `<table style="width:100%;border-collapse:collapse;">${rows}</table></div>`
  );
}

export function linkBlockText(links: LinkAttachment[]): string {
  if (!links.length) return "";
  return "\n\n[대용량 첨부 — 7일 보관 후 자동 삭제]\n" + links.map((l) => `- ${l.name} (${fmtSize(l.size)}): ${l.url}`).join("\n");
}

export interface SendContext {
  fromEmail: string;
  fromName: string;
  /** 열람 추적 픽셀 URL의 기준(https://gw.example.kr) */
  baseUrl: string;
  /** 발송 경로 표식(예: "claude-mcp"). 받은 사본·큐 문서에 남겨 앱에서 구분한다. */
  source?: string;
}

export interface SentMail {
  to: string;
  cc?: string;
  bcc?: string;
  from: string;
  subject: string;
  text: string;
  html: string;
  attachmentNames: string[];
  /** 대용량 링크 첨부(보낸편지함 기록용) */
  links: LinkAttachment[];
  trackId: string;
}

export interface Delivery { recipient: string; via: "internal" | "external" | "queue" }

export type SendResult =
  | { ok: true; sentMail: SentMail; delivered: Delivery[]; /** SMTP 모드: mailQueue 문서 id */ queueId?: string }
  | { ok: false; status: number; error: string };

async function uploadAttachmentsForRecipient(
  recipient: string,
  mailId: string,
  attachments: SendAttachment[]
): Promise<{ name: string; contentType: string; size: number; r2Key: string }[]> {
  const results = await Promise.all(
    attachments.map(async (att) => {
      const filename = att.filename ?? "attachment";
      const contentType = att.content_type ?? "application/octet-stream";
      if (!att.content) return null;
      const body = Uint8Array.from(atob(att.content), (c) => c.charCodeAt(0));
      const key = `${recipient}/${mailId}/${filename}`;
      await s3Put(key, body, contentType);
      return { name: filename, contentType, size: body.byteLength, r2Key: key };
    })
  );
  return results.filter((r): r is NonNullable<typeof r> => r !== null);
}

// 수신자는 "표시이름 <addr@example.com>" 형태로도 들어온다(연락처에 이름이 있으면 UI가 이렇게
// 만든다). 이 문자열은 ">"로 끝나므로 그대로 도메인을 검사하면 내부 주소가 외부로 분류돼
// Resend를 타고 나갔다가 수신 워커에 다시 저장돼 중복된다. 판정·저장 키는 항상 순수 주소로 한다.
export function bareAddress(raw: string): string {
  const match = raw.match(/^"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  return (match ? match[2] : raw).trim();
}

export function toList(v: string | string[] | undefined): string[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

export async function sendMailCore(ctx: SendContext, input: SendInput): Promise<SendResult> {
  const { fromEmail, fromName, baseUrl } = ctx;
  const { attachments, subject } = input;
  const links = input.links ?? [];
  // 대용량 링크는 본문 끝에 안내 블록으로 붙인다. 내부 수신자에게는 첨부 목록에도 넣는다.
  const html = links.length ? (input.html ?? (input.text ? `<div style="white-space:pre-wrap">${escapeHtml(input.text)}</div>` : "")) + linkBlockHtml(links) : input.html;
  const text = links.length ? (input.text ?? "") + linkBlockText(links) : input.text;

  const resend = USE_SMTP ? null : new Resend(process.env.RESEND_API_KEY);
  const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN ?? "mdl.kr";
  if (!USE_SMTP && !fromEmail.endsWith(`@${MAIL_DOMAIN}`)) {
    return { ok: false, status: 403, error: "권한 없음" };
  }

  if (!input.to || !subject) return { ok: false, status: 400, error: "받는 사람과 제목을 입력해주세요." };

  // 스토리지 env var 사전 체크 — 호스트는 CLOUDFLARE_ACCOUNT_ID(R2) 또는 S3_ENDPOINT_HOST(그 외 S3
  // 호환 공급자) 둘 중 하나만 있으면 된다.
  if (attachments?.length && (!process.env.R2_ACCESS_KEY_ID || !process.env.R2_SECRET_ACCESS_KEY || (!process.env.CLOUDFLARE_ACCOUNT_ID && !process.env.S3_ENDPOINT_HOST))) {
    const missing = ["R2_ACCESS_KEY_ID", "R2_SECRET_ACCESS_KEY"].filter(k => !process.env[k]);
    if (!process.env.CLOUDFLARE_ACCOUNT_ID && !process.env.S3_ENDPOINT_HOST) missing.push("CLOUDFLARE_ACCOUNT_ID 또는 S3_ENDPOINT_HOST");
    return { ok: false, status: 500, error: `서버 설정 오류: 환경변수 누락 — ${missing.join(", ")}` };
  }

  try {
    const toL = toList(input.to);
    const ccList = toList(input.cc);
    const bccList = toList(input.bcc);
    const toStr = toL.join(", ");
    const ccStr = ccList.length > 0 ? ccList.join(", ") : undefined;
    // BCC는 발신자 본인의 보낸편지함 기록에만 남긴다. 수신자 사본에 넣으면 숨은참조가 아니게 된다.
    const bccStr = bccList.length > 0 ? bccList.join(", ") : undefined;
    const attachmentNames = [...(attachments ?? []).map((a) => a.filename ?? "attachment"), ...links.map((l) => l.name)];

    const from = USE_SMTP
      ? (fromName ? `${fromName} <${fromEmail}>` : fromEmail)
      : fromEmail.endsWith(`@${MAIL_DOMAIN}`)
        ? (fromName ? `${fromName} <${fromEmail}>` : fromEmail)
        : `noreply@${MAIL_DOMAIN}`;

    const sentAt = new Date().toISOString();
    // 받는사람·참조를 합쳐 중복 제거한다(순수 주소 기준). 앞 목록에 나온 주소는 뒤 목록에서 빠진다.
    const seen = new Set<string>();
    const unique = (list: string[]) =>
      list.map((r) => r.trim()).filter((r) => {
        const key = bareAddress(r).toLowerCase();
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
      });
    const groupTo = unique(toL);
    const groupCc = unique(ccList);
    const groupBcc = unique(bccList);
    // 여럿이 함께 받고 그중 외부 주소가 있으면 Resend 한 번의 요청에 to/cc/bcc를 그대로 싣는다.
    // Resend는 headers에 직접 적은 To/Cc를 반영하지 않아, 수신자별로 쪼개 보내면 받은 사람에게
    // 참조가 보이지 않고 전체답장에서도 빠진다. (50은 Resend의 필드당 상한)
    const groupSend =
      !USE_SMTP &&
      seen.size > 1 &&
      [...seen].some((a) => !a.endsWith(`@${MAIL_DOMAIN.toLowerCase()}`)) &&
      [groupTo, groupCc, groupBcc].every((l) => l.length <= 50) &&
      groupTo.length > 0;

    // 열람 추적 id는 메일당 하나뿐이다. 누가 열었는지는 픽셀 URL에 실린 주소로 구분하므로
    // 수신자별 id를 만들어 미리 등록해 둘 필요가 없다 — 문서는 열람이 일어날 때 생긴다.
    // 한 번에 보내는 경우는 사본이 하나라 누가 열었는지 구분할 수 없다. 추적하지 않는다(빈 id).
    const trackId = groupSend ? "" : crypto.randomUUID();
    // 수신자별 발송 실패를 모았다가 마지막에 한 번에 보고한다. 첫 실패로 중단하면
    // 나머지 수신자에게 보낼 기회를 잃는다.
    const sendFailures: string[] = [];
    const delivered_: Delivery[] = [];
    let queueId: string | undefined;

    if (USE_SMTP) {
      // ── SMTP 모드: 발송 큐에 저장 (사내 에이전트가 처리) ──────
      const tenantDoc = await adminDb.collection("tenants").doc(fromEmail).get();
      if (!tenantDoc.exists) {
        return { ok: false, status: 403, error: "테넌트 설정을 찾을 수 없습니다." };
      }
      const tenant = tenantDoc.data()!;
      if (!tenant.smtp_host || !tenant.smtp_pass) {
        return { ok: false, status: 400, error: "SMTP 설정이 없습니다. 설정 → 연결 설정에서 입력해주세요." };
      }

      const jobId = crypto.randomUUID();
      const pixel = `<img src="${baseUrl}/api/track?id=${trackId}" width="1" height="1" style="display:none;border:0;" alt="" />`;
      const trackedHtml = (html ?? text ?? "") + pixel;

      // 첨부파일을 R2에 업로드 (base64를 Firestore에 직접 넣지 않음 — 1MB 제한 회피)
      // 데몬이 R2에서 내려받아 OneDrive에 영구 보관 후 SMTP 발송, R2는 발송 완료 후 삭제
      const smtpBucket = process.env.CF_R2_BUCKET ?? DEFAULT_BUCKET;
      const queueAttachments = attachments?.length
        ? await Promise.all(
            attachments.map(async (a) => {
              const filename = a.filename ?? "attachment";
              const contentType = a.content_type ?? "application/octet-stream";
              if (!a.content) return { filename, r2Key: null, contentType, size: 0 };
              const body = Uint8Array.from(atob(a.content), (c) => c.charCodeAt(0));
              const r2Key = `mailAttachments/${jobId}/${filename}`;
              await s3Put(r2Key, body, contentType, smtpBucket);
              return { filename, r2Key, contentType, size: body.byteLength };
            })
          )
        : [];

      const queued = await adminDb.collection("mailQueue").add({
        from,
        fromEmail,
        to: toStr,
        ...(ccStr ? { cc: ccStr } : {}),
        // 데몬이 bcc를 읽어 SMTP 봉투에 실어야 실제로 발송된다(데몬 미대응 시 무시됨).
        ...(bccStr ? { bcc: bccStr } : {}),
        subject,
        text: text ?? "",
        html: trackedHtml,
        attachments: queueAttachments,
        trackId,
        smtp: {
          host: tenant.smtp_host,
          port: Number(tenant.smtp_port ?? 587),
          secure: tenant.smtp_secure === true,
          user: tenant.smtp_user || fromEmail,
          pass: tenant.smtp_pass,
        },
        status: "pending",
        createdAt: sentAt,
        ...(ctx.source ? { source: ctx.source } : {}),
      });
      queueId = queued.id;
      for (const r of [...toL, ...ccList, ...bccList]) {
        if (r.trim()) delivered_.push({ recipient: bareAddress(r), via: "queue" });
      }
    } else {
      // ── Resend 모드 ───────────────────────────────────────
      // 수신자마다 픽셀 URL이 달라야 누가 열었는지 구분되므로, 사본도 수신자별로 만든다.
      const pixel = (addr: string) =>
        `<img src="${baseUrl}/api/track?id=${trackId}&addr=${encodeURIComponent(addr)}" width="1" height="1" style="display:none;border:0;" alt="" />`;

      const resendAttachments = (attachments ?? []).map((a) => ({
        filename: a.filename,
        content: a.content ? Buffer.from(a.content, "base64") : undefined,
      }));

      // 내부 주소는 Resend를 거치지 않고 수신자 받은편지함에 직접 넣는다. Resend로 @도메인에
      // 보내면 수신 워커가 같은 메일을 한 번 더 저장해 중복된다.
      // addr는 순수 주소(받은편지함 조회·알림·첨부 키용), recipient는 원본 문자열
      // (픽셀 addr= 값 — 보낸편지함 UI가 mail.to를 쪼개 만든 키와 같아야 열람 표시가 붙는다).
      const deliverInternal = async (addr: string, recipient: string) => {
        const mailId = crypto.randomUUID();
        const attachmentMeta: Record<string, unknown>[] = attachments?.length
          ? await uploadAttachmentsForRecipient(addr, mailId, attachments)
          : [];
        for (const l of links) {
          attachmentMeta.push({ name: l.name, contentType: l.contentType, size: l.size, url: l.url, large: true, expiresAt: l.expiresAt });
        }
        await adminDb.collection("mails").doc(mailId).set({
          id: mailId,
          // 실제 수신자가 보는 것과 같게 To/Cc 전체를 남긴다. 폴더 분류는 deliveredTo가 담당.
          to: toStr,
          ...(ccStr ? { cc: ccStr } : {}),
          from: fromEmail,
          subject,
          text: text ?? "",
          html: (html ?? text ?? "") + pixel(recipient),
          date: sentAt,
          read: false,
          attachments: attachmentMeta,
          createdAt: sentAt,
          deliveredTo: addr,
          ...(ctx.source ? { source: ctx.source } : {}),
        });
        notify(addr, { from: fromEmail, subject, date: sentAt, mailId, text }).catch(() => {});
      };

      const deliverExternal = async (recipient: string) => {
        const { error: sendError } = await resend!.emails.send({
          from,
          to: [recipient],
          subject,
          text: text ?? "",
          html: (html ?? text ?? "") + pixel(recipient),
          attachments: resendAttachments,
        });
        // Resend SDK는 API 오류를 throw하지 않고 error로 반환한다. 확인하지 않으면
        // 발송이 거부돼도 성공 응답이 나가고 보낸편지함에만 기록이 남는다.
        if (sendError) {
          sendFailures.push(`${recipient}: ${sendError.message ?? String(sendError)}`);
        }
      };

      // 받는사람·참조·숨은참조 전원에게 각자 사본을 보낸다. 예전에는 참조/숨은참조를 받는사람
      // 발송 요청에 얹어 보냈는데, 그러면 받는사람이 전부 내부 주소일 때 외부 발송 자체가
      // 일어나지 않아 외부 참조자에게 메일이 아예 가지 않았다. 반대로 외부 받는사람이 여럿이면
      // 그 수만큼 참조자에게 중복 발송됐다. 수신자 단위로 한 번씩 돌면 양쪽 다 사라진다.
      if (groupSend) {
        // 내부 주소도 여기 포함한다. 수신 워커가 일반 수신 메일로 저장하므로 직접 넣지 않는다.
        const { error: sendError } = await resend!.emails.send({
          from,
          to: groupTo,
          ...(groupCc.length ? { cc: groupCc } : {}),
          ...(groupBcc.length ? { bcc: groupBcc } : {}),
          subject,
          text: text ?? "",
          html: html ?? text ?? "",
          attachments: resendAttachments,
        });
        if (sendError) sendFailures.push(sendError.message ?? String(sendError));
        for (const r of [...groupTo, ...groupCc, ...groupBcc]) {
          delivered_.push({ recipient: bareAddress(r), via: "external" });
        }
      }

      const delivered = new Set<string>();
      for (const raw of groupSend ? [] : [...toL, ...ccList, ...bccList]) {
        const recipient = raw.trim();
        if (!recipient) continue;
        // 같은 사람이 받는사람엔 이름과 함께, 참조엔 주소만으로 적힐 수 있다. 중복 판정도
        // 순수 주소로 해야 그 경우 사본이 두 번 가지 않는다.
        const addr = bareAddress(recipient);
        const dedupeKey = addr.toLowerCase();
        if (delivered.has(dedupeKey)) continue;
        delivered.add(dedupeKey);
        if (addr.endsWith(`@${MAIL_DOMAIN}`)) {
          await deliverInternal(addr, recipient);
          delivered_.push({ recipient: addr, via: "internal" });
        } else {
          await deliverExternal(recipient);
          delivered_.push({ recipient: addr, via: "external" });
        }
      }
    }

    // 한 명이라도 실패했으면 성공 응답을 내지 않는다. 성공으로 응답하면 클라이언트가
    // 보낸편지함에 기록해 버려서, 도착하지 않은 메일이 보낸 것처럼 남는다.
    if (sendFailures.length > 0) {
      return { ok: false, status: 502, error: `발송 실패 — ${sendFailures.join(" / ")}` };
    }

    return {
      ok: true,
      delivered: delivered_,
      ...(queueId ? { queueId } : {}),
      sentMail: {
        to: toStr,
        ...(ccStr ? { cc: ccStr } : {}),
        ...(bccStr ? { bcc: bccStr } : {}),
        from: fromEmail,
        subject,
        text: text ?? "",
        html: html ?? text ?? "",
        attachmentNames,
        links,
        trackId,
      },
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    console.error("[send] 오류:", message);
    return { ok: false, status: 500, error: `발송 중 오류: ${message}` };
  }
}
