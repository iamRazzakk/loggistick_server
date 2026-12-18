// Phase 3 (2026-12-18): accounts that got their password by email before
// QA-19 (dashboard users, and riders / drivers created by staff). That
// password sat in a mailbox, so it is replaced: the account gets a random
// password nobody knows, every session is ended, and the person gets a
// single-use set-password link (48 h), the same as a new invitation.
//
// DRY RUN by default (lists who would be reset, changes nothing). Run from the
// server folder after `npm run build` (the link is sent by the built code):
//   node scripts/data-fixes/reset-emailed-passwords.cjs --created-before=2026-12-17
//   node scripts/data-fixes/reset-emailed-passwords.cjs --created-before=2026-12-17 --apply
//
// Options:
//   --created-before=YYYY-MM-DD  required: the day QA-19 went live (accounts
//                                created later never got a password by email)
//   --roles=DISPATCHER,DRIVER,USER  which accounts (default DISPATCHER)
//       DISPATCHER: dashboard users whose main role is dispatcher (all were
//                   created by staff). Riders/drivers with added dashboard
//                   access chose their own password and are left out.
//       USER:       riders created by staff, recognised by the made-up date
//                   of birth staff creation used to store (see
//                   audit-rider-eligibility-links.cjs). Self sign-ups are left out.
//       DRIVER:     every email/password driver created before the date. The
//                   database can't tell staff-created drivers from sign-ups,
//                   so prefer --emails for drivers.
//   --emails=a@x.com,b@y.com     only these accounts (any role in --roles)
//   --no-email                   reset and log out, but send no link (the
//                                person uses "Forgot password")
//   --apply                      do it
//
// Skipped always: Super Admins, banned and social-login accounts, and anyone
// who set their own password (passwordChangedAt, recorded from Phase 3 on).
// Output never contains a password, a token or a link.
if (!process.env.DATABASE_URL) require("dotenv").config({ path: ".env" });
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");

const arg = (name) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : undefined;
};
const APPLY = process.argv.includes("--apply");
const NO_EMAIL = process.argv.includes("--no-email");
const beforeRaw = arg("created-before");
const roles = (arg("roles") || "DISPATCHER")
  .split(",")
  .map((r) => r.trim().toUpperCase())
  .filter(Boolean);
const emails = (arg("emails") || "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);

const KIND = { DISPATCHER: "dashboard", DRIVER: "driver", USER: "rider" };
const LABEL = { DISPATCHER: undefined, DRIVER: "Driver", USER: "Rider" };

const fail = (msg) => {
  console.error(`\n${msg}\n`);
  process.exit(1);
};
if (!beforeRaw || !/^\d{4}-\d{2}-\d{2}$/.test(beforeRaw)) {
  fail("--created-before=YYYY-MM-DD is required (the day QA-19 went live).");
}
const before = new Date(`${beforeRaw}T00:00:00Z`);
const unknown = roles.filter((r) => !KIND[r]);
if (unknown.length) fail(`Unknown role(s): ${unknown.join(", ")}. Use DISPATCHER, DRIVER, USER.`);

const mask = (email) => {
  const [name, domain] = String(email || "").split("@");
  if (!domain) return "(no email)";
  return `${name.slice(0, 2)}${"*".repeat(Math.max(1, name.length - 2))}@${domain}`;
};
// Staff-created riders without a date of birth got a random one, down to the millisecond.
const looksGenerated = (v) => {
  if (!v) return false;
  const d = new Date(v);
  return !Number.isNaN(d.getTime()) && (d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0);
};

(async () => {
  await mongoose.connect(process.env.DATABASE_URL);
  const users = mongoose.connection.collection("users");

  const base = {
    createdAt: { $lt: before },
    role: { $in: roles, $ne: "SUPER_ADMIN" },
    isBanned: { $ne: true },
    password: { $exists: true, $nin: [null, ""] },
    passwordChangedAt: { $exists: false },
    $or: [{ authProvider: { $exists: false } }, { authProvider: "local" }],
    ...(emails.length ? { email: { $in: emails } } : {}),
  };
  const found = await users
    .find(base, {
      projection: { email: 1, role: 1, firstName: 1, lastName: 1, middleName: 1, dateOfBirth: 1, createdAt: 1 },
    })
    .sort({ role: 1, createdAt: 1 })
    .toArray();

  // Riders: only staff-created ones, unless named in --emails.
  const candidates = found.filter((u) => u.role !== "USER" || emails.length || looksGenerated(u.dateOfBirth));

  console.log(`\nAccounts created before ${beforeRaw}, roles ${roles.join(", ")}${emails.length ? `, ${emails.length} email(s) given` : ""}:`);
  console.log(`  ${candidates.length} to reset (${found.length - candidates.length} self sign-up riders left out)\n`);
  for (const u of candidates) {
    console.log(`  ${u._id}  ${u.role.padEnd(10)}  ${mask(u.email)}  created ${new Date(u.createdAt).toISOString().slice(0, 10)}`);
  }
  if (emails.length) {
    const seen = new Set(candidates.map((u) => String(u.email).toLowerCase()));
    const missing = emails.filter((e) => !seen.has(e));
    if (missing.length) {
      console.log(`\n  Not reset (not found, other role, newer, banned, social login or own password): ${missing.map(mask).join(", ")}`);
    }
  }

  if (!APPLY) {
    console.log("\n  (dry run — nothing changed. Run again with --apply)\n");
    await mongoose.disconnect();
    return;
  }

  let sendLink = null;
  if (!NO_EMAIL) {
    const built = path.resolve("dist/app/modules/user/user.invite.js");
    if (!fs.existsSync(built)) fail("dist/ not found: run `npm run build` first (or use --no-email).");
    sendLink = require(built).sendAccountSetupLink;
  }

  const rounds = Number(process.env.BCRYPT_SALT_ROUNDS) || 10;
  let done = 0;
  let mailFailed = 0;
  for (const u of candidates) {
    const hash = await bcrypt.hash(crypto.randomBytes(32).toString("base64url"), rounds);
    // Only if still untouched (no own password set since the dry run).
    const res = await users.updateOne(
      { _id: u._id, passwordChangedAt: { $exists: false } },
      { $set: { password: hash }, $inc: { tokenVersion: 1 } },
    );
    if (res.modifiedCount !== 1) {
      console.log(`  skipped ${u._id} (changed meanwhile)`);
      continue;
    }
    done += 1;
    if (sendLink) {
      try {
        await sendLink(u, KIND[u.role], { sentBy: null, roleLabel: LABEL[u.role] });
        console.log(`  reset + link queued  ${u._id}  ${mask(u.email)}`);
      } catch (error) {
        mailFailed += 1;
        console.log(`  reset, LINK NOT QUEUED (${error && error.name})  ${u._id}  ${mask(u.email)}`);
      }
    } else {
      console.log(`  reset (no link)  ${u._id}  ${mask(u.email)}`);
    }
  }
  console.log(`\n  Done: ${done} reset, ${mailFailed} link(s) not queued.`);
  console.log("  Delivery status: dashboard Users → Invitations, or the invitelogs collection.\n");
  await mongoose.disconnect();
  // The mail queue keeps a Redis connection open.
  setTimeout(() => process.exit(0), 1000);
})().catch((error) => {
  console.error(error && error.name, error && error.message);
  process.exit(1);
});
