/**
 * QA-14 text messages. Twilio's REST API through fetch (no SDK package).
 * Nothing is sent unless SMS_ENABLED=true and the account keys are set; the
 * caller records the message as skipped ("not_configured") instead.
 */
import crypto from "crypto";
import config from "../config";

export class SmsError extends Error {
  constructor(
    public code: string,
    /** Worth trying again (network, 5xx, rate limit). */
    public retryable: boolean,
  ) {
    super(`SMS failed: ${code}`);
    this.name = "SmsError";
  }
}

export const smsConfigured = () =>
  Boolean(
    config.sms.enabled &&
      config.sms.provider === "twilio" &&
      config.twilio.accountSid &&
      config.twilio.authToken &&
      (config.twilio.messagingServiceSid || config.twilio.twilioNumber),
  );

/** US numbers: 10 digits get +1. Anything that isn't a plausible E.164 number is null. */
export const toE164 = (raw?: string | null) => {
  const digits = String(raw ?? "").replace(/[^\d+]/g, "");
  if (!digits) return null;
  if (digits.startsWith("+")) return /^\+[1-9]\d{7,14}$/.test(digits) ? digits : null;
  if (/^\d{10}$/.test(digits)) return `+1${digits}`;
  if (/^1\d{10}$/.test(digits)) return `+${digits}`;
  return null;
};

export const maskPhone = (phone: string) => phone.replace(/\d(?=\d{4})/g, "•");

/** Every message starts with the brand, as the matrix samples do. */
export const smsText = (body: string) => {
  const text = body.startsWith("LOGISS RIDES") ? body : `LOGISS RIDES: ${body}`;
  return text.length > 320 ? `${text.slice(0, 317)}...` : text;
};

export const sendSms = async (to: string, body: string): Promise<{ id: string }> => {
  if (!smsConfigured()) throw new SmsError("not_configured", false);
  const phone = toE164(to);
  if (!phone) throw new SmsError("invalid_number", false);
  const { accountSid, authToken, messagingServiceSid, twilioNumber } = config.twilio;
  const form = new URLSearchParams({ To: phone, Body: smsText(body) });
  if (messagingServiceSid) form.set("MessagingServiceSid", messagingServiceSid);
  else form.set("From", String(twilioNumber));

  let res: Response;
  try {
    res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${accountSid}:${authToken}`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form,
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    throw new SmsError("network", true);
  }
  const data = (await res.json().catch(() => ({}))) as { sid?: string; code?: number };
  if (!res.ok) {
    // 21610: the person replied STOP. 21211/21614: not a valid mobile number.
    const code = data.code ? `twilio_${data.code}` : `http_${res.status}`;
    throw new SmsError(code, res.status >= 500 || res.status === 429);
  }
  return { id: String(data.sid ?? "") };
};

/**
 * Twilio signs inbound webhooks: HMAC-SHA1 of the URL plus the sorted form
 * fields, base64, with the auth token. https://www.twilio.com/docs/usage/security
 */
export const validTwilioSignature = (
  url: string,
  params: Record<string, unknown>,
  signature: string | undefined,
) => {
  const token = config.twilio.authToken;
  if (!token || !signature) return false;
  const data = Object.keys(params)
    .sort()
    .reduce((acc, key) => acc + key + String(params[key] ?? ""), url);
  const expected = crypto.createHmac("sha1", token).update(data).digest("base64");
  const a = Buffer.from(expected);
  const b = Buffer.from(signature);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

/** STOP-family keywords revoke consent, START-family give it back (CTIA). */
export const smsKeyword = (body: string): "stop" | "start" | null => {
  const word = body.trim().toUpperCase();
  if (["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT", "REVOKE", "OPTOUT"].includes(word)) return "stop";
  if (["START", "YES", "UNSTOP", "OPTIN"].includes(word)) return "start";
  return null;
};
