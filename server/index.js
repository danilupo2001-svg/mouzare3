/* مزارع — خادم صغير بلا حسابات.
   كل جهاز يولّد مُعرّفًا خاصًّا به ويبعثه في ترويسة x-device،
   وبه وحده يقدر يحذف ما نشره هو. لا كلمات سرّ ولا تسجيل. */
const express = require("express");
const Database = require("better-sqlite3");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

const PORT = process.env.PORT || 8080;
const DB_FILE = process.env.DB_FILE || path.join(__dirname, "mazare3.db");
/* الصور تُحفظ ملفّات على القرص، لا داخل قاعدة البيانات */
const UP_DIR = process.env.UPLOAD_DIR || path.join(path.dirname(DB_FILE), "uploads");
fs.mkdirSync(UP_DIR, { recursive: true });
/* مفتاح الإشراف: ضعه في متغيّرات البيئة. بدونه لا يعمل الحذف الإداري. */
const ADMIN = process.env.ADMIN_TOKEN || "";
/* بعد هذا العدد من البلاغات يُخفى الإعلان تلقائيًّا ريثما تراجعه */
const REPORT_LIMIT = parseInt(process.env.REPORT_LIMIT || "3", 10);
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
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ad TEXT NOT NULL, device TEXT NOT NULL,
  why TEXT, created INTEGER, UNIQUE(ad, device)
);
CREATE TABLE IF NOT EXISTS services (
  id TEXT PRIMARY KEY, device TEXT NOT NULL, ty TEXT, reg INTEGER,
  name TEXT, phone TEXT, note TEXT, created INTEGER
);
`);

try { db.exec("ALTER TABLE ads ADD COLUMN hidden INTEGER DEFAULT 0"); } catch (e) { /* موجود */ }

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

app.use("/uploads", express.static(UP_DIR, { maxAge: "30d", immutable: true }));

const isAdmin = (req) => ADMIN !== "" && req.get("x-admin") === ADMIN;

/** يحوّل صورة base64 إلى ملفّ على القرص ويعيد مسارها، وإلا يُرجع ما أُرسل كما هو. */
function storeImage(dataUrl) {
  const v = String(dataUrl || "");
  if (!v.startsWith("data:image/")) return v.slice(0, 300);
  const comma = v.indexOf(",");
  if (comma < 0) return "";
  const ext = /^data:image\/(png|webp)/.test(v) ? RegExp.$1 : "jpg";
  const buf = Buffer.from(v.slice(comma + 1), "base64");
  if (buf.length > 4 * 1024 * 1024) throw new Error("الصورة أكبر من 4 ميغا");
  const name = crypto.randomBytes(12).toString("hex") + "." + ext;
  fs.writeFileSync(path.join(UP_DIR, name), buf);
  return "/uploads/" + name;
}
function dropImage(p) {
  if (!p || !p.startsWith("/uploads/")) return;
  try { fs.unlinkSync(path.join(UP_DIR, path.basename(p))); } catch (e) { /* ذهبت */ }
}

app.get("/api/health", (_req, res) => res.json({ ok: true, time: Date.now() }));

/* ---- الإعلانات ---- */
app.get("/api/ads", (req, res) => {
  const reg = req.query.reg, cat = req.query.cat;
  let q = "SELECT * FROM ads WHERE sold = 0 AND IFNULL(hidden,0) = 0", a = [];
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
  let imgPath;
  try { imgPath = storeImage(b.img); }
  catch (e) { return res.status(413).json({ error: e.message }); }
  const old = db.prepare("SELECT img FROM ads WHERE id = ? AND device = ?").get(id, d);
  if (old && old.img && old.img !== imgPath) dropImage(old.img);
  db.prepare(`INSERT OR REPLACE INTO ads
    (id,device,kind,cat,breed,w,age,price,reg,name,phone,note,img,vid,d,sold,created)
    VALUES (@id,@device,@kind,@cat,@breed,@w,@age,@price,@reg,@name,@phone,@note,@img,@vid,@d,@sold,@created)`)
    .run({
      id, device: d, kind: S(b.kind, 10), cat: S(b.cat, 10), breed: S(b.breed, 80),
      w: N(b.w), age: S(b.age, 40), price: N(b.price), reg: parseInt(b.reg) || 0,
      name: S(b.name, 80), phone: S(b.phone, 30), note: S(b.note, 500),
      img: imgPath, vid: S(b.vid, 300), d: S(b.d, 12),
      sold: b.sold ? 1 : 0, created: Date.now()
    });
  res.json({ ok: true, id });
});
app.delete("/api/ads/:id", (req, res) => {
  const admin = isAdmin(req);
  const d = admin ? null : need(req, res);
  if (!admin && !d) return;
  const row = db.prepare("SELECT img FROM ads WHERE id = ?" + (admin ? "" : " AND device = ?"))
    .get(...(admin ? [req.params.id] : [req.params.id, d]));
  if (!row) return res.json({ ok: false });
  dropImage(row.img);
  db.prepare("DELETE FROM ads WHERE id = ?").run(req.params.id);
  db.prepare("DELETE FROM reports WHERE ad = ?").run(req.params.id);
  res.json({ ok: true });
});

/* ---- التبليغ عن إعلان ---- */
app.post("/api/report", (req, res) => {
  const d = need(req, res); if (!d) return;
  const ad = S(req.body && req.body.ad, 64);
  if (!ad) return res.status(400).json({ error: "الإعلان مفقود" });
  db.prepare("INSERT OR IGNORE INTO reports (ad,device,why,created) VALUES (?,?,?,?)")
    .run(ad, d, S(req.body.why, 200), Date.now());
  const n = db.prepare("SELECT COUNT(*) c FROM reports WHERE ad = ?").get(ad).c;
  if (n >= REPORT_LIMIT) db.prepare("UPDATE ads SET hidden = 1 WHERE id = ?").run(ad);
  res.json({ ok: true, n, hidden: n >= REPORT_LIMIT });
});

/* ---- الإشراف: يحتاج ترويسة x-admin ---- */
app.get("/api/reports", (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "ممنوع" });
  res.json(db.prepare(`SELECT r.ad, COUNT(*) n, MAX(r.created) last,
      a.breed, a.phone, a.reg, a.price, IFNULL(a.hidden,0) hidden
    FROM reports r LEFT JOIN ads a ON a.id = r.ad
    GROUP BY r.ad ORDER BY n DESC, last DESC LIMIT 200`).all());
});
app.post("/api/ads/:id/restore", (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "ممنوع" });
  db.prepare("UPDATE ads SET hidden = 0 WHERE id = ?").run(req.params.id);
  db.prepare("DELETE FROM reports WHERE ad = ?").run(req.params.id);
  res.json({ ok: true });
});

/* ---- حقّ الحذف: يمسح كل ما نشره هذا الجهاز ---- */
app.delete("/api/device", (req, res) => {
  const d = need(req, res); if (!d) return;
  const imgs = db.prepare("SELECT img FROM ads WHERE device = ?").all(d);
  imgs.forEach((r) => dropImage(r.img));
  const a = db.prepare("DELETE FROM ads WHERE device = ?").run(d).changes;
  const p = db.prepare("DELETE FROM prices WHERE device = ?").run(d).changes;
  const s2 = db.prepare("DELETE FROM services WHERE device = ?").run(d).changes;
  res.json({ ok: true, ads: a, prices: p, services: s2 });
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
