// Attachment files the engine hasn't saved yet: a big video (fetched right after its message is
// stored), one whose download failed, or imported history (stays in iCloud until someone opens it).
const TIMEOUT_MS = 300_000; // fetch() gives up on a silent response after 5 minutes anyway

export class Files {
  constructor({ db, engine }) {
    this.engine = engine;
    this.byGuid = db.prepare("SELECT * FROM attachment WHERE guid = ?");
    this.saved = db.prepare("UPDATE attachment SET path = ?, total_bytes = ? WHERE guid = ?");
    this.queue = Promise.resolve(); // prefetches run one at a time: people send videos by the dozen
    this.running = new Map(); // guid -> promise, so a download joins the prefetch instead of starting another
  }

  /** The attachment's row, its file fetched first when it's missing. Undefined for an unknown guid. */
  async ready(guid) {
    const a = this.byGuid.get(guid);
    if (!a || a.path || !(a.mmcs || a.ck_record)) return a;
    if (!this.running.has(guid)) this.running.set(guid, this.fetch(a).finally(() => this.running.delete(guid)));
    await this.running.get(guid);
    return this.byGuid.get(guid);
  }

  async fetch(a) {
    const [route, ref] = a.mmcs ? ["/attachment/fetch", { mmcs: JSON.parse(a.mmcs) }] : ["/icloud/attachment", { record: a.ck_record }];
    const got = await this.engine.call("POST", route, { ...ref, guid: a.guid, name: a.transfer_name }, TIMEOUT_MS);
    this.saved.run(got.path, got.size || a.total_bytes, a.guid);
  }

  prefetch(guid) {
    this.queue = this.queue.then(() => this.ready(guid))
      .catch((e) => console.log(`[files] fetching an attachment failed, retried when it's opened: ${e.message}`));
  }
}
