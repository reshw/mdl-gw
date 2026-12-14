import { NextRequest, NextResponse } from "next/server";
import { adminAuth, adminDb } from "@/lib/firebase-admin";
import { authenticateToken, consumeSendQuota, LIMIT_PER_MINUTE, LIMIT_RECIPIENTS_PER_DAY, type McpPrincipal } from "@/lib/mcp-tokens";
import { bareAddress, sendMailCore, type SendAttachment } from "@/lib/send-mail";
import { CORS_HEADERS, originOf } from "@/lib/oauth";
import { BIGFILE_TTL_DAYS, createUpload, formatBytes, INLINE_LIMIT_BYTES, markInlineUploadsUsed, MAX_UPLOAD_BYTES, MAX_UPLOAD_LABEL, prepareAttachments, UploadError, type PreparedAttachments } from "@/lib/uploads";

// Mailer 원격 MCP 서버 (Streamable HTTP, 무상태 JSON 응답).
// 주소: https://<게이트웨이>/mcp (/api/mcp 도 같음)
// 인증: OAuth 2.1(claude.ai·데스크톱·Claude Code 커넥터 표준) 또는 설정 화면의 개인 토큰.
// 발신자는 토큰이 정한다 — 도구 입력에는 from이 없다.

export const maxDuration = 60;

const SERVER_INFO = { name: "mailer", version: "1.0.0" };
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const USE_SMTP = process.env.MAIL_TRANSPORT === "smtp";
const SOURCE = "claude-mcp";

// 서버리스 요청 본문 상한(약 4.5MB)에 base64 부풀림(×1.34)과 JSON 여유를 감안한 첨부 합계 상한.
const MAX_ATTACH_TOTAL_BYTES = 3 * 1024 * 1024;
const MAX_ATTACH_COUNT = 5;
const MAX_RECIPIENTS = 50;
const MAX_SUBJECT = 300;
const MAX_BODY_CHARS = 500_000;

const EMAIL_RE = /^[^\s@<>",;]+@[^\s@<>",;]+\.[^\s@<>",;]+$/;

// ── 도구 정의 ───────────────────────────────────────────────

const RECIPIENT_PROPS = {
  to: { type: "array", items: { type: "string" }, minItems: 1, description: "받는 사람 주소 목록. 'name@example.com' 또는 '이름 <name@example.com>'." },
  cc: { type: "array", items: { type: "string" }, description: "참조" },
  bcc: { type: "array", items: { type: "string" }, description: "숨은참조 (수신자에게 보이지 않음)" },
  subject: { type: "string", description: "제목" },
  text: { type: "string", description: "본문(일반 텍스트). html을 주지 않으면 줄바꿈을 살려 HTML로 변환해 보낸다." },
  html: { type: "string", description: "본문(HTML). 주면 text 대신 사용되고, text는 대체 본문이 된다." },
};

const TOOLS = [
  {
    name: "send_mail",
    description:
      "메일을 즉시 발송한다. 보내는 사람은 이 커넥터를 발급받은 본인 주소로 고정이다. " +
      "받는 사람이 같은 도메인 내부 주소면 상대 받은편지함에 바로 저장되고 푸시가 간다. 외부 주소면 SMTP/Resend로 나간다. " +
      "발송은 되돌릴 수 없으니 사용자가 내용·수신자를 확인했을 때만 호출하고, 확신이 없으면 create_draft를 쓴다.",
    inputSchema: {
      type: "object",
      properties: {
        ...RECIPIENT_PROPS,
        attachments: {
          type: "array",
          maxItems: MAX_ATTACH_COUNT,
          description: `작은 첨부를 본문에 직접 실을 때(최대 ${MAX_ATTACH_COUNT}개, 합계 ${MAX_ATTACH_TOTAL_BYTES / 1024 / 1024}MB). 로컬 파일은 create_upload 후 attachment_ids를 쓰는 편이 낫다.`,
          items: {
            type: "object",
            properties: {
              filename: { type: "string" },
              content_base64: { type: "string", description: "파일 내용 base64" },
              content_type: { type: "string", description: "MIME 타입. 기본 application/octet-stream" },
            },
            required: ["filename", "content_base64"],
          },
        },
        attachment_ids: {
          type: "array",
          items: { type: "string" },
          maxItems: 10,
          description: `create_upload로 올린 파일의 upload_id 목록. 합계 ${INLINE_LIMIT_BYTES / 1024 / 1024}MB까지는 일반 첨부, 넘으면 큰 파일부터 ${BIGFILE_TTL_DAYS}일짜리 대용량 다운로드 링크로 바뀐다.`,
        },
      },
      required: ["to", "subject"],
    },
    annotations: { title: "메일 보내기", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "create_draft",
    description:
      "메일을 보내지 않고 사용자의 임시보관함에 저장한다. 사용자가 Mailer 앱에서 확인·수정한 뒤 직접 발송한다. 첨부는 지원하지 않는다.",
    inputSchema: {
      type: "object",
      properties: RECIPIENT_PROPS,
      required: ["subject"],
    },
    annotations: { title: "임시보관함에 저장", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "create_upload",
    description:
      "첨부할 파일을 올릴 업로드 주소를 만든다. 반환된 upload_url로 파일을 HTTP PUT 한 뒤(curl 예시 포함), " +
      "send_mail의 attachment_ids에 upload_id를 넣는다. 로컬 파일을 첨부할 때 쓴다. 업로드 주소는 30분, 업로드는 24시간 유효.",
    inputSchema: {
      type: "object",
      properties: {
        filename: { type: "string", description: "받는 사람에게 보일 파일 이름" },
        size: { type: "integer", description: `파일 크기(바이트). 최대 ${MAX_UPLOAD_LABEL}(${MAX_UPLOAD_BYTES}바이트)` },
        content_type: { type: "string", description: "MIME 타입. 예: application/pdf" },
      },
      required: ["filename", "size"],
    },
    annotations: { title: "첨부 업로드 준비", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_mail_status",
    description: "보낸 메일의 열람 여부를 확인한다. send_mail 응답의 trackId 또는 mailId(보낸편지함 문서 id)를 넣는다.",
    inputSchema: {
      type: "object",
      properties: { trackId: { type: "string" }, mailId: { type: "string" } },
    },
    annotations: { title: "열람 확인", readOnlyHint: true, openWorldHint: false },
  },
  {
    name: "whoami",
    description: "이 커넥터가 어느 주소로 발송하는지, 발송 상한이 얼마인지 알려준다. 첫 호출·연결 확인용.",
    inputSchema: { type: "object", properties: {} },
    annotations: { title: "연결 확인", readOnlyHint: true, openWorldHint: false },
  },
];

// ── 유틸 ────────────────────────────────────────────────────

class ToolError extends Error {}

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function textToHtml(text: string): string {
  return `<div style="white-space:pre-wrap">${escapeHtml(text)}</div>`;
}

function toolResult(text: string, data?: unknown, isError = false) {
  return {
    content: [{ type: "text", text }],
    ...(data !== undefined ? { structuredContent: data } : {}),
    ...(isError ? { isError: true } : {}),
  };
}

function strList(v: unknown, field: string): string[] {
  if (v === undefined || v === null) return [];
  if (typeof v === "string") return [v];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new ToolError(`${field}은(는) 문자열 목록이어야 합니다.`);
  return v as string[];
}

function parseRecipients(args: Record<string, unknown>, requireTo: boolean) {
  const to = strList(args.to, "to").map((s) => s.trim()).filter(Boolean);
  const cc = strList(args.cc, "cc").map((s) => s.trim()).filter(Boolean);
  const bcc = strList(args.bcc, "bcc").map((s) => s.trim()).filter(Boolean);
  if (requireTo && to.length === 0) throw new ToolError("받는 사람(to)이 필요합니다.");
  const all = [...to, ...cc, ...bcc];
  if (all.length > MAX_RECIPIENTS) throw new ToolError(`수신자는 한 번에 최대 ${MAX_RECIPIENTS}명입니다.`);
  for (const r of all) {
    if (!EMAIL_RE.test(bareAddress(r))) throw new ToolError(`올바르지 않은 주소: ${r}`);
  }
  const unique = new Set(all.map((r) => bareAddress(r).toLowerCase())).size;
  return { to, cc, bcc, uniqueRecipients: unique };
}

function parseContent(args: Record<string, unknown>) {
  const subject = typeof args.subject === "string" ? args.subject.replace(/[\r\n]+/g, " ").trim() : "";
  if (!subject) throw new ToolError("제목(subject)이 필요합니다.");
  if (subject.length > MAX_SUBJECT) throw new ToolError(`제목은 ${MAX_SUBJECT}자 이하여야 합니다.`);
  const text = typeof args.text === "string" ? args.text : "";
  const html = typeof args.html === "string" ? args.html : "";
  if (!text && !html) throw new ToolError("본문(text 또는 html)이 필요합니다.");
  if (text.length + html.length > MAX_BODY_CHARS) throw new ToolError("본문이 너무 깁니다.");
  return { subject, text, html: html || textToHtml(text) };
}

function parseAttachments(v: unknown): SendAttachment[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new ToolError("attachments는 목록이어야 합니다.");
  if (v.length > MAX_ATTACH_COUNT) throw new ToolError(`첨부는 최대 ${MAX_ATTACH_COUNT}개입니다.`);
  let total = 0;
  return v.map((a, i) => {
    const o = (a ?? {}) as Record<string, unknown>;
    const b64 = typeof o.content_base64 === "string" ? o.content_base64.replace(/\s+/g, "") : "";
    if (!b64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) throw new ToolError(`첨부 ${i + 1}: content_base64가 올바른 base64가 아닙니다.`);
    // 파일명은 스토리지 키에 그대로 들어가므로 경로 구분자·제어문자를 제거한다.
    const raw = typeof o.filename === "string" ? o.filename : "";
    const filename = raw.replace(/[\\/\u0000-\u001f]/g, "_").replace(/^\.+/, "").trim().slice(0, 200);
    if (!filename) throw new ToolError(`첨부 ${i + 1}: filename이 필요합니다.`);
    const size = Math.floor((b64.length * 3) / 4) - (b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0);
    total += size;
    if (total > MAX_ATTACH_TOTAL_BYTES) throw new ToolError(`첨부 합계가 ${MAX_ATTACH_TOTAL_BYTES / 1024 / 1024}MB를 넘습니다.`);
    const content_type = typeof o.content_type === "string" && o.content_type ? o.content_type : "application/octet-stream";
    return { filename, content: b64, content_type };
  });
}

async function displayName(email: string): Promise<string> {
  try {
    const user = await adminAuth.getUserByEmail(email).catch(() => null);
    if (user?.displayName) return user.displayName;
    const m = await adminDb.collection("members").doc(email).get();
    return (m.data()?.name as string) ?? (m.data()?.displayName as string) ?? "";
  } catch {
    return "";
  }
}

// ── 도구 구현 ───────────────────────────────────────────────

async function sendMail(p: McpPrincipal, args: Record<string, unknown>, baseUrl: string) {
  const rcpt = parseRecipients(args, true);
  const content = parseContent(args);
  const inline = parseAttachments(args.attachments);
  const uploadIds = args.attachment_ids === undefined ? [] : strList(args.attachment_ids, "attachment_ids");
  if (uploadIds.length > 10) throw new ToolError("attachment_ids는 최대 10개입니다.");
  let uploaded: PreparedAttachments = { attachments: [], links: [], inlineIds: [] };
  try {
    if (uploadIds.length) uploaded = await prepareAttachments(p.email, uploadIds, baseUrl);
  } catch (e) {
    if (e instanceof UploadError) throw new ToolError(e.message);
    throw e;
  }
  const attachments = [...inline, ...uploaded.attachments];

  const quota = await consumeSendQuota(p, rcpt.uniqueRecipients);
  if (!quota.ok) throw new ToolError(quota.reason);

  const result = await sendMailCore(
    { fromEmail: p.email, fromName: await displayName(p.email), baseUrl, source: SOURCE },
    { to: rcpt.to, cc: rcpt.cc, bcc: rcpt.bcc, subject: content.subject, text: content.text || undefined, html: content.html, attachments, links: uploaded.links }
  );
  if (!result.ok) throw new ToolError(`${result.error} (HTTP ${result.status})`);
  if (uploaded.inlineIds.length) await markInlineUploadsUsed(uploaded.inlineIds);

  // 보낸편지함 기록. 웹앱은 응답을 받은 클라이언트가 직접 쓰지만 여기엔 클라이언트가 없다.
  // SMTP 테넌트의 보낸편지함은 테넌트 개인 Firestore라 서버가 쓸 수 없다.
  let sentMailId: string | null = null;
  let note = "";
  if (!USE_SMTP) {
    const now = new Date().toISOString();
    const ref = adminDb.collection("mails").doc();
    await ref.set({
      id: ref.id,
      to: result.sentMail.to,
      ...(result.sentMail.cc ? { cc: result.sentMail.cc } : {}),
      ...(result.sentMail.bcc ? { bcc: result.sentMail.bcc } : {}),
      from: p.email,
      subject: content.subject,
      text: result.sentMail.text,
      html: result.sentMail.html,
      date: now,
      read: true,
      type: "sent",
      attachments: [
        ...result.sentMail.attachmentNames.filter((n) => !result.sentMail.links.some((l) => l.name === n)).map((name) => ({ name })),
        ...result.sentMail.links.map((l) => ({ name: l.name, size: l.size, url: l.url, large: true, expiresAt: l.expiresAt })),
      ],
      createdAt: now,
      trackId: result.sentMail.trackId,
      source: SOURCE,
    });
    sentMailId = ref.id;
  } else {
    note = " (SMTP 테넌트라 보낸편지함 기록은 남지 않습니다.)";
  }

  const via = { internal: "내부 저장+푸시", external: "외부 발송", queue: "발송 큐 등록" } as const;
  const lines = result.delivered.map((d) => `  - ${d.recipient}: ${via[d.via]}`);
  const linkLines = uploaded.links.map((l) => `  - ${l.name} (${formatBytes(l.size)}): ${l.url}`);
  const linkNote = linkLines.length ? `\n대용량 첨부 ${linkLines.length}개는 ${BIGFILE_TTL_DAYS}일짜리 다운로드 링크로 보냈습니다:\n${linkLines.join("\n")}` : "";
  return toolResult(
    `발송 완료: ${p.email} → ${result.delivered.length}명${note}\n${lines.join("\n")}${linkNote}\ntrackId: ${result.sentMail.trackId}`,
    {
      ok: true, from: p.email, trackId: result.sentMail.trackId, mailId: sentMailId, recipients: result.delivered,
      large_attachments: uploaded.links.map((l) => ({ name: l.name, size: l.size, url: l.url, expires_at: new Date(l.expiresAt).toISOString() })),
    }
  );
}

async function createDraft(p: McpPrincipal, args: Record<string, unknown>) {
  if (USE_SMTP) {
    throw new ToolError("이 서버는 임시보관함이 테넌트 개인 DB에 있어 커넥터로 저장할 수 없습니다. 대신 send_mail을 쓰거나 본문을 사용자에게 보여 주세요.");
  }
  if (args.attachments) throw new ToolError("create_draft는 첨부를 지원하지 않습니다.");
  const rcpt = parseRecipients(args, false);
  const content = parseContent(args);
  const ref = await adminDb.collection("drafts").add({
    userEmail: p.email,
    to: rcpt.to.join(", "),
    cc: rcpt.cc.join(", "),
    bcc: rcpt.bcc.join(", "),
    subject: content.subject,
    html: content.html,
    updatedAt: new Date().toISOString(),
    source: SOURCE,
  });
  return toolResult(
    `임시보관함에 저장했습니다(${p.email}). 사용자가 Mailer 앱 → 임시보관함에서 확인 후 발송하면 됩니다.`,
    { ok: true, draftId: ref.id }
  );
}

async function getMailStatus(p: McpPrincipal, args: Record<string, unknown>) {
  let trackId = typeof args.trackId === "string" ? args.trackId : "";
  const mailId = typeof args.mailId === "string" ? args.mailId : "";
  if (!trackId && !mailId) throw new ToolError("trackId 또는 mailId가 필요합니다.");

  let recipients: string[] = [];
  let subject = "";
  if (mailId) {
    const snap = await adminDb.collection("mails").doc(mailId).get();
    const d = snap.data();
    if (!snap.exists || d?.from !== p.email || d?.type !== "sent") throw new ToolError("해당 보낸 메일을 찾을 수 없습니다.");
    trackId = d.trackId ?? "";
    subject = d.subject ?? "";
    recipients = [d.to, d.cc, d.bcc].filter(Boolean).join(",").split(",").map((s: string) => bareAddress(s.trim())).filter(Boolean);
  } else {
    // 남의 trackId를 추측해 열람 기록을 보지 못하도록, 본인이 보낸 메일의 id일 때만 연다.
    const q = await adminDb.collection("mails").where("trackId", "==", trackId).where("from", "==", p.email).limit(1).get();
    const d = q.docs[0]?.data();
    if (!d) throw new ToolError("해당 보낸 메일을 찾을 수 없습니다. (SMTP 테넌트의 보낸 메일은 조회할 수 없습니다.)");
    subject = d.subject ?? "";
    recipients = [d.to, d.cc, d.bcc].filter(Boolean).join(",").split(",").map((s: string) => bareAddress(s.trim())).filter(Boolean);
  }
  if (!trackId) throw new ToolError("이 메일은 열람 추적 정보가 없습니다.");

  const t = await adminDb.collection("tracking").doc(trackId).get();
  const opens = (t.data()?.opens ?? {}) as Record<string, { openedAt?: string }>;
  const openedBy = Object.entries(opens).filter(([, v]) => v?.openedAt).map(([addr, v]) => ({ recipient: bareAddress(addr), openedAt: v.openedAt! }));
  const openedSet = new Set(openedBy.map((o) => o.recipient.toLowerCase()));
  const notOpened = [...new Set(recipients)].filter((r) => !openedSet.has(r.toLowerCase()));
  const summary = openedBy.length
    ? `열람: ${openedBy.map((o) => `${o.recipient}(${o.openedAt})`).join(", ")}\n미열람: ${notOpened.join(", ") || "없음"}`
    : `아직 아무도 열람하지 않았습니다. (수신 클라이언트가 이미지를 차단하면 열람이 기록되지 않을 수 있습니다.)`;
  return toolResult(`"${subject}" — ${summary}`, { trackId, openedBy, notOpened });
}

async function createUploadTool(p: McpPrincipal, args: Record<string, unknown>) {
  const filename = typeof args.filename === "string" ? args.filename : "";
  const size = typeof args.size === "number" ? args.size : Number(args.size);
  const contentType = typeof args.content_type === "string" ? args.content_type : "";
  try {
    const u = await createUpload(p.email, filename, size, contentType);
    const ct = contentType || "application/octet-stream";
    return toolResult(
      `업로드 준비 완료: ${u.filename}\nupload_id: ${u.uploadId}\n` +
        `이 주소로 파일을 PUT 하세요(${u.expiresIn / 60}분 유효):\n` +
        `curl -sS --fail -X PUT -T "<로컬 파일 경로>" -H "Content-Type: ${ct}" "${u.putUrl}"\n` +
        `업로드 후 send_mail의 attachment_ids에 "${u.uploadId}"를 넣으세요.`,
      { upload_id: u.uploadId, upload_url: u.putUrl, method: "PUT", headers: { "Content-Type": ct }, expires_in: u.expiresIn, filename: u.filename }
    );
  } catch (e) {
    if (e instanceof UploadError) throw new ToolError(e.message);
    throw e;
  }
}

function whoami(p: McpPrincipal) {
  return toolResult(
    `발신 주소: ${p.email}\n토큰: ${p.tokenName || "(이름 없음)"}\n상한: 분당 ${LIMIT_PER_MINUTE}통, 하루 수신자 ${LIMIT_RECIPIENTS_PER_DAY}명\n전송 방식: ${USE_SMTP ? "SMTP(발송 큐)" : "Resend + 내부 직접 저장"}`,
    { email: p.email, tokenName: p.tokenName, transport: USE_SMTP ? "smtp" : "resend", limits: { perMinute: LIMIT_PER_MINUTE, recipientsPerDay: LIMIT_RECIPIENTS_PER_DAY } }
  );
}

async function callTool(p: McpPrincipal, name: string, args: Record<string, unknown>, baseUrl: string) {
  try {
    switch (name) {
      case "send_mail": return await sendMail(p, args, baseUrl);
      case "create_draft": return await createDraft(p, args);
      case "get_mail_status": return await getMailStatus(p, args);
      case "create_upload": return await createUploadTool(p, args);
      case "whoami": return whoami(p);
      default: return null;
    }
  } catch (e) {
    if (e instanceof ToolError) return toolResult(e.message, undefined, true);
    console.error(`[mcp] ${name} 오류:`, e);
    return toolResult(`서버 오류: ${e instanceof Error ? e.message : String(e)}`, undefined, true);
  }
}

// ── JSON-RPC ────────────────────────────────────────────────

type RpcRequest = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const rpcOk = (id: RpcRequest["id"], result: unknown) => ({ jsonrpc: "2.0", id: id ?? null, result });
const rpcErr = (id: RpcRequest["id"], code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

async function handle(msg: RpcRequest, p: McpPrincipal, baseUrl: string) {
  const isNotification = msg.id === undefined || msg.id === null;
  switch (msg.method) {
    case "initialize": {
      const asked = typeof msg.params?.protocolVersion === "string" ? msg.params.protocolVersion : "";
      return rpcOk(msg.id, {
        protocolVersion: SUPPORTED_PROTOCOLS.includes(asked) ? asked : SUPPORTED_PROTOCOLS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: `${p.email} 주소로 메일을 보내는 커넥터입니다. 발송 전에 수신자·제목·본문을 사용자에게 확인받으세요. 확신이 없으면 create_draft로 임시보관함에 저장하세요.`,
      });
    }
    case "ping": return rpcOk(msg.id, {});
    case "tools/list": return rpcOk(msg.id, { tools: TOOLS });
    case "tools/call": {
      const name = typeof msg.params?.name === "string" ? msg.params.name : "";
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const result = await callTool(p, name, args, baseUrl);
      return result ? rpcOk(msg.id, result) : rpcErr(msg.id, -32602, `알 수 없는 도구: ${name}`);
    }
    default:
      if (isNotification) return null; // notifications/initialized 등은 응답하지 않는다
      return rpcErr(msg.id, -32601, `지원하지 않는 메서드: ${msg.method}`);
  }
}

export async function POST(req: NextRequest) {
  const principal = await authenticateToken(req.headers.get("authorization"));
  if (!principal) {
    // MCP 인증 스펙: 401에 보호 리소스 메타데이터 위치를 실어 보내면 클라이언트가 OAuth를 자동으로 시작한다.
    const origin = originOf(req);
    return NextResponse.json(rpcErr(null, -32001, "인증 필요: Mailer 로그인으로 커넥터를 연결하세요."), {
      status: 401,
      headers: {
        ...CORS_HEADERS,
        "WWW-Authenticate": `Bearer realm="mailer", resource_metadata="${origin}/.well-known/oauth-protected-resource"`,
      },
    });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(rpcErr(null, -32700, "JSON을 해석할 수 없습니다."), { status: 400 });
  }

  const baseUrl = originOf(req);

  const batch = Array.isArray(body);
  const msgs = (batch ? body : [body]) as RpcRequest[];
  const out: unknown[] = [];
  for (const m of msgs) {
    if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string") {
      out.push(rpcErr((m as RpcRequest)?.id, -32600, "올바르지 않은 JSON-RPC 요청"));
      continue;
    }
    const r = await handle(m, principal, baseUrl);
    if (r) out.push(r);
  }

  if (out.length === 0) return new NextResponse(null, { status: 202, headers: CORS_HEADERS }); // 알림만 온 경우
  return NextResponse.json(batch ? out : out[0], { headers: CORS_HEADERS });
}

// 서버→클라이언트 스트림(SSE)은 쓰지 않는다. 스펙상 405로 알리면 클라이언트는 POST만 쓴다.
export async function GET() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}

export async function OPTIONS() {
  return new NextResponse(null, { status: 204, headers: CORS_HEADERS });
}

export async function DELETE() {
  return new NextResponse(null, { status: 405, headers: { Allow: "POST" } });
}
