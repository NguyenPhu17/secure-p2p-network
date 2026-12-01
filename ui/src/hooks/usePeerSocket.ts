import { useState, useEffect, useRef, useCallback } from "react";
import { PeerInfo, MessageRecord, FileTransferProgress, ProtocolLogEntry } from "../types";

const isHeartbeatLog = (entry: ProtocolLogEntry): boolean => {
  const type = (entry.messageType || "").toUpperCase();
  const sum = (entry.summary || "").toUpperCase();
  const cat = (entry.category || "").toUpperCase();
  return type.includes("HEARTBEAT") || sum.includes("HEARTBEAT") || cat.includes("HEARTBEAT");
};

/**
 * Tách riêng Heartbeat và các gói tin quan trọng (Chat, ACK, File, Bảo mật, E2EE, Hệ thống):
 * Giữ tối đa 30 Heartbeat gần nhất, giữ tối đa 2000 gói quan trọng với cơ chế lọc trùng (dedup),
 * tuyệt đối không để Heartbeat ghi đè hay làm mất các gói tin quan trọng.
 */
function filterAndMergeLogs(
  prevLogs: ProtocolLogEntry[],
  newEntries: ProtocolLogEntry | ProtocolLogEntry[]
): ProtocolLogEntry[] {
  const incoming = Array.isArray(newEntries) ? newEntries : [newEntries];
  if (incoming.length === 0) return prevLogs;

  const seenIds = new Set<string>();
  const combined: ProtocolLogEntry[] = [];

  // Lọc trùng ID để tránh duplicate khi backend cập nhật danh sách
  for (const log of prevLogs) {
    if (log && log.id && !seenIds.has(log.id)) {
      seenIds.add(log.id);
      combined.push(log);
    } else if (log && !log.id) {
      combined.push(log);
    }
  }
  for (const log of incoming) {
    if (log && log.id && !seenIds.has(log.id)) {
      seenIds.add(log.id);
      combined.push(log);
    } else if (log && !log.id) {
      combined.push(log);
    }
  }

  const heartbeats: ProtocolLogEntry[] = [];
  const importantLogs: ProtocolLogEntry[] = [];

  for (const log of combined) {
    if (isHeartbeatLog(log)) {
      heartbeats.push(log);
    } else {
      importantLogs.push(log);
    }
  }

  // Giữ lại tối đa 30 gói Heartbeat mới nhất
  const retainedHeartbeats = heartbeats.slice(-30);

  // Giữ lại tối đa 2000 gói quan trọng (Chat, ACK, File, Handshake, E2EE/Security, System)
  const retainedImportant = importantLogs.slice(-2000);

  // Sắp xếp lại theo timestamp tăng dần để hiển thị đúng thứ tự thời gian
  return [...retainedImportant, ...retainedHeartbeats].sort(
    (a, b) => (a.timestamp || 0) - (b.timestamp || 0)
  );
}

export function usePeerSocket(
  wsPort: number | null,
  currentUsername?: string,
  authToken?: string | null,
  onUnauthorized?: () => void
) {
  const [connected, setConnected] = useState(false);
  const [me, setMe] = useState<string>("");
  const [tcpPort, setTcpPort] = useState<number>(0);
  const [peers, setPeers] = useState<PeerInfo[]>([]);
  const [knownPeers, setKnownPeers] = useState<PeerInfo[]>([]);
  const [activePeer, setActivePeer] = useState<string | null>(null);
  const [messages, setMessages] = useState<Record<string, MessageRecord[]>>({});
  const [fileTransfers, setFileTransfers] = useState<Record<string, FileTransferProgress>>({});
  const [logs, setLogs] = useState<ProtocolLogEntry[]>([]);
  const [blockedPeers, setBlockedPeers] = useState<string[]>([]);
  const [channelStatus, setChannelStatus] = useState<string>("AES-256-GCM E2EE (X25519 + Ed25519)");
  const [errorAlert, setErrorAlert] = useState<string | null>(null);

  const socketRef = useRef<WebSocket | null>(null);
  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;

  useEffect(() => {
    if (!wsPort || !currentUsername || !authToken) {
      setConnected(false);
      return;
    }

    let isDisposed = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

    const buildWsUrl = () => {
      const wsHost = typeof window !== "undefined" && window.location.hostname ? window.location.hostname : "127.0.0.1";
      let baseUrl = `ws://${wsHost}:${wsPort}`;

      // Tự động nhận diện Reverse Proxy (Port 80, 443 hoặc HTTPS Tunnel):
      if (typeof window !== "undefined") {
        const isReverseProxy = window.location.protocol === "https:" || window.location.port === "80" || window.location.port === "";
        if (isReverseProxy) {
          const wsProto = window.location.protocol === "https:" ? "wss:" : "ws:";
          baseUrl = `${wsProto}//${window.location.host}/peer-ws/${wsPort}`;
        }
      }
      return `${baseUrl}?token=${encodeURIComponent(authToken)}`;
    };

    const connectSocket = () => {
      if (isDisposed) return;
      const ws = new WebSocket(buildWsUrl());
      socketRef.current = ws;

      ws.onopen = () => {
        setConnected(true);
        setErrorAlert(null);
        if (currentUsername) {
          ws.send(JSON.stringify({ action: "USER_HEARTBEAT", username: currentUsername }));
        }
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        heartbeatTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN && currentUsername) {
            ws.send(JSON.stringify({ action: "USER_HEARTBEAT", username: currentUsername }));
          }
        }, 3000);
      };

      ws.onmessage = (event) => {
      try {
        const { event: evt, data } = JSON.parse(event.data);

        switch (evt) {
          case "INITIAL_STATE":
            setMe(data.me);
            setTcpPort(data.tcpPort);
            setPeers(data.peers || []);
            if (Array.isArray(data.knownPeers)) {
              setKnownPeers(data.knownPeers);
            } else {
              setKnownPeers((data.peers || []).map((p: PeerInfo) => ({ ...p, online: true })));
            }
            setChannelStatus(data.channelStatus);
            setBlockedPeers(Array.isArray(data.blockedPeers) ? data.blockedPeers : []);
            if (data.logs) {
              setLogs(filterAndMergeLogs([], data.logs));
            }
            break;

          case "PEER_LIST_UPDATE": {
            const onlineList: PeerInfo[] = data || [];
            setPeers(onlineList);
            setKnownPeers((prev) => {
              const onlineMap = new Map(onlineList.map((p) => [p.displayName, { ...p, online: true }]));
              const merged: PeerInfo[] = Array.from(onlineMap.values());
              for (const existing of prev) {
                if (!onlineMap.has(existing.displayName)) {
                  merged.push({ ...existing, online: false });
                }
              }
              return merged;
            });
            break;
          }

          case "KNOWN_PEERS_UPDATE":
            setKnownPeers(data || []);
            break;

          case "NEW_MESSAGE": {
            const msg: MessageRecord = data;
            const partner = msg.direction === "out" ? msg.receiver : msg.sender;
            setMessages((prev) => {
              const currentList = prev[partner] || [];
              if (currentList.some((m) => m.message_id === msg.message_id)) {
                return prev;
              }
              const nextList = [...currentList, msg];
              nextList.sort((a, b) => {
                const cA = a.lamport_clock ?? 0;
                const cB = b.lamport_clock ?? 0;
                if (cA !== cB) return cA - cB;
                if (a.sender !== b.sender) return a.sender.localeCompare(b.sender);
                return (a.seq ?? 0) - (b.seq ?? 0) || (a.timestamp ?? 0) - (b.timestamp ?? 0);
              });
              return { ...prev, [partner]: nextList };
            });
            break;
          }

          case "MESSAGE_STATUS_UPDATE": {
            const { message_id, status, relayed_by, route } = data;
            setMessages((prev) => {
              const updated: Record<string, MessageRecord[]> = {};
              for (const [k, list] of Object.entries(prev)) {
                updated[k] = list.map((m) =>
                  m.message_id === message_id
                    ? {
                        ...m,
                        status,
                        relayed_by: relayed_by !== undefined ? relayed_by : m.relayed_by,
                        route: route !== undefined ? route : m.route
                      }
                    : m
                );
              }
              return updated;
            });
            break;
          }

          case "FIREWALL_STATUS_UPDATE": {
            const { peer, blocked } = data || {};
            if (!peer) break;
            setBlockedPeers((prev) => {
              const next = new Set(prev);
              if (blocked) {
                next.add(peer);
              } else {
                next.delete(peer);
              }
              return Array.from(next);
            });
            break;
          }

          case "CHAT_HISTORY": {
            const { peer, messages: histMsgs } = data;
            const sorted = [...(histMsgs || [])].sort((a, b) => {
              const cA = a.lamport_clock ?? 0;
              const cB = b.lamport_clock ?? 0;
              if (cA !== cB) return cA - cB;
              if (a.sender !== b.sender) return a.sender.localeCompare(b.sender);
              return (a.seq ?? 0) - (b.seq ?? 0) || (a.timestamp ?? 0) - (b.timestamp ?? 0);
            });
            setMessages((prev) => ({
              ...prev,
              [peer]: sorted
            }));
            break;
          }

          case "CHAT_HISTORY_CLEARED": {
            const { peer } = data;
            setMessages((prev) => ({
              ...prev,
              [peer]: []
            }));
            break;
          }

          case "FILE_PROGRESS": {
            const prog: FileTransferProgress = data;
            setFileTransfers((prev) => ({
              ...prev,
              [prog.file_id]: prog
            }));
            break;
          }

          case "FILE_COMPLETED": {
            const { file_id } = data;
            setFileTransfers((prev) => {
              if (prev[file_id]) {
                return {
                  ...prev,
                  [file_id]: { ...prev[file_id], status: "completed", percent: 100 }
                };
              }
              return prev;
            });
            break;
          }

          case "PROTOCOL_LOG": {
            const entry: ProtocolLogEntry = data;
            setLogs((prev) => filterAndMergeLogs(prev, entry));
            break;
          }

          case "ERROR_ALERT":
            setErrorAlert(data);
            break;
        }
      } catch (e) {
        console.error("Failed to parse WebSocket message:", e);
      }
    };

      ws.onclose = (ev) => {
        setConnected(false);
        if (heartbeatTimer) {
          clearInterval(heartbeatTimer);
          heartbeatTimer = null;
        }
        if (ev.code === 4001) {
          onUnauthorizedRef.current?.();
          return;
        }
        if (!isDisposed) {
          reconnectTimer = setTimeout(connectSocket, 1500);
        }
      };

      ws.onerror = () => {
        setConnected(false);
      };
    };

    connectSocket();

    return () => {
      isDisposed = true;
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const ws = socketRef.current;
      if (ws) {
        if (currentUsername && ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ action: "USER_LOGOUT", username: currentUsername }));
          } catch {}
        }
        ws.close();
      }
    };
  }, [wsPort, currentUsername, authToken]);

  // Commands
  const sendChat = useCallback((receiver: string, body: string) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ action: "SEND_CHAT", receiver, body }));
    }
  }, []);

  const sendFile = useCallback((receiver: string, filePath: string) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ action: "SEND_FILE", receiver, filePath }));
    }
  }, []);

  const loadHistory = useCallback((peer: string, limit = 50, beforeTimestamp?: number) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ action: "GET_CHAT_HISTORY", peer, limit, beforeTimestamp }));
    }
  }, []);

  const deleteHistory = useCallback((peer: string) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ action: "DELETE_CHAT_HISTORY", peer }));
    }
  }, []);

  const toggleFirewallBlock = useCallback((peer: string, blocked: boolean) => {
    if (socketRef.current?.readyState === WebSocket.OPEN) {
      socketRef.current.send(JSON.stringify({ action: "SIMULATE_BLOCK", peer, blocked }));
    }
  }, []);

  return {
    connected,
    me,
    tcpPort,
    peers,
    knownPeers,
    blockedPeers,
    activePeer,
    setActivePeer,
    messages: activePeer ? messages[activePeer] || [] : [],
    fileTransfers,
    logs,
    channelStatus,
    errorAlert,
    clearAlert: () => setErrorAlert(null),
    sendChat,
    sendFile,
    loadHistory,
    deleteHistory,
    toggleFirewallBlock
  };
}

