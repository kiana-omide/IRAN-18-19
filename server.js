const express = require("express");
const session = require("express-session");
const PgSession = require("connect-pg-simple")(session);
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const helmet = require("helmet");
const rateLimit = require("express-rate-limit");
const multer = require("multer");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { Server } = require("socket.io");

const app = express();
const server = http.createServer(app);
const io = new Server(server, { maxHttpBufferSize: 1e6 });
const PORT = Number(process.env.PORT || 3000);
const isProd = process.env.NODE_ENV === "production";
const SESSION_SECRET = process.env.SESSION_SECRET;
const OWNER_USERNAME = String(process.env.OWNER_USERNAME || "").trim().toLowerCase();
const OWNER_PASSWORD = String(process.env.OWNER_PASSWORD || "");
const ADMIN_PERMISSIONS = new Set(["dashboard", "users", "invites", "messages", "audit"]);

if (!process.env.DATABASE_URL) throw new Error("DATABASE_URL is required.");
if (!SESSION_SECRET || SESSION_SECRET.length < 32) throw new Error("Set SESSION_SECRET to a random value of at least 32 characters.");
if (Boolean(OWNER_USERNAME) !== Boolean(OWNER_PASSWORD) || (OWNER_USERNAME && !/^[a-z0-9_]{3,24}$/.test(OWNER_USERNAME)) || (OWNER_PASSWORD && OWNER_PASSWORD.length < 14)) {
  throw new Error("Set both OWNER_USERNAME and OWNER_PASSWORD; use a 3-24 character username and password of at least 14 characters.");
}

app.set("trust proxy", 1);
app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "blob:"],
      mediaSrc: ["'self'", "blob:"],
      connectSrc: ["'self'", "ws:", "wss:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"]
    }
  },
  crossOriginEmbedderPolicy: false
}));
app.use(express.json({ limit: "100kb" }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSLMODE === "require" ? { rejectUnauthorized: false } : undefined,
  max: Number(process.env.PG_POOL_MAX || 10),
  idleTimeoutMillis: 30000
});

const sessionMiddleware = session({
  store: new PgSession({ pool, tableName: "user_sessions", createTableIfMissing: true }),
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  name: "iran1819.sid",
  cookie: {
    httpOnly: true,
    secure: isProd,
    sameSite: "lax",
    maxAge: 7 * 24 * 60 * 60 * 1000
  }
});
app.use(sessionMiddleware);

const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 25, standardHeaders: true, legacyHeaders: false });
const adminLimiter = rateLimit({ windowMs: 15 * 60 * 1000, limit: 12, standardHeaders: true, legacyHeaders: false });
const uploadLimitMb = Math.max(1, Math.min(50, Number(process.env.MAX_UPLOAD_MB || 25)));
const uploadDir = process.env.UPLOAD_DIR || path.join(__dirname, "data", "uploads");
fs.mkdirSync(uploadDir, { recursive: true });

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  filename: (_req, file, cb) => cb(null, crypto.randomUUID() + path.extname(file.originalname).toLowerCase().slice(0, 8))
});
const allowedMime = new Set([
  "image/jpeg", "image/png", "image/webp", "image/gif",
  "video/mp4", "video/webm", "video/quicktime",
  "audio/mpeg", "audio/mp4", "audio/ogg", "audio/webm", "audio/wav",
  "application/pdf"
]);
const upload = multer({
  storage,
  limits: { fileSize: uploadLimitMb * 1024 * 1024, files: 1 },
  fileFilter: (_req, file, cb) => {
    if (!allowedMime.has(file.mimetype)) return cb(new Error("فرمت این فایل پشتیبانی نمی‌شود."));
    cb(null, true);
  }
});

function hashToken(token) { return crypto.createHash("sha256").update(token).digest("hex"); }
function constantTimeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function safeUser(row) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name || row.username,
    role: row.role,
    bio: row.bio || "",
    avatarColor: row.avatar_color || "blue",
    createdAt: row.created_at
  };
}
async function requireAuth(req, res, next) {
  if (!req.session.userId) return res.status(401).json({ error: "ابتدا وارد حساب شوید." });
  try {
    const { rows } = await pool.query("SELECT is_banned FROM users WHERE id=$1", [req.session.userId]);
    if (!rows[0] || rows[0].is_banned) {
      req.session.destroy(() => {});
      return res.status(403).json({ error: "دسترسی این حساب غیرفعال شده است." });
    }
    next();
  } catch (e) { next(e); }
}
function requireAdminPermission(permission) {
  return async (req, res, next) => {
    try {
      const identity = req.session.adminIdentity;
      if (!identity) return res.status(401).json({ error: "ورود مستقل به پنل مدیریت لازم است." });
      if (identity.type === "owner") return next();
      const { rows } = await pool.query("SELECT permissions,is_active FROM staff_accounts WHERE id=$1", [identity.staffId]);
      if (!rows[0] || !rows[0].is_active) return res.status(401).json({ error: "حساب مدیریتی غیرفعال است." });
      const permissions = Array.isArray(rows[0].permissions) ? rows[0].permissions : [];
      if (!permissions.includes(permission)) return res.status(403).json({ error: "این سطح دسترسی برای حساب شما فعال نیست." });
      next();
    } catch (e) { next(e); }
  };
}
function requireOwner(req, res, next) {
  if (req.session.adminIdentity?.type !== "owner") return res.status(403).json({ error: "این عملیات فقط برای مالک اصلی فعال است." });
  next();
}
async function audit(req, action, target = null, details = {}) {
  const actor = req.session.adminIdentity?.username || "owner";
  try { await pool.query("INSERT INTO admin_audit(actor,action,target,details) VALUES($1,$2,$3,$4)", [actor, action, target, details]); }
  catch (e) { console.error("Audit log failed:", e.message); }
}
async function isMember(conversationId, userId) {
  const { rowCount } = await pool.query("SELECT 1 FROM conversation_members WHERE conversation_id=$1 AND user_id=$2", [conversationId, userId]);
  return rowCount > 0;
}
async function memberRole(conversationId, userId) {
  const { rows } = await pool.query("SELECT cm.member_role,c.type FROM conversation_members cm JOIN conversations c ON c.id=cm.conversation_id WHERE cm.conversation_id=$1 AND cm.user_id=$2", [conversationId, userId]);
  return rows[0] || null;
}
function originGuard(req, res, next) {
  const origin = req.get("origin");
  if (origin) {
    try {
      if (new URL(origin).host !== req.get("host")) return res.status(403).json({ error: "درخواست نامعتبر است." });
    } catch { return res.status(403).json({ error: "مبدأ درخواست نامعتبر است." }); }
  }
  next();
}
app.use("/api", originGuard);

// Socket.IO shares the same authenticated user session as the HTTP API.
io.engine.use(sessionMiddleware);
io.use(async (socket, next) => {
  try {
    const userId = socket.request.session?.userId;
    if (!userId) return next(new Error("unauthorized"));
    const { rows } = await pool.query("SELECT is_banned FROM users WHERE id=$1", [userId]);
    if (!rows[0] || rows[0].is_banned) return next(new Error("unauthorized"));
    socket.userId = userId;
    next();
  } catch { next(new Error("unauthorized")); }
});
const onlineUsers = new Map();
io.on("connection", async (socket) => {
  onlineUsers.set(socket.userId, (onlineUsers.get(socket.userId) || 0) + 1);
  await pool.query("UPDATE users SET last_seen_at=NOW() WHERE id=$1", [socket.userId]).catch(() => {});
  io.emit("presence", { userId: socket.userId, online: true });
  socket.on("join-conversation", async (conversationId) => {
    if (typeof conversationId !== "string" || !(await isMember(conversationId, socket.userId))) return;
    socket.join(`conversation:${conversationId}`);
  });
  socket.on("leave-conversation", (conversationId) => {
    if (typeof conversationId === "string") socket.leave(`conversation:${conversationId}`);
  });
  socket.on("typing", async ({ conversationId, typing }) => {
    if (typeof conversationId !== "string" || !(await isMember(conversationId, socket.userId))) return;
    socket.to(`conversation:${conversationId}`).emit("typing", { conversationId, userId: socket.userId, typing: Boolean(typing) });
  });
  socket.on("disconnect", async () => {
    const count = Math.max(0, (onlineUsers.get(socket.userId) || 1) - 1);
    if (count === 0) {
      onlineUsers.delete(socket.userId);
      await pool.query("UPDATE users SET last_seen_at=NOW() WHERE id=$1", [socket.userId]).catch(() => {});
      io.emit("presence", { userId: socket.userId, online: false });
    } else onlineUsers.set(socket.userId, count);
  });
});

app.get("/health", async (_req, res) => {
  try { await pool.query("SELECT 1"); res.json({ ok: true, service: "iran-18-19" }); }
  catch { res.status(503).json({ ok: false }); }
});
app.get("/api/me", async (req, res, next) => {
  try {
    if (!req.session.userId) return res.json({ user: null });
    const { rows } = await pool.query("SELECT id,username,display_name,role,bio,avatar_color,created_at,is_banned FROM users WHERE id=$1", [req.session.userId]);
    if (!rows[0] || rows[0].is_banned) { req.session.destroy(() => {}); return res.json({ user: null }); }
    res.json({ user: safeUser(rows[0]) });
  } catch (e) { next(e); }
});

app.post("/api/register", authLimiter, async (req, res, next) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  const displayName = String(req.body.displayName || "").trim().slice(0, 48);
  const password = String(req.body.password || "");
  const invite = String(req.body.invite || "").trim();
  if (!/^[a-z0-9_]{3,24}$/.test(username)) return res.status(400).json({ error: "نام کاربری باید ۳ تا ۲۴ حرف انگلیسی، عدد یا _ باشد." });
  if (password.length < 10 || password.length > 72) return res.status(400).json({ error: "رمز عبور باید حداقل ۱۰ و حداکثر ۷۲ کاراکتر باشد." });
  if (!invite) return res.status(400).json({ error: "کد دعوت الزامی است." });
  let client;
  try {
    client = await pool.connect();
    await client.query("BEGIN");
    const inv = await client.query("SELECT id FROM invites WHERE token_hash=$1 AND used_by IS NULL AND expires_at>NOW() FOR UPDATE", [hashToken(invite)]);
    if (!inv.rowCount) { await client.query("ROLLBACK"); return res.status(400).json({ error: "کد دعوت نامعتبر یا منقضی شده است." }); }
    const passwordHash = await bcrypt.hash(password, 12);
    const created = await client.query(
      "INSERT INTO users(username,password_hash,display_name) VALUES($1,$2,$3) RETURNING id,username,role,bio,avatar_color,display_name,created_at",
      [username, passwordHash, displayName || username]
    );
    await client.query("UPDATE invites SET used_by=$1 WHERE id=$2", [created.rows[0].id, inv.rows[0].id]);
    await client.query("COMMIT");
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = created.rows[0].id;
      req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        res.status(201).json({ user: safeUser(created.rows[0]) });
      });
    });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    if (e.code === "23505") return res.status(409).json({ error: "این نام کاربری قبلاً ثبت شده است." });
    next(e);
  } finally { client?.release(); }
});

app.post("/api/login", authLimiter, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const { rows } = await pool.query("SELECT * FROM users WHERE username=$1", [username]);
    if (!rows[0] || rows[0].is_banned || !(await bcrypt.compare(password, rows[0].password_hash))) {
      return res.status(401).json({ error: "نام کاربری یا رمز عبور اشتباه است یا حساب در دسترس نیست." });
    }
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.userId = rows[0].id;
      req.session.save((saveErr) => {
        if (saveErr) return next(saveErr);
        res.json({ user: safeUser(rows[0]) });
      });
    });
  } catch (e) { next(e); }
});

app.post("/api/logout", requireAuth, (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("iran1819.sid", { httpOnly: true, sameSite: "lax", secure: isProd });
    res.json({ ok: true });
  });
});

app.patch("/api/profile", requireAuth, async (req, res, next) => {
  try {
    const displayName = String(req.body.displayName || "").trim().slice(0, 48);
    const bio = String(req.body.bio || "").trim().slice(0, 160);
    const avatarColor = ["blue", "violet", "teal", "amber", "rose"].includes(req.body.avatarColor) ? req.body.avatarColor : "blue";
    const { rows } = await pool.query("UPDATE users SET display_name=$1,bio=$2,avatar_color=$3 WHERE id=$4 RETURNING id,username,display_name,role,bio,avatar_color,created_at", [displayName || null, bio, avatarColor, req.session.userId]);
    res.json({ user: safeUser(rows[0]) });
  } catch (e) { next(e); }
});

app.get("/api/users", requireAuth, async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().toLowerCase().slice(0, 24);
    if (q.length < 2) return res.json({ users: [] });
    const { rows } = await pool.query(
      "SELECT id,username,COALESCE(display_name,username) AS display_name,bio FROM users WHERE (username ILIKE $1 OR display_name ILIKE $1) AND id<>$2 AND is_banned=FALSE ORDER BY username LIMIT 15",
      [`%${q}%`, req.session.userId]
    );
    res.json({ users: rows });
  } catch (e) { next(e); }
});

app.post("/api/conversations", requireAuth, async (req, res, next) => {
  const username = String(req.body.username || "").trim().toLowerCase();
  let client;
  try {
    client = await pool.connect();
    const found = await client.query("SELECT id,username FROM users WHERE username=$1 AND is_banned=FALSE", [username]);
    if (!found.rowCount || found.rows[0].id === req.session.userId) return res.status(404).json({ error: "کاربر پیدا نشد." });
    const otherId = found.rows[0].id;
    const existing = await client.query(
      `SELECT c.id FROM conversations c
       JOIN conversation_members a ON a.conversation_id=c.id AND a.user_id=$1
       JOIN conversation_members b ON b.conversation_id=c.id AND b.user_id=$2
       WHERE c.type='private' AND (SELECT COUNT(*) FROM conversation_members m WHERE m.conversation_id=c.id)=2 LIMIT 1`,
      [req.session.userId, otherId]
    );
    if (existing.rowCount) return res.json({ conversationId: existing.rows[0].id });
    await client.query("BEGIN");
    const conv = await client.query("INSERT INTO conversations(type,created_by) VALUES('private',$1) RETURNING id", [req.session.userId]);
    await client.query("INSERT INTO conversation_members(conversation_id,user_id,member_role) VALUES($1,$2,'member'),($1,$3,'member')", [conv.rows[0].id, req.session.userId, otherId]);
    await client.query("COMMIT");
    res.status(201).json({ conversationId: conv.rows[0].id });
  } catch (e) {
    try { await client.query("ROLLBACK"); } catch {}
    next(e);
  } finally { client?.release(); }
});

app.post("/api/conversations/group", requireAuth, async (req, res, next) => {
  const title = String(req.body.title || "").trim().slice(0, 80);
  const type = req.body.type === "channel" ? "channel" : "group";
  const usernames = Array.isArray(req.body.usernames) ? [...new Set(req.body.usernames.map(x => String(x).trim().toLowerCase()).filter(x => /^[a-z0-9_]{3,24}$/.test(x)))].slice(0, 49) : [];
  if (!title) return res.status(400).json({ error: "نام گروه یا کانال را وارد کن." });
  if (!usernames.length) return res.status(400).json({ error: "حداقل یک عضو را با نام کاربری اضافه کن." });
  let client;
  try {
    client = await pool.connect();
    const members = await client.query("SELECT id,username FROM users WHERE username=ANY($1::text[]) AND is_banned=FALSE", [usernames]);
    if (members.rowCount !== usernames.length) return res.status(400).json({ error: "یکی از نام‌های کاربری پیدا نشد." });
    const otherMembers = members.rows.filter(member => member.id !== req.session.userId);
    if (!otherMembers.length) return res.status(400).json({ error: "حداقل یک عضو دیگر لازم است." });
    await client.query("BEGIN");
    const created = await client.query("INSERT INTO conversations(type,title,created_by) VALUES($1,$2,$3) RETURNING id", [type, title, req.session.userId]);
    const values = [created.rows[0].id, req.session.userId, ...otherMembers.map(m => m.id)];
    const tuples = values.slice(1).map((_, i) => `($1,$${i + 2},'${i === 0 ? "owner" : "member"}')`).join(",");
    await client.query(`INSERT INTO conversation_members(conversation_id,user_id,member_role) VALUES ${tuples}`, values);
    await client.query("COMMIT");
    res.status(201).json({ conversationId: created.rows[0].id });
  } catch (e) { try { if (client) await client.query("ROLLBACK"); } catch {} next(e); }
  finally { client?.release(); }
});

app.post("/api/conversations/saved", requireAuth, async (req, res, next) => {
  let client;
  try {
    client = await pool.connect();
    const found = await client.query("SELECT c.id FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id WHERE c.type='saved' AND cm.user_id=$1 LIMIT 1", [req.session.userId]);
    if (found.rowCount) return res.json({ conversationId: found.rows[0].id });
    await client.query("BEGIN");
    const c = await client.query("INSERT INTO conversations(type,title,created_by) VALUES('saved','پیام‌های ذخیره‌شده',$1) RETURNING id", [req.session.userId]);
    await client.query("INSERT INTO conversation_members(conversation_id,user_id,member_role) VALUES($1,$2,'owner')", [c.rows[0].id, req.session.userId]);
    await client.query("COMMIT");
    res.status(201).json({ conversationId: c.rows[0].id });
  } catch (e) { try { if (client) await client.query("ROLLBACK"); } catch {} next(e); }
  finally { client?.release(); }
});

app.get("/api/conversations", requireAuth, async (req, res, next) => {
  try {
    const { rows } = await pool.query(
      `SELECT c.id,c.type,c.title,c.description,c.created_at,mine.member_role AS my_member_role,
        (SELECT u.id FROM conversation_members cm JOIN users u ON u.id=cm.user_id WHERE cm.conversation_id=c.id AND cm.user_id<>$1 LIMIT 1) AS other_user_id,
        (SELECT u.username FROM conversation_members cm JOIN users u ON u.id=cm.user_id WHERE cm.conversation_id=c.id AND cm.user_id<>$1 LIMIT 1) AS other_username,
        (SELECT COALESCE(u.display_name,u.username) FROM conversation_members cm JOIN users u ON u.id=cm.user_id WHERE cm.conversation_id=c.id AND cm.user_id<>$1 LIMIT 1) AS other_display_name,
        (SELECT COUNT(*) FROM conversation_members cm WHERE cm.conversation_id=c.id) AS member_count,
        (SELECT m.body FROM messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS last_body,
        (SELECT m.media_type FROM messages m WHERE m.conversation_id=c.id AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1) AS last_media_type,
        (SELECT m.created_at FROM messages m WHERE m.conversation_id=c.id ORDER BY m.created_at DESC LIMIT 1) AS last_at,
        COALESCE(cp.is_pinned,FALSE) AS is_pinned,COALESCE(cp.is_muted,FALSE) AS is_muted,COALESCE(cp.is_archived,FALSE) AS is_archived,
        (SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id AND m.sender_id<>$1 AND m.deleted_at IS NULL AND NOT EXISTS(SELECT 1 FROM message_reads mr WHERE mr.message_id=m.id AND mr.user_id=$1)) AS unread_count
       FROM conversations c
       JOIN conversation_members mine ON mine.conversation_id=c.id AND mine.user_id=$1
       LEFT JOIN conversation_preferences cp ON cp.conversation_id=c.id AND cp.user_id=$1
       ORDER BY COALESCE(cp.is_pinned,FALSE) DESC,COALESCE(cp.is_archived,FALSE) ASC,COALESCE((SELECT MAX(m.created_at) FROM messages m WHERE m.conversation_id=c.id),c.created_at) DESC`,
      [req.session.userId]
    );
    res.json({ conversations: rows.map(c => ({ ...c, display_name: c.type === "private" ? (c.other_display_name || c.other_username) : c.title, online: c.other_user_id ? onlineUsers.has(c.other_user_id) : false })) });
  } catch (e) { next(e); }
});

app.patch("/api/conversations/:id/preferences", requireAuth, async (req, res, next) => {
  try {
    if (!(await isMember(req.params.id, req.session.userId))) return res.sendStatus(404);
    const { is_pinned, is_muted, is_archived } = req.body;
    await pool.query(
      `INSERT INTO conversation_preferences(conversation_id,user_id,is_pinned,is_muted,is_archived)
       VALUES($1,$2,COALESCE($3,FALSE),COALESCE($4,FALSE),COALESCE($5,FALSE))
       ON CONFLICT(conversation_id,user_id) DO UPDATE SET
       is_pinned=COALESCE($3,conversation_preferences.is_pinned),
       is_muted=COALESCE($4,conversation_preferences.is_muted),
       is_archived=COALESCE($5,conversation_preferences.is_archived)`,
      [req.params.id, req.session.userId, typeof is_pinned === "boolean" ? is_pinned : null, typeof is_muted === "boolean" ? is_muted : null, typeof is_archived === "boolean" ? is_archived : null]
    );
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.get("/api/conversations/:id/messages", requireAuth, async (req, res, next) => {
  try {
    if (!(await isMember(req.params.id, req.session.userId))) return res.status(403).json({ error: "دسترسی ندارید." });
    const { rows } = await pool.query(
      `SELECT m.id,m.body,m.media_name,m.media_type,m.created_at,m.edited_at,m.deleted_at,m.reply_to_id,m.is_pinned,u.username AS sender,
        COALESCE(u.display_name,u.username) AS sender_name,
        (SELECT json_agg(json_build_object('emoji',r.emoji,'count',r.reaction_count,'mine',r.mine)) FROM
          (SELECT mr.emoji,COUNT(*)::int AS reaction_count,BOOL_OR(mr.user_id=$2) AS mine FROM message_reactions mr WHERE mr.message_id=m.id GROUP BY mr.emoji) r) AS reactions,
        (SELECT json_build_object('body',rm.body,'sender',ru.username) FROM messages rm JOIN users ru ON ru.id=rm.sender_id WHERE rm.id=m.reply_to_id) AS reply_preview
       FROM messages m JOIN users u ON u.id=m.sender_id
       WHERE m.conversation_id=$1 ORDER BY m.created_at DESC LIMIT 100`,
      [req.params.id, req.session.userId]
    );
    await pool.query(
      `INSERT INTO message_reads(message_id,user_id) SELECT id,$2 FROM messages WHERE conversation_id=$1 AND sender_id<>$2 AND deleted_at IS NULL
       ON CONFLICT(message_id,user_id) DO NOTHING`, [req.params.id, req.session.userId]
    );
    res.json({ messages: rows.reverse().map(m => m.deleted_at ? { ...m, body: "این پیام حذف شده است.", media_name: null, deleted: true } : m) });
  } catch (e) { next(e); }
});

app.post("/api/conversations/:id/messages", requireAuth, upload.single("file"), async (req, res, next) => {
  try {
    const conversationId = req.params.id;
    const membership = await memberRole(conversationId, req.session.userId);
    if (!membership || (membership.type === "channel" && !["owner", "admin"].includes(membership.member_role))) {
      if (req.file) fs.unlink(req.file.path, () => {});
      return res.status(403).json({ error: "اجازه ارسال در این گفت‌وگو را نداری." });
    }
    const body = String(req.body.body || "").trim().slice(0, 4000);
    const replyTo = req.body.replyTo ? String(req.body.replyTo) : null;
    if (!body && !req.file) return res.status(400).json({ error: "پیام خالی است." });
    if (replyTo) {
      const parent = await pool.query("SELECT id FROM messages WHERE id=$1 AND conversation_id=$2", [replyTo, conversationId]);
      if (!parent.rowCount) { if (req.file) fs.unlink(req.file.path, () => {}); return res.status(400).json({ error: "پیام پاسخ‌داده‌شده پیدا نشد." }); }
    }
    const mediaName = req.file ? path.basename(req.file.filename) : null;
    const mediaType = req.file ? req.file.mimetype : null;
    const { rows } = await pool.query(
      `INSERT INTO messages(conversation_id,sender_id,body,media_name,media_type,reply_to_id)
       VALUES($1,$2,$3,$4,$5,$6) RETURNING id,conversation_id,body,media_name,media_type,created_at,reply_to_id`,
      [conversationId, req.session.userId, body, mediaName, mediaType, replyTo]
    );
    const user = await pool.query("SELECT username,COALESCE(display_name,username) AS display_name FROM users WHERE id=$1", [req.session.userId]);
    const message = { ...rows[0], sender: user.rows[0].username, sender_name: user.rows[0].display_name, reactions: [] };
    io.to(`conversation:${conversationId}`).emit("new-message", message);
    res.status(201).json({ message });
  } catch (e) { if (req.file) fs.unlink(req.file.path, () => {}); next(e); }
});

app.patch("/api/messages/:id", requireAuth, async (req, res, next) => {
  try {
    const body = String(req.body.body || "").trim().slice(0, 4000);
    if (!body) return res.status(400).json({ error: "متن پیام نمی‌تواند خالی باشد." });
    const updated = await pool.query("UPDATE messages SET body=$1,edited_at=NOW() WHERE id=$2 AND sender_id=$3 AND deleted_at IS NULL RETURNING id,conversation_id,body,edited_at", [body, req.params.id, req.session.userId]);
    if (!updated.rowCount) return res.status(404).json({ error: "پیام پیدا نشد یا اجازه ویرایش نداری." });
    io.to(`conversation:${updated.rows[0].conversation_id}`).emit("message-updated", updated.rows[0]);
    res.json({ message: updated.rows[0] });
  } catch (e) { next(e); }
});
app.delete("/api/messages/:id", requireAuth, async (req, res, next) => {
  try {
    const existing = await pool.query("SELECT media_name FROM messages WHERE id=$1 AND sender_id=$2 AND deleted_at IS NULL", [req.params.id, req.session.userId]);
    if (!existing.rowCount) return res.status(404).json({ error: "پیام پیدا نشد یا اجازه حذف نداری." });
    const updated = await pool.query("UPDATE messages SET deleted_at=NOW(),body='',media_name=NULL,media_type=NULL WHERE id=$1 AND sender_id=$2 AND deleted_at IS NULL RETURNING id,conversation_id", [req.params.id, req.session.userId]);
    if (existing.rows[0].media_name) fs.unlink(path.join(uploadDir, path.basename(existing.rows[0].media_name)), () => {});
    io.to(`conversation:${updated.rows[0].conversation_id}`).emit("message-deleted", { id: req.params.id, conversationId: updated.rows[0].conversation_id });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.post("/api/messages/:id/pin", requireAuth, async (req, res, next) => {
  try {
    const target = await pool.query("SELECT conversation_id,is_pinned FROM messages WHERE id=$1 AND deleted_at IS NULL", [req.params.id]);
    if (!target.rowCount) return res.status(404).json({ error: "پیام پیدا نشد." });
    const membership = await memberRole(target.rows[0].conversation_id, req.session.userId);
    if (!membership) return res.sendStatus(404);
    if (membership.type !== "private" && !["owner", "admin"].includes(membership.member_role)) return res.status(403).json({ error: "فقط مدیران این فضا می‌توانند پیام را سنجاق کنند." });
    const isPinned = typeof req.body.isPinned === "boolean" ? req.body.isPinned : !target.rows[0].is_pinned;
    await pool.query("UPDATE messages SET is_pinned=FALSE WHERE conversation_id=$1", [target.rows[0].conversation_id]);
    await pool.query("UPDATE messages SET is_pinned=$1 WHERE id=$2", [isPinned, req.params.id]);
    io.to(`conversation:${target.rows[0].conversation_id}`).emit("message-pin-updated", { conversationId: target.rows[0].conversation_id });
    res.json({ ok: true, isPinned });
  } catch (e) { next(e); }
});
app.post("/api/messages/:id/reactions", requireAuth, async (req, res, next) => {
  try {
    const emoji = String(req.body.emoji || "");
    if (!["👍", "❤️", "😂", "😮", "😢", "🔥", "👏", "✨"].includes(emoji)) return res.status(400).json({ error: "واکنش نامعتبر است." });
    const msg = await pool.query("SELECT conversation_id FROM messages WHERE id=$1 AND deleted_at IS NULL", [req.params.id]);
    if (!msg.rowCount || !(await isMember(msg.rows[0].conversation_id, req.session.userId))) return res.sendStatus(404);
    await pool.query("INSERT INTO message_reactions(message_id,user_id,emoji) VALUES($1,$2,$3) ON CONFLICT(message_id,user_id) DO UPDATE SET emoji=EXCLUDED.emoji", [req.params.id, req.session.userId, emoji]);
    io.to(`conversation:${msg.rows[0].conversation_id}`).emit("reaction-updated", { messageId: req.params.id });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.delete("/api/messages/:id/reactions", requireAuth, async (req, res, next) => {
  try {
    const msg = await pool.query("SELECT conversation_id FROM messages WHERE id=$1", [req.params.id]);
    if (!msg.rowCount || !(await isMember(msg.rows[0].conversation_id, req.session.userId))) return res.sendStatus(404);
    await pool.query("DELETE FROM message_reactions WHERE message_id=$1 AND user_id=$2", [req.params.id, req.session.userId]);
    io.to(`conversation:${msg.rows[0].conversation_id}`).emit("reaction-updated", { messageId: req.params.id });
    res.json({ ok: true });
  } catch (e) { next(e); }
});

app.get("/media/:name", requireAuth, async (req, res, next) => {
  try {
    const name = path.basename(req.params.name);
    const { rows } = await pool.query(
      `SELECT m.media_name,m.media_type FROM messages m JOIN conversation_members cm ON cm.conversation_id=m.conversation_id
       WHERE m.media_name=$1 AND cm.user_id=$2 LIMIT 1`, [name, req.session.userId]
    );
    if (!rows[0]) return res.sendStatus(404);
    const fullPath = path.join(uploadDir, name);
    if (!fs.existsSync(fullPath)) return res.sendStatus(404);
    res.type(rows[0].media_type);
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Disposition", "inline");
    res.sendFile(fullPath);
  } catch (e) { next(e); }
});

// The owner signs into the management console with credentials separate from messenger accounts.
app.post("/api/admin/login", adminLimiter, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    if (OWNER_USERNAME && username === OWNER_USERNAME && constantTimeEqual(password, OWNER_PASSWORD)) {
      req.session.regenerate((err) => {
        if (err) return next(err);
        req.session.adminIdentity = { type: "owner", username: OWNER_USERNAME };
        req.session.save((saveErr) => saveErr ? next(saveErr) : res.json({ admin: { username: OWNER_USERNAME, type: "owner", permissions: [...ADMIN_PERMISSIONS, "staff", "settings"] } }));
      });
      return;
    }
    const { rows } = await pool.query("SELECT * FROM staff_accounts WHERE username=$1 AND is_active=TRUE", [username]);
    if (!rows[0] || !(await bcrypt.compare(password, rows[0].password_hash))) return res.status(401).json({ error: "مشخصات ورود مدیریت درست نیست." });
    req.session.regenerate((err) => {
      if (err) return next(err);
      req.session.adminIdentity = { type: "staff", staffId: rows[0].id, username: rows[0].username };
      req.session.save((saveErr) => saveErr ? next(saveErr) : res.json({ admin: { username: rows[0].username, type: "staff", permissions: rows[0].permissions } }));
    });
  } catch (e) { next(e); }
});
app.get("/api/admin/me", async (req, res, next) => {
  try {
    const identity = req.session.adminIdentity;
    if (!identity) return res.json({ admin: null });
    if (identity.type === "owner") return res.json({ admin: { ...identity, permissions: [...ADMIN_PERMISSIONS, "staff", "settings"] } });
    const { rows } = await pool.query("SELECT permissions,is_active FROM staff_accounts WHERE id=$1", [identity.staffId]);
    if (!rows[0] || !rows[0].is_active) { delete req.session.adminIdentity; return res.json({ admin: null }); }
    res.json({ admin: { ...identity, permissions: rows[0].permissions } });
  } catch (e) { next(e); }
});
app.post("/api/admin/logout", (req, res) => {
  delete req.session.adminIdentity;
  req.session.save(() => res.json({ ok: true }));
});
app.get("/api/admin/dashboard", requireAdminPermission("dashboard"), async (_req, res, next) => {
  try {
    const [users, conversations, messages, invites, staff] = await Promise.all([
      pool.query("SELECT COUNT(*)::int AS count FROM users"),
      pool.query("SELECT COUNT(*)::int AS count FROM conversations"),
      pool.query("SELECT COUNT(*)::int AS count FROM messages WHERE deleted_at IS NULL"),
      pool.query("SELECT COUNT(*)::int AS count FROM invites WHERE used_by IS NULL AND expires_at>NOW()"),
      pool.query("SELECT COUNT(*)::int AS count FROM staff_accounts WHERE is_active=TRUE")
    ]);
    res.json({ stats: { users: users.rows[0].count, conversations: conversations.rows[0].count, messages: messages.rows[0].count, activeInvites: invites.rows[0].count, activeStaff: staff.rows[0].count, online: onlineUsers.size } });
  } catch (e) { next(e); }
});
app.get("/api/admin/users", requireAdminPermission("users"), async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 40);
    const { rows } = await pool.query(
      `SELECT id,username,display_name,role,is_banned,created_at,last_seen_at FROM users
       WHERE ($1='' OR username ILIKE $2 OR display_name ILIKE $2) ORDER BY created_at DESC LIMIT 150`, [q, `%${q}%`]
    );
    res.json({ users: rows });
  } catch (e) { next(e); }
});
app.patch("/api/admin/users/:id", requireAdminPermission("users"), async (req, res, next) => {
  try {
    const banned = typeof req.body.isBanned === "boolean" ? req.body.isBanned : null;
    const displayName = typeof req.body.displayName === "string" ? req.body.displayName.trim().slice(0, 48) : null;
    const { rows } = await pool.query(
      "UPDATE users SET is_banned=COALESCE($1,is_banned),display_name=COALESCE($2,display_name) WHERE id=$3 AND role<>'owner' RETURNING id,username,is_banned,display_name",
      [banned, displayName, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "کاربر پیدا نشد یا تغییر آن مجاز نیست." });
    if (rows[0].is_banned) {
      for (const activeSocket of io.sockets.sockets.values()) {
        if (activeSocket.userId === rows[0].id) activeSocket.disconnect(true);
      }
    }
    await audit(req, "user.updated", rows[0].username, { isBanned: rows[0].is_banned });
    res.json({ user: rows[0] });
  } catch (e) { next(e); }
});
app.post("/api/admin/invites", requireAdminPermission("invites"), async (req, res, next) => {
  try {
    const token = crypto.randomBytes(18).toString("base64url");
    const days = Math.max(1, Math.min(30, Number(req.body.days || 7)));
    await pool.query("INSERT INTO invites(token_hash,created_by,expires_at) VALUES($1,$2,NOW()+($3 || ' days')::interval)", [hashToken(token), req.session.userId || null, String(days)]);
    await audit(req, "invite.created", null, { days });
    res.status(201).json({ invite: token, expiresInDays: days });
  } catch (e) { next(e); }
});
app.get("/api/admin/invites", requireAdminPermission("invites"), async (_req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT id,used_by,expires_at,created_at,(used_by IS NOT NULL) AS used,(expires_at<NOW()) AS expired FROM invites ORDER BY created_at DESC LIMIT 100");
    res.json({ invites: rows });
  } catch (e) { next(e); }
});
app.delete("/api/admin/invites/:id", requireAdminPermission("invites"), async (req, res, next) => {
  try {
    const result = await pool.query("DELETE FROM invites WHERE id=$1 AND used_by IS NULL", [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: "کد دعوت حذف‌نشده یا قبلاً استفاده شده است." });
    await audit(req, "invite.revoked", req.params.id);
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get("/api/admin/staff", requireAdminPermission("staff"), async (_req, res, next) => {
  try {
    const { rows } = await pool.query("SELECT id,username,permissions,is_active,created_at,created_by FROM staff_accounts ORDER BY created_at DESC");
    res.json({ staff: rows });
  } catch (e) { next(e); }
});
app.post("/api/admin/staff", requireAdminPermission("staff"), requireOwner, async (req, res, next) => {
  try {
    const username = String(req.body.username || "").trim().toLowerCase();
    const password = String(req.body.password || "");
    const permissions = Array.isArray(req.body.permissions) ? [...new Set(req.body.permissions.filter(p => ADMIN_PERMISSIONS.has(p)))].slice(0, 5) : [];
    if (!/^[a-z0-9_]{3,24}$/.test(username)) return res.status(400).json({ error: "نام کاربری نامعتبر است." });
    if (password.length < 14 || password.length > 72) return res.status(400).json({ error: "رمز حساب مدیریتی باید حداقل ۱۴ کاراکتر باشد." });
    const hash = await bcrypt.hash(password, 12);
    const { rows } = await pool.query("INSERT INTO staff_accounts(username,password_hash,permissions,created_by) VALUES($1,$2,$3,$4) RETURNING id,username,permissions,is_active,created_at", [username, hash, JSON.stringify(permissions), req.session.adminIdentity.username]);
    await audit(req, "staff.created", username, { permissions });
    res.status(201).json({ staff: rows[0] });
  } catch (e) { if (e.code === "23505") return res.status(409).json({ error: "این نام کاربری قبلاً استفاده شده است." }); next(e); }
});
app.patch("/api/admin/staff/:id", requireAdminPermission("staff"), requireOwner, async (req, res, next) => {
  try {
    const permissions = Array.isArray(req.body.permissions) ? [...new Set(req.body.permissions.filter(p => ADMIN_PERMISSIONS.has(p)))].slice(0, 5) : null;
    const isActive = typeof req.body.isActive === "boolean" ? req.body.isActive : null;
    const { rows } = await pool.query(
      "UPDATE staff_accounts SET permissions=COALESCE($1::jsonb,permissions),is_active=COALESCE($2,is_active) WHERE id=$3 RETURNING id,username,permissions,is_active",
      [permissions ? JSON.stringify(permissions) : null, isActive, req.params.id]
    );
    if (!rows[0]) return res.status(404).json({ error: "حساب مدیریتی پیدا نشد." });
    await audit(req, "staff.updated", rows[0].username, { permissions: rows[0].permissions, isActive: rows[0].is_active });
    res.json({ staff: rows[0] });
  } catch (e) { next(e); }
});
app.get("/api/admin/messages", requireAdminPermission("messages"), async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim().slice(0, 80);
    const { rows } = await pool.query(
      `SELECT m.id,m.body,m.media_type,m.created_at,u.username,c.type AS conversation_type,c.title AS conversation_title
       FROM messages m JOIN users u ON u.id=m.sender_id JOIN conversations c ON c.id=m.conversation_id
       WHERE m.deleted_at IS NULL AND ($1='' OR m.body ILIKE $2 OR u.username ILIKE $2)
       ORDER BY m.created_at DESC LIMIT 100`, [q, `%${q}%`]
    );
    res.json({ messages: rows });
  } catch (e) { next(e); }
});
app.delete("/api/admin/messages/:id", requireAdminPermission("messages"), async (req, res, next) => {
  try {
    const before = await pool.query("SELECT media_name FROM messages WHERE id=$1 AND deleted_at IS NULL", [req.params.id]);
    if (!before.rowCount) return res.status(404).json({ error: "پیام پیدا نشد یا قبلاً حذف شده است." });
    const { rows } = await pool.query("UPDATE messages SET deleted_at=NOW(),body='',media_name=NULL,media_type=NULL WHERE id=$1 AND deleted_at IS NULL RETURNING conversation_id", [req.params.id]);
    if (before.rows[0].media_name) fs.unlink(path.join(uploadDir, path.basename(before.rows[0].media_name)), () => {});
    await audit(req, "message.moderated", req.params.id);
    io.to(`conversation:${rows[0].conversation_id}`).emit("message-deleted", { id: req.params.id, conversationId: rows[0].conversation_id });
    res.json({ ok: true });
  } catch (e) { next(e); }
});
app.get("/api/admin/audit", requireAdminPermission("audit"), async (_req, res, next) => {
  try { const { rows } = await pool.query("SELECT actor,action,target,details,created_at FROM admin_audit ORDER BY created_at DESC LIMIT 100"); res.json({ entries: rows }); }
  catch (e) { next(e); }
});

app.use(express.static(path.join(__dirname, "public"), { extensions: ["html"] }));
app.get("*", (_req, res) => res.sendFile(path.join(__dirname, "public", "index.html")));
app.use((err, _req, res, _next) => {
  console.error(err);
  if (err instanceof multer.MulterError) return res.status(400).json({ error: err.code === "LIMIT_FILE_SIZE" ? `حداکثر حجم فایل ${uploadLimitMb} مگابایت است.` : "خطا در بارگذاری فایل." });
  if (err.message === "فرمت این فایل پشتیبانی نمی‌شود.") return res.status(400).json({ error: err.message });
  res.status(500).json({ error: "خطای داخلی سرور." });
});

async function initialize() {
  const schema = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  await pool.query(schema);
  server.listen(PORT, "0.0.0.0", () => console.log(`Iran 18·19 Messenger listening on ${PORT}`));
}
initialize().catch((err) => { console.error("Startup failed:", err); process.exit(1); });
