"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { confirmPasswordReset, verifyPasswordResetCode } from "firebase/auth";
import { auth } from "@/lib/firebase";
import { Eye, EyeOff } from "lucide-react";

// 재설정 메일의 링크가 오는 화면. 새 비밀번호는 Firebase SDK로 바로 Firebase에 넘긴다 —
// 우리 서버는 비밀번호를 거치지도, 저장하지도 않는다.

type Phase = "checking" | "ready" | "invalid" | "done";

function errorMessage(code: string | undefined): string {
  switch (code) {
    case "auth/expired-action-code":
      return "링크가 만료됐어요. 비밀번호 찾기를 다시 해 주세요.";
    case "auth/invalid-action-code":
      return "이미 사용했거나 잘못된 링크예요. 비밀번호 찾기를 다시 해 주세요.";
    case "auth/user-disabled":
      return "사용이 중지된 계정이에요. 관리자에게 문의하세요.";
    case "auth/weak-password":
      return "비밀번호가 너무 약해요. 6자 이상으로 정해 주세요.";
    default:
      return "처리 중 오류가 발생했어요. 잠시 후 다시 시도해 주세요.";
  }
}

export default function ResetPasswordPage() {
  const router = useRouter();
  const [oobCode, setOobCode] = useState("");
  const [phase, setPhase] = useState<Phase>("checking");
  const [password, setPassword] = useState("");
  const [passwordConfirm, setPasswordConfirm] = useState("");
  const [show, setShow] = useState(false);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    const code = new URLSearchParams(window.location.search).get("oobCode") ?? "";
    setOobCode(code);
    if (!code) {
      setError("링크 정보가 없어요. 메일의 버튼을 다시 눌러 주세요.");
      setPhase("invalid");
      return;
    }
    verifyPasswordResetCode(auth, code)
      .then(() => setPhase("ready"))
      .catch((e: { code?: string }) => {
        setError(errorMessage(e.code));
        setPhase("invalid");
      });
  }, []);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");
    if (password.length < 6) return setError("비밀번호는 6자 이상이어야 해요.");
    if (password !== passwordConfirm) return setError("두 비밀번호가 서로 달라요.");
    setLoading(true);
    try {
      await confirmPasswordReset(auth, oobCode, password);
      setPhase("done");
    } catch (e) {
      setError(errorMessage((e as { code?: string }).code));
    } finally {
      setLoading(false);
    }
  }

  const inputClass =
    "w-full rounded-lg border border-zinc-200 px-4 py-2.5 text-sm text-black placeholder-zinc-400 outline-none focus:border-zinc-400";

  return (
    <div className="min-h-screen flex items-center justify-center bg-zinc-50">
      <div className="w-full max-w-sm bg-white rounded-2xl shadow-sm border border-zinc-200 p-8">
        <h1 className="text-xl font-semibold text-zinc-900 mb-6">새 비밀번호 정하기</h1>

        {phase === "checking" && <p className="text-sm text-zinc-500">링크를 확인하고 있어요...</p>}

        {phase === "invalid" && (
          <>
            <p className="text-sm text-red-500 mb-6">{error}</p>
            <button
              onClick={() => router.push("/forgot-password")}
              className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700"
            >
              비밀번호 찾기 다시 하기
            </button>
          </>
        )}

        {phase === "ready" && (
          <form onSubmit={handleSubmit} className="flex flex-col gap-4">
            <div className="relative">
              <input
                type={show ? "text" : "password"}
                placeholder="새 비밀번호 (6자 이상)"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoFocus
                className={`${inputClass} pr-10`}
              />
              <button
                type="button"
                onClick={() => setShow((v) => !v)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-zinc-400 hover:text-zinc-600"
                aria-label={show ? "비밀번호 숨기기" : "비밀번호 보기"}
              >
                {show ? <EyeOff size={16} /> : <Eye size={16} />}
              </button>
            </div>
            <input
              type={show ? "text" : "password"}
              placeholder="새 비밀번호 확인"
              value={passwordConfirm}
              onChange={(e) => setPasswordConfirm(e.target.value)}
              required
              className={inputClass}
            />
            {error && <p className="text-sm text-red-500">{error}</p>}
            <button
              type="submit"
              disabled={loading}
              className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50"
            >
              {loading ? "저장 중..." : "비밀번호 바꾸기"}
            </button>
          </form>
        )}

        {phase === "done" && (
          <>
            <p className="text-sm text-zinc-600 mb-6">비밀번호를 바꿨어요. 새 비밀번호로 로그인해 주세요.</p>
            <button
              onClick={() => router.push("/")}
              className="w-full rounded-lg bg-zinc-900 py-2.5 text-sm font-medium text-white hover:bg-zinc-700"
            >
              로그인하러 가기
            </button>
          </>
        )}
      </div>
    </div>
  );
}
