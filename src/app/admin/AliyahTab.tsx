"use client";

import { useEffect, useMemo, useState } from "react";
import ResidentPicker from "@/components/ResidentPicker";
import {
  DEFAULT_TEMPLATES,
  HOLIDAY_OPTIONS,
  OCCASION_LABELS,
  renderAliyahMessage,
  smsParts,
  type OccasionKind,
} from "@/lib/aliyah";
import {
  getAliyahData,
  sendAliyahMessages,
  saveAliyahTemplate,
  type AliyahHistoryRow,
  type AliyahSendResult,
  type Parasha,
} from "./aliyah-actions";

/**
 * הודעות לעולים לתורה: after Shabbat / a holiday, the gabbai picks the occasion,
 * reviews/edits the uniform message, adds the עולים (a resident from the list,
 * or a phone + name for a guest), and the system texts each one the message
 * with the Nedarim Plus donation link.
 */

type Recipient =
  | { key: string; kind: "resident"; residentId: string; name: string }
  | { key: string; kind: "phone"; phone: string; name: string };

const OTHER = "__other__";

/** A send counts as "the same occasion" only within this many days. */
const DUPLICATE_WINDOW_DAYS = 14;

/** Compare phones in any format (050-…, +972…) by their last 9 digits. */
function phoneKey(p: string): string {
  return p.replace(/\D/g, "").slice(-9);
}

export default function AliyahTab() {
  const [kind, setKind] = useState<OccasionKind>("shabbat");
  const [parashot, setParashot] = useState<Parasha[]>([]);
  const [occasionPick, setOccasionPick] = useState("");
  const [occasionOther, setOccasionOther] = useState("");
  const [template, setTemplate] = useState(DEFAULT_TEMPLATES.shabbat);
  // The saved wording per kind (falls back to the built-in default), and when it was saved.
  const [saved, setSaved] = useState<Record<OccasionKind, string>>({ ...DEFAULT_TEMPLATES });
  const [savedAt, setSavedAt] = useState<Partial<Record<OccasionKind, string>>>({});
  const [templateLoaded, setTemplateLoaded] = useState(false);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const [templateMsg, setTemplateMsg] = useState<string | null>(null);
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [history, setHistory] = useState<AliyahHistoryRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  // Add-recipient inputs.
  const [pickedId, setPickedId] = useState<string | null>(null);
  const [pickedLabel, setPickedLabel] = useState("");
  const [pickerKey, setPickerKey] = useState(0); // remount to clear the picker
  const [guestPhone, setGuestPhone] = useState("");
  const [guestName, setGuestName] = useState("");

  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [results, setResults] = useState<AliyahSendResult[] | null>(null);

  async function load() {
    const r = await getAliyahData();
    if ("error" in r) return setLoadError(r.error);
    setParashot(r.parashot);
    setHistory(r.history);
    setOccasionPick((cur) => cur || r.defaultParasha);

    const nextSaved = { ...DEFAULT_TEMPLATES };
    const nextAt: Partial<Record<OccasionKind, string>> = {};
    for (const k of ["shabbat", "holiday"] as const) {
      const t = r.templates[k];
      if (t) {
        nextSaved[k] = t.body;
        nextAt[k] = t.updated_at;
      }
    }
    setSaved(nextSaved);
    setSavedAt(nextAt);
    // Load the saved wording into the editor once — later reloads (after a
    // send) must not wipe what the gabbai is editing.
    if (!templateLoaded) {
      setTemplate(nextSaved[kind]);
      setTemplateLoaded(true);
    }
  }

  async function saveTemplate() {
    setTemplateMsg(null);
    setSavingTemplate(true);
    try {
      const r = await saveAliyahTemplate(kind, template);
      if ("error" in r) {
        setTemplateMsg(r.error);
        return;
      }
      const body = template.trim();
      setTemplate(body);
      setSaved((s) => ({ ...s, [kind]: body }));
      setSavedAt((s) => ({ ...s, [kind]: new Date().toISOString() }));
      setTemplateMsg("הנוסח נשמר ✓");
    } finally {
      setSavingTemplate(false);
    }
  }

  useEffect(() => {
    load();
  }, []);

  function switchKind(k: OccasionKind) {
    if (k === kind) return;
    setKind(k);
    setTemplate(saved[k]);
    setTemplateMsg(null);
    setOccasionOther("");
    setOccasionPick(k === "shabbat" ? (parashot.find((p) => p.date <= todayIso())?.name ?? "") : "");
  }

  const occasion = (occasionPick === OTHER ? occasionOther : occasionPick).trim();
  const previewName = recipients.find((r) => r.name)?.name ?? null;
  const preview = renderAliyahMessage(template, occasion || "…", previewName);
  const parts = smsParts(preview);

  // Who was already texted for THIS occasion — to avoid sending twice. Only
  // recent sends count: the same parasha comes round again next year, and
  // ראש חודש every month, so an older send with the same name is a different
  // occasion. Matched by resident id, or by phone for guests (not by name).
  const { alreadySent, sentRows } = useMemo(() => {
    const since = Date.now() - DUPLICATE_WINDOW_DAYS * 86400_000;
    const keys = new Set<string>();
    const rows: AliyahHistoryRow[] = [];
    if (occasion) {
      for (const h of history) {
        if (h.occasion !== occasion || h.occasion_kind !== kind || !h.sms_ok) continue;
        if (new Date(h.created_at).getTime() < since) continue;
        if (h.resident_id) keys.add(`r:${h.resident_id}`);
        keys.add(`p:${phoneKey(h.phone)}`);
        rows.push(h);
      }
    }
    return { alreadySent: keys, sentRows: rows };
  }, [history, occasion, kind]);

  const wasSent = (r: Recipient) =>
    r.kind === "resident" ? alreadySent.has(`r:${r.residentId}`) : alreadySent.has(`p:${phoneKey(r.phone)}`);

  function addResident() {
    if (!pickedId) return;
    if (recipients.some((r) => r.kind === "resident" && r.residentId === pickedId)) {
      setError("התושב כבר ברשימה");
      return;
    }
    if (alreadySent.has(`r:${pickedId}`) && !confirm(`${pickedLabel} כבר קיבל הודעה על ${occasion}. להוסיף בכל זאת?`)) return;
    setRecipients((rs) => [...rs, { key: `r-${pickedId}`, kind: "resident", residentId: pickedId, name: pickedLabel }]);
    setPickedId(null);
    setPickedLabel("");
    setPickerKey((k) => k + 1);
    setError(null);
  }

  function addGuest() {
    const digits = guestPhone.replace(/\D/g, "");
    if (digits.length < 9) {
      setError("יש להזין מספר טלפון תקין");
      return;
    }
    if (recipients.some((r) => r.kind === "phone" && phoneKey(r.phone) === phoneKey(guestPhone))) {
      setError("המספר כבר ברשימה");
      return;
    }
    if (alreadySent.has(`p:${phoneKey(guestPhone)}`) && !confirm(`למספר זה כבר נשלחה הודעה על ${occasion}. להוסיף בכל זאת?`)) return;
    setRecipients((rs) => [
      ...rs,
      { key: `p-${digits}-${Date.now()}`, kind: "phone", phone: guestPhone.trim(), name: guestName.trim() },
    ]);
    setGuestPhone("");
    setGuestName("");
    setError(null);
  }

  async function send() {
    setError(null);
    setResults(null);
    if (!occasion) return setError(kind === "shabbat" ? "יש לבחור את שם השבת" : "יש לבחור את שם החג/האירוע");
    if (recipients.length === 0) return setError("יש להוסיף לפחות עולה אחד");
    if (!confirm(`לשלוח את ההודעה ל-${recipients.length} נמענים?`)) return;

    setSending(true);
    try {
      const r = await sendAliyahMessages({
        kind,
        occasion,
        template,
        recipients: recipients.map((x) =>
          x.kind === "resident" ? { residentId: x.residentId } : { phone: x.phone, name: x.name }
        ),
      });
      if ("error" in r) {
        setError(r.error);
        return;
      }
      setResults(r.results);
      // Keep only the ones that failed, so they can be fixed and re-sent.
      const failedNames = new Set(r.results.filter((x) => !x.ok).map((x) => x.name));
      setRecipients((rs) => rs.filter((x) => failedNames.has(x.name || "(ללא שם)")));
      await load();
    } catch {
      setError("השליחה נכשלה. נסו שוב.");
    } finally {
      setSending(false);
    }
  }

  if (loadError) return <div className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{loadError}</div>;

  return (
    <div className="space-y-6">
      {/* 1. Occasion */}
      <div className="card space-y-4">
        <h2 className="font-semibold text-gray-900">1. על מה ההודעה</h2>
        <div className="flex gap-2">
          {(["shabbat", "holiday"] as const).map((k) => (
            <button
              key={k}
              type="button"
              onClick={() => switchKind(k)}
              className={`rounded-lg px-4 py-1.5 text-sm font-bold transition ${
                kind === k ? "bg-brand-500 text-white" : "bg-gray-100 text-gray-700 hover:bg-gray-200"
              }`}
            >
              {OCCASION_LABELS[k]}
            </button>
          ))}
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div>
            <label className="label">{kind === "shabbat" ? "שם השבת (פרשה)" : "שם החג / האירוע"}</label>
            <select className="field" value={occasionPick} onChange={(e) => setOccasionPick(e.target.value)}>
              <option value="">— בחירה —</option>
              {kind === "shabbat"
                ? parashot.map((p) => (
                    <option key={p.date} value={p.name}>
                      {p.name} ({formatDate(p.date)})
                    </option>
                  ))
                : HOLIDAY_OPTIONS.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
              <option value={OTHER}>אחר…</option>
            </select>
          </div>
          {occasionPick === OTHER && (
            <div>
              <label className="label">שם חופשי</label>
              <input
                className="field"
                value={occasionOther}
                onChange={(e) => setOccasionOther(e.target.value)}
                placeholder={kind === "shabbat" ? "למשל: ויחי (שבת חזק)" : "למשל: בר המצווה של…"}
              />
            </div>
          )}
        </div>
      </div>

      {/* 2. Message */}
      <div className="card space-y-3">
        <div className="flex items-center justify-between">
          <h2 className="font-semibold text-gray-900">2. נוסח ההודעה ({OCCASION_LABELS[kind]})</h2>
          <span className="text-xs text-gray-500">
            {savedAt[kind] ? `נוסח שמור · עודכן ${formatDate(savedAt[kind]!)}` : "נוסח ברירת המחדל של המערכת"}
          </span>
        </div>
        <textarea
          className="field min-h-[140px]"
          value={template}
          onChange={(e) => {
            setTemplate(e.target.value);
            setTemplateMsg(null);
          }}
        />
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <button
            type="button"
            className="btn-secondary"
            disabled={savingTemplate || !template.trim() || template.trim() === saved[kind]}
            title={template.trim() === saved[kind] ? "ערכו את הנוסח כדי לשמור" : undefined}
            onClick={saveTemplate}
          >
            {savingTemplate ? "שומר…" : "שמירת הנוסח"}
          </button>
          {template.trim() !== saved[kind] && (
            <button type="button" className="text-brand-600 hover:underline" onClick={() => setTemplate(saved[kind])}>
              ביטול השינויים
            </button>
          )}
          {template !== DEFAULT_TEMPLATES[kind] && (
            <button type="button" className="text-gray-500 hover:underline" onClick={() => setTemplate(DEFAULT_TEMPLATES[kind])}>
              חזרה לנוסח המקורי של המערכת
            </button>
          )}
          {templateMsg && <span className={templateMsg.includes("✓") ? "text-emerald-700" : "text-red-700"}>{templateMsg}</span>}
        </div>
        {template.trim() !== saved[kind] && (
          <p className="text-xs text-amber-700">
            יש שינויים שלא נשמרו. אפשר לשלוח כך (חד-פעמי), או לשמור כדי שהנוסח יופיע גם בפעמים הבאות.
          </p>
        )}
        <p className="text-xs text-gray-500">
          השדות בסוגריים המרובעים מתמלאים אוטומטית: [שם התורם] — שם העולה; [שם השבת] / [שם החג/אירוע] — הבחירה למעלה.
        </p>
        <div>
          <div className="label">תצוגה מקדימה{previewName ? ` (עבור ${previewName})` : ""}</div>
          <div className="whitespace-pre-wrap rounded-lg bg-gray-50 p-3 text-sm text-gray-800">{preview}</div>
          <p className="mt-1 text-xs text-gray-500">
            {[...preview].length} תווים · {parts} {parts === 1 ? "הודעת SMS" : "הודעות SMS"} לכל נמען
          </p>
        </div>
      </div>

      {/* 3. Recipients */}
      <div className="card space-y-4">
        <h2 className="font-semibold text-gray-900">3. העולים לתורה</h2>

        {sentRows.length > 0 && (
          <div className="rounded-lg bg-emerald-50 p-3 text-sm text-emerald-900">
            <div className="mb-1 font-semibold">
              כבר קיבלו הודעה על {kind === "shabbat" ? `שבת ${occasion}` : occasion} ({sentRows.length}):
            </div>
            <div>{sentRows.map((h) => h.recipient_name || h.phone).join(" · ")}</div>
            <div className="mt-1 text-xs text-emerald-800">אפשר להוסיף עולים נוספים ולשלוח רק להם.</div>
          </div>
        )}

        <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
          <div>
            <label className="label">תושב מהרשימה</label>
            <ResidentPicker
              key={pickerKey}
              value={pickedId}
              initialLabel=""
              onChange={(id, label) => {
                setPickedId(id);
                setPickedLabel(label);
              }}
            />
          </div>
          <button type="button" className="btn-secondary" disabled={!pickedId} onClick={addResident}>
            הוספה
          </button>
        </div>

        <div className="grid gap-3 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
          <div>
            <label className="label">או: מספר טלפון (אורח)</label>
            <input
              className="field"
              dir="ltr"
              inputMode="tel"
              value={guestPhone}
              onChange={(e) => setGuestPhone(e.target.value)}
              placeholder="050-1234567"
            />
          </div>
          <div>
            <label className="label">שם</label>
            <input className="field" value={guestName} onChange={(e) => setGuestName(e.target.value)} placeholder="שם העולה" />
          </div>
          <button type="button" className="btn-secondary" disabled={!guestPhone.trim()} onClick={addGuest}>
            הוספה
          </button>
        </div>

        {recipients.length > 0 ? (
          <ul className="divide-y divide-gray-100 rounded-lg border border-gray-200">
            {recipients.map((r) => (
              <li key={r.key} className="flex items-center justify-between px-3 py-2 text-sm">
                <span>
                  {r.name || "(ללא שם)"}
                  {r.kind === "phone" && <span className="mr-2 text-gray-500" dir="ltr">{r.phone}</span>}
                  {wasSent(r) && (
                    <span className="mr-2 rounded-full bg-amber-100 px-2 py-0.5 text-xs text-amber-800">
                      כבר נשלחה לו הודעה על {occasion}
                    </span>
                  )}
                </span>
                <button
                  type="button"
                  className="text-red-600 hover:underline"
                  onClick={() => setRecipients((rs) => rs.filter((x) => x.key !== r.key))}
                >
                  הסרה
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-gray-500">עדיין לא נוספו עולים.</p>
        )}

        {error && <div className="rounded-lg bg-red-50 p-3 text-sm text-red-800">{error}</div>}

        <button type="button" className="btn-primary w-full sm:w-auto" disabled={sending || recipients.length === 0} onClick={send}>
          {sending ? "שולח…" : `שליחה ל-${recipients.length} נמענים`}
        </button>

        {results && (
          <ul className="space-y-1 text-sm">
            <li className="text-gray-600">תוצאות השליחה האחרונה:</li>
            {results.map((r, i) => (
              <li key={i} className={r.ok ? "text-emerald-700" : "text-red-700"}>
                {r.ok ? "✓" : "✗"} {r.name}
                {r.phone && <span className="mr-2 text-gray-500" dir="ltr">{r.phone}</span>}
                {r.error && ` — ${r.error}`}
              </li>
            ))}
          </ul>
        )}
      </div>

      {/* History */}
      <div className="card space-y-2">
        <h2 className="font-semibold text-gray-900">הודעות שנשלחו לאחרונה</h2>
        {history.length === 0 ? (
          <p className="text-sm text-gray-500">עדיין לא נשלחו הודעות.</p>
        ) : (
          <ul className="divide-y divide-gray-100 text-sm">
            {history.map((h) => (
              <li key={h.id} className="flex flex-wrap items-center justify-between gap-2 py-1.5">
                <span>
                  {h.recipient_name || "(ללא שם)"}
                  <span className="mr-2 text-gray-500" dir="ltr">{h.phone}</span>
                </span>
                <span className="text-gray-600">
                  {h.occasion_kind === "shabbat" ? `שבת ${h.occasion}` : h.occasion} · {formatDate(h.created_at)}{" "}
                  {h.sms_ok ? <span className="text-emerald-700">✓</span> : <span className="text-red-700">✗ נכשל</span>}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}

function todayIso(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" });
}

function formatDate(iso: string): string {
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  return d.toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "numeric" });
}
