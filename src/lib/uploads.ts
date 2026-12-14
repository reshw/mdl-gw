import { adminDb } from "@/lib/firebase-admin";
import { s3Get } from "@/lib/attachment-storage";
import { presignUrl, s3Head } from "@/lib/presign";
import type { SendAttachment } from "@/lib/send-mail";

// 첨부 업로드 예약. 클라이언트(브라우저·curl)가 서명 URL로 스토리지에 직접 올리고,
// 발송할 때는 파일 내용 대신 uploadId만 넘긴다. 서버를 거치는 요청 본문이 작아져
// Vercel 본문 상한(4.5MB)에 걸리지 않는다.
// 문서: uploads/{uploadId} — Admin SDK 전용. 객체 키: uploads/{owner}/{uploadId}/{filename}

// 지금은 일반 첨부로 실어 보낼 수 있는 크기까지만 받는다. 더 큰 파일은 대용량 링크(P2)에서.
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
export const MAX_SEND_TOTAL_BYTES = 25 * 1024 * 1024;
const PUT_TTL_SEC = 30 * 60;
const UPLOAD_TTL_MS = 24 * 60 * 60 * 1000;

export class UploadError extends Error {}

export function sanitizeFilename(raw: string): string {
  // 스토리지 키에 그대로 들어가므로 경로 구분자·제어문자를 없앤다.
  return raw.replace(/[\\/\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 200);
}

export async function createUpload(owner: string, filename: string, size: number, contentType: string) {
  const name = sanitizeFilename(filename);
  if (!name) throw new UploadError("filename이 필요합니다.");
  if (!Number.isFinite(size) || size <= 0) throw new UploadError("size(바이트)가 필요합니다.");
  if (size > MAX_UPLOAD_BYTES) {
    throw new UploadError(`파일당 최대 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB까지 첨부할 수 있습니다. (더 큰 파일은 대용량 링크 기능 준비 중)`);
  }
  const ref = adminDb.collection("uploads").doc();
  const key = `uploads/${owner}/${ref.id}/${name}`;
  await ref.set({
    owner,
    key,
    filename: name,
    contentType: contentType || "application/octet-stream",
    declaredSize: size,
    createdAt: new Date().toISOString(),
    expiresAt: Date.now() + UPLOAD_TTL_MS,
    usedAt: null,
  });
  return { uploadId: ref.id, key, putUrl: await presignUrl("PUT", key, PUT_TTL_SEC), expiresIn: PUT_TTL_SEC, filename: name };
}

/**
 * 업로드 ID들을 발송용 첨부로 바꾼다. 소유자·만료·실제 업로드 여부·크기를 확인하고
 * 스토리지에서 내용을 읽어 온다.
 */
export async function resolveUploads(owner: string, ids: string[]): Promise<{ attachments: SendAttachment[]; ids: string[] }> {
  const unique = [...new Set(ids)];
  let total = 0;
  const metas = [];
  for (const id of unique) {
    if (!id || id.includes("/")) throw new UploadError(`올바르지 않은 업로드 ID: ${id}`);
    const snap = await adminDb.collection("uploads").doc(id).get();
    const u = snap.data();
    // 남의 업로드는 존재 여부도 드러내지 않는다.
    if (!snap.exists || u?.owner !== owner) throw new UploadError(`업로드를 찾을 수 없습니다: ${id}`);
    if (Date.now() > u.expiresAt) throw new UploadError(`업로드가 만료됐습니다(24시간): ${u.filename} — 다시 올려주세요.`);
    const head = await s3Head(u.key);
    if (!head) throw new UploadError(`아직 파일이 올라오지 않았습니다: ${u.filename} — 업로드 URL로 PUT 했는지 확인하세요.`);
    if (head.size > MAX_UPLOAD_BYTES) throw new UploadError(`${u.filename}: 파일이 ${MAX_UPLOAD_BYTES / 1024 / 1024}MB를 넘습니다.`);
    total += head.size;
    if (total > MAX_SEND_TOTAL_BYTES) throw new UploadError(`첨부 합계가 ${MAX_SEND_TOTAL_BYTES / 1024 / 1024}MB를 넘습니다.`);
    metas.push({ id, key: u.key as string, filename: u.filename as string, contentType: (u.contentType as string) || head.contentType });
  }

  const attachments: SendAttachment[] = [];
  for (const m of metas) {
    const res = await s3Get(m.key);
    if (!res.ok) throw new UploadError(`${m.filename}: 스토리지에서 읽지 못했습니다 (${res.status})`);
    const buf = Buffer.from(await res.arrayBuffer());
    attachments.push({ filename: m.filename, content: buf.toString("base64"), content_type: m.contentType });
  }
  return { attachments, ids: metas.map((m) => m.id) };
}

export async function markUploadsUsed(ids: string[]) {
  const now = new Date().toISOString();
  await Promise.all(ids.map((id) => adminDb.collection("uploads").doc(id).update({ usedAt: now }).catch(() => {})));
}
