const WS_OPEN = 1;
const MAX_BUFFERED_BYTES = 1024 * 1024;

/**
 * 每个房间一个有上限的队列，按大屏能承受的速率批量下发。
 * 队列满时丢最旧的；没有大屏在线时不下发，过期的弹幕直接丢弃，避免大屏重连后刷出一堆旧消息。
 */
export class DanmakuHub {
  constructor({ queueMax, maxAgeMs, flushIntervalMs, ratePerSec, now = Date.now }) {
    this.queueMax = queueMax;
    this.maxAgeMs = maxAgeMs;
    this.perFlush = (ratePerSec * flushIntervalMs) / 1000;
    this.now = now;
    this.rooms = new Map();
    this.stats = { accepted: 0, delivered: 0, droppedOverflow: 0, droppedExpired: 0 };
  }

  #room(name) {
    let room = this.rooms.get(name);
    if (!room) {
      room = { queue: [], screens: new Set(), budget: 0 };
      this.rooms.set(name, room);
    }
    return room;
  }

  enqueue(roomName, item) {
    const room = this.#room(roomName);
    room.queue.push(item);
    this.stats.accepted += 1;
    if (room.queue.length > this.queueMax) {
      room.queue.shift();
      this.stats.droppedOverflow += 1;
    }
  }

  addScreen(roomName, socket) {
    this.#room(roomName).screens.add(socket);
  }

  removeScreen(roomName, socket) {
    const room = this.rooms.get(roomName);
    if (room) room.screens.delete(socket);
  }

  flush() {
    const now = this.now();
    for (const [name, room] of this.rooms) {
      while (room.queue.length > 0 && now - room.queue[0].ts > this.maxAgeMs) {
        room.queue.shift();
        this.stats.droppedExpired += 1;
      }

      if (room.screens.size === 0) {
        room.budget = 0;
        if (room.queue.length === 0) this.rooms.delete(name);
        continue;
      }

      // 预算保留小数部分，这样 ratePerSec 与 flushInterval 不整除时长期速率仍然准确。
      room.budget = Math.min(room.budget + this.perFlush, this.perFlush + 1);
      const count = Math.min(Math.floor(room.budget), room.queue.length);
      if (count === 0) continue;
      room.budget -= count;

      const items = room.queue.splice(0, count);
      this.stats.delivered += items.length;
      this.#broadcast(room, JSON.stringify({ type: 'danmaku', items }));
    }
  }

  heartbeat() {
    const payload = JSON.stringify({ type: 'hb', ts: this.now() });
    for (const room of this.rooms.values()) {
      this.#broadcast(room, payload);
    }
  }

  #broadcast(room, payload) {
    for (const socket of room.screens) {
      if (socket.readyState !== WS_OPEN) continue;
      if (socket.bufferedAmount > MAX_BUFFERED_BYTES) continue;
      socket.send(payload);
    }
  }

  snapshot() {
    const rooms = {};
    for (const [name, room] of this.rooms) {
      rooms[name] = { queued: room.queue.length, screens: room.screens.size };
    }
    return { ...this.stats, rooms };
  }
}
