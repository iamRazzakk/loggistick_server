import rateLimit from "express-rate-limit";

const skipInTest = () =>
  process.env.NODE_ENV === "test" || process.env.NODE_TEST_ENV === "test";

export const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 200,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: {
    message: "Too many requests, please try again later",
  },
});

// Dashboard maps proxy (/api/v1/maps): typing in an address box and listing
// trips make many small calls; still capped so a leaked token can't run up
// the Google bill.
export const mapsLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 900,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: {
    message: "Too many map requests, please try again later",
  },
});

export const notificationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: {
    message: "Too many notification requests, please try again later",
  },
});

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: {
    message: "Too many auth attempts, please try again later",
  },
});

// Public signup: limits brute-forcing authorization IDs.
export const signupLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  skip: skipInTest,
  message: {
    message: "Too many signup attempts, please try again later",
  },
});
