import type { SupabaseClient } from "@supabase/supabase-js";
import { sendFaultStatusSms } from "@/lib/fault-sms";
import type { FaultStatus } from "@/lib/types";

/**
 * Apply a validated patch to one or more faults, then send the automatic
 * status SMS to each caller whose status actually changed.
 *
 * Shared by the staff UI (updateFaults, runs with the user's RLS client) and
 * the WhatsApp bot (runs with the service-role client after its own staff
 * check), so both paths notify residents identically.
 */
export async function applyFaultPatch(
  client: SupabaseClient,
  ids: number[],
  patch: Record<string, unknown>,
  opts: { sendSms: boolean }
): Promise<{ ok: true } | { error: string }> {
  // Capture prior statuses so we notify only when the status actually changes.
  const prevStatus = new Map<number, string>();
  if (patch.status) {
    const { data: cur } = await client.from("faults").select("fault_number, status").in("fault_number", ids);
    for (const f of cur ?? []) prevStatus.set(f.fault_number, f.status);
  }

  const { error } = await client.from("faults").update(patch).in("fault_number", ids);
  if (error) return { error: "עדכון נכשל. נסה שוב." };

  if (patch.status && opts.sendSms) {
    const next = patch.status as FaultStatus;
    for (const id of ids) {
      if (prevStatus.has(id) && prevStatus.get(id) !== next) await sendFaultStatusSms(id, next);
    }
  }
  return { ok: true };
}
