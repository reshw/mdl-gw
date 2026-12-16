// 통합 메일함(/hub) — 여러 테넌트(각자 다른 Firebase 프로젝트)의 받은편지함을 한 화면에 모은다.
// 서버는 건드리지 않는다. 브라우저가 테넌트마다 Firebase 앱을 하나씩 띄워 각자 로그인하고,
// Firestore 리스너를 직접 붙여 합친다 (모바일 앱의 MailHub 와 같은 구조).
// 비밀번호는 저장하지 않는다. 세션은 Firebase Auth 가 IndexedDB 에 들고 있는 refresh token 이다.
import { initializeApp, getApps, deleteApp, FirebaseOptions } from "firebase/app";
import { getAuth, signInWithCustomToken, signOut, Auth } from "firebase/auth";
import {
  getFirestore, collection, query, where, onSnapshot, doc, updateDoc, Firestore, Unsubscribe,
} from "firebase/firestore";
import type { Mail } from "@/lib/mail";

export interface HubAccount {
  email: string;
  /** 로그인·웹메일 주소. gw 테넌트는 https://gw.scnd.kr, xc 에 등록된 외부 메일(IMAP/SMTP)은 xc 주소. */
  gwUrl: string;
  /** 로그인에 쓰는 Firebase 프로젝트(= 그 주소의 /api/app-config) */
  config: FirebaseOptions;
  /** xc 계정: 메일이 들어 있는 개인 Firebase 프로젝트(tenants/{email}.firebase_client_config). 없으면 config 의 프로젝트. */
  personalConfig?: FirebaseOptions;
}

const STORE_KEY = "hub.accounts.v1";

export function loadAccounts(): HubAccount[] {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    return raw ? (JSON.parse(raw) as HubAccount[]) : [];
  } catch {
    return [];
  }
}

function saveAccounts(list: HubAccount[]) {
  localStorage.setItem(STORE_KEY, JSON.stringify(list));
}

const appName = (email: string) => `hub-${email}`;

export function accountClients(acc: HubAccount): { auth: Auth; db: Firestore } {
  const name = appName(acc.email);
  const app = getApps().find((a) => a.name === name) ?? initializeApp(acc.config, name);
  if (!acc.personalConfig) return { auth: getAuth(app), db: getFirestore(app) };
  // xc 방식: 로그인은 xc 프로젝트, 메일은 계정별 개인 프로젝트에 있다 (AuthProvider 와 같은 구조).
  const pName = `${name}-personal`;
  const pApp = getApps().find((a) => a.name === pName) ?? initializeApp(acc.personalConfig, pName);
  return { auth: getAuth(app), db: getFirestore(pApp) };
}

const toConfig = (cfg: Record<string, string>): FirebaseOptions => ({
  apiKey: cfg.apiKey, authDomain: cfg.authDomain, projectId: cfg.projectId,
  storageBucket: cfg.storageBucket, messagingSenderId: cfg.messagingSenderId, appId: cfg.appId,
});

async function fetchAppConfig(base: string) {
  const res = await fetch(`${base}/api/app-config`).catch(() => null);
  if (!res?.ok) return null;
  const cfg = await res.json().catch(() => null);
  return cfg?.projectId && cfg?.apiKey ? cfg : null;
}

async function loginToken(base: string, id: string, password: string): Promise<string> {
  const res = await fetch(`${base}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id, password }),
  }).catch(() => null);
  if (!res) throw new Error("로그인 요청이 막혔습니다. (CORS/네트워크)");
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) throw new Error(body.error ?? "로그인에 실패했습니다.");
  return body.token;
}

/**
 * 이메일 주소로 로그인해 계정을 추가한다.
 *  1) gw.<도메인> 이 있으면 gw 테넌트 (mdl.kr, scnd.kr, lunagd.com …)
 *  2) 없으면 xc 에 등록된 외부 메일(IMAP/SMTP)로 보고 xc 로 로그인 — xc 의 tenants 에 먼저 등록돼 있어야 한다.
 */
export async function addAccount(emailInput: string, password: string, xcUrl: string): Promise<HubAccount> {
  const email = emailInput.trim().toLowerCase();
  const at = email.indexOf("@");
  if (at < 1) throw new Error("이메일 주소를 입력하세요.");
  const gwUrl = `https://gw.${email.slice(at + 1)}`;

  let base = gwUrl;
  let cfg = await fetchAppConfig(gwUrl);
  if (!cfg) { base = xcUrl; cfg = await fetchAppConfig(xcUrl); }
  if (!cfg) throw new Error("테넌트 주소에 연결할 수 없습니다.");

  const token = await loginToken(base, cfg.transport === "smtp" ? email : email.slice(0, at), password);
  const acc: HubAccount = { email, gwUrl: base, config: toConfig(cfg) };
  const { auth } = accountClients(acc);
  const cred = await signInWithCustomToken(auth, token);

  if (cfg.transport === "smtp") {
    const idToken = await cred.user.getIdToken();
    const res = await fetch(`${base}/api/tenant-firebase`, { headers: { Authorization: `Bearer ${idToken}` } }).catch(() => null);
    const personal = res?.ok ? await res.json().catch(() => null) : null;
    if (personal?.projectId && personal.projectId !== cfg.projectId) {
      acc.personalConfig = personal as FirebaseOptions;
    }
  }

  saveAccounts([...loadAccounts().filter((a) => a.email !== email), acc]);
  return acc;
}

/** 저장된 세션이 만료됐을 때 같은 계정으로 다시 로그인한다. */
export async function relogin(acc: HubAccount, password: string): Promise<void> {
  const at = acc.email.indexOf("@");
  const cfg = await (await fetch(`${acc.gwUrl}/api/app-config`)).json();
  const res = await fetch(`${acc.gwUrl}/api/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: cfg.transport === "smtp" ? acc.email : acc.email.slice(0, at), password }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.token) throw new Error(body.error ?? "로그인에 실패했습니다.");
  await signInWithCustomToken(accountClients(acc).auth, body.token);
}

export async function removeAccount(acc: HubAccount): Promise<void> {
  const name = appName(acc.email);
  const app = getApps().find((a) => a.name === name);
  if (app) {
    await signOut(getAuth(app)).catch(() => {});
    await deleteApp(app).catch(() => {});
  }
  saveAccounts(loadAccounts().filter((a) => a.email !== acc.email));
}

/** 받은편지함 — 보낸 메일·휴지통·스팸은 뺀다. 본문까지 들어 있는 문서를 전부 구독한다(기존 /mail 과 같은 방식). */
export function subscribeInbox(
  db: Firestore,
  email: string,
  cb: (mails: Mail[]) => void,
  onError: (message: string) => void
): Unsubscribe {
  return onSnapshot(
    query(collection(db, "mails"), where("deliveredTo", "==", email)),
    (snap) => {
      const mails = snap.docs
        .map((d) => ({ id: d.id, ...d.data() } as Mail))
        .filter((m) => !m.trash && !m.spam && m.type !== "sent");
      mails.sort((a, b) => (b.createdAt ?? "").localeCompare(a.createdAt ?? ""));
      cb(mails);
    },
    (e) => onError(e instanceof Error ? e.message : String(e))
  );
}

export async function setRead(db: Firestore, mail: Mail, read: boolean): Promise<void> {
  const update: Record<string, string | boolean> = { read };
  if (read && !mail.firstReadAt) update.firstReadAt = new Date().toISOString();
  await updateDoc(doc(db, "mails", mail.id), update);
}

export async function trash(db: Firestore, mail: Mail): Promise<void> {
  await updateDoc(doc(db, "mails", mail.id), { trash: true, read: true });
}
