// Puente - Servidor Ultraligero Bidireccional
// Cero dependencias externas - HTTP y WebSockets nativos de Node.js (RFC 6455)

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UPSTASH_KEY = 'beerpass:rooms:v1';

// Almacén en memoria de salas y archivos efímeros (con respaldo opcional en Upstash Redis)
const rooms = new Map();
// fileId -> { id, roomId, name, mime, size, totalChunks, chunks: Buffer[], buffer: Buffer|null, ready: boolean, createdAt }
const fileStore = new Map();

function getOrCreateRoom(roomId, roomName) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      id: roomId,
      name: roomName || (roomId === 'hoy' ? 'hoy' : `sala-${roomId.slice(0, 6)}`),
      pinned: false,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      items: []
    });
  }
  return rooms.get(roomId);
}

// Sala por defecto
getOrCreateRoom('hoy', 'hoy');

// ============================================================================
// Persistencia Ligera en Upstash Redis (REST API nativa, cero dependencias)
// ============================================================================
let saveTimer = null;

async function upstashCommand(args) {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return null;
  const res = await fetch(UPSTASH_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${UPSTASH_TOKEN}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify(args)
  });
  if (!res.ok) throw new Error(`Upstash HTTP ${res.status}`);
  return res.json();
}

async function loadRoomsFromUpstash() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  try {
    const data = await upstashCommand(['GET', UPSTASH_KEY]);
    if (data && data.result) {
      const parsed = JSON.parse(data.result);
      if (Array.isArray(parsed)) {
        for (const r of parsed) {
          if (r && r.id) {
            rooms.set(r.id, {
              id: r.id,
              name: r.name || r.id,
              pinned: Boolean(r.pinned),
              createdAt: r.createdAt || Date.now(),
              lastActivity: r.lastActivity || Date.now(),
              items: Array.isArray(r.items) ? r.items : []
            });
          }
        }
      }
    }
    getOrCreateRoom('hoy', 'hoy');
    console.log(`☁️  Upstash conectado: ${rooms.size} sala(s) restaurada(s)`);
  } catch (err) {
    console.error('Error cargando desde Upstash:', err.message);
  }
}

function scheduleSaveRooms() {
  if (!UPSTASH_URL || !UPSTASH_TOKEN) return;
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      const snapshot = Array.from(rooms.values());
      await upstashCommand(['SET', UPSTASH_KEY, JSON.stringify(snapshot)]);
    } catch (err) {
      console.error('Error guardando en Upstash:', err.message);
    }
  }, 300);
}

function deleteRoomFiles(room) {
  if (!room || !room.items) return;
  for (const item of room.items) {
    if (item.fileId && fileStore.has(item.fileId)) {
      fileStore.delete(item.fileId);
    }
  }
}

function serializeRoom(room) {
  return {
    id: room.id,
    name: room.name,
    pinned: room.pinned,
    createdAt: room.createdAt,
    lastActivity: room.lastActivity,
    itemsCount: room.items.length
  };
}

// Conexiones WebSocket agrupadas por roomId
const roomConnections = new Map();
const allConnections = new Set();

function getRoomPeerCount(roomId) {
  const set = roomConnections.get(roomId);
  return set ? set.size : 0;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json'
};

// Implementación RFC 6455 WebSocket Server con soporte de tramas fragmentadas y keepalive
class MiniWebSocket {
  constructor(socket) {
    this.socket = socket;
    this.roomId = null;
    this.deviceId = null;
    this.deviceType = 'desktop';
    this.fragmentChunks = [];
    this.fragmentOpcode = null;
    this.isAlive = true;
    allConnections.add(this);
    this.setupListeners();
  }

  setupListeners() {
    let buffer = Buffer.alloc(0);

    this.socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const firstByte = buffer[0];
        const secondByte = buffer[1];
        const fin = (firstByte & 0x80) !== 0;
        const opcode = firstByte & 0x0f;
        const isMasked = (secondByte & 0x80) !== 0;
        let payloadLen = secondByte & 0x7f;
        let offset = 2;

        if (payloadLen === 126) {
          if (buffer.length < 4) break;
          payloadLen = buffer.readUInt16BE(2);
          offset = 4;
        } else if (payloadLen === 127) {
          if (buffer.length < 10) break;
          payloadLen = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }

        const maskKeyLen = isMasked ? 4 : 0;
        if (buffer.length < offset + maskKeyLen + payloadLen) {
          break;
        }

        let maskKey = null;
        if (isMasked) {
          maskKey = buffer.subarray(offset, offset + 4);
          offset += 4;
        }

        let payload = buffer.subarray(offset, offset + payloadLen);
        if (isMasked && maskKey) {
          const unmasked = Buffer.alloc(payloadLen);
          for (let i = 0; i < payloadLen; i++) {
            unmasked[i] = payload[i] ^ maskKey[i % 4];
          }
          payload = unmasked;
        }

        buffer = buffer.subarray(offset + payloadLen);

        if (opcode === 0x8) {
          this.close();
          return;
        } else if (opcode === 0x9) {
          // Ping -> Pong
          this.sendRaw(0xa, payload);
        } else if (opcode === 0xa) {
          // Pong recibido
          this.isAlive = true;
        } else if (opcode === 0x1 || opcode === 0x2) {
          if (fin) {
            this.handlePayload(opcode, payload);
          } else {
            this.fragmentOpcode = opcode;
            this.fragmentChunks = [payload];
          }
        } else if (opcode === 0x0 && this.fragmentOpcode !== null) {
          this.fragmentChunks.push(payload);
          if (fin) {
            const fullPayload = Buffer.concat(this.fragmentChunks);
            const completeOpcode = this.fragmentOpcode;
            this.fragmentChunks = [];
            this.fragmentOpcode = null;
            this.handlePayload(completeOpcode, fullPayload);
          }
        }
      }
    });

    this.socket.on('close', () => this.cleanup());
    this.socket.on('error', () => this.cleanup());
  }

  handlePayload(opcode, payload) {
    if (opcode === 0x1) {
      try {
        const msg = JSON.parse(payload.toString('utf8'));
        this.onMessage(msg);
      } catch (e) {
        console.error('Error parseando JSON WebSocket:', e);
      }
    }
  }

  send(data) {
    const payload = Buffer.from(typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
    this.sendRaw(0x1, payload);
  }

  sendPing() {
    this.isAlive = false;
    this.sendRaw(0x9, Buffer.alloc(0));
  }

  sendRaw(opcode, payload) {
    if (this.socket.destroyed) return;
    const len = payload.length;
    let header;
    if (len <= 125) {
      header = Buffer.from([0x80 | opcode, len]);
    } else if (len <= 65535) {
      header = Buffer.alloc(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    try {
      this.socket.write(Buffer.concat([header, payload]));
    } catch (e) {
      this.cleanup();
    }
  }

  close() {
    try {
      this.sendRaw(0x8, Buffer.alloc(0));
      this.socket.end();
    } catch (e) {}
    this.cleanup();
  }

  leaveCurrentRoom() {
    if (this.roomId && roomConnections.has(this.roomId)) {
      const prevRoom = this.roomId;
      const set = roomConnections.get(prevRoom);
      set.delete(this);
      if (set.size === 0) {
        roomConnections.delete(prevRoom);
      } else {
        broadcastToRoom(prevRoom, {
          type: 'PEER_PRESENCE',
          peersCount: set.size,
          deviceLeft: this.deviceType
        }, this);
      }
    }
  }

  cleanup() {
    allConnections.delete(this);
    this.leaveCurrentRoom();
  }

  onMessage(msg) {
    switch (msg.type) {
      case 'JOIN_ROOM': {
        const { roomId, roomName, deviceType, deviceId } = msg;
        if (!roomId) return;

        if (this.roomId && this.roomId !== roomId) {
          this.leaveCurrentRoom();
        }

        this.roomId = roomId;
        this.deviceType = deviceType || 'desktop';
        this.deviceId = deviceId;

        if (!roomConnections.has(roomId)) {
          roomConnections.set(roomId, new Set());
        }
        roomConnections.get(roomId).add(this);

        const room = getOrCreateRoom(roomId, roomName);
        room.lastActivity = Date.now();
        scheduleSaveRooms();

        this.send({
          type: 'ROOM_STATE',
          room: serializeRoom(room),
          items: room.items,
          peersCount: roomConnections.get(roomId).size
        });

        broadcastToRoom(roomId, {
          type: 'PEER_PRESENCE',
          peersCount: roomConnections.get(roomId).size,
          deviceJoined: this.deviceType
        }, this);
        break;
      }

      case 'SEND_ITEM': {
        const { roomId, item } = msg;
        if (!roomId || !item) return;
        const room = getOrCreateRoom(roomId);
        room.lastActivity = Date.now();
        if (!room.items.some(i => i.id === item.id)) {
          room.items.unshift(item);
        }
        scheduleSaveRooms();

        broadcastToRoom(roomId, {
          type: 'ITEM_ADDED',
          item,
          room: serializeRoom(room),
          senderDeviceId: this.deviceId
        }, this);
        break;
      }

      case 'UPDATE_ITEM': {
        const { roomId, itemId, patch } = msg;
        const room = rooms.get(roomId);
        if (!room || !patch) return;
        const item = room.items.find(i => i.id === itemId);
        if (!item) return;
        Object.assign(item, patch);
        if (patch.fileName && item.fileId && fileStore.has(item.fileId)) {
          fileStore.get(item.fileId).name = patch.fileName;
        }
        room.lastActivity = Date.now();
        scheduleSaveRooms();

        broadcastToRoom(roomId, {
          type: 'ITEM_UPDATED',
          itemId,
          patch
        });
        break;
      }

      case 'BURN_ITEM': {
        const { roomId, itemId } = msg;
        const room = rooms.get(roomId);
        if (!room) return;
        const target = room.items.find(i => i.id === itemId);
        if (target && target.fileId) {
          fileStore.delete(target.fileId);
        }
        room.items = room.items.filter(i => i.id !== itemId);
        room.lastActivity = Date.now();
        scheduleSaveRooms();

        broadcastToRoom(roomId, {
          type: 'ITEM_BURNED',
          itemId,
          room: serializeRoom(room)
        });
        break;
      }

      case 'TOGGLE_PIN_ROOM': {
        const { roomId } = msg;
        const room = getOrCreateRoom(roomId);
        room.pinned = !room.pinned;
        scheduleSaveRooms();
        broadcastToRoom(roomId, {
          type: 'ROOM_PINNED_TOGGLED',
          roomId,
          pinned: room.pinned
        });
        sendRoomsListAll();
        break;
      }

      case 'BURN_ROOM': {
        const { roomId } = msg;
        const room = rooms.get(roomId);
        if (room) {
          deleteRoomFiles(room);
          if (roomId === 'hoy') {
            // 'hoy' siempre existe como sala por defecto; quemarla vacía su contenido en ambos lados
            room.items = [];
            room.pinned = false;
            room.lastActivity = Date.now();
          } else {
            rooms.delete(roomId);
          }
        }
        scheduleSaveRooms();
        broadcastToRoom(roomId, {
          type: 'ROOM_BURNED',
          roomId
        });
        sendRoomsListAll();
        break;
      }

      case 'RENAME_ROOM': {
        const { roomId, name } = msg;
        if (!name || !name.trim()) return;
        const room = getOrCreateRoom(roomId);
        room.name = name.trim();
        scheduleSaveRooms();
        broadcastToRoom(roomId, {
          type: 'ROOM_RENAMED',
          roomId,
          name: room.name
        });
        sendRoomsListAll();
        break;
      }

      case 'CHUNK_TRANSFER_PROGRESS': {
        const { roomId, transferId, fileName, fileSize, chunkIndex, totalChunks, percent, speed } = msg;
        broadcastToRoom(roomId, {
          type: 'TRANSFER_PROGRESS',
          transferId,
          fileName,
          fileSize,
          chunkIndex,
          totalChunks,
          percent,
          speed
        }, this);
        break;
      }

      case 'CHUNK_TRANSFER_CANCEL': {
        const { roomId, transferId, fileId } = msg;
        if (fileId) fileStore.delete(fileId);
        broadcastToRoom(roomId, {
          type: 'TRANSFER_CANCELLED',
          transferId
        }, this);
        break;
      }

      case 'GET_ROOMS_LIST': {
        this.send({
          type: 'ROOMS_LIST',
          rooms: getSortedRoomsList()
        });
        break;
      }
    }
  }
}

function getSortedRoomsList() {
  return Array.from(rooms.values())
    .sort((a, b) => {
      if (a.id === 'hoy') return -1;
      if (b.id === 'hoy') return 1;
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.lastActivity - a.lastActivity;
    })
    .map(serializeRoom);
}

function sendRoomsListAll() {
  const payload = { type: 'ROOMS_LIST', rooms: getSortedRoomsList() };
  for (const client of allConnections) {
    client.send(payload);
  }
}

function broadcastToRoom(roomId, data, senderSocket = null) {
  const clients = roomConnections.get(roomId);
  if (!clients) return;
  for (const client of clients) {
    if (client !== senderSocket) {
      client.send(data);
    }
  }
}

// Keepalive cada 25s para que proxies/cloud no cierren WebSockets inactivos
setInterval(() => {
  for (const ws of allConnections) {
    if (!ws.isAlive) {
      ws.close();
      continue;
    }
    ws.sendPing();
  }
}, 25000).unref();

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch (e) {
        reject(e);
      }
    });
    req.on('error', reject);
  });
}

function readBinaryBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Servidor HTTP
const server = http.createServer(async (req, res) => {
  const hostHeader = req.headers.host || `localhost:${PORT}`;
  const protocol = req.headers['x-forwarded-proto'] || 'http';
  const parsedUrl = new URL(req.url, `${protocol}://${hostHeader}`);
  const pathname = parsedUrl.pathname;

  // Healthcheck / info para despliegue
  if (pathname === '/api/health' || pathname === '/api/info') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      service: 'beerpass',
      currentTime: Date.now()
    }));
    return;
  }

  // Inicializar subida por trozos
  if (pathname === '/api/files/init' && req.method === 'POST') {
    try {
      const body = await readJsonBody(req);
      const fileId = 'f_' + crypto.randomBytes(8).toString('hex');
      const totalChunks = Math.max(1, parseInt(body.totalChunks, 10) || 1);
      fileStore.set(fileId, {
        id: fileId,
        roomId: body.roomId || 'hoy',
        name: body.name || 'archivo',
        mime: body.mime || 'application/octet-stream',
        size: parseInt(body.size, 10) || 0,
        totalChunks,
        chunks: new Array(totalChunks).fill(null),
        buffer: null,
        ready: false,
        createdAt: Date.now()
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, fileId }));
    } catch (e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Subir trozo binario de archivo
  const chunkMatch = pathname.match(/^\/api\/files\/([^/]+)\/chunk$/);
  if (chunkMatch && req.method === 'POST') {
    const fileId = chunkMatch[1];
    const entry = fileStore.get(fileId);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'File upload session not found' }));
      return;
    }
    try {
      const idx = parseInt(parsedUrl.searchParams.get('index'), 10);
      if (Number.isNaN(idx) || idx < 0 || idx >= entry.totalChunks) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid chunk index' }));
        return;
      }
      entry.chunks[idx] = await readBinaryBody(req);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, index: idx }));
    } catch (e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  // Completar ensamblado de archivo en memoria
  const completeMatch = pathname.match(/^\/api\/files\/([^/]+)\/complete$/);
  if (completeMatch && req.method === 'POST') {
    const fileId = completeMatch[1];
    const entry = fileStore.get(fileId);
    if (!entry) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'File session not found' }));
      return;
    }
    const missing = entry.chunks.findIndex(c => c === null);
    if (missing !== -1) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Missing chunk ${missing}` }));
      return;
    }
    entry.buffer = Buffer.concat(entry.chunks);
    entry.chunks = [];
    entry.ready = true;
    entry.size = entry.buffer.length;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      ok: true,
      fileId,
      url: `/api/files/${fileId}/${encodeURIComponent(entry.name)}`
    }));
    return;
  }

  // Descargar / visualizar archivo
  const fileGetMatch = pathname.match(/^\/api\/files\/([^/]+)(?:\/.*)?$/);
  if (fileGetMatch && req.method === 'GET') {
    const fileId = fileGetMatch[1];
    const entry = fileStore.get(fileId);
    if (!entry || !entry.ready || !entry.buffer) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Archivo no disponible o quemado');
      return;
    }

    const isInline = parsedUrl.searchParams.get('inline') === '1';
    const dispositionType = isInline ? 'inline' : 'attachment';
    const safeFileName = entry.name.replace(/["\r\n]/g, '_');

    res.writeHead(200, {
      'Content-Type': entry.mime || 'application/octet-stream',
      'Content-Length': entry.buffer.length,
      'Content-Disposition': `${dispositionType}; filename*=UTF-8''${encodeURIComponent(safeFileName)}`,
      'Cache-Control': 'no-store'
    });
    res.end(entry.buffer);
    return;
  }

  // Servir archivos estáticos de /public
  let safePath = path.normalize(pathname).replace(/^(\.\.[/\\])+/, '');
  if (safePath === '/' || safePath === '\\') safePath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, safePath);

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      const indexPath = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(indexPath, (readErr, content) => {
        if (readErr) {
          res.writeHead(404, { 'Content-Type': 'text/plain' });
          res.end('404 Not Found');
        } else {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
          res.end(content);
        }
      });
      return;
    }

    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': ext === '.html' || ext === '.js' || ext === '.css' ? 'no-cache' : 'public, max-age=3600'
    };

    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
});

// Handshake WebSocket (RFC 6455)
server.on('upgrade', (req, socket) => {
  const headers = req.headers;
  if (headers['upgrade'] && headers['upgrade'].toLowerCase() === 'websocket') {
    const key = headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }

    const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
    const acceptValue = crypto
      .createHash('sha1')
      .update(key + GUID)
      .digest('base64');

    const responseHeaders = [
      'HTTP/1.1 101 Switching Protocols',
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Accept: ${acceptValue}`
    ];

    socket.write(responseHeaders.join('\r\n') + '\r\n\r\n');
    new MiniWebSocket(socket);
  } else {
    socket.destroy();
  }
});

loadRoomsFromUpstash().finally(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('==================================================');
    console.log('🍺 BEERPASS — Enlace Directo iPhone <-> Escritorio');
    console.log(`⚡ Escuchando en puerto: ${PORT}`);
    console.log(`💻 Local: http://localhost:${PORT}`);
    console.log('==================================================');
  });
});
