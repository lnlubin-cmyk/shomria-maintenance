import { generateText, tool, type CoreMessage } from "ai";
import { z } from "zod";
import { createAdminClient } from "@/lib/supabase/server";
import { resolveModel, isAIConfigured } from "@/lib/ai";
import { applyFaultPatch } from "@/lib/fault-update";
import { normalizeIsraeliPhone, formatIsraeliPhone } from "@/lib/phone";
import { faultUrl } from "@/lib/site";
import {
  STATUS_LABELS,
  PRIORITY_LABELS,
  TREATMENT_TYPE_LABELS,
  STATUS_ORDER,
  PRIORITY_ORDER,
  TREATMENT_TYPE_ORDER,
  isStaff,
  type FaultStatus,
  type UserRole,
} from "@/lib/types";

/**
 * The WhatsApp maintenance bot: a staff member writes free Hebrew text, Claude
 * reads it and calls the fault tools below, and the reply goes back to WhatsApp.
 *
 * Security model: the sender is identified ONLY by their WhatsApp phone number,
 * which must belong to an active staff user. Every tool runs with the service
 * role, so the staff check here is the gate (the DB column guard is skipped
 * when there is no auth.uid()).
 */

type Admin = ReturnType<typeof createAdminClient>;

export interface StaffActor {
  id: string;
  role: UserRole;
  name: string;
}

/** How far back the bot remembers the conversation. */
const HISTORY_WINDOW_MS = 30 * 60 * 1000;
const HISTORY_MAX = 12;

/** Open = still needs work. */
const OPEN_STATUSES: FaultStatus[] = ["received", "in_treatment"];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function personName(u: any): string {
  if (!u) return "";
  const r = u.resident;
  return r ? `${r.first_name} ${r.last_name}` : [u.first_name, u.last_name].filter(Boolean).join(" ");
}

/** Find the active staff user behind a WhatsApp number, or null. */
export async function findStaffByPhone(admin: Admin, rawPhone: string): Promise<StaffActor | null> {
  const phone = normalizeIsraeliPhone(rawPhone);
  if (!phone) return null;

  const cols = "id, role, is_active, first_name, last_name, resident:residents(first_name, last_name)";
  let { data } = await admin.from("users").select(cols).eq("phone", phone).eq("is_active", true).maybeSingle();

  // A resident-linked user whose users.phone was never filled: go via residents.
  if (!data) {
    const { data: res } = await admin.from("residents").select("id").eq("phone", phone).maybeSingle();
    if (res) {
      ({ data } = await admin.from("users").select(cols).eq("resident_id", res.id).eq("is_active", true).maybeSingle());
    }
  }
  if (!data || !isStaff(data.role as UserRole)) return null;
  return { id: data.id, role: data.role as UserRole, name: personName(data) || "צוות" };
}

function buildTools(admin: Admin, actor: StaffActor) {
  return {
    list_open_faults: tool({
      description:
        "רשימת קריאות פתוחות (התקבלה / בטיפול). scope=mine — רק קריאות שבאחריות השולח; all — כל הקריאות הפתוחות.",
      parameters: z.object({
        scope: z.enum(["mine", "all"]).default("all"),
        building: z.string().optional().describe("סינון לפי שם מבנה או מספר מגרש (חלקי)"),
      }),
      execute: async ({ scope, building }) => {
        let q = admin
          .from("faults")
          .select(
            "fault_number, building_plot_number, fault_description, status, priority, created_at, caller_name, " +
              "building:buildings(building_name), " +
              "assignee:users!faults_assigned_to_user_id_fkey(first_name, last_name, resident:residents(first_name, last_name))"
          )
          .in("status", OPEN_STATUSES)
          .order("created_at", { ascending: true })
          .limit(40);
        if (scope === "mine") q = q.eq("assigned_to_user_id", actor.id);
        const { data, error } = await q;
        if (error) return { error: "שליפת הקריאות נכשלה" };

        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        let rows = (data ?? []) as any[];
        if (building) {
          const b = building.trim();
          rows = rows.filter((f) => f.building_plot_number.includes(b) || f.building?.building_name?.includes(b));
        }
        rows.sort((a, b) => PRIORITY_ORDER.indexOf(a.priority) - PRIORITY_ORDER.indexOf(b.priority));
        return {
          count: rows.length,
          faults: rows.map((f) => ({
            fault_number: f.fault_number,
            building: f.building?.building_name ?? f.building_plot_number,
            description: f.fault_description,
            status: STATUS_LABELS[f.status as FaultStatus],
            priority: PRIORITY_LABELS[f.priority as keyof typeof PRIORITY_LABELS],
            assignee: personName(f.assignee) || null,
            caller: f.caller_name,
            opened: String(f.created_at).slice(0, 10),
          })),
        };
      },
    }),

    get_fault: tool({
      description: "פרטים מלאים של קריאה אחת, כולל טלפון הפונה ותיאור הטיפול עד כה.",
      parameters: z.object({ fault_number: z.number().int().positive() }),
      execute: async ({ fault_number }) => {
        const { data: f } = await admin
          .from("faults")
          .select(
            "fault_number, building_plot_number, fault_description, status, priority, treatment_type, " +
              "treatment_description, hours_spent, created_at, closed_at, caller_name, " +
              "building:buildings(building_name), caller:residents!faults_caller_resident_id_fkey(phone), " +
              "assignee:users!faults_assigned_to_user_id_fkey(first_name, last_name, resident:residents(first_name, last_name))"
          )
          .eq("fault_number", fault_number)
          .maybeSingle();
        if (!f) return { error: `קריאה ${fault_number} לא נמצאה` };
        const x = f as any; // eslint-disable-line @typescript-eslint/no-explicit-any
        return {
          fault_number: x.fault_number,
          building: x.building?.building_name ?? x.building_plot_number,
          plot_number: x.building_plot_number,
          description: x.fault_description,
          status: STATUS_LABELS[x.status as FaultStatus],
          priority: PRIORITY_LABELS[x.priority as keyof typeof PRIORITY_LABELS],
          treatment_type: x.treatment_type ? TREATMENT_TYPE_LABELS[x.treatment_type as keyof typeof TREATMENT_TYPE_LABELS] : null,
          treatment_description: x.treatment_description,
          hours_spent: x.hours_spent,
          assignee: personName(x.assignee) || null,
          caller: x.caller_name,
          caller_phone: x.caller?.phone ? formatIsraeliPhone(x.caller.phone) : null,
          opened: String(x.created_at).slice(0, 10),
          closed: x.closed_at ? String(x.closed_at).slice(0, 10) : null,
          link: faultUrl(x.fault_number),
        };
      },
    }),

    update_fault: tool({
      description:
        "עדכון קריאה. treatment_note מתווסף לתיאור הטיפול הקיים (לא מחליף). " +
        "לסגירת קריאה: status=fixed. שינוי סטטוס שולח SMS אוטומטי לתושב. " +
        "חובה לקבל אישור מפורש מהמשתמש לפני status=fixed או duplicate.",
      parameters: z.object({
        fault_number: z.number().int().positive(),
        status: z.enum(STATUS_ORDER as [FaultStatus, ...FaultStatus[]]).optional(),
        treatment_note: z.string().optional().describe("מה נעשה — יתווסף לתיאור הטיפול"),
        treatment_type: z.enum(TREATMENT_TYPE_ORDER as [string, ...string[]]).optional(),
        priority: z.enum(PRIORITY_ORDER as [string, ...string[]]).optional(),
        hours_spent: z.number().min(0).max(999).optional().describe("סך השעות שהושקעו בקריאה"),
        assign_to_me: z.boolean().optional().describe("להעביר את האחריות לשולח"),
      }),
      execute: async (args) => {
        const { data: cur } = await admin
          .from("faults")
          .select("fault_number, treatment_description")
          .eq("fault_number", args.fault_number)
          .maybeSingle();
        if (!cur) return { error: `קריאה ${args.fault_number} לא נמצאה` };

        const patch: Record<string, unknown> = {};
        if (args.status) patch.status = args.status;
        if (args.treatment_type) patch.treatment_type = args.treatment_type;
        if (args.priority) patch.priority = args.priority;
        if (args.hours_spent !== undefined) patch.hours_spent = args.hours_spent;
        if (args.assign_to_me && (actor.role === "maintenance" || actor.role === "maintenance_manager")) {
          patch.assigned_to_user_id = actor.id;
        }
        const note = args.treatment_note?.trim();
        if (note) {
          const stamp = new Date().toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" });
          const line = `${stamp} ${actor.name}: ${note}`;
          patch.treatment_description = cur.treatment_description ? `${cur.treatment_description}\n${line}` : line;
        }
        if (Object.keys(patch).length === 0) return { error: "לא צוין מה לעדכן" };

        const r = await applyFaultPatch(admin, [args.fault_number], patch, { sendSms: true });
        if ("error" in r) return r;
        return { ok: true, fault_number: args.fault_number, updated: Object.keys(patch) };
      },
    }),
  };
}

function systemPrompt(actor: StaffActor): string {
  const today = new Date().toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem" });
  return [
    `אתה העוזר של צוות החצר/התחזוקה של קיבוץ שומריה, ומדבר בוואטסאפ עם ${actor.name}. היום ${today}.`,
    "תפקידך: להציג קריאות פתוחות ולעדכן קריאות לפי מה שהמשתמש כותב, באמצעות הכלים בלבד. אל תמציא נתונים.",
    "כללים:",
    "- ענה בעברית, קצר ותכליתי, בפורמט שנוח לקרוא בטלפון. אפשר *הדגשה* בסגנון וואטסאפ. בלי טבלאות.",
    "- ברשימת קריאות: שורה לכל קריאה — #מספר · מבנה · תיאור קצר · סטטוס (ו-🔴 לדחוף מאוד).",
    "- לפני סגירה (fixed) או סימון ככפול (duplicate): סכם במשפט מה יעודכן ובקש אישור (כן/לא). בצע רק אחרי אישור מפורש.",
    "- עדכונים אחרים (הערת טיפול, שעות, 'בטיפול', לקחת אחריות) — בצע מיד ודווח.",
    "- אם לא ברור לאיזו קריאה הכוונה — שאל, או הצג את הקריאות הפתוחות הרלוונטיות.",
    "- אחרי עדכון: אשר בשורה אחת מה עודכן, וציין ששינוי סטטוס שלח SMS לתושב.",
    "- אם מבקשים משהו שאינו קשור לקריאות תחזוקה — הסבר בנימוס מה אתה יודע לעשות.",
  ].join("\n");
}

async function loadHistory(admin: Admin, phone: string): Promise<CoreMessage[]> {
  const since = new Date(Date.now() - HISTORY_WINDOW_MS).toISOString();
  const { data } = await admin
    .from("whatsapp_messages")
    .select("direction, body")
    .eq("phone", phone)
    .gte("created_at", since)
    .order("created_at", { ascending: false })
    .limit(HISTORY_MAX);
  const msgs: CoreMessage[] = (data ?? [])
    .reverse()
    .map((m) => ({ role: m.direction === "in" ? "user" : "assistant", content: m.body }) as CoreMessage);
  // The model expects the conversation to start with the user.
  while (msgs.length && msgs[0].role !== "user") msgs.shift();
  return msgs;
}

/**
 * Handle one incoming WhatsApp message end-to-end and return the reply text
 * (or null when nothing should be sent, e.g. a retried webhook).
 */
export async function handleIncoming(msg: { id: string; from: string; text: string }): Promise<string | null> {
  const admin = createAdminClient();
  const phone = normalizeIsraeliPhone(msg.from) ?? `+${msg.from.replace(/\D/g, "")}`;

  // Idempotency: a retried webhook hits the unique wa_message_id and stops here.
  const actor = await findStaffByPhone(admin, phone);
  const { error: dup } = await admin.from("whatsapp_messages").insert({
    wa_message_id: msg.id,
    phone,
    user_id: actor?.id ?? null,
    direction: "in",
    body: msg.text || "[הודעה ללא טקסט]",
  });
  if (dup?.code === "23505") return null; // already handled
  if (dup) console.error("whatsapp_messages insert:", dup.message);

  if (!actor) {
    return "מספר זה אינו רשום כאיש צוות תחזוקה במערכת שומריה. לפרטים פנו למנהל התחזוקה.";
  }
  if (!msg.text) return "כרגע אני מבין רק הודעות טקסט 🙂";
  if (!isAIConfigured()) return "הבוט אינו מוגדר כרגע (חסרה הגדרת AI). פנו למנהל המערכת.";

  const history = await loadHistory(admin, phone);

  let reply: string;
  try {
    const { text } = await generateText({
      model: await resolveModel(),
      system: systemPrompt(actor),
      messages: history,
      tools: buildTools(admin, actor),
      maxSteps: 6,
      maxTokens: 1000,
      temperature: 0.2,
    });
    reply = text.trim() || "בוצע.";
  } catch {
    reply = "אירעה שגיאה בעיבוד ההודעה. נסו שוב בעוד רגע, או עדכנו דרך האתר.";
  }

  await admin.from("whatsapp_messages").insert({ phone, user_id: actor.id, direction: "out", body: reply });
  return reply;
}
