import nodemailer from "nodemailer";
import config from "../config";

const transporter = nodemailer.createTransport({
  host: config.email.host,
  port: Number(config.email.port),
  pool: true,
  maxConnections: 5,
  auth: {
    user: config.email.user,
    pass: config.email.pass,
  },
});

/** "LOGISS RIDES <noreply@…>" from EMAIL_FROM; the SMTP login only as a fallback. */
export const senderAddress = () => {
  const address = config.email.from || config.email.user;
  return { name: config.email.fromName, address: String(address ?? "") };
};

export const sendEmail = async (to: string, subject: string, html: string) => {
  await transporter.sendMail({
    from: senderAddress(),
    ...(config.email.replyTo ? { replyTo: config.email.replyTo } : {}),
    to,
    subject,
    html,
  });
};
