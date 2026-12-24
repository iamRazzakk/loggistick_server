/**
 * QA-17: what a dispatcher's booking request needs beyond the page. Approve,
 * assign, cancel and override are separate permissions, read from the body
 * of POST /booking and PATCH /booking/:id. A request that only approves,
 * assigns or cancels needs just that permission; any other field also needs
 * "edit" (PATCH) or "create" (POST).
 */
import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { USER_ROLES } from "../../../enums/user";
import { dispatcherCan } from "../../middlewares/checkDispatcherRoute";
import { PermissionAction } from "../../../util/permissionRouteList";

/** Fields that belong to approve / assign / cancel / override only. */
const ACTION_FIELDS = new Set([
  "isApproved",
  "bookingStatus",
  "driverId",
  // Why a conflict was accepted; part of an assign.
  "assignOverrideReason",
  "cancellationReason",
  // Optional note on a cancel / no-show (QA 2026-12-22).
  "note",
  "isNoShow",
  "noShow",
  "adminOverride",
  "adminOverrideReason",
]);

const CANCEL_STATUSES = new Set(["cancelled", "no-show"]);
/** Status set together with approve / assign (dashboard sends both). */
const APPROVE_OR_ASSIGN_STATUSES = new Set(["confirmed", "assigned"]);

export const bookingActionsFor = (
  body: Record<string, unknown>,
  baseAction: "create" | "edit",
): PermissionAction[] => {
  const needed = new Set<PermissionAction>();
  const status = typeof body.bookingStatus === "string" ? body.bookingStatus : undefined;

  if (body.isApproved === "approved" || body.isApproved === "rejected") needed.add("approve");
  if (Object.prototype.hasOwnProperty.call(body, "driverId")) needed.add("assign");
  if ((status && CANCEL_STATUSES.has(status)) || body.isNoShow || body.noShow) needed.add("cancel");
  if (body.adminOverride) needed.add("override");

  const touchesOther = Object.keys(body).some((key) => !ACTION_FIELDS.has(key));
  const otherStatus =
    status !== undefined &&
    !CANCEL_STATUSES.has(status) &&
    !(APPROVE_OR_ASSIGN_STATUSES.has(status) && (needed.has("approve") || needed.has("assign")));
  // Creating always needs "create"; an edit needs "edit" unless it is only
  // an approve / assign / cancel / override.
  if (baseAction === "create" || touchesOther || otherStatus || needed.size === 0) {
    needed.add(baseAction);
  }
  return [...needed];
};

const check =
  (baseAction: "create" | "edit") =>
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.user?.role !== USER_ROLES.DISPATCHER) return next();
      const body = (req.body ?? {}) as Record<string, unknown>;
      for (const action of bookingActionsFor(body, baseAction)) {
        if (!(await dispatcherCan(String(req.user.id), ["/bookings"], action))) {
          return res.status(StatusCodes.FORBIDDEN).json({
            success: false,
            code: "DISPATCHER_ROUTE_DENIED",
            message: `Access denied: ${action} on /bookings`,
          });
        }
      }
      return next();
    } catch (error) {
      return next(error);
    }
  };

/** POST /booking by a dispatcher. */
export const checkBookingCreate = check("create");
/** PATCH /booking/:id by a dispatcher. */
export const checkBookingUpdate = check("edit");
