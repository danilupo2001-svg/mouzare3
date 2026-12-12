/* مزارع — خادم صغير بلا حسابات.
   كل جهاز يولّد مُعرّفًا خاصًّا به ويبعثه في ترويسة x-device،
   وبه وحده يقدر يحذف ما نشره هو. لا كلمات سرّ ولا تسجيل.

   قاعدة البيانات: Postgres (Neon مثلًا) عبر DATABASE_URL.
   الصور تُحفظ في جدول مستقلّ (bytea) لا داخل صفّ الإعلان،
   فلا تثقل الاستعلامات ولا تحتاج قرصًا دائمًا. */
const express = require("express");
const { Pool } = require("pg");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const ADMIN_PAGE = fs.readFileSync(path.join(__dirname, "admin.html"), "utf8");

const PORT = process.env.PORT || 8080;
const DB_URL = process.env.DATABASE_URL;
if (!DB_URL) {
  console.error("ينقص المتغيّر DATABASE_URL — ضع فيه عنوان قاعدة Postgres.");
  process.exit(1);
}
const pool = new Pool({
  connectionString: DB_URL,
  ssl: /localhost|127\.0\.0\.1/.test(DB_URL) ? false : { rejectUnauthorized: false },
  max: 5
});
const q = (text, params) => pool.query(text, params);

/* مفتاح الإشراف: ضعه في متغيّرات البيئة. بدونه لا يعمل أي طريق إداري. */
const ADMIN = process.env.ADMIN_TOKEN || "";
/* بعد هذا العدد من البلاغات يُخفى الإعلان تلقائيًّا ريثما تراجعه */
const REPORT_LIMIT = parseInt(process.env.REPORT_LIMIT || "3", 10);

async function initDb() {
  await q(`
    CREATE TABLE IF NOT EXISTS ads (
      id TEXT PRIMARY KEY, device TEXT NOT NULL, kind TEXT, cat TEXT, breed TEXT,
      w REAL, age TEXT, price REAL, reg INTEGER, name TEXT, phone TEXT, note TEXT,
      img TEXT, vid TEXT, d TEXT, sold INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0,
      created BIGINT
    );
    CREATE INDEX IF NOT EXISTS ads_reg ON ads(reg, created DESC);

    CREATE TABLE IF NOT EXISTS prices (
      id TEXT PRIMARY KEY, device TEXT NOT NULL, d TEXT, reg INTEGER, cat TEXT,
      p REAL, head REAL, w REAL, src TEXT, created BIGINT
    );
    CREATE INDEX IF NOT EXISTS prices_reg ON prices(reg, d DESC);

    CREATE TABLE IF NOT EXISTS services (
      id TEXT PRIMARY KEY, device TEXT NOT NULL, ty TEXT, reg INTEGER,
      name TEXT, phone TEXT, note TEXT, created BIGINT
    );

    CREATE TABLE IF NOT EXISTS reports (
      ad TEXT NOT NULL, device TEXT NOT NULL, why TEXT, created BIGINT,
      PRIMARY KEY (ad, device)
    );

    CREATE TABLE IF NOT EXISTS blobs (
      id TEXT PRIMARY KEY, mime TEXT NOT NULL, bytes BYTEA NOT NULL,
      device TEXT, created BIGINT
    );

    CREATE TABLE IF NOT EXISTS devices (
      device TEXT PRIMARY KEY, first BIGINT, last BIGINT,
      role TEXT DEFAULT '', n INTEGER DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS devices_last ON devices(last DESC);
    CREATE INDEX IF NOT EXISTS devices_first ON devices(first DESC);
  `);
  /* صور متعدّدة لكل إعلان — تُخزَّن كمصفوفة JSON من المسارات */
  await q("ALTER TABLE ads ADD COLUMN IF NOT EXISTS imgs TEXT");
  console.log("قاعدة البيانات جاهزة");
}

const app = express();
app.use(express.json({ limit: "6mb" }));
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Headers", "content-type,x-device,x-admin");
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
  if (hits.size > 5000) hits.clear();
  if (e.n > 120) return res.status(429).json({ error: "طلبات كثيرة، أعد المحاولة بعد دقيقة" });
  next();
});

const dev = (req) => (req.get("x-device") || "").slice(0, 64);
const need = (req, res) => {
  const d = dev(req);
  if (!d) { res.status(400).json({ error: "x-device مفقود" }); return null; }
  return d;
};
const isAdmin = (req) => ADMIN !== "" && req.get("x-admin") === ADMIN;

/* ---- عدّاد المستعملين ----
   نسجّل فقط المُعرّف المجهول للجهاز + أوّل وآخر استعمال + عدد الفتحات.
   لا اسم ولا هاتف ولا موقع. */
function touch(req) {
  const d = dev(req);
  if (!d) return;
  const t = Date.now();
  const role = (req.query && req.query.role ? String(req.query.role) : "").slice(0, 16);
  q(`INSERT INTO devices (device, first, last, role, n) VALUES ($1,$2,$2,$3,1)
     ON CONFLICT (device) DO UPDATE SET last = $2, n = devices.n + 1,
       role = CASE WHEN $3 <> '' THEN $3 ELSE devices.role END`,
    [d, t, role]
  ).catch((e) => console.error("touch:", e.message));
}
const S = (v, n = 400) => (v == null ? "" : String(v)).slice(0, n);
const N = (v) => { const x = parseFloat(v); return Number.isFinite(x) ? x : 0; };
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
  console.error(e);
  if (!res.headersSent) res.status(500).json({ error: "خطأ في الخادم" });
});

/* ---- الصور ---- */
async function storeImage(dataUrl, device) {
  const v = String(dataUrl || "");
  if (!v.startsWith("data:image/")) return v.slice(0, 300);
  const comma = v.indexOf(",");
  if (comma < 0) return "";
  const mime = v.slice(5, v.indexOf(";")) || "image/jpeg";
  const buf = Buffer.from(v.slice(comma + 1), "base64");
  if (buf.length > 4 * 1024 * 1024) throw new Error("الصورة أكبر من 4 ميغا");
  const id = crypto.randomBytes(12).toString("hex");
  await q("INSERT INTO blobs (id,mime,bytes,device,created) VALUES ($1,$2,$3,$4,$5)",
    [id, mime, buf, device, Date.now()]);
  return "/uploads/" + id;
}
async function dropImage(p) {
  if (!p || !p.startsWith("/uploads/")) return;
  await q("DELETE FROM blobs WHERE id = $1", [p.slice(9)]);
}

app.get("/uploads/:id", wrap(async (req, res) => {
  const r = await q("SELECT mime, bytes FROM blobs WHERE id = $1", [req.params.id.slice(0, 64)]);
  if (!r.rows.length) return res.sendStatus(404);
  res.set("Content-Type", r.rows[0].mime);
  res.set("Cache-Control", "public, max-age=2592000, immutable");
  res.send(r.rows[0].bytes);
}));

app.get("/api/health", wrap(async (_req, res) => {
  await q("SELECT 1");
  res.json({ ok: true, time: Date.now() });
}));

/* ---- الإعلانات ---- */
app.get("/api/ads", wrap(async (req, res) => {
  touch(req);
  const { reg, cat } = req.query;
  const a = [];
  let w = "sold = 0 AND COALESCE(hidden,0) = 0";
  if (reg !== undefined && reg !== "" && reg !== "all") { a.push(parseInt(reg) || 0); w += ` AND reg = $${a.length}`; }
  if (cat && cat !== "all") { a.push(String(cat)); w += ` AND cat = $${a.length}`; }
  const r = await q(`SELECT * FROM ads WHERE ${w} ORDER BY created DESC LIMIT 200`, a);
  res.json(r.rows);
}));

app.post("/api/ads", wrap(async (req, res) => {
  const d = need(req, res); if (!d) return;
  const b = req.body || {};
  if (!S(b.phone)) return res.status(400).json({ error: "الهاتف إجباري" });
  const id = S(b.id, 64) || "ad" + Date.now() + crypto.randomBytes(3).toString("hex");

  let img, imgsArr = [];
  try {
    const raw = Array.isArray(b.imgs) ? b.imgs.slice(0, 12) : (b.img ? [b.img] : []);
    for (const one of raw) {
      const p = await storeImage(one, d);
      if (p) imgsArr.push(p);
    }
    img = imgsArr[0] || (await storeImage(b.img, d));
  } catch (e) { return res.status(413).json({ error: e.message }); }
  const imgsJson = imgsArr.length ? JSON.stringify(imgsArr) : null;

  const old = await q("SELECT img FROM ads WHERE id = $1 AND device = $2", [id, d]);
  if (old.rows.length && old.rows[0].img && old.rows[0].img !== img) await dropImage(old.rows[0].img);

  await q(`INSERT INTO ads
      (id,device,kind,cat,breed,w,age,price,reg,name,phone,note,img,imgs,vid,d,sold,hidden,created)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$18,$14,$15,$16,0,$17)
    ON CONFLICT (id) DO UPDATE SET
      kind=EXCLUDED.kind, cat=EXCLUDED.cat, breed=EXCLUDED.breed, w=EXCLUDED.w,
      age=EXCLUDED.age, price=EXCLUDED.price, reg=EXCLUDED.reg, name=EXCLUDED.name,
      phone=EXCLUDED.phone, note=EXCLUDED.note, img=EXCLUDED.img, imgs=EXCLUDED.imgs, vid=EXCLUDED.vid,
      d=EXCLUDED.d, sold=EXCLUDED.sold
    WHERE ads.device = EXCLUDED.device`,
    [id, d, S(b.kind, 10), S(b.cat, 10), S(b.breed, 80), N(b.w), S(b.age, 40), N(b.price),
     parseInt(b.reg) || 0, S(b.name, 80), S(b.phone, 30), S(b.note, 500), img,
     S(b.vid, 300), S(b.d, 12), b.sold ? 1 : 0, Date.now(), imgsJson]);
  res.json({ ok: true, id });
}));

app.delete("/api/ads/:id", wrap(async (req, res) => {
  const admin = isAdmin(req);
  const d = admin ? null : need(req, res);
  if (!admin && !d) return;
  const sel = admin
    ? await q("SELECT img FROM ads WHERE id = $1", [req.params.id])
    : await q("SELECT img FROM ads WHERE id = $1 AND device = $2", [req.params.id, d]);
  if (!sel.rows.length) return res.json({ ok: false });
  await dropImage(sel.rows[0].img);
  await q("DELETE FROM ads WHERE id = $1", [req.params.id]);
  await q("DELETE FROM reports WHERE ad = $1", [req.params.id]);
  res.json({ ok: true });
}));

/* ---- التبليغ عن إعلان ---- */
app.post("/api/report", wrap(async (req, res) => {
  const d = need(req, res); if (!d) return;
  const ad = S(req.body && req.body.ad, 64);
  if (!ad) return res.status(400).json({ error: "الإعلان مفقود" });
  await q(`INSERT INTO reports (ad,device,why,created) VALUES ($1,$2,$3,$4)
           ON CONFLICT (ad,device) DO NOTHING`,
    [ad, d, S(req.body.why, 200), Date.now()]);
  const r = await q("SELECT COUNT(*)::int AS c FROM reports WHERE ad = $1", [ad]);
  const n = r.rows[0].c;
  if (n >= REPORT_LIMIT) await q("UPDATE ads SET hidden = 1 WHERE id = $1", [ad]);
  res.json({ ok: true, n, hidden: n >= REPORT_LIMIT });
}));

/* ---- الإشراف: يحتاج ترويسة x-admin ---- */
app.get("/api/reports", wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "ممنوع" });
  const r = await q(`SELECT r.ad, COUNT(*)::int AS n, MAX(r.created) AS last,
      a.breed, a.phone, a.reg, a.price, COALESCE(a.hidden,0) AS hidden
    FROM reports r LEFT JOIN ads a ON a.id = r.ad
    GROUP BY r.ad, a.breed, a.phone, a.reg, a.price, a.hidden
    ORDER BY n DESC, last DESC LIMIT 200`);
  res.json(r.rows);
}));

app.post("/api/ads/:id/restore", wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "ممنوع" });
  await q("UPDATE ads SET hidden = 0 WHERE id = $1", [req.params.id]);
  await q("DELETE FROM reports WHERE ad = $1", [req.params.id]);
  res.json({ ok: true });
}));

/* ---- الأسعار ---- */
app.get("/api/prices", wrap(async (req, res) => {
  const { reg } = req.query;
  const a = [];
  let w = "";
  if (reg !== undefined && reg !== "" && reg !== "all") { a.push(parseInt(reg) || 0); w = "WHERE reg = $1"; }
  const r = await q(`SELECT * FROM prices ${w} ORDER BY d DESC LIMIT 500`, a);
  res.json(r.rows);
}));

app.post("/api/prices", wrap(async (req, res) => {
  const d = need(req, res); if (!d) return;
  const list = (Array.isArray(req.body) ? req.body : [req.body]).slice(0, 200);
  let n = 0;
  for (const b of list) {
    if (!(N(b.p) > 0)) continue;
    await q(`INSERT INTO prices (id,device,d,reg,cat,p,head,w,src,created)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (id) DO NOTHING`,
      [S(b.id, 64) || "px" + Date.now() + n, d, S(b.d, 12), parseInt(b.reg) || 0,
       S(b.cat, 10), N(b.p), N(b.head), N(b.w), S(b.src, 10), Date.now()]);
    n++;
  }
  res.json({ ok: true, n });
}));

/* ---- دليل الخدمات ---- */
app.get("/api/services", wrap(async (req, res) => {
  const { reg } = req.query;
  const a = [];
  let w = "";
  if (reg !== undefined && reg !== "" && reg !== "all") { a.push(parseInt(reg) || 0); w = "WHERE reg = $1"; }
  const r = await q(`SELECT * FROM services ${w} ORDER BY created DESC LIMIT 300`, a);
  res.json(r.rows);
}));

app.post("/api/services", wrap(async (req, res) => {
  const d = need(req, res); if (!d) return;
  const b = req.body || {};
  if (!S(b.name) || !S(b.phone)) return res.status(400).json({ error: "الاسم والهاتف إجباريان" });
  const id = S(b.id, 64) || "sv" + Date.now();
  await q(`INSERT INTO services (id,device,ty,reg,name,phone,note,created)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
    ON CONFLICT (id) DO UPDATE SET ty=EXCLUDED.ty, reg=EXCLUDED.reg, name=EXCLUDED.name,
      phone=EXCLUDED.phone, note=EXCLUDED.note
    WHERE services.device = EXCLUDED.device`,
    [id, d, S(b.ty, 20), parseInt(b.reg) || 0, S(b.name, 80), S(b.phone, 30), S(b.note, 400), Date.now()]);
  res.json({ ok: true, id });
}));

/* ---- حقّ الحذف: يمسح كل ما نشره هذا الجهاز ---- */
app.delete("/api/device", wrap(async (req, res) => {
  const d = need(req, res); if (!d) return;
  const imgs = await q("SELECT img, imgs FROM ads WHERE device = $1", [d]);
  for (const row of imgs.rows) {
    await dropImage(row.img);
    try { (JSON.parse(row.imgs || "[]") || []).forEach(function(p){ dropImage(p); }); } catch (e) {}
  }
  const a = (await q("DELETE FROM ads WHERE device = $1", [d])).rowCount;
  const p = (await q("DELETE FROM prices WHERE device = $1", [d])).rowCount;
  const s = (await q("DELETE FROM services WHERE device = $1", [d])).rowCount;
  await q("DELETE FROM blobs WHERE device = $1", [d]);
  await q("DELETE FROM devices WHERE device = $1", [d]);
  res.json({ ok: true, ads: a, prices: p, services: s });
}));

app.get("/admin", (_req, res) => {
  res.set("Content-Type", "text/html; charset=utf-8").send(ADMIN_PAGE);
});

/* ---- الإحصائيات (للمالك فقط) ---- */
app.get("/api/stats", wrap(async (req, res) => {
  if (!isAdmin(req)) return res.status(403).json({ error: "مفتاح الإشراف غير صحيح" });
  const DAY = 86400000, t = Date.now();
  const one = async (sql, p) => (await q(sql, p)).rows[0].c;
  const days = (await q(
    `SELECT to_char(to_timestamp(first/1000.0), 'YYYY-MM-DD') AS d, COUNT(*)::int AS c
       FROM devices WHERE first > $1 GROUP BY 1 ORDER BY 1`, [t - 30 * DAY])).rows;
  res.json({
    users:      await one("SELECT COUNT(*)::int c FROM devices"),
    active1:    await one("SELECT COUNT(*)::int c FROM devices WHERE last > $1", [t - DAY]),
    active7:    await one("SELECT COUNT(*)::int c FROM devices WHERE last > $1", [t - 7 * DAY]),
    active30:   await one("SELECT COUNT(*)::int c FROM devices WHERE last > $1", [t - 30 * DAY]),
    new1:       await one("SELECT COUNT(*)::int c FROM devices WHERE first > $1", [t - DAY]),
    new7:       await one("SELECT COUNT(*)::int c FROM devices WHERE first > $1", [t - 7 * DAY]),
    returning:  await one("SELECT COUNT(*)::int c FROM devices WHERE n > 1"),
    publishers: await one("SELECT COUNT(DISTINCT device)::int c FROM ads"),
    ads:        await one("SELECT COUNT(*)::int c FROM ads WHERE sold = 0 AND COALESCE(hidden,0) = 0"),
    prices:     await one("SELECT COUNT(*)::int c FROM prices"),
    days, time: t
  });
}));

initDb()
  .then(() => app.listen(PORT, () => console.log("مزارع — الخادم يعمل على المنفذ " + PORT)))
  .catch((e) => { console.error("تعذّر تجهيز قاعدة البيانات:", e.message); process.exit(1); });
