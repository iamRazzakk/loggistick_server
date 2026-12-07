/**
 * Creates verified test riders and drivers. Password for all: 123456789.
 * Safe to re-run: an email that already exists is skipped.
 *
 *   npx ts-node --transpile-only scripts/seedTestUsers.ts
 */
import mongoose from "mongoose";
import config from "../src/config";
import { User } from "../src/app/modules/user";
import { USER_ROLES } from "../src/enums/user";

const PASSWORD = "123456789";
const COUNT = 5;

const riders = Array.from({ length: COUNT }, (_, i) => ({
  firstName: "Rider",
  lastName: `Test${i + 1}`,
  email: `rider${i + 1}@test.com`,
  contact: `+1202555010${i + 1}`,
  dateOfBirth: new Date("1990-01-01"),
  role: USER_ROLES.USER,
  password: PASSWORD,
  verified: true,
}));

const drivers = Array.from({ length: COUNT }, (_, i) => ({
  firstName: "Driver",
  lastName: `Test${i + 1}`,
  email: `driver${i + 1}@test.com`,
  contact: `+1202555020${i + 1}`,
  dateOfBirth: new Date("1985-01-01"),
  role: USER_ROLES.DRIVER,
  password: PASSWORD,
  verified: true,
  applicationStatus: "approved" as const,
  isAdminVerifiedDriver: true,
  driverData: {
    driverExperience: "4-6 years" as const,
    licenseNumber: `TEST-LIC-${i + 1}`,
    licenseClass: "C" as const,
    expirationDate: new Date("2030-12-31"),
  },
}));

const run = async () => {
  await mongoose.connect(config.database_url as string);
  for (const data of [...riders, ...drivers]) {
    if (await User.exists({ email: data.email })) {
      console.log(`skip    ${data.email} (already exists)`);
      continue;
    }
    await User.create(data);
    console.log(`created ${data.email} (${data.role})`);
  }
  await mongoose.disconnect();
};

run().catch(async (err) => {
  console.error(err);
  await mongoose.disconnect();
  process.exit(1);
});
