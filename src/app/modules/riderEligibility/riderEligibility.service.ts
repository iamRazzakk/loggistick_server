import { StatusCodes } from "http-status-codes";
import { AnyBulkWriteOperation, Types } from "mongoose";
import { USER_ROLES } from "../../../enums/user";
import { JwtPayload } from "jsonwebtoken";
import ApiError from "../../../errors/ApiErrors";
import { businessToday } from "../../../util/businessTime";
import { County } from "../serviceAndTariff";
import { User } from "../user";
import { collectSystemLogChanges, SystemLogServices } from "../systemLog";
import { notify } from "../notify";
import { logger } from "../../../shared/logger";
import {
  EligibilityStatus,
  IRiderEligibility,
  RiderEligibility,
} from "./riderEligibility.model";
import {
  authorizationKeyOf,
  EligibilityField,
  nameKeyOf,
  normalizePhone,
  ParsedRow,
  phoneKeyOf,
  readSheet,
  toParsedRows,
} from "./riderEligibility.parse";

const MAX_IMPORT_ROWS = 20000;

type Actor = JwtPayload | undefined;
const actorId = (actor: Actor) => {
  const id = actor?.id ? String(actor.id) : "";
  return id && Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;
};

const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Stored status, or "expired" once validTo has passed / before validFrom = not yet valid. */
export const effectiveStatusOf = (
  rec: Pick<IRiderEligibility, "status" | "validFrom" | "validTo">,
  today = businessToday(),
): EligibilityStatus | "not_yet_valid" => {
  if (rec.status !== "active") return rec.status;
  if (rec.validTo && rec.validTo < today) return "expired";
  if (rec.validFrom && rec.validFrom > today) return "not_yet_valid";
  return "active";
};

const ymdOfDate = (value: unknown): string => {
  if (!value) return "";
  const d = value instanceof Date ? value : new Date(String(value));
  if (Number.isNaN(d.getTime())) return "";
  return d.toISOString().slice(0, 10);
};

const loadCountyOrThrow = async (countyId: string) => {
  if (!Types.ObjectId.isValid(countyId))
    throw new ApiError(StatusCodes.BAD_REQUEST, "Funding Source is not valid.");
  const county = await County.findById(countyId)
    .select("name isActive eligibility payersId")
    .populate("payersId", "name")
    .lean<{
      _id: Types.ObjectId;
      name?: string;
      isActive?: boolean;
      eligibility?: { authorizationIdRequired?: boolean };
      payersId?: { name?: string } | null;
    }>();
  if (!county) throw new ApiError(StatusCodes.NOT_FOUND, "Funding Source not found.");
  return county;
};

export const fundingSourceLabel = (county: {
  name?: string;
  payersId?: unknown;
}) => {
  // The Funding Source's own name, as the dashboard lists it. The linked
  // payer is a billing record (several Funding Sources can share one, e.g. a
  // demo payer), so its name is only a fallback (QA 2026-12-18).
  const payer = county.payersId as { name?: string } | null | undefined;
  return county.name?.trim() || (payer && typeof payer === "object" && payer.name) || "this Funding Source";
};

// ── QA-14 notices ───────────────────────────────────────────────────────────

type Named = { firstName?: string; lastName?: string; email?: string };
const personName = (u?: Named | null) =>
  [u?.firstName, u?.lastName].map((s) => s?.trim()).filter(Boolean).join(" ") || u?.email || "";

const noticeNames = async (countyId: unknown, userId: unknown) => {
  const [county, user] = await Promise.all([
    countyId && Types.ObjectId.isValid(String(countyId))
      ? County.findById(String(countyId)).select("name").lean<{ name?: string }>()
      : null,
    userId && Types.ObjectId.isValid(String(userId))
      ? User.findById(String(userId)).select("firstName lastName email").lean<Named>()
      : null,
  ]);
  return { fundingSource: county?.name ?? "", name: personName(user) };
};

/**
 * QA-14 N-03: a rider was linked to an active approved passenger record
 * (sign-up match, staff link or import auto-match). Never throws.
 */
export const notifyEligibilityApproved = async (
  recordId: unknown,
  userId: unknown,
  countyId: unknown,
  actor?: unknown,
) => {
  try {
    const vars = await noticeNames(countyId, userId);
    void notify("account.eligibility_approved", {
      userId,
      countyId,
      entityType: "rider",
      entityId: userId,
      actorId: actor,
      vars,
      dedupeKey: `account.eligibility_approved:${String(recordId)}:${String(userId)}`,
    });
  } catch (error) {
    logger.warn(`Eligibility approved notice not sent: ${(error as Error)?.name}`);
  }
};

// ── Admin: list / add / edit / status ───────────────────────────────────────

const list = async (query: Record<string, unknown>) => {
  const countyId = String(query.countyId ?? "");
  if (!Types.ObjectId.isValid(countyId))
    throw new ApiError(StatusCodes.BAD_REQUEST, "countyId is required.");
  const page = Math.max(1, Number(query.page) || 1);
  const limit = Math.min(200, Math.max(1, Number(query.limit) || 25));
  const filter: Record<string, unknown> = { countyId: new Types.ObjectId(countyId) };
  const search = String(query.search ?? "").trim().slice(0, 100);
  if (search) {
    const rx = new RegExp(escapeRegex(search), "i");
    filter.$or = [
      { authorizationId: rx },
      { firstName: rx },
      { lastName: rx },
      { email: rx },
      { phone: rx },
    ];
  }
  const today = businessToday();
  const status = String(query.status ?? "");
  if (status === "expired") {
    filter.$and = [
      { $or: [{ status: "expired" }, { status: "active", validTo: { $nin: [null, ""], $lt: today } }] },
    ];
  } else if (status === "active") {
    filter.status = "active";
    filter.$and = [{ $or: [{ validTo: { $in: [null, ""] } }, { validTo: { $exists: false } }, { validTo: { $gte: today } }] }];
  } else if (["suspended", "revoked"].includes(status)) {
    filter.status = status;
  }
  if (query.linked === "true") filter.linkedUserId = { $ne: null };
  if (query.linked === "false") filter.linkedUserId = null;

  const [rows, total, counts] = await Promise.all([
    RiderEligibility.find(filter)
      .sort({ lastName: 1, firstName: 1 })
      .skip((page - 1) * limit)
      .limit(limit)
      .populate("linkedUserId", "firstName lastName email contact")
      .lean(),
    RiderEligibility.countDocuments(filter),
    RiderEligibility.aggregate<{ _id: string; n: number }>([
      { $match: { countyId: new Types.ObjectId(countyId) } },
      { $group: { _id: "$status", n: { $sum: 1 } } },
    ]),
  ]);
  return {
    meta: { page, limit, total, totalPage: Math.ceil(total / limit) },
    counts: Object.fromEntries(counts.map((c) => [c._id, c.n])),
    data: rows.map((r) => ({ ...r, effectiveStatus: effectiveStatusOf(r, today) })),
  };
};

export type EligibilityInput = {
  authorizationId?: string;
  firstName?: string;
  lastName?: string;
  dateOfBirth?: string;
  phone?: string;
  email?: string;
  address?: string;
  validFrom?: string;
  validTo?: string;
  notes?: string;
  status?: EligibilityStatus;
};

const assertDates = (input: EligibilityInput) => {
  if (input.validFrom && input.validTo && input.validFrom > input.validTo)
    throw new ApiError(StatusCodes.BAD_REQUEST, "Start date is after the end date.");
};

const create = async (countyId: string, input: EligibilityInput, actor: Actor) => {
  await loadCountyOrThrow(countyId);
  assertDates(input);
  const authorizationId = String(input.authorizationId ?? "").trim();
  const key = authorizationKeyOf(authorizationId);
  const exists = await RiderEligibility.exists({ countyId, authorizationKey: key });
  if (exists)
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already on this Funding Source's list.",
    );
  const by = actorId(actor);
  const doc = await RiderEligibility.create({
    ...input,
    ...(input.phone !== undefined ? { phone: normalizePhone(input.phone) } : {}),
    countyId: new Types.ObjectId(countyId),
    authorizationId,
    authorizationKey: key,
    status: input.status ?? "active",
    source: "manual",
    createdBy: by,
    updatedBy: by,
    history: [{ at: new Date(), by, action: "created", to: input.status ?? "active" }],
  });
  await linkExistingRiders(countyId, [doc._id]);
  return RiderEligibility.findById(doc._id).lean();
};

const EDITABLE: (keyof EligibilityInput)[] = [
  "authorizationId",
  "firstName",
  "lastName",
  "dateOfBirth",
  "phone",
  "email",
  "address",
  "validFrom",
  "validTo",
  "notes",
];

const update = async (id: string, input: EligibilityInput, actor: Actor) => {
  const rec = await RiderEligibility.findById(id);
  if (!rec) throw new ApiError(StatusCodes.NOT_FOUND, "Eligibility record not found.");
  const next: EligibilityInput = {};
  const changed: string[] = [];
  for (const key of EDITABLE) {
    if (input[key] === undefined) continue;
    const typed = String(input[key] ?? "").trim();
    const value = key === "phone" ? normalizePhone(typed) : typed;
    if (String(rec.get(key) ?? "") !== value) {
      next[key] = value as never;
      changed.push(key);
    }
  }
  assertDates({
    validFrom: next.validFrom ?? rec.validFrom,
    validTo: next.validTo ?? rec.validTo,
  });
  if (next.authorizationId !== undefined) {
    const key = authorizationKeyOf(next.authorizationId);
    if (!key) throw new ApiError(StatusCodes.BAD_REQUEST, "Authorization ID is required.");
    const clash = await RiderEligibility.exists({
      countyId: rec.countyId,
      authorizationKey: key,
      _id: { $ne: rec._id },
    });
    if (clash)
      throw new ApiError(
        StatusCodes.CONFLICT,
        "This Authorization ID is already on this Funding Source's list.",
      );
    rec.authorizationKey = key;
  }
  if (!changed.length) return rec.toObject();
  rec.set(next);
  rec.updatedBy = actorId(actor);
  rec.history.push({ at: new Date(), by: actorId(actor), action: "edited", reason: `Changed: ${changed.join(", ")}` });
  await rec.save();
  if (rec.linkedUserId && next.authorizationId !== undefined) {
    await User.updateOne({ _id: rec.linkedUserId }, { $set: { authorizationID: rec.authorizationId } });
  }
  // QA-01 (Rev4): correcting the ID, name or date of birth must try the
  // existing-rider match again, as adding or importing the record does.
  if (!rec.linkedUserId) {
    const linked = await linkExistingRiders(String(rec.countyId), [rec._id]);
    if (linked) return RiderEligibility.findById(rec._id).lean();
  }
  return rec.toObject();
};

const STATUS_ACTIONS = {
  suspend: "suspended",
  revoke: "revoked",
  reactivate: "active",
  expire: "expired",
} as const;
export type StatusAction = keyof typeof STATUS_ACTIONS | "unlink";

const changeStatus = async (
  id: string,
  action: StatusAction,
  reason: string | undefined,
  actor: Actor,
) => {
  const rec = await RiderEligibility.findById(id);
  if (!rec) throw new ApiError(StatusCodes.NOT_FOUND, "Eligibility record not found.");
  const by = actorId(actor);
  const why = String(reason ?? "").trim().slice(0, 500);
  if (action !== "reactivate" && !why)
    throw new ApiError(StatusCodes.BAD_REQUEST, "A reason is required.");
  if (action === "unlink") {
    if (!rec.linkedUserId) return rec.toObject();
    const from = String(rec.linkedUserId);
    rec.linkedUserId = null;
    rec.linkedAt = null;
    rec.history.push({ at: new Date(), by, action: "unlinked", from, reason: why });
    await rec.save();
    return rec.toObject();
  }
  const to = STATUS_ACTIONS[action];
  if (!to) throw new ApiError(StatusCodes.BAD_REQUEST, "Unknown action.");
  if (action === "reactivate" && rec.validTo && rec.validTo < businessToday())
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "The end date has passed. Change the end date before reactivating.",
    );
  if (rec.status === to) return rec.toObject();
  rec.history.push({ at: new Date(), by, action, from: rec.status, to, reason: why || undefined });
  rec.status = to;
  rec.updatedBy = by;
  await rec.save();
  // QA-14 N-102: the linked rider and staff hear that the approval was suspended / revoked.
  if ((to === "suspended" || to === "revoked") && rec.linkedUserId) {
    try {
      const names = await noticeNames(rec.countyId, rec.linkedUserId);
      void notify("eligibility.suspended", {
        userId: rec.linkedUserId,
        countyId: rec.countyId,
        entityType: "rider",
        entityId: rec.linkedUserId,
        actorId: actor?.id,
        vars: { ...names, reason: to },
        dedupeKey: `eligibility.suspended:${String(rec._id)}:${to}:${Date.now()}`,
      });
    } catch (error) {
      logger.warn(`Eligibility suspended notice not sent: ${(error as Error)?.name}`);
    }
  }
  return rec.toObject();
};

const history = async (id: string) => {
  const rec = await RiderEligibility.findById(id)
    .select("history authorizationId")
    .populate("history.by", "firstName lastName role")
    .lean();
  if (!rec) throw new ApiError(StatusCodes.NOT_FOUND, "Eligibility record not found.");
  return rec.history.slice().reverse();
};

// ── Import (preview + commit) ───────────────────────────────────────────────

type ImportAction = "create" | "update" | "unchanged" | "error";
type ImportRow = ParsedRow & { action: ImportAction };

const COMPARE: (keyof ParsedRow & keyof IRiderEligibility)[] = [
  "authorizationId",
  "firstName",
  "lastName",
  "dateOfBirth",
  "phone",
  "email",
  "address",
  "validFrom",
  "validTo",
  "notes",
];

const importFile = async (
  countyId: string,
  file: { buffer: Buffer; originalname: string } | undefined,
  options: { commit: boolean; mapping?: Partial<Record<EligibilityField, string>> },
  actor: Actor,
) => {
  const county = await loadCountyOrThrow(countyId);
  if (!file?.buffer?.length)
    throw new ApiError(StatusCodes.BAD_REQUEST, "Choose an Excel (.xlsx) or CSV file.");
  let raw: unknown[][];
  try {
    raw = await readSheet(file.buffer, file.originalname);
  } catch {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "The file could not be read. Upload an Excel (.xlsx) or CSV file.",
    );
  }
  if (raw.length < 2)
    throw new ApiError(StatusCodes.BAD_REQUEST, "The file has no passenger rows.");
  if (raw.length - 1 > MAX_IMPORT_ROWS)
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `The file has more than ${MAX_IMPORT_ROWS} rows. Split it into smaller files.`,
    );
  const parsed = toParsedRows(raw, options.mapping);
  const base = {
    fundingSource: fundingSourceLabel(county),
    headers: parsed.headers,
    mapped: parsed.mapped,
    missingColumns: parsed.missingColumns,
  };
  if (parsed.missingColumns.length) {
    return {
      ...base,
      committed: false,
      summary: { total: parsed.rows.length, create: 0, update: 0, unchanged: 0, error: parsed.rows.length },
      rows: [] as ImportRow[],
    };
  }

  const keys = parsed.rows.map((r) => authorizationKeyOf(r.authorizationId)).filter(Boolean);
  const existing = await RiderEligibility.find({
    countyId: county._id,
    authorizationKey: { $in: keys },
  }).lean();
  const byKey = new Map(existing.map((e) => [e.authorizationKey, e]));
  const seen = new Map<string, number>();

  const rows: ImportRow[] = parsed.rows.map((r) => {
    const key = authorizationKeyOf(r.authorizationId);
    const errors = [...r.errors];
    if (key) {
      const first = seen.get(key);
      if (first) errors.push(`Same Authorization ID as row ${first}`);
      else seen.set(key, r.row);
    }
    if (errors.length) return { ...r, errors, action: "error" };
    const prev = byKey.get(key);
    if (!prev) return { ...r, action: "create" };
    // A blank cell keeps the stored value, so only filled cells can differ.
    const differs =
      COMPARE.some((f) => r[f] !== "" && r[f] !== String(prev[f] ?? "")) ||
      (r.status !== "" && r.status !== prev.status);
    return { ...r, action: differs ? "update" : "unchanged" };
  });

  const summary = {
    total: rows.length,
    create: rows.filter((r) => r.action === "create").length,
    update: rows.filter((r) => r.action === "update").length,
    unchanged: rows.filter((r) => r.action === "unchanged").length,
    error: rows.filter((r) => r.action === "error").length,
  };
  if (!options.commit) return { ...base, committed: false, summary, rows };

  const by = actorId(actor);
  const now = new Date();
  const ops = rows
    .filter((r) => r.action === "create" || r.action === "update")
    .map((r) => {
      const key = authorizationKeyOf(r.authorizationId);
      const prev = byKey.get(key);
      // Blank cells keep what is stored (a re-import never wipes data).
      const set: Record<string, unknown> = { authorizationId: r.authorizationId, updatedBy: by };
      for (const f of COMPARE) if (r[f]) set[f] = r[f];
      if (r.status) set.status = r.status;
      const entry = prev
        ? {
            at: now,
            by,
            action: "imported",
            from: r.status && r.status !== prev.status ? prev.status : undefined,
            to: r.status && r.status !== prev.status ? r.status : undefined,
            reason: `Updated from ${file.originalname} row ${r.row}`,
          }
        : { at: now, by, action: "imported", to: r.status || "active", reason: `${file.originalname} row ${r.row}` };
      return {
        updateOne: {
          filter: { countyId: county._id, authorizationKey: key },
          update: {
            $set: set,
            $setOnInsert: {
              countyId: county._id,
              authorizationKey: key,
              source: "import",
              createdBy: by,
              linkedUserId: null,
              ...(r.status ? {} : { status: "active" as const }),
            },
            $push: { history: entry },
          },
          upsert: true,
        },
      };
    });
  if (ops.length)
    await RiderEligibility.bulkWrite(ops as unknown as AnyBulkWriteOperation<IRiderEligibility>[], { ordered: false });
  const touched = await RiderEligibility.find({
    countyId: county._id,
    authorizationKey: { $in: rows.filter((r) => r.action === "create" || r.action === "update").map((r) => authorizationKeyOf(r.authorizationId)) },
  })
    .select("_id")
    .lean();
  const linked = await linkExistingRiders(String(county._id), touched.map((t) => t._id));
  // QA-14 N-99/100: admins (and scoped dispatchers) hear about the import.
  try {
    const importer = actorId(actor)
      ? await User.findById(actorId(actor)).select("firstName lastName email").lean<Named>()
      : null;
    void notify("eligibility.imported", {
      countyId: county._id,
      entityType: "funding_source",
      entityId: county._id,
      actorId: actor?.id,
      vars: {
        name: personName(importer) || "Staff",
        count: summary.create + summary.update,
        fundingSource: county.name || base.fundingSource,
        details: summary.error ? `${summary.error} rejected` : "",
      },
      dedupeKey: `eligibility.imported:${String(county._id)}:${now.getTime()}`,
    });
  } catch (error) {
    logger.warn(`Eligibility import notice not sent: ${(error as Error)?.name}`);
  }
  return { ...base, committed: true, summary: { ...summary, linked }, rows };
};

/**
 * Riders who signed up before the list existed: link a record to the rider of
 * the same Funding Source + Authorization ID when the last name (and date of
 * birth, if both have one) match. Returns how many were linked.
 */
export const linkExistingRiders = async (countyId: string, ids: Types.ObjectId[]) => {
  if (!ids.length) return 0;
  const recs = await RiderEligibility.find({ _id: { $in: ids }, linkedUserId: null }).lean();
  let linked = 0;
  for (const rec of recs) {
    // A rider whose Funding Source was never filled in also counts (the
    // record says which one it is); a rider of another Funding Source does not.
    const candidates = await User.find({
      role: USER_ROLES.USER,
      $or: [{ county: new Types.ObjectId(countyId) }, { county: null }],
      authorizationID: new RegExp(`^\\s*${escapeRegex(rec.authorizationId.trim())}\\s*$`, "i"),
    })
      .select("_id lastName dateOfBirth county")
      .lean();
    const match = candidates.filter(
      (u) =>
        nameKeyOf(u.lastName) === nameKeyOf(rec.lastName) &&
        (!rec.dateOfBirth || !u.dateOfBirth || ymdOfDate(u.dateOfBirth) === rec.dateOfBirth),
    );
    if (match.length !== 1) continue;
    const taken = await RiderEligibility.exists({ countyId: rec.countyId, linkedUserId: match[0]._id });
    if (taken) continue;
    const res = await RiderEligibility.updateOne(
      { _id: rec._id, linkedUserId: null },
      {
        $set: { linkedUserId: match[0]._id, linkedAt: new Date() },
        $push: { history: { at: new Date(), action: "linked", to: String(match[0]._id), reason: "Existing rider account matched" } },
      },
    );
    if (res.modifiedCount) {
      linked++;
      await notifyEligibilityApproved(rec._id, match[0]._id, rec.countyId);
      if (!match[0].county)
        await User.updateOne({ _id: match[0]._id, county: null }, { $set: { county: rec.countyId } });
    }
  }
  return linked;
};

// ── Reconcile: link an existing rider by hand (QA-01 Rev4) ──────────────────

type RiderForMatch = {
  _id: Types.ObjectId;
  firstName?: string;
  middleName?: string;
  lastName?: string;
  email?: string;
  contact?: string;
  dateOfBirth?: Date | string | null;
  authorizationID?: string;
  county?: Types.ObjectId | null;
};

export type EligibilityMismatch = {
  field: "authorizationId" | "lastName" | "firstName" | "dateOfBirth" | "phone" | "email" | "fundingSource";
  record: string;
  rider: string;
};

const RIDER_MATCH_FIELDS = "firstName middleName lastName email contact dateOfBirth authorizationID county";

/** Where the approved record and the rider account disagree. Blank on either side is not a difference. */
export const mismatchesOf = (
  rec: Pick<IRiderEligibility, "countyId" | "authorizationId" | "firstName" | "lastName" | "dateOfBirth" | "phone" | "email">,
  user: RiderForMatch,
): EligibilityMismatch[] => {
  const out: EligibilityMismatch[] = [];
  const add = (field: EligibilityMismatch["field"], record: unknown, rider: unknown) =>
    out.push({ field, record: String(record ?? ""), rider: String(rider ?? "") });
  if (authorizationKeyOf(user.authorizationID) !== authorizationKeyOf(rec.authorizationId))
    add("authorizationId", rec.authorizationId, user.authorizationID);
  if (nameKeyOf(user.lastName) !== nameKeyOf(rec.lastName)) add("lastName", rec.lastName, user.lastName);
  if (rec.firstName && user.firstName && nameKeyOf(user.firstName) !== nameKeyOf(rec.firstName))
    add("firstName", rec.firstName, user.firstName);
  const dob = ymdOfDate(user.dateOfBirth);
  if (rec.dateOfBirth && dob && dob !== rec.dateOfBirth) add("dateOfBirth", rec.dateOfBirth, dob);
  if (rec.phone && user.contact && phoneKeyOf(rec.phone) !== phoneKeyOf(user.contact))
    add("phone", rec.phone, user.contact);
  if (rec.email && user.email && rec.email.trim().toLowerCase() !== user.email.trim().toLowerCase())
    add("email", rec.email, user.email);
  if (user.county && String(user.county) !== String(rec.countyId))
    add("fundingSource", String(rec.countyId), String(user.county));
  return out;
};

/**
 * Rider accounts that may be this approved passenger: same Authorization ID,
 * email, phone or last name, or the staff's own search. Each comes with the
 * differences staff must review before linking.
 */
const reconcileCandidates = async (id: string, search?: string) => {
  if (!Types.ObjectId.isValid(id))
    throw new ApiError(StatusCodes.BAD_REQUEST, "Eligibility record is not valid.");
  const rec = await RiderEligibility.findById(id).lean();
  if (!rec) throw new ApiError(StatusCodes.NOT_FOUND, "Eligibility record not found.");

  const or: Record<string, unknown>[] = [
    { authorizationID: new RegExp(`^\\s*${escapeRegex(rec.authorizationId.trim())}\\s*$`, "i") },
    { lastName: new RegExp(`^\\s*${escapeRegex(rec.lastName.trim())}\\s*$`, "i") },
  ];
  if (rec.email) or.push({ email: rec.email.trim().toLowerCase() });
  const phoneKey = phoneKeyOf(rec.phone);
  if (phoneKey.length === 10) or.push({ contact: new RegExp(`${phoneKey}$`) });
  const filter: Record<string, unknown> = { role: USER_ROLES.USER, $or: or };

  const words = String(search ?? "").trim().slice(0, 100).split(/\s+/).filter(Boolean).slice(0, 5);
  if (words.length) {
    delete filter.$or;
    filter.$and = words.map((w) => {
      const rx = new RegExp(escapeRegex(w), "i");
      const digits = w.replace(/\D/g, "");
      return {
        $or: [
          { firstName: rx },
          { lastName: rx },
          { email: rx },
          { authorizationID: rx },
          ...(digits.length >= 4 ? [{ contact: new RegExp(digits) }] : []),
        ],
      };
    });
  }

  const users = await User.find(filter).select(RIDER_MATCH_FIELDS).limit(20).lean<RiderForMatch[]>();
  const linkedHere = await RiderEligibility.find({
    countyId: rec.countyId,
    linkedUserId: { $in: users.map((u) => u._id) },
  })
    .select("linkedUserId authorizationId")
    .lean();
  const linkedBy = new Map(linkedHere.map((l) => [String(l.linkedUserId), l.authorizationId]));
  return {
    record: {
      _id: rec._id,
      authorizationId: rec.authorizationId,
      firstName: rec.firstName,
      lastName: rec.lastName,
      dateOfBirth: rec.dateOfBirth,
      phone: rec.phone,
      email: rec.email,
      linkedUserId: rec.linkedUserId ?? null,
    },
    candidates: users.map((u) => ({
      _id: u._id,
      firstName: u.firstName,
      middleName: u.middleName,
      lastName: u.lastName,
      email: u.email,
      contact: u.contact,
      dateOfBirth: ymdOfDate(u.dateOfBirth) || null,
      authorizationID: u.authorizationID,
      mismatches: mismatchesOf(rec, u),
      /** Already linked to another record of this Funding Source. */
      linkedToAuthorizationId: linkedBy.get(String(u._id)) ?? null,
    })),
  };
};

/**
 * Staff links an approved record to an existing rider after checking it.
 * Differences are allowed only with a reason; they and the reason stay in
 * the record history and the system log. Nothing is merged or deleted: the
 * rider keeps the account, trips and payments, and takes this Funding Source
 * and Authorization ID.
 */
const linkRider = async (id: string, userId: string, reason: string | undefined, actor: Actor) => {
  if (!Types.ObjectId.isValid(id) || !Types.ObjectId.isValid(userId))
    throw new ApiError(StatusCodes.BAD_REQUEST, "Record or rider is not valid.");
  const why = String(reason ?? "").trim().slice(0, 500);
  if (why.length < 3)
    throw new ApiError(StatusCodes.BAD_REQUEST, "Give a reason for linking (how eligibility was verified).");
  const rec = await RiderEligibility.findById(id).lean();
  if (!rec) throw new ApiError(StatusCodes.NOT_FOUND, "Eligibility record not found.");
  if (rec.linkedUserId) {
    if (String(rec.linkedUserId) === userId) return { record: rec, mismatches: [] as EligibilityMismatch[] };
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This record is already linked to another rider. Unlink it first.",
    );
  }
  const user = await User.findOne({ _id: new Types.ObjectId(userId), role: USER_ROLES.USER })
    .select(RIDER_MATCH_FIELDS)
    .lean<RiderForMatch>();
  if (!user) throw new ApiError(StatusCodes.NOT_FOUND, "Rider not found.");
  const other = await RiderEligibility.findOne({ countyId: rec.countyId, linkedUserId: user._id })
    .select("authorizationId")
    .lean();
  if (other)
    throw new ApiError(
      StatusCodes.CONFLICT,
      `This rider is already linked to Authorization ID ${other.authorizationId} of this Funding Source. Unlink that record first.`,
    );

  const mismatches = mismatchesOf(rec, user);
  const by = actorId(actor);
  const noted = mismatches.length
    ? `${why} (reviewed differences: ${mismatches.map((m) => m.field).join(", ")})`
    : why;
  const res = await RiderEligibility.updateOne(
    { _id: rec._id, linkedUserId: null },
    {
      $set: { linkedUserId: user._id, linkedAt: new Date(), updatedBy: by },
      $push: { history: { at: new Date(), by, action: "linked", to: String(user._id), reason: noted.slice(0, 500) } },
    },
  );
  if (!res.modifiedCount)
    throw new ApiError(StatusCodes.CONFLICT, "This record was linked by someone else. Refresh and check.");

  const before = { county: user.county ? String(user.county) : null, authorizationID: user.authorizationID ?? null };
  const after = { county: String(rec.countyId), authorizationID: rec.authorizationId };
  if (before.county !== after.county || before.authorizationID !== after.authorizationID)
    await User.updateOne({ _id: user._id }, { $set: { county: rec.countyId, authorizationID: rec.authorizationId } });
  if (effectiveStatusOf(rec) === "active") await notifyEligibilityApproved(rec._id, user._id, rec.countyId, actor?.id);

  if (actor) {
    await SystemLogServices.createSystemLogIntoDB({
      actor,
      action: "UPDATE",
      module: "riders",
      entityType: "User",
      entityId: String(user._id),
      description: `Linked rider to approved passenger record ${rec.authorizationId}: ${noted}`.slice(0, 1000),
      changes: [
        ...collectSystemLogChanges(before, after, ["county", "authorizationID"]),
        { field: "eligibilityRecord", before: null, after: String(rec._id) },
      ],
      metadata: { eligibilityId: String(rec._id), mismatches },
    });
  }
  return { record: await RiderEligibility.findById(rec._id).lean(), mismatches };
};

/** Every approved record linked to a rider, for the rider profile (any status). */
export const eligibilityForUser = async (userId: string) => {
  if (!Types.ObjectId.isValid(userId)) return [];
  const recs = await RiderEligibility.find({ linkedUserId: new Types.ObjectId(userId) })
    .select("countyId authorizationId status validFrom validTo linkedAt")
    .populate({ path: "countyId", select: "name payersId", populate: { path: "payersId", select: "name" } })
    .lean();
  const today = businessToday();
  return recs
    .filter((r) => r.countyId)
    .map((r) => {
      const c = r.countyId as unknown as { _id: Types.ObjectId; name?: string; payersId?: unknown };
      return {
        _id: r._id,
        countyId: String(c._id),
        fundingSource: fundingSourceLabel(c),
        authorizationId: r.authorizationId,
        status: effectiveStatusOf(r, today),
        validTo: r.validTo || null,
        linkedAt: r.linkedAt ?? null,
      };
    });
};

// ── Registration ────────────────────────────────────────────────────────────

const statusMessage = (status: string, source: string) => {
  switch (status) {
    case "suspended":
      return `This Authorization ID is suspended for ${source}. Please contact your program office.`;
    case "revoked":
      return `This Authorization ID has been revoked for ${source}. Please contact your program office.`;
    case "expired":
      return `This Authorization ID has expired for ${source}. Please contact your program office.`;
    case "not_yet_valid":
      return `This Authorization ID is not active yet for ${source}.`;
    default:
      return "";
  }
};

/**
 * Sign-up check for a rider who chose a Funding Source. Returns the record to
 * link, or null when this Funding Source does not use an approved list.
 * Throws a message that names "Authorization ID" (the app shows it under that field).
 */
export const verifyForSignup = async (input: {
  countyId?: unknown;
  authorizationId?: unknown;
  lastName?: unknown;
  dateOfBirth?: unknown;
  /** Profile update: the rider's own already-linked record is fine. */
  forUserId?: unknown;
  /** Staff entry: date of birth is only compared when staff typed one. */
  byStaff?: boolean;
}) => {
  const countyId = String(input.countyId ?? "").trim();
  // No Funding Source yet (e.g. social sign-in fills it in later): nothing to
  // link now. Booking still needs one (riderCountyId never guesses it).
  if (!countyId) return null;
  if (!Types.ObjectId.isValid(countyId))
    throw new ApiError(StatusCodes.BAD_REQUEST, "Please select your Funding Source.");
  const county = await loadCountyOrThrow(countyId);
  if (county.isActive === false)
    throw new ApiError(StatusCodes.BAD_REQUEST, "This Funding Source is not active.");
  const source = fundingSourceLabel(county);
  const key = authorizationKeyOf(input.authorizationId);
  const required = county.eligibility?.authorizationIdRequired === true;
  if (!required && !key) return null;
  if (!key)
    throw new ApiError(StatusCodes.BAD_REQUEST, `Authorization ID is required for ${source}.`);

  const rec = await RiderEligibility.findOne({ countyId: county._id, authorizationKey: key }).lean();
  if (!rec) {
    if (!required) return null; // Optional program: the typed ID is kept as is.
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `This Authorization ID is not on the approved passenger list for ${source}. Check the ID and the Funding Source you selected.`,
    );
  }
  const status = effectiveStatusOf(rec);
  if (status !== "active") throw new ApiError(StatusCodes.BAD_REQUEST, statusMessage(status, source));
  const dob = ymdOfDate(input.dateOfBirth);
  const identityOk =
    nameKeyOf(input.lastName) === nameKeyOf(rec.lastName) &&
    (!rec.dateOfBirth || dob === rec.dateOfBirth || (input.byStaff === true && !dob));
  if (!identityOk)
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      "Your name or date of birth does not match the approved record for this Authorization ID.",
    );
  if (rec.linkedUserId && String(rec.linkedUserId) !== String(input.forUserId ?? ""))
    throw new ApiError(
      StatusCodes.CONFLICT,
      "This Authorization ID is already linked to another account. Please contact your program office.",
    );
  return rec;
};

/** Links a verified record to the new account. Fails if someone claimed it first. */
export const claimForUser = async (recordId: Types.ObjectId, userId: Types.ObjectId) => {
  const mine = await RiderEligibility.exists({ _id: recordId, linkedUserId: userId });
  if (mine) return true;
  const res = await RiderEligibility.updateOne(
    { _id: recordId, linkedUserId: null },
    {
      $set: { linkedUserId: userId, linkedAt: new Date() },
      $push: { history: { at: new Date(), by: userId, action: "linked", to: String(userId), reason: "Rider registration" } },
    },
  );
  return res.modifiedCount === 1;
};

// ── Booking ─────────────────────────────────────────────────────────────────

/** Funding Sources a rider is currently approved under (active, in date). */
export const approvedFundingSources = async (userId: string) => {
  if (!Types.ObjectId.isValid(userId)) return [];
  const recs = await RiderEligibility.find({ linkedUserId: new Types.ObjectId(userId) })
    .populate({ path: "countyId", select: "name isActive payersId", populate: { path: "payersId", select: "name" } })
    .lean();
  const today = businessToday();
  return recs
    .filter((r) => effectiveStatusOf(r, today) === "active" && r.countyId)
    .map((r) => {
      const c = r.countyId as unknown as { _id: Types.ObjectId; name?: string; isActive?: boolean; payersId?: unknown };
      return {
        countyId: String(c._id),
        name: fundingSourceLabel(c),
        isActive: c.isActive !== false,
        authorizationId: r.authorizationId,
        validTo: r.validTo || null,
      };
    })
    .filter((s) => s.isActive);
};

/**
 * Booking check for a Funding Source that requires an Authorization ID: the
 * passenger must have an active, in-date record of THIS Funding Source.
 * Returns a violation message, or "" when allowed.
 */
export const eligibilityViolation = async (
  userId: string,
  county: { _id: Types.ObjectId; name?: string; payersId?: unknown },
  serviceDay?: string,
) => {
  const source = fundingSourceLabel(county);
  if (!Types.ObjectId.isValid(userId))
    return `Passenger is not on the approved list for ${source}.`;
  const rec = await RiderEligibility.findOne({
    countyId: county._id,
    linkedUserId: new Types.ObjectId(userId),
  }).lean();
  if (!rec)
    return `Passenger is not on the approved passenger list for ${source}. Funded booking is not permitted.`;
  const status = effectiveStatusOf(rec, serviceDay && /^\d{4}-\d{2}-\d{2}$/.test(serviceDay) ? serviceDay : businessToday());
  if (status === "active") return "";
  const word =
    status === "not_yet_valid" ? "not active yet" : status;
  return `Passenger's Authorization ID is ${word} for ${source}. Funded booking is not permitted.`;
};

export const RiderEligibilityServices = {
  list,
  create,
  update,
  changeStatus,
  history,
  importFile,
  approvedFundingSources,
  reconcileCandidates,
  linkRider,
};
