import { getStore } from '@netlify/blobs';
import { createHash } from 'node:crypto';
import {
  Connection,
  Keypair,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from '@solana/web3.js';

type Cell = { ship?: boolean; hit?: boolean; miss?: boolean; shield?: number };
type Ship = { name: string; cells: string[]; sunk?: boolean; bonus?: boolean };
type Action = { target: string; coord: string; ability: string; round: number };
type Player = {
  id: string;
  name: string;
  wallet?: string | null;
  ready: boolean;
  lastSeen: number;
  eliminated: boolean;
  score: number;
  energy: number;
  ships: Ship[];
  cells: Record<string, Cell>;
  action: Action | null;
  placed: boolean;
  shots: Record<string, string[]>;
  intel: string[];
  rematch: boolean;
  elimBonus?: boolean;
};
type Game = {
  room: string;
  phase: string;
  host: string;
  players: Player[];
  round: number;
  deadline: number;
  magics: Record<string, string[]>;
  consumed: Record<string, string[]>;
  log: string[];
  eventDeck: string[];
  eventIndex: number;
  fogRound: number;
  winner: string | null;
  winnerId?: string | null;
  endedAt?: number;
  claimedTx?: string | null;
  created: number;
};

const store = getStore({ name: 'rift-wars-rooms', consistency: 'strong' });
const COLS = 'ABCDEFGH';
const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
};
const RPC_URL = process.env.SOLANA_RPC_URL || 'https://api.devnet.solana.com';
const CLUSTER = RPC_URL.includes('mainnet') ? 'mainnet-beta' : 'devnet';

const allCells = () => Array.from({ length: 64 }, (_, i) => COLS[i % 8] + (Math.floor(i / 8) + 1));
const rand = (n: number) => Math.floor(Math.random() * n);
const shuffle = <T,>(a: T[]) => {
  const x = [...a];
  for (let i = x.length - 1; i > 0; i--) {
    const j = rand(i + 1);
    [x[i], x[j]] = [x[j], x[i]];
  }
  return x;
};
const roomCode = () =>
  Array.from({ length: 6 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[rand(32)]).join('');
const id = () => crypto.randomUUID();
const reply = (data: any, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...CORS },
  });
const fail = (message: string, status = 400) => reply({ error: message }, status);
const getPlayer = (g: Game, pid: string) => g.players.find(p => p.id === pid);
const alive = (g: Game) => g.players.filter(p => !p.eliminated);
const log = (g: Game, s: string) => {
  g.log.push(s);
  g.log = g.log.slice(-50);
};
const validCoord = (c: string) => allCells().includes(c);

function safeWallet(w: unknown): string | null {
  if (typeof w !== 'string' || !w.trim()) return null;
  try {
    return new PublicKey(w.trim()).toBase58();
  } catch {
    return null;
  }
}

const disc = (prefix: string, name: string) =>
  createHash('sha256').update(`${prefix}:${name}`).digest().subarray(0, 8);

function solanaConfig() {
  const pid = process.env.SOLANA_PROGRAM_ID?.trim();
  if (!pid) return null;
  return {
    connection: new Connection(RPC_URL, 'confirmed'),
    programId: new PublicKey(pid),
  };
}

function getAuthority(): Keypair {
  const raw = process.env.SOLANA_AUTHORITY_SECRET?.trim();
  if (!raw) throw new Error('Server SOLANA_AUTHORITY_SECRET is not configured yet.');
  const arr = JSON.parse(raw);
  return Keypair.fromSecretKey(Uint8Array.from(arr));
}

function decodeProfile(data: Buffer) {
  const wallet = new PublicKey(data.subarray(8, 40)).toBase58();
  const nameLen = data.readUInt32LE(40);
  const name = data.subarray(44, 44 + nameLen).toString('utf8');
  let o = 44 + nameLen;
  const wins = data.readUInt32LE(o); o += 4;
  const matchesPlayed = data.readUInt32LE(o); o += 4;
  const totalScore = Number(data.readBigUInt64LE(o)); o += 8;
  const winStreak = data.readUInt16LE(o); o += 2;
  const bestStreak = data.readUInt16LE(o);
  return { wallet, name, wins, matchesPlayed, totalScore, winStreak, bestStreak };
}

const emptyPlayer = (pid: string, name: string, wallet: string | null = null): Player => ({
  id: pid,
  name: name.trim().slice(0, 20) || 'Commander',
  wallet,
  ready: false,
  lastSeen: Date.now(),
  eliminated: false,
  score: 0,
  energy: 0,
  ships: [],
  cells: {},
  action: null,
  placed: false,
  shots: {},
  intel: [],
  rematch: false,
});

async function load(room: string) {
  return store.getWithMetadata<Game>(room, { type: 'json' });
}

async function mutate(room: string, fn: (g: Game) => any) {
  for (let n = 0; n < 10; n++) {
    const got = await load(room);
    if (!got) return { error: 'Room not found.' };
    const g = got.data;
    const out = fn(g);
    if (out?.error) return out;
    try {
      const saved = await store.setJSON(room, g, { onlyIfMatch: got.etag });
      if (saved.modified) return { game: g, result: out };
    } catch {
      /* retry optimistic write conflict */
    }
  }
  return { error: 'The realm is busy. Please try again.' };
}

function publicState(g: Game, pid: string) {
  const me = getPlayer(g, pid);
  return {
    state: {
      phase: g.phase,
      room: g.room,
      host: g.host,
      round: g.round,
      deadline: g.deadline,
      winner: g.winner,
      winnerId: g.winnerId || null,
      claimedTx: g.claimedTx || null,
      cluster: CLUSTER,
      log: g.log,
      players: g.players.map(p => ({
        id: p.id,
        name: p.name,
        wallet: p.wallet || null,
        ready: p.ready,
        eliminated: p.eliminated,
        score: p.score,
        shipsDestroyed: p.ships.filter(s => s.sunk).length,
        action: p.action ? true : null,
        placed: p.placed,
      })),
      publicGrids: Object.fromEntries(
        g.players
          .filter(p => p.id !== pid)
          .map(p => [
            p.id,
            Object.fromEntries(
              Object.entries(p.cells).map(([c, v]) => [c, { hit: !!v.hit, miss: !!v.miss }])
            ),
          ])
      ),
      private: me ? { cells: me.cells, ships: me.ships, energy: me.energy, intel: me.intel } : null,
    },
  };
}

function checkDisconnects(g: Game) {
  const now = Date.now();
  for (const p of g.players) {
    if (!p.eliminated && now - p.lastSeen > 60000) {
      p.eliminated = true;
      p.energy = 0;
      log(g, `${p.name} failed to reconnect and was eliminated.`);
    }
  }
  if (
    !getPlayer(g, g.host) ||
    getPlayer(g, g.host)!.eliminated ||
    now - getPlayer(g, g.host)!.lastSeen > 60000
  ) {
    const next = g.players
      .filter(p => !p.eliminated && now - p.lastSeen <= 60000)
      .sort((a, b) => b.lastSeen - a.lastSeen)[0];
    if (next) {
      g.host = next.id;
      log(g, `${next.name} has taken command as host.`);
    }
  }
  settleAfterElimination(g);
}

function fleetCoords(start: string, size: number, orientation: string, occupied: Set<string>) {
  if (!validCoord(start)) return null;
  const x = COLS.indexOf(start[0]),
    y = Number(start.slice(1)) - 1;
  const result: string[] = [];
  for (let i = 0; i < size; i++) {
    const xx = x + (orientation === 'h' ? i : 0),
      yy = y + (orientation === 'v' ? i : 0);
    if (xx > 7 || yy > 7) return null;
    const c = COLS[xx] + (yy + 1);
    if (occupied.has(c)) return null;
    result.push(c);
  }
  return result;
}

function applyDamage(g: Game, p: Player, c: string, attackers: Player[]) {
  const cell = p.cells[c];
  if (!cell?.ship || cell.hit) return [];
  let hitAttackers = [...attackers];
  if ((cell.shield || 0) >= g.round) {
    cell.shield = 0;
    hitAttackers = hitAttackers.slice(1);
    log(g, `${p.name}'s shield absorbs one incoming strike.`);
  }
  if (hitAttackers.length) {
    cell.hit = true;
    for (const a of hitAttackers) a.score += 1;
    return hitAttackers;
  }
  return [];
}

function sinkCheck(g: Game, p: Player, attackers: Player[]) {
  const newly: Ship[] = [];
  for (const s of p.ships) {
    if (!s.sunk && s.cells.every(c => p.cells[c]?.hit)) {
      s.sunk = true;
      newly.push(s);
      log(g, `${p.name}'s ${s.name} has been sunk.`);
    }
  }
  for (const _ of newly) for (const a of attackers) a.score += 3;
  if (p.ships.length === 5 && p.ships.every(s => s.sunk) && !p.eliminated) {
    p.eliminated = true;
    p.energy = 0;
    p.action = null;
    for (const a of attackers) a.score += 5;
    log(g, `${p.name} has been eliminated.`);
  }
}

function survivingSpaces(p: Player) {
  return Object.values(p.cells).filter(c => c.ship && !c.hit).length;
}

function finishCheck(g: Game) {
  const remaining = alive(g);
  if (remaining.length > 1) return false;
  if (remaining.length === 1) {
    remaining[0].score += 10;
    g.winner = remaining[0].name;
    g.winnerId = remaining[0].id;
  } else {
    const ranked = [...g.players].sort(
      (a, b) => b.score - a.score || survivingSpaces(b) - survivingSpaces(a)
    );
    const first = ranked[0],
      second = ranked[1];
    const isDraw =
      first &&
      second &&
      first.score === second.score &&
      survivingSpaces(first) === survivingSpaces(second);
    g.winner = isDraw ? 'Draw' : first?.name || 'Draw';
    g.winnerId = isDraw ? null : first?.id || null;
  }
  g.phase = 'finished';
  g.endedAt = Date.now();
  log(g, `${g.winner === 'Draw' ? 'The battle ends in a draw' : `${g.winner} claims the realm!`}`);
  return true;
}

function settleAfterElimination(g: Game) {
  if (g.phase === 'battle') {
    const remaining = alive(g),
      pending = g.players.some(p => p.action);
    if (pending && (remaining.length === 0 || remaining.every(p => p.action))) resolveRound(g);
    else if (!pending && remaining.length <= 1) finishCheck(g);
  } else if (g.phase === 'placement') finishCheck(g);
}

function startBattle(g: Game) {
  g.phase = 'battle';
  g.round = 1;
  g.deadline = Date.now() + 45000;
  g.eventDeck = shuffle([
    'Magical Surge',
    'Fog of War',
    "Dragon's Fury",
    'Arcane Protection',
    'Rift Instability',
  ]);
  g.eventIndex = 0;
  for (const p of g.players) {
    const choices = shuffle(allCells().filter(c => !p.cells[c]?.ship));
    g.magics[p.id] = choices.slice(0, 6);
    g.consumed[p.id] = [];
  }
  log(g, 'All fleets deployed. The battle begins!');
}

function resolveRound(g: Game) {
  const actions = g.players.filter(p => p.action).map(p => ({ player: p, action: { ...p.action! } }));
  if (!actions.length) {
    if (!finishCheck(g)) {
      g.round++;
      g.deadline = Date.now() + 45000;
    }
    return;
  }
  for (const { player: p, action: a } of actions) {
    if (a.ability === 'shield') {
      p.cells[a.coord].shield = g.round + 1;
      log(g, `${p.name} invokes Arcane Shield.`);
    }
  }
  const impacts = new Map<string, { target: Player; coord: string; attackers: Player[] }>();
  for (const { player: p, action: a } of actions) {
    const target = getPlayer(g, a.target);
    if (!target) continue;
    if (a.ability === 'vision') {
      const x = COLS.indexOf(a.coord[0]),
        y = Number(a.coord.slice(1)) - 1;
      let count = 0;
      for (let dx = 0; dx < 2; dx++)
        for (let dy = 0; dy < 2; dy++) {
          if (target.cells[COLS[x + dx] + (y + dy + 1)]?.ship) count++;
        }
      p.intel.push(
        `Round ${g.round}: Mystic Vision on ${target.name} at ${a.coord} revealed ${count} occupied ship space(s).`
      );
      log(g, `${p.name} casts Mystic Vision.`);
      continue;
    }
    if (a.ability === 'shield') continue;
    const coords =
      a.ability === 'meteor'
        ? [
            a.coord,
            COLS[COLS.indexOf(a.coord[0]) + 1] + a.coord.slice(1),
            a.coord[0] + (Number(a.coord.slice(1)) + 1),
            COLS[COLS.indexOf(a.coord[0]) + 1] + (Number(a.coord.slice(1)) + 1),
          ]
        : [a.coord];
    for (const c of coords) {
      const key = target.id + '|' + c;
      let hit = impacts.get(key);
      if (!hit) {
        hit = { target, coord: c, attackers: [] };
        impacts.set(key, hit);
      }
      hit.attackers.push(p);
    }
  }
  const touched = new Map<string, { player: Player; attackers: Set<Player> }>();
  for (const impact of impacts.values()) {
    const { target, coord, attackers } = impact;
    const cell = target.cells[coord] || (target.cells[coord] = {});
    const magic = g.magics[target.id] || [];
    if (magic.includes(coord) && !(g.consumed[target.id] || []).includes(coord)) {
      g.consumed[target.id].push(coord);
      for (const a of attackers) a.energy += 1;
      log(
        g,
        `${attackers.map(a => a.name).join(', ')} discover${attackers.length === 1 ? 's' : ''} a magical rune (+1 MEP each).`
      );
    }
    if (cell.ship && !cell.hit) {
      const successful = applyDamage(g, target, coord, attackers);
      if (successful.length) {
        const entry = touched.get(target.id) || { player: target, attackers: new Set<Player>() };
        successful.forEach(a => entry.attackers.add(a));
        touched.set(target.id, entry);
      }
    } else if (!cell.ship) {
      cell.miss = true;
    }
  }
  for (const entry of touched.values()) sinkCheck(g, entry.player, [...entry.attackers]);
  for (const p of g.players) p.action = null;
  if (g.round % 3 === 0 && alive(g).length) {
    const event = g.eventDeck[g.eventIndex % g.eventDeck.length];
    g.eventIndex++;
    log(g, `REALM EVENT: ${event}!`);
    for (const p of alive(g)) {
      if (event === 'Magical Surge') p.energy += 1;
      else if (event === 'Rift Instability') p.energy += 1 + rand(2);
      else if (event === 'Fog of War') g.fogRound = g.round + 1;
      else if (event === 'Arcane Protection') {
        const candidates = Object.keys(p.cells).filter(c => p.cells[c].ship && !p.cells[c].hit);
        if (candidates.length) p.cells[candidates[rand(candidates.length)]].shield = g.round + 1;
      } else if (event === "Dragon's Fury") {
        const candidates = Object.keys(p.cells).filter(c => p.cells[c].ship && !p.cells[c].hit);
        if (candidates.length) {
          const c = candidates[rand(candidates.length)];
          if ((p.cells[c].shield || 0) >= g.round + 1) {
            p.cells[c].shield = 0;
            log(g, `${p.name}'s protection withstands Dragon's Fury.`);
          } else {
            p.cells[c].hit = true;
            log(g, `Dragon's Fury strikes ${p.name} at ${c}.`);
            sinkCheck(g, p, []);
          }
        }
      }
    }
  }
  for (const p of g.players)
    for (const cell of Object.values(p.cells)) if ((cell.shield || 0) <= g.round) cell.shield = 0;
  if (!finishCheck(g)) {
    g.round++;
    g.deadline = Date.now() + 45000;
  }
}

export default async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return fail('POST required.', 405);
  let body: any;
  try {
    body = await req.json();
  } catch {
    return fail('Invalid request body.');
  }
  const action = String(body.action || ''),
    room = String(body.room || '').toUpperCase(),
    pid = String(body.pid || '');

  try {
    if (action === 'leaderboard') {
      const cfg = solanaConfig();
      if (!cfg) return reply({ configured: false, cluster: CLUSTER, leaderboard: [] });
      const profileDisc = disc('account', 'CommanderProfile');
      const raw = await cfg.connection.getProgramAccounts(cfg.programId);
      const leaderboard = raw
        .filter(a => a.account.data.length >= 60 && Buffer.from(a.account.data).subarray(0, 8).equals(profileDisc))
        .map(a => decodeProfile(Buffer.from(a.account.data)))
        .sort((a, b) => b.wins - a.wins || b.totalScore - a.totalScore)
        .slice(0, 25);
      return reply({ configured: true, cluster: CLUSTER, programId: cfg.programId.toBase58(), leaderboard });
    }

    if (action === 'profile') {
      const w = safeWallet(body.wallet);
      if (!w) return fail('Valid Solana wallet required.');
      const cfg = solanaConfig();
      if (!cfg) return reply({ configured: false, registered: false, profile: null });
      const [profilePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('commander'), new PublicKey(w).toBuffer()],
        cfg.programId
      );
      const info = await cfg.connection.getAccountInfo(profilePda);
      return reply({
        configured: true,
        cluster: CLUSTER,
        registered: !!info,
        profile: info ? decodeProfile(Buffer.from(info.data)) : null,
      });
    }

    if (action === 'buildRegisterTx') {
      const w = safeWallet(body.wallet);
      if (!w) return fail('Connect a Solana / Seeker wallet first.');
      const name = String(body.name || '').trim().slice(0, 24);
      if (!name) return fail('Enter a Commander name (1–24 characters).');
      const cfg = solanaConfig();
      if (!cfg) return fail('Set SOLANA_PROGRAM_ID in Environment Variables first.');
      const walletPk = new PublicKey(w);
      const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], cfg.programId);
      const [profilePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('commander'), walletPk.toBuffer()],
        cfg.programId
      );
      const nameBytes = Buffer.from(name, 'utf8');
      const lenBuf = Buffer.alloc(4);
      lenBuf.writeUInt32LE(nameBytes.length, 0);
      const data = Buffer.concat([disc('global', 'register_commander'), lenBuf, nameBytes]);
      const ix = new TransactionInstruction({
        programId: cfg.programId,
        keys: [
          { pubkey: walletPk, isSigner: true, isWritable: true },
          { pubkey: configPda, isSigner: false, isWritable: true },
          { pubkey: profilePda, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data,
      });
      const { blockhash } = await cfg.connection.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: walletPk, recentBlockhash: blockhash }).add(ix);
      return reply({
        tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
        cluster: CLUSTER,
      });
    }

    if (action === 'claimVictory') {
      if (!room || !pid) return fail('Room and player session required.');
      const got = await load(room);
      if (!got) return fail('Room not found.', 404);
      const g = got.data;
      const p = getPlayer(g, pid);
      if (!p) return fail('Commander not found.');
      if (g.phase !== 'finished') return fail('The match is not finished yet.');
      if (g.winnerId !== pid) return fail('Only the verified match winner can claim this victory.');
      const w = safeWallet(body.wallet || p.wallet);
      if (!w) return fail('Connect your Seeker / Solana wallet to claim victory.');
      if (p.wallet && p.wallet !== w) return fail('Switch back to the wallet you played with.');
      const cfg = solanaConfig();
      if (!cfg) return fail('Set SOLANA_PROGRAM_ID in Environment Variables first.');
      const authority = getAuthority();
      const winnerPk = new PublicKey(w);
      const [configPda] = PublicKey.findProgramAddressSync([Buffer.from('config')], cfg.programId);
      const [profilePda] = PublicKey.findProgramAddressSync(
        [Buffer.from('commander'), winnerPk.toBuffer()],
        cfg.programId
      );
      const profileInfo = await cfg.connection.getAccountInfo(profilePda);
      if (!profileInfo) {
        return fail('Register your Commander on-chain first, then tap Claim Victory again.');
      }
      const matchId = createHash('sha256')
        .update(`${g.room}:${g.created}:${g.endedAt || 0}`)
        .digest();
      const [matchPda] = PublicKey.findProgramAddressSync(
        [Buffer.from('match'), matchId],
        cfg.programId
      );
      if (await cfg.connection.getAccountInfo(matchPda)) {
        return fail('This match victory has already been recorded on Solana.');
      }
      const args = Buffer.alloc(7);
      args.writeUInt8(Math.min(8, Math.max(2, g.players.length)), 0);
      args.writeUInt16LE(Math.max(1, g.round), 1);
      args.writeUInt32LE(Math.max(0, p.score), 3);
      const data = Buffer.concat([disc('global', 'record_victory'), matchId, args]);
      const ix = new TransactionInstruction({
        programId: cfg.programId,
        keys: [
          { pubkey: winnerPk, isSigner: true, isWritable: true },
          { pubkey: authority.publicKey, isSigner: true, isWritable: false },
          { pubkey: configPda, isSigner: false, isWritable: true },
          { pubkey: profilePda, isSigner: false, isWritable: true },
          { pubkey: matchPda, isSigner: false, isWritable: true },
          { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
        ],
        data,
      });
      const { blockhash } = await cfg.connection.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: winnerPk, recentBlockhash: blockhash }).add(ix);
      tx.partialSign(authority);
      return reply({
        tx: tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString('base64'),
        cluster: CLUSTER,
      });
    }

    if (action === 'create') {
      let code = roomCode();
      const wallet = safeWallet(body.wallet);
      for (let i = 0; i < 12; i++) {
        const newId = id();
        const g: Game = {
          room: code,
          phase: 'lobby',
          host: newId,
          players: [emptyPlayer(newId, String(body.name || 'Commander'), wallet)],
          round: 0,
          deadline: 0,
          magics: {},
          consumed: {},
          log: [],
          eventDeck: [],
          eventIndex: 0,
          fogRound: 0,
          winner: null,
          winnerId: null,
          endedAt: 0,
          claimedTx: null,
          created: Date.now(),
        };
        const saved = await store.setJSON(code, g, { onlyIfNew: true });
        if (saved.modified) return reply({ room: code, pid: newId, ...publicState(g, newId) });
        code = roomCode();
      }
      return fail('Could not create a room. Try again.', 503);
    }

    if (!room) return fail('Room code required.');

    if (action === 'join') {
      const wallet = safeWallet(body.wallet);
      const joined = await mutate(room, g => {
        if (g.phase !== 'lobby') return { error: 'This match has started. Late joining is disabled.' };
        if (g.players.length >= 8) return { error: 'This room is full.' };
        const name = String(body.name || 'Commander').trim().slice(0, 20) || 'Commander';
        if (g.players.some(p => p.name.toLowerCase() === name.toLowerCase()))
          return { error: 'That commander name is already taken.' };
        const newId = id();
        g.players.push(emptyPlayer(newId, name, wallet));
        return { pid: newId };
      });
      if (joined.error) return fail(joined.error);
      return reply({ room, pid: joined.result.pid, ...publicState(joined.game, joined.result.pid) });
    }

    const changed = await mutate(room, g => {
      const p = getPlayer(g, pid);
      if (!p) return { error: 'Commander not found.' };
      if (action === 'linkWallet') {
        const w = safeWallet(body.wallet);
        if (!w) return { error: 'Invalid wallet address.' };
        if (!p.wallet) p.wallet = w;
        return {};
      }
      if (action === 'confirmClaim') {
        if (g.phase !== 'finished' || g.winnerId !== pid) return { error: 'Only winner can confirm claim.' };
        const sig = String(body.signature || '').trim().slice(0, 120);
        if (sig) {
          g.claimedTx = sig;
          log(g, `${p.name} recorded their victory permanently on Solana!`);
        }
        return {};
      }
      if (p.eliminated && action !== 'state' && action !== 'rematch')
        return { error: 'You have been eliminated.' };
      checkDisconnects(g);
      p.lastSeen = Date.now();
      if (p.eliminated && action !== 'state' && action !== 'rematch')
        return { error: 'Your 60-second reconnection window expired.' };
      if (g.phase === 'battle' && Date.now() >= g.deadline) resolveRound(g);
      if (action === 'state') return {};
      if (action === 'leave') {
        p.eliminated = true;
        p.energy = 0;
        settleAfterElimination(g);
        return {};
      }
      if (action === 'ready') {
        if (g.phase !== 'lobby') return { error: 'The lobby is closed.' };
        p.ready = !!body.ready;
        return {};
      }
      if (action === 'start') {
        if (g.phase !== 'lobby' || g.host !== pid)
          return { error: 'Only the current host can start the lobby.' };
        if (alive(g).length < 2 || !alive(g).every(x => x.ready))
          return { error: 'At least two surviving players must be ready.' };
        g.phase = 'placement';
        log(g, 'The war council is sealed. Deploy your fleets.');
        return {};
      }
      if (action === 'place') {
        if (g.phase !== 'placement' || p.placed) return { error: 'Fleet placement is closed.' };
        const sizes: Record<string, number> = { Battleship: 3, Warship: 2, Scout: 1 },
          limits: Record<string, number> = { Battleship: 1, Warship: 2, Scout: 2 };
        const name = String(body.ship);
        if (
          !sizes[name] ||
          Number(body.size) !== sizes[name] ||
          p.ships.filter(s => s.name === name).length >= limits[name]
        )
          return { error: 'That ship is not available.' };
        const occupied = new Set(Object.keys(p.cells).filter(c => p.cells[c].ship));
        const positions = fleetCoords(String(body.start), sizes[name], String(body.orientation), occupied);
        if (!positions) return { error: 'That ship does not fit. Choose another starting square.' };
        p.ships.push({ name, cells: positions });
        for (const c of positions) p.cells[c] = { ship: true, hit: false, miss: false, shield: 0 };
        if (p.ships.length === 5) {
          p.placed = true;
          log(g, `${p.name} has deployed their fleet.`);
        }
        if (alive(g).length >= 2 && alive(g).every(x => x.placed)) startBattle(g);
        return {};
      }
      if (action === 'finishPlacement') {
        if (g.phase !== 'placement' || p.ships.length !== 5)
          return { error: 'Place all five ships first.' };
        p.placed = true;
        if (alive(g).length >= 2 && alive(g).every(x => x.placed)) startBattle(g);
        return {};
      }
      if (action === 'submit') {
        if (g.phase !== 'battle' || p.action) return { error: 'You cannot submit an action now.' };
        const ability = String(body.ability || 'attack'),
          costs: Record<string, number> = { attack: 0, vision: 2, shield: 3, meteor: 4 };
        if (!(ability in costs)) return { error: 'Unknown ability.' };
        if (p.energy < costs[ability]) return { error: 'Not enough magical energy.' };
        const coord = String(body.coord || '');
        if (!validCoord(coord)) return { error: 'Choose a valid coordinate.' };
        const targetId = ability === 'shield' ? pid : String(body.target || '');
        const target = getPlayer(g, targetId);
        if (!target || target.eliminated || (ability !== 'shield' && target.id === pid))
          return { error: 'Choose a living opponent.' };
        if (ability === 'shield' && (!p.cells[coord]?.ship || p.cells[coord]?.hit))
          return { error: 'Choose one of your own undamaged ship spaces.' };
        if (
          (ability === 'vision' || ability === 'meteor') &&
          (COLS.indexOf(coord[0]) > 6 || Number(coord.slice(1)) > 7)
        )
          return { error: 'A 2×2 spell must fit inside A–G and rows 1–7.' };
        if (ability === 'attack') {
          const previous = p.shots[targetId] || [];
          if (previous.includes(coord))
            return { error: 'You have already attacked that coordinate. Choose another.' };
          p.shots[targetId] = [...previous, coord];
        }
        if (ability === 'vision' && g.fogRound === g.round)
          return { error: 'Fog of War prevents Mystic Vision this round.' };
        p.energy -= costs[ability];
        p.action = { target: targetId, coord, ability, round: g.round };
        log(g, `${p.name} locks an action.`);
        if (alive(g).every(x => x.action)) resolveRound(g);
        return {};
      }
      if (action === 'rematch') {
        if (g.phase !== 'finished') return { error: 'The match is not over.' };
        p.rematch = true;
        if (g.players.every(x => x.rematch)) {
          for (const x of g.players) {
            x.ready = false;
            x.eliminated = false;
            x.score = 0;
            x.energy = 0;
            x.ships = [];
            x.cells = {};
            x.action = null;
            x.placed = false;
            x.shots = {};
            x.intel = [];
            x.rematch = false;
            x.elimBonus = false;
          }
          g.phase = 'lobby';
          g.round = 0;
          g.deadline = 0;
          g.winner = null;
          g.winnerId = null;
          g.endedAt = 0;
          g.claimedTx = null;
          g.log = [];
          g.magics = {};
          g.consumed = {};
          g.eventDeck = [];
          g.eventIndex = 0;
          g.fogRound = 0;
        }
        return {};
      }
      return { error: 'Unknown action.' };
    });

    if (changed.error) return fail(changed.error);
    const latest = await load(room);
    if (!latest) return fail('Room not found.', 404);
    return reply(publicState(latest.data, pid));
  } catch (e: any) {
    return fail(e?.message || 'Server error.', 500);
  }
};
