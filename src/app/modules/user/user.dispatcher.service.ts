/** Dispatcher accounts and their dashboard access scope. */
import { IUser } from "./user.interface";
import { JwtPayload } from "jsonwebtoken";
import { User } from "./user.model";
import { StatusCodes } from "http-status-codes";
import ApiError from "../../../errors/ApiErrors";
import { emailTemplate } from "../../../shared/emailTemplate";
import { randomUUID } from "crypto";
import { emailQueue } from "../../../queue/email.queue";
import { USER_ROLES } from "../../../enums/user";
import {
  getDispatcherAllowedSet,
  setDispatcherRoutes,
} from "../../../helpers/dispatcherRouteCache";
import { findInvalidDispatcherRoutes } from "../../../util/permissionRouteList";
import QueryBuilder from "../../builder/queryBuilder";
import { DISPATCHER_HIDDEN_FIELDS, safeListQuery } from "./user.query";

const normalizeAllowedRoutes = (routes: string[] | undefined): string[] => {
  if (!routes) {
    return [];
  }

  const unique = [
    ...new Set(
      routes.map((route) => {
        const trimmed = route.trim();
        return trimmed.startsWith("/") ? trimmed : `/${trimmed}`;
      }),
    ),
  ];

  const invalid = findInvalidDispatcherRoutes(unique);
  if (invalid.length) {
    throw new ApiError(
      StatusCodes.BAD_REQUEST,
      `Invalid dispatcher routes: ${invalid.join(", ")}`,
    );
  }
  return unique;
};

// dispatcher list
export const getAllDispatchersFromDB = async (
  query: Record<string, any>,
): Promise<{ data: Partial<IUser>[]; meta: any }> => {
  const base = { role: USER_ROLES.DISPATCHER };
  const qb = new QueryBuilder(
    User.find(base).select(DISPATCHER_HIDDEN_FIELDS),
    safeListQuery(query, ["isBanned"]),
  )
    .filter()
    .sort()
    .search(["firstName", "lastName", "middleName", "email", "contact"]);
  // ?role=SUPER_ADMIN must not turn this into a list of admins.
  qb.modelQuery = qb.modelQuery.where(base);
  qb.paginate();
  const [data, meta] = await Promise.all([
    qb.modelQuery.exec(),
    qb.getPaginationInfo(),
  ]);
  return { data, meta };
};

// A dispatcher can only hand out routes they have themselves.
const assertScopeWithinActor = async (actor: JwtPayload, routes: string[]) => {
  if (actor?.role === USER_ROLES.SUPER_ADMIN) return;
  const actorScope = new Set(await getDispatcherAllowedSet(String(actor?.id)));
  const notAllowed = routes.filter((route) => !actorScope.has(route));
  if (notAllowed.length) {
    throw new ApiError(
      StatusCodes.FORBIDDEN,
      `You can't grant routes you don't have: ${notAllowed.join(", ")}`,
    );
  }
};

export const createDispatcherAsAdminIntoDB = async (
  payload: Partial<IUser>,
  actor: JwtPayload,
) => {
  if (!payload.accessScope) {
    throw new ApiError(StatusCodes.BAD_REQUEST, "Access scope is required!");
  }
  const accessScope = normalizeAllowedRoutes(payload.accessScope);
  await assertScopeWithinActor(actor, accessScope);
  const result = await User.create({
    firstName: payload.firstName,
    lastName: payload.lastName,
    middleName: payload.middleName,
    email: payload.email,
    password: payload.password,
    accessScope,
    verified: true,
    contact: payload.contact,
    dateOfBirth: new Date(),
    role: USER_ROLES.DISPATCHER,
  });
  setDispatcherRoutes(result._id.toString(), accessScope);
  // send email
  const createAccountTemplate = emailTemplate.dispatcherCreated({
    email: result.email!,
    password: payload.password!,
    firstName: result.firstName,
    lastName: result.lastName,
    middleName: result.middleName ?? "",
  });
  const emailData = {
    jobId: randomUUID(),
    to: createAccountTemplate.to,
    subject: createAccountTemplate.subject,
    html: createAccountTemplate.html,
    type: "create_account",
  };
  await emailQueue.add("send-email", emailData);

  return result;
};

export const updateDispatcherRoutesIntoDB = async (
  dispatcherId: string,
  accessScope: string[],
  actor: JwtPayload,
) => {
  const routes = normalizeAllowedRoutes(accessScope);
  if (actor?.role !== USER_ROLES.SUPER_ADMIN) {
    if (String(actor?.id) === String(dispatcherId)) {
      throw new ApiError(
        StatusCodes.FORBIDDEN,
        "You can't change your own access scope",
      );
    }
    await assertScopeWithinActor(actor, routes);
  }
  const dispatcher = await User.findOneAndUpdate(
    { _id: dispatcherId, role: USER_ROLES.DISPATCHER },
    { accessScope: routes },
    { new: true },
  ).select("firstName lastName email role accessScope");

  if (!dispatcher) {
    throw new ApiError(StatusCodes.NOT_FOUND, "Dispatcher doesn't exist!");
  }

  setDispatcherRoutes(dispatcherId, routes);
  return dispatcher;
};
