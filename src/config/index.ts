import dotenv from "dotenv";
import path from "path";
dotenv.config({ path: path.join(process.cwd(), ".env") });

export default {
  ip_address: process.env.IP,
  port: process.env.PORT,
  database_url: process.env.DATABASE_URL,
  node_env: process.env.NODE_ENV,
  bcrypt_salt_rounds: process.env.BCRYPT_SALT_ROUNDS,
  jwt: {
    secret: process.env.JWT_SECRET!,
    refreshSecret: process.env.JWT_REFRESH_SECRET!,
    accessExpiresIn: process.env.JWT_ACCESS_EXPIRES_IN!,
    refreshExpiresIn: process.env.JWT_REFRESH_EXPIRES_IN!,
    issuer: process.env.JWT_ISSUER!,
    audience: process.env.JWT_AUDIENCE!,
    tokenVersion: process.env.tokenVersion!,
  },
  stripe: {
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET,
    /** Hold co-pays on saved cards before the trip (see booking.copayHold). */
    copayHoldEnabled: process.env.COPAY_HOLD_ENABLED === "true",
    paymentSuccess: process.env.PAYMENT_SUCCESS_URL,
    paymentCancel: process.env.PAYMENT_CANCEL_URL,
  },
  email: {
    // QA-14/19: automated mail goes out as "LOGISS RIDES <EMAIL_FROM>" with
    // EMAIL_REPLY_TO, never as the SMTP login (a developer's Gmail).
    from: process.env.EMAIL_FROM,
    fromName: process.env.EMAIL_FROM_NAME || "LOGISS RIDES",
    replyTo: process.env.EMAIL_REPLY_TO,
    user: process.env.EMAIL_USER,
    port: process.env.EMAIL_PORT,
    host: process.env.EMAIL_HOST,
    pass: process.env.EMAIL_PASS,
  },
  app: {
    downloadUrl:
      process.env.APP_DOWNLOAD_URL || "https://loggistick.com/download",
  },
  mfa: {
    // Phase 3: authenticator-app codes for dashboard staff (helpers/totp.ts).
    issuer: process.env.MFA_ISSUER || "LOGISS RIDES",
    // 32 bytes, hex or base64. Encrypts stored MFA secrets.
    encryptionKey: process.env.MFA_ENCRYPTION_KEY,
    // "true": Super Admins and dispatchers must set up MFA at their next login.
    required: process.env.MFA_REQUIRED === "true",
  },
  dashboard: {
    // Invitation and login links in staff emails (QA-19).
    url: (process.env.DASHBOARD_URL || "https://dashboard.logissllc.com").replace(/\/+$/, ""),
  },
  social: {
    google_client_id: process.env.GOOGLE_CLIENT_ID,
    facebook_client_id: process.env.FACEBOOK_CLIENT_ID,
    google_client_secret: process.env.GOOGLE_CLIENT_SECRET,
    facebook_client_secret: process.env.FACEBOOK_CLIENT_SECRET,
  },
  admin: {
    email: process.env.ADMIN_EMAIL,
    password: process.env.ADMIN_PASSWORD,
  },
  bullMQ: {
    host: process.env.BULLMQIP!,
    port: process.env.BULLMQPORT!,
  },

  twilio: {
    accountSid: process.env.TWILIO_ACCOUNT_SID,
    authToken: process.env.TWILIO_AUTH_TOKEN,
    twilioNumber: process.env.TWILIO_NUMBER,
    // QA-14: a Messaging Service (A2P 10DLC campaign) instead of one number.
    messagingServiceSid: process.env.TWILIO_MESSAGING_SERVICE_SID,
  },
  // QA-14: text messages stay off until a provider is set up and SMS_ENABLED=true.
  sms: {
    enabled: process.env.SMS_ENABLED === "true",
    provider: process.env.SMS_PROVIDER || "twilio",
    // Public URL Twilio posts STOP / START replies to (signature check).
    inboundUrl: process.env.SMS_INBOUND_URL,
  },
  // QA-14: dispatch mailbox for staff notices (e.g. dispatch@logissllc.com).
  notify: {
    dispatchEmail: process.env.DISPATCH_EMAIL,
  },

  googleMapApi: {
    apiKey: process.env.GOOGLE_MAPS_API_KEY!,
  },
  /** IANA zone of service dates and pickup times (wall clock of the riders). */
  businessTimeZone: process.env.BUSINESS_TIME_ZONE || "America/New_York",
  firebase: {
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n"),
  },
};
