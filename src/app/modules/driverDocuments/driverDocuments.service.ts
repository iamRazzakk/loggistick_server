import fsp from "fs/promises";
import path from "path";
import { Types } from "mongoose";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { USER_ROLES } from "../../../enums/user";
import { errorLogger } from "../../../shared/logger";
import { emailHelper } from "../../../helpers/emailHelper";
import { emailTemplate } from "../../../shared/emailTemplate";
import {
  notifyStaff,
  sendNotifications,
  sendPushNotification,
} from "../../../helpers/notificationsHelper";
import { User } from "../user";
import { notify } from "../notify";
import {
  CATEGORY_SIDES,
  DEFAULT_CATEGORIES,
  EXPIRED_ACTIONS,
  ExpiredAction,
  FILE_KINDS,
  LICENSE_KEY,
  MIME_BY_EXTENSION,
  REVIEW_DECISIONS,
  ReviewDecision,
  SECURE_UPLOAD_DIR,
} from "./driverDocuments.constants";
import {
  CategoryLike,
  categoryKeyOf,
  currentDocuments,
  dueReminder,
  formatUsDate,
  isExpired,
  normalizeReminderDays,
  submissionBlockers,
  unmetRequirements,
  uploadBlockReason,
  validateUpload,
} from "./driverDocuments.logic";
import {
  DocumentCategory,
  DocumentPolicy,
  DriverDocument,
  IDocumentPolicy,
  StoredFile,
} from "./driverDocuments.model";

type Actor = { id?: unknown; role?: string; [key: string]: unknown } | undefined;

const STAFF_ROLES = new Set<string>([USER_ROLES.SUPER_ADMIN, USER_ROLES.DISPATCHER]);
const NOTE_MAX = 1000;

export const secureUploadRoot = () => path.join(process.cwd(), SECURE_UPLOAD_DIR);

const objectId = (value: unknown, label: string) => {
  if (typeof value !== "string" || !/^[0-9a-f]{24}$/i.test(value)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `Invalid ${label}`);
  }
  return new Types.ObjectId(value);
};

const actorId = (actor: Actor) =>
  actor?.id && Types.ObjectId.isValid(String(actor.id)) ? new Types.ObjectId(String(actor.id)) : null;

// ---------- policy ----------

export const getPolicy = async (): Promise<IDocumentPolicy> => {
  const policy = await DocumentPolicy.findOneAndUpdate(
    { key: "default" },
    { $setOnInsert: { key: "default" } },
    { returnDocument: "after", upsert: true, setDefaultsOnInsert: true },
  ).lean<IDocumentPolicy>();
  return policy as IDocumentPolicy;
};

const updatePolicy = async (input: Record<string, unknown>, actor: Actor) => {
  const set: Record<string, unknown> = { updatedBy: actorId(actor) };
  if (input.reminderDays !== undefined) {
    const days = normalizeReminderDays(input.reminderDays);
    if (!days) throw new ApiError(StatusCodes.BAD_REQUEST, "Reminder days must be whole days from 1 to 365");
    set.reminderDays = days;
  }
  if (input.requireForActivation !== undefined) {
    set.requireForActivation = input.requireForActivation === true || input.requireForActivation === "true";
  }
  if (input.expiredAction !== undefined) {
    if (!EXPIRED_ACTIONS.includes(input.expiredAction as ExpiredAction)) {
      throw new ApiError(StatusCodes.BAD_REQUEST, `expiredAction must be ${EXPIRED_ACTIONS.join(" or ")}`);
    }
    set.expiredAction = input.expiredAction;
  }
  return DocumentPolicy.findOneAndUpdate({ key: "default" }, { $set: set }, { returnDocument: "after", upsert: true, setDefaultsOnInsert: true }).lean();
};

// ---------- categories ----------

/** Adds the default categories that do not exist yet (by key). Idempotent. */
export const ensureDefaultCategories = async () => {
  await DocumentCategory.bulkWrite(
    DEFAULT_CATEGORIES.map((seed) => ({
      updateOne: {
        filter: { key: seed.key },
        update: { $setOnInsert: { ...seed, archived: false } },
        upsert: true,
      },
    })),
    { ordered: false },
  );
};

const listCategories = async (includeArchived = false) => {
  await ensureDefaultCategories();
  return DocumentCategory.find(includeArchived ? {} : { archived: false })
    .sort({ order: 1, name: 1 })
    .lean();
};

const bool = (value: unknown) => value === true || value === "true";

const categoryFields = (input: Record<string, unknown>, partial: boolean) => {
  const out: Record<string, unknown> = {};
  if (!partial || input.name !== undefined) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name || name.length > 120) throw new ApiError(StatusCodes.BAD_REQUEST, "Category name is required (max 120 characters)");
    out.name = name;
  }
  if (input.description !== undefined) out.description = String(input.description ?? "").trim().slice(0, 500);
  for (const field of ["required", "expires", "allowMultiple"] as const) {
    if (input[field] !== undefined) out[field] = bool(input[field]);
  }
  if (input.sides !== undefined) {
    if (!CATEGORY_SIDES.includes(input.sides as never)) {
      throw new ApiError(StatusCodes.BAD_REQUEST, `sides must be ${CATEGORY_SIDES.join(" or ")}`);
    }
    out.sides = input.sides;
  }
  if (input.fileKinds !== undefined) {
    const kinds = Array.isArray(input.fileKinds) ? input.fileKinds : [input.fileKinds];
    if (!kinds.length || kinds.some((k) => !FILE_KINDS.includes(k as never))) {
      throw new ApiError(StatusCodes.BAD_REQUEST, `File types must be from: ${FILE_KINDS.join(", ")}`);
    }
    out.fileKinds = [...new Set(kinds)];
  }
  if (input.order !== undefined) {
    const order = Number(input.order);
    if (!Number.isInteger(order) || order < 0 || order > 1000) throw new ApiError(StatusCodes.BAD_REQUEST, "Order must be 0–1000");
    out.order = order;
  }
  return out;
};

const createCategory = async (input: Record<string, unknown>, actor: Actor) => {
  await ensureDefaultCategories();
  const fields = categoryFields(input, false);
  const key = categoryKeyOf(String(fields.name));
  if (!key) throw new ApiError(StatusCodes.BAD_REQUEST, "Category name must contain letters or numbers");
  const existing = await DocumentCategory.findOne({ key }).lean();
  if (existing && !existing.archived) {
    throw new ApiError(StatusCodes.CONFLICT, `A category named "${existing.name}" already exists`);
  }
  if (existing) {
    // The same name again brings the removed category back.
    return DocumentCategory.findByIdAndUpdate(
      existing._id,
      { $set: { ...fields, archived: false, updatedBy: actorId(actor) }, $unset: { archivedAt: "" } },
      { returnDocument: "after" },
    ).lean();
  }
  const last = await DocumentCategory.findOne().sort({ order: -1 }).select("order").lean();
  const created = await DocumentCategory.create({
    order: (last?.order ?? 0) + 1,
    ...fields,
    key,
    system: false,
    archived: false,
    captureLicenseFields: false,
    updatedBy: actorId(actor) ?? undefined,
  });
  return created.toObject();
};

const updateCategory = async (id: string, input: Record<string, unknown>, actor: Actor) => {
  const category = await DocumentCategory.findById(objectId(id, "category id")).lean();
  if (!category) throw new ApiError(StatusCodes.NOT_FOUND, "Category not found");
  const fields = categoryFields(input, true);
  if (category.key === LICENSE_KEY) {
    // The client's rule: the license is always required, front and back.
    if (fields.required === false || (fields.sides && fields.sides !== "front_back") || fields.allowMultiple === true) {
      throw new ApiError(StatusCodes.BAD_REQUEST, "The driver's license is always required with front and back sides");
    }
  }
  return DocumentCategory.findByIdAndUpdate(category._id, { $set: { ...fields, updatedBy: actorId(actor) } }, { returnDocument: "after" }).lean();
};

/** Removes a category from the upload list; uploaded documents stay. */
const archiveCategory = async (id: string, actor: Actor) => {
  const category = await DocumentCategory.findById(objectId(id, "category id")).lean();
  if (!category) throw new ApiError(StatusCodes.NOT_FOUND, "Category not found");
  if (category.system) throw new ApiError(StatusCodes.BAD_REQUEST, `${category.name} cannot be removed`);
  return DocumentCategory.findByIdAndUpdate(
    category._id,
    { $set: { archived: true, archivedAt: new Date(), updatedBy: actorId(actor) } },
    { returnDocument: "after" },
  ).lean();
};

// ---------- documents ----------

const toCategoryLike = (c: any): CategoryLike => ({
  _id: c._id,
  key: c.key,
  name: c.name,
  required: Boolean(c.required),
  expires: Boolean(c.expires),
  sides: c.sides,
  allowMultiple: Boolean(c.allowMultiple),
  fileKinds: c.fileKinds ?? ["image", "pdf"],
  captureLicenseFields: Boolean(c.captureLicenseFields),
  archived: Boolean(c.archived),
});

/** File names are internal; the client opens files through the API. */
const publicDocument = (doc: any) => ({
  _id: doc._id,
  categoryKey: doc.categoryKey,
  categoryName: doc.categoryName,
  status: doc.status,
  expirationDate: doc.expirationDate ?? null,
  expirationDateText: formatUsDate(doc.expirationDate),
  expired: isExpired(doc),
  licenseNumber: doc.licenseNumber,
  issuingState: doc.issuingState,
  licenseClass: doc.licenseClass,
  reviewNote: doc.reviewNote,
  reviewedAt: doc.reviewedAt,
  superseded: Boolean(doc.superseded),
  legacy: Boolean(doc.legacy),
  createdAt: doc.createdAt,
  files: (doc.files ?? []).map((file: StoredFile) => ({
    side: file.side,
    originalName: file.originalName,
    mimeType: file.mimeType,
    size: file.size,
    url: `/api/v1/driver-documents/${doc._id}/file/${file.side}`,
  })),
});

const documentOverview = async (driverId: Types.ObjectId, withHistory: boolean) => {
  const [categories, docs, policy] = await Promise.all([
    listCategories(withHistory),
    DriverDocument.find({ driver: driverId, ...(withHistory ? {} : { superseded: false }) })
      .sort({ createdAt: -1 })
      .lean(),
    getPolicy(),
  ]);
  const cats = categories.map(toCategoryLike);
  const current = currentDocuments(docs as any[]);
  return {
    categories,
    documents: docs.map((doc) => ({
      ...publicDocument(doc),
      ...(withHistory ? { history: doc.history ?? [] } : {}),
    })),
    unmet: unmetRequirements(cats, current as any[]),
    submissionBlockers: submissionBlockers(cats, current as any[]),
    policy: {
      reminderDays: policy.reminderDays,
      requireForActivation: policy.requireForActivation,
      expiredAction: policy.expiredAction,
    },
  };
};

const myDocuments = (driverId: string) => documentOverview(objectId(driverId, "driver id"), false);

const driverDocumentsForStaff = async (driverId: string) => {
  const id = objectId(driverId, "driver id");
  const exists = await User.exists({ _id: id, role: USER_ROLES.DRIVER });
  if (!exists) throw new ApiError(StatusCodes.NOT_FOUND, "Driver not found");
  return documentOverview(id, true);
};

export type IncomingFile = {
  fieldname: string;
  originalname: string;
  path: string;
  size: number;
  mimetype: string;
};

const removeFiles = (files: IncomingFile[]) =>
  Promise.all(files.map((file) => fsp.unlink(file.path).catch(() => undefined)));

const SIDE_OF_FIELD: Record<string, StoredFile["side"]> = { front: "front", back: "back", file: "file" };

/**
 * A driver uploads one document of one category. A non-multiple category's
 * current document is replaced (kept, marked superseded, for the audit).
 */
const uploadDocument = async (
  driverIdValue: string,
  categoryIdOrKey: string,
  files: IncomingFile[],
  body: Record<string, unknown>,
  actor: Actor,
) => {
  try {
    const driverId = objectId(driverIdValue, "driver id");
    await ensureDefaultCategories();
    const category = await DocumentCategory.findOne(
      /^[0-9a-f]{24}$/i.test(categoryIdOrKey) ? { _id: categoryIdOrKey } : { key: categoryIdOrKey },
    ).lean();
    if (!category) throw new ApiError(StatusCodes.NOT_FOUND, "Document category not found");
    const cat = toCategoryLike(category);

    const incoming = files.map((file) => ({ ...file, side: SIDE_OF_FIELD[file.fieldname] }));
    if (incoming.some((file) => !file.side)) throw new ApiError(StatusCodes.BAD_REQUEST, "Upload files as front, back or file");

    const { errors, value } = validateUpload(cat, { ...body, files: incoming });
    if (errors.length) throw new ApiError(StatusCodes.BAD_REQUEST, errors.join(". "));

    const [policy, current] = await Promise.all([
      getPolicy(),
      DriverDocument.find({ driver: driverId, superseded: false, categoryKey: cat.key }).lean(),
    ]);
    const blocked = uploadBlockReason(cat, current as any[], policy.reminderDays);
    if (blocked) throw new ApiError(StatusCodes.CONFLICT, blocked);

    const by = actorId(actor) ?? driverId;
    const replaced = cat.allowMultiple ? [] : current;
    const created = await DriverDocument.create({
      driver: driverId,
      category: category._id,
      categoryKey: cat.key,
      categoryName: cat.name,
      files: incoming.map((file) => ({
        side: file.side,
        storedName: path.basename(file.path),
        originalName: file.originalname.slice(0, 200),
        mimeType: MIME_BY_EXTENSION[path.extname(file.originalname).toLowerCase()] ?? "application/octet-stream",
        size: file.size,
      })),
      ...value,
      status: "pending",
      history: [
        { at: new Date(), by, role: actor?.role, action: replaced.length ? "replaced" : "uploaded" },
      ],
    });
    if (replaced.length) {
      await DriverDocument.updateMany(
        { _id: { $in: replaced.map((doc) => doc._id) } },
        {
          $set: { superseded: true, supersededBy: created._id },
          $push: { history: { at: new Date(), by, role: actor?.role, action: "replaced", note: "A new file was uploaded" } },
        },
      );
    }

    // Staff review new files of drivers already working (applicants are
    // reviewed when their application arrives).
    const driver = await User.findById(driverId).select("firstName lastName applicationStatus").lean();
    // QA-14 N-78: the driver gets a confirmation (staff part is the notice below).
    void notify("driver_document.uploaded", {
      driverId,
      entityType: "driver",
      entityId: driverId,
      actorId: actor?.id && String(actor.id) !== String(driverId) ? actor.id : undefined,
      vars: {
        documentName: cat.name,
        driverName: [driver?.firstName, driver?.lastName].filter(Boolean).join(" ").trim() || "A driver",
      },
      dedupeKey: `driver_document.uploaded:${created._id}`,
    });
    if (driver?.applicationStatus === "approved") {
      const name = [driver.firstName, driver.lastName].filter(Boolean).join(" ").trim() || "A driver";
      await notifyStaff({
        event: "driver_document.uploaded",
        text: `${name} uploaded ${cat.name}`,
        description: "A driver document is waiting for review.",
        entityType: "driver",
        entityId: String(driverId),
        sender: driverId,
        dedupeKey: `driver_document.uploaded:${created._id}`,
      });
    }
    return publicDocument(created.toObject());
  } catch (error) {
    await removeFiles(files);
    throw error;
  }
};

const REVIEW_COPY: Record<ReviewDecision, { title: (cat: string) => string; body: (cat: string, note: string) => string }> = {
  approved: {
    title: (cat) => `${cat} approved`,
    body: (cat) => `Your ${cat} was approved.`,
  },
  rejected: {
    title: (cat) => `${cat} not accepted`,
    body: (cat, note) => `Your ${cat} was not accepted. Reason: ${note}. Please upload it again.`,
  },
  replacement_requested: {
    title: (cat) => `New ${cat} needed`,
    body: (cat, note) => `Please upload a new ${cat}. ${note}`,
  },
};

/** Staff approve / reject / ask again for one document, with a reason. */
const reviewDocument = async (docId: string, payload: { decision?: unknown; reason?: unknown }, reviewer: Actor) => {
  const id = objectId(docId, "document id");
  const decision = payload?.decision as ReviewDecision;
  if (!REVIEW_DECISIONS.includes(decision)) {
    throw new ApiError(StatusCodes.BAD_REQUEST, `decision must be ${REVIEW_DECISIONS.join(", ")}`);
  }
  const note = typeof payload.reason === "string" ? payload.reason.trim() : "";
  if (decision !== "approved" && !note) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Give the driver a reason");
  }
  if (note.length > NOTE_MAX) throw new ApiError(StatusCodes.BAD_REQUEST, `The reason can be at most ${NOTE_MAX} characters`);

  const by = actorId(reviewer);
  const doc = await DriverDocument.findOneAndUpdate(
    { _id: id, superseded: false },
    {
      $set: {
        status: decision,
        reviewedAt: new Date(),
        reviewedBy: by,
        ...(note ? { reviewNote: note } : {}),
        // A new approval starts the expiry reminders again.
        ...(decision === "approved" ? { remindersSent: [] } : {}),
      },
      ...(note ? {} : { $unset: { reviewNote: "" } }),
      $push: { history: { at: new Date(), by, role: reviewer?.role, action: decision, note: note || undefined } },
    },
    { returnDocument: "after" },
  ).lean();
  if (!doc) throw new ApiError(StatusCodes.NOT_FOUND, "Document not found, or it was replaced by a newer upload");

  // Saved; the messages below never turn it into an error.
  const copy = REVIEW_COPY[decision];
  const title = copy.title(doc.categoryName);
  const body = copy.body(doc.categoryName, note);
  const driverId = String(doc.driver);
  try {
    await sendNotifications({
      text: title,
      description: body,
      sender: by ?? doc.driver,
      receiver: doc.driver,
      recipientRole: USER_ROLES.DRIVER,
      referenceId: driverId,
      screen: "driver_application",
      type: "user",
      event: "driver_document.reviewed",
      entityType: "driver_application",
      entityId: driverId,
      dedupeKey: `driver_document.reviewed:${doc._id}:${doc.history.length}`,
    });
  } catch (error) {
    errorLogger.error(`Failed to save document review notice ${doc._id}`, error);
  }
  try {
    await sendPushNotification({
      userIds: driverId,
      title,
      body,
      data: { screen: "driver_application", event: "driver_document.reviewed", referenceId: driverId, documentId: String(doc._id), decision },
    });
  } catch (error) {
    errorLogger.error(`Failed to queue document review push ${doc._id}`, error);
  }
  if (decision !== "approved") {
    try {
      const driver = await User.findById(doc.driver).select("email firstName lastName").lean();
      if (driver?.email) {
        const name = [driver.firstName, driver.lastName].filter(Boolean).join(" ").trim() || "there";
        await emailHelper.sendEmail(
          emailTemplate.driverDocumentReviewed({
            email: driver.email,
            name,
            category: doc.categoryName,
            decision: decision === "rejected" ? "rejected" : "replacement_requested",
            reason: note,
          }),
        );
      }
    } catch (error) {
      errorLogger.error(`Failed to queue document review email ${doc._id}`, error);
    }
  }
  // QA-14 N-79/80: approval email + staff dashboard (push, and the email of a
  // rejection / replacement request, are sent above).
  try {
    const driver = await User.findById(doc.driver).select("firstName lastName").lean();
    void notify("driver_document.reviewed", {
      driverId: doc.driver,
      entityType: "driver",
      entityId: driverId,
      actorId: reviewer?.id,
      vars: {
        reason: decision === "replacement_requested" ? "sent back for a new upload" : decision,
        documentName: doc.categoryName,
        driverName: [driver?.firstName, driver?.lastName].filter(Boolean).join(" ").trim() || "A driver",
      },
      ...(decision === "approved" ? {} : { channels: ["push", "sms", "dashboard"] as ("push" | "sms" | "dashboard")[] }),
      dedupeKey: `driver_document.reviewed:${doc._id}:${doc.history.length}`,
    });
  } catch (error) {
    errorLogger.error(`Failed to send document review notice ${doc._id}`, error);
  }
  return publicDocument(doc);
};

/** The file of one side, for its driver or staff only. */
const openFile = async (docId: string, side: string, user: Actor) => {
  const doc = await DriverDocument.findById(objectId(docId, "document id")).select("driver files").lean();
  if (!doc) throw new ApiError(StatusCodes.NOT_FOUND, "Document not found");
  const isStaff = STAFF_ROLES.has(String(user?.role));
  if (!isStaff && String(doc.driver) !== String(user?.id)) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Document not found");
  }
  const file = doc.files.find((f) => f.side === side);
  if (!file) throw new ApiError(StatusCodes.NOT_FOUND, "File not found");
  const root = secureUploadRoot();
  const fullPath = path.resolve(root, path.basename(file.storedName));
  if (!fullPath.startsWith(root + path.sep)) throw new ApiError(StatusCodes.NOT_FOUND, "File not found");
  try {
    await fsp.access(fullPath);
  } catch {
    throw new ApiError(StatusCodes.NOT_FOUND, "File not found");
  }
  return { fullPath, mimeType: file.mimeType, originalName: file.originalName };
};

// ---------- checks used by other modules ----------

/**
 * Why the application cannot be approved yet ([] = it can). Only while the
 * policy "required for activation" is on.
 */
export const activationBlockers = async (driverId: string) => {
  const policy = await getPolicy();
  if (!policy.requireForActivation) return [];
  const [categories, docs] = await Promise.all([
    listCategories(false),
    DriverDocument.find({ driver: objectId(driverId, "driver id"), superseded: false }).lean(),
  ]);
  return unmetRequirements(categories.map(toCategoryLike), docs as any[]);
};

/** Required documents missing when the driver sends the application. */
export const applicationSubmitBlockers = async (driverId: string) => {
  const policy = await getPolicy();
  if (!policy.requireForActivation) return [];
  const [categories, docs] = await Promise.all([
    listCategories(false),
    DriverDocument.find({ driver: objectId(driverId, "driver id"), superseded: false }).lean(),
  ]);
  return submissionBlockers(categories.map(toCategoryLike), docs as any[]);
};

/** Message when an expired required document keeps the driver off duty. */
export const expiredDocumentDutyBlock = async (driverId: string): Promise<string | null> => {
  const policy = await getPolicy();
  if (policy.expiredAction !== "block_duty") return null;
  const requiredKeys = (await listCategories(false)).filter((c) => c.required).map((c) => c.key);
  if (!requiredKeys.length) return null;
  const docs = await DriverDocument.find({
    driver: objectId(driverId, "driver id"),
    superseded: false,
    categoryKey: { $in: requiredKeys },
    status: "approved",
  }).lean();
  const expired = docs.filter((doc) => isExpired(doc as any) && !docs.some((d) => d.categoryKey === doc.categoryKey && !isExpired(d as any)));
  if (!expired.length) return null;
  const names = [...new Set(expired.map((doc) => doc.categoryName))].join(", ");
  return `Your ${names} has expired. Upload a new one before going on duty.`;
};

/**
 * QA 2026-12-22: required documents of a driver that expire within `days`
 * (still valid today), for the assign warning. Earliest first.
 */
export const expiringRequiredDocuments = async (
  driverId: string,
  days = 7,
  now = Date.now(),
): Promise<{ name: string; expiresOn: Date }[]> => {
  const requiredKeys = (await listCategories(false)).filter((c) => c.required).map((c) => c.key);
  if (!requiredKeys.length) return [];
  const docs = await DriverDocument.find({
    driver: objectId(driverId, "driver id"),
    superseded: false,
    categoryKey: { $in: requiredKeys },
    status: "approved",
    expirationDate: { $ne: null, $gte: new Date(now), $lte: new Date(now + days * 24 * 60 * 60 * 1000) },
  })
    .select("categoryKey categoryName expirationDate")
    .sort({ expirationDate: 1 })
    .lean();
  // A newer approved copy of the same document that is still valid later wins.
  const seen = new Set<string>();
  const out: { name: string; expiresOn: Date }[] = [];
  for (const doc of docs as { categoryKey: string; categoryName: string; expirationDate: Date }[]) {
    if (seen.has(doc.categoryKey)) continue;
    seen.add(doc.categoryKey);
    const newer = await DriverDocument.exists({
      driver: objectId(driverId, "driver id"),
      superseded: false,
      categoryKey: doc.categoryKey,
      status: "approved",
      $or: [{ expirationDate: null }, { expirationDate: { $gt: new Date(doc.expirationDate) } }],
    });
    if (!newer) out.push({ name: doc.categoryName, expiresOn: doc.expirationDate });
  }
  return out;
};

// ---------- daily expiry job ----------

const DAY_MS = 24 * 60 * 60 * 1000;

/** Sends due expiry reminders to the driver and staff. Each one once. */
export const runExpiryCheck = async (now = Date.now()) => {
  const policy = await getPolicy();
  const window = Math.max(0, ...policy.reminderDays);
  const docs = await DriverDocument.find({
    status: "approved",
    superseded: false,
    expirationDate: { $ne: null, $lte: new Date(now + (window + 1) * DAY_MS) },
  })
    .select("driver categoryName expirationDate status superseded remindersSent categoryKey")
    .lean();

  let sent = 0;
  for (const doc of docs) {
    const due = dueReminder(doc as any, policy.reminderDays, now);
    if (!due) continue;
    // The filter is the lock: another server running the same job skips it.
    const claimed = await DriverDocument.updateOne(
      { _id: doc._id, remindersSent: { $ne: due.key } },
      {
        $addToSet: { remindersSent: { $each: due.mark } },
        $push: { history: { at: new Date(now), action: "reminder", note: due.key === "expired" ? "Expired" : `${due.daysLeft} days left` } },
      },
    );
    if (!claimed.modifiedCount) continue;
    sent += 1;
    await sendExpiryMessages(doc, due.key === "expired", due.daysLeft);
  }
  return { checked: docs.length, sent };
};

const sendExpiryMessages = async (doc: any, expired: boolean, daysLeft: number) => {
  const driverId = String(doc.driver);
  const dateText = formatUsDate(doc.expirationDate);
  const title = expired ? `${doc.categoryName} expired` : `${doc.categoryName} expires soon`;
  const body = expired
    ? `Your ${doc.categoryName} expired on ${dateText}. Please upload a new one.`
    : `Your ${doc.categoryName} expires on ${dateText} (${daysLeft} day${daysLeft === 1 ? "" : "s"}). Please upload a new one.`;
  try {
    await sendNotifications({
      text: title,
      description: body,
      sender: doc.driver,
      receiver: doc.driver,
      recipientRole: USER_ROLES.DRIVER,
      referenceId: driverId,
      screen: "driver_application",
      type: "user",
      event: "driver_document.expiring",
      entityType: "driver_application",
      entityId: driverId,
      dedupeKey: `driver_document.expiring:${doc._id}:${expired ? "expired" : daysLeft}`,
    });
    await sendPushNotification({
      userIds: driverId,
      title,
      body,
      data: { screen: "driver_application", event: "driver_document.expiring", referenceId: driverId, documentId: String(doc._id) },
    });
  } catch (error) {
    errorLogger.error(`Failed to send expiry notice to driver for ${doc._id}`, error);
  }
  let name = "A driver";
  try {
    const driver = await User.findById(doc.driver).select("email firstName lastName").lean();
    name = [driver?.firstName, driver?.lastName].filter(Boolean).join(" ").trim() || name;
    if (driver?.email) {
      await emailHelper.sendEmail(
        emailTemplate.driverDocumentExpiring({
          email: driver.email,
          name,
          category: doc.categoryName,
          date: dateText,
          expired,
        }),
      );
    }
  } catch (error) {
    errorLogger.error(`Failed to queue expiry email for ${doc._id}`, error);
  }
  await notifyStaff({
    event: "driver_document.expiring",
    text: expired ? `${name}'s ${doc.categoryName} expired` : `${name}'s ${doc.categoryName} expires ${dateText}`,
    description: expired ? `Expired on ${dateText}.` : `${daysLeft} day${daysLeft === 1 ? "" : "s"} left.`,
    entityType: "driver",
    entityId: driverId,
    sender: doc.driver,
    dedupeKey: `driver_document.expiring:${doc._id}:${expired ? "expired" : daysLeft}`,
  });
  // QA-14 N-81..N-86: driver SMS and admin email / urgency (in-app, push,
  // driver email and the staff dashboard notice are sent above).
  void notify(expired ? "driver_document.expired" : "driver_document.expiring", {
    driverId: doc.driver,
    entityType: "driver",
    entityId: driverId,
    vars: { documentName: doc.categoryName, driverName: name, days: daysLeft, date: dateText },
    dedupeKey: `${expired ? "driver_document.expired" : "driver_document.expiring"}:${doc._id}:${expired ? "expired" : daysLeft}`,
  });
};

export const DriverDocumentServices = {
  getPolicy,
  updatePolicy,
  listCategories,
  createCategory,
  updateCategory,
  archiveCategory,
  myDocuments,
  driverDocumentsForStaff,
  uploadDocument,
  reviewDocument,
  openFile,
};
