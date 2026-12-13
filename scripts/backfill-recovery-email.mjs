// 기존 회원의 recoveryEmail 을 personalEmail 과 같게 채운다 (사람 계정 규칙: 복구 메일 = 로그인 개인메일).
// 서비스 메일(kind: "service")은 건드리지 않는다. 이미 값이 있으면 건너뛴다.
//
//   node scripts/backfill-recovery-email.mjs --env .env.scnd           # 미리보기 (쓰기 없음)
//   node scripts/backfill-recovery-email.mjs --env .env.scnd --apply   # 실제 반영
import { initTenant, parseArgs } from "./_tenant-env.mjs";

const args = parseArgs();
const { db, env } = initTenant(args.env);
const apply = args.apply === true;

console.log(`[${env.FIREBASE_ADMIN_PROJECT_ID}] recoveryEmail backfill ${apply ? "— 반영" : "— 미리보기 (--apply 로 반영)"}`);

const snap = await db.collection("members").get();
const counts = { set: 0, skipHas: 0, skipService: 0, skipNoPersonal: 0 };

for (const doc of snap.docs) {
  const m = doc.data();
  if (m.kind === "service") { counts.skipService++; console.log(`SKIP ${doc.id} — 서비스 메일`); continue; }
  if (m.recoveryEmail) { counts.skipHas++; continue; }
  if (!m.personalEmail) { counts.skipNoPersonal++; console.log(`SKIP ${doc.id} — personalEmail 없음 (확인 필요)`); continue; }
  console.log(`${apply ? "SET " : "PLAN"} ${doc.id} → recoveryEmail = ${m.personalEmail}`);
  if (apply) await doc.ref.update({ recoveryEmail: m.personalEmail });
  counts.set++;
}

console.log(`\n${apply ? "반영" : "반영 예정"} ${counts.set} · 이미 있음 ${counts.skipHas} · 서비스 ${counts.skipService} · personalEmail 없음 ${counts.skipNoPersonal} (전체 ${snap.size})`);
