/**
 * הודעות לעולים לתורה — the pure, shared part (used by the gabbai screen and by
 * the server action): default wording, placeholders, rendering, SMS length.
 */

export type OccasionKind = "shabbat" | "holiday";

export const DONOR_PLACEHOLDER = "[שם התורם]";
export const SHABBAT_PLACEHOLDER = "[שם השבת]";
export const HOLIDAY_PLACEHOLDER = "[שם החג/אירוע]";

const DONATION_LINK = "https://nedar.im/7017136";

export const DEFAULT_TEMPLATES: Record<OccasionKind, string> = {
  shabbat:
    `לכבוד ${DONOR_PLACEHOLDER},\n` +
    `בשבת פרשת ${SHABBAT_PLACEHOLDER} עלית לתורה בבית הכנסת בשומריה, ישר כח!\n` +
    `ניתן לתרום לקופת בית הכנסת ולקבל קבלה מוכרת לצרכי מס (סעיף 46) בקישור: ${DONATION_LINK}`,
  holiday:
    `ב${HOLIDAY_PLACEHOLDER} עלית לתורה בבית הכנסת בשומריה, ישר כח!\n` +
    `ניתן לתרום לקופת בית הכנסת ולקבל קבלה מוכרת לצרכי מס (סעיף 46) בקישור: ${DONATION_LINK}`,
};

export const OCCASION_LABELS: Record<OccasionKind, string> = { shabbat: "שבת", holiday: "חג / אירוע" };

/** Holidays and occasions with a Torah reading, as they read after "ב". */
export const HOLIDAY_OPTIONS = [
  "ראש השנה",
  "יום כיפור",
  "סוכות",
  "חול המועד סוכות",
  "שמחת תורה",
  "חנוכה",
  "ראש חודש",
  "פורים",
  "פסח",
  "חול המועד פסח",
  "שביעי של פסח",
  "שבועות",
  "יום העצמאות",
  "יום ירושלים",
  "תשעה באב",
  "תענית ציבור",
];

/** Fill the occasion and the recipient's name into the template. */
export function renderAliyahMessage(template: string, occasion: string, name: string | null): string {
  return template
    .split(SHABBAT_PLACEHOLDER).join(occasion)
    .split(HOLIDAY_PLACEHOLDER).join(occasion)
    .split(DONOR_PLACEHOLDER).join(name?.trim() || "מתפלל יקר");
}

/** How many SMS parts a Hebrew (UCS-2) message costs: 70 chars single, 67 per part. */
export function smsParts(text: string): number {
  const n = [...text].length;
  return n <= 70 ? 1 : Math.ceil(n / 67);
}
