import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, WhatsAppProvider } from "./provider";

/**
 * Meta WhatsApp Cloud API.
 *
 *   WHATSAPP_VERIFY_TOKEN     — any secret string; typed into the Meta webhook setup.
 *   WHATSAPP_APP_SECRET       — App → Settings → Basic → App secret (signs webhooks).
 *   WHATSAPP_ACCESS_TOKEN     — a permanent System User token with whatsapp_business_messaging.
 *   WHATSAPP_PHONE_NUMBER_ID  — WhatsApp → API Setup → Phone number ID.
 */
const GRAPH = "https://graph.facebook.com/v21.0";

export const metaProvider: WhatsAppProvider = {
  verifyChallenge(url) {
    if (url.searchParams.get("hub.mode") !== "subscribe") return null;
    const token = process.env.WHATSAPP_VERIFY_TOKEN;
    if (!token || url.searchParams.get("hub.verify_token") !== token) {
      return new Response("forbidden", { status: 403 });
    }
    return new Response(url.searchParams.get("hub.challenge") ?? "", { status: 200 });
  },

  async verifySignature(rawBody, headers) {
    const secret = process.env.WHATSAPP_APP_SECRET;
    const header = headers.get("x-hub-signature-256") ?? "";
    if (!secret || !header.startsWith("sha256=")) return false;
    const expected = createHmac("sha256", secret).update(rawBody, "utf8").digest();
    const given = Buffer.from(header.slice("sha256=".length), "hex");
    return given.length === expected.length && timingSafeEqual(given, expected);
  },

  parseIncoming(rawBody) {
    const out: IncomingMessage[] = [];
    let payload: any; // eslint-disable-line @typescript-eslint/no-explicit-any
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return out;
    }
    for (const entry of payload?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        for (const m of change?.value?.messages ?? []) {
          if (!m?.id || !m?.from) continue;
          const text =
            m.type === "text"
              ? String(m.text?.body ?? "")
              : m.type === "interactive"
                ? String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "")
                : m.type === "button"
                  ? String(m.button?.text ?? "")
                  : "";
          out.push({ id: m.id, from: m.from, text: text.trim() });
        }
      }
    }
    return out;
  },

  async sendText(to, text) {
    const token = process.env.WHATSAPP_ACCESS_TOKEN;
    const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
    if (!token || !phoneId) return { ok: false, error: "WhatsApp env not configured" };
    try {
      const res = await fetch(`${GRAPH}/${phoneId}/messages`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: to.replace(/\D/g, ""),
          type: "text",
          text: { body: text.slice(0, 4000) },
        }),
      });
      if (!res.ok) return { ok: false, error: `${res.status} ${await res.text()}` };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  },
};
