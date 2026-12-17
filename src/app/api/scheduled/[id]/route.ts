import { NextRequest } from "next/server";
import { cancelScheduled, dispatchScheduled, ScheduleError, updateScheduled } from "@/lib/scheduled-mail";
import { readScheduleBody, withUser } from "@/lib/scheduled-api";

// PUT 수정 · DELETE 취소 · POST 지금 보내기
export const maxDuration = 120;

type Ctx = { params: Promise<{ id: string }> };

export async function PUT(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return withUser(req, async ({ owner, fromName, baseUrl }) => {
    await updateScheduled(owner, id, fromName, baseUrl, await readScheduleBody(req, owner));
    return { id };
  });
}

export async function DELETE(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return withUser(req, async ({ owner }) => {
    await cancelScheduled(owner, id);
    return {};
  });
}

export async function POST(req: NextRequest, { params }: Ctx) {
  const { id } = await params;
  return withUser(req, async ({ owner }) => {
    const r = await dispatchScheduled(id, { force: true, owner });
    if (!r.claimed) throw new ScheduleError("지금 보낼 수 없습니다. 이미 발송됐거나 취소됐을 수 있습니다.", 409);
    if (r.error) throw new ScheduleError(r.error, 502);
    return {};
  });
}
