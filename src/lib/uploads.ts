import { FieldValue } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase-admin";
import { s3Get, s3Put } from "@/lib/attachment-storage";
import { presignUrl, s3Delete, s3Head } from "@/lib/presign";
import type { LinkAttachment, SendAttachment } from "@/lib/send-mail";

// 첨부 업로드와 대용량 첨부.
// - 클라이언트(브라우저·curl)가 서명 URL로 스토리지에 직접 올리고, 발송할 때는 uploadId만 넘긴다.
//   서버를 거치는 요청 본문이 작아 Vercel 본문 상한(4.5MB)에 걸리지 않는다.
// - 발송 시 작은 파일은 지금처럼 메일에 직접 첨부하고, 합계가 INLINE_LIMIT_BYTES를 넘으면
//   큰 파일부터 "대용량 첨부" 다운로드 링크로 바꾼다. 링크는 BIGFILE_TTL_DAYS 뒤 만료되고
//   매일 도는 정리 작업(/api/cron/cleanup)이 스토리지 객체를 지운다.
// 문서: uploads/{uploadId}, bigFiles/{linkId} — Admin SDK 전용.
// 객체 키: uploads/{owner}/{uploadId}/{filename}

// 한 번의 PUT으로 올릴 수 있는 상한: R2·B2 모두 5GB(10진). 이보다 크면 분할 업로드가 필요하다.
export const MAX_UPLOAD_BYTES = 5_000_000_000;
export const MAX_UPLOAD_LABEL = "5GB";
export const INLINE_LIMIT_BYTES = 20 * 1024 * 1024; // 메일에 직접 싣는 첨부 합계
export const BIGFILE_TTL_DAYS = 7;
const PUT_TTL_SEC = 60 * 60;
const UNUSED_TTL_MS = 24 * 60 * 60 * 1000; // 올리고 안 쓴 업로드
const USED_INLINE_TTL_MS = 60 * 60 * 1000; // 직접 첨부로 쓰인 업로드는 발송 때 복사되므로 곧 지운다
const DAY_MS = 24 * 60 * 60 * 1000;

export class UploadError extends Error {}

export function sanitizeFilename(raw: string): string {
  // 스토리지 키에 그대로 들어가므로 경로 구분자·제어문자를 없앤다.
  return raw.replace(/[\\/\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 200);
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024 * 1024) return `${(n / 1024 / 1024 / 1024).toFixed(1)}GB`;
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)}MB`;
  return `${Math.max(1, Math.round(n / 1024))}KB`;
}

export async function createUpload(owner: string, filename: string, size: number, contentType: string) {
  const name = sanitizeFilename(filename);
  if (!name) throw new UploadError("filename이 필요합니다.");
  if (!Number.isFinite(size) || size <= 0) throw new UploadError("size(바이트)가 필요합니다.");
  if (size > MAX_UPLOAD_BYTES) throw new UploadError(`파일당 최대 ${MAX_UPLOAD_LABEL}까지 올릴 수 있습니다.`);
  const ref = adminDb.collection("uploads").doc();
  const key = `uploads/${owner}/${ref.id}/${name}`;
  await ref.set({
    owner,
    key,
    filename: name,
    contentType: contentType || "application/octet-stream",
    declaredSize: size,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + UNUSED_TTL_MS,
    usedAt: null,
    deletedAt: null,
  });
  return { uploadId: ref.id, key, putUrl: await presignUrl("PUT", key, PUT_TTL_SEC), expiresIn: PUT_TTL_SEC, filename: name };
}

/** 요청 본문으로 받은 작은 파일(base64 첨부)을 업로드로 저장한다. 예약 발송은 ID만 보관하기 때문이다. */
export async function storeUpload(owner: string, filename: string, bytes: Uint8Array, contentType: string): Promise<string> {
  const u = await createUpload(owner, filename, bytes.length, contentType);
  await s3Put(u.key, bytes, contentType);
  return u.uploadId;
}

interface UploadMeta { id: string; key: string; filename: string; contentType: string; size: number }

async function loadUploads(owner: string, ids: string[]): Promise<UploadMeta[]> {
  const metas: UploadMeta[] = [];
  for (const id of [...new Set(ids)]) {
    if (!id || id.includes("/")) throw new UploadError(`올바르지 않은 업로드 ID: ${id}`);
    const snap = await adminDb.collection("uploads").doc(id).get();
    const u = snap.data();
    // 남의 업로드는 존재 여부도 드러내지 않는다.
    if (!snap.exists || u?.owner !== owner) throw new UploadError(`업로드를 찾을 수 없습니다: ${id}`);
    if (u.deletedAt || Date.now() > u.expiresAt) throw new UploadError(`업로드가 만료됐습니다: ${u.filename} — 다시 올려주세요.`);
    const head = await s3Head(u.key);
    if (!head) throw new UploadError(`아직 파일이 올라오지 않았습니다: ${u.filename} — 업로드 URL로 PUT 했는지 확인하세요.`);
    if (head.size > MAX_UPLOAD_BYTES) throw new UploadError(`${u.filename}: ${MAX_UPLOAD_LABEL}를 넘습니다.`);
    metas.push({ id, key: u.key, filename: u.filename, contentType: u.contentType || head.contentType, size: head.size });
  }
  return metas;
}

export interface PreparedAttachments {
  /** 메일에 직접 싣는 첨부(base64) */
  attachments: SendAttachment[];
  /** 대용량 다운로드 링크로 보내는 첨부 */
  links: LinkAttachment[];
  inlineIds: string[];
}

/**
 * 업로드 ID들을 발송 준비 상태로 만든다. 작은 파일부터 합계 INLINE_LIMIT_BYTES까지 직접 첨부,
 * 나머지는 대용량 링크(BIGFILE_TTL_DAYS일 유효)로 바꾼다.
 */
export async function prepareAttachments(owner: string, ids: string[], origin: string): Promise<PreparedAttachments> {
  const metas = await loadUploads(owner, ids);
  const sorted = [...metas].sort((a, b) => a.size - b.size);
  let inlineTotal = 0;
  const inline: UploadMeta[] = [];
  const large: UploadMeta[] = [];
  for (const m of sorted) {
    if (inlineTotal + m.size <= INLINE_LIMIT_BYTES) { inline.push(m); inlineTotal += m.size; }
    else large.push(m);
  }

  const attachments: SendAttachment[] = [];
  for (const m of inline) {
    const res = await s3Get(m.key);
    if (!res.ok) throw new UploadError(`${m.filename}: 스토리지에서 읽지 못했습니다 (${res.status})`);
    attachments.push({ filename: m.filename, content: Buffer.from(await res.arrayBuffer()).toString("base64"), content_type: m.contentType });
  }

  const links: LinkAttachment[] = [];
  const expiresAt = Date.now() + BIGFILE_TTL_DAYS * DAY_MS;
  for (const m of large) {
    const ref = adminDb.collection("bigFiles").doc();
    await ref.set({
      owner,
      uploadId: m.id,
      key: m.key,
      name: m.filename,
      size: m.size,
      contentType: m.contentType,
      createdAt: new Date().toISOString(),
      expiresAt,
      downloads: 0,
    });
    // 객체는 링크가 만료될 때까지 남겨 둔다(같은 업로드를 여러 번 보내면 가장 늦은 만료까지).
    await adminDb.collection("uploads").doc(m.id).update({
      expiresAt: Math.max(expiresAt, (await adminDb.collection("uploads").doc(m.id).get()).data()?.expiresAt ?? 0),
      usedAt: new Date().toISOString(),
    });
    links.push({ id: ref.id, name: m.filename, size: m.size, contentType: m.contentType, url: `${origin}/f/${ref.id}`, expiresAt });
  }

  return { attachments, links, inlineIds: inline.map((m) => m.id) };
}

/** 직접 첨부로 쓰인 업로드는 발송 때 복사됐으므로 곧 지워지게 만료를 당긴다. */
export async function markInlineUploadsUsed(ids: string[]) {
  const now = new Date().toISOString();
  await Promise.all(
    ids.map(async (id) => {
      const ref = adminDb.collection("uploads").doc(id);
      const cur = (await ref.get()).data()?.expiresAt ?? 0;
      // 이미 대용량 링크로도 쓰인 업로드라면 링크 만료를 줄이지 않는다.
      await ref.update({ usedAt: now, expiresAt: Math.max(cur > Date.now() + UNUSED_TTL_MS ? cur : 0, Date.now() + USED_INLINE_TTL_MS) });
    })
  ).catch(() => {});
}

// ── 예약 발송용 보관 ─────────────────────────────────────────

/** 예약 메일의 첨부를 until까지 지우지 않게 잡아 둔다. */
export async function holdUploads(owner: string, ids: string[], until: number) {
  const metas = await loadUploads(owner, ids);
  for (const m of metas) {
    const ref = adminDb.collection("uploads").doc(m.id);
    const cur = (await ref.get()).data()?.expiresAt ?? 0;
    await ref.update({ expiresAt: Math.max(cur, until) });
  }
  return metas.map((m) => ({ id: m.id, name: m.filename, size: m.size }));
}

/** 예약에서 빠진 첨부를 평소의 "안 쓴 업로드" 만료로 되돌린다. 이미 발송에 쓰인 것은 링크가 살아 있어야 하므로 둔다. */
export async function releaseUploads(ids: string[]) {
  await Promise.all(
    ids.map(async (id) => {
      const ref = adminDb.collection("uploads").doc(id);
      const u = (await ref.get()).data();
      if (u && !u.usedAt && !u.deletedAt) await ref.update({ expiresAt: Date.now() + UNUSED_TTL_MS });
    })
  ).catch(() => {});
}

/** 직접 첨부로 발송을 마친 업로드는 메일에 복사됐으므로 곧 지운다. */
export async function expireUploadsSoon(ids: string[]) {
  await Promise.all(
    ids.map((id) => adminDb.collection("uploads").doc(id).update({ expiresAt: Date.now() + USED_INLINE_TTL_MS }))
  ).catch(() => {});
}

// ── 공개 다운로드 ───────────────────────────────────────────

export interface BigFileView { name: string; size: number; contentType: string; expiresAt: number; expired: boolean; daysLeft: number; owner: string }

export async function getBigFile(id: string): Promise<(BigFileView & { key: string }) | null> {
  if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return null;
  const snap = await adminDb.collection("bigFiles").doc(id).get();
  if (!snap.exists) return null;
  const v = snap.data()!;
  const now = Date.now();
  return { name: v.name, size: v.size, contentType: v.contentType, expiresAt: v.expiresAt, expired: now > v.expiresAt, daysLeft: Math.max(0, Math.ceil((v.expiresAt - now) / DAY_MS)), owner: v.owner, key: v.key };
}

export async function countDownload(id: string) {
  await adminDb.collection("bigFiles").doc(id).update({ downloads: FieldValue.increment(1), lastDownloadAt: new Date().toISOString() }).catch(() => {});
}

// ── 정리 ────────────────────────────────────────────────────

/** 만료된 업로드 객체를 지운다. 매일 크론이 부른다. */
export async function cleanupExpiredUploads(limit = 300): Promise<{ deleted: number; failed: number }> {
  const snap = await adminDb.collection("uploads").where("expiresAt", "<", Date.now()).limit(limit).get();
  let deleted = 0;
  let failed = 0;
  for (const d of snap.docs) {
    const u = d.data();
    if (u.deletedAt) continue;
    try {
      await s3Delete(u.key);
      await d.ref.update({ deletedAt: new Date().toISOString(), expiresAt: Number.MAX_SAFE_INTEGER });
      deleted++;
    } catch (e) {
      failed++;
      console.error(`[cleanup] ${u.key} 삭제 실패:`, e);
    }
  }
  return { deleted, failed };
}
