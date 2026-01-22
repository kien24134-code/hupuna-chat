'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import io, { type Socket } from 'socket.io-client';

import { User } from '@/types/User';
import { ChatItem, GroupConversation } from '@/types/Group';
import type { Message } from '@/types/Message';

declare global {
  interface Window {
    __globalReminderSchedulerActive?: boolean;
  }
}

import type { GlobalSearchMessage, GlobalSearchContact } from '@/components/(home)/HomeOverlays';
import { resolveSocketUrl, normalizeNoAccent } from '@/utils/utils';
import { useChatNotifications } from '@/hooks/useChatNotifications';

// ====== Helpers (0 any) ======
type JsonRecord = Record<string, unknown>;
function isRecord(v: unknown): v is JsonRecord {
  return typeof v === 'object' && v !== null;
}
function isString(v: unknown): v is string {
  return typeof v === 'string';
}
function isNumber(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v);
}
function safeArray<T>(v: unknown): T[] {
  return Array.isArray(v) ? (v as T[]) : [];
}

// API shapes
type UsersReadResponse = User[] | { total?: number; data?: User[] };
type GroupsReadResponse = { data?: GroupConversation[] };

// message global search (backend)
interface GlobalSearchMessageApi {
  _id: string;
  content: string;
  type: string;
  fileName?: string;
  timestamp: number;
  sender: string;
  senderName?: string;
  roomId: string;
  roomName?: string;
  isGroupChat?: boolean;
  partnerId?: string;
  partnerName?: string;
  fileUrl?: string;
  receiver?: string;
  displayRoomName?: string;
}

// Parse users list safely
function parseUsersList(json: unknown): User[] {
  if (Array.isArray(json)) return json as User[];
  if (isRecord(json) && Array.isArray(json.data)) return json.data as User[];
  return [];
}

// Parse groups list safely
function parseGroupsList(json: unknown): GroupConversation[] {
  if (isRecord(json) && Array.isArray(json.data)) return json.data as GroupConversation[];
  return [];
}

// Parse /api/users/me response safely
type MeResponse = { success?: boolean; user?: unknown };
function parseMeUser(json: unknown): User | null {
  if (!isRecord(json)) return null;
  const ok = json.success === true;
  if (!ok) return null;
  const u = json.user;
  if (!isRecord(u)) return null;
  if (!('_id' in u)) return null;
  return u as User;
}

// Determine if ChatItem is group
function isGroupChatItem(item: ChatItem): item is GroupConversation {
  const g = item as Partial<GroupConversation>;
  return g.isGroup === true || Array.isArray(g.members);
}

// Some fields exist in your UI logic (pinned/hidden/avatar) but may not be in base types.
// Define narrow “view” extension types for safe access.
type UserView = User & {
  avatar?: string;
  isHidden?: boolean;
  isPinned?: boolean;
  unreadCount?: number;
  lastMessage?: string;
  lastMessageAt?: number | null;
  isRecall?: boolean;
};

type GroupView = GroupConversation & {
  avatar?: string;
  isHidden?: boolean;
  isPinned?: boolean;
  unreadCount?: number;
  lastMessage?: string;
  lastMessageAt?: number | null;
  isRecall?: boolean;
};

type AllowedGlobalMessageType = 'text' | 'image' | 'file' | 'sticker' | 'video' | 'reminder' | 'notify';

function isAllowedGlobalType(t: string): t is Exclude<AllowedGlobalMessageType, 'notify'> {
  return (['text', 'image', 'file', 'sticker', 'video', 'reminder'] as const).includes(
    t as 'text' | 'image' | 'file' | 'sticker' | 'video' | 'reminder',
  );
}

// ===========================================

export function useHomePage(config?: { onlyGroups?: boolean; onlyPersonal?: boolean }) {
  const router = useRouter();
  const [currentUser, setCurrentUser] = useState<User | null>(null);
  const [isLoading, setIsLoading] = useState(true);
  const { playMessageSound } = useChatNotifications({});

  const [allUsers, setAllUsers] = useState<UserView[]>([]);
  const allUsersRef = useRef<UserView[]>([]);
  const [groups, setGroups] = useState<GroupView[]>([]);
  const [selectedChat, setSelectedChat] = useState<ChatItem | null>(null);
  const selectedChatRef = useRef<ChatItem | null>(null);
  const [searchTerm, setSearchTerm] = useState('');
  const [showCreateGroupModal, setShowCreateGroupModal] = useState(false);
  const socketRef = useRef<Socket | null>(null);

  const [showGlobalSearchModal, setShowGlobalSearchModal] = useState(false);
  const [globalSearchTerm, setGlobalSearchTerm] = useState('');
  const [globalSearchResults, setGlobalSearchResults] = useState<{
    contacts: GlobalSearchContact[];
    messages: GlobalSearchMessage[];
  }>({ contacts: [], messages: [] });

  const [scrollToMessageId, setScrollToMessageId] = useState<string | null>(null);
  const [roomSearchKeyword, setRoomSearchKeyword] = useState<string | null>(null);
  const reminderTimersRef = useRef<Map<string, number>>(new Map());
  const scheduledReminderIdsRef = useRef<Set<string>>(new Set());

  // ✅ logout tập trung
  const logoutHard = useCallback(
    (reason?: string) => {
      try {
        socketRef.current?.disconnect();
      } catch {}

      try {
        localStorage.removeItem('info_user');
      } catch {}

      setCurrentUser(null);

      const isWidgetIframe = typeof window !== 'undefined' && window.location.pathname.startsWith('/chat-iframe');
      if (!isWidgetIframe) router.push('/');

      if (reason) {
        try {
          console.warn('Logged out:', reason);
        } catch {}
      }
    },
    [router],
  );

  // ✅ fetch wrapper: 401 -> logout
  const fetchAuth = useCallback(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const res = await fetch(input, init);
      if (res.status === 401) {
        logoutHard('unauthorized');
        throw new Error('Unauthorized');
      }
      return res;
    },
    [logoutHard],
  );

  // sync searchTerm -> globalSearchTerm
  useEffect(() => {
    setGlobalSearchTerm(searchTerm);
  }, [searchTerm]);

  useEffect(() => {
    allUsersRef.current = allUsers;
  }, [allUsers]);

  // 1) fetch all data
  const fetchAllData = useCallback(async () => {
    if (!currentUser) return;

    // Users
    try {
      const res = await fetchAuth('/api/users', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'read', currentUserId: currentUser._id }),
      });
      const json: UsersReadResponse = await res.json();
      const list = parseUsersList(json);
      setAllUsers(list.filter((u) => u._id !== currentUser._id));
    } catch (e) {
      console.error('Fetch users error:', e);
    }

    // Groups
    try {
      const res = await fetchAuth('/api/groups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'readGroups', _id: currentUser._id }),
      });
      const json: GroupsReadResponse = await res.json();
      const list = parseGroupsList(json);

      setGroups(list);

      // Đồng bộ selectedChat nếu đang mở group
      setSelectedChat((prev) => {
        if (!prev) return prev;
        if (!isGroupChatItem(prev)) return prev;

        const updated = list.find((g) => String(g._id) === String(prev._id));
        if (!updated) return null;
        return updated;
      });
    } catch (e) {
      console.error('Fetch groups error:', e);
    }
  }, [currentUser, fetchAuth]);

  const handleSelectChat = useCallback((item: ChatItem) => {
    setSelectedChat(item);
    selectedChatRef.current = item;

    if (isGroupChatItem(item)) {
      setGroups((prev) => prev.map((g) => (String(g._id) === String(item._id) ? { ...g, unreadCount: 0 } : g)));
    } else {
      setAllUsers((prev) => prev.map((u) => (String(u._id) === String(item._id) ? { ...u, unreadCount: 0 } : u)));
    }
  }, []);

  // openDirectChat event
  useEffect(() => {
    const handler = (e: Event) => {
      const d = (e as CustomEvent).detail as unknown;

      const rec = isRecord(d) ? d : {};
      const userId = String((rec['userId'] ?? rec['_id'] ?? '') as string);
      if (!userId) return;

      const found = allUsersRef.current.find((u) => String(u._id) === userId) || null;

      const name = isString(rec['name']) ? rec['name'] : found?.name || found?.username || 'Người dùng';
      const username = isString(rec['username']) ? rec['username'] : found?.username || '';
      const avatar = isString(rec['avatar']) ? rec['avatar'] : found?.avatar;

      if (found) {
        handleSelectChat(found);
        return;
      }

      const fallbackUser: UserView = {
        _id: userId,
        name: String(name || 'Người dùng'),
        username: String(username || userId),
      };
      if (avatar) fallbackUser.avatar = String(avatar);
      handleSelectChat(fallbackUser);
    };

    window.addEventListener('openDirectChat', handler as EventListener);
    return () => window.removeEventListener('openDirectChat', handler as EventListener);
  }, [handleSelectChat]);

  const handleSelectContact = useCallback(
    (contact: GlobalSearchContact) => {
      setShowGlobalSearchModal(false);
      setScrollToMessageId(null);

      let fullContact: ChatItem | null = null;
      if (contact.isGroup) {
        fullContact = groups.find((g) => String(g._id) === String(contact._id)) ?? null;
      } else {
        fullContact = allUsers.find((u) => String(u._id) === String(contact._id)) ?? null;
      }

      if (fullContact) handleSelectChat(fullContact);
      else console.warn('Contact not found:', contact._id);
    },
    [groups, allUsers, handleSelectChat],
  );

  const handleGlobalSearch = useCallback(
    async (term: string) => {
      setGlobalSearchTerm(term);

      if (!term.trim() || !currentUser) {
        setGlobalSearchResults({ contacts: [], messages: [] });
        return;
      }

      const lowerCaseTerm = normalizeNoAccent(term);

      let allChats: ChatItem[] = [...groups, ...allUsers];
      if (config?.onlyGroups) allChats = [...groups];
      else if (config?.onlyPersonal) allChats = [...allUsers];

      const myId = String(currentUser._id);

      // local contacts filter
      const contactResults: GlobalSearchContact[] = allChats
        .map((c) => {
          const group = isGroupChatItem(c);
          let displayName = String((c as { name?: unknown }).name || '').trim();

          if (!group) {
            const u = c as UserView;
            if (u.nicknames?.[myId]) {
              displayName = String(u.nicknames[myId]).trim() || displayName || String(u.username || 'Người dùng');
            } else {
              displayName = String(u.name || u.username || 'Người dùng').trim();
            }
          }

          return { contact: c, isGroup: group, displayName };
        })
        .filter(({ contact, displayName }) => {
          const hidden = isGroupChatItem(contact)
            ? Boolean((contact as GroupView).isHidden)
            : Boolean((contact as UserView).isHidden);
          if (hidden) return false;

          return normalizeNoAccent(displayName).includes(lowerCaseTerm);
        })
        .map(({ contact, isGroup, displayName }) => {
          const avatar = isGroupChatItem(contact) ? (contact as GroupView).avatar : (contact as UserView).avatar;

          return {
            _id: String(contact._id),
            name: displayName,
            avatar,
            isGroup,
          };
        })
        .slice(0, 10);

      // backend search messages
      try {
        const res = await fetchAuth('/api/messages', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'globalSearch',
            data: { userId: currentUser._id, searchTerm: term, limit: 50 },
          }),
        });

        const messageData: unknown = await res.json();
        const rawList = isRecord(messageData) ? messageData['data'] : [];
        const allMessages = safeArray<GlobalSearchMessageApi>(rawList);

        type GMsgType = GlobalSearchMessage['type'];

        const messages: GlobalSearchMessage[] = allMessages
          .filter((msg) => isAllowedGlobalType(msg.type)) // msg.type now in allowed set
          .filter((msg) => !config?.onlyGroups || Boolean(msg.isGroupChat))
          .map((msg) => ({
            _id: String(msg._id),
            content: String(msg.content ?? ''),
            type: msg.type as GMsgType, // ✅ ép về đúng type của GlobalSearchMessage
            fileName: msg.fileName ?? '', // ✅ nếu type của bạn yêu cầu string
            timestamp: Number(msg.timestamp) || 0,
            sender: String(msg.sender ?? ''),
            senderName: msg.senderName ?? '',
            roomId: String(msg.roomId ?? ''),
            roomName: msg.roomName ?? '',
            isGroupChat: Boolean(msg.isGroupChat),

            // ✅ những field hay bị string|undefined -> ép fallback
            partnerId: msg.partnerId ?? '',
            partnerName: msg.partnerName ?? '',
            fileUrl: msg.fileUrl ?? '',
            receiver: msg.receiver ?? '',
            displayRoomName: msg.displayRoomName ?? '',
          }));

        setGlobalSearchResults({ contacts: contactResults, messages });
      } catch (e) {
        console.error('Global search API error:', e);
        setGlobalSearchResults({ contacts: contactResults, messages: [] });
      }
    },
    [currentUser, groups, allUsers, config?.onlyGroups, config?.onlyPersonal, fetchAuth],
  );

  const scheduleReminder = useCallback(
    (msg: Message) => {
      const idStr = String(msg._id);
      if (scheduledReminderIdsRef.current.has(idStr)) return;

      const withReminder = msg as Message & { reminderAt?: unknown };
      const at = isNumber(withReminder.reminderAt) ? withReminder.reminderAt : msg.timestamp;

      const delay = Math.max(0, at - Date.now());
      scheduledReminderIdsRef.current.add(idStr);

      const timerId = window.setTimeout(async () => {
        try {
          const res = await fetchAuth('/api/messages', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'fireReminder',
              messageId: msg._id,
              userId: String(currentUser?._id || ''),
            }),
          });

          const json: unknown = await res.json();
          const ok = isRecord(json) && json['success'] === true && isString(json['notifyId']);

          if (ok) {
            const roomId = String(msg.roomId);
            const isGroup = groups.some((g) => String(g._id) === roomId);

            socketRef.current?.emit('send_message', {
              roomId,
              sender: String(currentUser?._id || ''),
              senderName: currentUser?.name || '',
              isGroup,
              receiver: null,
              members: [],
              _id: String((json as JsonRecord)['notifyId']),
              type: 'notify',
              content: `Đến giờ lịch hẹn: "${msg.content || ''}"`,
              timestamp: Date.now(),
              replyToMessageId: String(msg._id),
            });
          }
        } catch {}

        scheduledReminderIdsRef.current.delete(idStr);
        const t = reminderTimersRef.current.get(idStr);
        if (t) reminderTimersRef.current.delete(idStr);
      }, delay);

      reminderTimersRef.current.set(idStr, timerId);
    },
    [currentUser, fetchAuth, groups],
  );

  const fetchAndScheduleReminders = useCallback(async () => {
    if (!currentUser) return;
    try {
      const res = await fetchAuth('/api/messages', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'readReminders',
          data: { userId: currentUser._id, limit: 5000, untilTs: Date.now() + 30 * 24 * 60 * 60 * 1000 },
        }),
      });

      const json: unknown = await res.json();
      const items = isRecord(json) ? safeArray<Message>(json['data']) : [];
      items.forEach((m) => scheduleReminder(m));
    } catch {}
  }, [currentUser, scheduleReminder, fetchAuth]);

  useEffect(() => {
    if (!currentUser) return;
    if (typeof window !== 'undefined') window.__globalReminderSchedulerActive = true;

    void fetchAndScheduleReminders();
    const iv = setInterval(() => void fetchAndScheduleReminders(), 60000);

    return () => {
      clearInterval(iv);
      if (typeof window !== 'undefined') window.__globalReminderSchedulerActive = false;
    };
  }, [currentUser, fetchAndScheduleReminders]);

  const handleOpenGlobalSearch = useCallback(() => {
    setShowGlobalSearchModal((prev) => {
      const next = !prev;
      if (next) {
        if (!searchTerm.trim()) {
          setGlobalSearchTerm('');
          setGlobalSearchResults({ contacts: [], messages: [] });
        } else {
          setGlobalSearchTerm(searchTerm);
          handleGlobalSearch(searchTerm);
        }
      }
      return next;
    });
  }, [searchTerm, handleGlobalSearch]);

  const handleNavigateToMessage = useCallback(
    (message: GlobalSearchMessage, searchKeyword?: string) => {
      let targetChat: ChatItem | null = null;
      const myId = String(currentUser?._id);

      if (message.isGroupChat === true && message.roomId) {
        targetChat = groups.find((g) => String(g._id) === String(message.roomId)) ?? null;
      } else if (message.isGroupChat === false) {
        let partnerId: string | null = null;

        if (message.partnerId) partnerId = String(message.partnerId);
        else if (message.roomId && message.roomId.includes('_')) {
          const parts = message.roomId.split('_');
          partnerId = parts[0] === myId ? parts[1] : parts[0];
        } else {
          const senderId = String(message.sender);
          const receiverId = message.receiver ? String(message.receiver) : null;
          partnerId = senderId === myId ? receiverId : senderId;
        }

        if (partnerId) targetChat = allUsers.find((u) => String(u._id) === partnerId) ?? null;
      }

      if (targetChat) {
        setShowGlobalSearchModal(false);
        handleSelectChat(targetChat);

        if (searchKeyword?.trim()) setRoomSearchKeyword(searchKeyword);
        setTimeout(() => setScrollToMessageId(String(message._id)), 200);
      } else {
        console.warn('❌ Chat not found locally. Refetching data...');
        fetchAllData().then(() => alert('Không tìm thấy cuộc trò chuyện. Đã tải lại dữ liệu, vui lòng thử lại.'));
      }
    },
    [groups, allUsers, currentUser, fetchAllData, handleSelectChat],
  );

  // ✅ fetch current user: ưu tiên localStorage, fallback cookie (/api/users/me)
  useEffect(() => {
    const fetchCurrentUser = async () => {
      setIsLoading(true);
      const isWidgetIframe = typeof window !== 'undefined' && window.location.pathname.startsWith('/chat-iframe');

      try {
        // local
        try {
          const raw = localStorage.getItem('info_user');
          const user = raw ? (JSON.parse(raw) as unknown) : null;
          if (isRecord(user) && user['_id']) {
            setCurrentUser(user as User);
            return;
          }
        } catch {}

        // cookie
        try {
          const res = await fetchAuth('/api/users/me');
          const json: unknown = await res.json().catch(() => null);
          const fromCookie = parseMeUser(json);
          if (fromCookie) {
            try {
              localStorage.setItem('info_user', JSON.stringify(fromCookie));
            } catch {}
            setCurrentUser(fromCookie);
            return;
          }
        } catch {}

        if (!isWidgetIframe) router.push('/');
        setCurrentUser(null);
      } finally {
        setIsLoading(false);
      }
    };

    void fetchCurrentUser();

    const onStorage = (e: StorageEvent) => {
      if (e.key === 'info_user') {
        try {
          const next = e.newValue ? (JSON.parse(e.newValue) as unknown) : null;
          if (isRecord(next) && next['_id']) setCurrentUser(next as User);
        } catch {}
      }
    };

    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [router, fetchAuth]);

  useEffect(() => {
    if (currentUser) fetchAllData();
  }, [currentUser, fetchAllData]);

  useEffect(() => {
    selectedChatRef.current = selectedChat;
  }, [selectedChat]);

  // Socket connect (giữ như cũ của bạn)
  useEffect(() => {
    if (!currentUser) return;

    const endpoint = resolveSocketUrl();
    socketRef.current = io(endpoint, { transports: ['websocket'], withCredentials: false });
    socketRef.current.emit('join_room', currentUser._id);
    socketRef.current.emit('user_online', { userId: currentUser._id });

    const HEARTBEAT_MS = 60000;
    const hb = setInterval(() => {
      try {
        socketRef.current?.emit('heartbeat', { userId: currentUser._id });
      } catch {}
    }, HEARTBEAT_MS);

    const handleBeforeUnload = () => {
      try {
        socketRef.current?.emit('heartbeat', { userId: currentUser._id });
      } catch {}
    };
    window.addEventListener('beforeunload', handleBeforeUnload);

    return () => {
      try {
        clearInterval(hb);
      } catch {}
      window.removeEventListener('beforeunload', handleBeforeUnload);
      socketRef.current?.disconnect();
    };
  }, [currentUser]);

  const handleChatAction = useCallback(
    async (roomId: string, actionType: 'pin' | 'hide', isChecked: boolean, isGroupChat: boolean) => {
      if (!currentUser?._id) return;
      const apiRoute = isGroupChat ? '/api/groups' : '/api/users';

      try {
        const payload = {
          action: 'toggleChatStatus' as const,
          _id: currentUser._id,
          currentUserId: currentUser._id,
          roomId,
          conversationId: roomId,
          data: actionType === 'pin' ? { isPinned: isChecked } : { isHidden: isChecked },
        };

        const res = await fetchAuth(apiRoute, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });

        if (res.ok) {
          if (isGroupChat) {
            setGroups((prev) =>
              prev.map((chat) =>
                String(chat._id) === String(roomId)
                  ? { ...chat, [actionType === 'pin' ? 'isPinned' : 'isHidden']: isChecked }
                  : chat,
              ),
            );
          } else {
            setAllUsers((prev) =>
              prev.map((chat) =>
                String(chat._id) === String(roomId)
                  ? { ...chat, [actionType === 'pin' ? 'isPinned' : 'isHidden']: isChecked }
                  : chat,
              ),
            );
          }
          setTimeout(() => fetchAllData(), 500);
        }
      } catch (error) {
        console.error(`Lỗi ${actionType} chat:`, error);
      }
    },
    [currentUser, fetchAllData, fetchAuth],
  );

  return {
    currentUser,
    isLoading,
    allUsers,
    groups,
    selectedChat,
    searchTerm,
    setSearchTerm,
    showCreateGroupModal,
    setShowCreateGroupModal,
    showGlobalSearchModal,
    globalSearchTerm,
    globalSearchResults,
    scrollToMessageId,
    setScrollToMessageId,
    roomSearchKeyword,
    setRoomSearchKeyword,
    handleOpenGlobalSearch,
    handleGlobalSearch,
    handleSelectContact,
    handleNavigateToMessage,
    fetchAllData,
    handleChatAction,
    handleSelectChat,
    setSelectedChat,
  };
}
