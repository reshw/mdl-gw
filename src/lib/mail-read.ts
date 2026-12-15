import { adminDb } from "@/lib/firebase-admin";
import { s3Get } from "@/lib/attachment-storage";
import { presignDownload } from "@/lib/presign";

// Claude 커넥터의 받은편지함 읽기(mail.read 권한). Admin SDK로 읽되, 소유권은 여기서 직접 확인한다:
// 받은 메일 = deliveredTo가 본인, 보낸 메일 = from이 본인이고 type "sent".
// SMTP 테넌트는 메일이 테넌트 개인 DB에 있어 이 경로로 읽지 않는다(호출부에서 막는다).

export type ReadFolder = "inbox" | "sent" | "spam" | "trash";

export interface MailSummary {
  id: string;
  folder: ReadFolder;
  from: string;
  to: string;
  cc?: string;
  subject: string;
  date: string;
  read: boolean;
  attachments: number;
  preview: string;
  labels?: string[];
}

export interface SearchOpts {
  folder?: ReadFolder;
  query?: string;
  from?: string;
  unreadOnly?: boolean;
  hasAttachment?: boolean;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
}

const LIST_FIELDS = ["from", "to", "cc", "subject", "date", "createdAt", "read", "trash", "spam", "type", "attachments", "labels", "deliveredTo", "text"];

function folderOf(m: Record<string, unknown>): ReadFolder {
  if (m.trash) return "trash";
  if (m.spam) return "spam";
  return m.type === "sent" ? "sent" : "inbox";
}

function timeOf(m: Record<string, unknown>): number {
  const t = Date.parse(String(m.date || m.createdAt || ""));
  return Number.isNaN(t) ? 0 : t;
}

export async function searchMails(email: string, o: SearchOpts): Promise<{ total: number; items: MailSummary[] }> {
  const folder = o.folder ?? "inbox";
  // 받은 메일과 보낸 메일은 소유 필드가 달라 따로 읽는다. 본문은 목록 미리보기·검색용 text만.
  const field = folder === "sent" ? "from" : "deliveredTo";
  const snap = await adminDb.collection("mails").where(field, "==", email).select(...LIST_FIELDS).get();
  const q = o.query?.trim().toLowerCase();
  const from = o.from?.trim().toLowerCase();
  const since = o.since ? Date.parse(o.since) : null;
  // 종료일은 그 날의 끝까지 포함한다.
  const until = o.until ? Date.parse(o.until) + (/^\d{4}-\d{2}-\d{2}$/.test(o.until) ? 86_400_000 - 1 : 0) : null;

  const rows = snap.docs
    .map((d) => ({ ...(d.data() as Record<string, unknown>), id: d.id }) as Record<string, unknown> & { id: string })
    .filter((m) => {
      if (folderOf(m) !== folder) return false;
      if (folder === "sent" && m.deliveredTo) return false; // 내부 발송 사본(수신자 몫)은 보낸 메일이 아니다
      if (o.unreadOnly && m.read) return false;
      const atts = (m.attachments as unknown[] | undefined) ?? [];
      if (o.hasAttachment === true && !atts.length) return false;
      if (o.hasAttachment === false && atts.length) return false;
      if (from && !String(m.from ?? "").toLowerCase().includes(from)) return false;
      const t = timeOf(m);
      if (since !== null && !Number.isNaN(since) && t < since) return false;
      if (until !== null && !Number.isNaN(until) && t > until) return false;
      if (q) {
        const hay = `${m.subject ?? ""}\n${m.from ?? ""}\n${m.to ?? ""}\n${m.text ?? ""}`.toLowerCase();
        if (!q.split(/\s+/).every((w) => hay.includes(w))) return false;
      }
      return true;
    })
    .sort((a, b) => timeOf(b) - timeOf(a));

  const limit = Math.min(Math.max(o.limit ?? 20, 1), 50);
  const offset = Math.max(o.offset ?? 0, 0);
  return {
    total: rows.length,
    items: rows.slice(offset, offset + limit).map((m) => ({
      id: m.id,
      folder: folderOf(m),
      from: String(m.from ?? ""),
      to: String(m.to ?? ""),
      ...(m.cc ? { cc: String(m.cc) } : {}),
      subject: String(m.subject ?? ""),
      date: new Date(timeOf(m)).toISOString(),
      read: !!m.read,
      attachments: ((m.attachments as unknown[] | undefined) ?? []).length,
      preview: String(m.text ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
      ...(Array.isArray(m.labels) && m.labels.length ? { labels: m.labels as string[] } : {}),
    })),
  };
}

/** 소유권을 확인하고 메일 문서를 돌려준다. 남의 메일이면 null(존재 여부도 알리지 않는다). */
export async function getOwnedMail(email: string, id: string): Promise<(Record<string, unknown> & { id: string }) | null> {
  if (!id || id.includes("/")) return null;
  const snap = await adminDb.collection("mails").doc(id).get();
  const m = snap.data();
  if (!snap.exists || !m) return null;
  const mine = m.deliveredTo === email || (m.type === "sent" && m.from === email && !m.deliveredTo);
  return mine ? { id: snap.id, ...m } : null;
}

export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, t) => (t.replace(/<[^>]+>/g, "").trim() === href ? href : `${t} (${href})`))
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 본문 텍스트. 워커가 큰 본문을 R2로 뺀 경우(htmlR2Key)는 거기서 읽는다. */
export async function mailBodyText(m: Record<string, unknown>): Promise<string> {
  if (typeof m.htmlR2Key === "string" && m.htmlR2Key) {
    const res = await s3Get(m.htmlR2Key).catch(() => null);
    if (res?.ok) return htmlToText(await res.text());
  }
  const text = typeof m.text === "string" ? m.text.trim() : "";
  if (text) return text;
  return htmlToText(typeof m.html === "string" ? m.html : "");
}

export interface AttachmentView { name: string; size?: number; content_type?: string; download_url?: string; note?: string }

/** 첨부 목록. 스토리지에 있는 파일은 15분짜리 내려받기 주소를 붙인다. */
export async function attachmentViews(m: Record<string, unknown>): Promise<AttachmentView[]> {
  const list = (m.attachments as Record<string, unknown>[] | undefined) ?? [];
  return Promise.all(
    list.map(async (a) => {
      const name = String(a.name ?? "attachment");
      const base: AttachmentView = { name, ...(typeof a.size === "number" ? { size: a.size } : {}), ...(a.contentType ? { content_type: String(a.contentType) } : {}) };
      if (a.failed) return { ...base, note: "수신 중 저장 실패 — 내려받을 수 없음" };
      if (a.skipped) return { ...base, note: "25MB 초과로 받지 못함" };
      if (typeof a.url === "string" && a.url) {
        const expired = typeof a.expiresAt === "number" && Date.now() > a.expiresAt;
        return { ...base, ...(expired ? { note: "대용량 링크 만료" } : { download_url: a.url }) };
      }
      if (typeof a.r2Key === "string" && a.r2Key) return { ...base, download_url: await presignDownload(a.r2Key, name, 900) };
      return { ...base, note: "파일 없음" };
    })
  );
}

export async function setRead(ids: string[], email: string, read: boolean): Promise<{ updated: string[]; missing: string[] }> {
  const updated: string[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const m = await getOwnedMail(email, id);
    if (!m) { missing.push(id); continue; }
    const patch: Record<string, unknown> = { read };
    if (read && !m.firstReadAt) patch.firstReadAt = new Date().toISOString();
    await adminDb.collection("mails").doc(id).update(patch);
    updated.push(id);
  }
  return { updated, missing };
}
