// server.js
import { Server } from 'socket.io';
const io = new Server(
  Number(process.env.SOCKET_PORT || process.env.NEXT_PUBLIC_SOCKET_PORT || process.env.NEXT_PUBLIC_SERVER_PORT || 3002),
  {
    cors: {
      origin: '*',
      methods: ['GET', 'POST'],
    },
  },
);
const presence = new Map();
const callSessions = new Map();
const roomCalls = new Map();
const roomNicknames = new Map();

const createCallNotify = async ({ roomId, sender, callerId, calleeId, type, status, durationSec }) => {
  try {
    const payload = {
      roomId: String(roomId),
      sender: String(sender),
      callerId: String(callerId),
      calleeId: String(calleeId),
      type,
      status,
      durationSec: typeof durationSec === 'number' ? Math.max(0, Math.floor(durationSec)) : 0,
    };
    io.to(String(sender)).emit('call_notify', payload);
  } catch {}
};

io.on('connection', (socket) => {
  let connectedUserId = null;

  socket.on('join_room', (room) => {
    const roomId = String(room);
    socket.join(roomId);
    try {
      const current = roomNicknames.get(roomId) || {};
      socket.emit('room_nicknames_state', { roomId, map: current });
      const rc = roomCalls.get(roomId);
      if (rc) {
        socket.emit('call_state', {
          roomId,
          type: rc.type,
          participants: Array.from(rc.participants),
          active: rc.active,
          startAt: rc.startAt || null,
        });
      } else {
        socket.emit('call_state', {
          roomId,
          type: 'voice',
          participants: [],
          active: false,
          startAt: null,
        });
      }
    } catch {}
  });
  socket.on('call_leave', (data) => {
    const roomId = String(data.roomId);
    const userId = String(data?.userId || connectedUserId || '');
    const rc = roomCalls.get(roomId) || { type: 'voice', participants: new Set(), active: false, startAt: null };
    rc.participants.delete(userId);
    if (rc.participants.size === 0) {
      io.in(roomId).emit('call_end', { roomId, from: userId });
      rc.active = false;
      rc.startAt = null;
      roomCalls.set(roomId, rc);
    } else {
      roomCalls.set(roomId, rc);
      io.in(roomId).emit('call_leave', { roomId, userId });
    }
    io.in(roomId).emit('call_state', {
      roomId,
      type: rc.type,
      participants: Array.from(rc.participants),
      active: rc.active,
      startAt: rc.startAt || null,
    });
  });

  socket.on('join_user', (payload) => {
    const userId = typeof payload === 'string' ? payload : String(payload?.userId || '');
    if (!userId) return;
    socket.join(String(userId));
    connectedUserId = String(userId);
  });

  socket.on('send_message', (data) => {
    const roomId = String(data.roomId);
    const now = Date.now();
    const payload = { ...data, timestamp: now, serverTimestamp: now };
    io.in(roomId).emit('receive_message', payload);

    const isTextLike = payload.type === 'text' || payload.type === 'notify';
    const lastMessage = `${payload.senderName}: ${isTextLike ? (payload.content ?? '') : `[${payload.type ?? 'Unknown'}]`}`;
    const sidebarData = { ...payload, lastMessage, timestamp: now, serverTimestamp: now };

    if (data.isGroup && data.members) {
      data.members.forEach((memberId) => {
        const idRaw = typeof memberId === 'object' ? memberId._id : memberId;
        io.to(String(idRaw)).emit('update_sidebar', sidebarData);
      });
    } else if (data.receiver) {
      io.to(String(data.receiver)).emit('update_sidebar', sidebarData);
    }
    if (data.sender) {
      io.to(String(data.sender)).emit('update_sidebar', sidebarData);
    }
  });
  socket.on('messages_read', (data) => {
    try {
      const roomId = String(data.roomId);
      const userId = String(data.userId || connectedUserId || '');
      if (!roomId || !userId) return;
      io.in(roomId).emit('messages_read', { roomId, userId });
    } catch {}
  });

  socket.on('group_members_updated', (data) => {
    const roomId = String(data.roomId);
    const members = Array.isArray(data.members) ? data.members : [];
    const payload = {
      roomId,
      members,
      sender: data.sender,
      senderName: data.senderName,
      timestamp: Date.now(),
    };

    // Broadcast vào room (cho những client đang mở phòng)
    io.in(roomId).emit('group_members_updated', payload);

    const sidebarData = {
      roomId,
      lastMessage: `${data.senderName || 'Ai đó'}: [Cập nhật thành viên]`,
      type: 'notify',
      timestamp: Date.now(),
      isGroup: true,
      members,
      groupName: data.groupName,
    };

    const prevMembers = Array.isArray(data.prevMembers) ? data.prevMembers : [];
    const nextMembers = members;
    const merged = [...prevMembers, ...nextMembers];
    const recipients = new Set(
      merged.map((m) => (typeof m === 'object' && m?._id ? String(m._id) : String(m))).filter((id) => !!id),
    );

    recipients.forEach((id) => {
      io.to(id).emit('update_sidebar', sidebarData);
      io.to(id).emit('group_members_updated', payload);
    });
    if (data.sender) {
      io.to(String(data.sender)).emit('update_sidebar', sidebarData);
    }
  });

  socket.on('group_created', (data) => {
    const roomId = String(data.roomId);
    const members = Array.isArray(data.members) ? data.members : [];

    const sidebarData = {
      roomId,
      lastMessage: `${data.senderName || 'Ai đó'}: [Tạo nhóm]`,
      type: 'notify',
      timestamp: Date.now(),
      isGroup: true,
      members,
      sender: data.sender,
      senderName: data.senderName,
      groupName: data.groupName,
    };

    const recipients = new Set(
      members.map((m) => (typeof m === 'object' && m?._id ? String(m._id) : String(m))).filter(Boolean),
    );

    // Gửi cho tất cả thành viên (bao gồm người tạo)
    recipients.forEach((id) => {
      io.to(id).emit('update_sidebar', sidebarData);
    });
    if (data.sender) {
      io.to(String(data.sender)).emit('update_sidebar', sidebarData);
    }
  });


  socket.on('group_renamed', (data) => {
    const roomId = String(data.roomId);
    const groupName = String(data.groupName || '');
    const members = Array.isArray(data.members) ? data.members : [];
    const now = Date.now();

    io.in(roomId).emit('group_renamed', { roomId, groupName, timestamp: now });

    const sidebarData = {
      roomId,
      lastMessage: `${data.senderName || 'Ai đó'}: [Đổi tên nhóm]`,
      type: 'notify',
      timestamp: now,
      isGroup: true,
      members,
      groupName,
      sender: data.sender,
      senderName: data.senderName,
    };

    const recipients = new Set(
      members.map((m) => (typeof m === 'object' && m?._id ? String(m._id) : String(m))).filter(Boolean),
    );
    recipients.forEach((id) => {
      io.to(id).emit('update_sidebar', sidebarData);
      io.to(id).emit('group_renamed', { roomId, groupName, timestamp: now });
    });
    if (data.sender) {
      io.to(String(data.sender)).emit('update_sidebar', sidebarData);
    }
  });
  socket.on('pin_message', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('message_pinned', {
      _id: data._id,
      roomId: data.roomId,
      isPinned: data.isPinned,
    });
  });
  socket.on('toggle_reaction', (data) => {
    const roomId = String(data.roomId);

    // ✅ Broadcast reaction update tới tất cả clients trong room
    const payload = {
      _id: data._id,
      roomId: data.roomId,
      reactions: data.reactions, // ✅ QUAN TRỌNG: Phải có field này
      editedAt: data.editedAt || Date.now(),
    };

    // Emit tới tất cả clients trong room (bao gồm cả sender)
    io.in(roomId).emit('reaction_updated', payload);

    // ✅ Optional: Update sidebar nếu cần
    if (data.isGroup && data.members) {
      data.members.forEach((memberId) => {
        const idRaw = typeof memberId === 'object' ? memberId._id : memberId;
        io.to(String(idRaw)).emit('update_sidebar', {
          ...data,
          lastMessage: `${data.senderName || 'Ai đó'}: [Đã thả cảm xúc]`,
          type: 'reaction',
          timestamp: data.editedAt || Date.now(),
        });
      });
    } else if (data.receiver) {
      io.to(String(data.receiver)).emit('update_sidebar', {
        ...data,
        lastMessage: `${data.senderName || 'Ai đó'}: [Đã thả cảm xúc]`,
        type: 'reaction',
        timestamp: data.editedAt || Date.now(),
      });
    }
  });
  // 🔥 Broadcast cập nhật biệt danh phòng tới tất cả thành viên trong room
  socket.on('room_nickname_updated', (data) => {
    try {
      const roomId = String(data.roomId);
      const targetUserId = String(data.targetUserId || '');
      const nickname = String(data.nickname || '');
      if (!roomId || !targetUserId) return;
      const map = roomNicknames.get(roomId) || {};
      if (nickname) map[targetUserId] = nickname;
      else delete map[targetUserId];
      roomNicknames.set(roomId, map);
      io.in(roomId).emit('room_nickname_updated', { roomId, targetUserId, nickname });
    } catch {}
  });
  // 🔥 THÊM SOCKET EVENT CHO EDIT MESSAGE
  socket.on('edit_message', (data) => {
    const payload = {
      _id: data._id,
      roomId: data.roomId,
      content: data.newContent,
      editedAt: data.editedAt,
      originalContent: data.originalContent,
      pollQuestion: data.pollQuestion,
      pollOptions: data.pollOptions,
      pollVotes: data.pollVotes,
      isPollLocked: data.isPollLocked,
      pollLockedAt: data.pollLockedAt,
      // Reminder fields
      reminderAt: data.reminderAt,
      reminderNote: data.reminderNote,
      reminderRepeat: data.reminderRepeat,
      reminderFired: data.reminderFired,
      // Timestamp
      timestamp: data.timestamp,
      // other flags
      isPinned: data.isPinned,
      reactions: data.reactions,
    };

    io.in(String(data.roomId)).emit('edit_message', payload);
    io.in(String(data.roomId)).emit('message_edited', payload);

    // Update Sidebar
    if (typeof data.newContent === 'string') {
      const sidebarData = {
        _id: data._id,
        roomId: data.roomId,
        sender: data.sender,
        senderName: data.senderName,
        content: data.newContent,
        lastMessage: `${data.senderName}: ${data.newContent}`,
        type: 'text',
        timestamp: data.editedAt || Date.now(),
        editedAt: data.editedAt,
        isGroup: data.isGroup,
        members: data.members,
        receiver: data.receiver,
      };

      if (data.isGroup && data.members) {
        data.members.forEach((memberId) => {
          const idRaw = typeof memberId === 'object' ? memberId._id : memberId;
          io.to(String(idRaw)).emit('update_sidebar', sidebarData);
        });
      } else if (data.receiver) {
        io.to(String(data.receiver)).emit('update_sidebar', sidebarData);
      }
      if (data.sender) {
        io.to(String(data.sender)).emit('update_sidebar', sidebarData);
      }
    }
  });
  socket.on('folder_item_updated', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('folder_item_updated', data);
  });
  socket.on('folder_tree_updated', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('folder_tree_updated', data);
  });
  socket.on('chatflash_folder_updated', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('chatflash_folder_updated', data);
  });
  socket.on('chatflash_kv_updated', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('chatflash_kv_updated', data);
  });

  socket.on('recall_message', (data) => {
    io.in(data.roomId).emit('message_recalled', {
      _id: data._id,
      roomId: data.roomId,
    });

    const sidebarData = {
      ...data,
      content: 'đã thu hồi tin nhắn',
      type: 'recall',
      isRecalled: true,
    };

    if (data.isGroup && data.members) {
      data.members.forEach((memberId) => {
        const idStr = typeof memberId === 'object' ? memberId._id : memberId;
        io.to(idStr).emit('update_sidebar', sidebarData);
      });
    } else if (data.receiver) {
      io.to(data.receiver).emit('update_sidebar', sidebarData);
    }
    if (data.sender) {
      io.to(data.sender).emit('update_sidebar', sidebarData);
    }
  });

  socket.on('message_deleted', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('message_deleted', {
      _id: data._id,
      roomId: data.roomId,
    });

    const sidebarData = {
      _id: data._id,
      roomId: data.roomId,
      sender: data.sender,
      senderName: data.senderName,
      isGroup: data.isGroup,
      receiver: data.receiver,
      members: data.members,
      type: 'delete',
      timestamp: data.timestamp || Date.now(),
      lastMessage: `${data.senderName || 'Ai đó'}: [Xóa lịch hẹn]`,
    };

    if (data.isGroup && data.members) {
      data.members.forEach((memberId) => {
        const idStr = typeof memberId === 'object' ? memberId._id : memberId;
        io.to(String(idStr)).emit('update_sidebar', sidebarData);
      });
    } else if (data.receiver) {
      io.to(String(data.receiver)).emit('update_sidebar', sidebarData);
    }
    if (data.sender) {
      io.to(String(data.sender)).emit('update_sidebar', sidebarData);
    }
  });

  socket.on('user_online', (payload) => {
    const userId = String(payload?.userId || '');
    if (!userId) return;
    connectedUserId = userId;
    const prev = presence.get(userId) || { online: false, lastSeen: null };
    const next = { online: true, lastSeen: prev.lastSeen };
    presence.set(userId, next);
    io.emit('presence_update', { userId, online: true, lastSeen: next.lastSeen });
  });

  socket.on('heartbeat', (payload) => {
    const userId = String(payload?.userId || connectedUserId || '');
    if (!userId) return;
    const next = { online: true, lastSeen: Date.now() };
    presence.set(userId, next);
    io.emit('presence_update', { userId, online: true, lastSeen: next.lastSeen });
  });

  socket.on('user_offline', (payload) => {
    const userId = String(payload?.userId || connectedUserId || '');
    if (!userId) return;
    const next = { online: false, lastSeen: Date.now() };
    presence.set(userId, next);
    io.emit('presence_update', { userId, online: false, lastSeen: next.lastSeen });
  });

  socket.on('disconnect', () => {
    if (!connectedUserId) return;
    const next = { online: true, lastSeen: Date.now() };
    presence.set(connectedUserId, next);
    roomCalls.forEach((rc, roomId) => {
      if (rc.participants.has(connectedUserId)) {
        rc.participants.delete(connectedUserId);
        const isOneToOne = roomId.includes('_') && roomId.split('_').filter(Boolean).length === 2;
        if (isOneToOne) {
          io.in(roomId).emit('call_end', { roomId });
          rc.active = false;
          rc.participants.clear();
          rc.startAt = null;
        } else {
          if (rc.participants.size === 0) {
            io.in(roomId).emit('call_end', { roomId, from: connectedUserId });
            rc.active = false;
            rc.startAt = null;
          } else {
            io.in(roomId).emit('call_leave', { roomId, userId: connectedUserId });
          }
        }
        roomCalls.set(roomId, rc);
        io.in(roomId).emit('call_state', {
          roomId,
          type: rc.type,
          participants: Array.from(rc.participants),
          active: rc.active,
          startAt: rc.startAt || null,
        });
      }
    });
  });

  socket.on('call_offer', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('call_offer', data);
    if (data?.target) io.to(String(data.target)).emit('call_offer', data);
    const key = `${roomId}|${String(data.from)}|${String(data.target)}`;
    const session = {
      roomId,
      callerId: String(data.from),
      calleeId: String(data.target),
      type: data.type,
      offerAt: Date.now(),
    };
    callSessions.set(key, session);
    const reversedKey = `${roomId}|${String(data.target)}|${String(data.from)}`;
    callSessions.set(reversedKey, session);
    const rc = roomCalls.get(roomId) || {
      type: data.type || 'voice',
      participants: new Set(),
      active: false,
      startAt: null,
    };
    rc.type = data.type || rc.type;
    rc.participants.add(String(data.from));
    roomCalls.set(roomId, rc);
    io.in(roomId).emit('call_state', {
      roomId,
      type: rc.type,
      participants: Array.from(rc.participants),
      active: rc.active,
      startAt: rc.startAt || null,
    });
  });

  socket.on('call_answer', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('call_answer', data);
    if (data?.target) io.to(String(data.target)).emit('call_answer', data);
    if (data?.from) io.to(String(data.from)).emit('call_answer', data);
    const key1 = `${roomId}|${String(data.target)}|${String(data.from)}`;
    const key2 = `${roomId}|${String(data.from)}|${String(data.target)}`;
    const s = callSessions.get(key1) || callSessions.get(key2);
    if (s) {
      s.startAt = Date.now();
      callSessions.set(key1, s);
      callSessions.set(key2, s);
    }
    const rc = roomCalls.get(roomId) || {
      type: s?.type || 'voice',
      participants: new Set(),
      active: false,
      startAt: null,
    };
    rc.type = s?.type || rc.type;
    rc.active = true;
    rc.participants.add(String(data.target));
    rc.participants.add(String(data.from));
    if (!rc.startAt) {
      rc.startAt = s?.startAt || Date.now();
    }
    roomCalls.set(roomId, rc);
    io.in(roomId).emit('call_state', {
      roomId,
      type: rc.type,
      participants: Array.from(rc.participants),
      active: rc.active,
      startAt: rc.startAt || null,
    });
  });

  socket.on('call_candidate', (data) => {
    const roomId = String(data.roomId);
    io.in(roomId).emit('call_candidate', data);
    if (data?.target) io.to(String(data.target)).emit('call_candidate', data);
  });

  socket.on('call_end', async (data) => {
    const roomId = String(data.roomId);
    const fromId = String(data?.from || connectedUserId || '');
    const targets = Array.isArray(data?.targets) ? data.targets : [];
    const isOneToOne = roomId.includes('_') && roomId.split('_').filter(Boolean).length === 2;
    const rc = roomCalls.get(roomId) || { type: 'voice', participants: new Set(), active: false, startAt: null };
    rc.participants.delete(fromId);
    roomCalls.set(roomId, rc);
    if (isOneToOne) {
      io.in(roomId).emit('call_end', { roomId });
      targets.forEach((t) => io.to(String(t)).emit('call_end', { roomId }));
      for (const t of targets) {
        const keyA = `${roomId}|${fromId}|${String(t)}`;
        const keyB = `${roomId}|${String(t)}|${fromId}`;
        const s = callSessions.get(keyA) || callSessions.get(keyB);
        if (!s) continue;
        const started = typeof s.startAt === 'number' ? s.startAt : null;
        const ended = Date.now();
        if (started) {
          const durSec = Math.max(0, Math.floor((ended - started) / 1000));
          await createCallNotify({
            roomId,
            sender: fromId,
            callerId: s.callerId,
            calleeId: s.calleeId,
            type: s.type,
            status: 'answered',
            durationSec: durSec,
          });
        } else {
          await createCallNotify({
            roomId,
            sender: fromId,
            callerId: s.callerId,
            calleeId: s.calleeId,
            type: s.type,
            status: 'timeout',
            durationSec: 0,
          });
        }
        callSessions.delete(keyA);
        callSessions.delete(keyB);
      }
      rc.active = false;
      rc.participants.clear();
      rc.startAt = null;
      roomCalls.set(roomId, rc);
      io.in(roomId).emit('call_state', {
        roomId,
        type: rc.type,
        participants: Array.from(rc.participants),
        active: rc.active,
        startAt: rc.startAt,
      });
    } else {
      if (rc.participants.size === 0) {
        io.in(roomId).emit('call_end', { roomId, from: fromId });
        targets.forEach((t) => io.to(String(t)).emit('call_end', { roomId, from: fromId }));
        rc.active = false;
        rc.startAt = null;
        roomCalls.set(roomId, rc);
        io.in(roomId).emit('call_state', {
          roomId,
          type: rc.type,
          participants: [],
          active: false,
          startAt: rc.startAt,
        });
      } else {
        io.in(roomId).emit('call_leave', { roomId, userId: fromId });
        io.in(roomId).emit('call_state', {
          roomId,
          type: rc.type,
          participants: Array.from(rc.participants),
          active: true,
          startAt: rc.startAt || null,
        });
      }
    }
  });
  socket.on('call_reject', async (data) => {
    const roomId = String(data.roomId);
    const targets = Array.isArray(data?.targets) ? data.targets : [];
    const fromId = String(connectedUserId || '');
    const isOneToOne = roomId.includes('_') && roomId.split('_').filter(Boolean).length === 2;
    if (isOneToOne) {
      io.in(roomId).emit('call_reject', { roomId });
      targets.forEach((t) => io.to(String(t)).emit('call_reject', { roomId }));
    } else {
      io.in(roomId).emit('call_leave', { roomId, userId: fromId });
    }
    for (const t of targets) {
      const keyA = `${roomId}|${String(t)}|${fromId}`;
      const keyB = `${roomId}|${fromId}|${String(t)}`;
      const s = callSessions.get(keyA) || callSessions.get(keyB);
      const type = s?.type || 'voice';
      const callerId = s?.callerId || String(t);
      const calleeId = s?.calleeId || fromId;
      await createCallNotify({ roomId, sender: fromId, callerId, calleeId, type, status: 'rejected', durationSec: 0 });
      callSessions.delete(keyA);
      callSessions.delete(keyB);
    }
    const rc = roomCalls.get(roomId) || { type: 'voice', participants: new Set(), active: false, startAt: null };
    rc.participants.delete(fromId);
    if (isOneToOne) {
      rc.active = false;
      rc.participants.clear();
      rc.startAt = null;
    }
    roomCalls.set(roomId, rc);
    io.in(roomId).emit('call_state', {
      roomId,
      type: rc.type,
      participants: Array.from(rc.participants),
      active: rc.active,
      startAt: rc.startAt || null,
    });
  });
});
