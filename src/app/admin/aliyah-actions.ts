"use server";

import { randomUUID } from "node:crypto";
import { HebrewCalendar, flags } from "@hebcal/core";
import { getSession, createAdminClient } from "@/lib/supabase/server";
import { sendSms019 } from "@/lib/sms019";
import { normalizeIsraeliPhone, formatIsraeliPhone } from "@/lib/phone";
import { canEditReligious } from "@/lib/types";
import { renderAliyahMessage, type OccasionKind } from "@/lib/aliyah";

/** Max recipients in one send — a guard against a runaway/accidental mass send. */
const MAX_RECIPIENTS = 40;

async function requireReligiousEditor() {
  const session = await getSession();
  if (!session) throw new Error("לא מחובר");
  if (!canEditReligious(session.user.role)) throw new Error("אין לך הרשאה");
  return session;
}

/** yyyy-mm-dd of a Date by its local calendar fields. */
function ymd(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export interface Parasha {
  name: string; // e.g. "ויחי" (without "פרשת")
  date: string; // yyyy-mm-dd of that Shabbat
}

export interface AliyahHistoryRow {
  id: string;
  created_at: string;
  occasion_kind: OccasionKind;
  occasion: string;
  resident_id: string | null;
  recipient_name: string | null;
  phone: string;
  sms_ok: boolean | null;
  sms_status: string | null;
}

/**
 * Data for the gabbai screen: the Israeli weekly parashot around today (the
 * most recent Shabbat is the default pick) and the recent send history.
 */
export async function getAliyahData(): Promise<
  | {
      parashot: Parasha[];
      defaultParasha: string;
      history: AliyahHistoryRow[];
      /** The saved wording per kind; a kind missing here uses the built-in default. */
      templates: Partial<Record<OccasionKind, { body: string; updated_at: string }>>;
    }
  | { error: string }
> {
  try {
    await requireReligiousEditor();
  } catch (e) {
    return { error: (e as Error).message };
  }

  const today = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" }); // yyyy-mm-dd
  const now = new Date();
  const events = HebrewCalendar.calendar({
    start: new Date(now.getTime() - 42 * 86400_000),
    end: new Date(now.getTime() + 14 * 86400_000),
    sedrot: true,
    il: true,
    noHolidays: true,
  });
  const parashot: Parasha[] = events
    .filter((e) => e.getFlags() & flags.PARSHA_HASHAVUA)
    .map((e) => ({
      name: e.render("he-x-NoNikud").replace(/^פרשת\s+/, ""),
      date: ymd(e.getDate().greg()),
    }));
  const past = parashot.filter((p) => p.date <= today);
  const defaultParasha = (past[past.length - 1] ?? parashot[0])?.name ?? "";

  const admin = createAdminClient();
  const [{ data }, { data: saved }] = await Promise.all([
    admin
      .from("aliyah_messages")
      .select("id, created_at, occasion_kind, occasion, resident_id, recipient_name, phone, sms_ok, sms_status")
      .order("created_at", { ascending: false })
      .limit(80),
    admin.from("aliyah_templates").select("kind, body, updated_at"),
  ]);

  const history = (data ?? []).map((r) => ({ ...r, phone: formatIsraeliPhone(r.phone) })) as AliyahHistoryRow[];
  const templates: Partial<Record<OccasionKind, { body: string; updated_at: string }>> = {};
  for (const t of saved ?? []) templates[t.kind as OccasionKind] = { body: t.body, updated_at: t.updated_at };
  return { parashot: parashot.reverse(), defaultParasha, history, templates };
}

/** Save the wording for a kind as its default (shown on every visit from now on). */
export async function saveAliyahTemplate(kind: OccasionKind, body: string): Promise<{ ok: true } | { error: string }> {
  let session;
  try {
    session = await requireReligiousEditor();
  } catch (e) {
    return { error: (e as Error).message };
  }
  if (kind !== "shabbat" && kind !== "holiday") return { error: "סוג לא חוקי" };
  const text = String(body ?? "").trim();
  if (!text) return { error: "לא ניתן לשמור נוסח ריק" };
  if (text.length > 1000) return { error: "הנוסח ארוך מדי" };

  const { error } = await createAdminClient()
    .from("aliyah_templates")
    .upsert(
      { kind, body: text, updated_by_user_id: session.user.id, updated_at: new Date().toISOString() },
      { onConflict: "kind" }
    );
  if (error) return { error: "שמירת הנוסח נכשלה" };
  return { ok: true };
}

export type AliyahRecipientInput = { residentId: string } | { phone: string; name: string };

export interface AliyahSendResult {
  name: string;
  phone: string | null;
  ok: boolean;
  error?: string;
}

/**
 * Send the uniform message to every עולה. Each recipient's SMS is logged before
 * it goes out and updated with the delivery result. Phones are looked up on
 * the server — the gabbai's screen never receives residents' phone numbers.
 */
export async function sendAliyahMessages(input: {
  kind: OccasionKind;
  occasion: string;
  template: string;
  recipients: AliyahRecipientInput[];
}): Promise<{ results: AliyahSendResult[] } | { error: string }> {
  let session;
  try {
    session = await requireReligiousEditor();
  } catch (e) {
    return { error: (e as Error).message };
  }

  const kind: OccasionKind = input.kind === "holiday" ? "holiday" : "shabbat";
  const occasion = String(input.occasion ?? "").trim();
  const template = String(input.template ?? "").trim();
  if (!occasion) return { error: kind === "shabbat" ? "יש לבחור את שם השבת" : "יש לבחור את שם החג/האירוע" };
  if (!template) return { error: "נוסח ההודעה ריק" };
  if (!Array.isArray(input.recipients) || input.recipients.length === 0) return { error: "לא נבחרו עולים" };
  if (input.recipients.length > MAX_RECIPIENTS) return { error: `ניתן לשלוח עד ${MAX_RECIPIENTS} נמענים בפעם אחת` };

  const admin = createAdminClient();

  // Resolve residents' names and phones in one query.
  const residentIds = input.recipients.flatMap((r) => ("residentId" in r && r.residentId ? [r.residentId] : []));
  const residents = new Map<string, { first_name: string; last_name: string; phone: string | null }>();
  if (residentIds.length) {
    const { data } = await admin.from("residents").select("id, first_name, last_name, phone").in("id", residentIds);
    for (const r of data ?? []) residents.set(r.id, r);
  }

  // Build the recipient list; skip duplicates of the same phone in one send.
  const seen = new Set<string>();
  const results: AliyahSendResult[] = [];
  const toSend: { residentId: string | null; name: string; phone: string }[] = [];
  for (const r of input.recipients) {
    if ("residentId" in r) {
      const res = residents.get(r.residentId);
      if (!res) {
        results.push({ name: "?", phone: null, ok: false, error: "התושב לא נמצא" });
        continue;
      }
      const name = `${res.first_name} ${res.last_name}`;
      const phone = res.phone ? normalizeIsraeliPhone(res.phone) : null;
      if (!phone) {
        results.push({ name, phone: null, ok: false, error: "אין מספר טלפון לתושב" });
        continue;
      }
      if (seen.has(phone)) continue;
      seen.add(phone);
      toSend.push({ residentId: r.residentId, name, phone });
    } else {
      const name = String(r.name ?? "").trim();
      const phone = normalizeIsraeliPhone(String(r.phone ?? ""));
      if (!phone) {
        results.push({ name: name || String(r.phone), phone: null, ok: false, error: "מספר טלפון לא תקין" });
        continue;
      }
      if (seen.has(phone)) continue;
      seen.add(phone);
      toSend.push({ residentId: null, name, phone });
    }
  }

  const batchId = randomUUID();
  const source = process.env.SMS019_GABBAI_SENDER || undefined;

  // Send in small parallel groups so a long list doesn't run past the time limit.
  const CONCURRENCY = 5;
  for (let i = 0; i < toSend.length; i += CONCURRENCY) {
    const chunk = toSend.slice(i, i + CONCURRENCY);
    const chunkResults = await Promise.all(
      chunk.map(async (r) => {
        const body = renderAliyahMessage(template, occasion, r.name || null);
        const { data: row } = await admin
          .from("aliyah_messages")
          .insert({
            batch_id: batchId,
            occasion_kind: kind,
            occasion,
            resident_id: r.residentId,
            recipient_name: r.name || null,
            phone: r.phone,
            body,
            sms_status: "pending",
            sent_by_user_id: session.user.id,
          })
          .select("id")
          .single();

        const s = await sendSms019(r.phone, body, { source });
        if (row) {
          await admin
            .from("aliyah_messages")
            .update({ sms_ok: s.ok, sms_status: s.status !== undefined ? String(s.status) : (s.message ?? null) })
            .eq("id", row.id);
        }
        return {
          name: r.name || "(ללא שם)",
          phone: formatIsraeliPhone(r.phone),
          ok: s.ok,
          error: s.ok ? undefined : "השליחה נכשלה",
        } as AliyahSendResult;
      })
    );
    results.push(...chunkResults);
  }

  return { results };
}
