/* مزارع — خادم صغير بلا حسابات.
   كل جهاز يولّد مُعرّفًا خاصًّا به ويبعثه في ترويسة x-device،
   وبه وحده يقدر يحذف ما نشره هو. لا كلمات سرّ ولا تسجيل. */
const express = require("express");
const Database = require("better-sqlite3");
const path = require("path");

const PORT = process.env.PORT || 8080;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, "mazare3.db");
const db = new Database(DB_FILE);
db.pragma("journal_mode = WAL");

db.exec(`
CREATE TABLE IF NOT EXISTS ads (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, kind TEXT, cat TEXT, breed TEXT,
  w REAL, age TEXT, price REAL, reg INTEGER, name TEXT, phone TEXT, note TEXT,
  img TEXT, vid TEXT, d TEXT, sold INTEGER DEFAULT 0, created INTEGER
);
CREATE INDEX IF NOT EXISTS ads_reg ON ads(reg, created);
CREATE TABLE IF NOT EXISTS prices (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, d TEXT, reg INTEGER, cat TEXT,
  p REAL, head REAL, w REAL, src TEXT, created INTEGER
);
CREATE INDEX IF NOT EXISTS prices_reg ON prices(reg, d);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, ty TEXT, reg INTEGER,
  name TEXT, phone TEXT, note TEXT, created INTEGER
);
`);

const app = express();
app.use(express.json({ limit: "6mb" }));
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "content-type,x-device");
  res.set("Access-Control-Allow-Methods", "GET,POST,DELETE,OPTIONS");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});

/* حدّ بسيط للطلبات: 120 طلبًا في الدقيقة لكل جهاز */
const hits = new Map();
app.use((req, res, next) => {
  const k = req.get("x-device") || req.ip;
  const now = Date.now();
  const e = hits.get(k) || { n: 0, t: now };
  if (now - e.t > 60000) { e.n = 0; e.t = now; }
  e.n++; hits.set(k, e);
  if (e.n > 120) return res.status(429).json({ error: "طلبات كثيرة، أعد المحاولة بعد دقيقة" });
  next();
});

const dev = (req) => (req.get("x-device") || "").slice(0, 64);
const need = (req, res) => { const d = dev(req); if (!d) { res.status(400).json({ error: "x-device مفقود" }); return null; } return d; };
const S = (v, n = 400) => (v == null ? "" : String(v)).slice(0, n);
const N = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };

app.get("/api/health", (_req, res) => res.json({ ok: true, time: Date.now() }));

/* ---- الإعلانات ---- */
app.get("/api/ads", (req, res) => {
  const reg = req.query.reg, cat = req.query.cat;
  let q = "SELECT * FROM ads WHERE sold = 0", a = [];
  if (reg !== undefined && reg !== "" && reg !== "all") { q += " AND reg = ?"; a.push(+reg); }
  if (cat && cat !== "all") { q += " AND cat = ?"; a.push(String(cat)); }
  q += " ORDER BY created DESC LIMIT 200";
  res.json(db.prepare(q).all(...a));
});
app.post("/api/ads", (req, res) => {
  const d = need(req, res); if (!d) return;
  const b = req.body || {};
  if (!S(b.phone)) return res.status(400).json({ error: "الهاتف إجباري" });
  const id = S(b.id, 64) || "ad" + Date.now() + Math.random().toString(36).slice(2, 7);
  db.prepare(`INSERT OR REPLACE INTO ads
    (id,device,kind,cat,breed,w,age,price,reg,name,phone,note,img,vid,d,sold,created)
    VALUES (@id,@device,@kind,@cat,@breed,@w,@age,@price,@reg,@name,@phone,@note,@img,@vid,@d,@sold,@created)`)
    .run({
      id, device: d, kind: S(b.kind, 10), cat: S(b.cat, 10), breed: S(b.breed, 80),
      w: N(b.w), age: S(b.age, 40), price: N(b.price), reg: parseInt(b.reg) || 0,
      name: S(b.name, 80), phone: S(b.phone, 30), note: S(b.note, 500),
      img: S(b.img, 600000), vid: S(b.vid, 300), d: S(b.d, 12),
      sold: b.sold ? 1 : 0, created: Date.now()
    });
  res.json({ ok: true, id });
});
app.delete("/api/ads/:id", (req, res) => {
  const d = need(req, res); if (!d) return;
  const r = db.prepare("DELETE FROM ads WHERE id = ? AND device = ?").run(req.params.id, d);
  res.json({ ok: r.changes > 0 });
});

/* ---- الأسعار ---- */
app.get("/api/prices", (req, res) => {
  const reg = req.query.reg;
  let q = "SELECT * FROM prices", a = [];
  if (reg !== undefined && reg !== "" && reg !== "all") { q += " WHERE reg = ?"; a.push(+reg); }
  q += " ORDER BY d DESC LIMIT 500";
  res.json(db.prepare(q).all(...a));
});
app.post("/api/prices", (req, res) => {
  const d = need(req, res); if (!d) return;
  const list = Array.isArray(req.body) ? req.body : [req.body];
  const st = db.prepare(`INSERT OR IGNORE INTO prices
    (id,device,d,reg,cat,p,head,w,src,created)
    VALUES (@id,@device,@d,@reg,@cat,@p,@head,@w,@src,@created)`);
  let n = 0;
  db.transaction(() => {
    for (const b of list.slice(0, 200)) {
      if (!(N(b.p) > 0)) continue;
      st.run({
        id: S(b.id, 64) || "px" + Date.now() + n, device: d, d: S(b.d, 12),
        reg: parseInt(b.reg) || 0, cat: S(b.cat, 10), p: N(b.p), head: N(b.head),
        w: N(b.w), src: S(b.src, 10), created: Date.now()
      });
      n++;
    }
  })();
  res.json({ ok: true, n });
});

/* ---- دليل الخدمات ---- */
app.get("/api/services", (req, res) => {
  const reg = req.query.reg;
  let q = "SELECT * FROM services", a = [];
  if (reg !== undefined && reg !== "" && reg !== "all") { q += " WHERE reg = ?"; a.push(+reg); }
  q += " ORDER BY created DESC LIMIT 300";
  res.json(db.prepare(q).all(...a));
});
app.post("/api/services", (req, res) => {
  const d = need(req, res); if (!d) return;
  const b = req.body || {};
  if (!S(b.name) || !S(b.phone)) return res.status(400).json({ error: "الاسم والهاتف إجباريان" });
  const id = S(b.id, 64) || "sv" + Date.now();
  db.prepare(`INSERT OR REPLACE INTO services (id,device,ty,reg,name,phone,note,created)
    VALUES (?,?,?,?,?,?,?,?)`)
    .run(id, d, S(b.ty, 20), parseInt(b.reg) || 0, S(b.name, 80), S(b.phone, 30), S(b.note, 400), Date.now());
  res.json({ ok: true, id });
});

app.listen(PORT, () => console.log("مزارع — الخادم يعمل على المنفذ " + PORT));
