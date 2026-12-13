// 로컬 관리 스크립트 공용: 테넌트 env 파일(.env.mdl / .env.scnd / .env.ourim)을 읽고 firebase-admin 을 초기화한다.
import { initializeApp, cert } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { readFileSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function loadEnv(envFile) {
  if (!envFile) throw new Error("env 파일을 지정하세요 (예: --env .env.scnd)");
  const env = {};
  for (const raw of readFileSync(join(ROOT, envFile), "utf-8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#") || !line.includes("=")) continue;
    const i = line.indexOf("=");
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if (/^".*"$/.test(value) || /^'.*'$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, ""); // 따옴표 없는 값 뒤의 주석 제거
    env[key] = value;
  }
  return env;
}

export function initTenant(envFile) {
  const env = loadEnv(envFile);
  if (env.MAIL_TRANSPORT === "smtp") throw new Error(`${envFile} 은 SMTP 모드 테넌트라 이 스크립트 대상이 아닙니다.`);
  for (const k of ["FIREBASE_ADMIN_PROJECT_ID", "FIREBASE_ADMIN_CLIENT_EMAIL", "FIREBASE_ADMIN_PRIVATE_KEY", "NEXT_PUBLIC_MAIL_DOMAIN"]) {
    if (!env[k]) throw new Error(`${envFile} 에 ${k} 가 없습니다.`);
  }
  initializeApp({
    credential: cert({
      projectId: env.FIREBASE_ADMIN_PROJECT_ID,
      clientEmail: env.FIREBASE_ADMIN_CLIENT_EMAIL,
      privateKey: env.FIREBASE_ADMIN_PRIVATE_KEY.replace(/\\n/g, "\n"),
    }),
  });
  return { env, auth: getAuth(), db: getFirestore(), domain: env.NEXT_PUBLIC_MAIL_DOMAIN };
}

/** --key value / --flag 형태 인자 파싱 */
export function parseArgs(argv = process.argv.slice(2)) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
