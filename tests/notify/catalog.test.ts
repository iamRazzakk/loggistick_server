// QA-14 catalog and settings: every event is consistent, and admin overrides
// can only narrow what the matrix allows.
import {
  AUDIENCES,
  NOTIFY_EVENTS,
  NOT_APPLICABLE,
  STAFF_AUDIENCES,
  renderTemplate,
} from "../../src/app/modules/notify/notify.catalog";
import { effectiveEvent, sanitizeSettingsUpdate } from "../../src/app/modules/notify/notify.settings";
import { DEFAULT_TIMING } from "../../src/app/modules/notify/notify.model";

const baseSettings = () => ({
  key: "default",
  events: {} as Record<string, any>,
  timing: { ...DEFAULT_TIMING },
  willCallLimits: [],
  routing: { dispatchEmails: [], adminEmails: [], financeEmails: [], systemEmails: [], dispatchPhones: [], adminPhones: [] },
  testMode: { enabled: false, emails: [], phones: [] },
});

describe("notify catalog", () => {
  const events = Object.values(NOTIFY_EVENTS);

  it("has every applicable matrix row N-01..N-112 covered or listed as not applicable", () => {
    const covered = new Set(events.flatMap((e) => e.ids));
    // Rows that already work through older code and need no new notice.
    const existing = ["N-02", "N-09", "N-12", "N-39", "N-44", "N-45", "N-46", "N-47", "N-48", "N-64"];
    const missing: string[] = [];
    for (let i = 1; i <= 112; i++) {
      const id = `N-${String(i).padStart(2, "0")}`;
      if (!covered.has(id) && !NOT_APPLICABLE[id] && !existing.includes(id)) missing.push(id);
    }
    expect(missing).toEqual([]);
  });

  it("every audience with channels has a template, and legacy channels are a subset", () => {
    for (const e of events) {
      for (const aud of AUDIENCES) {
        const chans = e.channels[aud];
        if (!chans?.length) continue;
        const who = STAFF_AUDIENCES.includes(aud) ? "staff" : aud;
        expect([e.key, who, Boolean(e.templates[who as "staff"])]).toEqual([e.key, who, true]);
        for (const c of e.legacy?.[aud] ?? []) expect(chans).toContain(c);
        if (STAFF_AUDIENCES.includes(aud)) expect(chans).not.toContain("push");
        else expect(chans).not.toContain("dashboard");
      }
    }
  });

  it("renders variables and drops empty ones cleanly", () => {
    expect(renderTemplate("Trip #{{tripNo}} on {{date}} at {{time}}.", { tripNo: "AB12", date: "12/24/2026", time: "" }))
      .toBe("Trip #AB12 on 12/24/2026 at.");
    expect(renderTemplate("Hi {{name}}, {{missing}} ok", { name: "Jo" })).toBe("Hi Jo, ok");
  });
});

describe("effective event (catalog + admin settings)", () => {
  it("can switch channels off but never add one the matrix doesn't allow", () => {
    const s = baseSettings();
    s.events["trip.approved"] = { channels: { rider: ["email", "dashboard"] } };
    const ev = effectiveEvent("trip.approved", s as any)!;
    expect(ev.channels.rider).toEqual(["email"]);
    expect(ev.channels.dispatch).toEqual(["dashboard"]);
  });

  it("applies urgency, enabled and template text; empty text keeps the default", () => {
    const s = baseSettings();
    s.events["trip.changed"] = { enabled: false, urgency: "urgent", templates: { rider: { title: "Changed!", body: "" } } };
    const ev = effectiveEvent("trip.changed", s as any)!;
    expect(ev.enabled).toBe(false);
    expect(ev.urgency).toBe("urgent");
    expect(ev.templates.rider).toEqual({ title: "Changed!", body: NOTIFY_EVENTS["trip.changed"].templates.rider!.body });
  });

  it("unknown event is null", () => {
    expect(effectiveEvent("nope", baseSettings() as any)).toBeNull();
  });
});

describe("settings update is sanitized", () => {
  it("keeps only known events, audiences, channels and timing keys", () => {
    const u = sanitizeSettingsUpdate({
      events: {
        "trip.approved": { enabled: false, channels: { rider: ["sms", "dashboard", "fax"], hacker: ["email"] } },
        "not.an.event": { enabled: false },
      },
      timing: { driverLateMinutes: "15", bogus: 3, missedWindowMinutes: -5 },
      routing: { adminEmails: [" a@x.com ", "a@x.com", ""], other: ["x"] },
      testMode: { enabled: true, phones: ["+12025550100"] },
      $where: "evil",
    });
    expect(u).toEqual({
      "events.trip.approved.enabled": false,
      "events.trip.approved.channels.rider": ["sms"],
      "timing.driverLateMinutes": 15,
      "routing.adminEmails": ["a@x.com"],
      "testMode.enabled": true,
      "testMode.phones": ["+12025550100"],
    });
  });
});
