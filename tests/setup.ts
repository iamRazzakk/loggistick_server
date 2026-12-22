// Global jest setup (referenced by jest.config.js).
process.env.NODE_ENV = process.env.NODE_ENV || "test";

// QA-14 queues: no Redis in tests. Suites that check what was queued import
// these mocks (jest.requireMock) and read `add.mock.calls`.
jest.mock("../src/queue/sms.queue", () => ({
  SEND_SMS_JOB: "send-sms",
  smsQueue: { add: jest.fn(async () => ({ id: "sms-job" })) },
}));
jest.mock("../src/queue/notifySchedule.queue", () => ({
  NOTIFY_SCHEDULE_QUEUE: "notify-schedule",
  notifyScheduleQueue: {
    add: jest.fn(async () => ({ id: "notify-job" })),
    upsertJobScheduler: jest.fn(async () => undefined),
  },
}));

// QA-14: features call notify(); in tests it records the call instead of
// looking up people in the DB. Suites assert on it with
// jest.requireMock("<path>/src/app/modules/notify").notify. The notify module's
// own tests import its files directly (not this index) and get the real code.
// Pure stubs: loading the real index would pull in Redis/BullMQ config, which
// suites that mock config without bullMQ can't start with. The few pure
// helpers are loaded lazily, only when a test uses them.
jest.mock("../src/app/modules/notify", () => {
  const lazy = (file: string, name: string) => ({
    enumerable: true,
    get: () => jest.requireActual(`../src/app/modules/notify/${file}`)[name],
  });
  const stubs = {
    notify: jest.fn(async (event: string) => ({ event, queued: 0, skipped: 0 })),
    markDelivery: jest.fn(async () => undefined),
    getNotifySettings: jest.fn(async () => ({
      events: {},
      timing: jest.requireActual("../src/app/modules/notify/notify.model").DEFAULT_TIMING,
      willCallLimits: [],
      routing: {},
      testMode: { enabled: false },
    })),
    invalidateNotifySettings: jest.fn(),
    NOTIFY_SCHEDULE_QUEUE: "notify-schedule",
    scheduleTripTimers: jest.fn(async () => 0),
    scheduleWillCallLimit: jest.fn(async () => undefined),
    scheduleEscalation: jest.fn(async () => undefined),
    startNotifyTick: jest.fn(async () => undefined),
    processTripTimer: jest.fn(async () => undefined),
    processWillCallLimit: jest.fn(async () => undefined),
    processEscalation: jest.fn(async () => undefined),
    processHourlyTick: jest.fn(async () => undefined),
    resolveTripAlerts: jest.fn(async () => 0),
  };
  return Object.defineProperties(stubs, {
    NOTIFY_EVENTS: lazy("notify.catalog", "NOTIFY_EVENTS"),
    NOTIFY_EVENT_KEYS: lazy("notify.catalog", "NOTIFY_EVENT_KEYS"),
    renderTemplate: lazy("notify.catalog", "renderTemplate"),
    NotificationDelivery: lazy("notify.model", "NotificationDelivery"),
    NotifySettings: lazy("notify.model", "NotifySettings"),
    pickupInstant: lazy("notify.scheduler", "pickupInstant"),
    effectiveEvent: lazy("notify.settings", "effectiveEvent"),
    describeTripChanges: lazy("notify.changes", "describeTripChanges"),
  });
});
