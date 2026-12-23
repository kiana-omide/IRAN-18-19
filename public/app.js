const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => [...root.querySelectorAll(s)];
const auth = $("#auth"), app = $("#app"), adminLogin = $("#admin-login"), adminApp = $("#admin-app");
const authForm = $("#auth-form");
let authMode = "login", me = null, socket = null, conversations = [], activeConversation = null, activePeer = null, activePeerId = null, activeType = "private";
let activeMessages = [], replyToId = null, typingTimer = null, searchTimer = null, currentPage = "chats", listFilter = "all", admin = null, adminPage = "dashboard", activeMemberRole = "member";

function esc(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}
function toast(message) {
  const el = $("#toast"); el.textContent = message; el.classList.add("show");
  clearTimeout(toast.timer); toast.timer = setTimeout(() => el.classList.remove("show"), 2800);
}
async function api(url, options = {}) {
  const res = await fetch(url, { credentials: "same-origin", ...options });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "ارتباط با سرور ناموفق بود.");
  return data;
}
function jsonOptions(method, body) {
  return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}
function avatarText(name) { return (String(name || "?").trim()[0] || "?").toUpperCase(); }
function setAvatar(el, name, color = "blue") {
  if (!el) return;
  el.textContent = avatarText(name);
  el.dataset.color = color || "blue";
}

// Auth: a calm two-step presentation instead of a dense signup form.
function setAuthMode(mode) {
  authMode = mode;
  const register = mode === "register";
  $(".auth-switch").classList.toggle("register", register);
  $$(".auth-tab").forEach(button => {
    const active = button.dataset.mode === mode;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", String(active));
  });
  $("#display-name-label").classList.toggle("hidden", !register);
  $("#invite-label").classList.toggle("hidden", !register);
  $("#auth-title").textContent = register ? "به جمع ما بپیوند" : "خوش برگشتی";
  $("#auth-subtitle").textContent = register ? "برای ساخت حساب، کد دعوتت را وارد کن." : "وارد فضای گفت‌وگوی خودت شو.";
  $("#auth-submit span:first-child").textContent = register ? "ساخت حساب" : "ورود به حساب";
  $("#password-hint").textContent = "حداقل ۱۰ کاراکتر";
  $("#auth-form [name=password]").autocomplete = register ? "new-password" : "current-password";
  $("#auth-error").textContent = "";
}
$$(".auth-tab").forEach(button => button.addEventListener("click", () => setAuthMode(button.dataset.mode)));
$("#toggle-password").addEventListener("click", () => {
  const input = $("#auth-form [name=password]");
  input.type = input.type === "password" ? "text" : "password";
});
authForm.addEventListener("submit", async event => {
  event.preventDefault();
  const button = $("#auth-submit"); button.disabled = true;
  $("#auth-error").textContent = "";
  const form = new FormData(authForm);
  const payload = { username: form.get("username"), password: form.get("password") };
  if (authMode === "register") Object.assign(payload, { invite: form.get("invite"), displayName: form.get("displayName") });
  try {
    const data = await api(`/api/${authMode}`, jsonOptions("POST", payload));
    me = data.user; showApp();
  } catch (error) { $("#auth-error").textContent = error.message; }
  finally { button.disabled = false; }
});

function showAuth() {
  auth.classList.remove("hidden"); app.classList.add("hidden"); adminLogin.classList.add("hidden"); adminApp.classList.add("hidden");
}
function showApp() {
  auth.classList.add("hidden"); adminLogin.classList.add("hidden"); adminApp.classList.add("hidden");
  app.classList.remove("hidden");
  $("#my-name").textContent = me.displayName || me.username;
  $("#mini-name").textContent = me.displayName || me.username;
  $("#settings-username").textContent = `@${me.username}`;
  $("#settings-display-name").value = me.displayName || "";
  $("#settings-bio").value = me.bio || "";
  $("#settings-avatar-color").value = me.avatarColor || "blue";
  ["#my-avatar", "#mini-avatar", "#settings-avatar"].forEach(sel => setAvatar($(sel), me.displayName || me.username, me.avatarColor));
  connectSocket(); loadConversations(); setPage("chats", true);
}
async function boot() {
  try {
    const { user } = await api("/api/me");
    if (user) { me = user; showApp(); return; }
  } catch {}
  try {
    const { admin: currentAdmin } = await api("/api/admin/me");
    if (currentAdmin) { admin = currentAdmin; showAdmin(); return; }
  } catch {}
  showAuth();
}

// Responsive navigation. On phones, directories become full-screen panels with a floating tab bar.
function setPage(page, initial = false) {
  currentPage = page;
  const isMobile = window.matchMedia("(max-width: 760px)").matches;
  app.classList.toggle("mobile-directory", isMobile && page !== "chats");
  if (page !== "chats") app.classList.remove("chat-open");
  $$("[data-page]").forEach(button => button.classList.toggle("active", button.dataset.page === page));
  const navIndex = ({ chats: 0, contacts: 1, saved: 2, settings: 3 })[page] ?? 0;
  $(".primary-nav")?.style.setProperty("--nav-index", navIndex);
  $$(".mobile-nav").forEach(nav => nav.style.setProperty("--nav-index", navIndex));
  const pageSelectors = { chats: "#chat-page", contacts: "#contacts-page", saved: "#saved-page", settings: "#settings-page" };
  Object.entries(pageSelectors).forEach(([name, selector]) => $(selector)?.classList.toggle("hidden", name !== page));
  const headings = {
    chats: ["YOUR PRIVATE SPACE", "گفت‌وگوها"], contacts: ["PEOPLE", "مخاطبین"],
    saved: ["PERSONAL ARCHIVE", "ذخیره‌شده‌ها"], settings: ["PREFERENCES", "تنظیمات"]
  };
  $("#section-eyebrow").textContent = headings[page][0];
  $("#section-title").textContent = headings[page][1];
  $("#list-title").textContent = page === "contacts" ? "افراد شبکه" : page === "saved" ? "فضای شخصی" : page === "settings" ? "حساب من" : "پیام‌های اخیر";
  if (page === "contacts") $("#contact-search").focus({ preventScroll: true });
  if (page === "chats" && !initial) loadConversations();
}
$$("[data-page]").forEach(button => button.addEventListener("click", () => setPage(button.dataset.page)));
$("#profile-settings").addEventListener("click", () => setPage("settings"));
$("#user-menu").addEventListener("click", () => setPage("settings"));
$("#mobile-back").addEventListener("click", () => {
  app.classList.remove("chat-open");
  setPage("chats");
});

// Real-time session, message delivery and typing indicator.
function connectSocket() {
  if (socket) socket.disconnect();
  socket = io();
  socket.on("connect", () => { $("#connection-label").textContent = "اتصال برقرار است"; });
  socket.on("disconnect", () => { $("#connection-label").textContent = "اتصال در حال بازیابی"; });
  socket.on("new-message", message => {
    if (message.conversation_id === activeConversation) loadMessages(false);
    loadConversations();
  });
  socket.on("message-updated", message => {
    if (message.conversation_id === activeConversation) loadMessages(false);
    loadConversations();
  });
  socket.on("message-deleted", info => {
    if (info.conversationId === activeConversation) loadMessages(false);
    loadConversations();
  });
  socket.on("reaction-updated", info => {
    if (activeMessages.some(message => message.id === info.messageId)) loadMessages(false);
  });
  socket.on("message-pin-updated", info => {
    if (info.conversationId === activeConversation) loadMessages(false);
  });
  socket.on("typing", event => {
    if (event.conversationId === activeConversation && event.userId === activePeerId) {
      $("#typing-indicator").classList.toggle("hidden", !event.typing);
      $("#peer-status").textContent = event.typing ? "در حال نوشتن…" : (activeType === "private" ? "گفت‌وگوی خصوصی" : "فضای گروهی");
    }
  });
  socket.on("presence", event => {
    if (event.userId === activePeerId && activeType === "private") {
      $("#peer-status").textContent = event.online ? "آنلاین" : "گفت‌وگوی خصوصی";
    }
  });
}

async function loadConversations() {
  try {
    const data = await api("/api/conversations");
    conversations = data.conversations || [];
    renderConversations();
  } catch (error) { toast(error.message); }
}
function renderConversations() {
  const list = $("#chat-list"); list.innerHTML = "";
  const totalUnread = conversations.reduce((sum, item) => sum + Number(item.unread_count || 0), 0);
  $("#total-unread").textContent = totalUnread ? String(totalUnread) : "";
  let items = [...conversations];
  if (listFilter === "unread") items = items.filter(item => Number(item.unread_count) > 0);
  else if (listFilter === "pinned") items = items.filter(item => item.is_pinned);
  else if (listFilter === "archived") items = items.filter(item => item.is_archived);
  else items = items.filter(item => !item.is_archived);
  const search = $("#search-user").value.trim().toLowerCase();
  if (search.length >= 2) items = items.filter(item => `${item.display_name || ""} ${item.other_username || ""} ${item.title || ""}`.toLowerCase().includes(search));
  if (!items.length) {
    const empty = document.createElement("div"); empty.className = "directory-empty";
    empty.textContent = listFilter === "unread" ? "پیام خوانده‌نشده‌ای نداری." : "هنوز گفت‌وگویی اینجا نیست.";
    list.append(empty); return;
  }
  items.forEach(item => {
    const button = document.createElement("button"); button.className = `chat-item${item.id === activeConversation ? " active" : ""}`; button.dataset.id = item.id;
    const avatar = document.createElement("div"); avatar.className = `chat-avatar${item.type !== "private" ? " group" : ""}`;
    avatar.textContent = avatarText(item.display_name || item.other_username || item.title);
    const info = document.createElement("div"); info.className = "chat-info";
    const top = document.createElement("div"); top.className = "chat-info-top";
    const name = document.createElement("strong"); name.textContent = item.display_name || item.other_username || item.title || "گفت‌وگو";
    const time = document.createElement("time"); time.textContent = item.last_at ? new Date(item.last_at).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" }) : "";
    top.append(name, time);
    const small = document.createElement("small");
    small.textContent = item.last_body || (item.last_media_type ? "پیوست رسانه‌ای" : item.type === "channel" ? "کانال تازه ساخته شده" : "شروع گفت‌وگو");
    info.append(top, small);
    const meta = document.createElement("div"); meta.className = "chat-meta";
    if (item.is_pinned) { const pin = document.createElement("span"); pin.className = "pin-indicator"; pin.textContent = "⌖"; meta.append(pin); }
    if (Number(item.unread_count) > 0) { const badge = document.createElement("span"); badge.className = "unread-pill"; badge.textContent = String(item.unread_count); meta.append(badge); }
    button.append(avatar, info, meta);
    button.addEventListener("click", () => openChat(item)); list.append(button);
  });
}
async function openChat(item) {
  if (activeConversation && activeConversation !== item.id) socket?.emit("leave-conversation", activeConversation);
  activeConversation = item.id; activePeer = item.display_name || item.other_username || item.title || "گفت‌وگو";
  activePeerId = item.other_user_id || null; activeType = item.type; activeMemberRole = item.my_member_role || (item.type === "saved" ? "owner" : "member");
  $("#peer-name").textContent = activePeer; setAvatar($("#peer-avatar"), activePeer);
  $("#peer-status").textContent = item.type === "private" ? (item.online ? "آنلاین" : "گفت‌وگوی خصوصی") : `${item.type === "channel" ? "کانال" : item.type === "saved" ? "فضای شخصی" : "گروه"} · ${item.member_count || 1} عضو`;
  $("#empty-state").classList.add("hidden"); $("#chat-view").classList.remove("hidden");
  if (window.matchMedia("(max-width: 760px)").matches) { app.classList.remove("mobile-directory"); app.classList.add("chat-open"); }
  else app.classList.remove("mobile-directory");
  setPage("chats", true); $("#chat-view").classList.remove("hidden"); $("#empty-state").classList.add("hidden");
  socket?.emit("join-conversation", item.id);
  await loadMessages(true); loadConversations();
}
async function loadMessages(scrollToBottom = true) {
  if (!activeConversation) return;
  try {
    const data = await api(`/api/conversations/${activeConversation}/messages`);
    activeMessages = data.messages || [];
    const box = $("#messages"); box.innerHTML = "";
    activeMessages.forEach(message => appendMessage(message, false));
    if (scrollToBottom) box.scrollTop = box.scrollHeight;
    updatePinnedMessage();
  } catch (error) { toast(error.message); }
}
function mediaElement(message) {
  const url = `/media/${encodeURIComponent(message.media_name)}`;
  if ((message.media_type || "").startsWith("image/")) {
    const img = document.createElement("img"); img.src = url; img.alt = "تصویر ارسال‌شده"; img.loading = "lazy"; return img;
  }
  if ((message.media_type || "").startsWith("video/")) {
    const video = document.createElement("video"); video.src = url; video.controls = true; video.playsInline = true; return video;
  }
  if ((message.media_type || "").startsWith("audio/")) {
    const audio = document.createElement("audio"); audio.src = url; audio.controls = true; audio.style.maxWidth = "260px"; return audio;
  }
  const link = document.createElement("a"); link.href = url; link.textContent = "باز کردن فایل پیوست"; link.target = "_blank"; link.rel = "noopener"; link.className = "file-link"; return link;
}
function appendMessage(message, scroll = true) {
  if (!message || !message.id || $("#messages").querySelector(`[data-message-id="${CSS.escape(message.id)}"]`)) return;
  if (!activeMessages.some(item => item.id === message.id)) activeMessages.push(message);
  const box = document.createElement("article"); box.className = `bubble${message.sender === me.username ? " mine" : ""}`; box.dataset.messageId = message.id;
  if (message.sender !== me.username && activeType !== "private") {
    const sender = document.createElement("div"); sender.className = "sender"; sender.textContent = message.sender_name || message.sender || "عضو"; box.append(sender);
  }
  if (message.reply_preview) {
    const quote = document.createElement("div"); quote.className = "reply-preview";
    quote.textContent = `${message.reply_preview.sender}: ${message.reply_preview.body || "پیوست"}`; box.append(quote);
  }
  if (message.body) {
    const body = document.createElement("div"); body.className = `body${message.deleted ? " deleted-message" : ""}`; body.textContent = message.body; box.append(body);
  }
  if (message.media_name && !message.deleted) box.append(mediaElement(message));
  const footer = document.createElement("div"); footer.style.display = "flex"; footer.style.alignItems = "center"; footer.style.justifyContent = "space-between";
  const time = document.createElement("time"); time.textContent = new Date(message.created_at).toLocaleTimeString("fa-IR", { hour: "2-digit", minute: "2-digit" }); footer.append(time);
  if (message.edited_at) { const label = document.createElement("span"); label.className = "edited-label"; label.textContent = "ویرایش‌شده"; footer.append(label); }
  if (!message.deleted) {
    const actions = document.createElement("span"); actions.className = "message-actions";
    const action = (name, glyph, title) => { const button = document.createElement("button"); button.type = "button"; button.dataset.action = name; button.textContent = glyph; button.title = title; actions.append(button); };
    action("reply", "↶", "پاسخ"); action("react", "☺", "واکنش");
    if (activeType === "private" || ["owner", "admin"].includes(activeMemberRole)) action("pin", message.is_pinned ? "⌖" : "⌗", "سنجاق پیام");
    if (message.sender === me.username) { action("edit", "✎", "ویرایش"); action("delete", "×", "حذف"); }
    footer.append(actions);
  }
  box.append(footer);
  if (Array.isArray(message.reactions) && message.reactions.length) {
    const row = document.createElement("div"); row.className = "reaction-row";
    message.reactions.forEach(reaction => {
      const button = document.createElement("button"); button.className = `reaction-chip${reaction.mine ? " mine" : ""}`;
      button.textContent = `${reaction.emoji} ${reaction.count}`; button.dataset.reaction = reaction.emoji; row.append(button);
    });
    box.append(row);
  }
  $("#messages").append(box);
  if (scroll) $("#messages").scrollTop = $("#messages").scrollHeight;
}
function updatePinnedMessage() {
  const pinned = activeMessages.find(message => message.is_pinned && !message.deleted);
  const bar = $("#pinned-message");
  if (!pinned) { bar.classList.add("hidden"); bar.textContent = ""; return; }
  bar.classList.remove("hidden"); bar.textContent = `⌖ پیام سنجاق‌شده: ${(pinned.body || "پیوست رسانه‌ای").slice(0, 100)}`;
}

// Conversation list search and user discovery.
$("#search-user").addEventListener("input", () => {
  clearTimeout(searchTimer); renderConversations();
  searchTimer = setTimeout(async () => {
    const q = $("#search-user").value.trim(); const box = $("#search-results"); box.innerHTML = "";
    if (q.length < 2) { box.classList.add("hidden"); return; }
    try {
      const { users } = await api(`/api/users?q=${encodeURIComponent(q)}`);
      if (!users.length) { box.classList.remove("hidden"); box.textContent = "کاربری پیدا نشد."; return; }
      box.classList.remove("hidden");
      users.forEach(user => {
        const button = document.createElement("button"); button.className = "search-result";
        button.textContent = `＋  ${user.display_name || user.username} (@${user.username})`;
        button.addEventListener("click", async () => {
          try { const data = await api("/api/conversations", jsonOptions("POST", { username: user.username }));
            $("#search-results").classList.add("hidden"); $("#search-user").value = "";
            await loadConversations(); const item = conversations.find(x => x.id === data.conversationId) || { id: data.conversationId, type: "private", display_name: user.display_name || user.username, other_username: user.username };
            openChat(item);
          } catch (error) { toast(error.message); }
        }); box.append(button);
      });
    } catch (error) { toast(error.message); }
  }, 280);
});
$("#list-filter").addEventListener("click", () => {
  const choices = ["all", "unread", "pinned", "archived"];
  listFilter = choices[(choices.indexOf(listFilter) + 1) % choices.length];
  $("#list-filter").textContent = ({ all: "همه⌄", unread: "خوانده‌نشده⌄", pinned: "سنجاق‌شده⌄", archived: "بایگانی⌄" })[listFilter];
  renderConversations();
});
$("#new-chat").addEventListener("click", () => { $("#search-user").focus(); toast("نام کاربری را جست‌وجو کن."); });
$("#empty-new-chat").addEventListener("click", () => { $("#search-user").focus(); toast("نام کاربری را در نوار جست‌وجو وارد کن."); });

// Contacts directory.
$("#contact-search").addEventListener("input", () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    const q = $("#contact-search").value.trim(); const grid = $("#contact-results"); grid.innerHTML = "";
    if (q.length < 2) { grid.innerHTML = '<div class="directory-empty">برای پیدا کردن افراد، حداقل دو حرف بنویس.</div>'; return; }
    try {
      const { users } = await api(`/api/users?q=${encodeURIComponent(q)}`);
      if (!users.length) { grid.innerHTML = '<div class="directory-empty">نتیجه‌ای پیدا نشد.</div>'; return; }
      users.forEach(user => {
        const card = document.createElement("div"); card.className = "contact-card";
        const avatar = document.createElement("div"); avatar.className = "profile-avatar"; setAvatar(avatar, user.display_name || user.username);
        const meta = document.createElement("div"); meta.className = "contact-meta";
        const name = document.createElement("strong"); name.textContent = user.display_name || user.username;
        const handle = document.createElement("small"); handle.textContent = `@${user.username}`; meta.append(name, handle);
        const button = document.createElement("button"); button.textContent = "پیام دادن";
        button.addEventListener("click", async () => {
          try { const result = await api("/api/conversations", jsonOptions("POST", { username: user.username })); await loadConversations();
            const item = conversations.find(x => x.id === result.conversationId) || { id: result.conversationId, type: "private", display_name: user.display_name || user.username, other_username: user.username };
            setPage("chats"); openChat(item);
          } catch (error) { toast(error.message); }
        }); card.append(avatar, meta, button); grid.append(card);
      });
    } catch (error) { toast(error.message); }
  }, 250);
});

// Personal saved messages.
async function openSaved() {
  try {
    const result = await api("/api/conversations/saved", jsonOptions("POST", {}));
    await loadConversations();
    const item = conversations.find(x => x.id === result.conversationId) || { id: result.conversationId, type: "saved", title: "پیام‌های ذخیره‌شده", display_name: "پیام‌های ذخیره‌شده" };
    setPage("chats"); openChat(item);
  } catch (error) { toast(error.message); }
}
$("#open-saved").addEventListener("click", openSaved);

// Group and channel creation.
function openCreateDialog() { $("#create-error").textContent = ""; $("#create-dialog").showModal(); }
$("#create-collection").addEventListener("click", openCreateDialog);
$("#create-form").addEventListener("submit", async event => {
  event.preventDefault(); const fd = new FormData(event.currentTarget);
  const usernames = String(fd.get("usernames") || "").split(/[،,\s]+/).map(x => x.trim().replace(/^@/, "")).filter(Boolean);
  try {
    const data = await api("/api/conversations/group", jsonOptions("POST", { title: fd.get("title"), usernames, type: fd.get("space-type") }));
    $("#create-dialog").close(); event.currentTarget.reset(); await loadConversations();
    const item = conversations.find(x => x.id === data.conversationId); if (item) openChat(item); else toast("فضا ساخته شد.");
  } catch (error) { $("#create-error").textContent = error.message; }
});

// Message composer, replies, reactions and editing.
$("#send-form").addEventListener("submit", async event => {
  event.preventDefault(); if (!activeConversation) return;
  const body = $("#message-input").value.trim(), file = $("#file-input").files[0];
  if (!body && !file) return;
  if (file && file.size > 25 * 1024 * 1024) { toast("حداکثر حجم فایل در تنظیم فعلی ۲۵ مگابایت است."); return; }
  const form = new FormData(); form.append("body", body); if (file) form.append("file", file); if (replyToId) form.append("replyTo", replyToId);
  const button = $("#send-form button[type=submit]"); button.disabled = true;
  try {
    const { message } = await api(`/api/conversations/${activeConversation}/messages`, { method: "POST", body: form });
    if (message && !$("#messages").querySelector(`[data-message-id="${CSS.escape(message.id)}"]`)) appendMessage(message);
    $("#message-input").value = ""; $("#file-input").value = ""; clearReply(); loadConversations();
    socket?.emit("typing", { conversationId: activeConversation, typing: false });
  } catch (error) { toast(error.message); }
  finally { button.disabled = false; }
});
$("#message-input").addEventListener("input", () => {
  if (!activeConversation) return;
  socket?.emit("typing", { conversationId: activeConversation, typing: true });
  clearTimeout(typingTimer); typingTimer = setTimeout(() => socket?.emit("typing", { conversationId: activeConversation, typing: false }), 1100);
});
$("#file-input").addEventListener("change", event => {
  const file = event.target.files[0]; if (file) toast(`پیوست انتخاب شد: ${file.name}`);
});
function startReply(message) {
  replyToId = message.id; $("#reply-text").textContent = `${message.sender}: ${(message.body || "پیوست رسانه‌ای").slice(0, 80)}`;
  $("#reply-bar").classList.remove("hidden"); $("#message-input").focus();
}
function clearReply() { replyToId = null; $("#reply-bar").classList.add("hidden"); }
$("#cancel-reply").addEventListener("click", clearReply);
$("#messages").addEventListener("click", async event => {
  const bubble = event.target.closest("[data-message-id]"); if (!bubble) return;
  const message = activeMessages.find(item => item.id === bubble.dataset.messageId); if (!message) return;
  const action = event.target.closest("[data-action]")?.dataset.action;
  try {
    if (action === "reply") startReply(message);
    if (action === "react") await api(`/api/messages/${message.id}/reactions`, jsonOptions("POST", { emoji: "❤️" }));
    if (action === "pin") await api(`/api/messages/${message.id}/pin`, jsonOptions("POST", { isPinned: !message.is_pinned }));
    if (action === "edit") {
      const next = prompt("متن ویرایش‌شده پیام:", message.body || "");
      if (next !== null && next.trim()) await api(`/api/messages/${message.id}`, jsonOptions("PATCH", { body: next }));
    }
    if (action === "delete") {
      if (confirm("این پیام حذف شود؟")) await api(`/api/messages/${message.id}`, { method: "DELETE" });
    }
    if (event.target.closest("[data-reaction]")) {
      const emoji = event.target.closest("[data-reaction]").dataset.reaction;
      await api(`/api/messages/${message.id}/reactions`, jsonOptions("POST", { emoji }));
    }
  } catch (error) { toast(error.message); }
});
$("#emoji-toggle").addEventListener("click", () => $("#emoji-picker").classList.toggle("hidden"));
$$("#emoji-picker button").forEach(button => button.addEventListener("click", () => {
  const input = $("#message-input"); input.value += button.textContent; input.focus(); $("#emoji-picker").classList.add("hidden");
}));

// Search inside the currently loaded conversation.
$("#chat-search-toggle").addEventListener("click", () => { $("#chat-search-box").classList.toggle("hidden"); $("#message-search").focus(); });
$("#close-chat-search").addEventListener("click", () => { $("#chat-search-box").classList.add("hidden"); $("#message-search").value = ""; filterMessages(""); });
$("#message-search").addEventListener("input", event => filterMessages(event.target.value.trim().toLowerCase()));
function filterMessages(query) {
  $$("#messages .bubble").forEach(bubble => { bubble.classList.toggle("hidden", Boolean(query) && !bubble.textContent.toLowerCase().includes(query)); });
}

// Per-user conversation preferences.
$("#chat-menu-toggle").addEventListener("click", () => $("#chat-menu").classList.toggle("hidden"));
$("#chat-menu").addEventListener("click", async event => {
  const action = event.target.dataset.chatAction; if (!action || !activeConversation) return;
  const item = conversations.find(conversation => conversation.id === activeConversation); if (!item) return;
  const payload = action === "pin" ? { is_pinned: !item.is_pinned } : action === "mute" ? { is_muted: !item.is_muted } : { is_archived: true };
  try { await api(`/api/conversations/${activeConversation}/preferences`, jsonOptions("PATCH", payload));
    $("#chat-menu").classList.add("hidden"); await loadConversations();
    if (action === "archive") { app.classList.remove("chat-open"); $("#chat-view").classList.add("hidden"); $("#empty-state").classList.remove("hidden"); activeConversation = null; }
    else toast(action === "pin" ? (payload.is_pinned ? "گفت‌وگو سنجاق شد." : "سنجاق برداشته شد.") : (payload.is_muted ? "گفت‌وگو بی‌صدا شد." : "صدای گفت‌وگو فعال شد."));
  } catch (error) { toast(error.message); }
});
$("#chat-pin").addEventListener("click", async () => {
  const item = conversations.find(conversation => conversation.id === activeConversation); if (!item) return;
  try { await api(`/api/conversations/${activeConversation}/preferences`, jsonOptions("PATCH", { is_pinned: !item.is_pinned })); await loadConversations(); toast("وضعیت سنجاق به‌روزرسانی شد."); }
  catch (error) { toast(error.message); }
});

// Profile settings.
$("#profile-form").addEventListener("submit", async event => {
  event.preventDefault();
  try {
    const data = await api("/api/profile", jsonOptions("PATCH", {
      displayName: $("#settings-display-name").value,
      bio: $("#settings-bio").value,
      avatarColor: $("#settings-avatar-color").value
    }));
    me = data.user; showApp(); setPage("settings"); toast("پروفایل ذخیره شد.");
  } catch (error) { toast(error.message); }
});
$("#logout").addEventListener("click", async () => { try { await api("/api/logout", { method: "POST" }); } catch {} socket?.disconnect(); me = null; showAuth(); });
$$("[data-close-dialog]").forEach(button => button.addEventListener("click", () => button.closest("dialog").close()));

// Separate management sign-in: the owner password lives only in Railway variables.
$("#open-admin").addEventListener("click", () => { auth.classList.add("hidden"); adminLogin.classList.remove("hidden"); });
$("#back-auth").addEventListener("click", () => showAuth());
$("#admin-login-form").addEventListener("submit", async event => {
  event.preventDefault(); const fd = new FormData(event.currentTarget); const button = $("#admin-login-form button[type=submit]"); button.disabled = true;
  try { const data = await api("/api/admin/login", jsonOptions("POST", { username: fd.get("username"), password: fd.get("password") })); admin = data.admin; showAdmin(); }
  catch (error) { $("#admin-login-error").textContent = error.message; }
  finally { button.disabled = false; }
});
function hasPermission(name) { return admin?.type === "owner" || (Array.isArray(admin?.permissions) && admin.permissions.includes(name)); }
function showAdmin() {
  auth.classList.add("hidden"); app.classList.add("hidden"); adminLogin.classList.add("hidden"); adminApp.classList.remove("hidden");
  $("#admin-name").textContent = admin?.username || "مدیر";
  $("#admin-role-label").textContent = admin?.type === "owner" ? "مالک اصلی · دسترسی کامل" : "عضو تیم مدیریت";
  $$(".admin-nav-item").forEach(button => {
    const page = button.dataset.adminPage;
    const allowed = page === "staff" ? admin?.type === "owner" : hasPermission(page);
    button.classList.toggle("hidden", !allowed);
  });
  const firstAllowed = ["dashboard", "users", "invites", "messages", "staff", "audit"].find(p => p === "staff" ? admin?.type === "owner" : hasPermission(p)) || "dashboard";
  renderAdminPage(firstAllowed);
}
$$(".admin-nav-item").forEach(button => button.addEventListener("click", () => renderAdminPage(button.dataset.adminPage)));
async function renderAdminPage(page) {
  const allowed = page === "staff" ? admin?.type === "owner" : hasPermission(page);
  if (!allowed) return;
  adminPage = page; $$(".admin-nav-item").forEach(button => button.classList.toggle("active", button.dataset.adminPage === page));
  const titles = { dashboard: "نمای کلی", users: "مدیریت کاربران", invites: "دعوت‌نامه‌ها", messages: "نظارت پیام‌ها", staff: "تیم مدیریت", audit: "گزارش فعالیت" };
  $("#admin-page-title").textContent = titles[page];
  const content = $("#admin-page-content"); content.innerHTML = '<div class="admin-empty">در حال دریافت اطلاعات…</div>';
  try {
    if (page === "dashboard") {
      const { stats } = await api("/api/admin/dashboard");
      content.innerHTML = `<div class="stats-grid">${[
        ["کاربران", stats.users, "حساب‌های ساخته‌شده"], ["گفت‌وگوها", stats.conversations, "فضاهای فعال"], ["پیام‌ها", stats.messages, "پیام‌های ثبت‌شده"], ["آنلاین", stats.online, "اتصال‌های زنده"]
      ].map(([label, value, note]) => `<article class="stat-card"><small>${label}</small><strong>${Number(value).toLocaleString("fa-IR")}</strong><span>${note}</span></article>`).join("")}</div>
      <section class="admin-section-card"><div class="admin-section-head"><div><h3>وضعیت شبکه</h3><p>شاخص‌های لحظه‌ای پایگاه داده و دعوت‌نامه‌ها</p></div></div><div class="stats-grid"><article class="stat-card"><small>دعوت‌نامه‌های فعال</small><strong>${Number(stats.activeInvites).toLocaleString("fa-IR")}</strong><span>هنوز استفاده‌نشده</span></article><article class="stat-card"><small>اعضای تیم مدیریت</small><strong>${Number(stats.activeStaff).toLocaleString("fa-IR")}</strong><span>حساب‌های فعال</span></article></div></section>`;
    } else if (page === "users") {
      content.innerHTML = `<section class="admin-section-card"><div class="admin-section-head"><div><h3>فهرست کاربران</h3><p>امکان مشاهده حساب‌ها و تعلیق دسترسی</p></div><input id="admin-user-search" class="admin-search" placeholder="جست‌وجوی نام کاربری..."></div><div id="admin-users-table" class="admin-table-wrap"></div></section>`;
      await loadAdminUsers();
      $("#admin-user-search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadAdminUsers, 250); });
    } else if (page === "messages") {
      content.innerHTML = `<section class="admin-section-card"><div class="admin-section-head"><div><h3>نظارت پیام‌ها</h3><p>فقط اعضایی که مجوز نظارت دارند محتوای تطبیق‌یافته را می‌بینند.</p></div><input id="admin-message-search" class="admin-search" placeholder="جست‌وجوی متن یا نام کاربری..."></div><div id="admin-messages-table" class="admin-table-wrap"></div></section>`;
      await loadAdminMessages();
      $("#admin-message-search").addEventListener("input", () => { clearTimeout(searchTimer); searchTimer = setTimeout(loadAdminMessages, 300); });
    } else if (page === "invites") {
      content.innerHTML = `<section class="admin-section-card"><div class="admin-section-head"><div><h3>کدهای دعوت</h3><p>کدها یک‌بارمصرف هستند و فقط با زمان اعتبار محدود ساخته می‌شوند.</p></div><button id="admin-new-invite" class="admin-primary">＋ ساخت کد دعوت</button></div><div id="admin-invites-table" class="admin-table-wrap"></div></section>`;
      $("#admin-new-invite").addEventListener("click", () => $("#invite-dialog").showModal());
      await loadAdminInvites();
    } else if (page === "staff") {
      content.innerHTML = `<section class="admin-section-card"><div class="admin-section-head"><div><h3>تعریف عضو جدید تیم</h3><p>هر حساب فقط دسترسی‌هایی را می‌بیند که مالک اصلی انتخاب کند.</p></div></div>
        <form id="staff-create-form"><div class="admin-form-grid"><label class="field"><span>نام کاربری مدیریتی</span><input name="username" required minlength="3" maxlength="24" placeholder="مثلاً moderator_1"></label><label class="field"><span>رمز اختصاصی (حداقل ۱۴ کاراکتر)</span><input name="password" type="password" required minlength="14" maxlength="72" placeholder="رمز غیرتکراری و قوی"></label></div>
        <div class="permission-grid">${[["dashboard","نمای کلی"],["users","کاربران"],["invites","دعوت‌نامه‌ها"],["messages","نظارت پیام‌ها"],["audit","گزارش فعالیت"]].map(([value,label]) => `<label class="permission-item"><input type="checkbox" name="permissions" value="${value}"><span>${label}</span></label>`).join("")}</div><button class="admin-primary" type="submit">ساخت حساب مدیریتی</button><p id="staff-create-error" class="form-error"></p></form></section>
        <section class="admin-section-card"><div class="admin-section-head"><div><h3>اعضای تیم فعلی</h3><p>فعال یا غیرفعال‌کردن و ویرایش سطح دسترسی</p></div></div><div id="admin-staff-table" class="admin-table-wrap"></div></section>`;
      $("#staff-create-form").addEventListener("submit", createStaff);
      await loadStaff();
    } else if (page === "audit") {
      const { entries } = await api("/api/admin/audit");
      content.innerHTML = `<section class="admin-section-card"><div class="admin-section-head"><div><h3>آخرین فعالیت‌های مدیریتی</h3><p>ثبت عملیات حساس برای پیگیری و بررسی</p></div></div><div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>مدیر</th><th>عملیات</th><th>هدف</th><th>زمان</th></tr></thead><tbody>${entries.map(x => `<tr><td>${esc(x.actor)}</td><td>${esc(x.action)}</td><td>${esc(x.target || "—")}</td><td>${new Date(x.created_at).toLocaleString("fa-IR")}</td></tr>`).join("") || '<tr><td colspan="4" class="admin-empty">هنوز گزارشی ثبت نشده است.</td></tr>'}</tbody></table></div></section>`;
    }
  } catch (error) { content.innerHTML = `<div class="admin-empty">${esc(error.message)}</div>`; }
}
async function loadAdminUsers() {
  const query = $("#admin-user-search")?.value || "";
  const { users } = await api(`/api/admin/users?q=${encodeURIComponent(query)}`);
  const table = $("#admin-users-table"); if (!table) return;
  table.innerHTML = `<table class="admin-table"><thead><tr><th>کاربر</th><th>نقش</th><th>وضعیت</th><th>آخرین حضور</th><th>اقدام</th></tr></thead><tbody>${users.map(user => `<tr><td>@${esc(user.username)}${user.display_name ? `<br><small>${esc(user.display_name)}</small>` : ""}</td><td>${esc(user.role)}</td><td><span class="status-tag${user.is_banned ? " off" : ""}">${user.is_banned ? "محدود" : "فعال"}</span></td><td>${user.last_seen_at ? new Date(user.last_seen_at).toLocaleString("fa-IR") : "—"}</td><td><button class="admin-action${user.is_banned ? "" : " danger"}" data-user-id="${user.id}" data-ban="${!user.is_banned}">${user.is_banned ? "رفع محدودیت" : "تعلیق"}</button></td></tr>`).join("") || '<tr><td colspan="5" class="admin-empty">کاربری پیدا نشد.</td></tr>'}</tbody></table>`;
  $$("[data-user-id]", table).forEach(button => button.addEventListener("click", async () => {
    if (!confirm(button.dataset.ban === "true" ? "دسترسی این کاربر تعلیق شود؟" : "محدودیت کاربر برداشته شود؟")) return;
    try { await api(`/api/admin/users/${button.dataset.userId}`, jsonOptions("PATCH", { isBanned: button.dataset.ban === "true" })); await loadAdminUsers(); }
    catch (error) { toast(error.message); }
  }));
}
async function loadAdminInvites() {
  const { invites } = await api("/api/admin/invites"); const table = $("#admin-invites-table"); if (!table) return;
  table.innerHTML = `<table class="admin-table"><thead><tr><th>شناسه</th><th>وضعیت</th><th>انقضا</th><th>ایجاد</th><th>اقدام</th></tr></thead><tbody>${invites.map(invite => `<tr><td>${esc(invite.id.slice(0, 8))}…</td><td><span class="status-tag${invite.used || invite.expired ? " off" : ""}">${invite.used ? "استفاده‌شده" : invite.expired ? "منقضی" : "فعال"}</span></td><td>${new Date(invite.expires_at).toLocaleString("fa-IR")}</td><td>${new Date(invite.created_at).toLocaleString("fa-IR")}</td><td>${!invite.used && !invite.expired ? `<button class="admin-action danger" data-revoke-invite="${invite.id}">لغو</button>` : "—"}</td></tr>`).join("") || '<tr><td colspan="5" class="admin-empty">کدی ساخته نشده است.</td></tr>'}</tbody></table>`;
  $$('[data-revoke-invite]', table).forEach(button => button.addEventListener("click", async () => {
    try { await api(`/api/admin/invites/${button.dataset.revokeInvite}`, { method: "DELETE" }); await loadAdminInvites(); toast("کد دعوت لغو شد."); }
    catch (error) { toast(error.message); }
  }));
}
async function createStaff(event) {
  event.preventDefault(); const fd = new FormData(event.currentTarget); const permissions = fd.getAll("permissions");
  try {
    await api("/api/admin/staff", jsonOptions("POST", { username: fd.get("username"), password: fd.get("password"), permissions }));
    event.currentTarget.reset(); $("#staff-create-error").textContent = ""; await loadStaff(); toast("حساب مدیریتی ساخته شد.");
  } catch (error) { $("#staff-create-error").textContent = error.message; }
}
async function loadStaff() {
  const { staff } = await api("/api/admin/staff"); const table = $("#admin-staff-table"); if (!table) return;
  table.innerHTML = `<table class="admin-table"><thead><tr><th>شناسه</th><th>دسترسی‌ها</th><th>وضعیت</th><th>عملیات</th></tr></thead><tbody>${staff.map(person => `<tr><td>@${esc(person.username)}</td><td>${(person.permissions || []).map(esc).join("، ") || "بدون دسترسی"}</td><td><span class="status-tag${person.is_active ? "" : " off"}">${person.is_active ? "فعال" : "غیرفعال"}</span></td><td><button class="admin-action" data-edit-staff="${person.id}" data-permissions='${JSON.stringify(person.permissions || [])}'>دسترسی‌ها</button> <button class="admin-action" data-staff-id="${person.id}" data-active="${!person.is_active}">${person.is_active ? "غیرفعال‌سازی" : "فعال‌سازی"}</button></td></tr>`).join("") || '<tr><td colspan="4" class="admin-empty">هنوز عضوی برای تیم تعریف نشده است.</td></tr>'}</tbody></table>`;
  $$('[data-staff-id]', table).forEach(button => button.addEventListener("click", async () => {
    try { await api(`/api/admin/staff/${button.dataset.staffId}`, jsonOptions("PATCH", { isActive: button.dataset.active === "true" })); await loadStaff(); }
    catch (error) { toast(error.message); }
  }));
  $$('[data-edit-staff]', table).forEach(button => button.addEventListener("click", () => {
    const permissions = JSON.parse(button.dataset.permissions || "[]");
    $("#staff-edit-id").value = button.dataset.editStaff;
    $$("#staff-edit-form input[name=permissions]").forEach(input => { input.checked = permissions.includes(input.value); });
    $("#staff-edit-dialog").showModal();
  }));
}
$("#staff-edit-form").addEventListener("submit", async event => {
  event.preventDefault();
  const id = $("#staff-edit-id").value;
  const permissions = new FormData(event.currentTarget).getAll("permissions");
  try { await api(`/api/admin/staff/${id}`, jsonOptions("PATCH", { permissions })); $("#staff-edit-dialog").close(); await loadStaff(); toast("سطح دسترسی به‌روزرسانی شد."); }
  catch (error) { toast(error.message); }
});
async function loadAdminMessages() {
  const query = $("#admin-message-search")?.value || "";
  const { messages } = await api(`/api/admin/messages?q=${encodeURIComponent(query)}`);
  const table = $("#admin-messages-table"); if (!table) return;
  table.innerHTML = `<table class="admin-table"><thead><tr><th>فرستنده</th><th>گفت‌وگو</th><th>متن</th><th>زمان</th><th>اقدام</th></tr></thead><tbody>${messages.map(message => `<tr><td>@${esc(message.username)}</td><td>${esc(message.conversation_title || message.conversation_type)}</td><td>${esc(message.body || "[پیوست]").slice(0, 100)}</td><td>${new Date(message.created_at).toLocaleString("fa-IR")}</td><td><button class="admin-action danger" data-moderate-message="${message.id}">حذف پیام</button></td></tr>`).join("") || '<tr><td colspan="5" class="admin-empty">پیامی پیدا نشد.</td></tr>'}</tbody></table>`;
  $$('[data-moderate-message]', table).forEach(button => button.addEventListener("click", async () => {
    if (!confirm("این پیام از دید همه اعضا حذف شود؟")) return;
    try { await api(`/api/admin/messages/${button.dataset.moderateMessage}`, { method: "DELETE" }); await loadAdminMessages(); toast("پیام حذف شد."); }
    catch (error) { toast(error.message); }
  }));
}
$("#generate-invite").addEventListener("click", async () => {
  try {
    const data = await api("/api/admin/invites", jsonOptions("POST", { days: Number($("#invite-days").value) }));
    $("#invite-code").textContent = data.invite; $("#invite-code").classList.remove("hidden"); $("#copy-invite").classList.remove("hidden");
    if (adminPage === "invites") loadAdminInvites();
  } catch (error) { toast(error.message); }
});
$("#copy-invite").addEventListener("click", async () => {
  try { await navigator.clipboard.writeText($("#invite-code").textContent); toast("کد دعوت کپی شد."); }
  catch { toast("مرورگر اجازه کپی خودکار نداد؛ کد را انتخاب و کپی کن."); }
});
$("#admin-logout").addEventListener("click", async () => {
  try { await api("/api/admin/logout", { method: "POST" }); } catch {}
  admin = null; showAuth();
});

// TV/desktop keyboard navigation: the app remains operable with a remote or keyboard.
document.addEventListener("keydown", event => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
    event.preventDefault();
    if (!app.classList.contains("hidden")) { setPage("chats"); $("#search-user").focus(); }
  }
  if (event.key === "Escape") {
    $$("dialog[open]").forEach(dialog => dialog.close());
    $("#chat-menu").classList.add("hidden"); $("#emoji-picker").classList.add("hidden");
  }
});
window.addEventListener("resize", () => {
  if (!app.classList.contains("hidden")) {
    const isMobile = window.matchMedia("(max-width: 760px)").matches;
    app.classList.toggle("mobile-directory", isMobile && currentPage !== "chats");
    if (!isMobile) app.classList.remove("chat-open", "mobile-directory");
  }
});
if ("serviceWorker" in navigator) navigator.serviceWorker.register("/sw.js").catch(() => {});
boot();
