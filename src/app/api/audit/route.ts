/** GET /api/audit — log zdarzeń z filtrami; GET /api/audit/verify — weryfikacja łańcucha. */
import { NextResponse } from "next/server";
import { requireUser } from "@/lib/auth/context";
import { countAuditRange, parseAuditParams, readAuditRange } from "@/lib/audit/log";
import { handleApiError } from "@/lib/api";

export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  try {
    const ctx = await requireUser();
    const url = new URL(request.url);
    const filter = parseAuditParams(url.searchParams);
    const rows = readAuditRange(ctx.db, filter);

    return NextResponse.json({
      total: countAuditRange(ctx.db, filter),
      limit: filter.limit,
      offset: filter.offset,
      events: rows.map((row) => ({
        seq: row.seq,
        at: row.at,
        actorName: row.actor_name,
        actorIp: row.actor_ip,
        action: row.action,
        entityType: row.entity_type,
        entityId: row.entity_id,
        summary: row.summary,
        details: row.details_json ? JSON.parse(row.details_json) : null,
        entryHash: row.entry_hash,
        prevHash: row.prev_hash,
      })),
      actions: (
        ctx.db.prepare("SELECT action, COUNT(*) AS c FROM audit_events GROUP BY action ORDER BY action").all() as {
          action: string;
          c: number;
        }[]
      ).map((row) => ({ action: row.action, count: row.c })),
    });
  } catch (error) {
    return handleApiError(error);
  }
}
