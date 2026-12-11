const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const XLSX = require('xlsx');

const app = express();
app.use(express.json());
app.use(express.static('public'));

const EMPLOYEES_FILE = process.env.EMPLOYEES_FILE || path.join(__dirname, 'data', 'employees.xlsx');
const STATE_FILE = process.env.STATE_FILE || path.join(__dirname, 'data', 'state.json');

// ---------- employee list (Excel) ----------
// First sheet, header row: Name | Email | Type (office/remote) | Project (remote only) | Admin (yes/blank)
function loadEmployees() {
  let wb;
  try { wb = XLSX.readFile(EMPLOYEES_FILE); }
  catch (e) { throw new Error(`Cannot read employee Excel file at ${EMPLOYEES_FILE}: ${e.message}`); }
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { defval: '' });
  const list = [];
  const seen = new Set();
  rows.forEach((raw, i) => {
    const r = {};
    for (const k in raw) r[k.trim().toLowerCase()] = String(raw[k]).trim();
    const where = `employees.xlsx data row ${i + 1}`;
    const email = (r.email || '').toLowerCase();
    const type = (r.type || '').toLowerCase();
    if (!r.name || !email) throw new Error(`${where}: Name and Email are required`);
    if (type !== 'office' && type !== 'remote') throw new Error(`${where}: Type must be "office" or "remote"`);
    if (type === 'remote' && !r.project) throw new Error(`${where}: Project is required for remote people`);
    if (seen.has(email)) throw new Error(`${where}: duplicate email ${email}`);
    seen.add(email);
    list.push({
      name: r.name,
      email,
      group: type,
      project: type === 'remote' ? r.project : '',
      // shuffle pool: all office people together, remote people only with their own project
      pool: type === 'office' ? 'office' : 'remote:' + r.project.toLowerCase(),
      isAdmin: /^(y|yes|true|1|admin)$/i.test(r.admin || ''),
    });
  });
  if (!list.length) throw new Error('employees.xlsx has no rows');
  return list;
}
const EMPLOYEES = loadEmployees();

// ---------- game state (single game, no rooms) ----------
const game = { status: 'lobby', participants: new Map() }; // token -> participant

// Saved to a JSON file so a server restart does not lose the shuffle
function save() {
  try {
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const data = {
      status: game.status,
      participants: [...game.participants.values()].map(p => ({ ...p, target: p.target ? p.target.token : null })),
    };
    fs.writeFileSync(STATE_FILE, JSON.stringify(data));
  } catch (e) { console.error('Could not save state:', e.message); }
}
function load() {
  let d;
  try { d = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (e) { return; } // first run
  game.status = d.status;
  for (const p of d.participants) game.participants.set(p.token, { ...p, target: null });
  for (const p of d.participants) if (p.target) game.participants.get(p.token).target = game.participants.get(p.target);
}
load();

// ---------- helpers ----------
function findEmployee(email) {
  const e = String(email || '').trim().toLowerCase();
  return EMPLOYEES.find(p => p.email === e) || null;
}

// Wishlist: any number of items, each a trimmed non-empty string (max 200 chars each)
function cleanWishlist(input) {
  if (!Array.isArray(input)) return [];
  return input
    .map(item => String(item == null ? '' : item).trim().slice(0, 200))
    .filter(item => item.length > 0);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// Avatars: any image files inside public/avatars (any file names).
// Each new participant gets a random avatar that nobody else has yet (repeats only if people > images).
const AVATAR_DIR = path.join(__dirname, 'public', 'avatars');
function pickAvatar() {
  let files = [];
  try { files = fs.readdirSync(AVATAR_DIR).filter(f => /\.(png|jpe?g|webp|gif|svg)$/i.test(f)); } catch (e) { /* no folder */ }
  if (!files.length) return null;
  const used = new Set([...game.participants.values()].map(p => p.avatar));
  const free = files.filter(f => !used.has(f));
  const pool = free.length ? free : files;
  return pool[crypto.randomInt(pool.length)];
}

function addParticipant(emp, wishlist) {
  const token = crypto.randomBytes(16).toString('hex');
  const id = crypto.randomBytes(4).toString('hex');
  game.participants.set(token, { ...emp, id, token, wishlist, avatar: pickAvatar(), target: null, revealed: false });
  return token;
}

function poolLabel(p) {
  return p.group === 'office' ? 'Office' : `Remote project "${p.project}"`;
}

// One shuffled cycle per pool (office = one pool, each remote project = its own pool):
// nobody gets themselves, and every person is picked by exactly one other person.
function assign() {
  const pools = {};
  for (const p of game.participants.values()) (pools[p.pool] = pools[p.pool] || []).push(p);
  for (const key in pools) {
    const list = shuffle(pools[key]);
    list.forEach((p, i) => { p.target = list[(i + 1) % list.length]; });
  }
}

// ---------- routes ----------
// Login with email only (email must be in the Excel list).
// Before start: new people are added to the game. After start: only people who already joined can log in again.
// Body: { email, wishlist: [string, ...] }  (wishlist optional; an empty list keeps the existing one)
app.post('/api/login', (req, res) => {
  const emp = findEmployee(req.body.email);
  if (!emp) return res.status(403).json({ error: 'This email is not on the invite list' });
  const wishlist = cleanWishlist(req.body.wishlist);
  const existing = [...game.participants.values()].find(p => p.email === emp.email);
  if (existing) {
    if (wishlist.length) { existing.wishlist = wishlist; save(); }
    return res.json({ token: existing.token });
  }
  if (game.status !== 'lobby') return res.status(400).json({ error: 'Game already started. You were not part of this round.' });
  const token = addParticipant(emp, wishlist);
  save();
  res.json({ token });
});

// Poll state (everyone only ever sees their own info)
app.get('/api/state', (req, res) => {
  const me = game.participants.get(req.query.token);
  if (!me) return res.status(401).json({ error: 'Invalid session' });
  const all = [...game.participants.values()];

  // People saved before avatars existed get one now
  let filled = false;
  for (const p of all) if (!p.avatar) { p.avatar = pickAvatar(); if (p.avatar) filled = true; }
  if (filled) save();

  const out = {
    status: game.status,
    me: { name: me.name, group: me.group, isAdmin: me.isAdmin, revealed: me.revealed },
    participants: all.map(p => ({ name: p.name, group: p.group, project: p.project, avatar: p.avatar || null })),
  };
  // Admin sees who has opened their Secret Santa (NOT who got whom)
  if (me.isAdmin && game.status === 'started') {
    out.progress = all.map(p => ({ id: p.id, name: p.name, group: p.group, revealed: p.revealed }));
  }
  res.json(out);
});

// Admin starts the game: everyone who has logged in is shuffled right now
app.post('/api/start', (req, res) => {
  const me = game.participants.get(req.body.token);
  if (!me || !me.isAdmin) return res.status(403).json({ error: 'Only admin can start' });
  if (game.status !== 'lobby') return res.status(400).json({ error: 'Already started' });

  const all = [...game.participants.values()];
  if (all.length < 2) return res.status(400).json({ error: 'Need at least 2 participants' });
  const pools = {};
  for (const p of all) (pools[p.pool] = pools[p.pool] || []).push(p);
  for (const key in pools) {
    if (pools[key].length === 1) {
      return res.status(400).json({ error: `Only 1 person joined in ${poolLabel(pools[key][0])}. Each group needs at least 2 people.` });
    }
  }

  assign();
  game.status = 'started';
  save();
  res.json({ ok: true });
});

// One-time reveal: name is returned only once, until admin resets it
// The assigned person's wishlist is returned together with the name
app.post('/api/reveal', (req, res) => {
  const me = game.participants.get(req.body.token);
  if (!me) return res.status(401).json({ error: 'Invalid session' });
  if (game.status !== 'started') return res.status(400).json({ error: 'Game not started' });
  if (me.revealed) return res.json({ already: true });

  me.revealed = true; // set BEFORE responding -> can never be fetched again
  save();
  const decoys = [...game.participants.values()]
    .filter(p => p.pool === me.pool && p !== me && p !== me.target)
    .map(p => p.name);
  res.json({ name: me.target.name, group: me.group, decoys, wishlist: me.target.wishlist });
});

// Admin recovery: lets one participant open their gift again (admin never sees the name)
app.post('/api/reset', (req, res) => {
  const me = game.participants.get(req.body.token);
  if (!me || !me.isAdmin) return res.status(403).json({ error: 'Only admin can reset' });
  if (game.status !== 'started') return res.status(400).json({ error: 'Game not started' });
  const person = [...game.participants.values()].find(p => p.id === req.body.id);
  if (!person) return res.status(404).json({ error: 'Participant not found' });
  person.revealed = false;
  save();
  res.json({ ok: true });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🎅 Secret Santa running on http://localhost:${PORT}`));