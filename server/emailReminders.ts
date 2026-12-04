import type { MailPayload } from "./email";

type ReminderUser = {
  id: number;
  email?: string | null;
  accountEnabled?: boolean | number | string | null;
  expiresAt?: Date | string | number | null;
  trafficLimit?: number | string | null;
  trafficUsed?: number | string | null;
};

type ReminderConfig = {
  enabled: boolean;
  expiryReminder: boolean;
  trafficReminder: boolean;
  trafficReminderThreshold: number;
};

interface EmailReminderDependencies {
  getConfig: () => Promise<ReminderConfig>;
  getUsers: () => Promise<ReminderUser[]>;
  getSetting: (key: string) => Promise<unknown>;
  setSetting: (key: string, value: string) => Promise<unknown>;
  sendMail: (payload: MailPayload) => Promise<{ skipped: boolean }>;
  onError: (userId: number, kind: string, error: unknown) => void;
  now?: () => number;
}

export async function runEmailReminderSweep(dependencies: EmailReminderDependencies) {
  const config = await dependencies.getConfig();
  if (!config.enabled) return;
  const users = await dependencies.getUsers();
  const now = dependencies.now?.() ?? Date.now();
  const day = new Date(now).toISOString().slice(0, 10);
  for (const user of users) {
    if (!user.email || user.accountEnabled === false || user.accountEnabled === 0 || user.accountEnabled === "0" || user.accountEnabled === "false") continue;
    const reminders: Array<{ kind: string; prefix: string; subject: string; text: string }> = [];
    if (config.expiryReminder && user.expiresAt) {
      const daysLeft = Math.ceil((new Date(user.expiresAt).getTime() - now) / 86_400_000);
      if (daysLeft >= 0 && daysLeft <= 3) reminders.push({
        kind: "expiry", prefix: `emailReminder:expiry:${daysLeft}`,
        subject: "ForwardX 套餐到期提醒",
        text: `你的 ForwardX 套餐将在 ${daysLeft} 天后到期，请及时续费或联系管理员。`,
      });
    }
    if (config.trafficReminder && Number(user.trafficLimit || 0) > 0) {
      const leftPercent = Math.max(0, Math.round(((Number(user.trafficLimit) - Number(user.trafficUsed || 0)) / Number(user.trafficLimit)) * 100));
      if (leftPercent <= config.trafficReminderThreshold) reminders.push({
        kind: "traffic", prefix: "emailReminder:traffic",
        subject: "ForwardX 流量余量提醒",
        text: `你的 ForwardX 流量剩余约 ${leftPercent}%，请及时续费或联系管理员。`,
      });
    }
    for (const reminder of reminders) {
      try {
        const key = `${reminder.prefix}:${user.id}:${day}`;
        if (await dependencies.getSetting(key)) continue;
        const result = await dependencies.sendMail({ to: user.email, subject: reminder.subject, text: reminder.text });
        // Disabled mail is not a successful delivery; allow a later retry.
        if (!result.skipped) await dependencies.setSetting(key, "sent");
      } catch (error) {
        // Isolate both recipient failures and each reminder type. A rejected
        // expiry email must not prevent traffic reminders or other recipients.
        dependencies.onError(user.id, reminder.kind, error);
      }
    }
  }
}
