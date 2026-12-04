import assert from "node:assert/strict";
import test from "node:test";
import { runEmailReminderSweep } from "./emailReminders";

const now = Date.parse("2026-06-01T12:00:00Z");
const config = { enabled: true, expiryReminder: true, trafficReminder: true, trafficReminderThreshold: 20 };
const user = (id: number) => ({ id, email: `${id}@example.com`, accountEnabled: true, expiresAt: new Date(now + 86_400_000), trafficLimit: 100, trafficUsed: 90 });

test("failed recipient and reminder type do not stop later mail; retry only unsent reminders", async () => {
  const markers = new Map<string, string>();
  const deliveries: string[] = [];
  const failures: string[] = [];
  let failExpiry = true;
  const dependencies = {
    getConfig: async () => config,
    getUsers: async () => [user(1), user(2)],
    getSetting: async (key: string) => markers.get(key),
    setSetting: async (key: string, value: string) => { markers.set(key, value); },
    sendMail: async (mail: { to: string; subject: string }) => {
      if (failExpiry && mail.to === "1@example.com" && mail.subject.includes("到期")) throw new Error("recipient rejected");
      deliveries.push(`${mail.to}:${mail.subject}`);
      return { skipped: false };
    },
    onError: (id: number, kind: string) => { failures.push(`${id}:${kind}`); },
    now: () => now,
  };
  await runEmailReminderSweep(dependencies);
  assert.deepEqual(failures, ["1:expiry"]);
  assert.equal(deliveries.length, 3);
  assert.equal(markers.has("emailReminder:expiry:1:1:2026-06-01"), false);
  assert.equal(markers.get("emailReminder:traffic:1:2026-06-01"), "sent");
  failExpiry = false;
  await runEmailReminderSweep(dependencies);
  assert.equal(deliveries.length, 4);
  assert.equal(markers.get("emailReminder:expiry:1:1:2026-06-01"), "sent");
});

test("disabled accounts and empty addresses are skipped; disabled SMTP never marks mail sent", async () => {
  let sends = 0;
  let marks = 0;
  const failures: unknown[] = [];
  await runEmailReminderSweep({
    getConfig: async () => config,
    getUsers: async () => [
      ...[false, 0, "0", "false"].map(accountEnabled => ({ ...user(1), accountEnabled })),
      { ...user(2), email: "" }, user(3),
    ],
    getSetting: async () => undefined,
    setSetting: async () => { marks++; },
    sendMail: async () => { sends++; return { skipped: true }; },
    onError: (_id, _kind, error) => { failures.push(error); },
    now: () => now,
  });
  assert.equal(sends, 2);
  assert.equal(marks, 0);
  assert.deepEqual(failures, []);
});

test("marker read/write failures are isolated and disabled sweeps do not load users", async () => {
  const errors: string[] = [];
  const sends: string[] = [];
  await runEmailReminderSweep({
    getConfig: async () => config,
    getUsers: async () => [user(1), user(2)],
    getSetting: async (key) => { if (key.includes(":expiry:")) throw new Error("read failed"); },
    setSetting: async () => { throw new Error("write failed"); },
    sendMail: async (mail) => { sends.push(mail.to); return { skipped: false }; },
    onError: (id, kind) => { errors.push(`${id}:${kind}`); },
    now: () => now,
  });
  assert.deepEqual(sends, ["1@example.com", "2@example.com"]);
  assert.deepEqual(errors, ["1:expiry", "1:traffic", "2:expiry", "2:traffic"]);
  await runEmailReminderSweep({
    getConfig: async () => ({ ...config, enabled: false }),
    getUsers: async () => { throw new Error("must not load users"); },
    getSetting: async () => undefined, setSetting: async () => {},
    sendMail: async () => { throw new Error("must not send"); }, onError: () => {},
  });
});
