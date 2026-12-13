// 서비스 대표메일 생성 (예: gosi@scnd.kr). 가입 신청·승인 절차 없이 관리자가 로컬에서 직접 만든다.
//
//   node scripts/create-service-mailbox.mjs --env .env.scnd --id gosi --name "고시" --recovery me@example.com           # 미리보기
//   node scripts/create-service-mailbox.mjs --env .env.scnd --id gosi --name "고시" --recovery me@example.com --apply   # 실제 생성
//
// 계정 구조 (src/lib/password-reset.ts 참고):
//   Firebase Auth email          = gosi@scnd.kr   (로그인 열쇠 — 개인메일을 쓰지 않으니 중복 문제가 없다)
//   members.personalEmail        = gosi@scnd.kr   (로그인 코드가 이 값으로 Firebase 에 로그인한다)
//   members.recoveryEmail        = --recovery     (비밀번호 찾기 링크를 받을 주소, 여러 서비스 메일이 같이 써도 됨)
//   members.kind                 = "service"
//
// 비밀번호는 아무도 모르는 무작위 값으로 만들고 출력하지 않는다. 처음 쓸 때 재설정 링크로 직접 정한다.
// 이 스크립트가 끝에 그 링크를 출력한다(1시간 유효). 놓치면 gw 로그인 화면의 "비밀번호를 잊으셨나요?" 를 쓰면 된다.
import { randomBytes } from "crypto";
import { initTenant, parseArgs } from "./_tenant-env.mjs";

const args = parseArgs();
const id = String(args.id ?? "").trim().toLowerCase();
const name = String(args.name ?? "").trim();
const recovery = String(args.recovery ?? "").trim().toLowerCase();
const apply = args.apply === true;

if (!/^[a-z0-9]{2,20}$/.test(id)) throw new Error("--id 는 영문 소문자/숫자 2~20자");
if (!name) throw new Error("--name 이 필요합니다 (표시 이름)");
if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(recovery)) throw new Error("--recovery 에 올바른 이메일이 필요합니다");

const { env, auth, db, domain } = initTenant(args.env);
const mailAddress = `${id}@${domain}`;
if (recovery === mailAddress) throw new Error("복구 메일이 자기 자신이면 잠긴 방이 됩니다. 다른 주소를 쓰세요.");

console.log(`[${env.FIREBASE_ADMIN_PROJECT_ID}] 서비스 메일 ${mailAddress} (${name}) — 복구 메일 ${recovery} ${apply ? "— 생성" : "— 미리보기 (--apply 로 생성)"}`);

// ── 사전 점검: 이미 있는지 ─────────────────────────────────────────
const memberRef = db.collection("members").doc(mailAddress);
if ((await memberRef.get()).exists) throw new Error(`members/${mailAddress} 가 이미 있습니다.`);
const [pendingReq, sameIdMember] = await Promise.all([
  db.collection("signup_requests").where("id", "==", id).where("status", "==", "pending").limit(1).get(),
  db.collection("members").where("id", "==", id).limit(1).get(),
]);
if (!pendingReq.empty) throw new Error(`아이디 ${id} 로 처리 중인 가입 신청이 있습니다.`);
if (!sameIdMember.empty) throw new Error(`아이디 ${id} 를 쓰는 회원이 이미 있습니다.`);
const existingAuth = await auth.getUserByEmail(mailAddress).catch((e) => {
  if (e.code === "auth/user-not-found") return null;
  throw e;
});
if (existingAuth) throw new Error(`Firebase Auth 에 ${mailAddress} 계정이 이미 있습니다 (uid ${existingAuth.uid}).`);

// ── Cloudflare 이메일 라우팅 규칙 (수신) ──────────────────────────
const cf = async (path, init = {}) => {
  const res = await fetch(`https://api.cloudflare.com/client/v4/zones/${env.CF_ZONE_ID}/email/routing${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${env.CLOUDFLARE_API_TOKEN}`, "Content-Type": "application/json", ...(init.headers ?? {}) },
  });
  const body = await res.json();
  if (!res.ok || body.success === false) throw new Error(`Cloudflare ${path}: ${JSON.stringify(body.errors ?? body)}`);
  return body;
};
let routeExists = false;
let catchAllToWorker = false;
if (env.CF_ZONE_ID && env.CLOUDFLARE_API_TOKEN && env.CF_WORKER_NAME) {
  const all = [];
  for (let page = 1; ; page++) {
    const r = await cf(`/rules?per_page=50&page=${page}`);
    all.push(...r.result);
    if (r.result.length < 50) break;
  }
  routeExists = all.some((r) => r.matchers?.some((m) => m.type === "literal" && m.field === "to" && m.value?.toLowerCase() === mailAddress));
  const catchAll = await cf("/rules/catch_all").catch(() => null);
  catchAllToWorker = !!catchAll?.result?.enabled && catchAll.result.actions?.some((a) => a.type === "worker" && a.value?.includes(env.CF_WORKER_NAME));
  console.log(`라우팅: 개별 규칙 ${routeExists ? "있음" : "없음 → 추가"} · catch-all→${env.CF_WORKER_NAME} ${catchAllToWorker ? "켜짐" : "아님"}`);
} else {
  console.log("라우팅: env 에 CF_ZONE_ID / CLOUDFLARE_API_TOKEN / CF_WORKER_NAME 이 없어 건너뜀 — 수동 설정 필요");
}

if (!apply) {
  console.log("\n미리보기 끝. 문제 없으면 --apply 를 붙여 다시 실행하세요.");
  process.exit(0);
}

// ── 생성 ────────────────────────────────────────────────────────────
const user = await auth.createUser({
  email: mailAddress,
  emailVerified: true,
  password: randomBytes(24).toString("base64url"), // 아무도 모르는 값. 출력하지 않는다.
  displayName: name,
  disabled: false,
});
console.log(`OK  Firebase Auth uid ${user.uid}`);

await memberRef.set({
  id,
  email: mailAddress,
  personalEmail: mailAddress,
  recoveryEmail: recovery,
  name,
  kind: "service",
  createdAt: new Date().toISOString(),
  createdBy: "scripts/create-service-mailbox.mjs",
});
console.log(`OK  members/${mailAddress}`);

if (env.CF_ZONE_ID && env.CLOUDFLARE_API_TOKEN && env.CF_WORKER_NAME && !routeExists) {
  let ok = true, error;
  try {
    await cf("/rules", {
      method: "POST",
      body: JSON.stringify({
        name: mailAddress,
        enabled: true,
        matchers: [{ type: "literal", field: "to", value: mailAddress }],
        actions: [{ type: "worker", value: [env.CF_WORKER_NAME] }],
      }),
    });
    console.log(`OK  라우팅 규칙 ${mailAddress} → ${env.CF_WORKER_NAME}`);
  } catch (e) {
    ok = false; error = e.message;
    console.log(`ERR 라우팅 규칙 추가 실패 (수동 설정 필요): ${e.message}`);
  }
  await db.collection("routing_logs").add({
    email: mailAddress, action: "add_email_routing_rule", success: ok,
    ...(error ? { error: error.slice(0, 1000) } : {}),
    source: "create-service-mailbox", createdAt: new Date().toISOString(),
  });
}

// ── 첫 비밀번호 설정 링크 ───────────────────────────────────────────
const link = await auth.generatePasswordResetLink(mailAddress);
const oob = new URL(link).searchParams.get("oobCode");
console.log(`\n완료. 아래 링크로 첫 비밀번호를 정하세요 (1시간 유효, 1회용):`);
console.log(`  https://gw.${domain}/auth/reset?oobCode=${oob}`);
console.log(`  (gw 에 /auth/reset 이 아직 배포 전이면 Firebase 기본 화면: ${link})`);
console.log(`이후 비밀번호를 잊으면 gw.${domain} 로그인 화면 → "비밀번호를 잊으셨나요?" → 링크가 ${recovery} 로 갑니다.`);
