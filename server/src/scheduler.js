// Scheduled messages, in the BlueBubbles Server's shape (GET/POST
// /message/schedule, PUT/DELETE /message/schedule/:id). The server sends them
// itself when they fall due; it is always on, so Apple's own "Send Later" is
// not needed.
const TICK_MS = 15_000;
const UNIT_MS = { minute: 60_000, hourly: 3_600_000, hour: 3_600_000, daily: 86_400_000, day: 86_400_000,
  weekly: 604_800_000, week: 604_800_000 };

export class Scheduler {
  constructor({ db, model, sendText, log = console }) {
    this.db = db;
    this.model = model;
    this.sendText = sendText;
    this.log = log;
  }

  json(row) {
    return {
      id: row.id,
      type: row.type,
      payload: JSON.parse(row.payload),
      scheduledFor: row.scheduled_for,
      schedule: JSON.parse(row.schedule),
      status: row.status,
      error: row.error,
      sentAt: row.sent_at,
      created: row.created,
    };
  }

  validate(b) {
    if (b.type !== "send-message") throw new Error("type must be send-message");
    if (!b.payload?.chatGuid || typeof b.payload.message !== "string") throw new Error("payload needs chatGuid and message");
    if (!this.model.q.chatByGuid.get(b.payload.chatGuid)) throw new Error("Chat does not exist!");
    const at = Number(b.scheduledFor);
    if (!Number.isFinite(at)) throw new Error("scheduledFor must be a timestamp in ms");
    const schedule = b.schedule ?? { type: "once" };
    if (schedule.type === "recurring") {
      if (!UNIT_MS[schedule.intervalType] && schedule.intervalType !== "monthly" && schedule.intervalType !== "yearly") {
        throw new Error("schedule.intervalType must be hourly, daily, weekly, monthly or yearly");
      }
      if (!(Number(schedule.interval) >= 1)) throw new Error("schedule.interval must be at least 1");
    } else if (schedule.type !== "once") {
      throw new Error("schedule.type must be once or recurring");
    }
    return { payload: { chatGuid: b.payload.chatGuid, message: b.payload.message, method: b.payload.method ?? "private-api" }, at, schedule };
  }

  list() {
    return this.db.prepare("SELECT * FROM scheduled_message ORDER BY scheduled_for").all().map((r) => this.json(r));
  }

  create(b) {
    const { payload, at, schedule } = this.validate(b);
    const info = this.db.prepare(`INSERT INTO scheduled_message (type, payload, scheduled_for, schedule, created)
      VALUES (?, ?, ?, ?, ?)`).run(b.type, JSON.stringify(payload), at, JSON.stringify(schedule), Date.now());
    return this.json(this.db.prepare("SELECT * FROM scheduled_message WHERE id = ?").get(info.lastInsertRowid));
  }

  update(id, b) {
    const row = this.db.prepare("SELECT * FROM scheduled_message WHERE id = ?").get(id);
    if (!row) throw Object.assign(new Error("Scheduled message does not exist!"), { status: 404 });
    const { payload, at, schedule } = this.validate(b);
    this.db.prepare(`UPDATE scheduled_message SET type = ?, payload = ?, scheduled_for = ?, schedule = ?, status = 'pending', error = NULL
      WHERE id = ?`).run(b.type, JSON.stringify(payload), at, JSON.stringify(schedule), id);
    return this.json(this.db.prepare("SELECT * FROM scheduled_message WHERE id = ?").get(id));
  }

  remove(id) {
    this.db.prepare("DELETE FROM scheduled_message WHERE id = ?").run(id);
  }

  next(at, schedule) {
    const n = Number(schedule.interval);
    if (schedule.intervalType === "monthly" || schedule.intervalType === "yearly") {
      const d = new Date(at);
      if (schedule.intervalType === "monthly") d.setMonth(d.getMonth() + n); else d.setFullYear(d.getFullYear() + n);
      return d.getTime();
    }
    return at + n * UNIT_MS[schedule.intervalType];
  }

  async tick() {
    const due = this.db.prepare("SELECT * FROM scheduled_message WHERE status = 'pending' AND scheduled_for <= ?").all(Date.now());
    for (const row of due) {
      const claimed = this.db.prepare("UPDATE scheduled_message SET status = 'in-progress' WHERE id = ? AND status = 'pending'").run(row.id);
      if (!claimed.changes) continue;
      const payload = JSON.parse(row.payload);
      const schedule = JSON.parse(row.schedule);
      try {
        const chat = this.model.q.chatByGuid.get(payload.chatGuid);
        if (!chat) throw new Error("Chat does not exist!");
        await this.sendText({ chat, text: payload.message });
        if (schedule.type === "recurring") {
          let nextAt = this.next(row.scheduled_for, schedule);
          while (nextAt <= Date.now()) nextAt = this.next(nextAt, schedule); // skip missed runs, don't burst them
          this.db.prepare("UPDATE scheduled_message SET status = 'pending', scheduled_for = ?, sent_at = ?, error = NULL WHERE id = ?")
            .run(nextAt, Date.now(), row.id);
        } else {
          this.db.prepare("UPDATE scheduled_message SET status = 'complete', sent_at = ?, error = NULL WHERE id = ?").run(Date.now(), row.id);
        }
      } catch (e) {
        this.log.error(`[scheduler] #${row.id} failed: ${e.message}`);
        this.db.prepare("UPDATE scheduled_message SET status = 'error', error = ? WHERE id = ?").run(e.message, row.id);
      }
    }
  }

  start() {
    // A row left in-progress by a crash is retried rather than lost.
    this.db.prepare("UPDATE scheduled_message SET status = 'pending' WHERE status = 'in-progress'").run();
    this.timer = setInterval(() => this.tick().catch((e) => this.log.error(`[scheduler] ${e.message}`)), TICK_MS);
  }
}
