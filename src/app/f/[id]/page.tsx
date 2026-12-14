import type { Metadata } from "next";
import { getBigFile, formatBytes } from "@/lib/uploads";

// 대용량 첨부 공개 다운로드 페이지. 링크를 받은 사람은 로그인 없이 내려받는다.
// 링크 id는 추측할 수 없는 랜덤 값이고, 7일 뒤 만료된다.

export const dynamic = "force-dynamic";
export const metadata: Metadata = { title: "대용량 첨부", robots: { index: false, follow: false } };

function fmtDate(ms: number) {
  return new Date(ms).toLocaleString("ko-KR", { timeZone: "Asia/Seoul", year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

export default async function BigFilePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const file = await getBigFile(id);
  const card = "w-full max-w-md bg-white rounded-2xl shadow-sm border border-zinc-200 p-8";

  let body;
  if (!file) {
    body = (
      <div className={card}>
        <h1 className="text-lg font-semibold text-zinc-900 mb-2">파일을 찾을 수 없습니다</h1>
        <p className="text-sm text-zinc-500">링크 주소가 정확한지 확인해주세요.</p>
      </div>
    );
  } else if (file.expired) {
    body = (
      <div className={card}>
        <p className="text-xs text-zinc-400 mb-1">대용량 첨부</p>
        <h1 className="text-lg font-semibold text-zinc-900 mb-2 break-all">{file.name}</h1>
        <p className="text-sm text-zinc-500">보관 기간이 끝나 삭제된 파일입니다({fmtDate(file.expiresAt)} 만료).</p>
        <p className="text-sm text-zinc-500 mt-1">보낸 분({file.owner})에게 다시 요청해주세요.</p>
      </div>
    );
  } else {
    const { daysLeft } = file;
    body = (
      <div className={card}>
        <p className="text-xs text-zinc-400 mb-1">대용량 첨부 · {file.owner} 님이 보냄</p>
        <h1 className="text-lg font-semibold text-zinc-900 mb-1 break-all">{file.name}</h1>
        <p className="text-sm text-zinc-500 mb-6">{formatBytes(file.size)}</p>
        <a
          href={`/api/f/${id}/download`}
          className="block w-full text-center rounded-lg bg-zinc-900 py-3 text-sm font-medium text-white hover:bg-zinc-700"
        >
          다운로드
        </a>
        <p className="text-xs text-zinc-400 mt-4 text-center">
          {fmtDate(file.expiresAt)}까지 내려받을 수 있습니다{daysLeft > 0 ? ` (${daysLeft}일 남음)` : ""}. 이후 자동 삭제됩니다.
        </p>
      </div>
    );
  }

  return <div className="min-h-screen flex items-center justify-center bg-zinc-50 px-4">{body}</div>;
}
