const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'users.json');
const HTML_FILE = path.join(__dirname, 'FUTJEDREZ.html');
const sessions = new Map();
const rooms = new Map();
const matchmakingQueue = [];

function loadUsers() {
  try {
    return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
  } catch {
    return {};
  }
}

let users = loadUsers();

function saveUsers() {
  fs.writeFileSync(DATA_FILE, JSON.stringify(users, null, 2));
}

function randomToken() {
  return crypto.randomBytes(32).toString('hex');
}

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return { salt, hash };
}

function verifyPassword(password, user) {
  if (!user || !user.salt || !user.hash) return false;
  const hash = crypto.scryptSync(password, user.salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(hash, 'hex'), Buffer.from(user.hash, 'hex'));
}

function json(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > 64 * 1024) {
        reject(new Error('Solicitud demasiado grande'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        reject(new Error('JSON inválido'));
      }
    });
  });
}

function getUserFromRequest(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  const username = sessions.get(token);
  return username ? users[username] : null;
}

function getSessionToken(req) {
  const auth = req.headers.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : '';
}

function getRoomPlayer(room, token) {
  if (room.players.w?.token === token) return { player: room.players.w, side: 'w' };
  if (room.players.b?.token === token) return { player: room.players.b, side: 'b' };
  return null;
}

function createRoomCode() {
  let code;
  do {
    code = crypto.randomBytes(3).toString('hex').toUpperCase();
  } while (rooms.has(code));
  return code;
}

function roomResponse(room, side) {
  return {
    code: room.code,
    side,
    status: room.status,
    version: room.version,
    state: room.state,
    opponent: room.players[side === 'w' ? 'b' : 'w']?.username || null
  };
}

function createOnlineRoom(white, black, isPublic) {
  const code = createRoomCode();
  const room = {
    code,
    status: black ? 'playing' : 'waiting',
    isPublic,
    players: { w: white, b: black || null },
    state: null,
    version: 0,
    createdAt: Date.now()
  };
  rooms.set(code, room);
  return room;
}

function pruneOnlineState() {
  const now = Date.now();
  for (let i = matchmakingQueue.length - 1; i >= 0; i--) {
    if (now - matchmakingQueue[i].joinedAt > 10 * 60 * 1000) matchmakingQueue.splice(i, 1);
  }
  for (const [code, room] of rooms) {
    const age = now - (room.finishedAt || room.createdAt);
    if ((room.status === 'waiting' && age > 30 * 60 * 1000) ||
        (room.status === 'finished' && age > 60 * 60 * 1000)) rooms.delete(code);
  }
}

function validGameState(state) {
  return state && Array.isArray(state.pieces) && state.pieces.length <= 22 &&
    state.pieces.every(piece =>
      piece && ['w', 'b'].includes(piece.side) &&
      ['K', 'Q', 'R', 'B', 'N'].includes(piece.type) &&
      Number.isInteger(piece.pos) && piece.pos >= 0 && piece.pos < 81 &&
      typeof piece.id === 'string'
    ) &&
    ['w', 'b'].includes(state.turn) &&
    state.score && Number.isInteger(state.score.w) && Number.isInteger(state.score.b) &&
    ['play', 'golden', 'end'].includes(state.phase) &&
    Number.isInteger(state.half) && state.half >= 1 && state.half <= 2;
}

function normalizeUsername(value) {
  return String(value || '').trim().toLowerCase();
}

function calculateNextElo(current, opponent, result) {
  const actual = result === 'win' ? 1 : result === 'draw' ? 0.5 : 0;
  const expected = 1 / (1 + Math.pow(10, (opponent - current) / 400));
  return Math.max(100, Math.round(current + 32 * (actual - expected)));
}

async function handleApi(req, res, url) {
  pruneOnlineState();
  if (req.method === 'POST' && url.pathname === '/api/matchmaking') {
    const user = getUserFromRequest(req);
    if (!user) return json(res, 401, { error: 'Inicia sesión para buscar rival.' });
    const token = getSessionToken(req);
    const activeRoom = [...rooms.values()].find(room =>
      room.status === 'playing' && (room.players.w?.token === token || room.players.b?.token === token)
    );
    if (activeRoom) return json(res, 409, { error: 'Ya estás jugando en una sala.' });
    const existing = matchmakingQueue.find(entry => entry.username === user.username);
    if (existing) return json(res, 200, { waiting: true });

    while (matchmakingQueue.length) {
      const opponent = matchmakingQueue.shift();
      if (opponent.username === user.username) continue;
      const room = createOnlineRoom(
        { username: opponent.username, token: opponent.token },
        { username: user.username, token },
        true
      );
      opponent.roomCode = room.code;
      return json(res, 200, roomResponse(room, 'b'));
    }

    matchmakingQueue.push({ username: user.username, token, roomCode: null, joinedAt: Date.now() });
    return json(res, 200, { waiting: true });
  }

  if (req.method === 'GET' && url.pathname === '/api/matchmaking') {
    const user = getUserFromRequest(req);
    if (!user) return json(res, 401, { error: 'Inicia sesión para buscar rival.' });
    const token = getSessionToken(req);
    const entry = matchmakingQueue.find(item => item.token === token);
    if (entry?.roomCode) {
      const room = rooms.get(entry.roomCode);
      if (room) return json(res, 200, roomResponse(room, 'w'));
    }
    const room = [...rooms.values()].find(item =>
      item.isPublic && item.status === 'playing' &&
      (item.players.w?.token === token || item.players.b?.token === token)
    );
    if (room) {
      const found = getRoomPlayer(room, token);
      return json(res, 200, roomResponse(room, found.side));
    }
    return json(res, 200, { waiting: Boolean(entry) });
  }

  if (req.method === 'DELETE' && url.pathname === '/api/matchmaking') {
    const token = getSessionToken(req);
    const index = matchmakingQueue.findIndex(entry => entry.token === token);
    if (index >= 0) matchmakingQueue.splice(index, 1);
    return json(res, 200, { cancelled: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/rooms') {
    const user = getUserFromRequest(req);
    if (!user) return json(res, 401, { error: 'Inicia sesión para crear una sala.' });
    const token = getSessionToken(req);
    const room = createOnlineRoom({ username: user.username, token }, null, false);
    return json(res, 201, roomResponse(room, 'w'));
  }

  const joinMatch = url.pathname.match(/^\/api\/rooms\/([A-F0-9]{6})\/join$/);
  if (req.method === 'POST' && joinMatch) {
    const user = getUserFromRequest(req);
    if (!user) return json(res, 401, { error: 'Inicia sesión para unirte a una sala.' });
    const room = rooms.get(joinMatch[1]);
    if (!room || room.isPublic || room.status !== 'waiting') {
      return json(res, 404, { error: 'La sala no existe o ya comenzó.' });
    }
    if (room.players.w.username === user.username) {
      return json(res, 400, { error: 'No puedes unirte a tu propia sala.' });
    }
    room.players.b = { username: user.username, token: getSessionToken(req) };
    room.status = 'playing';
    return json(res, 200, roomResponse(room, 'b'));
  }

  const roomMatch = url.pathname.match(/^\/api\/rooms\/([A-F0-9]{6})$/);
  if (req.method === 'GET' && roomMatch) {
    const room = rooms.get(roomMatch[1]);
    const found = room && getRoomPlayer(room, getSessionToken(req));
    if (!found) return json(res, 404, { error: 'Sala no encontrada.' });
    found.player.lastSeen = Date.now();
    return json(res, 200, roomResponse(room, found.side));
  }

  const stateMatch = url.pathname.match(/^\/api\/rooms\/([A-F0-9]{6})\/state$/);
  if (stateMatch && req.method === 'GET') {
    const room = rooms.get(stateMatch[1]);
    const found = room && getRoomPlayer(room, getSessionToken(req));
    if (!found) return json(res, 404, { error: 'Sala no encontrada.' });
    found.player.lastSeen = Date.now();
    const after = Number(url.searchParams.get('after') || 0);
    return json(res, 200, {
      code: room.code,
      side: found.side,
      status: room.status,
      version: room.version,
      state: room.version > after ? room.state : null,
      opponent: room.players[found.side === 'w' ? 'b' : 'w']?.username || null
    });
  }

  if (stateMatch && req.method === 'POST') {
    const room = rooms.get(stateMatch[1]);
    const found = room && getRoomPlayer(room, getSessionToken(req));
    if (!found) return json(res, 404, { error: 'Sala no encontrada.' });
    if (room.status !== 'playing') return json(res, 409, { error: 'La partida aún no está lista.' });
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { error: error.message }); }
    if (!validGameState(body.state)) return json(res, 400, { error: 'Estado de partida inválido.' });
    if (Number(body.version) !== room.version) {
      return json(res, 409, { error: 'La partida se actualizó en otro dispositivo.', version: room.version, state: room.state });
    }
    if (room.state && room.state.turn !== found.side && body.state.phase !== 'end') {
      return json(res, 403, { error: 'Es el turno del rival.' });
    }
    if (!room.state && found.side !== 'w') {
      return json(res, 403, { error: 'El anfitrión debe iniciar la partida.' });
    }
    room.state = body.state;
    room.version++;
    if (body.state.phase === 'end') {
      room.status = 'finished';
      room.finishedAt = Date.now();
    }
    found.player.lastSeen = Date.now();
    return json(res, 200, { version: room.version });
  }

  const leaveMatch = url.pathname.match(/^\/api\/rooms\/([A-F0-9]{6})\/leave$/);
  if (req.method === 'POST' && leaveMatch) {
    const room = rooms.get(leaveMatch[1]);
    const found = room && getRoomPlayer(room, getSessionToken(req));
    if (!found) return json(res, 404, { error: 'Sala no encontrada.' });
    room.status = 'finished';
    room.finishedAt = Date.now();
    return json(res, 200, { left: true });
  }

  if (req.method === 'POST' && url.pathname === '/api/register') {
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { error: error.message }); }
    const username = normalizeUsername(body.username);
    const password = String(body.password || '');
    if (!/^[a-z0-9_-]{3,20}$/.test(username)) {
      return json(res, 400, { error: 'El usuario debe tener 3-20 caracteres: letras, números, guion o guion bajo.' });
    }
    if (password.length < 6) return json(res, 400, { error: 'La contraseña debe tener al menos 6 caracteres.' });
    if (users[username]) return json(res, 409, { error: 'Ese usuario ya existe.' });
    const passwordData = hashPassword(password);
    users[username] = { username, ...passwordData, elo: 1200, wins: 0, draws: 0, losses: 0, createdAt: new Date().toISOString() };
    saveUsers();
    const token = randomToken();
    sessions.set(token, username);
    return json(res, 201, { token, user: publicUser(users[username]) });
  }

  if (req.method === 'POST' && url.pathname === '/api/login') {
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { error: error.message }); }
    const username = normalizeUsername(body.username);
    const user = users[username];
    if (!verifyPassword(String(body.password || ''), user)) {
      return json(res, 401, { error: 'Usuario o contraseña incorrectos.' });
    }
    const token = randomToken();
    sessions.set(token, username);
    return json(res, 200, { token, user: publicUser(user) });
  }

  if (req.method === 'GET' && url.pathname === '/api/me') {
    const user = getUserFromRequest(req);
    return user ? json(res, 200, { user: publicUser(user) }) : json(res, 401, { error: 'No autorizado.' });
  }

  if (req.method === 'POST' && url.pathname === '/api/report-match') {
    let body;
    try { body = await readJson(req); } catch (error) { return json(res, 400, { error: error.message }); }
    const user = getUserFromRequest(req);
    if (!user) return json(res, 401, { error: 'Debes iniciar sesión para actualizar tu ELO.' });
    const result = ['win', 'draw', 'loss'].includes(body.result) ? body.result : null;
    if (!result) return json(res, 400, { error: 'Resultado inválido.' });
    if (body.result !== 'win' && body.result !== 'draw' && body.result !== 'loss') {
      return json(res, 400, { error: 'Resultado inválido.' });
    }
    const opponent = Math.max(100, Math.min(3000, Number(body.opponent) || 1200));
    const eloBefore = user.elo;
    const eloAfter = calculateNextElo(eloBefore, opponent, result);
    user.elo = eloAfter;
    if (result === 'win') user.wins++;
    if (result === 'draw') user.draws++;
    if (result === 'loss') user.losses++;
    saveUsers();
    return json(res, 200, { eloBefore, eloAfter, change: eloAfter - eloBefore, user: publicUser(user) });
  }

  if (req.method === 'GET' && url.pathname === '/api/leaderboard') {
    const leaderboard = Object.values(users)
      .map(publicUser)
      .sort((a, b) => b.elo - a.elo || b.wins - a.wins)
      .slice(0, 20);
    return json(res, 200, { leaderboard });
  }

  return json(res, 404, { error: 'Ruta no encontrada.' });
}

function publicUser(user) {
  return {
    username: user.username,
    elo: user.elo,
    wins: user.wins,
    draws: user.draws,
    losses: user.losses,
    createdAt: user.createdAt
  };
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  if (url.pathname.startsWith('/api/')) {
    try {
      await handleApi(req, res, url);
    } catch (error) {
      json(res, 500, { error: 'Error interno del servidor.' });
    }
    return;
  }

  const pathname = url.pathname === '/' ? '/FUTJEDREZ.html' : url.pathname;
  const filePath = path.resolve(__dirname, '.' + pathname);
  if (!filePath.startsWith(__dirname + path.sep)) {
    json(res, 403, { error: 'Acceso denegado.' });
    return;
  }
  fs.readFile(filePath, (error, content) => {
    if (error) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Archivo no encontrado');
      return;
    }
    const type = filePath.endsWith('.html') ? 'text/html; charset=utf-8'
      : filePath.endsWith('.js') ? 'text/javascript; charset=utf-8'
      : filePath.endsWith('.css') ? 'text/css; charset=utf-8'
      : 'application/octet-stream';
    res.writeHead(200, { 'Content-Type': type });
    res.end(content);
  });
});

server.listen(PORT, HOST, () => {
  console.log(`FUTJEDREZ disponible en http://localhost:${PORT}`);
});
