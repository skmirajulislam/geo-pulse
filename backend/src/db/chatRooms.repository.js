const { ObjectId } = require("mongodb");
const { randomUUID } = require("crypto");
const { isDatabaseEnabled, getDb } = require("./mongoClient");
const logger = require("../utils/logger");

let collection = null;

const USERNAME_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{2,23}$/;


const toRoomResponse = (doc) => ({
	id: doc._id.toString(),
	name: doc.name,
	topic: doc.topic || "",
	owner: doc.owner,
	members: (doc.members || []).map((member) => ({
		userId: member.userId,
		username: member.username,
		role: member.role || "member",
		joinedAt: member.joinedAt,
	})),
	onlineCount: Array.isArray(doc.members) ? doc.members.length : 0,
	createdAt: doc.createdAt,
	lastInteractionAt: doc.lastInteractionAt,
});

const normalizeName = (value) => value.trim().toLowerCase();

const validateUsername = (value, label = "Username") => {
	const clean = String(value || "").trim();
	if (!clean) throw new Error(`${label} is required`);
	if (!USERNAME_PATTERN.test(clean)) {
		throw new Error(`${label} must start with a letter and be 3-24 chars (letters, numbers, _, ., -)`);
	}
	return clean;
};

const getCollection = async () => {
	if (!isDatabaseEnabled()) return null;
	if (collection) return collection;

	const db = await getDb();
	if (!db) return null;

	collection = db.collection("chat_rooms");
	await Promise.all([
		collection.createIndex({ roomNameNormalized: 1 }, { unique: true }),
		collection.createIndex({ updatedAt: -1 }),
		collection.createIndex({ lastInteractionAt: 1 }),
	]);
	logger.info(`MongoDB collection ready (chat_rooms)`, "db.chat");
	return collection;
};

const touchRoom = async (roomId) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");

	const now = new Date();
	await col.updateOne(
		{ _id: new ObjectId(roomId) },
		{ $set: { updatedAt: now, lastInteractionAt: now } }
	);
};

exports.isChatDatabaseEnabled = isDatabaseEnabled;

exports.connectChatRoomsRepository = async () => {
	try {
		await getCollection();
	} catch (err) {
		logger.error(`MongoDB connection failed: ${err.message}`, "db.chat");
		throw err;
	}
};

exports.closeChatRoomsRepository = async () => {
	collection = null;
};

exports.createRoom = async ({ roomName, topic = "", ownerName }) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");

	const cleanRoomName = (roomName || "").trim();
	const cleanOwnerName = validateUsername(ownerName, "Owner name");
	const cleanTopic = (topic || "").trim();

	if (!cleanRoomName) throw new Error("Room name is required");

	const owner = {
		userId: randomUUID(),
		username: cleanOwnerName,
		usernameNormalized: normalizeName(cleanOwnerName),
		role: "owner",
		joinedAt: new Date(),
	};

	const now = new Date();
	const doc = {
		name: cleanRoomName,
		roomNameNormalized: normalizeName(cleanRoomName),
		topic: cleanTopic,
		owner: {
			userId: owner.userId,
			username: owner.username,
		},
		members: [owner],
		createdAt: now,
		updatedAt: now,
		lastInteractionAt: now,
	};

	try {
		const result = await col.insertOne(doc);
		const created = await col.findOne({ _id: result.insertedId });
		return toRoomResponse(created);
	} catch (err) {
		if (err?.code === 11000) {
			throw new Error("Room name already exists");
		}
		throw err;
	}
};

exports.getRooms = async () => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");

	const docs = await col.find({}).sort({ updatedAt: -1 }).limit(200).toArray();
	return docs.map(toRoomResponse);
};

exports.getRoomById = async (roomId) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");
	if (!ObjectId.isValid(roomId)) throw new Error("Invalid room ID");

	const doc = await col.findOne({ _id: new ObjectId(roomId) });
	if (!doc) return null;
	return toRoomResponse(doc);
};

exports.joinRoom = async ({ roomId, username, userId = null, socketId = null }) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");
	if (!ObjectId.isValid(roomId)) throw new Error("Invalid room ID");

	const cleanUsername = validateUsername(username, "Username");

	const _id = new ObjectId(roomId);
	const room = await col.findOne({ _id });
	if (!room) throw new Error("Room not found");

	const now = new Date();
	const normalized = normalizeName(cleanUsername);
	const ownerNameNormalized = normalizeName(room.owner?.username || "");
	const isOwnerByUserId = Boolean(userId && room.owner?.userId === userId);

	if (!isOwnerByUserId && ownerNameNormalized && normalized === ownerNameNormalized) {
		throw new Error("Username conflicts with room owner");
	}

	const existingById = userId ? room.members.find((m) => m.userId === userId) : null;
	if (existingById) {
		await col.updateOne(
			{ _id, "members.userId": userId },
			{
				$set: {
					"members.$.socketId": socketId || null,
					"members.$.joinedAt": now,
					updatedAt: now,
					lastInteractionAt: now,
				},
			}
		);
		const updated = await col.findOne({ _id });
		const member = updated.members.find((m) => m.userId === userId);
		return {
			room: toRoomResponse(updated),
			member: {
				userId: member.userId,
				username: member.username,
				role: member.role || "member",
				joinedAt: member.joinedAt,
			},
		};
	}

	const usernameTaken = room.members.some((m) => m.usernameNormalized === normalized);
	if (usernameTaken) {
		throw new Error("Username already exists in this room");
	}

	const newMember = {
		userId: randomUUID(),
		username: cleanUsername,
		usernameNormalized: normalized,
		role: "member",
		socketId: socketId || null,
		joinedAt: now,
	};

	await col.updateOne(
		{ _id },
		{
			$push: { members: newMember },
			$set: { updatedAt: now, lastInteractionAt: now },
		}
	);

	const updated = await col.findOne({ _id });
	return {
		room: toRoomResponse(updated),
		member: {
			userId: newMember.userId,
			username: newMember.username,
			role: newMember.role,
			joinedAt: newMember.joinedAt,
		},
	};
};

exports.leaveRoom = async ({ roomId, userId = null, socketId = null }) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");
	if (!ObjectId.isValid(roomId)) return null;

	const _id = new ObjectId(roomId);
	const room = await col.findOne({ _id });
	if (!room) return null;

	const member = room.members.find(
		(m) => (userId && m.userId === userId) || (socketId && m.socketId === socketId)
	);
	if (!member) {
		return {
			room: toRoomResponse(room),
			removedMember: null,
			roomDeleted: false,
			deletedRoomId: null,
		};
	}

	const isOwner = room.owner?.userId === member.userId;
	if (isOwner) {
		await col.deleteOne({ _id });
		return {
			room: null,
			removedMember: {
				userId: member.userId,
				username: member.username,
				socketId: member.socketId || null,
				role: member.role || "owner",
			},
			roomDeleted: true,
			deletedRoomId: roomId,
		};
	}

	const now = new Date();
	await col.updateOne(
		{ _id },
		{
			$pull: { members: { userId: member.userId } },
			$set: { updatedAt: now, lastInteractionAt: now },
		}
	);

	const updated = await col.findOne({ _id });
	return {
		room: updated ? toRoomResponse(updated) : null,
		removedMember: {
			userId: member.userId,
			username: member.username,
			socketId: member.socketId || null,
			role: member.role || "member",
		},
		roomDeleted: false,
		deletedRoomId: null,
	};
};

exports.kickUser = async ({ roomId, ownerUserId, targetUserId }) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");
	if (!ObjectId.isValid(roomId)) throw new Error("Invalid room ID");

	const _id = new ObjectId(roomId);
	const room = await col.findOne({ _id });
	if (!room) throw new Error("Room not found");
	if (room.owner?.userId !== ownerUserId) throw new Error("Only owner can remove members");
	if (room.owner?.userId === targetUserId) throw new Error("Owner cannot remove self");

	const target = room.members.find((m) => m.userId === targetUserId);
	if (!target) throw new Error("User not found in room");

	const now = new Date();
	await col.updateOne(
		{ _id },
		{
			$pull: { members: { userId: targetUserId } },
			$set: { updatedAt: now, lastInteractionAt: now },
		}
	);

	const updated = await col.findOne({ _id });
	return {
		room: updated ? toRoomResponse(updated) : null,
		removedUser: {
			userId: target.userId,
			username: target.username,
			socketId: target.socketId || null,
		},
	};
};

exports.deleteRoom = async ({ roomId, ownerUserId }) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");
	if (!ObjectId.isValid(roomId)) throw new Error("Invalid room ID");

	const _id = new ObjectId(roomId);
	const room = await col.findOne({ _id });
	if (!room) return null;
	if (room.owner?.userId !== ownerUserId) throw new Error("Only owner can delete the room");

	await col.deleteOne({ _id });
	return toRoomResponse(room);
};

exports.markRoomInteraction = async (roomId) => {
	if (!ObjectId.isValid(roomId)) return;
	await touchRoom(roomId);
};

exports.cleanupInactiveRooms = async ({ inactiveMinutes = 10 } = {}) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");

	const now = new Date();
	const cutoff = new Date(now.getTime() - Math.max(1, inactiveMinutes) * 60 * 1000);
	const staleRooms = await col.find({ lastInteractionAt: { $lte: cutoff } }).toArray();

	if (!staleRooms.length) return [];

	const ids = staleRooms.map((room) => room._id);
	await col.deleteMany({ _id: { $in: ids } });
	return staleRooms.map(toRoomResponse);
};

exports.reconcilePresenceBySockets = async ({ onlineSocketIds = [] } = {}) => {
	const col = await getCollection();
	if (!col) throw new Error("Database unavailable");

	const online = new Set(onlineSocketIds.filter(Boolean));
	const docs = await col.find({}, {
		projection: {
			_id: 1,
			owner: 1,
			members: 1,
			name: 1,
			topic: 1,
			createdAt: 1,
			updatedAt: 1,
			lastInteractionAt: 1,
			roomNameNormalized: 1,
		},
	}).toArray();

	const deletedRooms = [];
	const cleanedRooms = [];

	for (const doc of docs) {
		const ownerUserId = doc.owner?.userId;
		const members = Array.isArray(doc.members) ? doc.members : [];
		const ownerMember = members.find((m) => m.userId === ownerUserId || m.role === "owner");
		const ownerOnline = Boolean(ownerMember?.socketId && online.has(ownerMember.socketId));

		if (!ownerOnline) {
			await col.deleteOne({ _id: doc._id });
			deletedRooms.push(toRoomResponse(doc));
			continue;
		}

		const removable = members.filter((m) => {
			if (!m || m.userId === ownerUserId || m.role === "owner") return false;
			return !m.socketId || !online.has(m.socketId);
		});

		if (!removable.length) continue;

		const removableIds = removable.map((m) => m.userId).filter(Boolean);
		if (!removableIds.length) continue;

		const now = new Date();
		await col.updateOne(
			{ _id: doc._id },
			{
				$pull: { members: { userId: { $in: removableIds } } },
				$set: { updatedAt: now, lastInteractionAt: now },
			}
		);

		const updated = await col.findOne({ _id: doc._id });
		cleanedRooms.push({
			room: updated ? toRoomResponse(updated) : null,
			removedMembers: removable.map((m) => ({
				userId: m.userId,
				username: m.username,
				socketId: m.socketId || null,
			})),
		});
	}

	return {
		deletedRooms,
		cleanedRooms,
	};
};
