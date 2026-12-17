import { adminDb } from "@/lib/firebase-admin";
import { notify } from "@/lib/notify";
import { bareAddress, sendMailCore, toList, type LinkAttachment } from "@/lib/send-mail";
import { expireUploadsSoon, holdUploads, prepareAttachments, releaseUploads, type PreparedAttachments } from "@/lib/uploads";

// 예약 발송. 문서는 scheduledMails/{id} — Admin SDK 전용(클라이언트는 /api/scheduled 로만 접근).
// 매분 도는 Vercel Cron(/api/cron/scheduled)이 때가 된 것을 sendMailCore로 보낸다.
//
// 상태: pending → sending → (SMTP면 queued →) sent → 문서 삭제(보낸편지함에 기록한 뒤)
//                        └→ failed
// 중복 발송 방지: pending → sending 전환을 트랜잭션으로 선점한 실행만 발송한다. 발송 도중에
// 함수가 죽으면 자동 재시도하지 않고 실패로 돌려 사용자가 확인하게 한다(두 번 가는 것보다 낫다).
//
// dueAt: pending일 때만 발송 시각(ms), 그 밖에는 null. 범위 조회가 단일 필드 색인으로 끝나
// 복합 색인을 따로 만들지 않아도 된다.

const COLLECTION = "scheduledMails";
const USE_SMTP = process.env.MAIL_TRANSPORT === "smtp";
const MAIL_DOMAIN = process.env.NEXT_PUBLIC_MAIL_DOMAIN ?? "mdl.kr";
const MAX_AHEAD_MS = 90 * 24 * 60 * 60 * 1000;
const UPLOAD_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // 실패해도 다시 보낼 수 있게 예약 시각 뒤로 더 보관
const MAX_BODY_BYTES = 900_000; // Firestore 문서 상한(1MiB) 안쪽
const STALE_SENDING_MS = 10 * 60 * 1000; // 크론 maxDuration(300초)보다 넉넉히 길게

export type ScheduledStatus = "pending" | "sending" | "queued" | "sent" | "failed";

export interface ScheduledAttachment { id: string; name: string; size: number }

export interface ScheduledDoc {
  owner: string;
  fromName: string;
  baseUrl: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  html: string;
  /** 대체 본문(커넥터 예약만). 웹 작성 창은 html만 보낸다. */
  text?: string;
  /** 예약을 만든 경로(예: "claude-mcp"). 없으면 웹 작성 창. */
  source?: string;
  attachments: ScheduledAttachment[];
  sendAt: number;
  dueAt: number | null;
  status: ScheduledStatus;
  error?: string;
  createdAt: string;
  updatedAt: string;
  claimedAt?: number;
  /** SMTP 모드: mailQueue 문서 id. 사내 데몬의 처리 결과를 확인한다. */
  queueId?: string;
  /** 발송 뒤 보낸편지함에 남길 내용 */
  sent?: { to: string; cc?: string; bcc?: string; text: string; html: string; attachmentNames: string[]; links: LinkAttachment[]; trackId: string; at: string };
}

export class ScheduleError extends Error {
  constructor(message: string, readonly status = 400) { super(message); }
}

export interface ScheduleInput {
  to?: unknown; cc?: unknown; bcc?: unknown; subject?: unknown; html?: unknown;
  sendAt?: unknown; attachmentIds?: unknown; text?: unknown;
}

const col = () => adminDb.collection(COLLECTION);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean) : []);

function parseInput(owner: string, input: ScheduleInput) {
  if (!USE_SMTP && !owner.endsWith(`@${MAIL_DOMAIN}`)) throw new ScheduleError("권한 없음", 403);
  const to = strings(input.to);
  const cc = strings(input.cc);
  const bcc = strings(input.bcc);
  const subject = typeof input.subject === "string" ? input.subject.trim() : "";
  const html = typeof input.html === "string" ? input.html : "";
  if (!to.length || !subject) throw new ScheduleError("받는 사람과 제목을 입력해주세요.");
  const bad = [...to, ...cc, ...bcc].find((r) => !/^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/.test(bareAddress(r)));
  if (bad) throw new ScheduleError(`올바르지 않은 주소: ${bad}`);
  const text = typeof input.text === "string" ? input.text : "";
  if (Buffer.byteLength(html) + Buffer.byteLength(text) > MAX_BODY_BYTES) throw new ScheduleError("본문이 너무 커서 예약할 수 없습니다. 본문에 붙여넣은 이미지를 첨부파일로 바꿔주세요.");
  const sendAt = Number(input.sendAt);
  if (!Number.isFinite(sendAt) || sendAt <= Date.now()) throw new ScheduleError("예약 시각은 지금보다 뒤여야 합니다.");
  if (sendAt > Date.now() + MAX_AHEAD_MS) throw new ScheduleError("예약은 90일 이내로만 할 수 있습니다.");
  const attachmentIds = strings(input.attachmentIds);
  if (attachmentIds.length > 30) throw new ScheduleError("첨부는 30개까지 예약할 수 있습니다.");
  return { to, cc, bcc, subject, html, ...(text ? { text } : {}), sendAt, attachmentIds };
}

export async function createScheduled(owner: string, fromName: string, baseUrl: string, input: ScheduleInput, source?: string): Promise<string> {
  const { attachmentIds, ...fields } = parseInput(owner, input);
  const attachments = await holdUploads(owner.toLowerCase(), attachmentIds, fields.sendAt + UPLOAD_KEEP_MS);
  const now = new Date().toISOString();
  const doc: ScheduledDoc = { owner, fromName, baseUrl, ...fields, ...(source ? { source } : {}), attachments, dueAt: fields.sendAt, status: "pending", createdAt: now, updatedAt: now };
  const ref = await col().add(doc);
  return ref.id;
}

/** 남의 예약은 존재 여부도 드러내지 않는다. */
async function getOwned(tx: FirebaseFirestore.Transaction, ref: FirebaseFirestore.DocumentReference, owner: string): Promise<ScheduledDoc> {
  const d = (await tx.get(ref)).data() as ScheduledDoc | undefined;
  if (!d || d.owner !== owner) throw new ScheduleError("예약 메일을 찾을 수 없습니다. 이미 발송됐거나 취소됐을 수 있습니다.", 404);
  return d;
}

const EDITABLE: ScheduledStatus[] = ["pending", "failed"];
const BUSY_MESSAGE = "이미 발송이 시작돼 바꿀 수 없습니다.";

export async function updateScheduled(owner: string, id: string, fromName: string, baseUrl: string, input: ScheduleInput) {
  const { attachmentIds, ...fields } = parseInput(owner, input);
  const ref = col().doc(id);
  // 상태를 먼저 확인해 남의 예약·발송된 예약의 첨부 만료를 건드리지 않는다.
  const current = await adminDb.runTransaction((tx) => getOwned(tx, ref, owner));
  if (!EDITABLE.includes(current.status)) throw new ScheduleError(BUSY_MESSAGE, 409);
  const attachments = await holdUploads(owner.toLowerCase(), attachmentIds, fields.sendAt + UPLOAD_KEEP_MS);

  const removed = await adminDb.runTransaction(async (tx) => {
    const d = await getOwned(tx, ref, owner);
    if (!EDITABLE.includes(d.status)) throw new ScheduleError(BUSY_MESSAGE, 409);
    const next: ScheduledDoc = {
      owner, fromName, baseUrl, ...fields, attachments,
      ...(d.source ? { source: d.source } : {}),
      dueAt: fields.sendAt, status: "pending",
      createdAt: d.createdAt, updatedAt: new Date().toISOString(),
    };
    tx.set(ref, next);
    return d.attachments.map((a) => a.id).filter((x) => !attachmentIds.includes(x));
  });
  await releaseUploads(removed);
}

export async function cancelScheduled(owner: string, id: string) {
  const ref = col().doc(id);
  const d = await adminDb.runTransaction(async (tx) => {
    const d = await getOwned(tx, ref, owner);
    // sent는 보낸편지함 기록을 마친 클라이언트가 지우는 경우다.
    if (!EDITABLE.includes(d.status) && d.status !== "sent") throw new ScheduleError(BUSY_MESSAGE, 409);
    tx.delete(ref);
    return d;
  });
  if (d.status !== "sent") await releaseUploads(d.attachments.map((a) => a.id));
}

export async function listScheduled(owner: string) {
  const snap = await col().where("owner", "==", owner).get();
  return snap.docs
    .map((s) => {
      const { owner: _owner, fromName: _fromName, baseUrl: _baseUrl, dueAt: _dueAt, claimedAt: _claimedAt, queueId: _queueId, ...rest } = s.data() as ScheduledDoc;
      return { id: s.id, ...rest };
    })
    .sort((a, b) => a.sendAt - b.sendAt);
}

/** 서버가 이 사람의 메일함(mails 컬렉션)에 직접 쓸 수 있는지. SMTP 테넌트는 개인 Firestore를 따로 쓸 수 있다. */
async function serverOwnsMailbox(owner: string): Promise<boolean> {
  if (!USE_SMTP) return true;
  const t = await adminDb.collection("tenants").doc(owner).get();
  return t.data()?.firebase_client_config?.projectId === process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
}

/**
 * 발송이 끝난 예약을 보낸편지함에 남기고 예약 문서를 지운다. 서버가 메일함에 쓸 수 없으면
 * sent 상태로 남겨 두고, 앱이 열릴 때 클라이언트가 기록한 뒤 지운다(lib/scheduled).
 * 문서 id를 예약 id와 같게 해 어느 쪽이 몇 번 써도 한 건이다.
 */
async function recordSent(id: string, d: ScheduledDoc) {
  if (!d.sent || !(await serverOwnsMailbox(d.owner))) return;
  const s = d.sent;
  await adminDb.collection("mails").doc(id).set({
    id,
    to: s.to,
    ...(s.cc ? { cc: s.cc } : {}),
    ...(s.bcc ? { bcc: s.bcc } : {}),
    from: d.owner,
    subject: d.subject,
    text: s.text,
    html: s.html,
    date: s.at,
    createdAt: s.at,
    read: true,
    type: "sent",
    attachments: [
      ...s.attachmentNames.filter((n) => !s.links.some((l) => l.name === n)).map((name) => ({ name })),
      ...s.links.map((l) => ({ name: l.name, size: l.size, url: l.url, large: true, expiresAt: l.expiresAt })),
    ],
    ...(s.trackId ? { trackId: s.trackId } : {}),
    ...(d.source ? { source: d.source } : {}),
  });
  await col().doc(id).delete();
}

/** 실패를 남기고 알린다 — 앱의 예약함 표시 + 받은편지함 안내 메일 + 푸시·알림 메일. */
async function markFailed(id: string, d: ScheduledDoc, error: string) {
  await col().doc(id).update({ status: "failed", dueAt: null, error, updatedAt: new Date().toISOString() });
  try {
    const now = new Date().toISOString();
    const when = new Date(d.sendAt).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
    const subject = `[예약 발송 실패] ${d.subject}`;
    const text = `예약한 메일을 보내지 못했습니다.\n\n제목: ${d.subject}\n받는 사람: ${d.to.join(", ")}\n예약 시각: ${when}\n사유: ${error}\n\n메일함의 '예약 메일함'에서 확인하고 다시 보내거나 취소해주세요.`;
    let mailId: string | undefined;
    if (await serverOwnsMailbox(d.owner)) {
      const ref = adminDb.collection("mails").doc();
      mailId = ref.id;
      await ref.set({
        id: ref.id, to: d.owner, deliveredTo: d.owner, from: d.owner, subject, text,
        html: `<div style="white-space:pre-wrap">${text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")}</div>`,
        date: now, createdAt: now, read: false, attachments: [], source: "scheduled",
      });
    }
    await notify(d.owner, { from: d.owner, subject, date: now, mailId, text });
  } catch (e) {
    console.error(`[scheduled] ${id} 실패 알림 오류:`, e);
  }
}

/**
 * 예약 하나를 지금 보낸다. 선점하지 못하면(아직 때가 아니거나 다른 실행이 가져감) 아무것도 하지 않는다.
 * force는 사용자가 "지금 보내기"를 누른 경우 — 시각과 무관하고 실패한 것도 다시 보낸다.
 */
export async function dispatchScheduled(id: string, opts: { force?: boolean; owner?: string } = {}): Promise<{ claimed: boolean; error?: string }> {
  const ref = col().doc(id);
  const d = await adminDb.runTransaction(async (tx) => {
    const d = (await tx.get(ref)).data() as ScheduledDoc | undefined;
    if (!d || (opts.owner && d.owner !== opts.owner)) return null;
    const due = d.status === "pending" && d.sendAt <= Date.now();
    if (!(due || (opts.force && EDITABLE.includes(d.status)))) return null;
    tx.update(ref, { status: "sending", dueAt: null, claimedAt: Date.now() });
    return d;
  });
  if (!d) return { claimed: false };

  let prepared: PreparedAttachments = { attachments: [], links: [], inlineIds: [] };
  let result: Awaited<ReturnType<typeof sendMailCore>>;
  try {
    const ids = d.attachments.map((a) => a.id);
    if (ids.length) prepared = await prepareAttachments(d.owner.toLowerCase(), ids, d.baseUrl);
    result = await sendMailCore(
      { fromEmail: d.owner, fromName: d.fromName, baseUrl: d.baseUrl, source: d.source ?? "scheduled" },
      { to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text ?? "", html: d.html, attachments: prepared.attachments, links: prepared.links }
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await markFailed(id, d, message);
    return { claimed: true, error: message };
  }
  if (!result.ok) {
    const message = result.status === 502 ? `${result.error} (일부 수신자에게는 이미 갔을 수 있으니 확인 후 다시 보내세요)` : result.error;
    await markFailed(id, d, message);
    return { claimed: true, error: message };
  }

  // 여기부터는 이미 발송됐다. 기록에 실패해도 failed로 돌리지 않는다 — 다시 보내게 되면 중복이다.
  try {
    const m = result.sentMail;
    const sent: ScheduledDoc["sent"] = {
      to: toList(m.to).join(", "), ...(m.cc ? { cc: m.cc } : {}), ...(m.bcc ? { bcc: m.bcc } : {}),
      text: m.text, html: m.html, attachmentNames: m.attachmentNames, links: m.links, trackId: m.trackId,
      at: new Date().toISOString(),
    };
    const status: ScheduledStatus = result.queueId ? "queued" : "sent";
    // 본문을 두 벌 두면 문서 상한을 넘을 수 있어 원래 html은 비운다.
    await ref.update({ status, sent, html: "", text: "", ...(result.queueId ? { queueId: result.queueId } : {}) });
    await expireUploadsSoon(prepared.inlineIds);
    if (status === "sent") await recordSent(id, { ...d, status, sent });
  } catch (e) {
    console.error(`[scheduled] ${id} 발송 후 기록 오류:`, e);
  }
  return { claimed: true };
}

/** 사내 데몬의 처리 결과(mailQueue.status)를 예약에 반영한다. */
async function settleQueued(id: string, d: ScheduledDoc) {
  const q = d.queueId ? (await adminDb.collection("mailQueue").doc(d.queueId).get()).data() : undefined;
  // 문서가 없으면 데몬이 처리하고 치운 것으로 본다.
  if (q?.status === "failed") {
    // 본문은 sent에 옮겨 뒀으므로 되돌려 놓아야 수정·재발송할 수 있다.
    await col().doc(id).update({ html: d.sent?.html ?? "", text: d.sent?.text ?? "" });
    await markFailed(id, d, String(q.error ?? "회사 PC에서 SMTP 발송에 실패했습니다."));
  } else if (!q || q.status === "sent") {
    await col().doc(id).update({ status: "sent" });
    await recordSent(id, { ...d, status: "sent" });
  }
}

/** 크론이 매분 부른다. */
export async function runScheduler(budgetMs = 200_000) {
  const startedAt = Date.now();
  let sent = 0;
  let failed = 0;

  const due = await col().where("dueAt", "<=", Date.now()).orderBy("dueAt").limit(30).get();
  for (const s of due.docs) {
    if (Date.now() - startedAt > budgetMs) break; // 남은 것은 다음 분에
    try {
      const r = await dispatchScheduled(s.id);
      if (r.error) failed++;
      else if (r.claimed) sent++;
    } catch (e) {
      console.error(`[scheduled] ${s.id} 처리 오류:`, e);
    }
  }

  const open = await col().where("status", "in", ["sending", "queued"]).limit(100).get();
  for (const s of open.docs) {
    const d = s.data() as ScheduledDoc;
    try {
      if (d.status === "queued") await settleQueued(s.id, d);
      else if ((d.claimedAt ?? 0) < Date.now() - STALE_SENDING_MS) {
        await markFailed(s.id, d, "발송 도중 중단돼 결과를 알 수 없습니다. 받는 사람에게 도착했는지 확인한 뒤 다시 보내세요.");
        failed++;
      }
    } catch (e) {
      console.error(`[scheduled] ${s.id} 상태 확인 오류:`, e);
    }
  }
  return { sent, failed };
}
