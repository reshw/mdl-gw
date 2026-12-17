import { NextRequest } from "next/server";
import { createScheduled, listScheduled } from "@/lib/scheduled-mail";
import { readScheduleBody, withUser } from "@/lib/scheduled-api";

export const maxDuration = 60;

export async function GET(req: NextRequest) {
  return withUser(req, async ({ owner }) => ({ items: await listScheduled(owner) }));
}

export async function POST(req: NextRequest) {
  return withUser(req, async ({ owner, fromName, baseUrl }) => ({
    id: await createScheduled(owner, fromName, baseUrl, await readScheduleBody(req, owner)),
  }));
}
