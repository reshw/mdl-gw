// S3 호환 스토리지(R2/B2) 서명 URL(SigV4 쿼리 서명).
// 브라우저·curl이 서버를 거치지 않고 스토리지에 직접 올리고 내려받게 해서
// Vercel 함수 본문 상한(4.5MB)과 실행 시간 제한을 피한다.
// 호스트·리전·버킷 해석은 attachment-storage.ts와 같은 환경변수를 따른다.

const ACCOUNT_ID = process.env.CLOUDFLARE_ACCOUNT_ID ?? "163aa19364534ce7386a3430efacb2a3";
const HOST = process.env.S3_ENDPOINT_HOST ?? `${ACCOUNT_ID}.r2.cloudflarestorage.com`;
const REGION = process.env.S3_REGION ?? "auto";
const DEFAULT_BUCKET = process.env.R2_BUCKET ?? "mailer-attachments";

const enc = new TextEncoder();

function hex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmac(key: ArrayBuffer | Uint8Array, data: string): Promise<ArrayBuffer> {
  const k = await crypto.subtle.importKey("raw", key instanceof Uint8Array ? new Uint8Array(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

// SigV4 정규 URI 규칙: encodeURIComponent가 남기는 !'()* 도 인코딩해야 서명이 맞는다.
function awsEscape(s: string): string {
  return encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * method·key에 대한 서명 URL. 서명에는 host만 넣으므로 호출자는 아무 헤더나 붙여도 된다
 * (Content-Type 포함). 본문 해시는 UNSIGNED-PAYLOAD.
 */
export async function presignUrl(
  method: "GET" | "PUT" | "HEAD" | "DELETE",
  key: string,
  expiresSec: number,
  opts: { bucket?: string; query?: Record<string, string> } = {}
): Promise<string> {
  const bucket = opts.bucket ?? DEFAULT_BUCKET;
  const accessKeyId = process.env.R2_ACCESS_KEY_ID!;
  const secret = process.env.R2_SECRET_ACCESS_KEY!;
  const datetime = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const date = datetime.slice(0, 8);
  const scope = `${date}/${REGION}/s3/aws4_request`;
  const path = `/${bucket}/${key.split("/").map(awsEscape).join("/")}`;

  const params: Record<string, string> = {
    ...(opts.query ?? {}),
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": datetime,
    "X-Amz-Expires": String(Math.min(Math.max(expiresSec, 1), 7 * 24 * 3600)),
    "X-Amz-SignedHeaders": "host",
  };
  const query = Object.keys(params).sort().map((k) => `${awsEscape(k)}=${awsEscape(params[k])}`).join("&");

  const canonical = [method, path, query, `host:${HOST}`, "", "host", "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", datetime, scope, hex(await crypto.subtle.digest("SHA-256", enc.encode(canonical)))].join("\n");

  const kDate = await hmac(enc.encode(`AWS4${secret}`), date);
  const kRegion = await hmac(kDate, REGION);
  const kService = await hmac(kRegion, "s3");
  const kSigning = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSigning, toSign));

  return `https://${HOST}${path}?${query}&X-Amz-Signature=${signature}`;
}

/** 내려받기용 서명 URL. 저장 이름(한글 포함)을 Content-Disposition으로 지정한다. */
export async function presignDownload(key: string, filename: string, expiresSec = 600, bucket?: string): Promise<string> {
  return presignUrl("GET", key, expiresSec, {
    bucket,
    query: { "response-content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(filename)}` },
  });
}

/** 객체 삭제. 이미 없으면(404) 성공으로 본다. */
export async function s3Delete(key: string, bucket?: string): Promise<void> {
  const res = await fetch(await presignUrl("DELETE", key, 60, { bucket }), { method: "DELETE" });
  if (!res.ok && res.status !== 404) throw new Error(`스토리지 삭제 실패 (${res.status}): ${await res.text()}`);
}

/** 객체가 있으면 크기·타입, 없으면 null. */
export async function s3Head(key: string, bucket?: string): Promise<{ size: number; contentType: string } | null> {
  const res = await fetch(await presignUrl("HEAD", key, 60, { bucket }), { method: "HEAD" });
  if (!res.ok) return null;
  return {
    size: Number(res.headers.get("content-length") ?? 0),
    contentType: res.headers.get("content-type") ?? "application/octet-stream",
  };
}
