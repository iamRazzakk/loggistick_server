import { assignFcmToken, clearFcmToken } from "./fcmToken";
import { NextFunction, Request, Response } from "express";
import { StatusCodes } from "http-status-codes";
import { UserService } from "./user.service";
import catchAsync from "../../../shared/catchAsync";
import sendResponse from "../../../shared/sendResponse";

// create user
const createUser = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const { ...userData } = req.body;
    const result = await UserService.createUserToDB(userData);

    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.CREATED,
      message:
        "Your account has been successfully created. Verify Your Email By OTP. Check your email",
    });
  },
);

// create dispatcher as admin
const createDispatcherAsAdmin = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.createDispatcherAsAdminIntoDB(
      req.body,
      req.user,
    );
    // QA-18: an existing rider/driver account got dashboard access instead.
    const linked = Boolean((result as { extraRoles?: string[] }).extraRoles?.length);
    sendResponse(res, {
      success: true,
      statusCode: linked ? StatusCodes.OK : StatusCodes.CREATED,
      message: linked
        ? "Dashboard access given to the existing account. They sign in with their current password."
        : "User invited. An invitation link was emailed.",
      data: result,
    });
  },
);

// new invitation link for a dispatcher (QA-19)
const revokeDispatcherInvite = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.revokeDispatcherInviteIntoDB(String(req.params.id), req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Invitation revoked",
    data: result,
  });
});

const getInviteLogs = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.getInviteLogsFromDB(req.query, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Invitations retrieved successfully",
    pagination: result.meta,
    data: result.data,
  });
});

const resendDispatcherInvite = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.resendDispatcherInviteIntoDB(
      String(req.params.id),
      req.user,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Invitation sent again",
      data: result,
    });
  },
);

// QA-18: remove dashboard access from a rider/driver (account kept)
const removeDashboardAccess = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.removeDashboardAccessFromDB(
      String(req.params.id),
      req.user,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Dashboard access removed. Their app account is unchanged.",
      data: result,
    });
  },
);

// QA-17: give a staff user a role, or a page list
const updateDispatcherAccess = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.updateDispatcherAccessIntoDB(
      String(req.params.id),
      req.body,
      req.user,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Access updated",
      data: result,
    });
  },
);

// dispatcher list
const getAllDispatchers = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.getAllDispatchersFromDB(req.query, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Dispatcher list retrieved successfully",

    pagination: result.meta,
    data: result.data,
  });
});

const updateDispatcherRoutes = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.updateDispatcherRoutesIntoDB(
      req.params.id,
      req.body.accessScope,
      req.user,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Dispatcher routes updated successfully",
      data: result,
    });
  },
);
// retrieved user profile
const getUserProfile = catchAsync(async (req: Request, res: Response) => {
  const user = req.user;
  const result = await UserService.getUserProfileFromDB(user);

  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Profile data retrieved successfully",
    data: result,
  });
});

//update profile
const updateProfile = catchAsync(
  async (req: Request, res: Response, next: NextFunction) => {
    const user = req.user;

    const result = await UserService.updateProfileToDB(user, req.body);

    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Profile updated successfully",
      data: result,
    });
  },
);

// driver list
const getAllDrivers = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.getAllDriversFromDB(req.query, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Driver list retrieved successfully",
    pagination: result.meta,
    data: result.data,
  });
});

// rider list
const getAllRiders = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.getAllRidersFromDB(req.query, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Rider list retrieved successfully",
    pagination: result.meta,
    data: result.data,
  });
});

// driver application list
const getAllDriverApplications = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.getAllDriverApplicationsFromDB(req.query);
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Driver application list retrieved successfully",
      pagination: result.meta,
      data: result.data,
    });
  },
);

// create driver as admin
const createDriverAsAdmin = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.createDriverAsAdminIntoDB(req.body, req.user);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.CREATED,
    message: "Driver created. A link to set their password was emailed.",
    data: result,
  });
});

// banned user and driver
const bannedUserAndDriver = catchAsync(async (req: Request, res: Response) => {
  const result = await UserService.bannedUserAndDriverFromDB(
    req.params.id,
    req.user,
  );
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: `${result.isBanned ? "Banned" : "Unbanned"} successfully`,
    data: result,
  });
});

const updateDriverApplication = catchAsync(
  async (req: Request, res: Response) => {
    const result = await UserService.updateDriverApplicationIntoDB(
      req.user,
      req.body,
    );
    sendResponse(res, {
      success: true,
      statusCode: StatusCodes.OK,
      message: "Driver application updated successfully",
      data: result,
    });
  },
);

/** App sends its current push token (after login, on app start, on refresh). */
const updateFcmToken = catchAsync(async (req: Request, res: Response) => {
  const saved = await assignFcmToken(req.user.id, req.body?.fcmToken);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: saved ? "Device token saved" : "No valid device token given",
    data: { saved },
  });
});

/** Logout: this device should get no more pushes for this user. */
const removeFcmToken = catchAsync(async (req: Request, res: Response) => {
  await clearFcmToken(req.user.id, req.body?.fcmToken);
  sendResponse(res, {
    success: true,
    statusCode: StatusCodes.OK,
    message: "Device token removed",
    data: null,
  });
});

export const UserController = {
  revokeDispatcherInvite,
  getInviteLogs,
  updateFcmToken,
  removeFcmToken,
  createUser,
  getUserProfile,
  updateProfile,
  getAllDrivers,
  getAllRiders,
  getAllDriverApplications,
  createDispatcherAsAdmin,
  resendDispatcherInvite,
  updateDispatcherAccess,
  removeDashboardAccess,
  updateDispatcherRoutes,
  getAllDispatchers,
  createDriverAsAdmin,
  bannedUserAndDriver,
  updateDriverApplication,
};
