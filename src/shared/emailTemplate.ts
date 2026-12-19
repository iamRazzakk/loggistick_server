import {
  ICreateAccount,
  IResetPassword,
} from "../types/emailTemplate";
import config from "../config";

const BRAND_NAME = "LOGISS";
const BRAND_LOGO =
  "https://res.cloudinary.com/dnsktebcu/image/upload/v1789443746/logo_1_w0yohk.png";
const BRAND_COLOR = "#1E4A8C";

const logoHtml = `
    <img src="${BRAND_LOGO}" alt="${BRAND_NAME} Logo" style="display: block; margin: 0 auto 20px; width:150px" />
`;

const footerHtml = `
    <p style="color: #999; font-size: 12px; text-align: center;">&copy; ${new Date().getFullYear()} ${BRAND_NAME}. All rights reserved.</p>
`;

const createAccount = (values: ICreateAccount) => {
  const data = {
    to: values.email,
    subject: `Verify your ${BRAND_NAME} account`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hey, ${values.name}!</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Thank you for signing up for ${BRAND_NAME}. Please verify your email address to activate your account.</p>

                    <div style="text-align: center;">
                        <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Your single use code is:</p>
                        <div style="background-color: ${BRAND_COLOR}; width: 120px; padding: 10px; text-align: center; border-radius: 8px; color: #fff; font-size: 25px; letter-spacing: 2px; margin: 20px auto;">${values.otp}</div>
                        <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">This code is valid for 3 minutes.</p>
                    </div>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">If you did not sign up for ${BRAND_NAME}, please ignore this email.</p>
                    ${footerHtml}

                </div>
            </body>
        `,
  };

  return data;
};

const resetPassword = (values: IResetPassword) => {
  const data = {
    to: values.email,
    subject: `Reset your ${BRAND_NAME} password`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Reset your password</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Use the code below to reset your ${BRAND_NAME} password.</p>

                    <div style="text-align: center;">
                        <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Your single use code is:</p>
                        <div style="background-color: ${BRAND_COLOR}; width: 120px; padding: 10px; text-align: center; border-radius: 8px; color: #fff; font-size: 25px; letter-spacing: 2px; margin: 20px auto;">${values.otp}</div>
                        <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">This code is valid for 3 minutes.</p>
                    </div>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">If you did not request a password reset, please ignore this email.</p>
                    ${footerHtml}

                </div>
            </body>
        `,
  };
  return data;
};

// Rider / driver account made by staff (QA-19): a single-use link to set the
// password, then sign in in the mobile app. The password is never emailed.
const appAccountSetup = (values: {
  email: string;
  name: string;
  accountLabel: string;
  setupUrl: string;
  expiresInHours: number;
  downloadAppUrl?: string;
  supportEmail?: string;
}) => {
  const downloadAppUrl = values.downloadAppUrl || config.app.downloadUrl;
  const support = values.supportEmail
    ? `If you did not expect this email, contact <a href="mailto:${values.supportEmail}" style="color: ${BRAND_COLOR};">${values.supportEmail}</a>.`
    : "If you did not expect this email, you can ignore it.";
  const data = {
    to: values.email,
    subject: `Set up your ${BRAND_NAME} RIDES account`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hello ${values.name},</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">A ${BRAND_NAME} RIDES ${values.accountLabel} account has been created for you. Set your password to start using the app.</p>

                    <p style="text-align: center; margin: 28px 0;">
                        <a href="${values.setupUrl}" style="background-color: ${BRAND_COLOR}; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 16px; display: inline-block;">Set your password</a>
                    </p>

                    <p style="color: #555; font-size: 14px; line-height: 1.5; margin-bottom: 12px;">This link works once and expires in ${values.expiresInHours} hours. Your sign-in email is <strong>${values.email}</strong>. If the link has expired, tap "Forgot password" in the app.</p>

                    <div style="text-align: center; margin: 24px 0;">
                        <a href="${downloadAppUrl}" target="_blank" rel="noopener noreferrer" style="color: ${BRAND_COLOR}; font-size: 14px;">Download the ${BRAND_NAME} RIDES app</a>
                    </div>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">${support}</p>
                    ${footerHtml}

                </div>
            </body>
        `,
  };
  return data;
};

// Dashboard staff invitation (QA-19): a single-use link to set a password.
// The password is never put in an email.
const dispatcherInvited = (values: {
  email: string;
  firstName: string;
  lastName: string;
  roleLabel: string;
  inviteUrl: string;
  loginUrl: string;
  expiresInHours: number;
  supportEmail?: string;
}) => {
  const support = values.supportEmail
    ? `If you did not expect this invitation, contact <a href="mailto:${values.supportEmail}" style="color: ${BRAND_COLOR};">${values.supportEmail}</a>.`
    : "If you did not expect this invitation, you can ignore this email.";
  const data = {
    to: values.email,
    subject: `Your ${BRAND_NAME} RIDES dashboard invitation`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hello ${values.firstName} ${values.lastName},</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">You have been invited to the ${BRAND_NAME} RIDES dashboard as <strong>${values.roleLabel}</strong>. Accept the invitation to set your password and activate your access.</p>

                    <p style="text-align: center; margin: 28px 0;">
                        <a href="${values.inviteUrl}" style="background-color: ${BRAND_COLOR}; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 16px; display: inline-block;">Accept invitation</a>
                    </p>

                    <p style="color: #555; font-size: 14px; line-height: 1.5; margin-bottom: 12px;">This link works once and expires in ${values.expiresInHours} hours. Your sign-in email is <strong>${values.email}</strong>.</p>

                    <p style="color: #555; font-size: 14px; line-height: 1.5; margin-bottom: 24px;">After that, sign in at <a href="${values.loginUrl}" style="color: ${BRAND_COLOR};">${values.loginUrl}</a>.</p>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">${support}</p>
                    ${footerHtml}

            </body>
        `,
  };
  return data;
};

// driver application approved
const driverApproved = (values: { email: string; name: string }) => {
  const data = {
    to: values.email,
    subject: `Your ${BRAND_NAME} driver account has been approved`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hey, ${values.name}!</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Good news: your ${BRAND_NAME} driver application has been reviewed and <strong>approved</strong>.</p>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 24px;">You can now log in to the ${BRAND_NAME} app with your email and password and start taking trips.</p>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">If you did not apply to drive with ${BRAND_NAME}, please contact support.</p>
                    ${footerHtml}

                </div>
            </body>
        `,
  };
  return data;
};

// driver application rejected
const driverRejected = (values: {
  email: string;
  name: string;
  reason?: string;
}) => {
  const data = {
    to: values.email,
    subject: `Update on your ${BRAND_NAME} driver application`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hey, ${values.name}!</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Thank you for applying to drive with ${BRAND_NAME}. After reviewing your application, we are unable to approve it at this time.</p>
${
  values.reason
    ? `
                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;"><strong>Reason:</strong> ${values.reason}</p>
`
    : ""
}
                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 24px;">If you have questions or would like to know more, please contact our support team.</p>

                    ${footerHtml}

                </div>
            </body>
        `,
  };
  return data;
};

// driver application: more information requested
const driverInfoRequested = (values: {
  email: string;
  name: string;
  note: string;
}) => {
  const data = {
    to: values.email,
    subject: `More information needed for your ${BRAND_NAME} driver application`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hey, ${values.name}!</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">We reviewed your ${BRAND_NAME} driver application and need a little more information before we can decide.</p>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;"><strong>What we need:</strong> ${values.note}</p>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 24px;">Please open the ${BRAND_NAME} app, update your application and submit it again.</p>

                    ${footerHtml}

                </div>
            </body>
        `,
  };
  return data;
};

const P = (text: string) =>
  `<p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">${text}</p>`;

const documentEmail = (to: string, subject: string, name: string, paragraphs: string[]) => ({
  to,
  subject,
  html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">
                    ${logoHtml}
                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hey, ${name}!</h2>
                    ${paragraphs.map(P).join("\n                    ")}
                    ${footerHtml}
                </div>
            </body>
        `,
});

// QA-13: one driver document was rejected or must be uploaded again
const driverDocumentReviewed = (values: {
  email: string;
  name: string;
  category: string;
  decision: "rejected" | "replacement_requested";
  reason: string;
}) =>
  documentEmail(
    values.email,
    values.decision === "rejected"
      ? `Your ${values.category} was not accepted`
      : `Please upload a new ${values.category}`,
    values.name,
    [
      values.decision === "rejected"
        ? `We reviewed your <strong>${values.category}</strong> and could not accept it.`
        : `We need a new copy of your <strong>${values.category}</strong>.`,
      `<strong>Reason:</strong> ${values.reason}`,
      `Please open the ${BRAND_NAME} app and upload this document again. Your other documents stay as they are.`,
    ],
  );

// QA-13: a driver document expires soon / has expired (dates MM/DD/YYYY)
const driverDocumentExpiring = (values: {
  email: string;
  name: string;
  category: string;
  date: string;
  expired: boolean;
}) =>
  documentEmail(
    values.email,
    values.expired
      ? `Your ${values.category} has expired`
      : `Your ${values.category} expires on ${values.date}`,
    values.name,
    [
      values.expired
        ? `Your <strong>${values.category}</strong> expired on ${values.date}.`
        : `Your <strong>${values.category}</strong> expires on ${values.date}.`,
      `Please open the ${BRAND_NAME} app and upload a new one.`,
    ],
  );

// report assigned email template
const reportAssigned = (values: {
  email: string;
  name: string;
  reportId: string;
  reportTitle: string;
  reportDescription: string;
  reportStatus: string;
  reportCreatedAt: string;
}) => {
  const statusMap: Record<
    string,
    { bg: string; text: string; border: string }
  > = {
    pending: { bg: "#fffbeb", text: "#b45309", border: "#fde68a" },
    approved: { bg: "#ecfdf5", text: "#047857", border: "#a7f3d0" },
    rejected: { bg: "#fef2f2", text: "#b91c1c", border: "#fecaca" },
  };

  const statusStyle = statusMap[values.reportStatus?.toLowerCase()] || {
    bg: "#f1f5f9",
    text: "#475569",
    border: "#cbd5e1",
  };

  const data = {
    to: values.email,
    subject: `Report assigned to you`,
    html: `
      <body style="margin: 0; padding: 0; background-color: #f4f6f8; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; -webkit-font-smoothing: antialiased;">
        <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f4f6f8; padding: 40px 16px;">
          <tr>
            <td align="center">
              <table width="100%" cellpadding="0" cellspacing="0" style="max-width: 600px; background-color: #ffffff; border-radius: 12px; overflow: hidden; box-shadow: 0 4px 24px rgba(0, 0, 0, 0.06); border: 1px solid #e5e7eb;">
                
                <!-- Brand Header -->
                <tr>
                  <td style="padding: 32px 32px 20px 32px; text-align: center; border-bottom: 1px solid #f0f2f5;">
                    ${logoHtml}
                    <div style="display: inline-block; background-color: #eef2ff; color: ${BRAND_COLOR}; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.8px; padding: 5px 12px; border-radius: 20px; margin-top: 6px;">
                      Report Notification
                    </div>
                  </td>
                </tr>

                <!-- Content Area -->
                <tr>
                  <td style="padding: 32px 32px 24px 32px;">
                    <h2 style="margin: 0 0 12px 0; color: #0f172a; font-size: 20px; font-weight: 700; line-height: 1.4;">
                      Hey ${values.name},
                    </h2>
                    <p style="margin: 0 0 24px 0; color: #475569; font-size: 15px; line-height: 1.6;">
                      A report has been assigned or updated under your account. Please review the details below:
                    </p>

                    <!-- SaaS Meta Table -->
                    <table width="100%" cellpadding="0" cellspacing="0" style="background-color: #f8fafc; border: 1px solid #e2e8f0; border-radius: 10px; margin-bottom: 24px; border-collapse: separate; border-spacing: 0; overflow: hidden;">
                      <tr>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0; width: 35%; font-size: 12px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
                          Report ID
                        </td>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0; font-size: 14px; font-weight: 700; font-family: 'SFMono-Regular', Consolas, Menlo, monospace; color: ${BRAND_COLOR};">
                          ${values.reportId}
                        </td>
                      </tr>
                      <tr>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
                          Reason / Title
                        </td>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0; font-size: 14px; font-weight: 600; color: #1e293b;">
                          ${values.reportTitle}
                        </td>
                      </tr>
                      <tr>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0; font-size: 12px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
                          Status
                        </td>
                        <td style="padding: 14px 18px; border-bottom: 1px solid #e2e8f0;">
                          <span style="display: inline-block; padding: 4px 10px; font-size: 12px; font-weight: 600; text-transform: capitalize; border-radius: 6px; background-color: ${statusStyle.bg}; color: ${statusStyle.text}; border: 1px solid ${statusStyle.border};">
                            ${values.reportStatus}
                          </span>
                        </td>
                      </tr>
                      <tr>
                        <td style="padding: 14px 18px; font-size: 12px; font-weight: 600; color: #64748b; text-transform: uppercase; letter-spacing: 0.5px;">
                          Created At
                        </td>
                        <td style="padding: 14px 18px; font-size: 14px; color: #475569;">
                          ${values.reportCreatedAt}
                        </td>
                      </tr>
                    </table>

                    <!-- Note / Message Callout -->
                    ${
                      values.reportDescription
                        ? `
                    <div style="background-color: #f0f7ff; border-left: 4px solid ${BRAND_COLOR}; border-radius: 0 8px 8px 0; padding: 16px; margin-bottom: 24px;">
                      <p style="margin: 0 0 6px 0; font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.6px; color: ${BRAND_COLOR};">
                        Latest Internal Note / Message:
                      </p>
                      <p style="margin: 0; font-size: 14px; color: #1e293b; line-height: 1.6; white-space: pre-wrap;">
                        ${values.reportDescription}
                      </p>
                    </div>`
                        : ""
                    }

                    <p style="margin: 0; font-size: 14px; color: #64748b; line-height: 1.5;">
                      Please log in to the dashboard to inspect complete details, attached documents, or update the investigation status.
                    </p>
                  </td>
                </tr>

                <!-- Footer -->
                <tr>
                  <td style="background-color: #fafbfc; padding: 24px 32px; text-align: center; border-top: 1px solid #f0f2f5;">
                    <p style="margin: 0 0 10px 0; font-size: 12px; color: #94a3b8; line-height: 1.5;">
                      This is an automated notification from ${BRAND_NAME}. If you did not expect this email, please contact support.
                    </p>
                    ${footerHtml}
                  </td>
                </tr>

              </table>
            </td>
          </tr>
        </table>
      </body>
    `,
  };
  return data;
};

// ---- HTML escaping -------------------------------------------------------
// Names, report text etc. come from users (public signup included). Without
// escaping, a sign-up name like <a href="https://evil">Verify</a> lands as a
// real link in an email sent from our domain. Every string value is escaped
// for the HTML body; `to` and `subject` are plain text and keep raw values.
const escapeHtml = (value: string) =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

const escapeValues = <T extends object>(values: T): T => {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(values ?? {})) {
    out[key] = typeof value === "string" ? escapeHtml(value) : value;
  }
  return out as T;
};

const withEscapedHtml =
  <T extends object, R extends { to: string; subject: string; html: string }>(
    build: (values: T) => R,
  ) =>
  (values: T): R => {
    const raw = build(values);
    const safe = build(escapeValues(values));
    return { ...safe, to: raw.to, subject: raw.subject };
  };

/** QA-18: an existing app account was also given dashboard access. */
const dashboardAccessGranted = (values: {
  email: string;
  firstName: string;
  lastName: string;
  roleLabel: string;
  loginUrl: string;
  supportEmail?: string;
}) => {
  const support = values.supportEmail
    ? `If you did not expect this, contact <a href="mailto:${values.supportEmail}" style="color: ${BRAND_COLOR};">${values.supportEmail}</a>.`
    : "If you did not expect this, contact your LOGISS administrator.";
  return {
    to: values.email,
    subject: `You now have ${BRAND_NAME} RIDES dashboard access`,
    html: `
            <body style="font-family: Arial, sans-serif; background-color: #f9f9f9; margin: 50px; padding: 20px; color: #555;">
                <div style="width: 100%; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #fff; border-radius: 10px; box-shadow: 0 0 10px rgba(0,0,0,0.1);">

                    ${logoHtml}

                    <h2 style="color: ${BRAND_COLOR}; font-size: 24px; margin-bottom: 20px;">Hello ${values.firstName} ${values.lastName},</h2>

                    <p style="color: #555; font-size: 16px; line-height: 1.5; margin-bottom: 20px;">Your ${BRAND_NAME} RIDES account now also has dashboard access as <strong>${values.roleLabel}</strong>. Your app account, trips and history stay as they are.</p>

                    <p style="text-align: center; margin: 28px 0;">
                        <a href="${values.loginUrl}" style="background-color: ${BRAND_COLOR}; color: #fff; text-decoration: none; padding: 12px 28px; border-radius: 8px; font-size: 16px; display: inline-block;">Open the dashboard</a>
                    </p>

                    <p style="color: #555; font-size: 14px; line-height: 1.5; margin-bottom: 24px;">Sign in with <strong>${values.email}</strong> and the password you already use in the app.</p>

                    <p style="color: #999; font-size: 12px; text-align: center; margin-top: 30px;">${support}</p>
                    ${footerHtml}

            </body>
        `,
  };
};

/**
 * QA-14: any catalog notice (trip, payment, account...). Body text is plain:
 * blank lines start a new paragraph. Escaped by withEscapedHtml.
 */
const notice = (values: { email: string; name: string; subject: string; body: string }) =>
  documentEmail(
    values.email,
    values.subject,
    values.name || "there",
    values.body
      .split(/\n{2,}/)
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p, i) => (i === 0 ? dropGreeting(p) : p))
      .filter(Boolean),
  );

/**
 * QA 2026-12-19: the email heading already says "Hey, <name>!", and catalog
 * bodies (shared with push/SMS) start with "Hi <name>, ..." — greeted twice.
 * Drop that opening greeting in email only.
 */
const dropGreeting = (text: string) => {
  const rest = text.replace(/^(hi|hello|hey|dear)\b[^,.!]{0,80}[,!]\s*/i, "");
  return rest ? rest.charAt(0).toUpperCase() + rest.slice(1) : text;
};

export const emailTemplate = {
  notice: withEscapedHtml(notice),
  dashboardAccessGranted: withEscapedHtml(dashboardAccessGranted),
  createAccount: withEscapedHtml(createAccount),
  resetPassword: withEscapedHtml(resetPassword),
  appAccountSetup: withEscapedHtml(appAccountSetup),
  dispatcherInvited: withEscapedHtml(dispatcherInvited),
  driverApproved: withEscapedHtml(driverApproved),
  driverRejected: withEscapedHtml(driverRejected),
  driverInfoRequested: withEscapedHtml(driverInfoRequested),
  reportAssigned: withEscapedHtml(reportAssigned),
  driverDocumentReviewed: withEscapedHtml(driverDocumentReviewed),
  driverDocumentExpiring: withEscapedHtml(driverDocumentExpiring),
};
