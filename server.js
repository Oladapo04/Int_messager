require("dotenv").config();

const express = require("express");
const cors = require("cors");
const http = require("http");
const path = require("path");
const multer = require("multer");
const bcrypt = require("bcryptjs");
const jwt = require("jsonwebtoken");
const crypto = require("crypto");
const notificationService = require("./server/services/notificationService");
const { recoverAccounts } = require("./server/services/accountRecovery");

const cloudinary = require("cloudinary").v2;
const { CloudinaryStorage } = require("multer-storage-cloudinary");

const { Server } = require("socket.io");
const mongoose = require("mongoose");
const webPush = require("web-push");

cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});
function sanitizeFileName(name = "file") {
  return name
    .replace(/\.[^/.]+$/, "")
    .replace(/[^a-zA-Z0-9-_]/g, "_")
    .replace(/_+/g, "_")
    .slice(0, 60);
}

const storage = new CloudinaryStorage({
  cloudinary,
  params: async (req, file) => {
    const originalName = file.originalname || "file";

    const safeName = sanitizeFileName(originalName);

    const isImage = file.mimetype.startsWith("image/");
    const isAudio = file.mimetype.startsWith("audio/");
    const isVideo = file.mimetype.startsWith("video/");

    let resourceType = "raw";

    if (isImage) resourceType = "image";
    if (isAudio || isVideo) resourceType = "video";

    return {
      folder: "int-messager",
      resource_type: resourceType,
      public_id: `${Date.now()}_${safeName}`,
      overwrite: false,
      invalidate: true,
      use_filename: false,
      unique_filename: true,
    };
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 1024 * 1024 * 1024,
  },
  fileFilter: (req, file, cb) => {
    if (!file.mimetype) {
      return cb(new Error("Invalid file type"));
    }

    cb(null, true);
  },
});

const app = express();

app.use(cors());
app.use(express.json({ limit: "1gb" }));
app.use(express.urlencoded({ extended: true, limit: "1gb" }));

const PORT = process.env.PORT || 3001;
const MONGODB_URI =
  process.env.MONGODB_URI || "mongodb://127.0.0.1:27017/int_messager";

const VAPID_PUBLIC_KEY = process.env.VAPID_PUBLIC_KEY || "";
const VAPID_PRIVATE_KEY = process.env.VAPID_PRIVATE_KEY || "";
const VAPID_SUBJECT = process.env.VAPID_SUBJECT || "mailto:admin@example.com";
// Never fall back to a value that is written in the source: anyone who knows it can forge a sign-in.
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(48).toString("hex");
if (!process.env.JWT_SECRET) {
  console.warn("JWT_SECRET is not set. Using a temporary secret, so everyone is signed out when the server restarts.");
}
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || "30d";
// Render provides RENDER_EXTERNAL_URL, so emailed links work there without any setup.
// The address never comes from the request, because a visitor can forge that.
const APP_BASE_URL = String(
  process.env.APP_BASE_URL || process.env.RENDER_EXTERNAL_URL || `http://localhost:${PORT}`
).trim().replace(/\/+$/, "");
// Reset links are only shown on screen when the server runs on a developer's own computer.
const SHOW_DEVELOPMENT_RESET_LINKS = process.env.NODE_ENV !== "production" && !process.env.RENDER;
const PASSWORD_RESET_EXPIRES_MINUTES = Math.max(5, Number(process.env.PASSWORD_RESET_EXPIRES_MINUTES || 20));
const ADMIN_EMAILS_RAW = process.env.ADMIN_EMAILS || "";

if (VAPID_PUBLIC_KEY && VAPID_PRIVATE_KEY) {
  webPush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY);
}
const MAX_FILE_SIZE = 1024 * 1024 * 1024;
const CALL_RING_TIMEOUT_MS = 30000; // 30 seconds before an unanswered call is marked missed
const ALLOWED_REACTIONS = ["❤️", "👍", "😂", "😮", "😢", "🙏", "🔥", "🎉", "👏", "💯", "😆", "😎", "🤔", "😡", "💔", "✅", "👀", "🙌"];

/* =========================
   SAFE CALL STATE
========================= */

const callRooms = Object.create(null);
const profileSockets = Object.create(null);

function ensureCallRoom(roomSlug) {
  if (!roomSlug) return null;

  if (!callRooms[roomSlug]) {
    callRooms[roomSlug] = {
      participants: {},
      timeoutId: null,
      answered: false,
      callType: "audio",
      callLogId: null,
    };
  }

  return callRooms[roomSlug];
}

function getCallParticipants(roomSlug) {
  return Object.values(callRooms[roomSlug]?.participants || {});
}

function rememberSocketProfile(socket, profileId) {
  if (!socket || !profileId) return;

  const nextProfileId = String(profileId);
  const previousProfileId = socket.data?.profileId ? String(socket.data.profileId) : "";

  if (previousProfileId && previousProfileId !== nextProfileId && profileSockets[previousProfileId]) {
    profileSockets[previousProfileId].delete(socket.id);
    if (!profileSockets[previousProfileId].size) delete profileSockets[previousProfileId];
  }

  socket.data.profileId = nextProfileId;
  if (!profileSockets[nextProfileId]) profileSockets[nextProfileId] = new Set();
  profileSockets[nextProfileId].add(socket.id);
}

function forgetSocketProfile(socket) {
  const profileId = socket?.data?.profileId ? String(socket.data.profileId) : "";
  if (!profileId || !profileSockets[profileId]) return;

  profileSockets[profileId].delete(socket.id);
  if (!profileSockets[profileId].size) delete profileSockets[profileId];
}

/* =========================
   SOCKET IDENTITY
   A live connection belongs to the account in its verified sign-in token.
   IDs sent inside events are never used to decide who is acting.
========================= */

function socketAuthError(message = "Sign in required") {
  const error = new Error(message);
  error.data = { code: "AUTH_REQUIRED" };
  return error;
}

async function authenticateSocket(socket) {
  const token = socket.handshake.auth?.token;
  const payload = typeof token === "string" ? verifyAuthToken(token) : null;
  if (!payload?.profileId) throw socketAuthError();

  if (payload.sessionId) {
    const authSession = await AuthSession.findOne({
      sessionId: String(payload.sessionId),
      profileId: payload.profileId,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    }).lean();
    if (!authSession) throw socketAuthError("This device session has expired");
  }

  const profile = await Profile.findById(payload.profileId).select("accountStatus").lean();
  if (!profile) throw socketAuthError("Account no longer exists");
  if ((profile.accountStatus || "active") === "suspended") {
    throw socketAuthError("This account has been suspended");
  }

  return {
    profileId: String(profile._id),
    sessionId: payload.sessionId ? String(payload.sessionId) : "",
    expiresAtMs: payload.exp ? payload.exp * 1000 : 0,
  };
}

// Closes the connection when its token runs out. Long waits are split because
// setTimeout cannot hold more than about 24 days.
function disconnectWhenTokenExpires(socket) {
  const { expiresAtMs } = socket.data;
  if (!expiresAtMs) return;
  const remaining = expiresAtMs - Date.now();
  if (remaining <= 0) {
    socket.disconnect(true);
    return;
  }
  socket.data.expiryTimer = setTimeout(
    () => disconnectWhenTokenExpires(socket),
    Math.min(remaining, 24 * 60 * 60 * 1000)
  );
  socket.data.expiryTimer.unref?.();
}

function disconnectProfileSockets(profileId, shouldDisconnect = () => true) {
  [...(profileSockets[String(profileId)] || [])].forEach((socketId) => {
    const target = io.sockets.sockets.get(socketId);
    if (target && shouldDisconnect(target.data.sessionId)) target.disconnect(true);
  });
}

async function getSocketProfile(socket) {
  const profile = await Profile.findById(socket.data.profileId);
  if (!profile || (profile.accountStatus || "active") === "suspended") return null;
  return profile;
}

// Returns the signed-in profile and the room, or null when this connection may not use the room.
// The string check matters: an object such as { $ne: null } would act as a database query.
async function authorizeSocketRoom(socket, roomSlug) {
  if (typeof roomSlug !== "string" || !roomSlug) return null;

  const profile = await getSocketProfile(socket);
  if (!profile) return null;

  let room = await Room.findOne({ slug: roomSlug });
  if (!room && roomSlug === "general") room = await ensurePublicRoom("general");
  if (!room || !profileCanAccessRoom(profile, room)) return null;

  return { profile, room };
}

function socketsShareCall(socketIdA, socketIdB) {
  return Object.values(callRooms).some(
    (room) => room.participants[socketIdA] && room.participants[socketIdB]
  );
}

async function notifyIncomingCall(socket, roomSlug, profileId, name, ioInstance, callType = "audio") {
  if (!roomSlug) return;

  const payload = {
    roomSlug,
    fromSocketId: socket.id,
    profileId: profileId || null,
    name: name || "User",
    callType: callType === "video" ? "video" : "audio",
  };

  const room = await Room.findOne({ slug: roomSlug }).lean();
  if (!room) return;

  // Public General remains broadcast. Private/direct and managed groups only notify members.
  if (!room.isDirect && !room.isGroup) {
    socket.broadcast.emit("call:incoming", payload);
    return;
  }

  const participants = Array.isArray(room.participants) ? room.participants : [];
  participants.forEach((participantId) => {
    const participantKey = String(participantId);
    if (participantKey === String(profileId || "")) return;

    const socketIds = profileSockets[participantKey];
    if (!socketIds) return;

    socketIds.forEach((socketId) => {
      if (socketId !== socket.id) ioInstance.to(socketId).emit("call:incoming", payload);
    });
  });
}


async function resolveProfileDisplayName(profileId, fallback = "User") {
  if (!profileId) return fallback || "User";
  try {
    const profile = await Profile.findById(profileId).select("displayName").lean();
    return profile?.displayName || fallback || "User";
  } catch (error) {
    return fallback || "User";
  }
}

function getCallState(roomSlug) {
  const participants = getCallParticipants(roomSlug);
  return {
    roomSlug,
    active: participants.length > 0,
    callType: callRooms[roomSlug]?.callType || "audio",
    participants,
  };
}

function emitCallState(roomSlug, ioInstance) {
  ioInstance.to(roomSlug).emit("call:state", getCallState(roomSlug));
  ioInstance.emit("rooms_updated");
}

async function endCallRoom(roomSlug, ioInstance, reason = "ended", statusOverride = null) {
  const room = callRooms[roomSlug];
  if (!room) return;

  if (room.timeoutId) {
    clearTimeout(room.timeoutId);
    room.timeoutId = null;
  }

  const endedPayload = { roomSlug, reason };
  ioInstance.to(`call_${roomSlug}`).emit("call:ended", endedPayload);
  // Also notify users who only had an incoming-call popup and had not joined the call room yet.
  ioInstance.emit("call:ended", endedPayload);

  Object.keys(room.participants || {}).forEach((socketId) => {
    const participantSocket = ioInstance.sockets.sockets.get(socketId);
    if (participantSocket) participantSocket.leave(`call_${roomSlug}`);
  });

  await finishCallLog(roomSlug, statusOverride);
  delete callRooms[roomSlug];
  emitCallState(roomSlug, ioInstance);
  ioInstance.emit("calls_updated");
}

async function removeCallParticipant(socket, roomSlug, ioInstance) {
  const room = callRooms[roomSlug];
  if (!room?.participants?.[socket.id]) return;

  const participantCountBeforeLeave = Object.keys(room.participants || {}).length;

  delete room.participants[socket.id];

  socket.leave(`call_${roomSlug}`);

  socket.to(`call_${roomSlug}`).emit("call:user-left", {
    socketId: socket.id,
  });

  try {
    const dbRoom = await Room.findOne({ slug: roomSlug }).lean();

    // Private calls are one-to-one: if either user leaves, end for both.
    // Group/general calls must continue when one participant leaves.
    if (roomSlug !== "general" && participantCountBeforeLeave > 1) {
      await endCallRoom(roomSlug, ioInstance, "private-peer-left");
      return;
    }
  } catch (error) {
    console.error("direct call end check error:", error);
  }

  ioInstance.to(`call_${roomSlug}`).emit("call:participants", {
    roomSlug,
    participants: getCallParticipants(roomSlug),
  });

  if (!Object.keys(room.participants).length) {
    if (room.timeoutId) {
      clearTimeout(room.timeoutId);
      room.timeoutId = null;
    }
    await finishCallLog(roomSlug);
    delete callRooms[roomSlug];
    ioInstance.emit("call:ended", { roomSlug, reason: "caller-left-before-answer" });
    ioInstance.emit("calls_updated");
  }

  emitCallState(roomSlug, ioInstance);
}

/* =========================
   DATABASE
========================= */

async function connectDB() {
  await mongoose.connect(MONGODB_URI);
  console.log("MongoDB connected");
}

const roomSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    slug: { type: String, required: true, unique: true, trim: true },
    isDirect: { type: Boolean, default: false },
    isSaved: { type: Boolean, default: false, index: true },
    isGroup: { type: Boolean, default: false, index: true },
    groupAvatarUrl: { type: String, default: "" },
    ownerProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", default: null, index: true },
    groupAdmins: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    participants: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    lastMessageText: { type: String, default: "" },
    lastMessageAt: { type: Date, default: null },
    disappearingSeconds: { type: Number, enum: [0, 86400, 604800, 7776000], default: 0 },
  },
  { timestamps: true }
);

const messageTypeEnum = ["text", "file", "audio"];

const messageSchema = new mongoose.Schema(
  {
    roomSlug: { type: String, required: true, index: true },
    sender: { type: String, required: true, trim: true },
    senderProfileId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Profile",
      default: null,
    },
    type: { type: String, enum: messageTypeEnum, default: "text" },
    content: { type: String, required: true },
    isEncrypted: { type: Boolean, default: false },
    fileName: { type: String, default: "" },
    fileUrl: { type: String, default: "" },
    fileSize: { type: Number, default: 0 },
    mimeType: { type: String, default: "" },
    encryptedFile: { type: Boolean, default: false },

    replyTo: {
      messageId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Message",
        default: null,
      },
      sender: { type: String, default: "" },
      content: { type: String, default: "" },
      type: { type: String, enum: messageTypeEnum, default: "text" },
      fileName: { type: String, default: "" },
    },

    // Set when the message answers a status. Holds its own copy, because the
    // status itself is removed after 24 hours.
    statusReply: {
      statusId: { type: mongoose.Schema.Types.ObjectId, ref: "StatusUpdate", default: null },
      ownerProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", default: null },
      ownerName: { type: String, default: "" },
      type: { type: String, enum: ["text", "image"], default: "text" },
      text: { type: String, default: "" },
      mediaUrl: { type: String, default: "" },
      isDeleted: { type: Boolean, default: false },
    },

    forwardedFrom: {
      sender: { type: String, default: "" },
      roomSlug: { type: String, default: "" },
    },

    reactions: {
      type: Map,
      of: [String],
      default: {},
    },

    starredBy: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    pinned: { type: Boolean, default: false },
    pinnedAt: { type: Date, default: null },
    pinnedBy: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", default: null },

    isDeleted: { type: Boolean, default: false },
    deletedAt: { type: Date, default: null },
    isEdited: { type: Boolean, default: false },
    editedAt: { type: Date, default: null },
    hiddenFor: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    expiresAt: { type: Date, default: null, index: true },
    scheduledMessageId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "ScheduledMessage",
      unique: true,
      sparse: true,
      index: true,
    },

    status: {
      type: String,
      enum: ["sent", "delivered", "seen"],
      default: "sent",
    },
  },
  { timestamps: true }
);

messageSchema.set("toObject", { flattenMaps: true });
messageSchema.set("toJSON", { flattenMaps: true });

const profileSchema = new mongoose.Schema(
  {
    installId: {
      type: String,
      unique: true,
      sparse: true,
      index: true,
      trim: true,
    },
    email: { type: String, unique: true, sparse: true, index: true, lowercase: true, trim: true },
    phone: { type: String, unique: true, sparse: true, index: true, trim: true },
    passwordHash: { type: String, default: "" },
    accountVerified: { type: Boolean, default: true },
    role: { type: String, enum: ["user", "admin"], default: "user", index: true },
    accountStatus: { type: String, enum: ["active", "suspended"], default: "active", index: true },
    suspendedAt: { type: Date, default: null },
    suspendedReason: { type: String, default: "", trim: true },
    lastLoginAt: { type: Date, default: null },
    lastSeenAt: { type: Date, default: null, index: true },
    passwordResetTokenHash: { type: String, default: "", select: false },
    passwordResetExpiresAt: { type: Date, default: null, select: false },
    passwordResetRequestedAt: { type: Date, default: null },
    passwordResetSource: { type: String, default: "", select: false },
    passwordChangedAt: { type: Date, default: null },
    displayName: { type: String, default: "", trim: true },
    profileStatus: { type: String, default: "Available now", trim: true },
    avatarUrl: { type: String, default: "" },
    nameLocked: { type: Boolean, default: false },
    activeChat: { type: Boolean, default: false },
    username: { type: String, unique: true, sparse: true, index: true, lowercase: true, trim: true },
    pinnedRooms: { type: [String], default: [] },
    archivedRooms: { type: [String], default: [] },
    mutedRooms: { type: [String], default: [] },
    manuallyUnreadRooms: { type: [String], default: [] },
    keepArchivedOnNewMessage: { type: Boolean, default: true },
    savedContacts: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    favoriteContacts: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    blockedProfiles: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    lastSeenPrivacy: { type: String, enum: ["everyone", "contacts", "nobody"], default: "everyone" },
    onlinePrivacy: { type: String, enum: ["everyone", "same_as_last_seen", "nobody"], default: "everyone" },
    profilePhotoPrivacy: { type: String, enum: ["everyone", "contacts", "nobody"], default: "everyone" },
    readReceipts: { type: Boolean, default: true },
    pushSubscriptions: {
      type: [Object],
      default: [],
    },
  },
  { timestamps: true }
);

const Room = mongoose.model("Room", roomSchema);
const Message = mongoose.model("Message", messageSchema);
const Profile = mongoose.model("Profile", profileSchema);

const statusUpdateSchema = new mongoose.Schema(
  {
    ownerProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
    type: { type: String, enum: ["text", "image"], default: "text", index: true },
    text: { type: String, default: "", trim: true },
    mediaUrl: { type: String, default: "" },
    mimeType: { type: String, default: "" },
    viewers: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    expiresAt: { type: Date, required: true },
  },
  { timestamps: true }
);
statusUpdateSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });
statusUpdateSchema.index({ ownerProfileId: 1, createdAt: -1 });
const StatusUpdate = mongoose.model("StatusUpdate", statusUpdateSchema);

const scheduledMessageSchema = new mongoose.Schema(
  {
    roomSlug: { type: String, required: true, index: true, trim: true },
    senderProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
    senderName: { type: String, required: true, trim: true },
    content: { type: String, required: true, trim: true },
    replyTo: { type: Object, default: null },
    sendAt: { type: Date, required: true, index: true },
    status: { type: String, enum: ["pending", "processing", "sent", "cancelled", "failed"], default: "pending", index: true },
    processingAt: { type: Date, default: null },
    sentAt: { type: Date, default: null },
    cancelledAt: { type: Date, default: null },
    failureReason: { type: String, default: "" },
    deliveredMessageId: { type: mongoose.Schema.Types.ObjectId, ref: "Message", default: null },
  },
  { timestamps: true }
);
scheduledMessageSchema.index({ senderProfileId: 1, status: 1, sendAt: 1 });
scheduledMessageSchema.index({ status: 1, sendAt: 1 });
const ScheduledMessage = mongoose.model("ScheduledMessage", scheduledMessageSchema);

const sessionSchema = new mongoose.Schema({
  sessionId: { type: String, required: true, unique: true, index: true },
  profileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
  deviceName: { type: String, default: "Unknown device" },
  browser: { type: String, default: "" },
  userAgent: { type: String, default: "" },
  ipAddress: { type: String, default: "" },
  lastActiveAt: { type: Date, default: Date.now },
  expiresAt: { type: Date, required: true, index: { expires: 0 } },
  revokedAt: { type: Date, default: null },
}, { timestamps: true });
const AuthSession = mongoose.model("AuthSession", sessionSchema);

const adminAuditSchema = new mongoose.Schema({
  actorProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
  actorName: { type: String, default: "Administrator" },
  actorEmail: { type: String, default: "" },
  action: { type: String, required: true, index: true },
  targetProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", default: null, index: true },
  targetName: { type: String, default: "" },
  targetEmail: { type: String, default: "" },
  details: { type: Object, default: {} },
  ipAddress: { type: String, default: "" },
}, { timestamps: true });
adminAuditSchema.index({ createdAt: -1 });
const AdminAudit = mongoose.model("AdminAudit", adminAuditSchema);


const callLogSchema = new mongoose.Schema(
  {
    roomSlug: { type: String, required: true, index: true },
    title: { type: String, default: "" },
    isDirect: { type: Boolean, default: false },
    callerProfileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", default: null },
    callerName: { type: String, default: "" },
    participantProfileIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    missedProfileIds: [{ type: mongoose.Schema.Types.ObjectId, ref: "Profile" }],
    startedAt: { type: Date, default: Date.now },
    endedAt: { type: Date, default: null },
    durationSeconds: { type: Number, default: 0 },
    answeredAt: { type: Date, default: null },
    callType: { type: String, enum: ["audio", "video"], default: "audio" },
    status: { type: String, enum: ["active", "answered", "missed", "rejected"], default: "active" },
  },
  { timestamps: true }
);

const CallLog = mongoose.model("CallLog", callLogSchema);
const chatClearSchema = new mongoose.Schema({
  roomSlug: { type: String, required: true, index: true },
  profileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
  clearedAt: { type: Date, default: Date.now },
}, { timestamps: true });
chatClearSchema.index({ roomSlug: 1, profileId: 1 }, { unique: true });
const ChatClear = mongoose.model("ChatClear", chatClearSchema);

const hiddenChatSchema = new mongoose.Schema({
  roomSlug: { type: String, required: true, index: true },
  profileId: { type: mongoose.Schema.Types.ObjectId, ref: "Profile", required: true, index: true },
  hiddenAt: { type: Date, default: Date.now },
}, { timestamps: true });
hiddenChatSchema.index({ roomSlug: 1, profileId: 1 }, { unique: true });
const HiddenChat = mongoose.model("HiddenChat", hiddenChatSchema);


async function startCallLog(roomSlug, profileId, name, callType = "audio") {
  const room = await Room.findOne({ slug: roomSlug }).lean();
  const isGeneralCall = roomSlug === "general";
  const participants = isGeneralCall
    ? Object.keys(profileSockets)
    : (Array.isArray(room?.participants) ? room.participants : []);
  const missedProfileIds = participants.filter((id) => String(id) !== String(profileId || ""));
  const log = await CallLog.create({
    roomSlug,
    title: isGeneralCall ? "General" : (room?.name || roomSlug),
    isDirect: !isGeneralCall,
    callerProfileId: profileId || null,
    callerName: name || "User",
    callType: callType === "video" ? "video" : "audio",
    participantProfileIds: profileId ? [profileId] : [],
    missedProfileIds,
    startedAt: new Date(),
    status: "active",
  });
  const callRoom = ensureCallRoom(roomSlug);
  if (callRoom) callRoom.callLogId = log._id;
  return log;
}

async function markCallAnswered(roomSlug, profileId) {
  const room = callRooms[roomSlug];
  if (!room?.callLogId || !profileId) return null;

  const log = await CallLog.findById(room.callLogId);
  if (!log) return null;

  if (!log.answeredAt) log.answeredAt = new Date();
  if (!log.participantProfileIds.some((id) => String(id) === String(profileId))) {
    log.participantProfileIds.push(profileId);
  }
  log.missedProfileIds = (log.missedProfileIds || []).filter((id) => String(id) !== String(profileId));
  log.status = "answered";
  await log.save();
  return log.answeredAt;
}

async function finishCallLog(roomSlug, statusOverride) {
  const room = callRooms[roomSlug];
  if (!room?.callLogId) return;
  const log = await CallLog.findById(room.callLogId);
  if (!log || log.endedAt) return;
  const endedAt = new Date();
  log.endedAt = endedAt;
  if (statusOverride) {
    log.status = statusOverride;
    log.durationSeconds = log.answeredAt
      ? Math.max(0, Math.round((endedAt.getTime() - new Date(log.answeredAt).getTime()) / 1000))
      : 0;
  } else if (log.missedProfileIds?.length && (!log.participantProfileIds || log.participantProfileIds.length <= 1)) {
    log.status = "missed";
    log.durationSeconds = 0;
  } else {
    log.status = "answered";
    const durationStart = log.answeredAt || log.startedAt;
    log.durationSeconds = Math.max(0, Math.round((endedAt.getTime() - new Date(durationStart).getTime()) / 1000));
  }
  await log.save();
  if (log.status === "missed") {
    notifyMissedCallPush(log.toObject ? log.toObject() : log).catch((error) =>
      console.warn("missed call push failed:", error?.message || error)
    );
  }
}

/* =========================
   HELPERS
========================= */

function getBearerToken(req) {
  const value = String(req.headers.authorization || "");
  return value.startsWith("Bearer ") ? value.slice(7).trim() : "";
}

function verifyAuthToken(token) {
  if (!token) return null;
  try { return jwt.verify(token, JWT_SECRET); } catch { return null; }
}

function issueAuthToken(profile) {
  return jwt.sign(
    { profileId: String(profile._id), installId: profile.installId || "" },
    JWT_SECRET,
    { expiresIn: JWT_EXPIRES_IN }
  );
}

function getInstallId(req) {
  const tokenPayload = verifyAuthToken(getBearerToken(req));
  if (tokenPayload?.installId) return String(tokenPayload.installId).trim();
  return (req.headers["x-install-id"] || req.body?.installId || req.query?.installId || "")
    .toString()
    .trim();
}

function escapeRegex(value = "") {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeEmail(value) {
  return String(value || "").trim().toLowerCase();
}

function configuredAdminEmails() {
  return new Set(
    String(ADMIN_EMAILS_RAW || "")
      .split(",")
      .map((value) => normalizeEmail(value))
      .filter(Boolean)
  );
}

function isConfiguredAdminEmail(email) {
  const normalized = normalizeEmail(email);
  return Boolean(normalized && configuredAdminEmails().has(normalized));
}

async function ensureConfiguredAdminRole(profile) {
  if (!profile) return profile;
  if (isConfiguredAdminEmail(profile.email) && profile.role !== "admin") {
    profile.role = "admin";
    await profile.save();
  }
  return profile;
}

function normalizePhone(value) {
  return String(value || "").replace(/[^+\d]/g, "").trim();
}

const passwordResetAttempts = new Map();

function passwordResetRateKey(req, identifier = "") {
  return `${req.ip || req.socket?.remoteAddress || "unknown"}:${normalizeEmail(identifier) || normalizePhone(identifier)}`;
}

function consumePasswordResetAttempt(req, identifier) {
  const key = passwordResetRateKey(req, identifier);
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;
  const maxAttempts = 5;
  const current = passwordResetAttempts.get(key);
  if (!current || now - current.startedAt > windowMs) {
    passwordResetAttempts.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (current.count >= maxAttempts) return false;
  current.count += 1;
  return true;
}

function createPasswordResetToken() {
  const token = crypto.randomBytes(32).toString("hex");
  return {
    token,
    tokenHash: crypto.createHash("sha256").update(token).digest("hex"),
  };
}

function hashPasswordResetToken(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

// Stores a new one-time reset token on the account and returns its link.
async function issuePasswordResetLink(profile, { expiresMinutes = PASSWORD_RESET_EXPIRES_MINUTES, source = "email" } = {}) {
  const { token, tokenHash } = createPasswordResetToken();
  profile.passwordResetTokenHash = tokenHash;
  profile.passwordResetExpiresAt = new Date(Date.now() + expiresMinutes * 60 * 1000);
  profile.passwordResetRequestedAt = new Date();
  profile.passwordResetSource = source;
  await profile.save();
  const signInName = profile.email || profile.phone || "";
  return `${APP_BASE_URL}/?resetToken=${encodeURIComponent(token)}&email=${encodeURIComponent(signInName)}`;
}

function parseDeviceName(req) {
  const ua = String(req.headers["user-agent"] || "");
  if (/iphone|ipad/i.test(ua)) return "iPhone/iPad";
  if (/android/i.test(ua)) return "Android device";
  if (/windows/i.test(ua)) return "Windows device";
  if (/macintosh|mac os/i.test(ua)) return "Mac";
  return "Web browser";
}

async function createAuthSession(profile, req) {
  const sessionId = crypto.randomUUID();
  const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
  await AuthSession.create({ sessionId, profileId: profile._id, deviceName: parseDeviceName(req), browser: String(req.headers["sec-ch-ua"] || ""), userAgent: String(req.headers["user-agent"] || ""), ipAddress: String(req.ip || ""), expiresAt });
  return sessionId;
}

function issueSessionToken(profile, sessionId) {
  return jwt.sign({ profileId: String(profile._id), installId: profile.installId || "", sessionId }, JWT_SECRET, { expiresIn: JWT_EXPIRES_IN });
}

function authResponse(profile, sessionId = "") {
  return {
    token: sessionId ? issueSessionToken(profile, sessionId) : issueAuthToken(profile),
    profile: {
      installId: profile.installId,
      profileId: profile._id,
      _id: profile._id,
      email: profile.email || "",
      phone: profile.phone || "",
      displayName: profile.displayName || "",
      profileStatus: profile.profileStatus || "Available now",
      avatarUrl: profile.avatarUrl || "",
      username: profile.username || "",
      pinnedRooms: profile.pinnedRooms || [],
      archivedRooms: profile.archivedRooms || [],
      mutedRooms: profile.mutedRooms || [],
      manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
      savedContacts: profile.savedContacts || [],
      favoriteContacts: profile.favoriteContacts || [],
      blockedProfiles: profile.blockedProfiles || [],
      nameLocked: profile.nameLocked,
      activeChat: profile.activeChat,
      role: profile.role || (isConfiguredAdminEmail(profile.email) ? "admin" : "user"),
      accountStatus: profile.accountStatus || "active",
      lastSeenAt: profile.lastSeenAt || null,
      online: Boolean(profileSockets[String(profile._id)]?.size),
    },
  };
}

function idsEqual(a, b) {
  return String(a) === String(b);
}

function profileHasBlocked(profile, targetProfileId) {
  return Boolean(profile && (profile.blockedProfiles || []).some((id) => idsEqual(id, targetProfileId)));
}

function profileHasSavedContact(profile, targetProfileId) {
  return Boolean(profile && (profile.savedContacts || []).some((id) => idsEqual(id, targetProfileId)));
}

function canViewStatusOwner(viewerProfile, ownerProfile) {
  if (!viewerProfile || !ownerProfile) return false;
  if (idsEqual(viewerProfile._id, ownerProfile._id)) return true;
  if (profileHasBlocked(viewerProfile, ownerProfile._id) || profileHasBlocked(ownerProfile, viewerProfile._id)) return false;
  // Privacy baseline: status updates are shared only between mutual saved contacts.
  return profileHasSavedContact(viewerProfile, ownerProfile._id) &&
    profileHasSavedContact(ownerProfile, viewerProfile._id);
}

function statusResponseShape(status, ownerProfile, currentProfile) {
  const mine = idsEqual(status.ownerProfileId, currentProfile?._id);
  return {
    _id: status._id,
    ownerProfileId: status.ownerProfileId,
    owner: ownerProfile ? publicProfileShape(ownerProfile, currentProfile?._id) : null,
    type: status.type || "text",
    text: status.text || "",
    mediaUrl: status.mediaUrl || "",
    mimeType: status.mimeType || "",
    createdAt: status.createdAt,
    expiresAt: status.expiresAt,
    isMine: mine,
    viewedByMe: mine || (status.viewers || []).some((id) => idsEqual(id, currentProfile?._id)),
    viewCount: mine ? (status.viewers || []).length : undefined,
  };
}

async function directBlockState(profileIdA, profileIdB) {
  if (!profileIdA || !profileIdB) return { blocked: false, blockedByMe: false, blockedMe: false };
  const [a, b] = await Promise.all([
    Profile.findById(profileIdA).select("blockedProfiles").lean(),
    Profile.findById(profileIdB).select("blockedProfiles").lean(),
  ]);
  const blockedByMe = profileHasBlocked(a, profileIdB);
  const blockedMe = profileHasBlocked(b, profileIdA);
  return { blocked: blockedByMe || blockedMe, blockedByMe, blockedMe };
}

async function directRoomBlockState(room, currentProfileId) {
  if (!room?.isDirect || room.isSaved) return { blocked: false, blockedByMe: false, blockedMe: false, otherProfileId: null };
  const otherProfileId = (room.participants || []).find((id) => !idsEqual(id, currentProfileId));
  if (!otherProfileId) return { blocked: false, blockedByMe: false, blockedMe: false, otherProfileId: null };
  return { ...(await directBlockState(currentProfileId, otherProfileId)), otherProfileId };
}

function normalizeDirectSlug(profileIdA, profileIdB) {
  const [a, b] = [String(profileIdA), String(profileIdB)].sort();
  return `dm:${a}:${b}`;
}

async function getProfileByInstallId(installId) {
  if (!installId) return null;
  const profile = await Profile.findOne({ installId });
  if (!profile || (profile.accountStatus || "active") === "suspended") return null;
  return profile;
}

async function ensureSavedMessagesRoom(profile) {
  if (!profile?._id) return null;

  const slug = `saved:${String(profile._id)}`;
  return Room.findOneAndUpdate(
    { slug },
    {
      $set: {
        name: "Saved Messages",
        isDirect: true,
        isSaved: true,
        ownerProfileId: profile._id,
        participants: [profile._id],
      },
      $setOnInsert: { slug },
    },
    { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
  );
}

async function ensurePublicRoom(roomSlug) {
  return Room.findOneAndUpdate(
    { slug: roomSlug },
    {
      $setOnInsert: {
        name: roomSlug === "general" ? "General" : roomSlug,
        slug: roomSlug,
        isDirect: false,
      },
    },
    { upsert: true, returnDocument: "after" }
  );
}

function profileCanAccessRoom(profile, room) {
  if (!profile || !room) return false;
  if (room.isSaved) return idsEqual(room.ownerProfileId, profile._id);
  if (room.isDirect || room.isGroup) {
    return (room.participants || []).some((participantId) =>
      idsEqual(participantId, profile._id)
    );
  }
  // Legacy/public rooms (including General) remain visible to signed-in users.
  return true;
}

function roomAccessQuery(profileId) {
  return {
    $or: [
      { isDirect: false, isGroup: { $ne: true }, isSaved: { $ne: true } },
      { isDirect: true, participants: profileId },
      { isGroup: true, participants: profileId },
      { isSaved: true, ownerProfileId: profileId },
    ],
  };
}

function isGroupAdmin(room, profileId) {
  if (!room?.isGroup || !profileId) return false;
  return idsEqual(room.ownerProfileId, profileId) ||
    (room.groupAdmins || []).some((id) => idsEqual(id, profileId));
}

function privacyAllowsViewer(profile, viewerProfileId, setting = "everyone") {
  if (!profile) return false;
  if (viewerProfileId && idsEqual(profile._id, viewerProfileId)) return true;
  if (setting === "everyone") return true;
  if (setting === "nobody") return false;
  if (setting === "contacts") {
    return (profile.savedContacts || []).some((id) => idsEqual(id, viewerProfileId));
  }
  return true;
}

function publicProfileShape(profile, viewerProfileId = null) {
  const lastSeenAllowed = privacyAllowsViewer(
    profile,
    viewerProfileId,
    profile.lastSeenPrivacy || "everyone"
  );
  const onlineRule = profile.onlinePrivacy || "everyone";
  const onlineAllowed = onlineRule === "same_as_last_seen"
    ? lastSeenAllowed
    : privacyAllowsViewer(profile, viewerProfileId, onlineRule);
  const photoAllowed = privacyAllowsViewer(
    profile,
    viewerProfileId,
    profile.profilePhotoPrivacy || "everyone"
  );

  return {
    _id: profile._id,
    displayName: profile.displayName,
    profileStatus: profile.profileStatus || "Available now",
    avatarUrl: photoAllowed ? (profile.avatarUrl || "") : "",
    activeChat: profile.activeChat,
    online: onlineAllowed ? Boolean(profileSockets[String(profile._id)]?.size) : false,
    lastSeenAt: lastSeenAllowed ? (profile.lastSeenAt || null) : null,
    presenceHidden: !onlineAllowed && !lastSeenAllowed,
  };
}

async function emitPresenceUpdate(profileId, ioInstance = io) {
  if (!profileId) return;
  // Presence values are viewer-specific because of privacy settings.
  // Emit only an invalidation signal; clients reload /api/profiles, which applies privacy per viewer.
  ioInstance.emit("presence_updated", { profileId: String(profileId) });
}

function roomResponseShape(room, currentProfileId) {
  const isParticipant = (room.participants || []).some((id) =>
    idsEqual(id, currentProfileId)
  );

  return {
    _id: room._id,
    name: room.name,
    slug: room.slug,
    isDirect: room.isDirect,
    isSaved: Boolean(room.isSaved),
    isGroup: Boolean(room.isGroup),
    groupAvatarUrl: room.groupAvatarUrl || "",
    ownerProfileId: room.ownerProfileId || null,
    groupAdmins: room.groupAdmins || [],
    participants: room.participants || [],
    lastMessageText: room.lastMessageText || "",
    lastMessageAt: room.lastMessageAt,
    disappearingSeconds: Number(room.disappearingSeconds || 0),
    activeCall: getCallParticipants(room.slug).length > 0,
    activeCallParticipants: getCallParticipants(room.slug),
    createdAt: room.createdAt,
    updatedAt: room.updatedAt,
    isParticipant,
  };
}

function disappearingExpiryForRoom(room, baseDate = new Date()) {
  const seconds = Number(room?.disappearingSeconds || 0);
  if (!seconds) return null;
  return new Date(new Date(baseDate).getTime() + seconds * 1000);
}

async function purgeExpiredMessages(ioInstance = io) {
  const now = new Date();
  const expiredRows = await Message.find({ expiresAt: { $ne: null, $lte: now } })
    .select("roomSlug")
    .lean();
  if (!expiredRows.length) return;

  const roomSlugs = [...new Set(expiredRows.map((row) => row.roomSlug).filter(Boolean))];
  await Message.deleteMany({ expiresAt: { $ne: null, $lte: now } });
  await Promise.all(roomSlugs.map((roomSlug) => refreshRoomLastMessage(roomSlug)));
  ioInstance.emit("messages_expired", { roomSlugs });
  ioInstance.emit("rooms_updated");
}

function isEncryptedMessageContent(content) { return false; }
function buildReplyPayload(sourceMessage) {
  if (!sourceMessage) return null;

  return {
    messageId: sourceMessage._id,
    sender: sourceMessage.sender || "",
    content:
      sourceMessage.type === "file"
        ? sourceMessage.fileName || sourceMessage.content || "Attachment"
        : sourceMessage.type === "audio"
          ? "Voice note"
          : isEncryptedMessageContent(sourceMessage.content)
            ? "🔒 Encrypted message"
            : sourceMessage.content || "",
    type: sourceMessage.type || "text",
    fileName: sourceMessage.fileName || "",
  };
}

function messagePreviewText(message) {
  if (!message) return "";
  if (message.isDeleted) return "This message was deleted";
  if (message.isEncrypted && message.type === "text") return "🔒 Encrypted message";
  if (message.type === "audio") return "🎤 Voice note";
  if (message.type === "file") return `📎 ${message.fileName || message.content}`;
  return message.content || "";
}

async function refreshRoomLastMessage(roomSlug) {
  const latest = await Message.findOne({
    roomSlug,
    isDeleted: { $ne: true },
  })
    .sort({ createdAt: -1 })
    .lean();

  await Room.updateOne(
    { slug: roomSlug },
    {
      $set: {
        lastMessageText: latest ? messagePreviewText(latest) : "",
        lastMessageAt: latest ? latest.createdAt : null,
      },
    }
  );
}

async function getAuthorizedMessageForProfile(messageId, profile) {
  if (!messageId || !profile) return { message: null, room: null };

  const message = await Message.findById(messageId);
  if (!message) return { message: null, room: null };

  const room = await Room.findOne({ slug: message.roomSlug });
  if (!room || !profileCanAccessRoom(profile, room)) return { message: null, room: null };

  return { message, room };
}

async function updateMessageStatuses(roomSlug, currentProfileId, nextStatus) {
  if (!roomSlug || !currentProfileId) return [];

  const allowedStatuses =
    nextStatus === "seen" ? ["sent", "delivered"] : ["sent"];

  const messages = await Message.find({
    roomSlug,
    senderProfileId: { $ne: currentProfileId },
    isDeleted: { $ne: true },
    status: { $in: allowedStatuses },
  });

  if (!messages.length) return [];

  const updatedIds = messages.map((msg) => msg._id);

  await Message.updateMany(
    { _id: { $in: updatedIds } },
    { $set: { status: nextStatus } }
  );

  return Message.find({ _id: { $in: updatedIds } }).lean();
}

async function getUnreadCountsForProfileId(profileId) {
  if (!profileId) return {};

  const rooms = await Room.find(roomAccessQuery(profileId)).lean();

  const counts = {};

  await Promise.all(
    rooms.map(async (room) => {
      counts[room.slug] = await Message.countDocuments({
        roomSlug: room.slug,
        senderProfileId: { $ne: profileId },
        isDeleted: { $ne: true },
        status: { $ne: "seen" },
      });
    })
  );

  return counts;
}

async function emitUnreadCountsForProfile(profileId, ioInstance) {
  if (!profileId) return;

  const socketIds = profileSockets[String(profileId)];
  if (!socketIds || !socketIds.size) return;

  const counts = await getUnreadCountsForProfileId(profileId);

  socketIds.forEach((socketId) => {
    ioInstance.to(socketId).emit("unread_counts_updated", counts);
  });
}

async function emitUnreadCountsForRoom(roomSlug, ioInstance) {
  if (!roomSlug) return;

  const room = await Room.findOne({ slug: roomSlug }).lean();

  if ((room?.isDirect || room?.isGroup) && Array.isArray(room.participants)) {
    await Promise.all(
      room.participants.map((profileId) =>
        emitUnreadCountsForProfile(profileId, ioInstance)
      )
    );
    return;
  }

  await Promise.all(
    Object.keys(profileSockets).map((profileId) =>
      emitUnreadCountsForProfile(profileId, ioInstance)
    )
  );
}



async function sendPushToProfile(profileId, payload = {}) {
  if (!profileId || !VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) return;

  const profile = await Profile.findById(profileId);
  if (!profile?.pushSubscriptions?.length) return;

  const subscriptions = profile.pushSubscriptions || [];
  const nextSubscriptions = [];

  await Promise.all(
    subscriptions.map(async (subscription) => {
      try {
        await webPush.sendNotification(subscription, JSON.stringify(payload));
        nextSubscriptions.push(subscription);
      } catch (error) {
        const statusCode = error?.statusCode || 0;
        if (![404, 410].includes(statusCode)) {
          nextSubscriptions.push(subscription);
          console.error("push send error:", error?.message || error);
        }
      }
    })
  );

  if (nextSubscriptions.length !== subscriptions.length) {
    profile.pushSubscriptions = nextSubscriptions;
    await profile.save();
  }
}

async function emitMessageToRoomParticipants(roomSlug, message, ioInstance) {
  if (!roomSlug || !message) return;

  const room = await Room.findOne({ slug: roomSlug }).lean();

  if (room?.isDirect && Array.isArray(room.participants)) {
    room.participants.forEach((profileId) => {
      const socketIds = profileSockets[String(profileId)];
      if (!socketIds) return;
      socketIds.forEach((socketId) => {
        ioInstance.to(socketId).emit("receive_message", message);
      });
    });
    return;
  }

  ioInstance.to(roomSlug).emit("receive_message", message);
}

async function notifyMessagePush(roomSlug, message, senderProfileId) {
  const room = await Room.findOne({ slug: roomSlug }).lean();
  if (!room) return;

  // Direct chats notify the other participant. Group/public rooms notify all
  // registered accounts, including users who are currently offline, so push
  // notifications remain useful when the app is closed.
  const participantOnly = room.isDirect || room.isGroup;
  const recipientProfiles = participantOnly
    ? await Profile.find({
        _id: { $in: (room.participants || []).filter((id) => String(id) !== String(senderProfileId || "")) },
        accountStatus: { $ne: "suspended" },
      }).select("_id mutedRooms").lean()
    : await Profile.find({
        _id: { $ne: senderProfileId },
        accountStatus: { $ne: "suspended" },
        $or: [{ email: { $exists: true, $ne: "" } }, { phone: { $exists: true, $ne: "" } }],
      }).select("_id mutedRooms").lean();

  const recipients = recipientProfiles.filter(
    (profile) => !(profile.mutedRooms || []).includes(roomSlug)
  );

  const senderName = message.sender || "Someone";
  const senderProfile = senderProfileId
    ? await Profile.findById(senderProfileId).select("avatarUrl displayName").lean()
    : null;
  const preview =
    message.type === "audio"
      ? "Voice note"
      : message.type === "file"
        ? message.fileName || "Attachment"
        : String(message.content || "New message").slice(0, 180);

  const title = room.isDirect ? senderName : (room.name || "New message");
  const body = room.isDirect ? preview : `${senderName}: ${preview}`;

  await Promise.all(
    recipients.map((profile) =>
      sendPushToProfile(profile._id, {
        type: "message",
        title,
        body,
        senderName,
        senderAvatarUrl: senderProfile?.avatarUrl || "",
        roomSlug,
        url: `/?room=${encodeURIComponent(roomSlug)}`,
        tag: `message-${roomSlug}`,
      })
    )
  );
}

async function notifyCallPush(roomSlug, callerProfileId, callerName, callType = "audio") {
  const room = await Room.findOne({ slug: roomSlug }).lean();
  if (!room) return;

  const recipientIds = (room.isDirect || room.isGroup)
    ? (room.participants || []).filter((id) => String(id) !== String(callerProfileId || ""))
    : Object.keys(profileSockets).filter((id) => String(id) !== String(callerProfileId || ""));

  await Promise.all(
    recipientIds.map((profileId) =>
      sendPushToProfile(profileId, {
        type: "call",
        title: `${callerName || "Someone"} is calling`,
        body: callType === "video" ? "Incoming video call" : "Incoming audio call",
        roomSlug,
        url: `/?room=${encodeURIComponent(roomSlug)}&call=1`,
        tag: `call-${roomSlug}`,
      })
    )
  );
}

async function notifyMissedCallPush(log) {
  if (!log || log.status !== "missed") return;
  const missedIds = Array.isArray(log.missedProfileIds) ? log.missedProfileIds : [];
  if (!missedIds.length) return;
  const roomSlug = log.roomSlug || "";
  const callerName = log.callerName || "Someone";
  await Promise.all(
    missedIds.map((profileId) =>
      sendPushToProfile(profileId, {
        type: "missed-call",
        title: `Missed ${log.callType === "video" ? "video" : "audio"} call`,
        body: callerName,
        roomSlug,
        url: roomSlug ? `/?room=${encodeURIComponent(roomSlug)}` : "/",
        tag: `missed-call-${roomSlug || String(log._id || "")}`,
      })
    )
  );
}


function scheduledMessageResponseShape(item) {
  if (!item) return null;
  return {
    _id: item._id,
    roomSlug: item.roomSlug,
    senderProfileId: item.senderProfileId,
    content: item.content,
    replyTo: item.replyTo || null,
    sendAt: item.sendAt,
    status: item.status,
    sentAt: item.sentAt || null,
    cancelledAt: item.cancelledAt || null,
    failureReason: item.failureReason || "",
    deliveredMessageId: item.deliveredMessageId || null,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

function emitScheduledMessagesUpdated(profileId, roomSlug = "") {
  const socketIds = profileSockets[String(profileId || "")];
  if (!socketIds) return;
  socketIds.forEach((socketId) => {
    io.to(socketId).emit("scheduled_messages_updated", { roomSlug: roomSlug || "" });
  });
}

async function dispatchScheduledMessage(scheduleDoc) {
  if (!scheduleDoc?._id) return;

  const schedule = scheduleDoc.toObject ? scheduleDoc.toObject() : scheduleDoc;
  const [profile, room] = await Promise.all([
    Profile.findById(schedule.senderProfileId),
    Room.findOne({ slug: schedule.roomSlug }),
  ]);

  if (!profile || (profile.accountStatus || "active") === "suspended" || !profile.nameLocked || !profile.displayName) {
    await ScheduledMessage.updateOne(
      { _id: schedule._id },
      { $set: { status: "failed", failureReason: "Sender account is unavailable", processingAt: null } }
    );
    emitScheduledMessagesUpdated(schedule.senderProfileId, schedule.roomSlug);
    return;
  }

  if (!room || !profileCanAccessRoom(profile, room)) {
    await ScheduledMessage.updateOne(
      { _id: schedule._id },
      { $set: { status: "failed", failureReason: "Conversation is no longer available", processingAt: null } }
    );
    emitScheduledMessagesUpdated(profile._id, schedule.roomSlug);
    return;
  }

  const directBlock = await directRoomBlockState(room, profile._id);
  if (directBlock.blocked) {
    await ScheduledMessage.updateOne(
      { _id: schedule._id },
      { $set: { status: "failed", failureReason: "Direct messaging is no longer available for this contact", processingAt: null } }
    );
    emitScheduledMessagesUpdated(profile._id, schedule.roomSlug);
    return;
  }

  // Idempotency: a recovered worker must never create the same scheduled message twice.
  let message = await Message.findOne({ scheduledMessageId: schedule._id });
  let createdNow = false;
  if (!message) {
    message = await Message.create({
      roomSlug: schedule.roomSlug,
      sender: profile.displayName,
      senderProfileId: profile._id,
      content: schedule.content,
      isEncrypted: false,
      type: "text",
      status: "sent",
      replyTo: schedule.replyTo || null,
      forwardedFrom: null,
      expiresAt: disappearingExpiryForRoom(room),
      scheduledMessageId: schedule._id,
    });
    createdNow = true;
  }

  if (createdNow) {
    await Room.updateOne(
      { slug: schedule.roomSlug },
      { $set: { lastMessageText: messagePreviewText(message), lastMessageAt: message.createdAt } }
    );
    await restoreArchivedRoomForNewMessage(schedule.roomSlug, profile._id);
    const plainMessage = message.toObject({ flattenMaps: true });
    await emitMessageToRoomParticipants(schedule.roomSlug, plainMessage, io);
    await emitUnreadCountsForRoom(schedule.roomSlug, io);
    await notifyMessagePush(schedule.roomSlug, plainMessage, profile._id);
    io.emit("rooms_updated");
  }

  await ScheduledMessage.updateOne(
    { _id: schedule._id },
    {
      $set: {
        status: "sent",
        sentAt: message.createdAt || new Date(),
        deliveredMessageId: message._id,
        processingAt: null,
        failureReason: "",
      },
    }
  );
  emitScheduledMessagesUpdated(profile._id, schedule.roomSlug);
}

async function processDueScheduledMessages() {
  const now = new Date();
  const staleProcessing = new Date(Date.now() - 2 * 60 * 1000);
  let processed = 0;

  while (processed < 50) {
    const schedule = await ScheduledMessage.findOneAndUpdate(
      {
        sendAt: { $lte: now },
        $or: [
          { status: "pending" },
          { status: "processing", processingAt: { $lte: staleProcessing } },
        ],
      },
      { $set: { status: "processing", processingAt: new Date(), failureReason: "" } },
      { sort: { sendAt: 1 }, returnDocument: "after" }
    );

    if (!schedule) break;
    processed += 1;
    try {
      await dispatchScheduledMessage(schedule);
    } catch (error) {
      console.error("scheduled message dispatch error:", error);
      await ScheduledMessage.updateOne(
        { _id: schedule._id },
        { $set: { status: "failed", failureReason: "Scheduled delivery failed", processingAt: null } }
      ).catch(() => null);
      emitScheduledMessagesUpdated(schedule.senderProfileId, schedule.roomSlug);
    }
  }
}

function safeExportFileName(name) {
  return (name || "chat-export")
    .toString()
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80) || "chat-export";
}

function exportMessageText(message) {
  if (!message) return "";
  if (message.isDeleted) return "This message was deleted";
  if (message.type === "audio") return `Voice note${message.fileName ? ` (${message.fileName})` : ""}`;
  if (message.type === "file") return `Attachment: ${message.fileName || message.content || "file"}${message.fileUrl ? ` ${message.fileUrl}` : ""}`;
  return message.content || "";
}

function buildChatExportText(room, messages) {
  const title = room?.name || room?.slug || "Chat";
  const lines = [
    `Chat export: ${title}`,
    `Room: ${room?.slug || ""}`,
    `Exported at: ${new Date().toISOString()}`,
    `Messages: ${messages.length}`,
    "",
  ];

  messages.forEach((message) => {
    const timestamp = message.createdAt ? new Date(message.createdAt).toISOString() : "";
    const sender = message.sender || "User";
    const flags = [];
    if (message.pinned) flags.push("Pinned");
    if (Array.isArray(message.starredBy) && message.starredBy.length) flags.push("Starred");
    const flagText = flags.length ? ` [${flags.join(", ")}]` : "";
    lines.push(`[${timestamp}] ${sender}${flagText}: ${exportMessageText(message)}`);

    if (message.replyTo?.content || message.replyTo?.fileName) {
      lines.push(`  ↳ Reply to ${message.replyTo.sender || "User"}: ${message.replyTo.fileName || message.replyTo.content}`);
    }

    if (message.statusReply?.statusId) {
      const { ownerName, type, text, isDeleted } = message.statusReply;
      const quoted = isDeleted ? "This status was deleted" : text || (type === "image" ? "Photo" : "");
      lines.push(`  ↳ Reply to ${ownerName || "User"}'s status: ${quoted}`);
    }

    if (message.forwardedFrom?.sender) {
      lines.push(`  ↪ Forwarded from ${message.forwardedFrom.sender}`);
    }
  });

  lines.push("");
  return lines.join("\n");
}

async function getAuthenticatedProfile(req) {
  const payload = verifyAuthToken(getBearerToken(req));
  if (!payload?.profileId) return null;
  const profile = await Profile.findById(payload.profileId);
  if (!profile) return null;
  await ensureConfiguredAdminRole(profile);
  return profile;
}

async function requireAdmin(req, res, next) {
  try {
    const profile = await getAuthenticatedProfile(req);
    if (!profile) return res.status(401).json({ success: false, error: "Sign in required" });
    if ((profile.accountStatus || "active") === "suspended") {
      return res.status(403).json({ success: false, error: "This account is suspended" });
    }
    if (profile.role !== "admin" && !isConfiguredAdminEmail(profile.email)) {
      return res.status(403).json({ success: false, error: "Admin access required" });
    }
    req.adminProfile = profile;
    return next();
  } catch (error) {
    console.error("admin authorization error:", error);
    return res.status(500).json({ success: false, error: "Failed to verify admin access" });
  }
}

async function recordAdminAudit(req, { action, target = null, details = {} } = {}) {
  try {
    const actor = req?.adminProfile;
    if (!actor || !action) return;
    await AdminAudit.create({
      actorProfileId: actor._id,
      actorName: actor.displayName || "Administrator",
      actorEmail: actor.email || "",
      action: String(action).slice(0, 80),
      targetProfileId: target?._id || null,
      targetName: target?.displayName || "",
      targetEmail: target?.email || "",
      details: details && typeof details === "object" ? details : {},
      ipAddress: String(req.headers["x-forwarded-for"] || req.socket?.remoteAddress || "").split(",")[0].trim().slice(0, 120),
    });
  } catch (error) {
    console.warn("admin audit write failed:", error?.message || error);
  }
}

function registeredProfileQuery() {
  return {
    $or: [
      { email: { $exists: true, $nin: [null, ""] } },
      { phone: { $exists: true, $nin: [null, ""] } },
    ],
  };
}

function adminUserShape(profile, lastActiveAt = null) {
  const id = String(profile._id);
  return {
    _id: id,
    displayName: profile.displayName || "",
    username: profile.username || "",
    email: profile.email || "",
    phone: profile.phone || "",
    avatarUrl: profile.avatarUrl || "",
    profileStatus: profile.profileStatus || "Available now",
    role: profile.role || "user",
    accountStatus: profile.accountStatus || "active",
    accountVerified: profile.accountVerified !== false,
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
    lastLoginAt: profile.lastLoginAt || null,
    lastActiveAt: lastActiveAt || null,
    online: Boolean(profileSockets[id]?.size),
  };
}

/* =========================
   API ROUTES
========================= */

app.post("/api/auth/register", async (req, res) => {
  try {
    const email = normalizeEmail(req.body.email);
    const phone = normalizePhone(req.body.phone);
    const password = String(req.body.password || "");
    const displayName = String(req.body.displayName || "").trim();
    const legacyInstallId = String(req.body.legacyInstallId || "").trim();

    if (!email && !phone) return res.status(400).json({ success: false, error: "Email or phone number is required" });
    if (password.length < 8) return res.status(400).json({ success: false, error: "Password must be at least 8 characters" });
    if (!displayName) return res.status(400).json({ success: false, error: "Display name is required" });

    const duplicate = await Profile.findOne({ $or: [email ? { email } : null, phone ? { phone } : null].filter(Boolean) });
    if (duplicate) return res.status(409).json({ success: false, error: "An account already exists with these details" });

    let profile = legacyInstallId ? await Profile.findOne({ installId: legacyInstallId }) : null;
    // An account that already has a password belongs to someone. Never hand it to a new sign-up.
    if (profile?.passwordHash) profile = null;
    if (!profile) profile = new Profile({ installId: `account-${crypto.randomUUID()}` });

    profile.email = email || undefined;
    profile.phone = phone || undefined;
    profile.passwordHash = await bcrypt.hash(password, 12);
    profile.displayName = displayName.slice(0, 30);
    profile.nameLocked = true;
    profile.activeChat = true;
    profile.lastLoginAt = new Date();
    await profile.save();
    await ensureConfiguredAdminRole(profile);

    const sessionId = await createAuthSession(profile, req);
    notificationService.welcome(profile).catch((error) => console.warn("Welcome email failed:", error.message));
    io.emit("profiles_updated");
    return res.status(201).json({ success: true, data: authResponse(profile, sessionId) });
  } catch (error) {
    console.error("auth/register error:", error);
    return res.status(500).json({ success: false, error: "Failed to create account" });
  }
});

app.post("/api/auth/forgot-password", async (req, res) => {
  const genericMessage = "If an account matches those details, password reset instructions have been sent.";
  try {
    const identifier = String(req.body.identifier || "").trim();
    if (!identifier) return res.status(400).json({ success: false, error: "Email or phone number is required" });
    if (!consumePasswordResetAttempt(req, identifier)) {
      return res.status(429).json({ success: false, error: "Too many reset attempts. Please wait 15 minutes and try again." });
    }

    const email = normalizeEmail(identifier);
    const phone = normalizePhone(identifier);
    const matches = [email ? { email } : null, phone ? { phone } : null].filter(Boolean);
    const profile = await Profile.findOne({ $or: matches }).select("+passwordResetTokenHash +passwordResetExpiresAt");

    // The visitor always gets the same answer. The real outcome is only written to the server log.
    if (!profile) {
      console.log("Password reset requested: no account matches, so nothing was sent.");
      return res.json({ success: true, message: genericMessage });
    }
    if (!profile.email) {
      console.log("Password reset requested: the account has no email address, so nothing was sent.");
      return res.json({ success: true, message: genericMessage });
    }

    const resetUrl = await issuePasswordResetLink(profile);
    // Not awaited: a slow or failing email service must not delay the answer or reveal that the account exists.
    notificationService.passwordReset(profile, resetUrl, PASSWORD_RESET_EXPIRES_MINUTES)
      .then(({ delivered }) => {
        if (delivered) console.log("Password reset requested: the email service accepted the email.");
      })
      .catch((error) => console.error("Password reset requested: the email could not be sent:", error.message));

    const payload = { success: true, message: genericMessage };
    if (SHOW_DEVELOPMENT_RESET_LINKS && !notificationService.isConfigured()) payload.developmentResetUrl = resetUrl;
    return res.json(payload);
  } catch (error) {
    console.error("auth/forgot-password error:", error);
    return res.json({ success: true, message: genericMessage });
  }
});

app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const token = String(req.body.token || "").trim();
    const newPassword = String(req.body.newPassword || "");
    if (!token) return res.status(400).json({ success: false, error: "Reset token is required" });
    if (newPassword.length < 8) return res.status(400).json({ success: false, error: "Password must be at least 8 characters" });

    const tokenHash = hashPasswordResetToken(token);
    const profile = await Profile.findOne({
      passwordResetTokenHash: tokenHash,
      passwordResetExpiresAt: { $gt: new Date() },
    }).select("+passwordResetTokenHash +passwordResetExpiresAt");

    if (!profile) return res.status(400).json({ success: false, error: "This reset link is invalid or has expired" });

    profile.passwordHash = await bcrypt.hash(newPassword, 12);
    profile.passwordResetTokenHash = "";
    profile.passwordResetExpiresAt = null;
    profile.passwordChangedAt = new Date();
    await profile.save();
    await AuthSession.updateMany({ profileId: profile._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
    disconnectProfileSockets(profile._id);

    return res.json({ success: true, message: "Password reset successful. Sign in again on your devices." });
  } catch (error) {
    console.error("auth/reset-password error:", error);
    return res.status(500).json({ success: false, error: "Failed to reset password" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    const identifier = String(req.body.identifier || "").trim();
    const password = String(req.body.password || "");
    const email = normalizeEmail(identifier);
    const phone = normalizePhone(identifier);
    const profile = await Profile.findOne({ $or: [{ email }, { phone }] });

    if (!profile?.passwordHash || !(await bcrypt.compare(password, profile.passwordHash))) {
      return res.status(401).json({ success: false, error: "Incorrect email, phone number, or password" });
    }

    await ensureConfiguredAdminRole(profile);
    if ((profile.accountStatus || "active") === "suspended") {
      return res.status(403).json({ success: false, error: "This account has been suspended. Contact the administrator if you believe this is a mistake." });
    }

    profile.lastLoginAt = new Date();
    profile.activeChat = true;
    await profile.save();
    const sessionId = await createAuthSession(profile, req);
    notificationService.loginAlert(profile, parseDeviceName(req)).catch((error) => console.warn("Login alert failed:", error.message));
    return res.json({ success: true, data: authResponse(profile, sessionId) });
  } catch (error) {
    console.error("auth/login error:", error);
    return res.status(500).json({ success: false, error: "Failed to sign in" });
  }
});

app.get("/api/auth/me", async (req, res) => {
  const payload = verifyAuthToken(getBearerToken(req));
  if (!payload?.profileId) return res.status(401).json({ success: false, error: "Sign in required" });
  if (payload.sessionId) {
    const session = await AuthSession.findOne({ sessionId: payload.sessionId, profileId: payload.profileId, revokedAt: null, expiresAt: { $gt: new Date() } });
    if (!session) return res.status(401).json({ success: false, error: "This device session has expired" });
    session.lastActiveAt = new Date();
    await session.save();
  }
  const profile = await Profile.findById(payload.profileId);
  if (!profile) return res.status(401).json({ success: false, error: "Account no longer exists" });
  await ensureConfiguredAdminRole(profile);
  if ((profile.accountStatus || "active") === "suspended") {
    return res.status(403).json({ success: false, error: "This account has been suspended" });
  }
  return res.json({ success: true, data: authResponse(profile, payload.sessionId || "") });
});

app.get("/api/auth/sessions", async (req, res) => {
  const payload = verifyAuthToken(getBearerToken(req));
  if (!payload?.profileId) return res.status(401).json({ success: false, error: "Sign in required" });
  const sessions = await AuthSession.find({ profileId: payload.profileId, revokedAt: null, expiresAt: { $gt: new Date() } }).sort({ lastActiveAt: -1 }).lean();
  return res.json({ success: true, data: sessions.map((item) => ({ sessionId: item.sessionId, deviceName: item.deviceName, browser: item.browser, userAgent: item.userAgent, lastActiveAt: item.lastActiveAt, createdAt: item.createdAt, current: item.sessionId === payload.sessionId })) });
});

app.delete("/api/auth/sessions/:sessionId", async (req, res) => {
  const payload = verifyAuthToken(getBearerToken(req));
  if (!payload?.profileId) return res.status(401).json({ success: false, error: "Sign in required" });
  if (req.params.sessionId === payload.sessionId) return res.status(400).json({ success: false, error: "Use Sign out to remove this device" });
  await AuthSession.updateOne({ sessionId: req.params.sessionId, profileId: payload.profileId }, { $set: { revokedAt: new Date() } });
  disconnectProfileSockets(payload.profileId, (sessionId) => sessionId === req.params.sessionId);
  return res.json({ success: true });
});

app.post("/api/auth/sessions/revoke-others", async (req, res) => {
  const payload = verifyAuthToken(getBearerToken(req));
  if (!payload?.profileId) return res.status(401).json({ success: false, error: "Sign in required" });
  await AuthSession.updateMany({ profileId: payload.profileId, sessionId: { $ne: payload.sessionId }, revokedAt: null }, { $set: { revokedAt: new Date() } });
  disconnectProfileSockets(payload.profileId, (sessionId) => sessionId !== payload.sessionId);
  return res.json({ success: true });
});

app.post("/api/auth/change-password", async (req, res) => {
  try {
    const payload = verifyAuthToken(getBearerToken(req));
    if (!payload?.profileId) return res.status(401).json({ success: false, error: "Sign in required" });
    const profile = await Profile.findById(payload.profileId);
    const currentPassword = String(req.body.currentPassword || "");
    const newPassword = String(req.body.newPassword || "");
    if (!profile || !(await bcrypt.compare(currentPassword, profile.passwordHash || ""))) {
      return res.status(400).json({ success: false, error: "Current password is incorrect" });
    }
    if (newPassword.length < 8) return res.status(400).json({ success: false, error: "New password must be at least 8 characters" });
    profile.passwordHash = await bcrypt.hash(newPassword, 12);
    profile.passwordResetTokenHash = "";
    profile.passwordResetExpiresAt = null;
    profile.passwordChangedAt = new Date();
    await profile.save();
    return res.json({ success: true });
  } catch (error) {
    return res.status(500).json({ success: false, error: "Failed to change password" });
  }
});

/* =========================
   ADMIN API
========================= */

app.get("/api/admin/access", async (req, res) => {
  try {
    const profile = await getAuthenticatedProfile(req);
    if (!profile) {
      return res.status(401).json({ success: false, error: "Sign in required" });
    }

    const adminEmails = configuredAdminEmails();
    const email = normalizeEmail(profile.email);
    const configured = Boolean(email && adminEmails.has(email));
    const allowed = profile.role === "admin" || configured;

    if (configured && profile.role !== "admin") {
      profile.role = "admin";
      await profile.save();
    }

    return res.json({
      success: true,
      data: {
        allowed,
        role: configured ? "admin" : (profile.role || "user"),
        email: profile.email || "",
        accountStatus: profile.accountStatus || "active",
      lastSeenAt: profile.lastSeenAt || null,
      online: Boolean(profileSockets[String(profile._id)]?.size),
        configured,
        configuredAdminCount: adminEmails.size,
        serverConfigured: adminEmails.size > 0,
        message: allowed
          ? "Admin access is enabled for this account."
          : adminEmails.size === 0
            ? "ADMIN_EMAILS is not configured on the server."
            : "This signed-in email is not listed in ADMIN_EMAILS.",
      },
    });
  } catch (error) {
    console.error("admin access diagnostic error:", error);
    return res.status(500).json({ success: false, error: "Failed to check admin access" });
  }
});

app.get("/api/admin/dashboard", requireAdmin, async (req, res) => {
  try {
    const now = new Date();
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const registeredQuery = registeredProfileQuery();
    const onlineProfileIds = Object.entries(profileSockets)
      .filter(([, sockets]) => sockets?.size)
      .map(([profileId]) => profileId);

    const [totalUsers, activeTodayByLogin, activeTodayBySession, newThisWeek, suspendedUsers, totalMessages, recentSessions, registrationRows, auditCount] = await Promise.all([
      Profile.countDocuments(registeredQuery),
      Profile.countDocuments({ $and: [registeredQuery, { lastLoginAt: { $gte: startOfToday } }] }),
      AuthSession.distinct("profileId", { lastActiveAt: { $gte: startOfToday }, revokedAt: null }),
      Profile.countDocuments({ $and: [registeredQuery, { createdAt: { $gte: sevenDaysAgo } }] }),
      Profile.countDocuments({ $and: [registeredQuery, { accountStatus: "suspended" }] }),
      Message.countDocuments({}),
      AuthSession.find({ lastActiveAt: { $gte: sevenDaysAgo } })
        .select("profileId deviceName browser lastActiveAt createdAt revokedAt")
        .sort({ lastActiveAt: -1 })
        .limit(12)
        .populate("profileId", "displayName email")
        .lean(),
      Profile.aggregate([
        { $match: { $and: [registeredQuery, { createdAt: { $gte: sevenDaysAgo } }] } },
        { $group: { _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt" } }, count: { $sum: 1 } } },
        { $sort: { _id: 1 } },
      ]),
      AdminAudit.countDocuments({ createdAt: { $gte: sevenDaysAgo } }),
    ]);

    const onlineRegistered = onlineProfileIds.length
      ? await Profile.countDocuments({ $and: [registeredQuery, { _id: { $in: onlineProfileIds } }] })
      : 0;
    const activeTodayIds = new Set((activeTodayBySession || []).map((id) => String(id)));
    const activeToday = Math.max(activeTodayByLogin, activeTodayIds.size);

    const registrationMap = new Map((registrationRows || []).map((row) => [row._id, row.count]));
    const registrationTrend = Array.from({ length: 7 }, (_, offset) => {
      const date = new Date(startOfToday);
      date.setDate(date.getDate() - (6 - offset));
      const key = date.toISOString().slice(0, 10);
      return { date: key, count: registrationMap.get(key) || 0 };
    });

    return res.json({
      success: true,
      data: {
        totalUsers,
        onlineNow: onlineRegistered,
        activeToday,
        newThisWeek,
        suspendedUsers,
        totalMessages,
        auditActionsThisWeek: auditCount,
        registrationTrend,
        recentSessions: (recentSessions || []).map((session) => ({
          sessionId: session.sessionId,
          profileId: session.profileId?._id || session.profileId || null,
          displayName: session.profileId?.displayName || "User",
          email: session.profileId?.email || "",
          deviceName: session.deviceName || "Device",
          browser: session.browser || "",
          lastActiveAt: session.lastActiveAt,
          createdAt: session.createdAt,
          revoked: Boolean(session.revokedAt),
        })),
        generatedAt: now,
      },
    });
  } catch (error) {
    console.error("admin dashboard error:", error);
    return res.status(500).json({ success: false, error: "Failed to load admin dashboard" });
  }
});

app.get("/api/admin/audit", requireAdmin, async (req, res) => {
  try {
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 100)));
    const action = String(req.query.action || "").trim();
    const filter = action ? { action } : {};
    const entries = await AdminAudit.find(filter).sort({ createdAt: -1 }).limit(limit).lean();
    return res.json({
      success: true,
      data: {
        entries: entries.map((entry) => ({
          _id: entry._id,
          actorProfileId: entry.actorProfileId,
          actorName: entry.actorName || "Administrator",
          actorEmail: entry.actorEmail || "",
          action: entry.action,
          targetProfileId: entry.targetProfileId,
          targetName: entry.targetName || "",
          targetEmail: entry.targetEmail || "",
          details: entry.details || {},
          ipAddress: entry.ipAddress || "",
          createdAt: entry.createdAt,
        })),
      },
    });
  } catch (error) {
    console.error("admin audit error:", error);
    return res.status(500).json({ success: false, error: "Failed to load admin audit trail" });
  }
});

app.get("/api/admin/users", requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || "").trim();
    const status = String(req.query.status || "all").trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Number(req.query.limit || 100)));
    const filters = [registeredProfileQuery()];

    if (["active", "suspended"].includes(status)) filters.push({ accountStatus: status });
    if (q) {
      const matcher = new RegExp(escapeRegex(q), "i");
      filters.push({
        $or: [
          { displayName: matcher },
          { username: matcher },
          { email: matcher },
          { phone: matcher },
        ],
      });
    }

    const profiles = await Profile.find({ $and: filters })
      .select("displayName username email phone avatarUrl profileStatus role accountStatus accountVerified lastLoginAt createdAt updatedAt")
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();

    const ids = profiles.map((profile) => profile._id);
    const sessions = ids.length
      ? await AuthSession.aggregate([
          { $match: { profileId: { $in: ids }, revokedAt: null, expiresAt: { $gt: new Date() } } },
          { $group: { _id: "$profileId", lastActiveAt: { $max: "$lastActiveAt" }, activeSessionCount: { $sum: 1 } } },
        ])
      : [];
    const sessionMap = new Map(sessions.map((row) => [String(row._id), row]));

    return res.json({
      success: true,
      data: {
        users: profiles.map((profile) => {
          const session = sessionMap.get(String(profile._id));
          return {
            ...adminUserShape(profile, session?.lastActiveAt || profile.lastLoginAt || null),
            activeSessionCount: session?.activeSessionCount || 0,
          };
        }),
      },
    });
  } catch (error) {
    console.error("admin users error:", error);
    return res.status(500).json({ success: false, error: "Failed to load users" });
  }
});

app.get("/api/admin/users/:profileId", requireAdmin, async (req, res) => {
  try {
    const profile = await Profile.findById(req.params.profileId)
      .select("displayName username email phone avatarUrl profileStatus role accountStatus accountVerified suspendedAt suspendedReason lastLoginAt createdAt updatedAt")
      .lean();
    if (!profile) return res.status(404).json({ success: false, error: "User not found" });

    const sessions = await AuthSession.find({
      profileId: profile._id,
      revokedAt: null,
      expiresAt: { $gt: new Date() },
    })
      .select("sessionId deviceName browser userAgent ipAddress lastActiveAt createdAt expiresAt")
      .sort({ lastActiveAt: -1 })
      .lean();

    const [messageCount, callCount] = await Promise.all([
      Message.countDocuments({ senderProfileId: profile._id }),
      CallLog.countDocuments({ $or: [{ callerProfileId: profile._id }, { participantProfileIds: profile._id }] }),
    ]);
    const lastActiveAt = sessions[0]?.lastActiveAt || profile.lastLoginAt || null;

    return res.json({
      success: true,
      data: {
        profile: adminUserShape(profile, lastActiveAt),
        online: Boolean(profileSockets[String(profile._id)]?.size),
        lastActiveAt,
        activeSessionCount: sessions.length,
        messageCount,
        callCount,
        sessions: sessions.map((session) => ({
          sessionId: session.sessionId,
          deviceName: session.deviceName,
          browser: session.browser,
          userAgent: session.userAgent,
          lastActiveAt: session.lastActiveAt,
          createdAt: session.createdAt,
          expiresAt: session.expiresAt,
        })),
      },
    });
  } catch (error) {
    console.error("admin user detail error:", error);
    return res.status(500).json({ success: false, error: "Failed to load user details" });
  }
});

app.patch("/api/admin/users/:profileId/status", requireAdmin, async (req, res) => {
  try {
    const status = String(req.body?.status || "").trim().toLowerCase();
    if (!["active", "suspended"].includes(status)) {
      return res.status(400).json({ success: false, error: "Status must be active or suspended" });
    }

    const target = await Profile.findById(req.params.profileId);
    if (!target) return res.status(404).json({ success: false, error: "User not found" });
    if (String(target._id) === String(req.adminProfile._id)) {
      return res.status(400).json({ success: false, error: "You cannot suspend your own admin account" });
    }
    if (target.role === "admin" && status === "suspended") {
      return res.status(403).json({ success: false, error: "Admin accounts cannot be suspended from this dashboard" });
    }

    const previousStatus = target.accountStatus || "active";
    target.accountStatus = status;
    target.suspendedAt = status === "suspended" ? new Date() : null;
    target.suspendedReason = status === "suspended" ? String(req.body?.reason || "Suspended by administrator").slice(0, 200) : "";
    if (status === "suspended") target.activeChat = false;
    await target.save();

    if (status === "suspended") {
      await AuthSession.updateMany({ profileId: target._id, revokedAt: null }, { $set: { revokedAt: new Date() } });
      const socketIds = profileSockets[String(target._id)];
      if (socketIds) {
        [...socketIds].forEach((socketId) => {
          io.to(socketId).emit("account_suspended", { profileId: String(target._id) });
          io.sockets.sockets.get(socketId)?.disconnect(true);
        });
      }
    }

    await recordAdminAudit(req, {
      action: status === "suspended" ? "account.suspended" : "account.reactivated",
      target,
      details: {
        previousStatus,
        nextStatus: status,
        reason: target.suspendedReason || "",
        sessionsRevoked: status === "suspended",
      },
    });

    io.emit("profiles_updated");
    return res.json({ success: true, data: adminUserShape(target, target.lastLoginAt) });
  } catch (error) {
    console.error("admin status update error:", error);
    return res.status(500).json({ success: false, error: "Failed to update account status" });
  }
});


app.post("/api/admin/users/:profileId/send-password-reset", requireAdmin, async (req, res) => {
  try {
    const target = await Profile.findById(req.params.profileId)
      .select("+passwordResetTokenHash +passwordResetExpiresAt displayName email accountStatus");
    if (!target) return res.status(404).json({ success: false, error: "User not found" });
    if (!target.email) {
      return res.status(400).json({
        success: false,
        error: "This user does not have an email address. A reset link cannot be delivered.",
      });
    }

    if (!notificationService.isConfigured() && !SHOW_DEVELOPMENT_RESET_LINKS) {
      return res.status(503).json({ success: false, error: "Email is not set up on the server, so a reset link cannot be sent." });
    }

    const resetUrl = await issuePasswordResetLink(target);
    const delivery = await notificationService.passwordReset(target, resetUrl, PASSWORD_RESET_EXPIRES_MINUTES);

    const payload = {
      success: true,
      message: delivery?.delivered
        ? `Password reset instructions were sent to ${target.email}.`
        : "Password reset link generated successfully.",
      data: {
        email: target.email,
        expiresInMinutes: PASSWORD_RESET_EXPIRES_MINUTES,
        delivered: Boolean(delivery?.delivered),
      },
    };

    if (SHOW_DEVELOPMENT_RESET_LINKS && delivery?.developmentPreview) {
      payload.data.developmentResetUrl = resetUrl;
    }

    await recordAdminAudit(req, {
      action: "password_reset.requested",
      target,
      details: { delivered: Boolean(delivery?.delivered), expiresInMinutes: PASSWORD_RESET_EXPIRES_MINUTES },
    });

    return res.json(payload);
  } catch (error) {
    console.error("admin password reset error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to create password reset request",
    });
  }
});

app.post("/api/admin/users/:profileId/revoke-sessions", requireAdmin, async (req, res) => {
  try {
    const target = await Profile.findById(req.params.profileId).select("_id displayName role");
    if (!target) return res.status(404).json({ success: false, error: "User not found" });
    if (String(target._id) === String(req.adminProfile._id)) {
      return res.status(400).json({ success: false, error: "Use your Security settings to manage your own sessions" });
    }

    const result = await AuthSession.updateMany(
      { profileId: target._id, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
    const socketIds = profileSockets[String(target._id)];
    if (socketIds) {
      [...socketIds].forEach((socketId) => {
        io.to(socketId).emit("session_revoked", { profileId: String(target._id) });
        io.sockets.sockets.get(socketId)?.disconnect(true);
      });
    }

    await recordAdminAudit(req, {
      action: "sessions.revoked",
      target,
      details: { revokedCount: result.modifiedCount || 0 },
    });

    return res.json({ success: true, data: { revokedCount: result.modifiedCount || 0 } });
  } catch (error) {
    console.error("admin revoke sessions error:", error);
    return res.status(500).json({ success: false, error: "Failed to revoke sessions" });
  }
});

app.get("/api", (req, res) => {
  res.send("Server is working");
});

app.post("/api/session/init", async (req, res) => {
  try {
    const installId = getInstallId(req);

    if (!installId) {
      return res.status(400).json({
        success: false,
        error: "installId is required",
      });
    }

    const tokenPayload = verifyAuthToken(getBearerToken(req));
    let profile = tokenPayload?.profileId ? await Profile.findById(tokenPayload.profileId) : await Profile.findOne({ installId });

    if (!profile) {
      profile = await Profile.create({
        installId,
        displayName: "",
        nameLocked: false,
        activeChat: false,
      });
    }

    return res.json({
      success: true,
      data: {
        installId: profile.installId,
        profileId: profile._id,
        displayName: profile.displayName,
        profileStatus: profile.profileStatus || "Available now",
        avatarUrl: profile.avatarUrl || "",
        email: profile.email || "",
        phone: profile.phone || "",
        nameLocked: profile.nameLocked,
        activeChat: profile.activeChat,
        role: profile.role || (isConfiguredAdminEmail(profile.email) ? "admin" : "user"),
        accountStatus: profile.accountStatus || "active",
      lastSeenAt: profile.lastSeenAt || null,
      online: Boolean(profileSockets[String(profile._id)]?.size),
      },
    });
  } catch (error) {
    console.error("session/init error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to initialize session",
    });
  }
});

app.post("/api/session/set-name", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const displayName = (req.body.displayName || "").trim();

    if (!installId) {
      return res.status(400).json({
        success: false,
        error: "installId is required",
      });
    }

    if (!displayName) {
      return res.status(400).json({
        success: false,
        error: "displayName is required",
      });
    }

    if (displayName.length > 30) {
      return res.status(400).json({
        success: false,
        error: "Name must be 30 characters or fewer",
      });
    }

    const existing = await Profile.findOne({ installId });

    const duplicateName = await Profile.findOne({
      displayName,
      activeChat: true,
      nameLocked: true,
      installId: { $ne: installId },
    });

    if (duplicateName) {
      return res.status(409).json({
        success: false,
        error: "That name is already in use right now",
      });
    }

    const profile = await Profile.findOneAndUpdate(
      { installId },
      {
        $set: {
          displayName,
          nameLocked: true,
          activeChat: true,
        },
        $setOnInsert: { installId },
      },
      { upsert: true, returnDocument: "after" }
    );

    io.emit("profiles_updated");

    return res.json({
      success: true,
      data: {
        installId: profile.installId,
        profileId: profile._id,
        displayName: profile.displayName,
        profileStatus: profile.profileStatus || "Available now",
        avatarUrl: profile.avatarUrl || "",
        email: profile.email || "",
        phone: profile.phone || "",
        nameLocked: profile.nameLocked,
        activeChat: profile.activeChat,
        role: profile.role || (isConfiguredAdminEmail(profile.email) ? "admin" : "user"),
        accountStatus: profile.accountStatus || "active",
      lastSeenAt: profile.lastSeenAt || null,
      online: Boolean(profileSockets[String(profile._id)]?.size),
      },
    });
  } catch (error) {
    console.error("session/set-name error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to save name",
    });
  }
});


app.post("/api/profile", (req, res) => {
  upload.single("avatar")(req, res, async (uploadError) => {
    try {
      if (uploadError) {
        console.error("Profile upload error:", uploadError);
        return res.status(400).json({
          success: false,
          error: uploadError.message || "Profile image upload failed",
        });
      }

      if (req.file && !String(req.file.mimetype || "").startsWith("image/")) {
        return res.status(400).json({
          success: false,
          error: "Please choose a valid image file.",
        });
      }

      const tokenPayload = verifyAuthToken(getBearerToken(req));
      const requestInstallId = getInstallId(req);

      // Prefer the authenticated profile ID. The install ID fallback keeps
      // previously claimed accounts compatible while they migrate to JWT auth.
      let profile = null;
      if (tokenPayload?.profileId) {
        profile = await Profile.findById(tokenPayload.profileId);
      }
      if (!profile && requestInstallId) {
        profile = await Profile.findOne({ installId: requestInstallId });
      }

      if (!profile) {
        return res.status(401).json({
          success: false,
          error: "Your session has expired. Please sign in again.",
        });
      }

      const displayName = String(req.body?.displayName || "").trim();
      const profileStatus =
        String(req.body?.profileStatus || "").trim() || "Available now";

      if (!displayName) {
        return res.status(400).json({
          success: false,
          error: "Display name is required.",
        });
      }

      const duplicateName = await Profile.findOne({
        _id: { $ne: profile._id },
        displayName: { $regex: `^${escapeRegex(displayName)}$`, $options: "i" },
      }).lean();

      if (duplicateName) {
        return res.status(409).json({
          success: false,
          error: "That display name is already in use.",
        });
      }

      profile.displayName = displayName;
      profile.profileStatus = profileStatus;
      profile.nameLocked = true;
      profile.activeChat = true;

      if (req.file?.path) {
        profile.avatarUrl = req.file.path;
      }

      await profile.save();
      io.emit("profiles_updated");

      return res.json({
        success: true,
        data: {
          installId: profile.installId,
          profileId: profile._id,
          _id: profile._id,
          email: profile.email || "",
          phone: profile.phone || "",
          displayName: profile.displayName || "",
          profileStatus: profile.profileStatus || "Available now",
          avatarUrl: profile.avatarUrl || "",
          username: profile.username || "",
          pinnedRooms: profile.pinnedRooms || [],
          archivedRooms: profile.archivedRooms || [],
          mutedRooms: profile.mutedRooms || [],
          manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
          keepArchivedOnNewMessage: profile.keepArchivedOnNewMessage !== false,
          nameLocked: profile.nameLocked,
          activeChat: profile.activeChat,
          role: profile.role || (isConfiguredAdminEmail(profile.email) ? "admin" : "user"),
          accountStatus: profile.accountStatus || "active",
      lastSeenAt: profile.lastSeenAt || null,
      online: Boolean(profileSockets[String(profile._id)]?.size),
        },
      });
    } catch (error) {
      console.error("Profile update error:", error);
      const message = error?.name === "ValidationError"
        ? Object.values(error.errors || {}).map((item) => item.message).join(" ")
        : error?.code === 11000
          ? "That profile name or username is already in use."
          : error?.message || "Profile update failed.";
      return res.status(500).json({
        success: false,
        error: message,
      });
    }
  });
});


app.get("/api/chat-preferences", async (req, res) => {
  try {
    const tokenPayload = verifyAuthToken(getBearerToken(req));
    if (!tokenPayload?.profileId) return res.status(401).json({ success: false, error: "Please sign in again." });
    const profile = await Profile.findById(tokenPayload.profileId).select("pinnedRooms archivedRooms mutedRooms manuallyUnreadRooms keepArchivedOnNewMessage").lean();
    if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });
    return res.json({
      success: true,
      data: {
        pinnedRooms: profile.pinnedRooms || [],
        archivedRooms: profile.archivedRooms || [],
        mutedRooms: profile.mutedRooms || [],
        manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
        keepArchivedOnNewMessage: profile.keepArchivedOnNewMessage !== false,
      },
    });
  } catch (error) {
    console.error("chat preferences load error:", error);
    return res.status(500).json({ success: false, error: "Failed to load chat preferences." });
  }
});

app.patch("/api/chat-preferences/pinned-order", async (req, res) => {
  try {
    const tokenPayload = verifyAuthToken(getBearerToken(req));
    if (!tokenPayload?.profileId) return res.status(401).json({ success: false, error: "Please sign in again." });

    const requested = Array.isArray(req.body?.roomSlugs) ? req.body.roomSlugs : [];
    const roomSlugs = [...new Set(requested.map((value) => String(value || "").trim()).filter(Boolean))];
    if (roomSlugs.length > 5) return res.status(400).json({ success: false, error: "You can pin a maximum of five chats." });

    const profile = await Profile.findById(tokenPayload.profileId)
      .select("pinnedRooms archivedRooms mutedRooms manuallyUnreadRooms keepArchivedOnNewMessage");
    if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });

    const rooms = await Room.find({ slug: { $in: roomSlugs } }).select("slug isSaved isDirect participants").lean();
    const roomsBySlug = new Map(rooms.map((room) => [room.slug, room]));
    for (const slug of roomSlugs) {
      const room = roomsBySlug.get(slug);
      if (!room || room.isSaved || !profileCanAccessRoom(profile, room)) {
        return res.status(400).json({ success: false, error: "One or more chats cannot be pinned." });
      }
    }

    profile.pinnedRooms = roomSlugs;
    await profile.save();
    io.emit("profiles_updated");
    return res.json({ success: true, data: {
      pinnedRooms: profile.pinnedRooms || [], archivedRooms: profile.archivedRooms || [],
      mutedRooms: profile.mutedRooms || [], manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
      keepArchivedOnNewMessage: profile.keepArchivedOnNewMessage !== false,
    }});
  } catch (error) {
    console.error("pinned chat order update error:", error);
    return res.status(500).json({ success: false, error: "Failed to save pinned chat order." });
  }
});

app.patch("/api/chat-preferences/archive-behaviour", async (req, res) => {
  try {
    const tokenPayload = verifyAuthToken(getBearerToken(req));
    if (!tokenPayload?.profileId) return res.status(401).json({ success: false, error: "Please sign in again." });
    const profile = await Profile.findById(tokenPayload.profileId)
      .select("pinnedRooms archivedRooms mutedRooms manuallyUnreadRooms keepArchivedOnNewMessage");
    if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });
    profile.keepArchivedOnNewMessage = req.body?.keepArchivedOnNewMessage !== false;
    await profile.save();
    return res.json({ success: true, data: {
      pinnedRooms: profile.pinnedRooms || [], archivedRooms: profile.archivedRooms || [],
      mutedRooms: profile.mutedRooms || [], manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
      keepArchivedOnNewMessage: profile.keepArchivedOnNewMessage !== false,
    }});
  } catch (error) {
    console.error("archive behaviour update error:", error);
    return res.status(500).json({ success: false, error: "Failed to update archive behaviour." });
  }
});

app.patch("/api/chat-preferences/:roomSlug", async (req, res) => {
  try {
    const tokenPayload = verifyAuthToken(getBearerToken(req));
    if (!tokenPayload?.profileId) return res.status(401).json({ success: false, error: "Please sign in again." });
    const roomSlug = String(req.params.roomSlug || "").trim();
    const action = String(req.body?.action || "").trim();
    const enabled = Boolean(req.body?.enabled);
    const fieldMap = { pin: "pinnedRooms", archive: "archivedRooms", mute: "mutedRooms", unread: "manuallyUnreadRooms" };
    const field = fieldMap[action];
    if (!roomSlug || !field) return res.status(400).json({ success: false, error: "Invalid chat preference request." });

    const profile = await Profile.findById(tokenPayload.profileId)
      .select("pinnedRooms archivedRooms mutedRooms manuallyUnreadRooms keepArchivedOnNewMessage");
    if (!profile) return res.status(404).json({ success: false, error: "Profile not found." });

    if (action === "pin") {
      const room = await Room.findOne({ slug: roomSlug }).select("slug isSaved isDirect participants").lean();
      if (!room || !profileCanAccessRoom(profile, room)) {
        return res.status(404).json({ success: false, error: "Chat not found." });
      }
      if (room.isSaved || roomSlug.startsWith("saved:")) {
        return res.status(400).json({ success: false, error: "Saved Messages is always placed first and does not need pinning." });
      }

      const current = [...new Set((profile.pinnedRooms || []).filter((slug) => slug && !String(slug).startsWith("saved:")))];
      if (enabled && !current.includes(roomSlug)) {
        if (current.length >= 5) return res.status(400).json({ success: false, error: "You can pin a maximum of five chats." });
        current.push(roomSlug);
      } else if (!enabled) {
        profile.pinnedRooms = current.filter((slug) => slug !== roomSlug);
      }
      if (enabled) profile.pinnedRooms = current;
      await profile.save();
    } else {
      const current = new Set(profile[field] || []);
      if (enabled) current.add(roomSlug); else current.delete(roomSlug);
      profile[field] = [...current];
      await profile.save();
    }

    io.emit("profiles_updated");
    return res.json({ success: true, data: {
      pinnedRooms: profile.pinnedRooms || [], archivedRooms: profile.archivedRooms || [],
      mutedRooms: profile.mutedRooms || [], manuallyUnreadRooms: profile.manuallyUnreadRooms || [],
      keepArchivedOnNewMessage: profile.keepArchivedOnNewMessage !== false,
    }});
  } catch (error) {
    console.error("chat preferences update error:", error);
    return res.status(500).json({ success: false, error: error?.message || "Failed to update chat preference." });
  }
});

async function restoreArchivedRoomForNewMessage(roomSlug, senderProfileId) {
  if (!roomSlug || String(roomSlug).startsWith("saved:")) return;
  await Profile.updateMany(
    { _id: { $ne: senderProfileId }, archivedRooms: roomSlug, keepArchivedOnNewMessage: false },
    { $pull: { archivedRooms: roomSlug } }
  );
}

app.get("/api/push/public-key", (req, res) => {
  if (!VAPID_PUBLIC_KEY) {
    return res.status(500).json({ success: false, error: "VAPID_PUBLIC_KEY is not configured" });
  }

  return res.json({ success: true, publicKey: VAPID_PUBLIC_KEY });
});

app.post("/api/push/subscribe", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { subscription } = req.body || {};

    if (!installId || !subscription?.endpoint) {
      return res.status(400).json({ success: false, error: "installId and subscription are required" });
    }

    const profile = await getProfileByInstallId(installId);
    if (!profile) {
      return res.status(404).json({ success: false, error: "Profile not found" });
    }

    const current = profile.pushSubscriptions || [];
    const exists = current.some((item) => item?.endpoint === subscription.endpoint);
    if (!exists) {
      profile.pushSubscriptions = [...current, subscription];
      await profile.save();
    }

    return res.json({ success: true });
  } catch (error) {
    console.error("push subscribe error:", error);
    return res.status(500).json({ success: false, error: "Failed to save push subscription" });
  }
});

app.get("/api/unread-counts", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) return res.json({});

    const counts = await getUnreadCountsForProfileId(currentProfile._id);
    return res.json(counts);
  } catch (error) {
    console.error("unread-counts error:", error);
    return res.status(500).json({ success: false, error: "Failed to load unread counts" });
  }
});

app.get("/api/privacy", async (req, res) => {
  try {
    const profile = await getAuthenticatedProfile(req);
    if (!profile) return res.status(401).json({ success: false, error: "Sign in required" });
    return res.json({
      success: true,
      data: {
        lastSeenPrivacy: profile.lastSeenPrivacy || "everyone",
        onlinePrivacy: profile.onlinePrivacy || "everyone",
        profilePhotoPrivacy: profile.profilePhotoPrivacy || "everyone",
        readReceipts: profile.readReceipts !== false,
      },
    });
  } catch (error) {
    console.error("privacy get error:", error);
    return res.status(500).json({ success: false, error: "Failed to load privacy settings" });
  }
});

app.patch("/api/privacy", async (req, res) => {
  try {
    const profile = await getAuthenticatedProfile(req);
    if (!profile) return res.status(401).json({ success: false, error: "Sign in required" });

    const allowedVisibility = new Set(["everyone", "contacts", "nobody"]);
    const allowedOnline = new Set(["everyone", "same_as_last_seen", "nobody"]);
    const lastSeenPrivacy = String(req.body?.lastSeenPrivacy || profile.lastSeenPrivacy || "everyone");
    const onlinePrivacy = String(req.body?.onlinePrivacy || profile.onlinePrivacy || "everyone");
    const profilePhotoPrivacy = String(req.body?.profilePhotoPrivacy || profile.profilePhotoPrivacy || "everyone");

    if (!allowedVisibility.has(lastSeenPrivacy) || !allowedVisibility.has(profilePhotoPrivacy) || !allowedOnline.has(onlinePrivacy)) {
      return res.status(400).json({ success: false, error: "Invalid privacy setting" });
    }

    profile.lastSeenPrivacy = lastSeenPrivacy;
    profile.onlinePrivacy = onlinePrivacy;
    profile.profilePhotoPrivacy = profilePhotoPrivacy;
    if (typeof req.body?.readReceipts === "boolean") profile.readReceipts = req.body.readReceipts;
    await profile.save();

    io.emit("profiles_updated");
    await emitPresenceUpdate(profile._id, io);

    return res.json({
      success: true,
      data: {
        lastSeenPrivacy: profile.lastSeenPrivacy,
        onlinePrivacy: profile.onlinePrivacy,
        profilePhotoPrivacy: profile.profilePhotoPrivacy,
        readReceipts: profile.readReceipts !== false,
      },
    });
  } catch (error) {
    console.error("privacy update error:", error);
    return res.status(500).json({ success: false, error: "Failed to update privacy settings" });
  }
});

app.get("/api/profiles", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const currentProfile = await getProfileByInstallId(installId);

    if (
      !currentProfile ||
      !currentProfile.nameLocked ||
      !currentProfile.activeChat
    ) {
      return res.json([]);
    }

    const profiles = await Profile.find({
      _id: { $ne: currentProfile._id },
      activeChat: true,
      nameLocked: true,
      displayName: { $ne: "" },
    })
      .sort({ displayName: 1 })
      .lean();

    return res.json(profiles.map((item) => publicProfileShape(item, currentProfile._id)));
  } catch (error) {
    console.error("profiles error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to load users",
    });
  }
});

/* =========================
   STATUS / UPDATES (24 HOURS)
========================= */

app.get("/api/statuses", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
    if ((currentProfile.accountStatus || "active") === "suspended") {
      return res.status(403).json({ success: false, error: "This account is suspended" });
    }

    const contactIds = (currentProfile.savedContacts || []).map(String);
    const otherOwners = contactIds.length
      ? await Profile.find({
          _id: { $in: contactIds },
          accountStatus: { $ne: "suspended" },
          activeChat: true,
          nameLocked: true,
        }).lean()
      : [];

    const ownerProfiles = [currentProfile, ...otherOwners].filter((owner) => canViewStatusOwner(currentProfile, owner));
    const ownerIds = ownerProfiles.map((owner) => owner._id);
    const ownersById = new Map(ownerProfiles.map((owner) => [String(owner._id), owner]));

    if (!ownerIds.length) return res.json({ success: true, data: [] });

    const statuses = await StatusUpdate.find({
      ownerProfileId: { $in: ownerIds },
      expiresAt: { $gt: new Date() },
    })
      .sort({ createdAt: -1 })
      .limit(250)
      .lean();

    return res.json({
      success: true,
      data: statuses.map((status) =>
        statusResponseShape(status, ownersById.get(String(status.ownerProfileId)), currentProfile)
      ),
    });
  } catch (error) {
    console.error("statuses list error:", error);
    return res.status(500).json({ success: false, error: "Failed to load status updates" });
  }
});

app.post("/api/statuses", (req, res) => {
  upload.single("media")(req, res, async (uploadError) => {
    try {
      if (uploadError) {
        return res.status(400).json({ success: false, error: uploadError.message || "Status photo upload failed" });
      }

      const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
      if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
      if ((currentProfile.accountStatus || "active") === "suspended") {
        return res.status(403).json({ success: false, error: "This account is suspended" });
      }

      const text = String(req.body?.text || "").trim().slice(0, 700);
      const hasMedia = Boolean(req.file);
      if (!text && !hasMedia) {
        return res.status(400).json({ success: false, error: "Add some text or choose a photo" });
      }
      if (hasMedia && !String(req.file.mimetype || "").startsWith("image/")) {
        return res.status(400).json({ success: false, error: "Status media must be an image" });
      }

      const createdAt = new Date();
      const expiresAt = new Date(createdAt.getTime() + 24 * 60 * 60 * 1000);
      const status = await StatusUpdate.create({
        ownerProfileId: currentProfile._id,
        type: hasMedia ? "image" : "text",
        text,
        mediaUrl: hasMedia ? (req.file.secure_url || req.file.path || "") : "",
        mimeType: hasMedia ? (req.file.mimetype || "") : "",
        viewers: [],
        expiresAt,
      });

      io.emit("statuses_updated", { ownerProfileId: String(currentProfile._id) });
      return res.status(201).json({
        success: true,
        data: statusResponseShape(status.toObject({ flattenMaps: true }), currentProfile, currentProfile),
      });
    } catch (error) {
      console.error("create status error:", error);
      return res.status(500).json({ success: false, error: "Failed to post status" });
    }
  });
});

app.post("/api/statuses/:statusId/view", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const status = await StatusUpdate.findById(req.params.statusId);
    if (!status || new Date(status.expiresAt).getTime() <= Date.now()) {
      return res.status(404).json({ success: false, error: "Status is no longer available" });
    }

    const owner = await Profile.findById(status.ownerProfileId);
    if (!owner || !canViewStatusOwner(currentProfile, owner)) {
      return res.status(403).json({ success: false, error: "You cannot view this status" });
    }

    if (!idsEqual(status.ownerProfileId, currentProfile._id)) {
      await StatusUpdate.updateOne(
        { _id: status._id },
        { $addToSet: { viewers: currentProfile._id } }
      );
    }

    return res.json({ success: true });
  } catch (error) {
    console.error("status view error:", error);
    return res.status(500).json({ success: false, error: "Failed to update status view" });
  }
});

// A reply to a status is a normal direct message that quotes the status.
app.post("/api/statuses/:statusId/reply", async (req, res) => {
  try {
    const currentProfile = await getAuthenticatedProfile(req);
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
    if ((currentProfile.accountStatus || "active") === "suspended") {
      return res.status(403).json({ success: false, error: "This account is suspended" });
    }
    if (!currentProfile.nameLocked || !currentProfile.displayName) {
      return res.status(403).json({ success: false, error: "You must start a chat session first" });
    }

    const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
    if (!content) return res.status(400).json({ success: false, error: "Write a reply first" });
    if (content.length > 4000) {
      return res.status(400).json({ success: false, error: "Replies are limited to 4,000 characters" });
    }

    const { statusId } = req.params;
    const status = mongoose.Types.ObjectId.isValid(statusId) ? await StatusUpdate.findById(statusId) : null;
    if (!status || new Date(status.expiresAt).getTime() <= Date.now()) {
      return res.status(404).json({ success: false, error: "Status is no longer available" });
    }
    if (idsEqual(status.ownerProfileId, currentProfile._id)) {
      return res.status(400).json({ success: false, error: "You cannot reply to your own status" });
    }

    const owner = await Profile.findById(status.ownerProfileId);
    if (!owner || (owner.accountStatus || "active") === "suspended" || !canViewStatusOwner(currentProfile, owner)) {
      return res.status(403).json({ success: false, error: "You cannot reply to this status" });
    }

    const roomSlug = normalizeDirectSlug(currentProfile._id, owner._id);
    let room = await Room.findOne({ slug: roomSlug });
    if (!room) {
      room = await Room.create({
        name: `${currentProfile.displayName} & ${owner.displayName}`,
        slug: roomSlug,
        isDirect: true,
        participants: [currentProfile._id, owner._id],
      });
    }

    const message = await Message.create({
      roomSlug,
      sender: currentProfile.displayName,
      senderProfileId: currentProfile._id,
      content,
      type: "text",
      status: "sent",
      statusReply: {
        statusId: status._id,
        ownerProfileId: owner._id,
        ownerName: owner.displayName || "",
        type: status.type,
        text: status.text,
        mediaUrl: status.mediaUrl,
      },
      expiresAt: disappearingExpiryForRoom(room),
    });

    await Room.updateOne(
      { slug: roomSlug },
      { $set: { lastMessageText: messagePreviewText(message), lastMessageAt: message.createdAt } }
    );
    await restoreArchivedRoomForNewMessage(roomSlug, currentProfile._id);
    const plainMessage = message.toObject({ flattenMaps: true });
    await emitMessageToRoomParticipants(roomSlug, plainMessage, io);
    await emitUnreadCountsForRoom(roomSlug, io);
    io.emit("rooms_updated");
    res.status(201).json({ success: true, data: plainMessage });

    // The reply is already delivered, so a push problem must not look like a failed send.
    notifyMessagePush(roomSlug, plainMessage, currentProfile._id).catch((error) => {
      console.error("status reply push error:", error);
    });
    return undefined;
  } catch (error) {
    console.error("status reply error:", error);
    return res.status(500).json({ success: false, error: "Failed to send reply" });
  }
});

app.delete("/api/statuses/:statusId", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const status = await StatusUpdate.findById(req.params.statusId);
    if (!status) return res.status(404).json({ success: false, error: "Status not found" });
    if (!idsEqual(status.ownerProfileId, currentProfile._id)) {
      return res.status(403).json({ success: false, error: "You can only delete your own status" });
    }

    await StatusUpdate.deleteOne({ _id: status._id });
    await Message.updateMany(
      { "statusReply.statusId": status._id },
      { $set: { "statusReply.isDeleted": true, "statusReply.text": "", "statusReply.mediaUrl": "" } }
    );
    io.emit("statuses_updated", { ownerProfileId: String(currentProfile._id) });
    return res.json({ success: true });
  } catch (error) {
    console.error("delete status error:", error);
    return res.status(500).json({ success: false, error: "Failed to delete status" });
  }
});

app.post("/api/direct-room", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { targetProfileId } = req.body;

    const currentProfile = await getProfileByInstallId(installId);

    if (
      !currentProfile ||
      !currentProfile.nameLocked ||
      !currentProfile.activeChat
    ) {
      return res.status(403).json({
        success: false,
        error: "You must start a chat session first",
      });
    }

    if (!targetProfileId) {
      return res.status(400).json({
        success: false,
        error: "targetProfileId is required",
      });
    }

    if (idsEqual(currentProfile._id, targetProfileId)) {
      return res.status(400).json({
        success: false,
        error: "You cannot start a direct chat with yourself",
      });
    }

    const targetProfile = await Profile.findById(targetProfileId);
    if (!targetProfile || !targetProfile.activeChat || !targetProfile.nameLocked) {
      return res.status(404).json({
        success: false,
        error: "Target user is not available",
      });
    }

    const blockState = {
      blockedByMe: profileHasBlocked(currentProfile, targetProfile._id),
      blockedMe: profileHasBlocked(targetProfile, currentProfile._id),
    };
    if (blockState.blockedByMe || blockState.blockedMe) {
      return res.status(403).json({
        success: false,
        error: blockState.blockedByMe ? "Unblock this contact before starting a chat" : "This contact is not available for direct messaging",
        code: "DIRECT_CHAT_BLOCKED",
      });
    }

    const slug = normalizeDirectSlug(currentProfile._id, targetProfile._id);
    const roomName = `${currentProfile.displayName} & ${targetProfile.displayName}`;

    let room = await Room.findOne({ slug });

    if (!room) {
      room = await Room.create({
        name: roomName,
        slug,
        isDirect: true,
        participants: [currentProfile._id, targetProfile._id],
      });
    }

    io.emit("rooms_updated");

    return res.json({
      success: true,
      data: roomResponseShape(room, currentProfile._id),
    });
  } catch (error) {
    console.error("direct-room error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to create direct room",
    });
  }
});


/* =========================
   CONTACTS & BLOCKING
========================= */

app.get("/api/contacts", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const profiles = await Profile.find({
      _id: { $ne: currentProfile._id },
      activeChat: true,
      nameLocked: true,
      displayName: { $ne: "" },
    }).sort({ displayName: 1 }).lean();

    const saved = new Set((currentProfile.savedContacts || []).map(String));
    const favorites = new Set((currentProfile.favoriteContacts || []).map(String));
    const blocked = new Set((currentProfile.blockedProfiles || []).map(String));

    return res.json({
      success: true,
      data: profiles.map((item) => ({
        ...publicProfileShape(item, currentProfile._id),
        isSaved: saved.has(String(item._id)),
        isFavorite: favorites.has(String(item._id)),
        isBlocked: blocked.has(String(item._id)),
      })),
    });
  } catch (error) {
    console.error("contacts error:", error);
    return res.status(500).json({ success: false, error: "Failed to load contacts" });
  }
});

app.patch("/api/contacts/:profileId", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
    const targetId = String(req.params.profileId || "");
    if (!mongoose.isValidObjectId(targetId) || idsEqual(targetId, currentProfile._id)) {
      return res.status(400).json({ success: false, error: "Invalid contact" });
    }
    const target = await Profile.findById(targetId).select("_id displayName").lean();
    if (!target) return res.status(404).json({ success: false, error: "Contact not found" });

    const saved = new Set((currentProfile.savedContacts || []).map(String));
    const favorites = new Set((currentProfile.favoriteContacts || []).map(String));
    if (typeof req.body?.saved === "boolean") {
      if (req.body.saved) saved.add(targetId); else { saved.delete(targetId); favorites.delete(targetId); }
    }
    if (typeof req.body?.favorite === "boolean") {
      if (req.body.favorite) { saved.add(targetId); favorites.add(targetId); } else favorites.delete(targetId);
    }
    currentProfile.savedContacts = [...saved];
    currentProfile.favoriteContacts = [...favorites];
    await currentProfile.save();
    return res.json({ success: true, data: { profileId: targetId, savedContacts: currentProfile.savedContacts, favoriteContacts: currentProfile.favoriteContacts } });
  } catch (error) {
    console.error("contact update error:", error);
    return res.status(500).json({ success: false, error: "Failed to update contact" });
  }
});

app.post("/api/contacts/:profileId/block", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
    const targetId = String(req.params.profileId || "");
    if (!mongoose.isValidObjectId(targetId) || idsEqual(targetId, currentProfile._id)) return res.status(400).json({ success: false, error: "Invalid contact" });
    const target = await Profile.findById(targetId).select("_id displayName").lean();
    if (!target) return res.status(404).json({ success: false, error: "Contact not found" });
    const blocked = new Set((currentProfile.blockedProfiles || []).map(String));
    blocked.add(targetId);
    currentProfile.blockedProfiles = [...blocked];
    currentProfile.favoriteContacts = (currentProfile.favoriteContacts || []).filter((id) => !idsEqual(id, targetId));
    await currentProfile.save();
    return res.json({ success: true, data: { profileId: targetId, blocked: true, blockedProfiles: currentProfile.blockedProfiles, favoriteContacts: currentProfile.favoriteContacts } });
  } catch (error) {
    console.error("block contact error:", error);
    return res.status(500).json({ success: false, error: "Failed to block contact" });
  }
});

app.delete("/api/contacts/:profileId/block", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
    const targetId = String(req.params.profileId || "");
    currentProfile.blockedProfiles = (currentProfile.blockedProfiles || []).filter((id) => !idsEqual(id, targetId));
    await currentProfile.save();
    return res.json({ success: true, data: { profileId: targetId, blocked: false, blockedProfiles: currentProfile.blockedProfiles } });
  } catch (error) {
    console.error("unblock contact error:", error);
    return res.status(500).json({ success: false, error: "Failed to unblock contact" });
  }
});


/* =========================
   GROUP MANAGEMENT
========================= */

app.post("/api/groups", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const name = String(req.body?.name || "").trim().slice(0, 60);
    const requestedIds = Array.isArray(req.body?.participantIds) ? req.body.participantIds : [];
    if (name.length < 2) return res.status(400).json({ success: false, error: "Group name must contain at least 2 characters" });

    const validMembers = await Profile.find({
      _id: { $in: requestedIds },
      accountStatus: { $ne: "suspended" },
      nameLocked: true,
    }).select("_id").lean();

    const participantIds = [...new Set([String(currentProfile._id), ...validMembers.map((item) => String(item._id))])];
    if (participantIds.length < 2) return res.status(400).json({ success: false, error: "Select at least one other person for the group" });
    if (participantIds.length > 256) return res.status(400).json({ success: false, error: "Groups are limited to 256 members" });

    const slug = `group-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const room = await Room.create({
      name,
      slug,
      isDirect: false,
      isGroup: true,
      ownerProfileId: currentProfile._id,
      groupAdmins: [currentProfile._id],
      participants: participantIds,
    });

    io.emit("rooms_updated");
    return res.status(201).json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("create group error:", error);
    return res.status(500).json({ success: false, error: "Failed to create group" });
  }
});

app.patch("/api/groups/:roomSlug", (req, res) => {
  upload.single("avatar")(req, res, async (uploadError) => {
    try {
      if (uploadError) return res.status(400).json({ success: false, error: uploadError.message || "Group photo upload failed" });
      const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
      if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });
      const room = await Room.findOne({ slug: req.params.roomSlug, isGroup: true });
      if (!room || !profileCanAccessRoom(currentProfile, room)) return res.status(404).json({ success: false, error: "Group not found" });
      if (!isGroupAdmin(room, currentProfile._id)) return res.status(403).json({ success: false, error: "Only group admins can edit group details" });
      if (req.file && !String(req.file.mimetype || "").startsWith("image/")) return res.status(400).json({ success: false, error: "Please choose a valid image file" });

      if (typeof req.body?.name === "string") {
        const name = req.body.name.trim().slice(0, 60);
        if (name.length < 2) return res.status(400).json({ success: false, error: "Group name must contain at least 2 characters" });
        room.name = name;
      }
      if (req.file?.path) room.groupAvatarUrl = req.file.path;
      await room.save();
      io.emit("rooms_updated");
      return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
    } catch (error) {
      console.error("update group error:", error);
      return res.status(500).json({ success: false, error: "Failed to update group" });
    }
  });
});

app.post("/api/groups/:roomSlug/members", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    const room = await Room.findOne({ slug: req.params.roomSlug, isGroup: true });
    if (!currentProfile || !room) return res.status(404).json({ success: false, error: "Group not found" });
    if (!isGroupAdmin(room, currentProfile._id)) return res.status(403).json({ success: false, error: "Only group admins can add members" });
    const profileId = String(req.body?.profileId || "");
    const target = await Profile.findById(profileId).select("_id accountStatus nameLocked").lean();
    if (!target || target.accountStatus === "suspended" || !target.nameLocked) return res.status(404).json({ success: false, error: "User is not available" });
    if (!(room.participants || []).some((id) => idsEqual(id, target._id))) room.participants.push(target._id);
    await room.save();
    io.emit("rooms_updated");
    return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("add group member error:", error);
    return res.status(500).json({ success: false, error: "Failed to add member" });
  }
});

app.delete("/api/groups/:roomSlug/members/:profileId", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    const room = await Room.findOne({ slug: req.params.roomSlug, isGroup: true });
    if (!currentProfile || !room) return res.status(404).json({ success: false, error: "Group not found" });
    if (!isGroupAdmin(room, currentProfile._id)) return res.status(403).json({ success: false, error: "Only group admins can remove members" });
    const targetId = req.params.profileId;
    if (idsEqual(room.ownerProfileId, targetId)) return res.status(400).json({ success: false, error: "The group owner cannot be removed" });
    room.participants = (room.participants || []).filter((id) => !idsEqual(id, targetId));
    room.groupAdmins = (room.groupAdmins || []).filter((id) => !idsEqual(id, targetId));
    await room.save();
    io.emit("rooms_updated");
    return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("remove group member error:", error);
    return res.status(500).json({ success: false, error: "Failed to remove member" });
  }
});

app.patch("/api/groups/:roomSlug/admins/:profileId", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    const room = await Room.findOne({ slug: req.params.roomSlug, isGroup: true });
    if (!currentProfile || !room) return res.status(404).json({ success: false, error: "Group not found" });
    if (!idsEqual(room.ownerProfileId, currentProfile._id)) return res.status(403).json({ success: false, error: "Only the group owner can change admin roles" });
    const targetId = req.params.profileId;
    if (!(room.participants || []).some((id) => idsEqual(id, targetId))) return res.status(400).json({ success: false, error: "That user is not a group member" });
    if (idsEqual(room.ownerProfileId, targetId)) return res.status(400).json({ success: false, error: "The group owner is always an admin" });
    const makeAdmin = req.body?.admin !== false;
    const admins = new Set((room.groupAdmins || []).map(String));
    if (makeAdmin) admins.add(String(targetId)); else admins.delete(String(targetId));
    admins.add(String(room.ownerProfileId));
    room.groupAdmins = [...admins];
    await room.save();
    io.emit("rooms_updated");
    return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("group admin update error:", error);
    return res.status(500).json({ success: false, error: "Failed to update admin role" });
  }
});

app.post("/api/groups/:roomSlug/leave", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    const room = await Room.findOne({ slug: req.params.roomSlug, isGroup: true });
    if (!currentProfile || !room || !profileCanAccessRoom(currentProfile, room)) return res.status(404).json({ success: false, error: "Group not found" });
    const remaining = (room.participants || []).filter((id) => !idsEqual(id, currentProfile._id));
    if (!remaining.length) {
      await Message.deleteMany({ roomSlug: room.slug });
      await Room.deleteOne({ _id: room._id });
      io.emit("rooms_updated");
      return res.json({ success: true, data: { deleted: true } });
    }
    if (idsEqual(room.ownerProfileId, currentProfile._id)) {
      const nextOwner = (room.groupAdmins || []).find((id) => !idsEqual(id, currentProfile._id) && remaining.some((pid) => idsEqual(pid, id))) || remaining[0];
      room.ownerProfileId = nextOwner;
    }
    room.participants = remaining;
    room.groupAdmins = (room.groupAdmins || []).filter((id) => !idsEqual(id, currentProfile._id));
    if (!(room.groupAdmins || []).some((id) => idsEqual(id, room.ownerProfileId))) room.groupAdmins.push(room.ownerProfileId);
    await room.save();
    io.emit("rooms_updated");
    return res.json({ success: true, data: { left: true } });
  } catch (error) {
    console.error("leave group error:", error);
    return res.status(500).json({ success: false, error: "Failed to leave group" });
  }
});

app.post("/api/saved-messages", async (req, res) => {
  try {
    const currentProfile = await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) {
      return res.status(401).json({ success: false, error: "Please sign in again" });
    }

    const room = await ensureSavedMessagesRoom(currentProfile);
    return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("saved-messages error:", error);
    return res.status(500).json({ success: false, error: "Failed to open Saved Messages" });
  }
});

app.get("/api/rooms", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const currentProfile = await getProfileByInstallId(installId);

    if (!currentProfile) {
      return res.json([]);
    }

    await ensureSavedMessagesRoom(currentProfile);

    const hiddenRows = await HiddenChat.find({ profileId: currentProfile._id }).lean();
    const hiddenSlugs = hiddenRows.map((row) => row.roomSlug);

    const rooms = await Room.find({
      slug: { $nin: hiddenSlugs },
      ...roomAccessQuery(currentProfile._id),
    })
      .sort({ lastMessageAt: -1, createdAt: -1 })
      .lean();

    return res.json(rooms.map((room) => roomResponseShape(room, currentProfile._id)));
  } catch (error) {
    console.error("rooms error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to load rooms",
    });
  }
});



/* =========================
   SCHEDULED MESSAGES
========================= */

app.get("/api/scheduled-messages", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const roomSlug = String(req.query?.roomSlug || "").trim();
    const query = {
      senderProfileId: currentProfile._id,
      status: { $in: ["pending", "processing"] },
    };
    if (roomSlug) query.roomSlug = roomSlug;

    const items = await ScheduledMessage.find(query).sort({ sendAt: 1 }).lean();
    return res.json({ success: true, data: items.map(scheduledMessageResponseShape) });
  } catch (error) {
    console.error("scheduled messages list error:", error);
    return res.status(500).json({ success: false, error: "Failed to load scheduled messages" });
  }
});

app.post("/api/scheduled-messages", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const roomSlug = String(req.body?.roomSlug || "").trim();
    const content = String(req.body?.content || "").trim();
    const sendAt = new Date(req.body?.sendAt || "");
    const replyToMessageId = req.body?.replyToMessageId || null;

    if (!roomSlug || !content) return res.status(400).json({ success: false, error: "Conversation and message are required" });
    if (content.length > 4000) return res.status(400).json({ success: false, error: "Scheduled messages are limited to 4,000 characters" });
    if (Number.isNaN(sendAt.getTime())) return res.status(400).json({ success: false, error: "Choose a valid date and time" });

    const minSendAt = Date.now() + 30 * 1000;
    const maxSendAt = Date.now() + 365 * 24 * 60 * 60 * 1000;
    if (sendAt.getTime() < minSendAt) return res.status(400).json({ success: false, error: "Schedule the message at least 30 seconds from now" });
    if (sendAt.getTime() > maxSendAt) return res.status(400).json({ success: false, error: "Scheduled messages can be set up to one year ahead" });

    const room = await Room.findOne({ slug: roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this conversation" });
    }

    const directBlock = await directRoomBlockState(room, currentProfile._id);
    if (directBlock.blocked) {
      return res.status(403).json({
        success: false,
        error: directBlock.blockedByMe ? "Unblock this contact before scheduling messages" : "This contact is not available for direct messaging",
      });
    }

    let replyTo = null;
    if (replyToMessageId) {
      const sourceReplyMessage = await Message.findById(replyToMessageId);
      if (sourceReplyMessage && sourceReplyMessage.roomSlug === roomSlug && !sourceReplyMessage.isDeleted) {
        replyTo = buildReplyPayload(sourceReplyMessage);
      }
    }

    const scheduled = await ScheduledMessage.create({
      roomSlug,
      senderProfileId: currentProfile._id,
      senderName: currentProfile.displayName || "User",
      content,
      replyTo,
      sendAt,
      status: "pending",
    });

    emitScheduledMessagesUpdated(currentProfile._id, roomSlug);
    return res.status(201).json({ success: true, data: scheduledMessageResponseShape(scheduled) });
  } catch (error) {
    console.error("schedule message error:", error);
    return res.status(500).json({ success: false, error: "Failed to schedule message" });
  }
});

app.delete("/api/scheduled-messages/:scheduledMessageId", async (req, res) => {
  try {
    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(getInstallId(req));
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const scheduled = await ScheduledMessage.findOne({
      _id: req.params.scheduledMessageId,
      senderProfileId: currentProfile._id,
    });
    if (!scheduled) return res.status(404).json({ success: false, error: "Scheduled message not found" });
    if (scheduled.status !== "pending") {
      return res.status(409).json({ success: false, error: scheduled.status === "processing" ? "This message is already being sent" : "This scheduled message can no longer be cancelled" });
    }

    scheduled.status = "cancelled";
    scheduled.cancelledAt = new Date();
    await scheduled.save();
    emitScheduledMessagesUpdated(currentProfile._id, scheduled.roomSlug);
    return res.json({ success: true, data: scheduledMessageResponseShape(scheduled) });
  } catch (error) {
    console.error("cancel scheduled message error:", error);
    return res.status(500).json({ success: false, error: "Failed to cancel scheduled message" });
  }
});

app.get("/api/messages/search", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const q = (req.query.q || "").toString().trim();
    const type = (req.query.type || "all").toString().trim().toLowerCase();
    const senderProfileId = (req.query.senderProfileId || "").toString().trim();
    const from = (req.query.from || "").toString().trim();
    const to = (req.query.to || "").toString().trim();
    const currentProfile = await getProfileByInstallId(installId);

    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    if (!q || q.length < 2) {
      return res.json({ success: true, data: [] });
    }

    const allowedTypes = new Set(["all", "messages", "media", "links", "docs"]);
    const normalizedType = allowedTypes.has(type) ? type : "all";

    const hiddenRows = await HiddenChat.find({ profileId: currentProfile._id }).lean();
    const hiddenSlugs = hiddenRows.map((row) => row.roomSlug);

    const accessibleRooms = await Room.find({
      slug: { $nin: hiddenSlugs },
      ...roomAccessQuery(currentProfile._id),
    }).lean();

    const roomSlugs = accessibleRooms.map((room) => room.slug);
    const roomsBySlug = Object.fromEntries(accessibleRooms.map((room) => [room.slug, room]));

    if (!roomSlugs.length) {
      return res.json({ success: true, data: [] });
    }

    const escapedQuery = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const matcher = new RegExp(escapedQuery, "i");
    const urlMatcher = /https?:\/\/[^\s]+/i;

    const messageQuery = {
      roomSlug: { $in: roomSlugs },
      isDeleted: { $ne: true },
      hiddenFor: { $ne: currentProfile._id },
      $and: [
        {
          $or: [
            { content: matcher },
            { fileName: matcher },
            { sender: matcher },
            { "replyTo.content": matcher },
            { "replyTo.fileName": matcher },
          ],
        },
      ],
    };

    if (senderProfileId && mongoose.Types.ObjectId.isValid(senderProfileId)) {
      messageQuery.senderProfileId = senderProfileId;
    }

    if (from || to) {
      messageQuery.createdAt = {};
      if (from) {
        const fromDate = new Date(`${from}T00:00:00.000Z`);
        if (!Number.isNaN(fromDate.getTime())) messageQuery.createdAt.$gte = fromDate;
      }
      if (to) {
        const toDate = new Date(`${to}T23:59:59.999Z`);
        if (!Number.isNaN(toDate.getTime())) messageQuery.createdAt.$lte = toDate;
      }
      if (!Object.keys(messageQuery.createdAt).length) delete messageQuery.createdAt;
    }

    if (normalizedType === "messages") {
      messageQuery.$and.push({ type: "text" });
    } else if (normalizedType === "media") {
      messageQuery.$and.push({
        $or: [
          { mimeType: /^image\//i },
          { mimeType: /^video\//i },
          { mimeType: /^audio\//i },
          { type: "audio" },
        ],
      });
    } else if (normalizedType === "links") {
      messageQuery.$and.push({ type: "text", content: urlMatcher });
    } else if (normalizedType === "docs") {
      messageQuery.$and.push({
        type: "file",
        mimeType: { $not: /^(image|video|audio)\//i },
      });
    }

    const messages = await Message.find(messageQuery)
      .sort({ createdAt: -1 })
      .limit(75)
      .lean();

    const results = messages.map((message) => {
      const room = roomsBySlug[message.roomSlug];
      const mimeType = message.mimeType || "";
      const isLink = message.type === "text" && urlMatcher.test(message.content || "");
      const isMedia =
        message.type === "audio" ||
        /^(image|video|audio)\//i.test(mimeType);
      const isDoc = message.type === "file" && !isMedia;
      const category = isLink ? "links" : isMedia ? "media" : isDoc ? "docs" : "messages";
      const categoryLabel = isLink ? "Link" : isMedia ? "Media" : isDoc ? "Document" : "Message";
      const preview =
        message.type === "audio"
          ? "🎤 Voice note"
          : message.type === "file"
            ? `📎 ${message.fileName || message.content || "Attachment"}`
            : message.content || message.fileName || "Message";

      return {
        _id: String(message._id),
        roomSlug: message.roomSlug,
        roomName: room?.name || message.roomSlug,
        sender: message.sender || "User",
        senderProfileId: message.senderProfileId || null,
        type: message.type || "text",
        category,
        categoryLabel,
        preview,
        fileName: message.fileName || "",
        fileUrl: message.fileUrl || "",
        mimeType,
        createdAt: message.createdAt,
      };
    });

    return res.json({ success: true, data: results });
  } catch (error) {
    console.error("message search error:", error);
    return res.status(500).json({ success: false, error: "Failed to search messages" });
  }
});


app.get("/api/rooms/:roomSlug/export", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { roomSlug } = req.params;
    const format = (req.query.format || "txt").toString().toLowerCase();

    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const room = await Room.findOne({ slug: roomSlug }).lean();
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    const clearRow = await ChatClear.findOne({ roomSlug, profileId: currentProfile._id }).lean();
    const notExpired = { $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] };
    const query = clearRow?.clearedAt
      ? { roomSlug, createdAt: { $gt: clearRow.clearedAt }, hiddenFor: { $ne: currentProfile._id }, ...notExpired }
      : { roomSlug, hiddenFor: { $ne: currentProfile._id }, ...notExpired };

    const messages = await Message.find(query)
      .sort({ createdAt: 1 })
      .lean();

    const baseName = safeExportFileName(`${room.name || room.slug}-${new Date().toISOString().slice(0, 10)}`);

    if (format === "json") {
      const payload = {
        exportedAt: new Date().toISOString(),
        room: {
          name: room.name || "",
          slug: room.slug,
          isDirect: Boolean(room.isDirect),
        },
        messageCount: messages.length,
        messages: messages.map((message) => ({
          id: String(message._id),
          createdAt: message.createdAt,
          sender: message.sender || "User",
          type: message.type || "text",
          content: exportMessageText(message),
          rawContent: message.content || "",
          fileName: message.fileName || "",
          fileUrl: message.fileUrl || "",
          replyTo: message.replyTo || null,
          statusReply: message.statusReply?.statusId ? message.statusReply : null,
          forwardedFrom: message.forwardedFrom || null,
          pinned: Boolean(message.pinned),
          pinnedAt: message.pinnedAt || null,
          starredByCount: Array.isArray(message.starredBy) ? message.starredBy.length : 0,
          reactions: message.reactions || {},
        })),
      };

      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.setHeader("Content-Disposition", `attachment; filename="${baseName}.json"`);
      return res.send(JSON.stringify(payload, null, 2));
    }

    const text = buildChatExportText(room, messages);
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${baseName}.txt"`);
    return res.send(text);
  } catch (error) {
    console.error("chat export error:", error);
    return res.status(500).json({ success: false, error: "Failed to export chat" });
  }
});

app.get("/api/messages/:roomSlug", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { roomSlug } = req.params;

    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) {
      return res.status(403).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const room = await Room.findOne({ slug: roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({
        success: false,
        error: "You do not have access to this room",
      });
    }

    const clearRow = await ChatClear.findOne({ roomSlug, profileId: currentProfile._id }).lean();
    const notExpired = { $or: [{ expiresAt: null }, { expiresAt: { $exists: false } }, { expiresAt: { $gt: new Date() } }] };
    const query = clearRow?.clearedAt
      ? { roomSlug, createdAt: { $gt: clearRow.clearedAt }, hiddenFor: { $ne: currentProfile._id }, ...notExpired }
      : { roomSlug, hiddenFor: { $ne: currentProfile._id }, ...notExpired };
    const messages = await Message.find(query).sort({ createdAt: 1 }).lean();
    return res.json(messages);
  } catch (error) {
    console.error("messages error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to load messages",
    });
  }
});


app.patch("/api/rooms/:roomSlug/disappearing", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { roomSlug } = req.params;
    const seconds = Number(req.body?.seconds ?? req.body?.disappearingSeconds ?? 0);
    const allowed = new Set([0, 86400, 604800, 7776000]);
    if (!allowed.has(seconds)) {
      return res.status(400).json({ success: false, error: "Choose Off, 24 hours, 7 days, or 90 days" });
    }

    const currentProfile = (await getAuthenticatedProfile(req)) || await getProfileByInstallId(installId);
    if (!currentProfile) return res.status(401).json({ success: false, error: "Please sign in again" });

    const room = await Room.findOne({ slug: roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    const canChange = room.isSaved
      || room.isDirect
      || (room.isGroup && isGroupAdmin(room, currentProfile._id))
      || (roomSlug === "general" && currentProfile.role === "admin");
    if (!canChange) {
      return res.status(403).json({ success: false, error: "Only a group admin can change disappearing messages" });
    }

    room.disappearingSeconds = seconds;
    await room.save();
    io.emit("rooms_updated");
    io.to(roomSlug).emit("room_disappearing_updated", { roomSlug, disappearingSeconds: seconds });
    return res.json({ success: true, data: roomResponseShape(room, currentProfile._id) });
  } catch (error) {
    console.error("disappearing messages setting error:", error);
    return res.status(500).json({ success: false, error: "Failed to update disappearing messages" });
  }
});

app.delete("/api/rooms/:roomSlug/messages", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { roomSlug } = req.params;

    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const room = await Room.findOne({ slug: roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    const clearedAt = new Date();
    await ChatClear.findOneAndUpdate(
      { roomSlug, profileId: currentProfile._id },
      { $set: { clearedAt } },
      { upsert: true, returnDocument: "after" }
    );

    const socketIds = profileSockets[String(currentProfile._id)];
    if (socketIds) {
      socketIds.forEach((socketId) => io.to(socketId).emit("chat_history_deleted", { roomSlug }));
    }

    return res.json({ success: true, data: { roomSlug, clearedAt } });
  } catch (error) {
    console.error("delete chat history error:", error);
    return res.status(500).json({ success: false, error: "Failed to delete chat history" });
  }
});

app.delete("/api/rooms/:roomSlug/hide", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { roomSlug } = req.params;

    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const room = await Room.findOne({ slug: roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    if (!room.isDirect || roomSlug === "general") {
      const now = new Date();

      await ChatClear.findOneAndUpdate(
        { roomSlug, profileId: currentProfile._id },
        { $set: { clearedAt: now } },
        { upsert: true, returnDocument: "after" }
      );

      await HiddenChat.findOneAndUpdate(
        { roomSlug, profileId: currentProfile._id },
        { $set: { hiddenAt: now } },
        { upsert: true, returnDocument: "after" }
      );

      const socketIds = profileSockets[String(currentProfile._id)];
      if (socketIds) {
        socketIds.forEach((socketId) => io.to(socketId).emit("chat_hidden", { roomSlug }));
      }

      await emitUnreadCountsForProfile(currentProfile._id, io);
      io.emit("rooms_updated");

      return res.json({ success: true, data: { roomSlug, mode: "hidden" } });
    }

    if (callRooms[roomSlug]) {
      await endCallRoom(roomSlug, io, "room-deleted", "missed");
    }

    const affectedProfileIds = Array.isArray(room.participants)
      ? room.participants.map((id) => String(id))
      : [];

    await Message.deleteMany({ roomSlug });
    await ChatClear.deleteMany({ roomSlug });
    await HiddenChat.deleteMany({ roomSlug });
    await CallLog.deleteMany({ roomSlug });
    await Room.deleteOne({ slug: roomSlug });

    io.to(roomSlug).emit("chat_deleted", { roomSlug });

    await Promise.all(
      affectedProfileIds.map((profileId) => emitUnreadCountsForProfile(profileId, io))
    );

    io.emit("rooms_updated");
    io.emit("calls_updated");

    return res.json({ success: true, data: { roomSlug, mode: "hard_deleted" } });
  } catch (error) {
    console.error("hard delete chat error:", error);
    return res.status(500).json({ success: false, error: "Failed to permanently delete chat" });
  }
});

const MESSAGE_EDIT_WINDOW_MS = 15 * 60 * 1000;
const MESSAGE_DELETE_EVERYONE_WINDOW_MS = 15 * 60 * 1000;

app.patch("/api/messages/:messageId", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const content = String(req.body?.content || "").trim();
    const currentProfile = await getProfileByInstallId(installId);

    if (!currentProfile) return res.status(403).json({ success: false, error: "Unauthorized" });
    if (!content) return res.status(400).json({ success: false, error: "Message cannot be empty" });
    if (content.length > 5000) return res.status(400).json({ success: false, error: "Message is too long" });

    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ success: false, error: "Message not found" });
    if (!idsEqual(message.senderProfileId, currentProfile._id)) {
      return res.status(403).json({ success: false, error: "You can only edit your own messages" });
    }
    if (message.isDeleted) return res.status(409).json({ success: false, error: "Deleted messages cannot be edited" });
    if (message.type !== "text") return res.status(400).json({ success: false, error: "Only text messages can be edited" });
    if (Date.now() - new Date(message.createdAt).getTime() > MESSAGE_EDIT_WINDOW_MS) {
      return res.status(409).json({ success: false, error: "Messages can only be edited within 15 minutes" });
    }

    const room = await Room.findOne({ slug: message.roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    message.content = content;
    message.isEdited = true;
    message.editedAt = new Date();
    await message.save();

    await Message.updateMany(
      { "replyTo.messageId": message._id },
      { $set: { "replyTo.content": content } }
    );
    await refreshRoomLastMessage(message.roomSlug);

    const plain = message.toObject({ flattenMaps: true });
    io.to(message.roomSlug).emit("message_edited", { roomSlug: message.roomSlug, message: plain });
    io.emit("rooms_updated");
    return res.json({ success: true, data: plain });
  } catch (error) {
    console.error("edit message error:", error);
    return res.status(500).json({ success: false, error: "Failed to edit message" });
  }
});

app.delete("/api/messages/:messageId", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const mode = String(req.query.mode || req.body?.mode || "everyone").toLowerCase();
    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) return res.status(403).json({ success: false, error: "Unauthorized" });

    const message = await Message.findById(messageId);
    if (!message) return res.status(404).json({ success: false, error: "Message not found" });
    const room = await Room.findOne({ slug: message.roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({ success: false, error: "You do not have access to this room" });
    }

    if (mode === "me") {
      const alreadyHidden = (message.hiddenFor || []).some((id) => idsEqual(id, currentProfile._id));
      if (!alreadyHidden) {
        message.hiddenFor = [...(message.hiddenFor || []), currentProfile._id];
        await message.save();
      }
      const socketIds = profileSockets[String(currentProfile._id)] || new Set();
      socketIds.forEach((socketId) => io.to(socketId).emit("message_hidden", {
        roomSlug: message.roomSlug,
        messageId: String(message._id),
      }));
      return res.json({ success: true, data: { messageId: String(message._id), mode: "me" } });
    }

    if (!idsEqual(message.senderProfileId, currentProfile._id)) {
      return res.status(403).json({ success: false, error: "You can only delete your own messages for everyone" });
    }
    if (Date.now() - new Date(message.createdAt).getTime() > MESSAGE_DELETE_EVERYONE_WINDOW_MS) {
      return res.status(409).json({ success: false, error: "Messages can only be deleted for everyone within 15 minutes" });
    }

    message.isDeleted = true;
    message.deletedAt = new Date();
    message.content = "This message was deleted";
    message.fileName = "";
    message.fileUrl = "";
    message.fileSize = 0;
    message.mimeType = "";
    message.encryptedFile = false;
    message.isEncrypted = false;
    message.reactions = {};
    message.starredBy = [];
    message.pinned = false;
    message.pinnedAt = null;
    message.pinnedBy = null;
    await message.save();

    await Message.updateMany(
      { "replyTo.messageId": message._id },
      { $set: { "replyTo.content": "This message was deleted", "replyTo.fileName": "" } }
    );
    await refreshRoomLastMessage(message.roomSlug);

    const plain = message.toObject({ flattenMaps: true });
    io.to(message.roomSlug).emit("message_deleted", {
      roomSlug: message.roomSlug,
      messageId: String(message._id),
      message: plain,
    });
    io.emit("rooms_updated");
    return res.json({ success: true, data: plain });
  } catch (error) {
    console.error("delete message error:", error);
    return res.status(500).json({ success: false, error: "Failed to delete message" });
  }
});

app.post("/api/messages/:messageId/star", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const currentProfile = await getProfileByInstallId(installId);

    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const { message } = await getAuthorizedMessageForProfile(messageId, currentProfile);
    if (!message || message.isDeleted) {
      return res.status(404).json({ success: false, error: "Message not found" });
    }

    const currentProfileId = String(currentProfile._id);
    const starredBy = (message.starredBy || []).map((id) => String(id));
    const alreadyStarred = starredBy.includes(currentProfileId);

    message.starredBy = alreadyStarred
      ? (message.starredBy || []).filter((id) => String(id) !== currentProfileId)
      : [...(message.starredBy || []), currentProfile._id];

    await message.save();
    const plainMessage = message.toObject({ flattenMaps: true });

    io.to(message.roomSlug).emit("message_flags_updated", {
      roomSlug: message.roomSlug,
      message: plainMessage,
    });

    return res.json({ success: true, data: plainMessage });
  } catch (error) {
    console.error("star message error:", error);
    return res.status(500).json({ success: false, error: "Failed to update starred message" });
  }
});

app.post("/api/messages/:messageId/pin", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const currentProfile = await getProfileByInstallId(installId);

    if (!currentProfile) {
      return res.status(403).json({ success: false, error: "Unauthorized" });
    }

    const { message } = await getAuthorizedMessageForProfile(messageId, currentProfile);
    if (!message || message.isDeleted) {
      return res.status(404).json({ success: false, error: "Message not found" });
    }

    message.pinned = !message.pinned;
    message.pinnedAt = message.pinned ? new Date() : null;
    message.pinnedBy = message.pinned ? currentProfile._id : null;

    await message.save();
    const plainMessage = message.toObject({ flattenMaps: true });

    io.to(message.roomSlug).emit("message_flags_updated", {
      roomSlug: message.roomSlug,
      message: plainMessage,
    });

    return res.json({ success: true, data: plainMessage });
  } catch (error) {
    console.error("pin message error:", error);
    return res.status(500).json({ success: false, error: "Failed to update pinned message" });
  }
});

app.post("/api/messages/:messageId/forward", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const { targetRoomSlug } = req.body;

    if (!targetRoomSlug) {
      return res.status(400).json({
        success: false,
        error: "targetRoomSlug is required",
      });
    }

    const currentProfile = await getProfileByInstallId(installId);
    if (
      !currentProfile ||
      !currentProfile.nameLocked ||
      !currentProfile.displayName
    ) {
      return res.status(403).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const sourceMessage = await Message.findById(messageId);
    if (!sourceMessage) {
      return res.status(404).json({
        success: false,
        error: "Source message not found",
      });
    }

    const sourceRoom = await Room.findOne({ slug: sourceMessage.roomSlug });
    if (!sourceRoom || !profileCanAccessRoom(currentProfile, sourceRoom)) {
      return res.status(403).json({
        success: false,
        error: "You do not have access to the source room",
      });
    }

    let targetRoom = await Room.findOne({ slug: targetRoomSlug });
    if (!targetRoom && targetRoomSlug === "general") {
      targetRoom = await ensurePublicRoom("general");
    }

    if (!targetRoom || !profileCanAccessRoom(currentProfile, targetRoom)) {
      return res.status(403).json({
        success: false,
        error: "You do not have access to the target room",
      });
    }

    const forwardedMessage = await Message.create({
      roomSlug: targetRoomSlug,
      sender: currentProfile.displayName,
      senderProfileId: currentProfile._id,
      type: sourceMessage.type,
      content: sourceMessage.isDeleted
        ? "Forwarded deleted message"
        : sourceMessage.content,
      isEncrypted: sourceMessage.isDeleted ? false : Boolean(sourceMessage.isEncrypted),
      fileName: sourceMessage.isDeleted ? "" : sourceMessage.fileName,
      fileUrl: sourceMessage.isDeleted ? "" : sourceMessage.fileUrl,
      fileSize: sourceMessage.isDeleted ? 0 : sourceMessage.fileSize || 0,
      mimeType: sourceMessage.isDeleted ? "" : sourceMessage.mimeType || "",
      encryptedFile: sourceMessage.isDeleted ? false : Boolean(sourceMessage.encryptedFile),
      status: "sent",
      forwardedFrom: {
        sender: sourceMessage.sender,
        roomSlug: sourceMessage.roomSlug,
      },
      replyTo: null,
      expiresAt: disappearingExpiryForRoom(targetRoom),
    });

    await Room.updateOne(
      { slug: targetRoomSlug },
      {
        $set: {
          lastMessageText: messagePreviewText(forwardedMessage),
          lastMessageAt: forwardedMessage.createdAt,
        },
      }
    );

    const plainForwardedMessage = forwardedMessage.toObject({ flattenMaps: true });
    await emitMessageToRoomParticipants(targetRoomSlug, plainForwardedMessage, io);
    await emitUnreadCountsForRoom(targetRoomSlug, io);
    await notifyMessagePush(targetRoomSlug, plainForwardedMessage, currentProfile._id);
    io.emit("rooms_updated");

    return res.status(201).json({
      success: true,
      data: forwardedMessage.toObject({ flattenMaps: true }),
    });
  } catch (error) {
    console.error("forward message error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to forward message",
    });
  }
});

app.post("/api/messages/:messageId/reactions", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const { messageId } = req.params;
    const { emoji } = req.body;

    if (!ALLOWED_REACTIONS.includes(emoji)) {
      return res.status(400).json({
        success: false,
        error: "Invalid reaction",
      });
    }

    const currentProfile = await getProfileByInstallId(installId);
    if (
      !currentProfile ||
      !currentProfile.nameLocked ||
      !currentProfile.displayName
    ) {
      return res.status(403).json({
        success: false,
        error: "Unauthorized",
      });
    }

    const message = await Message.findById(messageId);
    if (!message) {
      return res.status(404).json({
        success: false,
        error: "Message not found",
      });
    }

    const room = await Room.findOne({ slug: message.roomSlug });
    if (!room || !profileCanAccessRoom(currentProfile, room)) {
      return res.status(403).json({
        success: false,
        error: "You do not have access to this room",
      });
    }

    const currentUserId = String(currentProfile._id);
    const currentList = Array.isArray(message.reactions?.get?.(emoji))
      ? message.reactions.get(emoji)
      : [];

    const hasReacted = currentList.includes(currentUserId);
    const nextList = hasReacted
      ? currentList.filter((id) => id !== currentUserId)
      : [...currentList, currentUserId];

    if (nextList.length) {
      message.reactions.set(emoji, nextList);
    } else {
      message.reactions.delete(emoji);
    }

    await message.save();

    const plainMessage = message.toObject({ flattenMaps: true });

    io.to(message.roomSlug).emit("message_reaction_updated", {
      roomSlug: message.roomSlug,
      message: plainMessage,
    });

    return res.json({
      success: true,
      data: plainMessage,
    });
  } catch (error) {
    console.error("reaction error:", error);
    return res.status(500).json({
      success: false,
      error: "Failed to update reaction",
    });
  }
});

/* =========================
   SERVER + SOCKET.IO
========================= */

const server = http.createServer(app);
server.timeout = 0;

const io = new Server(server, {
  cors: {
    origin: true,
    methods: ["GET", "POST", "DELETE"],
  },
});

/* =========================
   UPLOAD
========================= */

app.post("/upload", (req, res) => {
  upload.single("file")(req, res, async (err) => {
    try {
      if (err) {
        if (err.code === "LIMIT_FILE_SIZE") {
          return res.status(413).json({
            success: false,
            error: "File is too large. Maximum allowed size is 1 GB.",
          });
        }

        if (err.code === "LIMIT_UNEXPECTED_FILE") {
          return res.status(400).json({
            success: false,
            error: "Invalid file upload.",
          });
        }

        console.error("Upload middleware error:", {
  message: err.message,
  stack: err.stack,
  name: err.name,
});
        return res.status(500).json({
          success: false,
          error: err.message || "File upload failed",
        });
      }

      const installId = getInstallId(req);
      const roomSlug = req.body.roomSlug || "general";

      if (!installId) {
        return res.status(400).json({
          success: false,
          error: "installId is required",
        });
      }

      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: "No file uploaded",
        });
      }

      const profile = await getProfileByInstallId(installId);
      if (!profile || !profile.nameLocked || !profile.displayName) {
        return res.status(403).json({
          success: false,
          error: "You must set and lock a name before uploading",
        });
      }

      let room = await Room.findOne({ slug: roomSlug });
      if (!room) {
        room = await ensurePublicRoom(roomSlug);
      }

      if (!profileCanAccessRoom(profile, room)) {
        return res.status(403).json({
          success: false,
          error: "You do not have access to this room",
        });
      }
      const directBlock = await directRoomBlockState(room, profile._id);
      if (directBlock.blocked) {
        return res.status(403).json({
          success: false,
          error: directBlock.blockedByMe ? "Unblock this contact before sending attachments" : "This contact is not available for direct messaging",
          code: "DIRECT_CHAT_BLOCKED",
        });
      }

      const encryptedFile = false;
      const originalFileName = (req.body.originalFileName || req.file.originalname || "").toString();
      const originalMimeType = (req.body.originalMimeType || req.file.mimetype || "").toString();
      const originalKind = (req.body.originalKind || "").toString();

      const mimeType = encryptedFile ? originalMimeType : (req.file.mimetype || originalMimeType || "");
      const lowerName = (originalFileName || req.file.originalname || "").toLowerCase();

      const isAudio =
        originalKind === "audio" ||
        mimeType.startsWith("audio/") ||
        lowerName.endsWith(".m4a") ||
        lowerName.endsWith(".mp3") ||
        lowerName.endsWith(".wav") ||
        lowerName.endsWith(".ogg") ||
        lowerName.endsWith(".webm");

      const type = isAudio ? "audio" : "file";
      const content = isAudio ? "Voice note" : originalFileName || req.file.originalname;

      const message = await Message.create({
        roomSlug,
        sender: profile.displayName,
        senderProfileId: profile._id,
        type,
        content,
        fileName: originalFileName || req.file.originalname,
        fileUrl: req.file.secure_url || req.file.path,
        fileSize: Number(req.body.originalFileSize || req.file.size || 0),
        mimeType,
        encryptedFile: false,
        isEncrypted: false,
        status: "sent",
        replyTo: null,
        forwardedFrom: null,
        expiresAt: disappearingExpiryForRoom(room),
      });

      await Room.updateOne(
        { slug: roomSlug },
        {
          $set: {
            lastMessageText: messagePreviewText(message),
            lastMessageAt: message.createdAt,
          },
        }
      );

      await restoreArchivedRoomForNewMessage(roomSlug, profile._id);

      // "Delivered" means at least one intended recipient currently has an active socket.
      const recipientProfileIds = room.isDirect
        ? (room.participants || []).filter((id) => String(id) !== String(profile._id))
        : Object.keys(profileSockets).filter((id) => String(id) !== String(profile._id));
      const hasConnectedRecipient = recipientProfileIds.some((id) => profileSockets[String(id)]?.size);
      if (hasConnectedRecipient && message.status === "sent") {
        message.status = "delivered";
        await message.save();
      }

      const plainMessage = message.toObject({ flattenMaps: true });
      await emitMessageToRoomParticipants(roomSlug, plainMessage, io);
      await emitUnreadCountsForRoom(roomSlug, io);
      await notifyMessagePush(roomSlug, plainMessage, profile._id);
      io.emit("rooms_updated");

      return res.status(201).json({
        success: true,
        data: message.toObject({ flattenMaps: true }),
      });
    } catch (error) {
      console.error("Upload error:", error);
      return res.status(500).json({
        success: false,
        error: "Upload processing failed",
      });
    }
  });
});

app.get("/api/calls", async (req, res) => {
  try {
    const installId = getInstallId(req);
    const currentProfile = await getProfileByInstallId(installId);
    if (!currentProfile) return res.json([]);

    const logs = await CallLog.find({
      $or: [
        { participantProfileIds: currentProfile._id },
        { missedProfileIds: currentProfile._id },
        { callerProfileId: currentProfile._id },
      ],
    })
      .sort({ startedAt: -1 })
      .limit(100)
      .lean();

    const roomSlugs = [...new Set(logs.map((log) => log.roomSlug).filter(Boolean))];
    const rooms = await Room.find({ slug: { $in: roomSlugs } }).lean();
    const roomsBySlug = Object.fromEntries(rooms.map((room) => [room.slug, room]));

    const profileIds = new Set();
    logs.forEach((log) => {
      if (log.callerProfileId) profileIds.add(String(log.callerProfileId));
      (log.participantProfileIds || []).forEach((id) => profileIds.add(String(id)));
      const room = roomsBySlug[log.roomSlug];
      (room?.participants || []).forEach((id) => profileIds.add(String(id)));
    });

    const profiles = await Profile.find({ _id: { $in: [...profileIds] } })
      .select("displayName avatarUrl profileStatus")
      .lean();
    const profilesById = Object.fromEntries(profiles.map((profile) => [String(profile._id), profile]));

    return res.json(
      logs.map((log) => {
        const room = roomsBySlug[log.roomSlug];
        const isMissedForMe = (log.missedProfileIds || []).some((id) => idsEqual(id, currentProfile._id));
        const caller = profilesById[String(log.callerProfileId)] || null;
        let otherUser = null;

        if (log.roomSlug === "general") {
          otherUser = null;
        } else if (room) {
          const otherId = (room.participants || []).find((id) => !idsEqual(id, currentProfile._id));
          otherUser = profilesById[String(otherId)] || null;
        } else if (log.callerProfileId && !idsEqual(log.callerProfileId, currentProfile._id)) {
          otherUser = caller;
        }

        const status = isMissedForMe ? "missed" : log.status;
        return {
          ...log,
          status,
          callType: log.callType || "audio",
          type: log.callType || "audio",
          roomName: log.roomSlug === "general" ? "General" : (room?.name || log.title || log.roomSlug),
          otherUserId: otherUser?._id || null,
          otherUserName: log.roomSlug === "general" ? "General" : (otherUser?.displayName || log.callerName || log.title || log.roomSlug),
          otherUserAvatar: log.roomSlug === "general" ? "" : (otherUser?.avatarUrl || ""),
          direction: idsEqual(log.callerProfileId, currentProfile._id) ? "outgoing" : "incoming",
          callerName: caller?.displayName || log.callerName || "User",
        };
      })
    );
  } catch (error) {
    console.error("calls history error:", error);
    return res.status(500).json({ success: false, error: "Failed to load call history" });
  }
});

/* =========================
   SOCKET EVENTS
========================= */

io.use(async (socket, next) => {
  try {
    Object.assign(socket.data, await authenticateSocket(socket));
    next();
  } catch (error) {
    if (error.data?.code !== "AUTH_REQUIRED") console.error("socket sign-in check error:", error);
    next(error.data?.code === "AUTH_REQUIRED" ? error : new Error("Could not check sign-in"));
  }
});

io.on("connection", (socket) => {
  rememberSocketProfile(socket, socket.data.profileId);
  disconnectWhenTokenExpires(socket);
  io.emit("online_count", io.engine.clientsCount);

  // The client asks for fresh counts and presence here. Any ID it sends is ignored.
  socket.on("profile:register", async () => {
    try {
      const { profileId } = socket.data;
      await emitUnreadCountsForProfile(profileId, io);
      await emitPresenceUpdate(profileId, io);
    } catch (error) {
      console.error("profile:register error:", error);
    }
  });

  /* ========= SAFE GROUP VOICE CALL SIGNALING ========= */

socket.on("call:start", async (payload) => {
  try {
    const { roomSlug, callType = "audio" } = payload || {};
    const access = await authorizeSocketRoom(socket, roomSlug);
    if (!access) return;
    const { profile, room: persistedRoom } = access;
    const profileId = String(profile._id);

    if (persistedRoom?.isDirect && !persistedRoom.isSaved) {
      const directBlock = await directRoomBlockState(persistedRoom, profileId);
      if (directBlock.blocked) {
        socket.emit("call:error", { roomSlug, code: "DIRECT_CHAT_BLOCKED", error: directBlock.blockedByMe ? "Unblock this contact before calling" : "This contact is not available for calls" });
        return;
      }
    }

    const room = ensureCallRoom(roomSlug);
    room.callType = callType === "video" ? "video" : "audio";
    const callName = profile.displayName || "User";
    if (!room.callLogId) await startCallLog(roomSlug, profileId, callName, callType);

    room.answered = false;

    if (room.timeoutId) clearTimeout(room.timeoutId);
    room.timeoutId = setTimeout(async () => {
      try {
        const latestRoom = callRooms[roomSlug];
        if (!latestRoom || latestRoom.answered) return;

        await endCallRoom(roomSlug, io, "no-answer", "missed");
      } catch (error) {
        console.error("call timeout error:", error);
      }
    }, CALL_RING_TIMEOUT_MS);

    room.participants[socket.id] = {
      socketId: socket.id,
      profileId: profileId || null,
      name: callName,
    };

    socket.join(`call_${roomSlug}`);

    socket.to(`call_${roomSlug}`).emit("call:user-joined", {
      socketId: socket.id,
      profileId: profileId || null,
      name: callName,
    });

    io.to(`call_${roomSlug}`).emit("call:participants", {
      roomSlug,
      participants: getCallParticipants(roomSlug),
    });

    await notifyIncomingCall(socket, roomSlug, profileId, callName, io, callType);
    await notifyCallPush(roomSlug, profileId, callName, callType);

    emitCallState(roomSlug, io);
  } catch (error) {
    console.error("call:start error:", error);
  }
});

  socket.on("call:join", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access) return;
      const { profile, room: persistedRoom } = access;
      const profileId = String(profile._id);

      if (persistedRoom?.isDirect && !persistedRoom.isSaved) {
        const directBlock = await directRoomBlockState(persistedRoom, profileId);
        if (directBlock.blocked) {
          socket.emit("call:error", { roomSlug, code: "DIRECT_CHAT_BLOCKED", error: directBlock.blockedByMe ? "Unblock this contact before calling" : "This contact is not available for calls" });
          return;
        }
      }

      const room = ensureCallRoom(roomSlug);
      if (!room) return;

      room.answered = true;
      if (room.timeoutId) {
        clearTimeout(room.timeoutId);
        room.timeoutId = null;
      }

      const callName = profile.displayName || "User";
      const answeredAt = await markCallAnswered(roomSlug, profileId);

      room.participants[socket.id] = {
        socketId: socket.id,
        profileId: profileId || null,
        name: callName,
      };

      socket.join(`call_${roomSlug}`);

      socket.to(`call_${roomSlug}`).emit("call:user-joined", {
        socketId: socket.id,
        profileId: profileId || null,
        name: callName,
      });

      io.to(`call_${roomSlug}`).emit("call:participants", {
        roomSlug,
        participants: getCallParticipants(roomSlug),
      });

      io.to(`call_${roomSlug}`).emit("call:accepted", {
        roomSlug,
        acceptedBy: socket.id,
        profileId: profileId || null,
        name: callName,
        startedAt: answeredAt || new Date(),
      });

      emitCallState(roomSlug, io);
    } catch (error) {
      console.error("call:join error:", error);
    }
  });

  socket.on("call:leave", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      if (typeof roomSlug !== "string" || !roomSlug) return;
      await removeCallParticipant(socket, roomSlug, io);
    } catch (error) {
      console.error("call:leave error:", error);
    }
  });

  socket.on("call:media-state", async (payload) => {
    try {
      const { roomSlug, videoEnabled } = payload || {};
      // Only someone who is in the call can report their camera state to it.
      if (typeof roomSlug !== "string" || !callRooms[roomSlug]?.participants?.[socket.id]) return;
      const { profileId } = socket.data;
      const callName = await resolveProfileDisplayName(profileId);
      socket.to(`call_${roomSlug}`).emit("call:media-state", {
        roomSlug,
        socketId: socket.id,
        profileId: profileId || null,
        name: callName,
        videoEnabled: Boolean(videoEnabled),
      });
    } catch (error) {
      console.error("call:media-state error:", error);
    }
  });

  socket.on("call:reject", async (payload) => {
    try {
      const { roomSlug, fromSocketId: requestedSocketId } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access) return;
      const profileId = String(access.profile._id);
      const callName = access.profile.displayName || "User";
      // Only answer a caller who is really in this room's call.
      const fromSocketId =
        typeof requestedSocketId === "string" && callRooms[roomSlug]?.participants?.[requestedSocketId]
          ? requestedSocketId
          : null;

      if (roomSlug !== "general") {
        io.to(`call_${roomSlug}`).emit("call:rejected", {
          roomSlug,
          profileId: profileId || null,
          name: callName,
        });

        if (fromSocketId) {
          io.to(fromSocketId).emit("call:rejected", {
            roomSlug,
            profileId: profileId || null,
            name: callName,
          });
        }

        await endCallRoom(roomSlug, io, "rejected", "rejected");
        io.emit("calls_updated");
        return;
      }

      // Declining a group/general call invitation should only dismiss the
      // invitation for that user. It must not end the active group call.
      if (fromSocketId) {
        io.to(fromSocketId).emit("call:invite-declined", {
          roomSlug,
          profileId: profileId || null,
          name: callName,
        });
      }
    } catch (error) {
      console.error("call:reject error:", error);
    }
  });

  socket.on("call:signal", (payload) => {
    try {
      const { to, data } = payload || {};
      if (typeof to !== "string" || !data) return;
      // Media setup may only pass between two connections in the same call.
      if (!socketsShareCall(socket.id, to)) return;

      io.to(to).emit("call:signal", {
        from: socket.id,
        data,
      });
    } catch (error) {
      console.error("call:signal error:", error);
    }
  });

  /* ========= EXISTING CHAT EVENTS ========= */

  socket.on("join_room", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access) return;
      const { profile } = access;

      socket.join(roomSlug);
      socket.emit("call:state", getCallState(roomSlug));

      const deliveredMessages = await updateMessageStatuses(
        roomSlug,
        profile._id,
        "delivered"
      );

      if (deliveredMessages.length) {
        io.to(roomSlug).emit("messages_status_updated", {
          roomSlug,
          messages: deliveredMessages.map((msg) => ({
            ...msg,
            reactions: msg.reactions || {},
          })),
        });
      }

      const messages = await Message.find({ roomSlug, hiddenFor: { $ne: profile._id } })
        .sort({ createdAt: 1 })
        .lean();

      socket.emit("load_messages", messages);
    } catch (error) {
      console.error("join_room error:", error);
    }
  });

  socket.on("leave_room", (payload) => {
    const { roomSlug } = payload || {};
    if (typeof roomSlug !== "string" || !roomSlug) return;
    socket.leave(roomSlug);
  });

  socket.on("send_message", async (payload) => {
    try {
      const data = payload || {};
      const roomSlug = data.roomSlug || "general";
      const content = String(data.content || "").trim();
      const isEncrypted = false;
      const replyToMessageId = data.replyToMessageId || null;
      const forwardedFrom = data.forwardedFrom && typeof data.forwardedFrom === "object"
        ? {
            sender: (data.forwardedFrom.sender || "").toString(),
            roomSlug: (data.forwardedFrom.roomSlug || "").toString(),
          }
        : null;

      if (!content) return;

      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access) return;
      const { profile, room } = access;
      if (!profile.nameLocked || !profile.displayName) return;

      const directBlock = await directRoomBlockState(room, profile._id);
      if (directBlock.blocked) {
        socket.emit("message:error", {
          roomSlug,
          code: "DIRECT_CHAT_BLOCKED",
          error: directBlock.blockedByMe ? "Unblock this contact before sending messages" : "This contact is not available for direct messaging",
        });
        return;
      }

      let replyTo = null;
      if (replyToMessageId) {
        const sourceReplyMessage = await Message.findById(replyToMessageId);
        if (sourceReplyMessage && sourceReplyMessage.roomSlug === roomSlug) {
          replyTo = buildReplyPayload(sourceReplyMessage);
        }
      }

      const message = await Message.create({
        roomSlug,
        sender: profile.displayName,
        senderProfileId: profile._id,
        content,
        isEncrypted,
        type: "text",
        status: "sent",
        replyTo,
        forwardedFrom,
        expiresAt: disappearingExpiryForRoom(room),
      });

      await Room.updateOne(
        { slug: roomSlug },
        {
          $set: {
            lastMessageText: messagePreviewText(message),
            lastMessageAt: message.createdAt,
          },
        }
      );

      await restoreArchivedRoomForNewMessage(roomSlug, profile._id);
      const plainMessage = message.toObject({ flattenMaps: true });
      await emitMessageToRoomParticipants(roomSlug, plainMessage, io);
      await emitUnreadCountsForRoom(roomSlug, io);
      await notifyMessagePush(roomSlug, plainMessage, profile._id);
      io.emit("rooms_updated");
    } catch (error) {
      console.error("send_message error:", error);
    }
  });

  socket.on("mark_seen", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access) return;
      const { profile, room } = access;

      // Read-receipt privacy applies to direct chats. Group read state remains enabled.
      if (room.isDirect && profile.readReceipts === false) {
        await emitUnreadCountsForProfile(profile._id, io);
        return;
      }

      const seenMessages = await updateMessageStatuses(
        roomSlug,
        profile._id,
        "seen"
      );

      if (seenMessages.length) {
        io.to(roomSlug).emit("messages_status_updated", {
          roomSlug,
          messages: seenMessages.map((msg) => ({
            ...msg,
            reactions: msg.reactions || {},
          })),
        });
      }

      await emitUnreadCountsForProfile(profile._id, io);
    } catch (error) {
      console.error("mark_seen error:", error);
    }
  });

  socket.on("typing", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access?.profile.displayName) return;
      const { profile } = access;

      socket.to(roomSlug).emit("user_typing", {
        roomSlug,
        profileId: String(profile._id),
        name: profile.displayName,
      });
    } catch (error) {
      console.error("typing error:", error);
    }
  });

  socket.on("stop_typing", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access?.profile.displayName) return;
      const { profile } = access;

      socket.to(roomSlug).emit("user_stop_typing", {
        roomSlug,
        profileId: String(profile._id),
        name: profile.displayName,
      });
    } catch (error) {
      console.error("stop_typing error:", error);
    }
  });

  socket.on("recording_audio", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access?.profile.displayName) return;
      const { profile } = access;

      socket.to(roomSlug).emit("user_recording_audio", {
        roomSlug,
        profileId: String(profile._id),
        name: profile.displayName,
      });
    } catch (error) {
      console.error("recording_audio error:", error);
    }
  });

  socket.on("stop_recording_audio", async (payload) => {
    try {
      const { roomSlug } = payload || {};
      const access = await authorizeSocketRoom(socket, roomSlug);
      if (!access?.profile.displayName) return;
      const { profile } = access;

      socket.to(roomSlug).emit("user_stop_recording_audio", {
        roomSlug,
        profileId: String(profile._id),
        name: profile.displayName,
      });
    } catch (error) {
      console.error("stop_recording_audio error:", error);
    }
  });

  socket.on("disconnect", async () => {
    try {
      clearTimeout(socket.data?.expiryTimer);
      const disconnectedProfileId = socket.data?.profileId ? String(socket.data.profileId) : "";

      for (const roomSlug of Object.keys(callRooms)) {
        await removeCallParticipant(socket, roomSlug, io);
      }

      forgetSocketProfile(socket);

      // Only set last-seen when the user's final active socket goes offline.
      if (disconnectedProfileId && !profileSockets[disconnectedProfileId]?.size) {
        await Profile.updateOne(
          { _id: disconnectedProfileId },
          { $set: { lastSeenAt: new Date() } }
        );
        await emitPresenceUpdate(disconnectedProfileId, io);
      }

      io.emit("online_count", io.engine.clientsCount);
    } catch (error) {
      console.error("disconnect error:", error);
    }
  });
});

/* =========================
   REACT APP
========================= */

const distPath = path.join(__dirname, "client", "dist");

// Static assets must be served before the SPA fallback.
// Otherwise JavaScript requests receive index.html and fail MIME checks.
app.use(express.static(distPath, {
  index: false,
  setHeaders(res, filePath) {
    if (filePath.endsWith("index.html")) {
      res.setHeader("Cache-Control", "no-store");
    }
  },
}));

// A missing app file must be an error. Sending index.html instead makes an app
// opened before an update try to run a web page as code.
app.use("/assets", (req, res) => {
  res.set("Cache-Control", "no-store").sendStatus(404);
});

app.get(
  /^(?!\/api(?:\/|$)|\/socket\.io(?:\/|$)|\/manifest\.webmanifest$|\/sw\.js$|\/icons(?:\/|$)).*/,
  (req, res) => {
    res.sendFile(path.join(distPath, "index.html"));
  }
);

(async () => {
  try {
    await connectDB();
    await purgeExpiredMessages(io).catch((error) => console.error("initial disappearing message cleanup error:", error));
    setInterval(() => {
      purgeExpiredMessages(io).catch((error) => console.error("disappearing message cleanup error:", error));
    }, 60 * 1000).unref?.();

    const general = await Room.findOne({ slug: "general" });
    if (!general) {
      await Room.create({
        name: "General",
        slug: "general",
        isDirect: false,
      });
    }

    await processDueScheduledMessages().catch((error) => console.error("initial scheduled message processing error:", error));
    setInterval(() => {
      processDueScheduledMessages().catch((error) => console.error("scheduled message processing error:", error));
    }, 10 * 1000).unref?.();

    server.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
      console.log(notificationService.describeSetup());
      recoverAccounts({ requested: process.env.RECOVER_ACCOUNTS, Profile, issuePasswordResetLink })
        .catch((error) => console.error("Account recovery failed:", error.message));
    });
  } catch (error) {
    console.error("Startup error:", error);
    process.exit(1);
  }
})();