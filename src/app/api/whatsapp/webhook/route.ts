import { getProvider } from "@/lib/whatsapp/provider";
import { handleIncoming } from "@/lib/whatsapp/bot";

/**
 * WhatsApp webhook for the maintenance bot.
 *   GET  — the provider's one-time registration handshake.
 *   POST — incoming messages: verify signature → bot → reply.
 *
 * Processing is inline (Claude + tools usually take a few seconds). If the
 * provider retries before we answer, the unique message id in
 * whatsapp_messages makes the retry a no-op.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function GET(request: Request) {
  const provider = await getProvider();
  return provider.verifyChallenge(new URL(request.url)) ?? new Response("ok");
}

export async function POST(request: Request) {
  const provider = await getProvider();
  const raw = await request.text();

  if (!(await provider.verifySignature(raw, request.headers))) {
    return new Response("invalid signature", { status: 401 });
  }

  for (const msg of provider.parseIncoming(raw)) {
    try {
      const reply = await handleIncoming(msg);
      if (reply) await provider.sendText(msg.from, reply);
    } catch (e) {
      console.error("whatsapp webhook:", e);
    }
  }

  // Always 200 once authenticated, so the provider doesn't retry our errors.
  return new Response("ok");
}
