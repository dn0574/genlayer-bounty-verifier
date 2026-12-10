/* =============================================================================
   BountyProof — front end for the BountyProofVerifier GenLayer Intelligent Contract
   -----------------------------------------------------------------------------
   • Reads      : direct JSON-RPC gen_call to the GenLayer node (no SDK needed)
   • Simulation : gen_call {type:"write"} — real leader execution, no state write
   • Writes     : genlayer-js + an EIP-1193 wallet (MetaMask), signed on Studionet
   The calldata codec below implements the GenVM calldata spec so the whole read
   path works with zero dependencies.
   ========================================================================== */

const CFG = {
  rpc: 'https://studio.genlayer.com/api',
  contract: '0x2Ce11a26f375D3b71A5369bB6112CE0D8812522E',
  chainId: 61999,
  chainIdHex: '0xf22f',
  chainName: 'GenLayer Studio (Studionet)',
  explorer: 'https://explorer-studio.genlayer.com',
  repo: 'https://github.com/dn0574/genlayer-bounty-verifier',
  sdk: 'https://cdn.jsdelivr.net/npm/genlayer-js@2.2.0/+esm',
  zero: '0x0000000000000000000000000000000000000000',
  studioAccount: '0x13d32a24df7c4c852bfa30afb1117ff03b011fd4',
  limit: { id: 64, titleMax: 120, criteriaMin: 10, criteriaMax: 1000, proofMin: 30, proofMax: 4000, urlMax: 300 },
};

const state = {
  account: null,
  chainOk: false,
  bounties: [],
  stats: null,
  selected: null,
  filter: '',
  sdk: null,
  writeClient: null,
  busy: false,
};

/* ------------------------------------------------------------------ helpers */
const $ = (id) => document.getElementById(id);
const nowMs = () => performance.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function shortAddr(addr) {
  const a = String(addr || '');
  return a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a;
}
function shortHash(h) {
  const a = String(h || '');
  return a.length > 20 ? `${a.slice(0, 10)}…${a.slice(-8)}` : a;
}
function fmtNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString('en-US') : String(n);
}
function fmtTime(date) {
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function bytesToHex(bytes) {
  let out = '';
  for (const b of bytes) out += b.toString(16).padStart(2, '0');
  return out;
}
function hexToBytes(hex) {
  const clean = hex.replace(/^0x/i, '');
  if (clean.length % 2) throw new Error('odd-length hex');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}
function isAddress(value) {
  return /^0x[0-9a-fA-F]{40}$/.test(String(value || '').trim());
}

/* ============================================================ calldata codec
   GenVM calldata: ULEB128 header, low 3 bits = type.
   0 atom (0 null, 8 false, 16 true, 24 address+20B) | 1 uint | 2 negative int
   3 bytes | 4 string | 5 array | 6 map (sorted keys, FastString keys)
   ======================================================================== */
const TYPE = { SPECIAL: 0, PINT: 1, NINT: 2, BYTES: 3, STR: 4, ARR: 5, MAP: 6 };

function ulebEncode(n, out) {
  let v = n;
  if (v === 0) { out.push(0); return; }
  while (v > 0) {
    let cur = v & 0x7f;
    v = Math.floor(v / 128);
    if (v > 0) cur |= 0x80;
    out.push(cur);
  }
}

function encodeInto(value, out) {
  if (value === null || value === undefined) { out.push(0); return; }
  if (value === true) { out.push(16); return; }
  if (value === false) { out.push(8); return; }
  if (typeof value === 'bigint') {
    if (value >= 0n) ulebEncode(Number(value) * 8 + TYPE.PINT, out);
    else ulebEncode(Number(-value - 1n) * 8 + TYPE.NINT, out);
    return;
  }
  if (typeof value === 'number') {
    if (!Number.isInteger(value)) throw new Error('calldata: only integers supported');
    if (value >= 0) ulebEncode(value * 8 + TYPE.PINT, out);
    else ulebEncode((-value - 1) * 8 + TYPE.NINT, out);
    return;
  }
  if (typeof value === 'string') {
    const bytes = new TextEncoder().encode(value);
    ulebEncode(bytes.length * 8 + TYPE.STR, out);
    out.push(...bytes);
    return;
  }
  if (value instanceof Uint8Array) {
    ulebEncode(value.length * 8 + TYPE.BYTES, out);
    out.push(...value);
    return;
  }
  if (Array.isArray(value)) {
    ulebEncode(value.length * 8 + TYPE.ARR, out);
    for (const item of value) encodeInto(item, out);
    return;
  }
  if (typeof value === 'object') {
    const keys = Object.keys(value).sort((a, b) => byteCompare(a, b));
    ulebEncode(keys.length * 8 + TYPE.MAP, out);
    for (const key of keys) {
      const kb = new TextEncoder().encode(key);
      ulebEncode(kb.length, out);
      out.push(...kb);
      encodeInto(value[key], out);
    }
    return;
  }
  throw new Error('calldata: unsupported value type ' + typeof value);
}

function byteCompare(a, b) {
  const ab = new TextEncoder().encode(a);
  const bb = new TextEncoder().encode(b);
  const len = Math.min(ab.length, bb.length);
  for (let i = 0; i < len; i++) if (ab[i] !== bb[i]) return ab[i] - bb[i];
  return ab.length - bb.length;
}

function encodeCalldata(value) {
  const out = [];
  encodeInto(value, out);
  return new Uint8Array(out);
}

function decodeCalldata(input) {
  const mem = input instanceof Uint8Array ? input : hexToBytes(input);
  let pos = 0;
  const fetch = (n) => {
    if (pos + n > mem.length) throw new Error('calldata: unexpected end');
    const slice = mem.subarray(pos, pos + n);
    pos += n;
    return slice;
  };
  const readUleb = () => {
    let ret = 0n;
    let shift = 0n;
    for (;;) {
      const byte = fetch(1)[0];
      ret |= BigInt(byte & 0x7f) << shift;
      if ((byte & 0x80) === 0) return ret;
      shift += 7n;
    }
  };
  const toNumberish = (big) => (big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big);

  const one = () => {
    let code = readUleb();
    const type = Number(code & 7n);
    code >>= 3n;
    if (type === TYPE.SPECIAL) {
      const kind = Number(code);
      if (kind === 0) return null;
      if (kind === 1) return false;
      if (kind === 2) return true;
      if (kind === 3) return '0x' + bytesToHex(fetch(20));
      throw new Error('calldata: unknown special ' + kind);
    }
    if (type === TYPE.PINT) return toNumberish(code);
    if (type === TYPE.NINT) return toNumberish(-code - 1n);
    if (type === TYPE.BYTES) return '0x' + bytesToHex(fetch(Number(code)));
    if (type === TYPE.STR) return new TextDecoder().decode(fetch(Number(code)));
    if (type === TYPE.ARR) {
      const out = [];
      for (let i = 0; i < Number(code); i++) out.push(one());
      return out;
    }
    if (type === TYPE.MAP) {
      const out = {};
      for (let i = 0; i < Number(code); i++) {
        const keyLen = Number(readUleb());
        const key = new TextDecoder().decode(fetch(keyLen));
        out[key] = one();
      }
      return out;
    }
    throw new Error('calldata: unknown type ' + type);
  };
  return one();
}

/* RLP — the write envelope GenLayer expects is RLP([calldata, leaderOnly]) */
function rlpBytes(bytes) {
  if (bytes.length === 1 && bytes[0] < 0x80) return bytes;
  if (bytes.length < 56) return new Uint8Array([0x80 + bytes.length, ...bytes]);
  const len = bigEndianMinimal(bytes.length);
  return new Uint8Array([0xb7 + len.length, ...len, ...bytes]);
}
function rlpList(items) {
  const total = items.reduce((n, it) => n + it.length, 0);
  const head = total < 56 ? [0xc0 + total] : [0xf7 + bigEndianMinimal(total).length, ...bigEndianMinimal(total)];
  const out = new Uint8Array(head.length + total);
  out.set(head, 0);
  let offset = head.length;
  for (const item of items) { out.set(item, offset); offset += item.length; }
  return out;
}
function bigEndianMinimal(n) {
  const bytes = [];
  let v = n;
  while (v > 0) { bytes.unshift(v & 0xff); v >>= 8; }
  return bytes;
}
function serializeWrite(method, args = []) {
  const calldata = encodeCalldata({ '': method, args });
  return '0x' + bytesToHex(rlpList([rlpBytes(calldata), rlpBytes(new Uint8Array([0]))]));
}

/* ===================================================================== RPC */
let rpcId = 1;
async function rpc(method, params, { timeout = 60000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const res = await fetch(CFG.rpc, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: rpcId++, method, params }),
      signal: controller.signal,
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { throw new Error(`RPC returned ${res.status}: ${text.slice(0, 160)}`); }
    if (json.error) {
      const err = new Error(json.error.message || 'RPC error');
      err.rpc = json.error;
      throw err;
    }
    return json.result;
  } catch (err) {
    if (err.name === 'AbortError') throw new Error('The GenLayer RPC did not answer in time.');
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function readCalldataResult(result) {
  let hex = null;
  if (typeof result === 'string') hex = result;
  else if (result && typeof result === 'object' && typeof result.data === 'string') hex = result.data;
  if (hex === null) throw new Error('Empty contract response');
  const body = hex.replace(/^0x/i, '');
  if (!body) return null;
  return decodeCalldata(hexToBytes(body));
}

function describeRpcError(err) {
  const receipt = err?.rpc?.data?.receipt;
  const raw = receipt?.result || err?.rpc?.data?.message || '';
  if (typeof raw === 'string' && raw.length && /^[A-Za-z0-9+/=]+$/.test(raw)) {
    try { return new TextDecoder().decode(Uint8Array.from(atob(raw), (c) => c.charCodeAt(0))); } catch { /* keep */ }
  }
  return err.message || 'RPC call failed';
}

/* ============================================================ contract reads */
async function readMethod(method, args = [], status = 'finalized') {
  const data = '0x' + bytesToHex(encodeCalldata({ '': method, args }));
  const result = await rpc('gen_call', [{
    type: 'read', to: CFG.contract, from: CFG.zero, data, status,
  }], { timeout: 90000 });
  return readCalldataResult(result);
}

const contract = {
  stats: () => readMethod('get_stats'),
  listBounties: () => readMethod('list_bounties'),
  bounty: (id, status = 'finalized') => readMethod('get_bounty', [id], status),
  submission: (id, participant, status = 'finalized') => readMethod('get_submission', [id, participant], status),
};

/* ================================================================ simulation */
async function simulateSubmit(bountyId, proofText, proofUrl) {
  const from = state.account || CFG.zero;
  const result = await rpc('gen_call', [{
    type: 'write', to: CFG.contract, from,
    data: serializeWrite('submit_and_verify_proof', [bountyId, proofText, proofUrl]),
    status: 'finalized',
  }], { timeout: 240000 });
  return readCalldataResult(result);
}

/* =================================================================== wallet */
function walletAvailable() {
  return typeof window.ethereum !== 'undefined' && typeof window.ethereum.request === 'function';
}

async function ensureChain() {
  const current = await window.ethereum.request({ method: 'eth_chainId' });
  if (String(current).toLowerCase() === CFG.chainIdHex.toLowerCase()) { state.chainOk = true; return; }
  try {
    await window.ethereum.request({
      method: 'wallet_switchEthereumChain',
      params: [{ chainId: CFG.chainIdHex }],
    });
  } catch (err) {
    const code = err?.code;
    if (code === 4902 || /unrecognized|not added|unknown chain/i.test(err?.message || '')) {
      await window.ethereum.request({
        method: 'wallet_addEthereumChain',
        params: [{
          chainId: CFG.chainIdHex,
          chainName: CFG.chainName,
          nativeCurrency: { name: 'GEN', symbol: 'GEN', decimals: 18 },
          rpcUrls: [CFG.rpc],
          blockExplorerUrls: [CFG.explorer],
        }],
      });
    } else {
      throw err;
    }
  }
  state.chainOk = true;
}

async function connectWallet() {
  if (!walletAvailable()) {
    toast('No browser wallet detected. Install MetaMask (or any EIP-1193 wallet) to sign transactions.', 'err');
    return;
  }
  setBusy(true);
  try {
    const accounts = await window.ethereum.request({ method: 'eth_requestAccounts' });
    if (!accounts || !accounts.length) throw new Error('No account was shared by the wallet.');
    state.account = accounts[0];
    await ensureChain();
    await refreshWalletUI();
    toast(`Connected ${shortAddr(state.account)}`, 'ok');
    if (!state.bounties.length) refreshAll();
  } catch (err) {
    toast(err?.message || 'Wallet connection failed.', 'err');
  } finally {
    setBusy(false);
  }
}

async function refreshWalletUI() {
  const connected = Boolean(state.account);
  $('btnConnect').textContent = connected ? shortAddr(state.account) : 'Connect wallet';
  $('btnConnect2').textContent = connected ? 'Reconnect / switch account' : 'Connect wallet';
  $('walletChip').textContent = connected ? 'connected' : 'not connected';
  $('walletChip').className = 'chip' + (connected ? ' chip-live' : '');
  $('walletMeta').hidden = !connected;
  $('walletHint').hidden = connected;
  if (!connected) return;
  $('walletAddr').textContent = state.account;
  $('walletNet').textContent = state.chainOk ? 'Studionet (61999)' : 'wrong network';
  try {
    const bal = await rpc('eth_getBalance', [state.account, 'latest']);
    const wei = BigInt(bal);
    const gen = Number(wei) / 1e18;
    $('walletBal').textContent = `${gen.toLocaleString('en-US', { maximumFractionDigits: 4 })} GEN`;
  } catch {
    $('walletBal').textContent = '—';
  }
  if ($('lAddr') && !$('lAddr').value) $('lAddr').value = state.account;
}

/* Studionet requires transaction fees to be supplied explicitly, so every write
   estimates them first (sim_estimateTransactionFees) and passes them along. */
async function sendWrite(functionName, args) {
  const client = state.writeClient || await getWriteClient();
  let fees;
  try {
    fees = await client.estimateTransactionFeesForWrite({
      address: CFG.contract, functionName, args,
    });
  } catch (err) {
    console.warn('fee estimation failed, letting the SDK decide', err);
  }
  return client.writeContract({ address: CFG.contract, functionName, args, fees });
}

async function getWriteClient() {
  if (!state.account) throw new Error('Connect a wallet first.');
  if (state.writeClient) return state.writeClient;
  const mod = await import(CFG.sdk).catch((err) => {
    throw new Error('Could not load genlayer-js from the CDN: ' + (err?.message || err));
  });
  const chain = (mod.chains && mod.chains.studionet) || mod.studionet;
  if (!chain) throw new Error('genlayer-js did not expose the studionet chain preset.');
  const client = mod.createClient({ chain, account: state.account, provider: window.ethereum });
  await ensureChain();
  await client.connect('studionet');
  state.writeClient = client;
  state.sdk = mod;
  return client;
}

/* ================================================================ UI pieces */
function toast(message, kind = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + kind;
  el.textContent = message;
  $('toasts').appendChild(el);
  setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .3s'; }, 5200);
  setTimeout(() => el.remove(), 5700);
}

function setBusy(flag) {
  state.busy = flag;
  document.body.style.cursor = flag ? 'progress' : '';
}

function setNet(status, text) {
  const dot = $('netDot');
  dot.className = 'dot' + (status ? ' ' + status : '');
  $('netText').textContent = text;
}

function renderStats(stats) {
  state.stats = stats;
  $('stTotal').textContent = fmtNum(stats.total_bounties);
  $('stActive').textContent = fmtNum(stats.active_bounties);
  $('stSubs').textContent = fmtNum(stats.total_submissions);
  $('stApproved').textContent = fmtNum(stats.total_approvals);
  const rate = stats.total_submissions > 0 ? Math.round((stats.total_approvals / stats.total_submissions) * 100) : 0;
  $('stRate').textContent = `approval rate ${stats.total_submissions > 0 ? rate + '%' : '—'}`;
  $('ownerVal').textContent = shortAddr(stats.owner);
  $('ownerVal').title = stats.owner;
}

function renderBounties(payload) {
  const items = payload.items || [];
  state.bounties = items;
  const list = $('bountyList');
  const filter = state.filter.trim().toLowerCase();
  const shown = filter
    ? items.filter((b) => (b.bounty_id + ' ' + b.title).toLowerCase().includes(filter))
    : items;

  list.innerHTML = '';
  if (!shown.length) {
    $('boardEmpty').hidden = false;
    $('boardEmpty').textContent = items.length
      ? 'No bounties match this filter.'
      : 'No bounties yet. Create the first one with the form on the right.';
    return;
  }
  $('boardEmpty').hidden = true;

  for (const b of shown) {
    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'bounty' + (state.selected === b.bounty_id ? ' active' : '');
    row.dataset.id = b.bounty_id;
    row.innerHTML = `
      <div>
        <div class="bounty-title">${escapeHtml(b.title)}</div>
        <div class="bounty-id">${escapeHtml(b.bounty_id)}</div>
      </div>
      <div class="bounty-meta">
        <span class="count" title="submissions">${fmtNum(b.submission_count)} sub</span>
        <span class="count" title="approved">${fmtNum(b.approval_count)} ok</span>
        <span class="pill ${b.status === 'ACTIVE' ? 'pill-active' : 'pill-closed'}">${escapeHtml(b.status)}</span>
      </div>`;
    row.addEventListener('click', () => selectBounty(b.bounty_id));
    list.appendChild(row);
  }

  const current = state.selected && items.find((b) => b.bounty_id === state.selected);
  if (!current && state.selected) $('detailPanel').hidden = true;
  renderBountyOptions();
}

function renderBountyOptions() {
  for (const sel of [$('sBounty'), $('lBounty')]) {
    if (!sel) continue;
    const previous = sel.value;
    sel.innerHTML = '';
    if (!state.bounties.length) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = 'No bounties on chain yet';
      sel.appendChild(opt);
      continue;
    }
    for (const b of state.bounties) {
      const opt = document.createElement('option');
      opt.value = b.bounty_id;
      opt.textContent = `${b.bounty_id} — ${b.title.length > 42 ? b.title.slice(0, 42) + '…' : b.title}`;
      if (b.status !== 'ACTIVE') opt.textContent += ' (closed)';
      sel.appendChild(opt);
    }
    if (previous && state.bounties.some((b) => b.bounty_id === previous)) sel.value = previous;
  }
}

async function selectBounty(id) {
  state.selected = id;
  document.querySelectorAll('.bounty').forEach((el) => el.classList.toggle('active', el.dataset.id === id));
  try {
    const bounty = await contract.bounty(id);
    if (!bounty || !bounty.found) { toast('Bounty not found on chain.', 'err'); return; }
    $('detailPanel').hidden = false;
    $('detailTitle').textContent = bounty.title;
    $('detailId').textContent = bounty.bounty_id;
    $('detailCreator').textContent = bounty.creator;
    $('detailCreator').title = bounty.creator;
    $('detailStatus').innerHTML = `<span class="pill ${bounty.status === 'ACTIVE' ? 'pill-active' : 'pill-closed'}">${escapeHtml(bounty.status)}</span>`;
    $('detailCounts').textContent = `${fmtNum(bounty.submission_count)} / ${fmtNum(bounty.approval_count)}`;
    $('detailCriteria').textContent = bounty.criteria;
    $('btnCloseBounty').hidden = !(state.account && bounty.creator.toLowerCase() === state.account.toLowerCase() && bounty.status === 'ACTIVE');
    $('detailPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    toast('Could not read the bounty: ' + describeRpcError(err), 'err');
  }
}

function useInForms() {
  if (!state.selected) return;
  $('sBounty').value = state.selected;
  $('lBounty').value = state.selected;
  $('sProof').focus();
  toast('Bounty selected for the forms.', 'ok');
}

function renderSubmission(sub, meta = {}) {
  const body = $('submissionBody');
  $('submissionPanel').hidden = false;
  if (!sub || !sub.found) {
    body.innerHTML = `
      <div class="verdict pending"><span class="verdict-badge">NO RECORD</span>
        <p class="verdict-reason">This participant has no submission recorded for <span class="mono">${escapeHtml(meta.bountyId || '')}</span>.
        It may not have signed a transaction yet, or the transaction has not been decided.</p></div>`;
    return;
  }
  const approved = sub.decision === 'APPROVED';
  body.innerHTML = `
    <div class="verdict ${approved ? 'approved' : 'rejected'}">
      <span class="verdict-badge">${escapeHtml(sub.decision)}</span>
      <p class="verdict-reason">${escapeHtml(sub.reason || 'no reason recorded')}</p>
    </div>
    <dl class="result-grid">
      <div class="result-cell"><dt>Bounty</dt><dd class="mono">${escapeHtml(sub.bounty_id)}</dd></div>
      <div class="result-cell"><dt>Participant</dt><dd class="mono">${escapeHtml(sub.participant)}</dd></div>
      <div class="result-cell"><dt>Attempts</dt><dd>${fmtNum(sub.attempts)}</dd></div>
      <div class="result-cell"><dt>Proof URL</dt><dd>${sub.has_url ? 'yes' : 'none'}</dd></div>
    </dl>
    ${meta.note ? `<p class="form-note">${escapeHtml(meta.note)}</p>` : ''}`;
  $('submissionPanel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/* ================================================================== refresh */
async function refreshAll({ silent = false } = {}) {
  if (state.busy) return;
  setBusy(true);
  try {
    const started = nowMs();
    const [stats, payload] = await Promise.all([contract.stats(), contract.listBounties()]);
    $('latency').textContent = `${Math.round(nowMs() - started)} ms`;
    renderStats(stats);
    renderBounties(payload);
    $('lastSync').textContent = fmtTime(new Date());
    setNet('ok', 'Studionet · 61999');
  } catch (err) {
    setNet('bad', 'RPC unreachable');
    if (!silent) toast('Live read failed: ' + describeRpcError(err), 'err');
    console.error(err);
  } finally {
    setBusy(false);
  }
}

/* =================================================================== modal */
const modalSteps = () => Array.from(document.querySelectorAll('#modalBody .tx-steps li'));

function openModal(title, bodyHtml, footHtml = '') {
  $('modalTitle').textContent = title;
  $('modalBody').innerHTML = bodyHtml;
  $('modalFoot').innerHTML = footHtml;
  $('modal').hidden = false;
}
function closeModal() { $('modal').hidden = true; }
function setStep(index, cls) {
  const li = modalSteps()[index];
  if (li) li.className = cls;
}
function txStepsHtml(labels) {
  return `<ol class="tx-steps">${labels.map((l) => `<li><span class="tick"></span><div>${escapeHtml(l)}</div></li>`).join('')}</ol>`;
}

/* tracking a transaction and its consensus outcome */
async function waitForReceipt(hash, { timeoutMs = 180000 } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const receipt = await rpc('eth_getTransactionReceipt', [hash]);
      if (receipt && receipt.blockNumber) return receipt;
    } catch { /* not indexed yet */ }
    if (Date.now() - started > timeoutMs) throw new Error('The transaction was sent but no receipt appeared in time.');
    await sleep(2500);
  }
}

async function waitForEffect(check, { timeoutMs = 180000, what = 'state' } = {}) {
  const started = Date.now();
  for (;;) {
    try {
      const value = await check();
      if (value) return value;
    } catch { /* still settling */ }
    if (Date.now() - started > timeoutMs) throw new Error(`Timed out waiting for the ${what} to land on chain.`);
    await sleep(3000);
  }
}

/* ================================================================= actions */
async function handleCreate(event) {
  event.preventDefault();
  const bountyId = $('cId').value.trim();
  const title = $('cTitle').value.trim();
  const criteria = $('cCriteria').value.trim();
  const problems = [];
  if (!bountyId) problems.push('bounty id is required');
  if (bountyId.length > CFG.limit.id) problems.push(`bounty id must be ≤ ${CFG.limit.id} chars`);
  if (title.length < 3) problems.push('title needs at least 3 characters');
  if (title.length > CFG.limit.titleMax) problems.push(`title must be ≤ ${CFG.limit.titleMax} chars`);
  if (criteria.length < CFG.limit.criteriaMin) problems.push('criteria need at least 10 characters');
  if (criteria.length > CFG.limit.criteriaMax) problems.push(`criteria must be ≤ ${CFG.limit.criteriaMax} chars`);
  if (state.bounties.some((b) => b.bounty_id === bountyId)) problems.push('that bounty id already exists on chain');
  if (problems.length) { toast(problems[0], 'err'); return; }
  if (!state.account) { toast('Connect a wallet to create a bounty on-chain.', 'err'); return; }

  openModal('Create bounty', txStepsHtml(['Sign in your wallet', 'Transaction sent to Studionet', 'Validators record the bounty']), '');
  try {
    setStep(0, 'active');
    const hash = await sendWrite('create_bounty', [bountyId, title, criteria]);
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note">Transaction hash</p><p class="hash">${escapeHtml(String(hash))}</p>
      <p><a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="${CFG.explorer}/tx/${encodeURIComponent(String(hash))}">Open in explorer</a></p>`);
    setStep(0, 'done');
    setStep(1, 'done');
    setStep(2, 'active');
    await waitForReceipt(String(hash));
    await waitForEffect(async () => {
      const bounty = await contract.bounty(bountyId, 'decided');
      return bounty && bounty.found ? bounty : null;
    }, { what: 'bounty' });
    setStep(2, 'done');
    closeModal();
    toast(`Bounty "${bountyId}" is on-chain.`, 'ok');
    $('formCreate').reset();
    updateCounters();
    state.selected = bountyId;
    await refreshAll();
  } catch (err) {
    setStep(modalSteps().findIndex((li) => li.className === 'active'), 'failed');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note" style="color:var(--rose)">${escapeHtml(err?.message || String(err))}</p>`);
    toast(err?.message || 'The create transaction failed.', 'err');
  }
}

async function handleSubmitProof(event) {
  event.preventDefault();
  const bountyId = $('sBounty').value;
  const proofText = $('sProof').value.trim();
  const proofUrl = $('sUrl').value.trim();
  const problems = [];
  if (!bountyId) problems.push('pick a bounty');
  if (proofText.length < CFG.limit.proofMin) problems.push(`proof text needs at least ${CFG.limit.proofMin} characters`);
  if (proofText.length > CFG.limit.proofMax) problems.push(`proof text must be ≤ ${CFG.limit.proofMax} chars`);
  if (proofUrl && !/^https?:\/\//i.test(proofUrl)) problems.push('proof URL must start with http:// or https://');
  if (proofUrl.length > CFG.limit.urlMax) problems.push(`proof URL must be ≤ ${CFG.limit.urlMax} chars`);
  if (problems.length) { toast(problems[0], 'err'); return; }
  if (!state.account) { toast('Connect a wallet to send the proof transaction.', 'err'); return; }

  openModal('Submit proof', txStepsHtml([
    'Sign in your wallet',
    'Transaction sent to Studionet',
    'Leader evaluates, validators agree',
    'Verdict written on-chain',
  ]), '');
  try {
    setStep(0, 'active');
    const hash = await sendWrite('submit_and_verify_proof', [bountyId, proofText, proofUrl]);
    setStep(0, 'done');
    setStep(1, 'active');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note">Transaction hash</p><p class="hash">${escapeHtml(String(hash))}</p>
      <p><a class="btn btn-ghost btn-sm" target="_blank" rel="noopener" href="${CFG.explorer}/tx/${encodeURIComponent(String(hash))}">Open in explorer</a></p>`);
    await waitForReceipt(String(hash));
    setStep(1, 'done');
    setStep(2, 'active');
    const sub = await waitForEffect(async () => {
      const s = await contract.submission(bountyId, state.account, 'decided');
      return s && s.found ? s : null;
    }, { what: 'verdict' });
    setStep(2, 'done');
    setStep(3, 'done');
    closeModal();
    renderSubmission(sub, { bountyId, note: `Signed by ${state.account} · tx ${shortHash(String(hash))}` });
    toast(`Consensus verdict: ${sub.decision}`, sub.decision === 'APPROVED' ? 'ok' : '');
    await refreshAll({ silent: true });
  } catch (err) {
    const active = modalSteps().findIndex((li) => li.className === 'active');
    setStep(active < 0 ? 0 : active, 'failed');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note" style="color:var(--rose)">${escapeHtml(err?.message || String(err))}</p>`);
    toast(err?.message || 'The proof transaction failed.', 'err');
  }
}

async function handleSimulate() {
  const bountyId = $('sBounty').value;
  const proofText = $('sProof').value.trim();
  const proofUrl = $('sUrl').value.trim();
  if (!bountyId) { toast('Pick a bounty first.', 'err'); return; }
  if (proofText.length < CFG.limit.proofMin) { toast(`Proof text needs at least ${CFG.limit.proofMin} characters.`, 'err'); return; }
  if (proofUrl && !/^https?:\/\//i.test(proofUrl)) { toast('Proof URL must start with http:// or https://', 'err'); return; }

  const btn = $('btnSimulate');
  btn.disabled = true;
  const started = Date.now();
  openModal('Simulated verdict', `
    <p class="form-note">Running the contract's non-deterministic evaluation in leader mode through
    <span class="mono">gen_call</span>. Nothing is written to storage and no wallet is needed.</p>
    <ol class="tx-steps">
      <li class="active"><span class="tick"></span><div>Leader fetches the proof and asks the evaluator model</div></li>
      <li><span class="tick"></span><div>Verdict returned to this page</div></li>
    </ol>
    <p class="elapsed" id="simElapsed">0s</p>`, '');
  const ticker = setInterval(() => {
    const el = $('simElapsed');
    if (el) el.textContent = `${Math.round((Date.now() - started) / 1000)}s`;
  }, 1000);
  try {
    const verdict = await simulateSubmit(bountyId, proofText, proofUrl);
    clearInterval(ticker);
    setStep(0, 'done');
    setStep(1, 'done');
    const approved = verdict?.decision === 'APPROVED';
    $('modalBody').insertAdjacentHTML('beforeend', `
      <div class="verdict ${approved ? 'approved' : 'rejected'}">
        <span class="verdict-badge">${escapeHtml(verdict?.decision || 'UNKNOWN')}</span>
        <p class="verdict-reason">${escapeHtml(verdict?.reason || '')}</p>
      </div>
      <p class="form-note">Simulation only · state not written · ${Math.round((Date.now() - started) / 1000)}s</p>`);
    $('modalFoot').innerHTML = `<button class="btn btn-ghost btn-sm" type="button" id="simClose">Close</button>`;
    $('simClose').addEventListener('click', closeModal);
  } catch (err) {
    clearInterval(ticker);
    setStep(0, 'failed');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note" style="color:var(--rose)">${escapeHtml(describeRpcError(err))}</p>`);
    toast('Simulation failed: ' + describeRpcError(err), 'err');
  } finally {
    btn.disabled = false;
  }
}

async function handleLookup(event) {
  event.preventDefault();
  const bountyId = $('lBounty').value;
  const participant = $('lAddr').value.trim();
  if (!bountyId) { toast('Pick a bounty first.', 'err'); return; }
  if (!isAddress(participant)) { toast('Enter a 0x… 20-byte address.', 'err'); return; }
  setBusy(true);
  try {
    const sub = await contract.submission(bountyId, participant);
    renderSubmission(sub, { bountyId, note: 'Read with get_submission() at finalized state.' });
  } catch (err) {
    toast('Lookup failed: ' + describeRpcError(err), 'err');
  } finally {
    setBusy(false);
  }
}

async function handleCloseBounty() {
  if (!state.selected || !state.account) return;
  openModal('Close bounty', txStepsHtml(['Sign in your wallet', 'Transaction sent', 'Bounty marked CLOSED']), '');
  try {
    setStep(0, 'active');
    const hash = await sendWrite('close_bounty', [state.selected]);
    setStep(0, 'done'); setStep(1, 'done'); setStep(2, 'active');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="hash">${escapeHtml(String(hash))}</p>`);
    await waitForReceipt(String(hash));
    await waitForEffect(async () => {
      const b = await contract.bounty(state.selected, 'decided');
      return b && b.status === 'CLOSED' ? b : null;
    }, { what: 'status change' });
    setStep(2, 'done');
    closeModal();
    toast('Bounty closed.', 'ok');
    await refreshAll({ silent: true });
    await selectBounty(state.selected);
  } catch (err) {
    setStep(0, 'failed');
    $('modalBody').insertAdjacentHTML('beforeend', `<p class="form-note" style="color:var(--rose)">${escapeHtml(err?.message || String(err))}</p>`);
    toast(err?.message || 'Closing the bounty failed.', 'err');
  }
}

/* ================================================================ counters */
function updateCounters() {
  $('cCriteriaCount').textContent = `${$('cCriteria').value.length} / 1000`;
  $('sProofCount').textContent = `${$('sProof').value.length} / 4000`;
}

/* ==================================================================== init */
function wireLinks() {
  const addrUrl = `${CFG.explorer}/address/${CFG.contract}`;
  $('linkExplorer').href = addrUrl;
  $('linkRepo').href = CFG.repo;
  $('heroContract').href = addrUrl;
  $('footAddr').href = addrUrl;
  $('footRepo').href = CFG.repo;
  $('footExplorer').href = addrUrl;
  $('copyAddr').textContent = shortAddr(CFG.contract);
  $('copyAddr').title = CFG.contract;
}

function wireEvents() {
  $('btnConnect').addEventListener('click', connectWallet);
  $('btnConnect2').addEventListener('click', connectWallet);
  $('btnRefresh').addEventListener('click', () => refreshAll());
  $('formCreate').addEventListener('submit', handleCreate);
  $('formSubmit').addEventListener('submit', handleSubmitProof);
  $('btnSimulate').addEventListener('click', handleSimulate);
  $('formLookup').addEventListener('submit', handleLookup);
  $('btnUseBounty').addEventListener('click', useInForms);
  $('btnCloseBounty').addEventListener('click', handleCloseBounty);
  $('btnCloseDetail').addEventListener('click', () => { state.selected = null; $('detailPanel').hidden = true; document.querySelectorAll('.bounty').forEach((el) => el.classList.remove('active')); });
  $('btnCloseSubmission').addEventListener('click', () => { $('submissionPanel').hidden = true; });
  $('modalClose').addEventListener('click', closeModal);
  $('modal').addEventListener('click', (e) => { if (e.target === $('modal')) closeModal(); });
  $('search').addEventListener('input', (e) => { state.filter = e.target.value; renderBounties({ items: state.bounties }); });
  $('cCriteria').addEventListener('input', updateCounters);
  $('sProof').addEventListener('input', updateCounters);
  $('copyAddr').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(CFG.contract); toast('Contract address copied.', 'ok'); }
    catch { toast(CFG.contract); }
  });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeModal(); });

  if (walletAvailable()) {
    window.ethereum.on?.('accountsChanged', (accounts) => {
      state.account = accounts && accounts[0] ? accounts[0] : null;
      state.writeClient = null;
      refreshWalletUI();
    });
    window.ethereum.on?.('chainChanged', (chainId) => {
      state.chainOk = String(chainId).toLowerCase() === CFG.chainIdHex.toLowerCase();
      refreshWalletUI();
    });
  }
}

async function init() {
  wireLinks();
  wireEvents();
  updateCounters();
  $('lAddr').value = CFG.studioAccount;
  setNet('', 'connecting…');

  if (walletAvailable()) {
    try {
      const accounts = await window.ethereum.request({ method: 'eth_accounts' });
      if (accounts && accounts.length) {
        state.account = accounts[0];
        const chainId = await window.ethereum.request({ method: 'eth_chainId' });
        state.chainOk = String(chainId).toLowerCase() === CFG.chainIdHex.toLowerCase();
      }
    } catch { /* ignore silent connect failures */ }
  }
  await refreshWalletUI();
  await refreshAll();
  setInterval(() => { if (!document.hidden && !state.busy) refreshAll({ silent: true }); }, 45000);
}

init();
