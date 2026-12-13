import { registerMwa } from '@solana-mobile/wallet-standard-mobile';
import { getWallets } from '@wallet-standard/app';
import { Transaction } from '@solana/web3.js';

try {
  registerMwa({
    appIdentity: { name: 'Rift Wars', uri: window.location.origin, icon: '/favicon.ico' },
    chains: ['solana:devnet', 'solana:mainnet'],
  });
} catch {}

const $ = s => document.querySelector(s), app = $('#app');
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
let room = '', pid = '', state = null, player = null, target = '', coord = '', ability = 'attack';
let poller = null, notice = '', busy = false, orientation = 'h';
let walletAddr = '', walletObj = null, walletAccount = null, onChainProfile = null;
let showBoard = false, leaderboard = [], chainReady = false, chainBusy = false;

const cols = 'ABCDEFGH', cells = () => Array.from({ length: 64 }, (_, i) => cols[i % 8] + (Math.floor(i / 8) + 1));
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const shortKey = k => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '');

function toBase58(bytes) {
  let digits = [0];
  for (let i = 0; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) { digits.push(carry % 58); carry = (carry / 58) | 0; }
  }
  let out = '';
  for (let i = 0; i < bytes.length && bytes[i] === 0; i++) out += B58[0];
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i]];
  return out;
}

function b64ToBytes(b64) {
  const bin = atob(b64), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function api(action, data = {}) {
  const r = await fetch('/.netlify/functions/game', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, room, pid, ...data }),
  });
  const j = await r.json();
  if (!r.ok) throw Error(j.error || 'The realm could not complete that action.');
  return j;
}

function toast(s) { notice = s; render(); }

async function refreshProfile() {
  if (!walletAddr) { onChainProfile = null; return; }
  try {
    const r = await api('profile', { wallet: walletAddr });
    chainReady = !!r.configured;
    onChainProfile = r.profile || null;
  } catch {}
}

async function loadLeaderboard() {
  try {
    const r = await api('leaderboard');
    chainReady = !!r.configured;
    leaderboard = r.leaderboard || [];
  } catch (e) { toast(e.message); }
  render();
}

async function connectWallet() {
  try {
    const wallets = getWallets().get().filter(w => w.features?.['standard:connect'] && (w.features?.['solana:signAndSendTransaction'] || w.features?.['solana:signTransaction']));
    const isAndroid = /Android/i.test(navigator.userAgent);
    const preferred =
      (isAndroid && wallets.find(w => /mobile wallet adapter|seeker|seed vault/i.test(w.name))) ||
      wallets.find(w => /seeker|phantom|solflare|backpack/i.test(w.name)) ||
      wallets[0];

    if (preferred) {
      const res = await preferred.features['standard:connect'].connect();
      const acc = res.accounts?.[0] || preferred.accounts?.[0];
      if (!acc) throw Error('No Solana account returned by wallet.');
      walletObj = preferred; walletAccount = acc; walletAddr = acc.address;
    } else if (window.solana?.connect) {
      const res = await window.solana.connect();
      walletObj = null; walletAccount = null; walletAddr = res.publicKey.toBase58();
    } else {
      throw Error('No Solana wallet detected. Open Rift Wars on Seeker or install Phantom / Solflare.');
    }

    await refreshProfile();
    if (room && pid) { try { await api('linkWallet', { wallet: walletAddr }); } catch {} }
    toast(`Connected ${shortKey(walletAddr)}`);
  } catch (e) {
    toast(e?.message || 'Wallet connection canceled.');
  }
}

async function signAndSendBase64Tx(base64Tx, cluster = 'devnet') {
  const txBytes = b64ToBytes(base64Tx);
  const chain = cluster === 'mainnet-beta' ? 'solana:mainnet' : 'solana:devnet';
  if (walletObj?.features?.['solana:signAndSendTransaction'] && walletAccount) {
    const [res] = await walletObj.features['solana:signAndSendTransaction'].signAndSendTransaction({
      account: walletAccount, transaction: txBytes, chain,
    });
    return typeof res.signature === 'string' ? res.signature : toBase58(new Uint8Array(res.signature));
  }
  if (window.solana?.signAndSendTransaction) {
    const { signature } = await window.solana.signAndSendTransaction(Transaction.from(txBytes));
    return signature;
  }
  throw Error('Connected wallet does not support signing Solana transactions.');
}

async function registerCommanderOnChain(defaultName) {
  if (chainBusy) return;
  if (!walletAddr) { await connectWallet(); if (!walletAddr) return; }
  const name = (defaultName || prompt('Choose your on-chain Commander callsign (1–24 chars):', onChainProfile?.name || 'Commander') || '').trim();
  if (!name) return;
  chainBusy = true; render();
  try {
    const { tx, cluster } = await api('buildRegisterTx', { wallet: walletAddr, name });
    const sig = await signAndSendBase64Tx(tx, cluster);
    await new Promise(r => setTimeout(r, 2000));
    await refreshProfile();
    toast(`Commander registered on Solana! Tx: ${shortKey(sig)}`);
  } catch (e) {
    toast(e.message || 'Registration canceled.');
  } finally { chainBusy = false; render(); }
}

async function claimVictoryOnChain() {
  if (chainBusy) return;
  if (!walletAddr) { await connectWallet(); if (!walletAddr) return; }
  chainBusy = true; render();
  try {
    const { tx, cluster } = await api('claimVictory', { wallet: walletAddr });
    const sig = await signAndSendBase64Tx(tx, cluster);
    const updated = await api('confirmClaim', { signature: sig });
    if (updated.state) { state = updated.state; syncPlayer(); }
    await refreshProfile();
    toast('Victory permanently recorded on Solana!');
  } catch (e) {
    toast(e.message || 'Could not claim victory.');
  } finally { chainBusy = false; render(); }
}

function syncPlayer() {
  const p = state?.players.find(x => x.id === pid);
  player = p ? { ...p, ...(state.private || {}) } : null;
}
function persistSession() { try { localStorage.setItem('rift-wars-session', JSON.stringify({ room, pid })); } catch {} }
function clearSession() { try { localStorage.removeItem('rift-wars-session'); } catch {} }
async function resumeSession() {
  let saved;
  try { saved = JSON.parse(localStorage.getItem('rift-wars-session') || 'null'); } catch { return; }
  if (!saved?.room || !saved?.pid) return;
  room = saved.room; pid = saved.pid;
  try { const r = await api('state'); state = r.state; syncPlayer(); beginPolling(); render(); }
  catch (e) { notice = `Reconnect unavailable: ${e.message}`; render(); }
}
function beginPolling() {
  clearInterval(poller);
  poller = setInterval(async () => {
    if (!room || !pid) return;
    try {
      const r = await api('state');
      state = r.state; syncPlayer();
      if (!player) { leaveLocal(); return; }
      render();
    } catch (e) { notice = e.message; render(); }
  }, 1300);
}
function leaveLocal() {
  clearInterval(poller); clearSession();
  room = ''; pid = ''; state = null; player = null; target = ''; coord = '';
  render();
}
async function act(action, data = {}) {
  if (busy) return;
  busy = true;
  try {
    const r = await api(action, data);
    if (r.state) { state = r.state; syncPlayer(); }
    notice = r.message || ''; render();
  } catch (e) { notice = e.message; render(); }
  finally { busy = false; }
}

function shell(body) {
  app.innerHTML = `<div class="stars"></div><header><div class="brand"><span class="brandmark">✧</span><span>RIFT <b>WARS</b><small>BATTLE OF THE REALMS</small></span></div><div class="topright">${room ? `<span class="roomtag">ROOM ${esc(room)}</span>` : ''}${walletAddr ? `<span class="walletpill">◎ ${esc(shortKey(walletAddr))}</span>` : `<button class="walletbtn" id="connectBtn">◎ CONNECT SEEKER</button>`}</div></header><main>${body}</main><footer>RIFT WARS <span>✦</span> SOLANA SEEKER EDITION · 2–8 COMMANDERS</footer>${notice ? `<div class="toast">${esc(notice)}<button id="toastx">×</button></div>` : ''}`;
  $('#toastx')?.addEventListener('click', () => { notice = ''; render(); });
  $('#connectBtn')?.addEventListener('click', connectWallet);
}

function panel(title, sub, body) {
  return `<section class="panel"><div class="eyebrow">${sub || 'THE REALMS AWAIT'}</div><h2>${title}</h2>${body}</section>`;
}

function render() {
  if (!room || !state) { renderHome(); return; }
  if (!player) { shell(panel('Reconnecting…', 'THE RIFT IS RESTORING YOUR LINK', '<p>Checking your place in the realm.</p>')); return; }
  if (state.phase === 'finished') { renderFinished(); return; }
  if (player.eliminated) { renderSpectator(); return; }
  if (state.phase === 'lobby') { renderLobby(); return; }
  if (state.phase === 'placement') { renderPlacement(); return; }
  renderBattle();
}

function renderHome() {
  const defaultName = onChainProfile?.name || 'Commander';
  const boardHtml = showBoard
    ? panel('Hall of Realms', 'ON-CHAIN SOLANA LEADERBOARD',
        leaderboard.length
          ? `<div class="scores">${leaderboard.map((p, i) => `<div><span>${i === 0 ? '♛' : `${i + 1}.`} ${esc(p.name)} <small class="walletmini">${esc(shortKey(p.wallet))}</small></span><b>${p.wins}W · ${p.totalScore} pts</b></div>`).join('')}</div>`
          : `<p class="hint">${chainReady ? 'No victories recorded on-chain yet. Be the first Champion!' : 'On-chain leaderboard activates as soon as SOLANA_PROGRAM_ID is added in Environment Variables.'}</p>`
      ) : '';

  shell(`<section class="hero"><div class="sigil">✧</div><div class="eyebrow">SOLANA SEEKER EDITION · TACTICAL FANTASY SHOWDOWN</div><h1>RIFT <em>WARS</em></h1><p class="lead">Command your fleet. Uncover hidden magic. Claim victory on-chain.</p><div class="chainbar"><button class="walletbtn" id="heroWallet">${walletAddr ? `◎ ${esc(shortKey(walletAddr))}${onChainProfile ? ` · ${onChainProfile.wins}W` : ''}` : '◎ CONNECT SEEKER / WALLET'}</button>${walletAddr && !onChainProfile ? `<button class="tiny" id="regBtn" ${chainBusy ? 'disabled' : ''}>${chainBusy ? 'SIGNING…' : 'REGISTER ON-CHAIN'}</button>` : ''}<button class="tiny" id="boardBtn">${showBoard ? 'HIDE LEADERBOARD' : '♛ LEADERBOARD'}</button></div><div class="homeactions"><input id="createName" maxlength="20" placeholder="YOUR COMMANDER NAME" value="${esc(defaultName)}"><button class="primary" id="create">CREATE A REALM</button><div class="joinrow"><input id="code" maxlength="6" placeholder="ROOM CODE" autocomplete="off"><input id="joinName" maxlength="20" placeholder="YOUR NAME" value="${esc(defaultName)}"><button class="secondary" id="join">JOIN</button></div></div><div class="featureline"><span>⚔ 2–8 PLAYERS</span><span>◎ SOLANA LEADERBOARD</span><span>⌛ 45-SECOND ROUNDS</span></div></section>${boardHtml}<section class="rulesgrid"><article><b>01 / DEPLOY</b><p>Hide five ships across your private 8×8 grid.</p></article><article><b>02 / DISCOVER</b><p>Strike enemy coordinates and uncover magical energy.</p></article><article><b>03 / CONQUER</b><p>Use powerful spells. Record your victory on Solana.</p></article></section>${panel('HOW TO PLAY', 'THE FIELD MANUAL', `<div class="ruletext"><p><b>Fleet:</b> 1 Battleship (3 spaces), 2 Warships (2 each), 2 Scouts (1 each). Ships are straight, horizontal or vertical, and may touch.</p><p><b>Turn:</b> Each round choose one opponent, coordinate and normal attack or affordable spell. Actions resolve simultaneously after all players submit or 45 seconds pass.</p><p><b>Magic:</b> Six hidden runes are scattered across each battlefield. Discover one for 1 Magical Energy Point (MEP).</p><p><b>Spells:</b> Mystic Vision (2 MEP) reveals the occupied-space count in a 2×2 area. Arcane Shield (3 MEP) protects one of your own ship spaces against one hit. Meteor Strike (4 MEP) attacks a 2×2 area.</p><p><b>Victory:</b> Sink all five enemy ships to eliminate a commander. Last commander alive wins and can claim their verified victory on Solana.</p><p><b>Scoring:</b> +1 per successful ship-space hit, +3 per ship sunk, +5 per opponent eliminated, +10 for winning.</p><p><b>Events:</b> Every three completed rounds, all survivors face one Realm Event.</p></div>`)}`);

  $('#heroWallet').onclick = connectWallet;
  $('#regBtn')?.addEventListener('click', () => registerCommanderOnChain($('#createName').value.trim()));
  $('#boardBtn').onclick = () => { showBoard = !showBoard; if (showBoard) loadLeaderboard(); else render(); };
  $('#create').onclick = async () => {
    try {
      const r = await api('create', { name: $('#createName').value.trim() || 'Commander', wallet: walletAddr || null });
      room = r.room; pid = r.pid; state = r.state; persistSession(); syncPlayer(); beginPolling(); render();
    } catch (e) { toast(e.message); }
  };
  $('#join').onclick = async () => {
    try {
      const c = $('#code').value.trim().toUpperCase();
      const r = await api('join', { room: c, name: $('#joinName').value.trim() || 'Commander', wallet: walletAddr || null });
      room = c; pid = r.pid; state = r.state; persistSession(); syncPlayer(); beginPolling(); render();
    } catch (e) { toast(e.message); }
  };
}

function renderLobby() {
  shell(`<div class="sectionhead"><div><div class="eyebrow">YOUR REALM IS GATHERING</div><h1>THE WAR COUNCIL</h1><p>Share this code with your rivals. No one can join after the battle begins.</p></div><div class="codebox"><small>ROOM CODE</small><strong>${room}</strong><button class="tiny" id="copy">COPY CODE</button></div></div>${panel('Commanders', 'WAITING FOR THE RIFT TO FILL', `<div class="playerlist">${state.players.map(p => `<div class="playerrow"><span class="avatar">${esc(p.name[0]?.toUpperCase())}</span><b>${esc(p.name)} ${p.id === pid ? '<small>(YOU)</small>' : ''}${p.wallet ? `<small class="walletmini">◎ ${esc(shortKey(p.wallet))}</small>` : ''}</b><span class="status">${p.eliminated ? 'ELIMINATED' : p.ready ? 'READY' : 'NOT READY'}</span>${p.id === state.host ? '<span class="host">HOST</span>' : ''}</div>`).join('')}</div><div class="lobbybottom"><span>${state.players.filter(p => !p.eliminated).length}/8 active commanders · minimum 2</span><button class="secondary" id="ready">${player.ready ? 'CANCEL READY' : 'I AM READY'}</button>${player.id === state.host ? `<button class="primary" id="begin" ${state.players.filter(p => !p.eliminated).length < 2 || !state.players.filter(p => !p.eliminated).every(p => p.ready) ? 'disabled' : ''}>BEGIN WAR</button>` : ''}</div>`)}<div class="subnote">A disconnected commander has 60 seconds to return. Host leadership transfers automatically.</div>`);
  $('#copy').onclick = () => navigator.clipboard?.writeText(room).then(() => toast('Room code copied.'));
  $('#ready').onclick = () => act('ready', { ready: !player.ready });
  $('#begin')?.addEventListener('click', () => act('start'));
}

function shipPlan() { return [['Battleship', 3], ['Warship', 2], ['Warship', 2], ['Scout', 1], ['Scout', 1]]; }

function renderPlacement() {
  const ships = player.ships || [], plan = shipPlan(), next = plan[ships.length];
  const occupied = new Set(Object.keys(player.cells || {}).filter(c => player.cells[c].ship));
  shell(`<div class="sectionhead"><div><div class="eyebrow">DEPLOYMENT PHASE</div><h1>HIDE YOUR FLEET</h1><p>Place each ship on your private grid. Rivals cannot see these positions.</p></div><div class="phasebadge">FLEET ${Math.min(ships.length + 1, 5)} / 5</div></div>${panel(next ? `Place your ${next[0]}` : 'Fleet ready', 'SELECT A STARTING SQUARE', `<div class="deploytools"><span>${next ? `${next[1]} space${next[1] > 1 ? 's' : ''} · ${orientation === 'h' ? 'Horizontal' : 'Vertical'}` : 'All ships placed'}</span><button class="tiny" id="rotate">ROTATE ↻</button></div><div class="boardwrap"><div class="axis top">A B C D E F G H</div><div class="board">${Array.from({ length: 8 }, (_, r) => `<div class="boardrow"><span class="axis">${r + 1}</span>${cells().slice(r * 8, r * 8 + 8).map(c => `<button class="cell ${occupied.has(c) ? 'ownship' : ''}" data-cell="${c}">${occupied.has(c) ? '◆' : ''}</button>`).join('')}</div>`).join('')}</div></div><p class="hint">Tap a starting square. Ships must fit in a straight line and cannot overlap.</p><button class="primary wide" id="finishfleet" ${ships.length < 5 ? 'disabled' : ''}>LOCK IN FLEET</button>`)}<div class="subnote">Fleet positions are private. The battle begins when every player has deployed.</div>`);
  $('#rotate').onclick = () => { orientation = orientation === 'h' ? 'v' : 'h'; render(); };
  document.querySelectorAll('[data-cell]').forEach(b => b.onclick = () => { if (!next) return; act('place', { ship: next[0], size: next[1], start: b.dataset.cell, orientation }); });
  $('#finishfleet').onclick = () => act('finishPlacement');
}

function gridHTML(kind, cellMap = {}) {
  return `<div class="boardwrap"><div class="axis top">A B C D E F G H</div><div class="board">${Array.from({ length: 8 }, (_, r) => `<div class="boardrow"><span class="axis">${r + 1}</span>${cells().slice(r * 8, r * 8 + 8).map(c => {
    const x = cellMap[c] || {};
    let cl = 'cell', mark = '';
    if (kind === 'own') {
      if (x.ship) cl += ' ownship';
      if (x.hit) { cl += ' hit'; mark = '✹'; } else if (x.shield) { cl += ' shield'; mark = '◇'; } else if (x.ship) mark = '◆';
    } else {
      if (x.hit) { cl += ' hit'; mark = '✹'; } else if (x.miss) { cl += ' miss'; mark = '·'; }
      if (coord === c) cl += ' selected';
    }
    return `<button class="${cl}" data-coord="${c}">${mark}</button>`;
  }).join('')}</div>`).join('')}</div></div>`;
}

function renderSpectator() {
  shell(`<div class="sectionhead"><div><div class="eyebrow">YOUR FLEET HAS FALLEN</div><h1>SPECTATOR REALM</h1><p>You are eliminated. Watch the remaining commanders battle; their private grids remain hidden.</p></div><div class="phasebadge">SPECTATING</div></div><div class="battlelayout"><section>${panel('War Council', 'LIVE STANDINGS', `<div class="scores">${state.players.slice().sort((a, b) => b.score - a.score).map((p, i) => `<div><span>${i + 1}. ${esc(p.name)} ${p.eliminated ? '☠' : ''}</span><b>${p.score}</b></div>`).join('')}</div>`)}${panel('Realm Intel', 'PUBLIC ANNOUNCEMENTS', `<div class="log">${(state.log || []).slice(-15).reverse().map(x => `<p>${esc(x)}</p>`).join('')}</div>`)}</section></div>`);
}

function renderBattle() {
  const opponents = state.players.filter(p => p.id !== pid && !p.eliminated), own = player.cells || {}, remaining = state.players.filter(p => !p.eliminated).length, seconds = Math.max(0, Math.ceil((state.deadline - Date.now()) / 1000));
  const abilities = [['attack', '⚔ NORMAL ATTACK', 'FREE'], ['vision', '◉ MYSTIC VISION', '2 MEP'], ['shield', '◇ ARCANE SHIELD', '3 MEP'], ['meteor', '☄ METEOR STRIKE', '4 MEP']];
  shell(`<div class="battlehead"><div><div class="eyebrow">ROUND ${state.round} · ${remaining} COMMANDERS REMAIN</div><h1>THE BATTLEFIELD</h1></div><div class="timer"><small>ROUND TIMER</small><b>${seconds}s</b></div></div><div class="battlelayout"><section class="battlemain"><div class="panel boardpanel"><div class="boardtitle"><div><h3>YOUR FLEET</h3><small>PRIVATE BATTLEFIELD</small></div><span class="energy">✦ ${player.energy} MEP</span></div>${gridHTML('own', own)}</div><div class="panel targetpanel"><div class="boardtitle"><div><h3>${ability === 'shield' ? 'SELECT YOUR SHIP SPACE' : 'ENEMY INTELLIGENCE'}</h3><small>${ability === 'shield' ? 'CHOOSE AN UNDAMAGED SPACE TO PROTECT' : target ? `TARGET: ${esc(state.players.find(p => p.id === target)?.name || '')}` : 'SELECT AN OPPONENT'}</small></div><span class="roundstatus">${player.action ? 'LOCKED' : 'AWAITING ACTION'}</span></div>${ability !== 'shield' ? `<div class="opponentbar">${opponents.map(p => `<button class="opponent ${target === p.id ? 'chosen' : ''}" data-op="${p.id}">${esc(p.name)}</button>`).join('')}</div>${gridHTML('target', state.publicGrids?.[target] || {})}` : `<div class="opponentbar"><span class="hint">Choose a lit ship space on your fleet above.</span></div>`}<div class="spellrow">${abilities.map(([a, n, c]) => `<button class="spell ${ability === a ? 'chosen' : ''}" data-spell="${a}">${n}<small>${c}</small></button>`).join('')}</div><p class="hint">${player.action ? 'Your action is locked for this round.' : ability === 'shield' ? 'Arcane Shield protects one of your undamaged ship spaces.' : `Choose a target and coordinate. ${coord ? `Selected: ${coord}` : ''}`}</p><button class="primary wide" id="lock" ${player.action || !coord || (ability !== 'shield' && !target) ? 'disabled' : ''}>LOCK IN ACTION</button></div></section><aside class="sidepanel">${panel('War Council', 'LIVE STANDINGS', `<div class="scores">${state.players.slice().sort((a, b) => b.score - a.score).map((p, i) => `<div><span>${i + 1}. ${esc(p.name)} ${p.eliminated ? '☠' : ''}</span><b>${p.score}</b></div>`).join('')}</div>`)}${panel('Realm Intel', 'PUBLIC ANNOUNCEMENTS', `<div class="log">${(state.log || []).slice(-9).reverse().map(x => `<p>${esc(x)}</p>`).join('') || '<p>The realms are quiet… for now.</p>'}</div>`)}${player.intel?.length ? panel('Mystic Vision', 'PRIVATE INTELLIGENCE', `<div class="log">${player.intel.slice(-5).reverse().map(x => `<p>${esc(x)}</p>`).join('')}</div>`) : ''}<button class="ghost wide" id="leave">LEAVE MATCH</button></aside></div>`);
  document.querySelectorAll('[data-op]').forEach(b => b.onclick = () => { target = b.dataset.op; coord = ''; render(); });
  document.querySelectorAll('[data-coord]').forEach(b => b.onclick = () => { coord = b.dataset.coord; render(); });
  document.querySelectorAll('[data-spell]').forEach(b => b.onclick = () => { ability = b.dataset.spell; coord = ''; render(); });
  $('#lock').onclick = () => act('submit', { target: ability === 'shield' ? pid : target, coord, ability });
  $('#leave').onclick = () => { if (confirm('Leave this match? You will be eliminated.')) act('leave'); };
}

function renderFinished() {
  const ranking = state.players.slice().sort((a, b) => b.score - a.score);
  const isWinner = state.winnerId && state.winnerId === pid;
  const clusterQ = state.cluster === 'mainnet-beta' ? '' : '?cluster=devnet';
  let claimHtml = '';
  if (state.claimedTx) {
    claimHtml = `<div class="claimbox">✦ Victory verified on Solana · <a target="_blank" rel="noreferrer" href="https://explorer.solana.com/tx/${encodeURIComponent(state.claimedTx)}${clusterQ}">View Transaction ↗</a></div>`;
  } else if (isWinner) {
    claimHtml = `<div class="claimbox"><p class="hint">Record this match win permanently on Solana and climb the Hall of Realms leaderboard.</p>${walletAddr && !onChainProfile ? `<button class="secondary wide" id="regWin" ${chainBusy ? 'disabled' : ''}>${chainBusy ? 'SIGNING…' : '1. REGISTER COMMANDER ON-CHAIN'}</button>` : ''}<button class="primary wide" id="claimBtn" ${chainBusy ? 'disabled' : ''}>${chainBusy ? 'CONFIRMING ON SOLANA…' : walletAddr ? '◎ CLAIM VICTORY ON-CHAIN' : '◎ CONNECT SEEKER TO CLAIM VICTORY'}</button></div>`;
  }
  shell(`<section class="hero results"><div class="sigil">♛</div><div class="eyebrow">THE RIFT HAS CHOSEN ITS CHAMPION</div><h1>VICTORY <em>CLAIMED</em></h1><h2>${esc(state.winner || ranking[0]?.name || 'Champion')}</h2><p class="lead">The realms bow to the final commander.</p></section>${panel('Final standings', 'THE CHRONICLES', `<div class="scores final">${ranking.map((p, i) => `<div><span>${i === 0 ? '♛' : `${i + 1}.`} ${esc(p.name)} ${p.eliminated ? '☠' : ''}</span><b>${p.score} pts · ${p.shipsDestroyed || 0} ships sunk</b></div>`).join('')}</div>${claimHtml}<button class="primary wide" id="again">VOTE FOR REMATCH</button><button class="ghost wide" id="home">RETURN TO MENU</button>`)}`);
  $('#regWin')?.addEventListener('click', () => registerCommanderOnChain(player?.name));
  $('#claimBtn')?.addEventListener('click', claimVictoryOnChain);
  $('#again').onclick = () => act('rematch');
  $('#home').onclick = leaveLocal;
}

render();
resumeSession();
