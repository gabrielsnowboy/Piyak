(() => {
  'use strict';

  // =====================================================================
  //  Piyak — private chat, 2 people or a group (up to 8)
  //
  //  How groups work: the creator's device is the hub. Every member has
  //  one direct, end-to-end encrypted connection to the creator, and the
  //  creator's device passes messages and files on to everyone else.
  //  No server ever sees or stores a message.
  // =====================================================================

  // ---- Settings ----
  // Extra backup relay from your own Cloudflare Worker (optional). Leave '' if you don't have one.
  const RELAY_URL = '';
  // Free public backup relay on ports 80/443 (Metered Open Relay "static auth"): no account, no cost.
  // Its address and secret are published openly by Metered for apps to use.
  const OPEN_RELAY_HOST = 'staticauth.openrelay.metered.ca';
  const OPEN_RELAY_SECRET = 'openrelayprojectsecret';
  const ID_PREFIX = 'piyak-v2-';          // v2 = group-capable protocol (older versions can't join)
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
  const CODE_LEN = 6;
  const HEARTBEAT_MS = 2000;                     // how often we ping
  const TIMEOUT_MS = 30000;                      // no sign of life for this long = gone
  const JOIN_TIMEOUT_MS = 20000;                 // to reach the creator
  const APPROVAL_TIMEOUT_MS = 3 * 60 * 1000;     // waiting to be let in
  const MAX_LEN = 2000;
  const MAX_NAME = 24;
  const MAX_GROUP = 8;
  const FILE_GRACE_MS = 15000;                   // Read once: files stay at least 15 s after you've seen them
  const MAX_VOICE_MS = 5 * 60 * 1000;            // voice messages: up to 5 minutes
  const MAX_VOICE_BYTES = 10 * 1024 * 1024;
  const VOICE_TYPES = /^audio\/(mp4|webm|ogg|mpeg|aac|x-m4a)$/;
  const CHUNK_BYTES = 64 * 1024;                 // 64 KB pieces on the file channel
  const HIGH_WATER = 8 * 1024 * 1024;            // pause sending when 8 MB is queued (Chrome refuses past 16 MB)…
  const LOW_WATER = 2 * 1024 * 1024;             // …and resume once it drops to 2 MB
  const ASK_BYTES = 50 * 1024 * 1024;            // 2-person: files bigger than this must be accepted first
  const MAX_MEMORY_BYTES = 1024 * 1024 * 1024;   // 2-person: largest file kept in memory
  const MAX_STREAM_BYTES = 100 * 1024 * 1024 * 1024; // 2-person: cap when saving straight to Downloads
  const GROUP_MAX_FILE = 250 * 1024 * 1024;      // groups: files go through the creator's memory
  const PREVIEW_TYPES = /^(image\/(png|jpeg|gif|webp|bmp|avif)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp3|ogg|wav|webm|aac|mp4|x-m4a|flac))$/;

  // ---- State (lives only in this tab's memory) ----
  let peer = null;
  let role = null;            // 'host' (creator / hub) | 'guest'
  let code = null;
  let groupMode = false;
  let maxPeople = 2;
  let myId = '';              // my member id in this chat
  let myName = '';
  let hostId = '';            // the creator's member id
  let members = new Map();    // memberId -> { name }
  let links = new Map();      // connection id -> link (creator: one per member; guest: just the creator)
  let connected = false;      // the chat is live
  let ended = false;
  let heartbeatTimer = null;
  let joinTimer = null;
  let typingTimer = null;
  let lastTypingSent = 0;
  let objectUrls = [];        // blob: URLs to revoke on wipe
  let session = 0;            // bumps on every wipe so old transfers stop
  let pendingJobs = 0;        // my files queued or sending

  // Chat timer + "alone" mode + shared settings (the creator's device keeps the truth)
  let deadline = 0;           // local time (ms) when the chat closes; 0 = no timer
  let timerOption = 0;        // minutes chosen in the menu
  let timerTick = null;
  let lockBy = '';            // member id of whoever locked the timer ('' = unlocked)
  let onceMode = false;       // Read once
  let alone = false;          // the others are gone, but the timer keeps this chat open
  let leaveWhenDone = false;  // leave automatically once our files finish sending
  let leaving = false;        // I chose to leave — ignore the connection closing behind me

  // Read once bookkeeping (creator only): who has read what
  let readMap = new Map();    // message id -> { from, seq, recipients:Set, readers:Set }
  let lastSeqBy = new Map();  // member id -> seq of their latest message
  let seqCounter = 0;

  // ---- Elements ----
  const $ = (id) => document.getElementById(id);
  const screens = ['home', 'waiting', 'joining', 'chat', 'ended'];
  const messagesEl = $('messages');
  const inputEl = $('msg-input');

  function show(name) {
    screens.forEach(s => $('screen-' + s).classList.toggle('active', s === name));
  }

  function toast(text) {
    const t = $('toast');
    t.textContent = text;
    t.classList.add('show');
    clearTimeout(toast._t);
    toast._t = setTimeout(() => t.classList.remove('show'), 2200);
  }

  function makeCode() {
    const nums = new Uint32Array(CODE_LEN);
    crypto.getRandomValues(nums);
    return Array.from(nums, n => CODE_CHARS[n % CODE_CHARS.length]).join('');
  }

  function cleanCode(v) {
    return (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
  }

  function cleanName(v) {
    return String(v || '').replace(/[\u0000-\u001f\u007f<>]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  }

  function newId() {
    const a = new Uint32Array(2); crypto.getRandomValues(a);
    return a[0].toString(36) + a[1].toString(36);
  }

  function validId(id) {
    return typeof id === 'string' && /^[a-z0-9]{1,32}$/.test(id) ? id : '';
  }

  const isHub = () => role === 'host';

  // ---- Connection paths: PeerJS's defaults, plus your Cloudflare relay on port 443 if set up ----
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' }
  ];
  let relayCache = null;     // { servers, at } — short-lived relay passwords, kept only in memory
  // Standard "TURN REST" password: username = expiry time, password = HMAC-SHA1 of it with the shared secret
  async function openRelayServers() {
    try {
      const username = (Math.floor(Date.now() / 1000) + 24 * 3600) + ':piyak';
      const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(OPEN_RELAY_SECRET), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
      const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(username)));
      const credential = btoa(String.fromCharCode(...sig));
      return [{
        urls: [
          `turn:${OPEN_RELAY_HOST}:80`, `turn:${OPEN_RELAY_HOST}:80?transport=tcp`,
          `turn:${OPEN_RELAY_HOST}:443`, `turn:${OPEN_RELAY_HOST}:443?transport=tcp`
        ],
        username, credential
      }];
    } catch (e) { return []; }
  }

  async function getBackupRelay() {
    if (relayCache && Date.now() - relayCache.at < 6 * 60 * 60 * 1000) return relayCache.servers;
    const open = await openRelayServers();
    if (!RELAY_URL) { relayCache = { servers: open, at: Date.now() }; return open; }
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 4000);
    try {
      const r = await fetch(RELAY_URL, { cache: 'no-store', signal: ctl.signal });
      if (!r.ok) return [];
      const data = await r.json();
      const servers = (Array.isArray(data.iceServers) ? data.iceServers : [])
        .map((s) => ({
          urls: [].concat(s.urls || []).filter((u) => typeof u === 'string' && /^(stun|turns?):/.test(u) && !/:53\b/.test(u)),
          username: typeof s.username === 'string' ? s.username : undefined,
          credential: typeof s.credential === 'string' ? s.credential : undefined
        }))
        .filter((s) => s.urls.length);
      relayCache = { servers: [...open, ...servers], at: Date.now() };
      return relayCache.servers;
    } catch (e) { return open; } finally { clearTimeout(t); }
  }
  async function peerOpts() {
    const backup = await getBackupRelay();
    return backup.length ? { debug: 0, config: { iceServers: [...ICE_SERVERS, ...backup] } } : { debug: 0 };
  }
  const chatLive = () => connected && !alone;

  // Names: "You" for me; in 2-person chats the other person is just "They"
  function nameOf(id) {
    if (id === myId) return 'You';
    const m = members.get(id);
    return m && m.name ? m.name : (groupMode ? 'Someone' : 'They');
  }
  function whoDid(id) { return id === myId ? 'You' : (groupMode ? nameOf(id) : 'They'); }
  const NAME_COLORS = ['#8cc4ff', '#ffb27a', '#9be39b', '#e7a6ff', '#ffd36e', '#7fe0d6', '#ff9b9e', '#c4c8ff'];
  function colorOf(id) {
    let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    return NAME_COLORS[h % NAME_COLORS.length];
  }

  // ---- Wipe everything ----
  function wipeConversation() {
    cancelRecording();
    messagesEl.querySelectorAll('.msg.voice').forEach((v) => { if (v._audio) { try { v._audio.pause(); v._audio.removeAttribute('src'); } catch (e) {} v._audio = null; } });
    readObserver.disconnect(); onScreen.clear(); clearTimeout(sweepTimer);
    session++;                                        // stops any file still sending
    links.forEach((l) => resetLinkTransfers(l));
    updateWakeLock();
    objectUrls.forEach(u => URL.revokeObjectURL(u));  // free every shared file
    objectUrls = [];
    readMap = new Map(); lastSeqBy = new Map(); seqCounter = 0;
    messagesEl.replaceChildren();   // remove every message from the page
    inputEl.value = '';
    $('file-input').value = '';
    $('typing').textContent = '';
    $('safety-code').textContent = '···';
  }

  function teardown() {
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    clearTimeout(joinTimer); joinTimer = null;
    clearTimeout(typingTimer); typingTimer = null;
    links.forEach((l) => closeLink(l));
    links = new Map();
    if (peer) { try { peer.destroy(); } catch (e) {} }
    peer = null;
    connected = false;
    code = null; role = null; groupMode = false; maxPeople = 2;
    myId = ''; hostId = ''; members = new Map();
    clearInterval(timerTick); timerTick = null;
    deadline = 0; timerOption = 0; lockBy = ''; onceMode = false;
    alone = false; leaveWhenDone = false; pendingJobs = 0; leaving = false;
    resetChatChrome();
  }

  function endChat(title, reason) {
    if (ended) return;
    ended = true;
    wipeConversation();
    teardown();
    $('ended-title').textContent = title;
    $('ended-reason').textContent = reason;
    show('ended');
  }

  function failToHome(message) {
    teardown();
    wipeConversation();
    $('home-err').textContent = message || '';
    $('name-form').hidden = true;
    show('home');
  }

  // =====================================================================
  //  Links (one per direct connection)
  // =====================================================================
  function makeLink(c) {
    const link = {
      lid: newId(), conn: c, open: false, member: '', pending: false, name: '',
      fileCh: null, chunkBytes: CHUNK_BYTES, rx: null, incoming: new Map(), outgoing: new Map(),
      sendChain: Promise.resolve(), lastSeen: Date.now(), safety: '', goneRetries: 0, approvalEl: null
    };
    links.set(link.lid, link);
    return link;
  }

  function linkSend(link, obj) {
    if (link && link.conn && link.conn.open) {
      try { link.conn.send(obj); return true; } catch (e) {}
    }
    return false;
  }

  const memberLinks = () => [...links.values()].filter((l) => l.member && l.open);
  const hubLink = () => memberLinks()[0] || null;     // a guest's only link

  // Send to everyone I'm connected to (creator: all members; guest: the creator)
  function broadcast(obj, exceptLink) {
    let ok = false;
    for (const l of memberLinks()) if (l !== exceptLink) ok = linkSend(l, obj) || ok;
    return ok;
  }

  function resetLinkTransfers(l) {
    l.outgoing.forEach((o) => { o.part.cancelled = true; if (o.part.answer) o.part.answer('cancel'); });
    l.outgoing = new Map();
    l.incoming.forEach((f) => closeStream(f.stream, false));
    l.incoming = new Map();
    if (l.rx) { closeStream(l.rx.stream, false); l.rx.parts = null; l.rx = null; }
    l.sendChain = Promise.resolve();
  }

  function closeLink(l) {
    resetLinkTransfers(l);
    if (l.fileCh) { try { l.fileCh.close(); } catch (e) {} l.fileCh = null; }
    if (l.conn) { try { l.conn.close(); } catch (e) {} }
    l.open = false;
  }

  function wireLink(link) {
    const c = link.conn;
    c.on('open', () => {
      if (ended) return;
      link.open = true;
      link.lastSeen = Date.now();
      setupFileChannel(link);
      computeSafety(c).then((s) => { link.safety = s; onSafetyReady(link); });
      if (isHub()) onGuestConnected(link);
      startHeartbeat();
    });
    c.on('data', (d) => onLinkData(link, d));
    c.on('close', () => linkGone(link, 'left'));
    c.on('error', () => linkGone(link, 'lost'));
  }

  function startHeartbeat() {
    if (heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      for (const l of [...links.values()]) {
        if (!l.open) continue;
        linkSend(l, { t: 'ping' });
        if (Date.now() - l.lastSeen > TIMEOUT_MS) linkGone(l, 'lost');
      }
    }, HEARTBEAT_MS);
  }

  // =====================================================================
  //  Creator: start a chat (2 people) or a group
  // =====================================================================
  async function startHost(attempt = 0) {
    const people = Math.min(MAX_GROUP, Math.max(2, Number($('people-select').value) || 2));
    const name = cleanName($('host-name').value);
    if (people > 2 && !name) { $('home-err').textContent = 'Enter your name so the group knows who you are.'; $('host-name').focus(); return; }
    teardown();
    ended = false;
    role = 'host';
    groupMode = people > 2;
    maxPeople = people;
    myId = newId(); hostId = myId; myName = groupMode ? name : '';
    members.set(myId, { name: myName });
    code = makeCode();
    $('host-code').textContent = '······';
    $('wait-err').textContent = '';
    setHostStatus('Getting a code…', true);
    show('waiting');

    const myCode = code;
    const opts = await peerOpts();
    if (role !== 'host' || code !== myCode || ended) return;    // cancelled meanwhile
    peer = new Peer(ID_PREFIX + code, opts);

    peer.on('open', () => {
      $('host-code').textContent = code;
      if (groupMode) {
        if (!connected) enterChat();          // groups: the creator starts chatting straight away
      } else {
        setHostStatus('Waiting for the other person to join…', true);
      }
    });

    peer.on('connection', (c) => {
      const link = makeLink(c);
      wireLink(link);
    });

    peer.on('disconnected', () => {
      // Lost the matchmaking server — get back on while people may still join
      if (peer && !peer.destroyed && (groupMode || !connected)) {
        try { peer.reconnect(); } catch (e) {}
      }
    });

    peer.on('error', (err) => {
      if (connected) return; // connections handle their own failures
      if (err.type === 'unavailable-id' && attempt < 5) { startHost(attempt + 1); return; }
      setHostStatus('', false);
      $('wait-err').textContent = friendlyError(err);
    });
  }

  function setHostStatus(text, spinning) {
    const s = $('host-status');
    s.replaceChildren();
    if (spinning) { const sp = document.createElement('div'); sp.className = 'spinner'; s.appendChild(sp); }
    const span = document.createElement('span'); span.textContent = text; s.appendChild(span);
  }

  const seatsTaken = () => 1 + memberLinks().length;               // creator + members
  const pendingCount = () => [...links.values()].filter((l) => l.pending).length;

  // A device connected to the creator
  function onGuestConnected(link) {
    if (!groupMode && (connected || pendingCount() > 0)) {
      linkSend(link, { t: 'busy' }); setTimeout(() => closeLink(link), 400); links.delete(link.lid); return;
    }
    if (groupMode && seatsTaken() >= maxPeople) {
      linkSend(link, { t: 'busy', group: true }); setTimeout(() => closeLink(link), 400); links.delete(link.lid); return;
    }
    link.pending = true;
    linkSend(link, { t: 'hello', mode: groupMode ? 'group' : 'pair', max: maxPeople });
    if (!groupMode) setHostStatus('Someone is joining…', true);
    link.pendingTimer = setTimeout(() => { if (link.pending) { closeLink(link); removeApprovalCard(link); links.delete(link.lid); } }, APPROVAL_TIMEOUT_MS);
  }

  // The joining device sent its name
  function onJoinRequest(link, d) {
    if (!link.pending || link.name) return;
    link.name = groupMode ? (cleanName(d.name) || 'Guest') : '';
    if (!groupMode) { approveGuest(link); return; }        // 2-person: the code is the invitation
    if (seatsTaken() >= maxPeople) { linkSend(link, { t: 'busy', group: true }); setTimeout(() => closeLink(link), 400); return; }
    showApprovalCard(link);
    playSound('join');
  }

  function approveGuest(link) {
    if (!link.pending || !link.open) return;
    if (groupMode && seatsTaken() >= maxPeople) { toast('The group is full'); return; }
    clearTimeout(link.pendingTimer);
    link.pending = false;
    link.member = newId();
    members.set(link.member, { name: link.name });
    removeApprovalCard(link);
    if (!groupMode) {
      // 2-person chat is now complete: stop listening for anyone else
      if (peer && !peer.disconnected) { try { peer.disconnect(); } catch (e) {} }
      enterChat();
    }
    linkSend(link, {
      t: 'welcome', you: link.member, host: myId, mode: groupMode ? 'group' : 'pair', max: maxPeople,
      roster: rosterList(), state: currentState('', true)
    });
    if (groupMode) {
      broadcast({ t: 'joined', id: link.member, name: link.name }, link);
      broadcastRoster();
      addSystem(`👋 ${link.name} joined`);
      updateGroupUi();
    }
    if (!groupMode && link.safety) onSafetyReady(link);
  }

  function denyGuest(link) {
    linkSend(link, { t: 'denied' });
    removeApprovalCard(link);
    setTimeout(() => { closeLink(link); links.delete(link.lid); }, 400);
  }

  function showApprovalCard(link) {
    const el = document.createElement('div');
    el.className = 'sys join-request';
    const text = document.createElement('div');
    text.append('🙋 ');
    const b = document.createElement('b'); b.textContent = link.name; text.appendChild(b);
    text.append(' wants to join');
    const codeLine = document.createElement('div');
    codeLine.className = 'join-code-line';
    codeLine.textContent = link.safety ? `Their safety code: ${link.safety}` : 'Checking safety code…';
    const row = document.createElement('div'); row.className = 'join-actions';
    const yes = document.createElement('button'); yes.type = 'button'; yes.className = 'btn-primary'; yes.textContent = 'Let in';
    const no = document.createElement('button'); no.type = 'button'; no.className = 'btn-ghost'; no.textContent = 'Deny';
    yes.addEventListener('click', () => approveGuest(link));
    no.addEventListener('click', () => denyGuest(link));
    row.append(yes, no);
    el.append(text, codeLine, row);
    el._codeLine = codeLine;
    link.approvalEl = el;
    messagesEl.appendChild(el);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function removeApprovalCard(link) {
    if (link.approvalEl) { link.approvalEl.remove(); link.approvalEl = null; }
  }

  function rosterList() {
    return [...members.entries()].map(([id, m]) => ({ id, name: m.name, host: id === hostId }));
  }
  function broadcastRoster() {
    broadcast({ t: 'roster', roster: rosterList(), max: maxPeople });
    updateGroupUi();
  }

  // Creator: remove a member
  function removeMember(memberId) {
    const link = memberLinks().find((l) => l.member === memberId);
    if (!link) return;
    link.removing = true;
    linkSend(link, { t: 'removed' });
    setTimeout(() => linkGone(link, 'removed'), 300);
  }

  // =====================================================================
  //  Guest: join with a code
  // =====================================================================
  async function joinChat(theCode) {
    teardown();
    ended = false;
    role = 'guest';
    code = theCode;
    $('home-err').textContent = '';
    $('joining-code').textContent = code;
    $('join-status').textContent = 'Connecting…';
    $('name-form').hidden = true;
    $('join-safety').hidden = true;
    show('joining');

    const opts = await peerOpts();
    if (role !== 'guest' || code !== theCode || ended) return;  // cancelled meanwhile
    peer = new Peer(opts);

    peer.on('open', () => {
      $('join-status').textContent = 'Finding the chat…';
      const link = makeLink(peer.connect(ID_PREFIX + code, { reliable: true }));
      wireLink(link);
      joinTimer = setTimeout(() => {
        if (!connected) failToHome('Couldn’t connect. Check the code — or if you’re on work or guest Wi-Fi, it may be blocking chats (tap “Check this network”).');
      }, JOIN_TIMEOUT_MS);
    });

    peer.on('error', (err) => {
      if (connected) return;
      if (err.type === 'peer-unavailable') failToHome('No chat found with that code. Check it and try again.');
      else failToHome(friendlyError(err));
    });
  }

  // The creator said hello: tells us if this is a 2-person chat or a group
  function onHello(link, d) {
    if (isHub() || connected) return;
    clearTimeout(joinTimer);
    if (d.mode === 'group') {
      groupMode = true;
      maxPeople = Math.min(MAX_GROUP, Math.max(3, Number(d.max) || 3));
      $('join-status').textContent = 'This is a group chat';
      $('name-form').hidden = false;
      setTimeout(() => $('guest-name').focus(), 50);
      if (link.safety) onSafetyReady(link);
      joinTimer = setTimeout(() => { if (!connected) failToHome('Nobody let you in. Ask the creator to try again.'); }, APPROVAL_TIMEOUT_MS);
    } else {
      linkSend(link, { t: 'join' });
      $('join-status').textContent = 'Connecting…';
    }
  }

  function onWelcome(link, d) {
    if (isHub() || connected) return;
    clearTimeout(joinTimer);
    myId = validId(d.you); hostId = validId(d.host);
    if (!myId || !hostId) return;
    groupMode = d.mode === 'group';
    maxPeople = groupMode ? Math.min(MAX_GROUP, Math.max(3, Number(d.max) || 3)) : 2;
    link.member = hostId;
    link.pending = false;
    applyRoster(d.roster);
    enterChat();
    if (d.state) applyState(d.state);
    if (link.safety) onSafetyReady(link);
  }

  function applyRoster(list) {
    if (!Array.isArray(list)) return;
    const next = new Map();
    for (const m of list.slice(0, MAX_GROUP)) {
      const id = validId(m && m.id);
      if (id) next.set(id, { name: cleanName(m.name) || (id === hostId ? 'Creator' : 'Guest') });
    }
    if (myId && !next.has(myId)) next.set(myId, { name: myName });
    members = next;
    updateGroupUi();
  }

  function friendlyError(err) {
    switch (err && err.type) {
      case 'browser-incompatible': return 'This browser doesn’t support direct connections. Try Chrome, Edge, Firefox or Safari.';
      case 'network':
      case 'server-error':
      case 'socket-error':
      case 'socket-closed': return 'Couldn’t reach Piyak’s connection server. Work or guest Wi-Fi often blocks it — try mobile data, or tap “Check this network”.';
      case 'webrtc': return 'This network is blocking the connection. Try mobile data, or tap “Check this network”.';
      default: return 'Something went wrong. Please try again.';
    }
  }

  // =====================================================================
  //  Entering the chat screen
  // =====================================================================
  let welcomeEl = null;
  function enterChat() {
    connected = true;
    if (location.search) history.replaceState(null, '', location.pathname);
    wipeConversation();
    resetChatChrome();
    playSound('join');
    welcomeEl = document.createElement('div');
    welcomeEl.className = 'sys welcome';
    welcomeEl.textContent = groupMode
      ? '🔒 Group chat · end-to-end encrypted · nothing is stored'
      : '🔒 Connected · end-to-end encrypted · nothing is stored';
    if (groupMode && isHub()) {
      const line = document.createElement('div');
      line.className = 'safety-line';
      line.textContent = `Share the code — you’ll approve each person (up to ${maxPeople} people including you)`;
      welcomeEl.appendChild(line);
    }
    messagesEl.appendChild(welcomeEl);
    updateGroupUi();
    show('chat');
    setTimeout(() => inputEl.focus(), 50);
    startHeartbeat();
  }

  // Safety code for a connection is ready
  function onSafetyReady(link) {
    if (!link.safety) return;
    if (link.approvalEl && link.approvalEl._codeLine) link.approvalEl._codeLine.textContent = `Their safety code: ${link.safety} — ask them to read theirs out`;
    if (!isHub() && !connected && groupMode) {
      $('join-safety').hidden = false;
      $('join-safety').textContent = `Your safety code: ${link.safety} — the creator sees it with your request`;
    }
    if (!connected || !link.member) return;
    if (groupMode && isHub()) { updateGroupUi(); return; }   // creator sees each member's code in the member list
    if (link._safetyShown) return;
    link._safetyShown = true;
    $('safety-code').textContent = link.safety;
    const line = document.createElement('div');
    line.className = 'safety-line';
    line.append('Safety code ');
    const b2 = document.createElement('b'); b2.textContent = link.safety; line.appendChild(b2);
    line.append(groupMode ? ' — the creator should see the same number for you' : ' — the other person should see the same number');
    (welcomeEl && welcomeEl.isConnected ? welcomeEl : messagesEl).appendChild(line);
  }

  // =====================================================================
  //  Incoming data on a link
  // =====================================================================
  function onLinkData(link, d) {
    if (!d || typeof d !== 'object' || typeof d.t !== 'string') return;
    link.lastSeen = Date.now();
    const t = d.t;
    if (t === 'ping') return;

    // ---- before you're in ----
    if (isHub() && link.pending) {
      if (t === 'join') onJoinRequest(link, d);
      return;                                            // nothing else from people not yet let in
    }
    if (!isHub()) {
      if (t === 'hello') { onHello(link, d); return; }
      if (t === 'welcome') { onWelcome(link, d); return; }
      if (t === 'busy') { failToHome(d.group ? 'That group is full.' : 'That chat already has two people in it.'); return; }
      if (t === 'denied') { failToHome('The creator didn’t let you in.'); return; }
      if (!connected) return;
    }
    if (isHub() && !link.member) return;

    // Who is this from? The creator stamps the sender on everything it passes along.
    const from = isHub() ? link.member : (validId(d.from) || hostId);

    switch (t) {
      case 'msg': {
        const id = validId(d.id);
        if (!id || typeof d.text !== 'string' || !d.text.length) return;
        const text = d.text.slice(0, MAX_LEN);
        clearTyping();
        addMessage(text, false, id, from);
        playSound('message');
        if (isHub()) { broadcast({ t: 'msg', id, text, from }, link); hubRegister(id, from); }
        break;
      }
      case 'typing':
        showTyping(from);
        if (isHub()) broadcast({ t: 'typing', from }, link);
        break;
      case 'read':                                         // Read once receipts (creator only)
        if (isHub()) hubNoteRead(validId(d.id), from);
        break;
      case 'erase':                                        // decided by the creator
        if (!isHub()) { const id = validId(d.id); if (id) eraseById(id); }
        break;
      case 'set':                                          // a member wants to change a setting
        if (isHub()) hubApplySetting(from, d, link);
        break;
      case 'state':
        if (!isHub()) applyState(d);
        break;
      case 'roster':
        if (!isHub()) applyRoster(d.roster);
        break;
      case 'joined':
        if (!isHub() && validId(d.id)) addSystem(`👋 ${cleanName(d.name) || 'Someone'} joined`);
        break;
      case 'left':
        if (!isHub() && validId(d.id)) {
          const n = cleanName(d.name) || 'Someone';
          addSystem(d.why === 'removed' ? `🚫 ${n} was removed` : d.why === 'lost' ? `📶 ${n} lost connection` : `🚪 ${n} left`);
          members.delete(d.id);
          playSound('leave');
        }
        break;
      case 'removed':
        if (!isHub()) endChat('You were removed', 'The creator removed you from the group. The chat was erased from this device.');
        break;
      case 'offer': onOffer(link, d); break;
      case 'accept': case 'decline': case 'too-big': case 'stop':
        onFileControl(link, d); break;
      case 'file-cancel':
        onFileCancelControl(link, d); break;
      case 'leaving-after':
        addSystem(groupMode ? `${nameOf(from)} will leave once their files finish sending` : 'They’ll leave once their files finish sending');
        if (isHub()) broadcast({ t: 'leaving-after', from }, link);
        break;
      case 'bye':
        linkGone(link, 'left');
        break;
    }
  }

  // =====================================================================
  //  Someone's connection ended
  // =====================================================================
  function linkGone(link, why) {
    if (!links.has(link.lid)) return;
    if (ended || leaving) return;
    // Not yet let in → just drop it
    if (!link.member) {
      clearTimeout(link.pendingTimer);
      removeApprovalCard(link);
      closeLink(link); links.delete(link.lid);
      if (!isHub() && !connected && why !== 'removed') failToHome('The connection closed before you got in.');
      return;
    }
    // If a file is still arriving on this link, give its last pieces a moment to land
    if (link.rx && !link.rx.dropped && link.conn && link.conn.open && link.goneRetries < 5) {
      link.goneRetries++;
      setTimeout(() => linkGone(link, why), 1000);
      return;
    }
    if (link.removing) why = 'removed';
    if (isHub() && groupMode) {
      // A member left the group — everyone else keeps chatting
      const name = nameOf(link.member);
      const memberId = link.member;
      failLinkTransfers(link, `${name} left`);
      closeLink(link); links.delete(link.lid);
      members.delete(memberId);
      addSystem(why === 'removed' ? `🚫 You removed ${name}` : why === 'lost' ? `📶 ${name} lost connection` : `🚪 ${name} left`);
      playSound('leave');
      broadcast({ t: 'left', id: memberId, name, why });
      broadcastRoster();
      hubCheckErase();
      if (peer && peer.disconnected && !peer.destroyed) { try { peer.reconnect(); } catch (e) {} }   // a seat is free again
      return;
    }
    // 2-person chat partner gone, or a group's creator gone
    const title = groupMode
      ? (why === 'lost' ? 'Lost connection to the creator' : 'The creator ended the group')
      : (why === 'lost' ? 'Connection lost' : 'The other person left');
    const reason = groupMode
      ? 'The group has ended and the conversation was erased.'
      : (why === 'lost' ? 'The other device stopped responding, so the chat was closed and erased.' : 'The chat has ended and the whole conversation was erased.');
    playSound('leave');
    if (deadline > Date.now()) goAlone(title);
    else endChat(title, reason);
  }

  function failLinkTransfers(link, text) {
    link.outgoing.forEach((o) => { if (!o.part.cancelled) { o.part.cancelled = true; if (o.part.answer) o.part.answer('cancel'); } });
    link.incoming.forEach((f) => { closeStream(f.stream, false); markFailed(f.ui, text); });
    link.incoming = new Map();
    if (link.rx && !link.rx.dropped) { closeStream(link.rx.stream, false); markFailed(link.rx.ui, 'Incomplete — ' + text); }
    link.rx = null;
  }

  // Keep the conversation readable (and files saveable) until the timer runs out
  function goAlone(title) {
    alone = true;
    connected = false;
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    links.forEach((l) => failLinkTransfers(l, 'the other person left'));
    links.forEach((l) => closeLink(l));
    links = new Map();
    pendingJobs = 0; updateWakeLock();
    if (peer) { try { peer.destroy(); } catch (e) {} }
    peer = null;
    clearTyping();

    $('chat-state').textContent = title;
    $('head-dot').classList.add('off');
    $('btn-leave').textContent = 'Erase now';
    $('timer-select').disabled = true;
    $('timer-lock').disabled = true;
    $('once-toggle').disabled = true;
    inputEl.disabled = true; inputEl.placeholder = groupMode ? 'The group has ended' : 'The other person left';
    $('btn-attach').disabled = true; $('btn-send').disabled = true; $('btn-mic').disabled = true;
    cancelRecording();
    updateGroupUi();
    const el = document.createElement('div');
    el.className = 'sys alone';
    el.textContent = `${title}. You can still read this chat and save any files until ${clockTime(deadline)}. Then everything is erased.`;
    messagesEl.appendChild(el);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function resetChatChrome() {
    $('chat-state').textContent = groupMode ? 'Group' : 'Connected';
    $('head-dot').classList.remove('off');
    $('btn-leave').textContent = groupMode && isHub() ? 'End group' : groupMode ? 'Leave group' : 'Leave & erase';
    const sel = $('timer-select'); sel.disabled = false; sel.value = '0';
    updateLockUi();
    const once = $('once-toggle'); once.disabled = false; once.setAttribute('aria-pressed', 'false'); once.textContent = '🔥 Read once: Off';
    inputEl.disabled = false; inputEl.placeholder = window.matchMedia('(pointer: fine)').matches ? 'Type a message or drop files here…' : 'Type a message…';
    $('btn-attach').disabled = false; $('btn-send').disabled = false; $('btn-mic').disabled = false;
    updateTimerText();
    updateGroupUi();
  }

  // Group bar: code (creator), member count, members button
  function updateGroupUi() {
    const bar = $('group-bar');
    bar.hidden = !groupMode || !(connected || alone);
    $('safety-chip').hidden = groupMode && isHub();
    if (!groupMode) return;
    const count = isHub() ? seatsTaken() : members.size;
    $('member-count').textContent = `${count}/${maxPeople}`;
    $('chat-state').textContent = alone ? $('chat-state').textContent : `Group · ${count} of ${maxPeople}`;
    $('group-code-wrap').hidden = !isHub() || alone;
    $('btn-group-copy').hidden = !isHub() || alone;
    $('btn-group-share').hidden = !isHub() || alone;
    $('group-code').textContent = code || '';
    if (isHub()) $('group-full').hidden = count < maxPeople;
    else $('group-full').hidden = true;
  }

  function showMembers() {
    const list = document.createElement('div');
    list.className = 'member-list';
    const entries = isHub()
      ? [[myId, { name: myName }], ...memberLinks().map((l) => [l.member, { name: l.name, safety: l.safety }])]
      : [...members.entries()];
    for (const [id, m] of entries) {
      const row = document.createElement('div'); row.className = 'member-row';
      const nm = document.createElement('span'); nm.className = 'member-name';
      nm.style.color = id === myId ? '' : colorOf(id);
      nm.textContent = (id === myId ? (m.name || 'You') + ' (you)' : m.name) + (id === hostId ? ' · creator' : '');
      row.appendChild(nm);
      if (isHub() && id !== myId) {
        const sc = document.createElement('span'); sc.className = 'member-code'; sc.textContent = m.safety ? 'code ' + m.safety : '';
        const rm = document.createElement('button'); rm.type = 'button'; rm.className = 'file-btn member-remove'; rm.textContent = 'Remove';
        rm.addEventListener('click', () => { $('dialog').hidden = true; removeMember(id); });
        row.append(sc, rm);
      }
      list.appendChild(row);
    }
    const n = isHub() ? seatsTaken() : members.size;
    showDialog(`Members · ${n} of ${maxPeople}`,
      isHub() ? 'Each member’s safety code should match the one on their screen.' : 'Your safety code with the creator is shown at the top of the chat.',
      [{ label: 'Close', value: 'stay' }], list);
  }

  // =====================================================================
  //  Leaving
  // =====================================================================
  function leave() {
    if (alone) {
      showDialog('Erase this chat now?', 'All messages and files will be erased from this device.', [
        { label: 'Erase now', value: 'now', danger: true },
        { label: 'Keep until the timer ends', value: 'stay' }
      ]).then((c) => { if (c === 'now') endChat('Chat erased', 'You erased the conversation.'); });
      return;
    }
    const othersKeep = deadline > Date.now();
    let title = 'Leave the chat?', keepText, leaveLabel = 'Leave & erase';
    if (groupMode && isHub()) {
      title = 'End the group?';
      leaveLabel = 'End group';
      keepText = othersKeep
        ? `You’ll leave and the group ends. The others can still read it until ${clockTime(deadline)}, then it’s erased.`
        : 'The group ends and the conversation is erased for everyone.';
    } else if (groupMode) {
      title = 'Leave the group?';
      leaveLabel = 'Leave group';
      keepText = 'The chat is erased from this device. Everyone else keeps chatting.';
    } else {
      keepText = othersKeep
        ? `The chat will stay open for the other person until ${clockTime(deadline)}, then be erased.`
        : 'The conversation will be erased for both of you.';
    }
    if (pendingJobs > 0 && !leaveWhenDone) {
      const autoTimer = !othersKeep && !(lockBy && lockBy !== myId) && !(groupMode && !isHub());
      const options = [
        { label: autoTimer ? 'Finish sending, then leave (keeps chat open 10 more min for them)' : 'Finish sending, then leave', value: 'after', primary: true },
        { label: 'Leave now (stops the files)', value: 'now', danger: true },
        { label: 'Stay', value: 'stay' }
      ];
      showDialog('Files are still sending', groupMode ? 'If you leave now, the others won’t get the rest of your files.' : 'If you leave now, the other person won’t get the rest of your files.', options).then((choice) => {
        if (choice === 'now') leaveNow();
        else if (choice === 'after') startLeaveWhenDone(autoTimer);
      });
      return;
    }
    if (leaveWhenDone) {
      showDialog('Leave now instead?', 'You’re set to leave when your files finish sending.', [
        { label: 'Leave now', value: 'now', danger: true },
        { label: 'Keep waiting', value: 'stay' }
      ]).then((c) => { if (c === 'now') leaveNow(); });
      return;
    }
    showDialog(title, keepText, [
      { label: leaveLabel, value: 'now', danger: true },
      { label: 'Stay', value: 'stay' }
    ]).then((c) => { if (c === 'now') leaveNow(); });
  }

  function leaveNow() {
    if (!connected) { endChat('You left the chat', 'The conversation was erased on this device.'); return; }
    const kept = deadline > Date.now();
    for (const l of memberLinks()) {
      linkSend(l, { t: 'bye' });
      try { if (l.fileCh && l.fileCh.readyState === 'open') l.fileCh.send(JSON.stringify({ t: 'bye' })); } catch (e) {}
    }
    let reason;
    if (groupMode && !isHub()) reason = 'The chat was erased from this device. The others are still chatting.';
    else if (groupMode) reason = kept ? `The group has ended. The others can still read it until ${clockTime(deadline)}.` : 'The group has ended and was erased for everyone.';
    else reason = kept ? `The conversation was erased on this device. The other person can still see it until ${clockTime(deadline)}.` : 'The conversation was erased on both devices.';
    const title = groupMode && isHub() ? 'You ended the group' : groupMode ? 'You left the group' : 'You left the chat';
    leaving = true;
    // short delay so the goodbye gets out before the connection closes
    setTimeout(() => endChat(title, reason), leaveWhenDone ? 1500 : 150);
  }

  function startLeaveWhenDone(autoTimer) {
    if (autoTimer) requestSetting({ what: 'timer', option: 10 });   // give them time to save the files
    leaveWhenDone = true;
    broadcast({ t: 'leaving-after', from: myId });
    addSystem('You’ll leave once your files finish sending — keep Piyak open');
    $('btn-leave').textContent = 'Leaving after send…';
    checkLeaveWhenDone();
  }

  function checkLeaveWhenDone() {
    if (leaveWhenDone && connected && pendingJobs === 0) leaveNow();
  }

  // =====================================================================
  //  Shared settings (timer, lock, Read once) — the creator's device decides
  // =====================================================================
  function clockTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function optionLabel(min) {
    const o = [...$('timer-select').options].find((x) => Number(x.value) === min);
    return o ? o.textContent : min + ' min';
  }

  // I changed something in the bar
  function requestSetting(req) {
    if (!chatLive()) return;
    if (isHub()) hubApplySetting(myId, req, null);
    else linkSend(hubLink(), Object.assign({ t: 'set' }, req));
  }

  function currentState(what, quiet) {
    return {
      t: 'state', what, quiet: !!quiet,
      option: timerOption, ms: deadline ? Math.max(1000, deadline - Date.now()) : 0,
      lockBy, once: onceMode
    };
  }

  function hubApplySetting(by, req, fromLink) {
    const what = req.what;
    const reject = () => { if (fromLink) linkSend(fromLink, currentState('', true)); else applyState(currentState('', true)); };
    let s;
    if (what === 'timer') {
      if (lockBy && lockBy !== by) { reject(); return; }       // locked by someone else
      const min = Number(req.option);
      if (![0, 10, 30, 60, 240, 1440].includes(min)) { reject(); return; }
      s = currentState('timer'); s.option = min; s.ms = min * 60 * 1000;
    } else if (what === 'lock') {
      if (lockBy && lockBy !== by) { reject(); return; }       // only the person who locked it can unlock it
      s = currentState('lock'); s.lockBy = req.locked ? by : '';
    } else if (what === 'once') {
      s = currentState('once'); s.once = !!req.on;
    } else return;
    s.by = by;
    s.byName = by === hostId ? (myName || '') : nameOf(by);
    applyState(s);
    // everyone else gets it (the requester too — that's their confirmation)
    for (const l of memberLinks()) linkSend(l, s);
  }

  // The creator told us the current settings
  function applyState(s) {
    if (!s || typeof s !== 'object') return;
    const min = Number(s.option), ms = Number(s.ms);
    const by = validId(s.by);
    if (by && !members.has(by) && s.byName) members.set(by, { name: cleanName(s.byName) });
    // timer
    if (Number.isFinite(min) && Number.isFinite(ms) && ms >= 0 && ms <= 24 * 60 * 60 * 1000 + 60000) {
      const changed = min !== timerOption || (s.what === 'timer');
      timerOption = min;
      deadline = ms > 0 ? Date.now() + ms : 0;
      $('timer-select').value = String(min);
      clearInterval(timerTick); timerTick = null;
      if (deadline) timerTick = setInterval(checkDeadline, 1000);
      updateTimerText();
      if (s.what === 'timer' && !s.quiet && changed) {
        addSetting('timer', deadline
          ? `⏱ ${whoDid(by)} set a ${optionLabel(min)} timer · closes ${clockTime(deadline)}`
          : `⏱ ${whoDid(by)} turned the timer off`);
      }
    }
    // lock
    const newLock = validId(s.lockBy);
    if (newLock !== lockBy) {
      lockBy = newLock;
      if (!s.quiet && s.what === 'lock') {
        addSetting('lock', lockBy ? `🔒 ${whoDid(lockBy)} locked the timer` : `🔓 ${whoDid(by)} unlocked the timer`);
      }
    }
    updateLockUi();
    // Read once
    const on = !!s.once;
    if (on !== onceMode) {
      onceMode = on;
      const btn = $('once-toggle');
      btn.setAttribute('aria-pressed', String(on));
      btn.textContent = on ? '🔥 Read once: On' : '🔥 Read once: Off';
      if (!s.quiet && s.what === 'once') addSetting('once', `🔥 ${whoDid(by)} turned ${on ? 'on' : 'off'} Read once`);
      if (on) { markVisibleAsRead(); scheduleSweep(); if (isHub()) hubCheckErase(); }
    } else {
      $('once-toggle').setAttribute('aria-pressed', String(onceMode));
    }
  }

  function updateLockUi() {
    const box = $('timer-lock'), label = $('timer-lock-label'), wrap = $('lock-wrap');
    const mine = lockBy && lockBy === myId, theirs = lockBy && lockBy !== myId;
    box.checked = !!lockBy;
    box.disabled = !!theirs || alone;
    label.textContent = theirs ? (groupMode ? `Locked by ${nameOf(lockBy)}` : 'Locked by them') : mine ? 'Locked' : 'Lock';
    wrap.classList.toggle('locked', !!lockBy);
    wrap.classList.toggle('theirs', !!theirs);
    $('timer-select').disabled = !!theirs || alone;
    $('timer-select').title = theirs ? 'Someone else locked the timer' : '';
  }

  function updateTimerText() {
    const el = $('timer-left');
    if (!deadline) { el.textContent = groupMode ? 'Ends when the creator leaves' : 'Ends when anyone leaves'; return; }
    const left = Math.max(0, deadline - Date.now());
    const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), sec = Math.floor((left % 60000) / 1000);
    const mmss = (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
    el.textContent = `Closes ${clockTime(deadline)} · ${mmss} left`;
  }

  function checkDeadline() {
    if (!deadline) return;
    if (Date.now() >= deadline) {
      if (connected) broadcast({ t: 'bye' });
      endChat('Time’s up', 'The chat timer ran out, so the conversation was erased.');
      return;
    }
    updateTimerText();
  }
  // Phones pause hidden apps — check the clock as soon as we're visible again
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkDeadline(); });

  // ---- Small in-app dialog (replaces confirm()) ----
  function showDialog(title, text, options, bodyEl) {
    return new Promise((resolve) => {
      const wrap = $('dialog');
      $('dialog-title').textContent = title;
      $('dialog-text').textContent = text;
      const body = $('dialog-body');
      body.replaceChildren();
      if (bodyEl) body.appendChild(bodyEl);
      const box = $('dialog-actions');
      box.replaceChildren();
      const finish = (v) => { wrap.hidden = true; resolve(v); };
      for (const o of options) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = o.primary ? 'btn-primary' : o.danger ? 'btn-danger-solid' : 'btn-ghost';
        b.textContent = o.label;
        b.addEventListener('click', () => finish(o.value));
        box.appendChild(b);
      }
      wrap.onclick = (e) => { if (e.target === wrap) finish('stay'); };
      wrap.hidden = false;
    });
  }

  // Closing the app/tab, refreshing or navigating away ends the chat and erases everything on this device
  window.addEventListener('pagehide', () => {
    if (connected) {
      broadcast({ t: 'bye' });
      endChat('Chat ended', 'You closed Piyak, so the conversation was erased.');
    } else if (alone) {
      endChat('Chat ended', 'You closed Piyak, so the conversation was erased.');
    } else {
      teardown();
      wipeConversation();
    }
  });

  // ---- Safety code ----
  // Both ends hash the two encryption-key fingerprints of a connection.
  // If nobody is in the middle, both screens show the same 6 digits.
  async function computeSafety(c) {
    try {
      const pc = c.peerConnection;
      const grab = (desc) => {
        const m = desc && desc.sdp && desc.sdp.match(/a=fingerprint:\S+ ([0-9A-F:]+)/i);
        return m ? m[1].toUpperCase() : '';
      };
      const a = grab(pc.localDescription), b = grab(pc.remoteDescription);
      if (!a || !b || !crypto.subtle) return '';
      const data = new TextEncoder().encode([a, b].sort().join('|'));
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      const num = ((hash[0] << 24) >>> 0) + (hash[1] << 16) + (hash[2] << 8) + hash[3];
      const digits = String(num % 1000000).padStart(6, '0');
      return digits.slice(0, 3) + ' ' + digits.slice(3);
    } catch (e) { return ''; }
  }

  // =====================================================================
  //  Rendering
  // =====================================================================
  function timeNow() {
    return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  // In groups, other people's bubbles show who sent them
  function addSenderLabel(el, from, mine) {
    if (!groupMode || mine || !from) return;
    const n = document.createElement('div');
    n.className = 'msg-from';
    n.style.color = colorOf(from);
    n.textContent = nameOf(from);
    el.prepend(n);
  }

  function addMessage(text, mine, id, from) {
    const el = document.createElement('div');
    el.className = 'msg text ' + (mine ? 'mine' : 'theirs');
    if (id) el.dataset.mid = id;
    if (from) el.dataset.from = from;
    el.dataset.at = String(Date.now());
    el.dataset.final = '1';
    const body = document.createElement('span');
    body.className = 'msg-text';
    body.textContent = text;              // textContent = no HTML injection
    el.appendChild(body);
    addSenderLabel(el, from, mine);
    const t = document.createElement('time');
    t.textContent = timeNow();
    el.appendChild(t);
    messagesEl.appendChild(el);
    messagesEl.scrollTop = messagesEl.scrollHeight;
    if (mine) { el.dataset.seen = '1'; el.dataset.seenAt = String(Date.now()); }   // you've read what you wrote
    readObserver.observe(el);
    scheduleSweep();
  }

  // ---- Notification sounds (off by default, this device only) ----
  // Tones are generated on the fly with the Web Audio API — no sound files, nothing downloaded or saved.
  let soundOn = false;
  let audioCtx = null;
  const lastSoundAt = {};
  const TONES = {
    message: [[880, 0, 0.09], [1320, 0.09, 0.12]],
    file:    [[660, 0, 0.08], [880, 0.08, 0.08], [1175, 0.16, 0.14]],
    join:    [[523, 0, 0.12], [659, 0.1, 0.12], [784, 0.2, 0.22]],
    leave:   [[784, 0, 0.12], [523, 0.12, 0.22]]
  };

  function playSound(kind) {
    if (!soundOn || !audioCtx) return;
    const now = performance.now();
    if (now - (lastSoundAt[kind] || 0) < 250) return;   // don't machine-gun on bursts of the same kind
    lastSoundAt[kind] = now;
    try {
      if (audioCtx.state === 'suspended') audioCtx.resume();
      const t0 = audioCtx.currentTime + 0.01;
      for (const [freq, start, dur] of TONES[kind] || TONES.message) {
        const osc = audioCtx.createOscillator();
        const gain = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        gain.gain.setValueAtTime(0.0001, t0 + start);
        gain.gain.exponentialRampToValueAtTime(0.18, t0 + start + 0.015);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + start + dur);
        osc.connect(gain).connect(audioCtx.destination);
        osc.start(t0 + start);
        osc.stop(t0 + start + dur + 0.02);
      }
    } catch (e) {}
  }

  function setSound(on) {
    soundOn = on;
    if (on && !audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) { soundOn = false; toast('Sounds aren’t supported in this browser'); }
      else audioCtx = new AC();               // created on a tap, so browsers allow it
    }
    document.querySelectorAll('.sound-toggle').forEach((b) => {
      b.setAttribute('aria-pressed', String(soundOn));
      b.textContent = soundOn ? '🔔 Sounds: On' : '🔕 Sounds: Off';
    });
    if (soundOn) { lastSoundAt.message = 0; playSound('message'); }   // quick preview
  }

  // =====================================================================
  //  Read once
  //  A message (text, file or voice) disappears from every screen once
  //    1) everyone it was sent to has read it, and
  //    2) its sender has sent another message after it.
  //  Each device reports what it has read to the creator's device, which decides
  //  and tells everyone to erase. Nothing is reported unless Read once is on.
  // =====================================================================
  const onScreen = new Set();
  const readObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (en.isIntersecting) onScreen.add(en.target); else onScreen.delete(en.target);
    }
    markVisibleAsRead();
  }, { root: messagesEl, threshold: 0.6 });

  function markVisibleAsRead() {
    if (document.visibilityState !== 'visible') return;
    let changed = false;
    onScreen.forEach((el) => {
      if (el.dataset.voice && el.classList.contains('theirs') && !el.dataset.played) return;   // voice counts once played
      if (!el.dataset.seen) { el.dataset.seen = '1'; el.dataset.seenAt = String(Date.now()); changed = true; }
    });
    if (changed) scheduleSweep();
  }
  document.addEventListener('visibilitychange', markVisibleAsRead);

  let sweepTimer = null;
  function scheduleSweep() {
    if (!onceMode) return;
    clearTimeout(sweepTimer);
    sweepTimer = setTimeout(reportReads, 1000);   // a moment to notice the new message first
  }

  // Tell the creator which of other people's messages I've now read
  function reportReads() {
    if (!onceMode) return;
    messagesEl.querySelectorAll('.msg.theirs:not(.vanishing)').forEach((el) => {
      if (el.dataset.reported || !el.dataset.mid) return;
      if (!el.dataset.final || !el.dataset.seen) return;          // never before it's seen / while a file is arriving
      if (el.dataset.voice) { if (!el.dataset.played) return; }   // voice: only once played
      else if (el.classList.contains('file')) {                   // files: at least 15 s to save them
        const wait = (Number(el.dataset.seenAt) || 0) + FILE_GRACE_MS - Date.now();
        if (wait > 0) { setTimeout(scheduleSweep, wait + 50); return; }
      }
      el.dataset.reported = '1';
      if (isHub()) hubNoteRead(el.dataset.mid, myId);
      else linkSend(hubLink(), { t: 'read', id: el.dataset.mid });
    });
  }

  // ---- creator's bookkeeping ----
  function hubRegister(id, from) {
    if (!isHub() || !id || readMap.has(id)) return;
    seqCounter++;
    const recipients = new Set([myId, ...memberLinks().map((l) => l.member)]);
    recipients.delete(from);
    readMap.set(id, { from, seq: seqCounter, recipients, readers: new Set() });
    lastSeqBy.set(from, seqCounter);
    hubCheckErase();
  }

  function hubNoteRead(id, who) {
    const e = id && readMap.get(id);
    if (!e || !who) return;
    e.readers.add(who);
    hubCheckErase();
  }

  function hubCheckErase() {
    if (!isHub() || !onceMode) return;
    const present = new Set([myId, ...memberLinks().map((l) => l.member)]);
    for (const [id, e] of readMap) {
      if (!((lastSeqBy.get(e.from) || 0) > e.seq)) continue;               // sender hasn't sent anything newer
      let allRead = true;
      for (const r of e.recipients) if (present.has(r) && !e.readers.has(r)) { allRead = false; break; }
      if (!allRead) continue;
      readMap.delete(id);
      eraseById(id);
      broadcast({ t: 'erase', id });
    }
  }

  function eraseById(id) {
    const el = messagesEl.querySelector('.msg[data-mid="' + id + '"]');
    if (el) eraseItem(el);
  }

  function fileBecameFinal(el) {
    el.dataset.final = '1';
    if (el.classList.contains('theirs')) {
      delete el.dataset.seen; delete el.dataset.seenAt;   // you need to see the finished file
      markVisibleAsRead();
    }
    scheduleSweep();
  }

  function eraseItem(el) {
    if (el.classList.contains('vanishing')) return;
    if (el._audio) { try { el._audio.pause(); el._audio.removeAttribute('src'); el._audio.load(); } catch (e) {} el._audio = null; }
    if (el._url) { try { URL.revokeObjectURL(el._url); } catch (e) {} objectUrls = objectUrls.filter((u) => u !== el._url); el._url = null; }
    el.classList.add('vanishing');
    readObserver.unobserve(el); onScreen.delete(el);
    // free any file this bubble was holding
    el.querySelectorAll('a[href^="blob:"], img[src^="blob:"], video[src^="blob:"], audio[src^="blob:"]').forEach((n) => {
      const url = n.href || n.src;
      try { URL.revokeObjectURL(url); } catch (e) {}
      objectUrls = objectUrls.filter((u) => u !== url);
      if (n.pause) { try { n.pause(); } catch (e) {} }
    });
    setTimeout(() => { el.replaceChildren(); el.remove(); }, 400);
  }

  // Setting changes (timer, lock, Read once) are gathered into ONE short line.
  // Changes in a row update that line instead of adding new ones; a new line only starts
  // after someone sends a message.
  function addSetting(key, text) {
    let el = messagesEl.lastElementChild;
    if (!el || !el.classList.contains('setting')) {
      el = document.createElement('div');
      el.className = 'sys setting';
      el._parts = new Map();
      messagesEl.appendChild(el);
    }
    el._parts.delete(key);          // move the newest change to the end
    el._parts.set(key, text);
    el.textContent = [...el._parts.values()].join(' · ');
    el.classList.remove('flash'); void el.offsetWidth; el.classList.add('flash');
    if (isNearBottom()) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function addSystem(text) {
    const el = document.createElement('div');
    el.className = 'sys';
    el.textContent = text;
    const stick = isNearBottom();
    messagesEl.appendChild(el);
    if (stick) messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  // =====================================================================
  //  File bubbles
  // =====================================================================
  function formatSize(n) {
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
    return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
  }

  function fileEmoji(mime, name) {
    if (/^image\//.test(mime)) return '🖼️';
    if (/^video\//.test(mime)) return '🎬';
    if (/^audio\//.test(mime)) return '🎵';
    if (/pdf/.test(mime) || /\.pdf$/i.test(name)) return '📕';
    if (/zip|rar|7z|tar|gzip/.test(mime) || /\.(zip|rar|7z|tar|gz)$/i.test(name)) return '🗜️';
    if (/^text\//.test(mime) || /\.(txt|md|csv|json)$/i.test(name)) return '📝';
    return '📄';
  }

  function safeName(name) {
    return String(name || 'file').replace(/[\/\\?%*:|"<>\u0000-\u001f]/g, '_').slice(0, 200) || 'file';
  }

  // Build a file bubble; returns handles to update it
  function addFileBubble({ id, name, size, mime, mine, voice, dur, from }) {
    if (voice) return addVoiceBubble({ id, size, mine, dur, from });
    const el = document.createElement('div');
    el.className = 'msg file ' + (mine ? 'mine' : 'theirs');
    if (id) el.dataset.mid = id;
    if (from) el.dataset.from = from;
    el.dataset.at = String(Date.now());
    if (mine) { el.dataset.seen = '1'; el.dataset.seenAt = String(Date.now()); }

    const row = document.createElement('div'); row.className = 'file-row';
    const icon = document.createElement('div'); icon.className = 'file-icon'; icon.textContent = fileEmoji(mime, name);
    const info = document.createElement('div'); info.className = 'file-info';
    const nm = document.createElement('div'); nm.className = 'file-name'; nm.textContent = name; nm.title = name;
    const meta = document.createElement('div'); meta.className = 'file-meta';
    meta.textContent = formatSize(size) + (mine ? ' · Sending…' : ' · Receiving…');
    info.append(nm, meta);
    const actions = document.createElement('div'); actions.className = 'file-actions';
    row.append(icon, info, actions);

    const bar = document.createElement('div'); bar.className = 'progress';
    const fill = document.createElement('div'); bar.appendChild(fill);
    const preview = document.createElement('div'); preview.className = 'file-preview';
    const t = document.createElement('time'); t.textContent = timeNow();

    el.append(row, bar, preview, t);
    addSenderLabel(el, from, mine);
    const stick = isNearBottom();
    messagesEl.appendChild(el);
    if (stick || mine) messagesEl.scrollTop = messagesEl.scrollHeight;
    readObserver.observe(el);
    scheduleSweep();
    return { el, meta, actions, bar, fill, preview, size };
  }

  function isNearBottom() {
    return messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 80;
  }

  function setProgress(ui, done, total) {
    const of = total || ui.size;
    const pct = of ? Math.min(100, (done / of) * 100) : 100;
    ui.fill.style.width = pct.toFixed(1) + '%';
  }

  function markFailed(ui, text) {
    if (!ui || ui.el.classList.contains('failed')) return;
    ui.el.classList.add('failed');
    fileBecameFinal(ui.el);
    if (ui.meta.isConnected) ui.meta.textContent = (ui.voice ? '' : formatSize(ui.size) + ' · ') + text;
    else { const m = document.createElement('div'); m.className = 'file-meta'; m.textContent = text; ui.el.insertBefore(m, ui.el.lastElementChild); }
    ui.bar.remove();
    ui.actions.replaceChildren();
  }

  // ---- Recording voice messages ----
  // The microphone is only on while you record; it's switched off the moment you stop or cancel.
  let rec = null;
  async function startRecording() {
    if (!chatLive() || rec) return;
    if (groupMode && memberLinks().length === 0) { toast('Nobody else is in the group yet'); return; }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === 'undefined') {
      toast('Voice messages aren’t supported in this browser'); return;
    }
    rec = { starting: true };
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      rec = null;
      toast(e && e.name === 'NotAllowedError' ? 'Microphone blocked — allow it in your browser settings' : 'No microphone found');
      return;
    }
    if (!rec || !chatLive()) { stream.getTracks().forEach((t) => t.stop()); rec = null; return; }
    // MP4/AAC plays on every phone; fall back to WebM/Opus where MP4 recording isn't available
    const types = ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
    const type = types.find((t) => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(t)) || '';
    let mr;
    try { mr = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 48000 } : undefined); }
    catch (e) { stream.getTracks().forEach((t) => t.stop()); rec = null; toast('Couldn’t start recording'); return; }
    const r = { mr, stream, chunks: [], t0: Date.now(), sendIt: false, session };
    rec = r;
    mr.ondataavailable = (e) => { if (e.data && e.data.size && r.chunks) r.chunks.push(e.data); };
    mr.onstop = () => finishRecording(r);
    mr.start(250);
    $('composer').classList.add('recording');
    $('rec-bar').hidden = false;
    $('btn-mic').setAttribute('aria-label', 'Stop and send'); $('btn-mic').title = 'Stop and send';
    $('rec-time').textContent = '0:00';
    r.tick = setInterval(() => {
      const ms = Date.now() - r.t0;
      $('rec-time').textContent = fmtDur(ms);
      if (ms >= MAX_VOICE_MS) stopRecording(true);
    }, 250);
  }

  function stopRecording(sendIt) {
    const r = rec;
    rec = null;
    if (!r || r.starting) return;
    r.sendIt = sendIt;
    r.dur = Date.now() - r.t0;
    clearInterval(r.tick);
    try { if (r.mr.state !== 'inactive') r.mr.stop(); } catch (e) {}
    r.stream.getTracks().forEach((t) => t.stop());     // microphone off
    $('composer').classList.remove('recording');
    $('rec-bar').hidden = true;
    $('btn-mic').setAttribute('aria-label', 'Record a voice message'); $('btn-mic').title = 'Record a voice message';
  }

  function cancelRecording() { if (rec) stopRecording(false); }

  function finishRecording(r) {
    const chunks = r.chunks; r.chunks = null;
    if (!r.sendIt || r.session !== session || !chatLive()) return;
    if (r.dur < 700) { toast('Too short — tap the mic, talk, then tap it again to send'); return; }
    const type = (r.mr.mimeType || 'audio/webm').split(';')[0];
    const ext = type.includes('mp4') ? 'm4a' : type.includes('ogg') ? 'ogg' : 'webm';
    const blob = new Blob(chunks, { type });
    if (blob.size > MAX_VOICE_BYTES) { toast('Voice message too long'); return; }
    queueFiles([new File([blob], 'Voice message.' + ext, { type })], { voice: true, dur: r.dur });
  }

  // ---- Voice message bubble: ▶  ───────  0:12 ----
  function fmtDur(ms) {
    const sec = Math.max(0, Math.round(ms / 1000));
    return Math.floor(sec / 60) + ':' + String(sec % 60).padStart(2, '0');
  }

  function addVoiceBubble({ id, size, mine, dur, from }) {
    const el = document.createElement('div');
    el.className = 'msg file voice ' + (mine ? 'mine' : 'theirs');
    el.dataset.voice = '1';
    if (id) el.dataset.mid = id;
    if (from) el.dataset.from = from;
    el.dataset.at = String(Date.now());
    if (mine) { el.dataset.seen = '1'; el.dataset.seenAt = String(Date.now()); }

    const row = document.createElement('div'); row.className = 'voice-row';
    const play = document.createElement('button');
    play.type = 'button'; play.className = 'voice-play'; play.disabled = true;
    play.setAttribute('aria-label', 'Play voice message'); play.textContent = '▶';
    const track = document.createElement('div'); track.className = 'voice-track';
    const fill = document.createElement('div'); fill.className = 'voice-fill'; track.appendChild(fill);
    const time = document.createElement('span'); time.className = 'voice-time'; time.textContent = dur ? fmtDur(dur) : '…';
    row.append(play, track, time);

    const meta = document.createElement('div'); meta.className = 'file-meta voice-meta';
    meta.textContent = mine ? 'Sending…' : 'Receiving…';
    const actions = document.createElement('div'); actions.className = 'file-actions'; actions.hidden = true;
    const bar = document.createElement('div'); bar.className = 'progress';
    const barFill = document.createElement('div'); bar.appendChild(barFill);
    const preview = document.createElement('div'); preview.hidden = true;
    const t = document.createElement('time'); t.textContent = '🎤 ' + timeNow();

    el.append(row, bar, meta, actions, preview, t);
    addSenderLabel(el, from, mine);
    const stick = isNearBottom();
    messagesEl.appendChild(el);
    if (stick || mine) messagesEl.scrollTop = messagesEl.scrollHeight;
    readObserver.observe(el);
    scheduleSweep();
    return { el, meta, actions, bar, fill: barFill, preview, size, voice: true, dur, play, track, vfill: fill, vtime: time };
  }

  function finishVoiceUi(ui, blobParts, mime, mine) {
    const blob = new Blob(blobParts, { type: VOICE_TYPES.test(mime) ? mime : 'audio/webm' });
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);
    ui.el._url = url;
    ui.bar.remove();
    ui.meta.remove();
    const audio = new Audio();
    audio.preload = 'metadata';
    audio.src = url;
    ui.el._audio = audio;
    const total = () => (ui.dur ? ui.dur / 1000 : (Number.isFinite(audio.duration) ? audio.duration : 0));
    ui.play.disabled = false;

    const markHeard = () => {
      if (mine || ui.el.dataset.played) return;
      ui.el.dataset.played = '1';
      ui.el.dataset.seen = '1';
      ui.el.dataset.seenAt = String(Date.now());
      ui.el.classList.add('heard');
      scheduleSweep();
    };
    ui.play.addEventListener('click', () => {
      if (audio.paused) {
        messagesEl.querySelectorAll('.msg.voice').forEach((v) => { if (v._audio && v._audio !== audio) v._audio.pause(); });
        audio.play().catch(() => toast('Couldn’t play this voice message'));
      } else audio.pause();
    });
    audio.addEventListener('play', () => { ui.play.textContent = '❚❚'; ui.play.setAttribute('aria-label', 'Pause'); });
    audio.addEventListener('pause', () => { ui.play.textContent = '▶'; ui.play.setAttribute('aria-label', 'Play voice message'); });
    audio.addEventListener('timeupdate', () => {
      const d = total();
      const pct = d ? Math.min(1, audio.currentTime / d) : 0;
      ui.vfill.style.width = (pct * 100).toFixed(1) + '%';
      ui.vtime.textContent = fmtDur(audio.currentTime * 1000);
      if (pct >= 0.9) markHeard();
    });
    audio.addEventListener('ended', () => {
      ui.vfill.style.width = '100%';
      ui.vtime.textContent = fmtDur(total() * 1000);
      markHeard();
      setTimeout(() => { ui.vfill.style.width = '0%'; }, 600);
    });
    audio.addEventListener('error', () => {
      // This device can't play that audio format — offer the file instead
      ui.play.disabled = true;
      ui.vtime.textContent = '';
      const note = document.createElement('div');
      note.className = 'file-meta';
      note.append('Can’t play here · ');
      const a = document.createElement('a');
      a.href = url; a.download = 'Voice message.' + (mime.includes('mp4') ? 'm4a' : mime.split('/')[1] || 'audio');
      a.className = 'voice-save'; a.textContent = 'Save it';
      note.appendChild(a);
      ui.el.insertBefore(note, ui.el.lastElementChild);
    });
    fileBecameFinal(ui.el);
  }

  // Show download button + preview once a file is complete
  function finishFileUi(ui, blobParts, name, mime, mine, sentNote) {
    if (ui.voice) { finishVoiceUi(ui, blobParts, mime, mine); return; }
    const previewable = PREVIEW_TYPES.test(mime);
    // Non-preview files are stored as generic data so the browser always downloads them
    // instead of opening them inside the app.
    const blob = new Blob(blobParts, { type: previewable ? mime : 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);

    ui.bar.remove();
    fileBecameFinal(ui.el);
    ui.meta.textContent = formatSize(blob.size) + (mine ? ' · ' + (sentNote || 'Sent') : ' · Received');

    const dl = document.createElement('a');
    dl.className = 'file-btn';
    dl.href = url;
    dl.download = safeName(name);
    dl.textContent = mine ? 'Save' : 'Download';
    ui.actions.replaceChildren(dl);

    if (previewable) {
      const stick = isNearBottom();
      let media;
      if (mime.startsWith('image/')) {
        media = document.createElement('img');
        media.alt = name;
      } else if (mime.startsWith('video/')) {
        media = document.createElement('video');
        media.controls = true; media.playsInline = true; media.preload = 'metadata';
      } else {
        media = document.createElement('audio');
        media.controls = true; media.preload = 'metadata';
      }
      media.src = url;
      media.addEventListener('load', () => { if (stick) messagesEl.scrollTop = messagesEl.scrollHeight; });
      media.addEventListener('loadedmetadata', () => { if (stick) messagesEl.scrollTop = messagesEl.scrollHeight; });
      ui.preview.appendChild(media);
    }
  }

  // =====================================================================
  //  File transfer engine (per connection)
  //  • Files travel on their own data channel (separate from chat), in 64 KB raw pieces.
  //  • 2-person chats: files over 50 MB must be accepted first, and where the browser
  //    supports it they're written straight to Downloads as they arrive.
  //  • Groups: files up to 250 MB go to the creator, who passes them on to everyone.
  // =====================================================================
  function setupFileChannel(link) {
    try {
      const pc = link.conn.peerConnection;
      // "negotiated" = both sides create the same channel id themselves, no extra handshake needed
      const ch = pc.createDataChannel('piyak-files', { negotiated: true, id: 7, ordered: true });
      ch.binaryType = 'arraybuffer';
      ch.bufferedAmountLowThreshold = LOW_WATER;
      ch.onmessage = (e) => onFileChannelMessage(link, e);
      link.fileCh = ch;
      const max = pc.sctp && pc.sctp.maxMessageSize;
      link.chunkBytes = max && max < CHUNK_BYTES ? Math.max(16 * 1024, max) : CHUNK_BYTES;
    } catch (e) { link.fileCh = null; }
  }

  function fileChannelReady(link) {
    return new Promise((resolve, reject) => {
      const ch = link.fileCh;
      if (!ch) return reject(new Error('no channel'));
      if (ch.readyState === 'open') return resolve();
      const t = setTimeout(() => reject(new Error('timeout')), 10000);
      ch.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }

  function waitForDrain(link) {
    return new Promise((resolve) => {
      const ch = link.fileCh;
      if (!ch || ch.readyState !== 'open' || ch.bufferedAmount < HIGH_WATER) return resolve();
      const done = () => { ch.removeEventListener('bufferedamountlow', done); clearInterval(poll); resolve(); };
      ch.addEventListener('bufferedamountlow', done);
      const poll = setInterval(() => { if (!link.fileCh || ch.readyState !== 'open' || ch.bufferedAmount < LOW_WATER) done(); }, 250);
    });
  }

  // ---- Keep the screen awake while a file is moving (phones pause apps when the screen sleeps) ----
  let wakeLock = null;
  let sendingCount = 0;
  async function updateWakeLock() {
    const busy = sendingCount > 0 || [...links.values()].some((l) => l.rx && !l.rx.dropped);
    if (busy && !wakeLock && 'wakeLock' in navigator && document.visibilityState === 'visible') {
      try {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      } catch (e) { wakeLock = null; }
    } else if (!busy && wakeLock) {
      try { await wakeLock.release(); } catch (e) {}
      wakeLock = null;
    }
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') updateWakeLock(); });

  // ---- Progress text with speed + time left ----
  function formatTime(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '';
    if (sec < 60) return Math.max(1, Math.round(sec)) + ' s left';
    if (sec < 3600) return Math.round(sec / 60) + ' min left';
    return (sec / 3600).toFixed(1) + ' h left';
  }
  function trackProgress(ui, done, force) {
    if (ui.voice) { setProgress(ui, done); return; }
    const now = performance.now();
    if (!ui.t0) { ui.t0 = now; ui.lastUi = 0; }
    if (!force && now - ui.lastUi < 200) return;
    ui.lastUi = now;
    setProgress(ui, done);
    const secs = (now - ui.t0) / 1000;
    const speed = secs > 0.3 ? done / secs : 0;
    let text = formatSize(done) + ' of ' + formatSize(ui.size);
    if (speed > 0) text += ' · ' + formatSize(speed) + '/s · ' + formatTime((ui.size - done) / speed);
    ui.meta.textContent = text;
  }

  // Sender side: one bubble, possibly several recipients
  function jobProgress(job, force) {
    const ui = job.ui;
    if (!ui) return;
    const parts = [...job.parts.values()];
    if (parts.length <= 1) { trackProgress(ui, parts[0] ? parts[0].sent : 0, force); return; }
    const now = performance.now();
    if (!force && now - (ui.lastUi || 0) < 200) return;
    ui.lastUi = now;
    const total = ui.size * parts.length;
    const sent = parts.reduce((a, p) => a + p.sent, 0);
    setProgress(ui, sent, total);
    if (!ui.voice) ui.meta.textContent = `${formatSize(ui.size)} · Sending to ${parts.length} · ${Math.floor((sent / total) * 100)}%`;
  }

  function addButton(ui, label, onClick) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'file-btn'; b.textContent = label;
    b.addEventListener('click', onClick);
    ui.actions.appendChild(b);
    return b;
  }

  // ---- Can this browser save straight to Downloads while receiving? ----
  const isAppleWebKit = (() => {
    const ua = navigator.userAgent;
    const iOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    const safari = /^((?!chrome|chromium|crios|fxios|edg|android).)*safari/i.test(ua);
    return iOS || safari;
  })();
  function canStreamToDisk() {
    return !isAppleWebKit && 'serviceWorker' in navigator && !!navigator.serviceWorker.controller &&
      typeof ReadableStream === 'function' && typeof MessageChannel === 'function';
  }

  function openDownloadStream(link, id, name, size) {
    return new Promise((resolve, reject) => {
      const mc = new MessageChannel();
      const timer = setTimeout(() => reject(new Error('service worker did not answer')), 5000);
      mc.port1.onmessage = (e) => {
        const m = e.data || {};
        if (m.t === 'ready') {
          clearTimeout(timer);
          const frame = document.createElement('iframe');
          frame.hidden = true;
          frame.src = 'piyak-dl/' + encodeURIComponent(id) + '/' + encodeURIComponent(name);
          document.body.appendChild(frame);
          resolve({ port: mc.port1, frame });
        } else if (m.t === 'cancelled') {
          // Cancelled from the browser's download list
          if (link.rx && link.rx.id === id && !link.rx.dropped) stopReceiving(link, 'Download cancelled');
        }
      };
      navigator.serviceWorker.controller.postMessage({ t: 'piyak-dl', id, name, size }, [mc.port2]);
    });
  }

  function closeStream(s, ok) {
    if (!s) return;
    try { s.port.postMessage(ok ? { t: 'end' } : { t: 'abort' }); } catch (e) {}
    setTimeout(() => { try { s.port.close(); } catch (e) {} s.frame.remove(); }, ok ? 30000 : 1000);
  }

  // Run sends on one connection one after another
  function queueOnLink(link, fn) {
    const p = link.sendChain.then(fn).catch(() => 'fail');
    link.sendChain = p.then(() => {}, () => {});
    return p;
  }

  // ================= Sending =================
  function queueFiles(fileList, opts = {}) {
    if (!chatLive()) { toast('Not connected'); return; }
    const targets = memberLinks();
    if (targets.length === 0) { toast(groupMode ? 'Nobody else is in the group yet' : 'Not connected'); return; }
    for (const file of fileList) {
      const limit = groupMode ? GROUP_MAX_FILE : MAX_STREAM_BYTES;
      if (file.size > limit) {
        toast(`"${file.name}" is too big (max ${formatSize(limit)}${groupMode ? ' in groups' : ''})`);
        continue;
      }
      const id = newId();
      const mime = (file.type || 'application/octet-stream').split(';')[0].trim().slice(0, 100);
      const voice = !!opts.voice;
      const ui = addFileBubble({ id, name: file.name, size: file.size, mime, mine: true, voice, dur: opts.dur });
      if (!voice) ui.meta.textContent = formatSize(file.size) + ' · Waiting…';
      const job = { id, ui, voice, dur: Math.round(opts.dur || 0), cancelled: false, parts: new Map() };
      const meta = { id, name: safeName(file.name), size: file.size, mime, voice, dur: job.dur, from: myId };
      if (isHub()) hubRegister(id, myId);

      if (!voice) addButton(ui, 'Cancel', () => {
        if (job.cancelled) return;
        job.cancelled = true;
        for (const [lid, part] of job.parts) {
          const l = links.get(lid);
          if (l) linkSend(l, { t: 'file-cancel', id });
          if (part.answer) part.answer('cancel');
        }
        markFailed(ui, 'Cancelled');
      });

      const mySession = session;
      pendingJobs++;
      const runs = targets.map((link) => {
        const part = { lid: link.lid, sent: 0, cancelled: false, answer: null };
        job.parts.set(link.lid, part);
        link.outgoing.set(id, { job, part });
        return queueOnLink(link, () => sendFileTo(link, file, meta, job, part, mySession));
      });
      Promise.all(runs).then((results) => {
        if (mySession !== session) return;
        pendingJobs = Math.max(0, pendingJobs - 1);
        if (!job.cancelled) {
          const ok = results.filter((r) => r === 'ok').length;
          if (ok > 0) finishFileUi(ui, [file], file.name, mime, true, results.length > 1 ? (ok === results.length ? `Sent to ${ok}` : `Sent to ${ok} of ${results.length}`) : 'Sent');
          else {
            const r = results[0];
            markFailed(ui, r === 'declined' ? 'Declined' : r === 'too-big' ? 'Too large for their browser' : r === 'stopped' ? 'Stopped by the other person' : r === 'gone' ? 'Not sent — they left' : 'Failed to send');
          }
        }
        checkLeaveWhenDone();
      });
    }
  }

  // Creator passes a member's finished file on to everyone else
  function relayFile(fromLink, meta, blob) {
    const targets = memberLinks().filter((l) => l !== fromLink);
    if (!targets.length) return;
    const job = { id: meta.id, ui: null, voice: meta.voice, dur: meta.dur, cancelled: false, parts: new Map(), relay: true };
    const mySession = session;
    for (const link of targets) {
      const part = { lid: link.lid, sent: 0, cancelled: false, answer: null };
      job.parts.set(link.lid, part);
      link.outgoing.set(meta.id, { job, part });
      queueOnLink(link, () => sendFileTo(link, blob, meta, job, part, mySession));
    }
  }

  async function sendFileTo(link, file, meta, job, part, mySession) {
    const live = () => !job.cancelled && !part.cancelled && mySession === session && link.open && links.has(link.lid);
    if (!live()) return part.cancelled ? 'stopped' : 'cancel';
    const ch = () => link.fileCh;
    let counted = false;
    try {
      // 2-person chats: big files must be accepted first
      if (!groupMode && file.size > ASK_BYTES && !meta.voice) {
        if (job.ui) job.ui.meta.textContent = formatSize(file.size) + ' · Waiting for the other person to accept…';
        linkSend(link, { t: 'offer', id: meta.id, name: meta.name, size: file.size, mime: meta.mime });
        const answer = await new Promise((res) => { part.answer = res; });
        part.answer = null;
        if (!live()) return 'cancel';
        if (answer !== 'accept') return answer === 'too-big' ? 'too-big' : answer === 'decline' ? 'declined' : 'cancel';
      }

      await fileChannelReady(link);
      if (!live()) return 'cancel';
      sendingCount++; counted = true; updateWakeLock();
      const start = { t: 'start', id: meta.id, name: meta.name, size: file.size, mime: meta.mime };
      if (meta.voice) { start.voice = true; start.dur = meta.dur; }
      if (isHub() && meta.from) start.from = meta.from;            // creator stamps the original sender
      ch().send(JSON.stringify(start));
      if (job.ui) { job.ui.t0 = 0; jobProgress(job, true); }

      const READ = 4 * 1024 * 1024;     // read 4 MB from the file at a time…
      let offset = 0;
      while (offset < file.size) {
        if (!live()) break;
        const block = new Uint8Array(await file.slice(offset, offset + READ).arrayBuffer());
        for (let p = 0; p < block.byteLength; p += link.chunkBytes) {   // …and send it in 64 KB pieces
          if (!live()) break;
          if (ch().bufferedAmount >= HIGH_WATER) await waitForDrain(link);
          if (!live() || !ch() || ch().readyState !== 'open') break;
          ch().send(block.subarray(p, p + link.chunkBytes));
        }
        offset += block.byteLength;
        part.sent = offset;
        jobProgress(job);
      }

      if (!live()) {
        if (ch() && ch().readyState === 'open') ch().send(JSON.stringify({ t: 'cancel', id: meta.id }));
        return part.cancelled ? 'stopped' : 'cancel';
      }
      if (ch().readyState !== 'open') throw new Error('channel closed');
      ch().send(JSON.stringify({ t: 'end', id: meta.id }));
      // wait until everything has actually left this device
      while (ch() && ch().readyState === 'open' && ch().bufferedAmount > 0 && mySession === session) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (mySession !== session) return 'cancel';
      link.outgoing.delete(meta.id);
      return 'ok';
    } catch (e) {
      if (mySession === session && !job.cancelled && link.open) linkSend(link, { t: 'file-cancel', id: meta.id });
      link.outgoing.delete(meta.id);
      return links.has(link.lid) ? 'fail' : 'gone';
    } finally {
      if (counted) { sendingCount = Math.max(0, sendingCount - 1); updateWakeLock(); }
    }
  }

  // Someone answered an offer, or asked us to stop
  function onFileControl(link, d) {
    const o = link.outgoing.get(d.id);
    if (!o) return;
    const { job, part } = o;
    if (d.t === 'accept' || d.t === 'decline' || d.t === 'too-big') {
      if (part.answer) part.answer(d.t === 'accept' ? 'accept' : d.t);
    } else if (d.t === 'stop') {
      if (part.cancelled) return;
      part.cancelled = true;
      if (part.answer) part.answer('cancel');
      link.outgoing.delete(d.id);
      if (job.ui && job.parts.size === 1) markFailed(job.ui, 'Stopped by the other person');
    }
  }

  // ================= Receiving =================
  // 2-person chats: a big file is being offered to us
  function onOffer(link, d) {
    if (groupMode) return;
    if (typeof d.id !== 'string' || link.incoming.has(d.id)) return;
    const size = Number(d.size);
    if (!Number.isFinite(size) || size < 0 || size > MAX_STREAM_BYTES) return;
    const name = safeName(d.name);
    const mime = typeof d.mime === 'string' ? d.mime.slice(0, 100).toLowerCase() : 'application/octet-stream';
    clearTyping();
    const ui = addFileBubble({ id: d.id, name, size, mime, mine: false });
    ui.bar.hidden = true;
    playSound('file');
    const entry = { id: d.id, name, size, mime, ui, accepted: false, mode: null, stream: null };
    link.incoming.set(d.id, entry);

    const streamOk = canStreamToDisk();
    if (!streamOk && size > MAX_MEMORY_BYTES) {
      linkSend(link, { t: 'too-big', id: d.id });
      link.incoming.delete(d.id);
      markFailed(ui, `Too large for this browser (max ${formatSize(MAX_MEMORY_BYTES)} here)`);
      return;
    }
    ui.meta.textContent = formatSize(size) + (streamOk ? ' · Will save straight to Downloads' : ' · Wants to send you this file');

    addButton(ui, streamOk ? 'Save' : 'Accept', async () => {
      if (entry.accepted || !link.incoming.has(d.id)) return;
      entry.accepted = true;
      ui.actions.replaceChildren();
      ui.meta.textContent = formatSize(size) + ' · Starting…';
      entry.mode = 'memory';
      if (streamOk) {
        try { entry.stream = await openDownloadStream(link, d.id, name, size); entry.mode = 'stream'; }
        catch (e) {
          if (size > MAX_MEMORY_BYTES) {
            link.incoming.delete(d.id); linkSend(link, { t: 'too-big', id: d.id });
            markFailed(ui, 'Couldn’t start the download'); return;
          }
        }
      }
      if (!link.incoming.has(d.id)) { closeStream(entry.stream, false); return; } // cancelled meanwhile
      ui.bar.hidden = false;
      addButton(ui, 'Stop', () => stopReceivingId(link, d.id));
      linkSend(link, { t: 'accept', id: d.id });
    });
    addButton(ui, 'Decline', () => {
      link.incoming.delete(d.id);
      linkSend(link, { t: 'decline', id: d.id });
      markFailed(ui, 'Declined');
    });
  }

  function stopReceivingId(link, id) {
    if (link.rx && link.rx.id === id) { stopReceiving(link, 'Stopped'); return; }
    const entry = link.incoming.get(id);
    if (entry) {
      link.incoming.delete(id);
      closeStream(entry.stream, false);
      linkSend(link, { t: 'stop', id });
      markFailed(entry.ui, 'Stopped');
    }
  }

  function stopReceiving(link, text) {
    const rx = link.rx;
    if (!rx || rx.dropped) return;
    linkSend(link, { t: 'stop', id: rx.id });
    closeStream(rx.stream, false);
    markFailed(rx.ui, text);
    rx.parts = null;
    rx.dropped = true;       // ignore the rest of this file's pieces still in flight
    updateWakeLock();
  }

  function onFileChannelMessage(link, e) {
    const d = e.data;
    if (typeof d === 'string') {
      let m; try { m = JSON.parse(d); } catch (err) { return; }
      if (m && m.t === 'bye') { linkGone(link, 'left'); return; }
      if (!m || typeof m.id !== 'string') return;
      if (m.t === 'start') onRxStart(link, m);
      else if (m.t === 'end') onRxEnd(link, m);
      else if (m.t === 'cancel') onRxCancel(link, m);
      return;
    }
    const rx = link.rx;
    if (!(d instanceof ArrayBuffer) || !rx || rx.dropped) return;
    link.lastSeen = Date.now();
    rx.received += d.byteLength;
    if (rx.received > rx.size) { stopReceiving(link, 'Transfer error'); return; }
    if (rx.mode === 'stream') {
      try { rx.stream.port.postMessage(d, [d]); } catch (err) { stopReceiving(link, 'Couldn’t save the file'); return; }
    } else {
      rx.parts.push(new Uint8Array(d));
    }
    trackProgress(rx.ui, rx.received);
  }

  function onRxStart(link, m) {
    if (!chatLive() || (isHub() && !link.member)) { link.rx = { id: m.id, dropped: true }; return; }
    if (link.rx && !link.rx.dropped) {                 // previous file never finished
      markFailed(link.rx.ui, 'Incomplete — try again');
      closeStream(link.rx.stream, false);
    }
    const id = validId(m.id);
    const size = Number(m.size);
    let entry = link.incoming.get(m.id);
    if (entry && !entry.accepted) entry = null;       // started without being accepted → refuse
    if (!entry) {
      const limit = groupMode ? GROUP_MAX_FILE : ASK_BYTES;
      if (!id || !Number.isFinite(size) || size < 0 || size > limit || link.incoming.has(m.id)) {
        link.rx = { id: m.id, dropped: true };        // ignore it
        linkSend(link, { t: 'stop', id: m.id });
        return;
      }
      const name = safeName(m.name);
      const mime = typeof m.mime === 'string' ? m.mime.split(';')[0].trim().slice(0, 100).toLowerCase() : 'application/octet-stream';
      const voice = m.voice === true && VOICE_TYPES.test(mime) && size <= MAX_VOICE_BYTES;
      const dur = Math.min(MAX_VOICE_MS + 5000, Math.max(0, Number(m.dur) || 0));
      const from = isHub() ? link.member : (validId(m.from) || hostId);
      clearTyping();
      const ui = addFileBubble({ id, name, size, mime, mine: false, voice, dur, from });
      entry = { id, name, size, mime, ui, accepted: true, mode: 'memory', stream: null, voice, dur, from };
      if (voice) playSound('message');
      else { addButton(ui, 'Stop', () => stopReceivingId(link, id)); playSound('file'); }
      if (isHub()) hubRegister(id, from);
    }
    link.incoming.delete(m.id);
    link.rx = Object.assign(entry, { received: 0, parts: entry.mode === 'memory' ? [] : null, dropped: false });
    link.rx.ui.t0 = 0;
    trackProgress(link.rx.ui, 0, true);
    updateWakeLock();
  }

  function onRxEnd(link, m) {
    const f = link.rx;
    if (!f || f.id !== m.id) return;
    link.rx = null;
    updateWakeLock();
    if (f.dropped) return;
    if (f.received !== f.size) { markFailed(f.ui, 'Incomplete — try again'); closeStream(f.stream, false); return; }
    if (f.mode === 'stream') {
      closeStream(f.stream, true);
      f.ui.bar.remove();
      f.ui.actions.replaceChildren();
      f.ui.meta.textContent = formatSize(f.size) + ' · Saved to your Downloads';
      fileBecameFinal(f.ui.el);
    } else {
      const blob = new Blob(f.parts, { type: f.mime });
      f.parts = null;
      finishFileUi(f.ui, [blob], f.name, f.mime, false);
      // Groups: the creator passes it on to everyone else
      if (isHub() && groupMode) relayFile(link, { id: f.id, name: f.name, size: f.size, mime: f.mime, voice: f.voice, dur: f.dur, from: f.from }, blob);
    }
  }

  function onRxCancel(link, m) {
    const f = link.rx;
    if (f && f.id === m.id) {
      link.rx = null;
      updateWakeLock();
      if (!f.dropped) { closeStream(f.stream, false); markFailed(f.ui, 'Cancelled by sender'); }
    }
  }

  // Sender cancelled (sent on the chat channel)
  function onFileCancelControl(link, d) {
    const entry = link.incoming.get(d.id);
    if (entry) { link.incoming.delete(d.id); closeStream(entry.stream, false); markFailed(entry.ui, 'Cancelled by sender'); }
    else if (link.rx && link.rx.id === d.id && !link.rx.dropped) {
      closeStream(link.rx.stream, false); markFailed(link.rx.ui, 'Cancelled by sender'); link.rx.dropped = true; updateWakeLock();
    }
    // creator: the sender cancelled — stop passing it on too
    if (isHub() && groupMode) {
      for (const l of memberLinks()) {
        const o = l.outgoing.get(d.id);
        if (o && o.job.relay) { o.part.cancelled = true; linkSend(l, { t: 'file-cancel', id: d.id }); }
      }
    }
  }

  // =====================================================================
  //  Typing indicator
  // =====================================================================
  function showTyping(from) {
    $('typing').textContent = groupMode && from ? `${nameOf(from)} is typing…` : 'Typing…';
    clearTimeout(typingTimer);
    typingTimer = setTimeout(clearTyping, 3000);
  }
  function clearTyping() {
    clearTimeout(typingTimer);
    $('typing').textContent = '';
  }

  function autoGrow() {
    inputEl.style.height = 'auto';
    inputEl.style.height = Math.min(inputEl.scrollHeight, 140) + 'px';
  }

  // =====================================================================
  //  UI events
  // =====================================================================
  // ---- "Who's chatting?" switch + group size stepper ----
  let groupSize = 4;
  function setMode(mode) {
    const group = mode === 'group';
    document.querySelectorAll('.mode-opt').forEach((b) => {
      const on = b.dataset.mode === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on));
    });
    $('group-options').hidden = !group;
    $('people-select').value = group ? String(groupSize) : '2';
    $('btn-start').textContent = group ? 'Create a group code' : 'Create a code';
    if (group) setTimeout(() => $('host-name').focus(), 30);
  }
  function setSize(n) {
    groupSize = Math.min(MAX_GROUP, Math.max(3, n));
    $('size-value').textContent = String(groupSize);
    $('size-minus').disabled = groupSize <= 3;
    $('size-plus').disabled = groupSize >= MAX_GROUP;
    if (!$('group-options').hidden) $('people-select').value = String(groupSize);
  }
  document.querySelectorAll('.mode-opt').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $('size-minus').addEventListener('click', () => setSize(groupSize - 1));
  $('size-plus').addEventListener('click', () => setSize(groupSize + 1));
  setSize(groupSize);
  $('btn-start').addEventListener('click', () => { $('home-err').textContent = ''; startHost(); });

  const joinInput = $('join-code');
  joinInput.addEventListener('input', () => { joinInput.value = cleanCode(joinInput.value); });
  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const c = cleanCode(joinInput.value);
    if (c.length !== CODE_LEN) { $('home-err').textContent = `Codes are ${CODE_LEN} characters.`; return; }
    joinChat(c);
  });

  $('name-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const name = cleanName($('guest-name').value);
    if (!name) { toast('Enter your name'); return; }
    myName = name;
    const l = [...links.values()][0];
    if (!l || !linkSend(l, { t: 'join', name })) { failToHome('The connection closed. Try again.'); return; }
    $('name-form').hidden = true;
    $('join-status').textContent = 'Waiting for the creator to let you in…';
  });

  $('btn-cancel-host').addEventListener('click', () => failToHome(''));
  $('btn-cancel-join').addEventListener('click', () => failToHome(''));
  $('btn-leave').addEventListener('click', leave);
  $('btn-members').addEventListener('click', showMembers);
  $('btn-mic').addEventListener('click', () => { if (rec) stopRecording(true); else startRecording(); });
  $('btn-rec-cancel').addEventListener('click', () => cancelRecording());
  document.querySelectorAll('.sound-toggle').forEach((b) => b.addEventListener('click', () => setSound(!soundOn)));
  $('once-toggle').addEventListener('click', () => requestSetting({ what: 'once', on: !onceMode }));
  $('timer-lock').addEventListener('change', (e) => {
    if (!chatLive() || (lockBy && lockBy !== myId)) { e.target.checked = !!lockBy; return; }
    requestSetting({ what: 'lock', locked: e.target.checked });
    if (!isHub()) e.target.checked = !!lockBy;          // shows for real once the creator confirms
  });
  $('timer-select').addEventListener('change', (e) => {
    if (!chatLive() || (lockBy && lockBy !== myId)) { e.target.value = String(timerOption); return; }
    requestSetting({ what: 'timer', option: Number(e.target.value) });
  });
  $('btn-home').addEventListener('click', () => { ended = false; joinInput.value = ''; $('home-err').textContent = ''; show('home'); });

  async function copyCode() {
    if (!code) return;
    try { await navigator.clipboard.writeText(code); toast('Code copied'); }
    catch (e) { toast('Copy failed — select the code instead'); }
  }
  async function shareLink() {
    if (!code) return;
    const url = location.origin + location.pathname + '?join=' + code;
    if (navigator.share) {
      try { await navigator.share({ title: groupMode ? 'Join my Piyak group' : 'Join my Piyak chat', text: 'Chat code: ' + code, url }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch (e) { toast(url); }
  }
  $('btn-copy-code').addEventListener('click', copyCode);
  $('btn-share-link').addEventListener('click', shareLink);
  $('btn-group-copy').addEventListener('click', copyCode);
  $('btn-group-share').addEventListener('click', shareLink);

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    if (alone) return;
    if (rec) { stopRecording(true); return; }
    const text = inputEl.value.trim().slice(0, MAX_LEN);
    if (!text) return;
    if (!chatLive()) { toast('Not connected'); return; }
    if (groupMode && memberLinks().length === 0) { toast('Nobody else is in the group yet'); return; }
    const id = newId();
    const msg = { t: 'msg', id, text };
    if (isHub()) msg.from = myId;
    if (broadcast(msg)) {
      addMessage(text, true, id, myId);
      if (isHub()) hubRegister(id, myId);
      inputEl.value = '';
      autoGrow();
    } else {
      toast('Not connected');
    }
  });

  inputEl.addEventListener('keydown', (e) => {
    // Enter sends, Shift+Enter adds a new line
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      $('composer').requestSubmit();
    }
  });

  inputEl.addEventListener('input', () => {
    autoGrow();
    const now = Date.now();
    if (now - lastTypingSent > 1500 && inputEl.value && chatLive()) {
      lastTypingSent = now;
      broadcast(isHub() ? { t: 'typing', from: myId } : { t: 'typing' });
    }
  });

  // Files: paperclip button
  const fileInput = $('file-input');
  $('btn-attach').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', () => {
    if (fileInput.files.length) queueFiles(Array.from(fileInput.files));
    fileInput.value = '';
  });

  // Files: paste (e.g. a screenshot)
  inputEl.addEventListener('paste', (e) => {
    const files = Array.from((e.clipboardData && e.clipboardData.files) || []);
    if (files.length) { e.preventDefault(); queueFiles(files); }
  });

  // Files: drag and drop anywhere while chatting
  const overlay = $('drop-overlay');
  let dragDepth = 0;
  const chatActive = () => $('screen-chat').classList.contains('active');
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files');
  const canSendNow = () => chatActive() && chatLive() && memberLinks().length > 0;

  function showOverlay() {
    const ok = canSendNow();
    overlay.classList.toggle('blocked', !ok);
    $('drop-title').textContent = ok ? 'Drop to send' : 'Can’t send files right now';
    $('drop-sub').textContent = ok
      ? (groupMode ? 'Files go to everyone in the group' : 'Files go straight to the other person’s device')
      : (alone ? (groupMode ? 'The group has ended' : 'The other person has left this chat') : groupMode ? 'Nobody else is in the group yet' : 'Connect to someone first');
    overlay.classList.add('show');
  }
  function hideOverlay() { dragDepth = 0; overlay.classList.remove('show'); }

  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (!chatActive()) return;
    if (dragDepth++ === 0) showOverlay();
  });
  // Always stop the browser from opening a dropped file — that would leave Piyak and erase the chat
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = canSendNow() ? 'copy' : 'none';
  });
  window.addEventListener('dragleave', (e) => {
    if (!hasFiles(e)) return;
    if (dragDepth > 0 && --dragDepth === 0) hideOverlay();
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    hideOverlay();
    if (!chatActive()) return;
    if (!canSendNow()) { toast(alone ? (groupMode ? 'The group has ended' : 'The other person has left') : groupMode ? 'Nobody else is in the group yet' : 'Not connected'); return; }
    const files = Array.from(e.dataTransfer.files || []).filter((f) => f.size > 0 || f.type);
    if (files.length) queueFiles(files);
    else toast('Folders can’t be sent — drop files instead');
  });
  window.addEventListener('dragend', hideOverlay);

  // On computers, hint that files can be dropped
  if (window.matchMedia('(pointer: fine)').matches) inputEl.placeholder = 'Type a message or drop files here…';

  // =====================================================================
  //  Network check: what does this Wi-Fi let through?
  // =====================================================================
  async function checkServer() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 7000);
    try {
      const r = await fetch('https://0.peerjs.com/peerjs/id?ts=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
      return r.ok;
    } catch (e) { return false; } finally { clearTimeout(t); }
  }

  // Can this network reach the Piyak website itself? (fresh request, never cached)
  async function checkSite() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 7000);
    try {
      const r = await fetch('manifest.webmanifest?check=' + Date.now(), { cache: 'no-store', signal: ctl.signal });
      return r.ok;
    } catch (e) { return false; } finally { clearTimeout(t); }
  }

  // Does ordinary secure web traffic (HTTPS, port 443) get through? That's what a backup would use.
  async function checkWeb443() {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 7000);
    try {
      await fetch('https://www.cloudflare.com/cdn-cgi/trace?ts=' + Date.now(), { mode: 'no-cors', cache: 'no-store', signal: ctl.signal });
      return true;
    } catch (e) { return false; } finally { clearTimeout(t); }
  }

  // Ask the browser which kinds of connection it can set up on this network
  function checkPaths(iceServers = ICE_SERVERS) {
    return new Promise((resolve) => {
      const found = { direct: false, relay: false };
      let pc;
      const finish = () => { try { pc.close(); } catch (e) {} resolve(found); };
      try {
        pc = new RTCPeerConnection({ iceServers });
        pc.createDataChannel('check');
        pc.onicecandidate = (e) => {
          if (!e.candidate) { clearTimeout(timer); finish(); return; }
          const c = e.candidate.candidate || '';
          if (/ typ srflx /.test(c)) found.direct = true;
          if (/ typ relay /.test(c)) found.relay = true;
        };
        pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(finish);
      } catch (e) { resolve(found); return; }
      const timer = setTimeout(finish, 9000);
    });
  }

  async function runNetworkCheck() {
    const list = document.createElement('div');
    list.className = 'net-list';
    const row = (label) => {
      const r = document.createElement('div'); r.className = 'net-row';
      const icon = document.createElement('span'); icon.className = 'net-icon'; icon.textContent = '⏳';
      const text = document.createElement('span'); text.textContent = label;
      r.append(icon, text); list.appendChild(r);
      return (ok) => { icon.textContent = ok ? '✅' : '❌'; r.classList.add(ok ? 'ok' : 'bad'); };
    };
    const setSite = row('Piyak website (github.io)');
    const setServer = row('Connection server (0.peerjs.com)');
    const setDirect = row('Direct connections (may still be blocked)');
    const setRelay = row('Encrypted relay (port 3478)');
    const setWeb = row('Regular secure websites (port 443)');
    const setBackup = row('Backup relay (ports 80/443)');
    const verdict = document.createElement('p'); verdict.className = 'net-verdict'; verdict.textContent = 'Checking this network…';
    list.appendChild(verdict);
    showDialog('Network check', 'Tests what this Wi-Fi or network lets through. Nothing is sent except the test itself.', [{ label: 'Close', value: 'stay' }], list);

    const backupCheck = async () => {
      const servers = await getBackupRelay();
      return servers.length ? (await checkPaths(servers)).relay : false;
    };
    const [site, server, paths, web, backup] = await Promise.all([checkSite(), checkServer(), checkPaths(), checkWeb443(), backupCheck()]);
    setSite(site); setServer(server); setDirect(paths.direct); setRelay(paths.relay); setWeb(web);
    setBackup(backup);
    const chatOk = server && (paths.relay || backup || paths.direct);
    const tips = [];
    if (server && (paths.relay || backup)) tips.push(backup && !paths.relay
      ? '✅ Chats will work here: if direct connections are blocked, Piyak uses the backup relay on ports 80/443.'
      : '✅ Chats should work on this network.');
    else if (server && paths.direct) tips.push('⚠️ Chats may work here, but only if direct connections get through — some Wi-Fi networks block them even when this check shows ✅. If a chat can’t connect, a backup relay on port 443 would fix it.');
    else if (web) tips.push('🛠️ This network blocks Piyak’s connection servers, but lets normal secure websites through. A backup server on port 443 (for example a free Cloudflare one) would very likely make Piyak work here.');
    else tips.push('❌ This network blocks almost everything, including normal secure websites (or the Wi-Fi sign-in page hasn’t been accepted). A backup won’t help here — use mobile data.');
    if (!site) tips.push('This network blocks the Piyak website itself — Piyak still opens here from the copy saved on your device, as long as you’ve opened it once with internet.');
    verdict.textContent = tips.join(' ');
    verdict.classList.add(server && (paths.relay || backup) ? 'ok' : chatOk ? 'warn' : 'bad');
  }

  document.querySelectorAll('.btn-netcheck').forEach((b) => b.addEventListener('click', runNetworkCheck));

  // =====================================================================
  //  Install as an app (PWA)
  // =====================================================================
  const isStandalone = () =>
    window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
  const installCard = $('install-card');
  const installBtn = $('btn-install');
  let deferredPrompt = null;

  if (!isStandalone()) {
    const ua = navigator.userAgent;
    const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (isIOS) {
      $('install-hint').textContent = 'In Safari, tap the Share button, then “Add to Home Screen”.';
      installCard.hidden = false;
    }
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (!isStandalone()) {
      $('install-hint').textContent = 'Add it to your home screen for one-tap access.';
      installBtn.hidden = false;
      installCard.hidden = false;
    }
  });

  installBtn.addEventListener('click', async () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    try { await deferredPrompt.userChoice; } catch (e) {}
    deferredPrompt = null;
    installCard.hidden = true;
  });

  window.addEventListener('appinstalled', () => { installCard.hidden = true; toast('Piyak installed'); });

  // The service worker keeps a copy of Piyak's own app files (never any messages or files)
  // so it opens even on networks that block the website, and streams big downloads.
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }

  // ---- Startup ----
  if (typeof Peer === 'undefined') {
    $('home-err').textContent = 'Couldn’t load the connection library. Check your internet and refresh.';
    $('btn-start').disabled = true;
    $('btn-join').disabled = true;
  }

  // Opened from a share link? Fill in the code.
  const linkCode = cleanCode(new URLSearchParams(location.search).get('join'));
  if (linkCode.length === CODE_LEN) {
    joinInput.value = linkCode;
    $('home-err').textContent = '';
    setTimeout(() => $('btn-join').focus(), 50);
  }
})();
