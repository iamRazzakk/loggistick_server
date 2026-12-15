// Client request 2026-12-14: a driver who answers "more information needed"
// goes back into the review queue and dispatch is told; banned drivers leave
// duty; broadcast "ALL" reaches riders and drivers only.

const findOne = jest.fn();
const findByIdAndUpdate = jest.fn();
const findById = jest.fn();
// QA-13 document gates: policy off (the default), as before.
jest.mock("../../src/app/modules/driverDocuments", () => ({
  activationBlockers: async () => [],
  applicationSubmitBlockers: async () => [],
  expiredDocumentDutyBlock: async () => null,
}));
jest.mock("../../src/app/modules/user/user.model", () => ({
  User: {
    findOne: (...a: any[]) => findOne(...a),
    findById: (...a: any[]) => findById(...a),
    findByIdAndUpdate: (...a: any[]) => findByIdAndUpdate(...a),
  },
}));
jest.mock("../../src/app/modules/booking", () => ({
  Booking: { aggregate: async () => [] },
}));
jest.mock("../../src/queue/email.queue", () => ({ emailQueue: { add: jest.fn() } }));
jest.mock("../../src/helpers/dispatcherRouteCache", () => ({
  getDispatcherAllowedSet: jest.fn(async () => new Set<string>()),
  setDispatcherRoutes: jest.fn(),
}));
const notifyStaff = jest.fn(async (_n: any) => 1);
jest.mock("../../src/helpers/notificationsHelper", () => ({
  notifyStaff: (n: any) => notifyStaff(n),
  emitToUsers: jest.fn(),
}));
const endDutyIfOnDuty = jest.fn(async (_id: string) => true);
jest.mock("../../src/app/modules/driverduty", () => ({
  endDutyIfOnDuty: (id: string) => endDutyIfOnDuty(id),
}));
jest.mock("../../src/firebase", () => ({}));
jest.mock("../../src/queue/notification.queue", () => ({
  SEND_BROADCAST_JOB: "send-broadcast",
  notificationQueue: { add: jest.fn() },
}));

import { UserService } from "../../src/app/modules/user/user.service";
import { audienceRoles } from "../../src/app/modules/broadcast_notification/broadcast.service";

const DRIVER = "507f1f77bcf86cd799439011";

const driverDoc = (status: string) => ({
  _id: DRIVER,
  applicationStatus: status,
  driverData: { licenseImage: [] },
  toObject: () => ({ driverData: { licenseImage: [] } }),
});
const savedDoc = (status: string, over: any = {}) => ({
  _id: DRIVER,
  firstName: "Dana",
  lastName: "Lee",
  email: "dana@x.io",
  applicationStatus: status,
  get: (key: string) => (key === "updatedAt" ? new Date("2026-12-14T10:00:00Z") : undefined),
  ...over,
});
const submit = () =>
  UserService.updateDriverApplicationIntoDB({ id: DRIVER } as any, {
    firstName: "Dana",
    applicationStatus: "approved",
  } as any);

beforeEach(() => {
  jest.clearAllMocks();
});

describe("driver sends the application form", () => {
  it("after 'more information needed': back to pending, note cleared, dispatch told it was updated", async () => {
    findOne.mockResolvedValue(driverDoc("info_requested"));
    findByIdAndUpdate.mockResolvedValue(savedDoc("pending"));
    await submit();
    const update = findByIdAndUpdate.mock.calls[0][1];
    expect(update.$set.applicationStatus).toBe("pending");
    expect(update.$unset).toEqual({ infoRequestNote: "" });
    expect(notifyStaff).toHaveBeenCalledTimes(1);
    expect(notifyStaff.mock.calls[0][0]).toMatchObject({
      event: "driver_application.submitted",
      entityType: "driver_application",
      entityId: DRIVER,
      text: "Dana Lee updated their driver application",
      dedupeKey: `driver_application.submitted:${DRIVER}:${Date.parse("2026-12-14T10:00:00Z")}`,
    });
  });

  it("a new (pending) application tells dispatch it was submitted; status unchanged", async () => {
    findOne.mockResolvedValue(driverDoc("pending"));
    findByIdAndUpdate.mockResolvedValue(savedDoc("pending"));
    await submit();
    const update = findByIdAndUpdate.mock.calls[0][1];
    expect(update.$set).not.toHaveProperty("applicationStatus");
    expect(update).not.toHaveProperty("$unset");
    expect(notifyStaff.mock.calls[0][0].text).toBe("Dana Lee submitted a driver application");
  });

  it.each(["approved", "rejected"])(
    "a %s driver editing their profile is not a new application (no notice, status kept)",
    async (status) => {
      findOne.mockResolvedValue(driverDoc(status));
      findByIdAndUpdate.mockResolvedValue(savedDoc(status));
      await submit();
      expect(findByIdAndUpdate.mock.calls[0][1].$set).not.toHaveProperty("applicationStatus");
      expect(notifyStaff).not.toHaveBeenCalled();
    },
  );

  it("the driver can never set their own status from the body", async () => {
    findOne.mockResolvedValue(driverDoc("pending"));
    findByIdAndUpdate.mockResolvedValue(savedDoc("pending"));
    await submit();
    expect(findByIdAndUpdate.mock.calls[0][1].$set.applicationStatus).toBeUndefined();
  });

  it("a nameless driver still produces a readable notice", async () => {
    findOne.mockResolvedValue(driverDoc("pending"));
    findByIdAndUpdate.mockResolvedValue(
      savedDoc("pending", { firstName: "", lastName: undefined, email: "" }),
    );
    await submit();
    expect(notifyStaff.mock.calls[0][0].text).toBe("A driver submitted a driver application");
  });
});

describe("ban", () => {
  const existing = (role: string, isBanned: boolean) =>
    findById.mockReturnValue({
      lean: () => ({ select: async () => ({ role, isBanned }) }),
    });
  const after = (role: string, isBanned: boolean) =>
    findByIdAndUpdate.mockReturnValue({
      lean: async () => ({ _id: DRIVER, role, isBanned }),
    });

  it("banning a driver ends their duty", async () => {
    existing("DRIVER", false);
    after("DRIVER", true);
    await UserService.bannedUserAndDriverFromDB(DRIVER);
    expect(endDutyIfOnDuty).toHaveBeenCalledWith(DRIVER);
  });

  it("un-banning does not touch duty", async () => {
    existing("DRIVER", true);
    after("DRIVER", false);
    await UserService.bannedUserAndDriverFromDB(DRIVER);
    expect(endDutyIfOnDuty).not.toHaveBeenCalled();
  });

  it("banning a rider does not touch duty", async () => {
    existing("USER", false);
    after("USER", true);
    await UserService.bannedUserAndDriverFromDB(DRIVER);
    expect(endDutyIfOnDuty).not.toHaveBeenCalled();
  });

  it("a duty failure doesn't undo the ban", async () => {
    existing("DRIVER", false);
    after("DRIVER", true);
    endDutyIfOnDuty.mockRejectedValueOnce(new Error("redis down"));
    await expect(UserService.bannedUserAndDriverFromDB(DRIVER)).resolves.toMatchObject({
      isBanned: true,
    });
  });
});

describe("broadcast audience", () => {
  it('"ALL" means riders and drivers, never dispatch staff', () => {
    expect(audienceRoles(["ALL"])).toEqual(["USER", "DRIVER"]);
  });
  it("an explicit choice is kept, dispatchers included", () => {
    expect(audienceRoles(["DISPATCHER"])).toEqual(["DISPATCHER"]);
    expect(audienceRoles(["USER", "DISPATCHER"])).toEqual(["USER", "DISPATCHER"]);
  });
});
