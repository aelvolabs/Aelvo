import type { EventBus } from "../runtime/events/bus.js";
import { newId } from "../shared/ids.js";
import type { Db } from "../storage/db.js";
import type { NotificationCategory, NotificationRecord } from "./contracts.js";

interface NotificationRow {
  id: string;
  category: NotificationCategory;
  objective_id: string | null;
  dedup_key: string | null;
  title: string;
  body: string;
  urgency: "low" | "normal" | "high" | "critical";
  delivered: number;
  acknowledged: number;
  created_at: string;
}

function toNotification(r: NotificationRow): NotificationRecord {
  return {
    id: r.id,
    category: r.category,
    objectiveId: r.objective_id,
    dedupKey: r.dedup_key,
    title: r.title,
    body: r.body,
    urgency: r.urgency,
    delivered: r.delivered === 1,
    acknowledged: r.acknowledged === 1,
    createdAt: r.created_at,
  };
}

export interface QuietHoursConfig {
  readonly startHour: number;
  readonly endHour: number;
}

export class NotificationService {
  private quietHours: QuietHoursConfig | undefined;

  constructor(
    private readonly db: Db,
    private readonly events?: EventBus,
  ) {}

  setQuietHours(config: QuietHoursConfig | undefined): void {
    this.quietHours = config;
  }

  private isQuietHour(now: Date): boolean {
    if (!this.quietHours) return false;
    const h = now.getHours();
    const { startHour, endHour } = this.quietHours;
    if (startHour <= endHour) {
      return h >= startHour && h < endHour;
    }
    return h >= startHour || h < endHour;
  }

  notify(input: {
    readonly category: NotificationCategory;
    readonly objectiveId?: string;
    readonly dedupKey?: string;
    readonly title: string;
    readonly body: string;
    readonly urgency?: "low" | "normal" | "high" | "critical";
    readonly now?: Date;
  }): NotificationRecord {
    const now = input.now ?? new Date();
    const urgency = input.urgency ?? "normal";

    if (input.dedupKey) {
      const existing = this.db.get<NotificationRow>(
        `SELECT * FROM notifications WHERE dedup_key = ?`,
        [input.dedupKey],
      );
      if (existing) return toNotification(existing);
    }

    const quiet = this.isQuietHour(now) && (urgency === "low" || urgency === "normal");
    const delivered = quiet ? 0 : 1;
    const id = newId("ntf");
    const createdAt = now.toISOString();

    this.db.run(
      `INSERT INTO notifications (
         id, category, objective_id, dedup_key, title, body, urgency, delivered, acknowledged, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
      [
        id,
        input.category,
        input.objectiveId ?? null,
        input.dedupKey ?? null,
        input.title,
        input.body,
        urgency,
        delivered,
        createdAt,
      ],
    );

    const record = toNotification(
      this.db.get<NotificationRow>(`SELECT * FROM notifications WHERE id = ?`, [id])!,
    );

    if (delivered === 1 && this.events) {
      this.events.publish({
        type: "system.notice",
        level: urgency === "high" || urgency === "critical" ? "warn" : "info",
        message: `[${input.category}] ${input.title}: ${input.body}`,
      });
    }

    return record;
  }

  listUnread(limit = 50): NotificationRecord[] {
    return this.db
      .all<NotificationRow>(
        `SELECT * FROM notifications WHERE acknowledged = 0 ORDER BY created_at DESC LIMIT ?`,
        [limit],
      )
      .map(toNotification);
  }

  acknowledge(id: string): boolean {
    const res = this.db.run(`UPDATE notifications SET acknowledged = 1 WHERE id = ?`, [id]);
    return res.changes > 0;
  }

  acknowledgeAll(): number {
    const res = this.db.run(`UPDATE notifications SET acknowledged = 1 WHERE acknowledged = 0`);
    return res.changes;
  }
}
