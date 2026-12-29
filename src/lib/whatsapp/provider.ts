/**
 * WhatsApp provider adapter. The bot only depends on this interface, so moving
 * from Meta to Twilio / 019 / another BSP means adding one file and changing
 * WHATSAPP_PROVIDER — the bot logic stays untouched.
 */
export interface IncomingMessage {
  /** Provider message id — used to drop retried webhooks. */
  id: string;
  /** Sender phone, any format (normalized by the bot). */
  from: string;
  /** Text body; empty for media/stickers/etc. */
  text: string;
}

export interface WhatsAppProvider {
  /** Answer the provider's webhook-registration handshake (GET), or null. */
  verifyChallenge(url: URL): Response | null;
  /** True if the POST really came from the provider. */
  verifySignature(rawBody: string, headers: Headers): Promise<boolean>;
  /** Extract the user messages from a webhook payload (ignores status receipts). */
  parseIncoming(rawBody: string): IncomingMessage[];
  /** Send a plain-text reply. */
  sendText(to: string, text: string): Promise<{ ok: boolean; error?: string }>;
}

export async function getProvider(): Promise<WhatsAppProvider> {
  const name = (process.env.WHATSAPP_PROVIDER || "meta").toLowerCase();
  switch (name) {
    case "meta": {
      const { metaProvider } = await import("./meta");
      return metaProvider;
    }
    default:
      throw new Error(`Unknown WHATSAPP_PROVIDER: ${name}`);
  }
}
