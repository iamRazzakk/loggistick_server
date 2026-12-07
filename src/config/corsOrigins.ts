// Loads .env (dotenv) before CORS_ORIGINS is read below.
import "./index";

/**
 * Browser origins allowed to call the API (HTTP + Socket.IO).
 *
 * CORS_ORIGINS="https://admin.example.com,https://app.example.com" in .env.
 * The dev-tunnel admin dashboard is always added so it works even when
 * CORS_ORIGINS lists other sites. Empty list = any origin, without cookies.
 */
const DEV_TUNNEL_ORIGINS = [
  "https://n4xq5rvf-6001.inc1.devtunnels.ms",
  "https://rscwvmgq-6001.inc1.devtunnels.ms",
];

const envOrigins = (process.env.CORS_ORIGINS ?? "")
  .split(",")
  .map((origin) => origin.trim().replace(/\/+$/, ""))
  .filter(Boolean);

export const corsOrigins: string[] = envOrigins.length
  ? [...new Set([...envOrigins, ...DEV_TUNNEL_ORIGINS])]
  : [];
