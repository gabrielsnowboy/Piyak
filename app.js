(() => {
  'use strict';

  // ---- Settings ----
  const ID_PREFIX = 'piyak-v1-';          // keeps codes from clashing with other PeerJS apps
  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
  const CODE_LEN = 6;
  const HEARTBEAT_MS = 2000;                     // how often we ping the other side
  const TIMEOUT_MS = 30000;                      // no sign of life for this long = they're gone
  const JOIN_TIMEOUT_MS = 20000;
  const MAX_LEN = 2000;
  const FILE_GRACE_MS = 15000;
  const MAX_VOICE_MS = 5 * 60 * 1000;            // voice messages: up to 5 minutes
  const MAX_VOICE_BYTES = 10 * 1024 * 1024;
  const VOICE_TYPES = /^audio\/(mp4|webm|ogg|mpeg|aac|x-m4a)$/;                   // Read once: files stay at least 15 s after you've seen them
  const CHUNK_BYTES = 64 * 1024;                 // 64 KB pieces on the file channel
  const HIGH_WATER = 8 * 1024 * 1024;            // pause sending when 8 MB is queued (Chrome refuses past 16 MB)…
  const LOW_WATER = 2 * 1024 * 1024;             // …and resume once it drops to 2 MB
  const ASK_BYTES = 50 * 1024 * 1024;            // files bigger than this must be accepted first
  const MAX_MEMORY_BYTES = 1024 * 1024 * 1024;   // largest file kept in memory (browsers that can't save directly)
  const MAX_STREAM_BYTES = 100 * 1024 * 1024 * 1024; // sanity cap when saving straight to Downloads
  const PREVIEW_TYPES = /^(image\/(png|jpeg|gif|webp|bmp|avif)|video\/(mp4|webm|ogg|quicktime)|audio\/(mpeg|mp3|ogg|wav|webm|aac|mp4|x-m4a|flac))$/;

  // ---- State (lives only in this tab's memory) ----
  let peer = null;
  let conn = null;
  let role = null;          // 'host' | 'guest'
  let code = null;
  let connected = false;
  let ended = false;
  let heartbeatTimer = null;
  let joinTimer = null;
  let lastSeen = 0;
  let typingTimer = null;
  let lastTypingSent = 0;

  // File transfer state (memory only, wiped with the chat)
  let incoming = new Map();   // id -> offered file waiting to start { name, size, mime, ui, accepted, mode, stream }
  let outgoing = new Map();   // id -> { cancelled, ui }
  let objectUrls = [];        // blob: URLs to revoke on wipe
  let sendChain = Promise.resolve(); // send files one after another
  let session = 0;            // bumps on every wipe so old transfers stop
  let fileCh = null;          // dedicated data channel for file bytes
  let chunkBytes = 64 * 1024;
  let rx = null;              // the file currently arriving on fileCh
  let sendingNow = false;

  // Chat timer + "alone" mode
  let deadline = 0;           // local time (ms) when the chat closes; 0 = no timer
  let timerOption = 0;        // minutes chosen in the menu
  let timerTick = null;
  let alone = false;          // the other person left, but the timer keeps this chat open
  let leaveWhenDone = false;  // leave automatically once our files finish sending
  let pendingJobs = 0;        // files queued or sending
  let goneRetries = 0;
  let onceMode = false;       // Read once: older messages erase once a newer one is read
  let timerLock = null;       // who locked the timer: 'me', 'them' or null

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
    toast._t = setTimeout(() => t.classList.remove('show'), 1800);
  }

  function makeCode() {
    const nums = new Uint32Array(CODE_LEN);
    crypto.getRandomValues(nums);
    return Array.from(nums, n => CODE_CHARS[n % CODE_CHARS.length]).join('');
  }

  function cleanCode(v) {
    return (v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, CODE_LEN);
  }

  // ---- Wipe everything ----
  function wipeConversation() {
    cancelRecording();
    messagesEl.querySelectorAll('.msg.voice').forEach((v) => { if (v._audio) { try { v._audio.pause(); v._audio.removeAttribute('src'); } catch (e) {} v._audio = null; } });
    readObserver.disconnect(); onScreen.clear(); clearTimeout(sweepTimer);
    session++;                                        // stops any file still sending
    outgoing.forEach(o => { o.cancelled = true; if (o.answer) o.answer('cancel'); });
    incoming.forEach(f => closeStream(f.stream, false));
    if (rx) { closeStream(rx.stream, false); rx.parts = null; rx = null; }
    sendingNow = false; updateWakeLock();
    outgoing = new Map();
    incoming = new Map();                             // drop partly received files
    objectUrls.forEach(u => URL.revokeObjectURL(u));  // free every shared file
    objectUrls = [];
    sendChain = Promise.resolve();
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
    if (fileCh) { try { fileCh.close(); } catch (e) {} fileCh = null; }
    if (conn) { try { conn.close(); } catch (e) {} }
    if (peer) { try { peer.destroy(); } catch (e) {} }
    conn = null; peer = null;
    connected = false;
    code = null; role = null;
    clearInterval(timerTick); timerTick = null;
    deadline = 0; timerOption = 0; alone = false; leaveWhenDone = false; pendingJobs = 0; goneRetries = 0;
    onceMode = false;
    timerLock = null;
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
    show('home');
  }

  // ---- Sending ----
  function send(obj) {
    if (conn && conn.open) {
      try { conn.send(obj); return true; } catch (e) {}
    }
    return false;
  }

  // ---- Connection wiring (both roles) ----
  function attach(c) {
    conn = c;

    c.on('open', () => {
      if (ended) return;
      connected = true;
      clearTimeout(joinTimer);
      lastSeen = Date.now();

      // Stop listening for new people — this chat is now exactly two devices.
      if (peer && !peer.disconnected) { try { peer.disconnect(); } catch (e) {} }

      // Tidy the address bar if we came in via a share link
      if (location.search) history.replaceState(null, '', location.pathname);

      wipeConversation();
      playSound('join');
      welcomeEl = document.createElement('div');
      welcomeEl.className = 'sys welcome';
      welcomeEl.textContent = '🔒 Connected · end-to-end encrypted · nothing is stored';
      messagesEl.appendChild(welcomeEl);
      setupFileChannel(c);
      showSafetyCode(c);
      show('chat');
      setTimeout(() => inputEl.focus(), 50);

      heartbeatTimer = setInterval(() => {
        send({ t: 'ping' });
        if (Date.now() - lastSeen > TIMEOUT_MS) {
          remoteGone('Connection lost', 'The other device stopped responding, so the chat was closed and erased.');
        }
      }, HEARTBEAT_MS);
    });

    c.on('data', onData);

    c.on('close', () => {
      if (connected) {
        remoteGone('The other person left', 'The chat has ended and the whole conversation was erased.');
      }
    });

    c.on('error', () => {
      if (connected) {
        remoteGone('Connection lost', 'The chat was closed and erased.');
      }
    });
  }

  function onData(data) {
    if (!data || typeof data !== 'object') return;
    lastSeen = Date.now();
    switch (data.t) {
      case 'msg':
        if (typeof data.text === 'string' && data.text.length) {
          clearTyping();
          addMessage(data.text.slice(0, MAX_LEN), false, validId(data.id));
          playSound('message');
        }
        break;
      case 'typing':
        showTyping();
        break;
      case 'offer':
        onOffer(data);
        break;
      case 'accept':
      case 'decline':
      case 'too-big':
      case 'stop':
        onFileControl(data);
        break;
      case 'file-cancel':
        onFileCancelControl(data);
        break;
      case 'bye':
        remoteGone('The other person left', 'The chat has ended and the whole conversation was erased.');
        break;
      case 'erase':
        onEraseRequest(data.id);
        break;
      case 'once':
        applyOnce(!!data.on, false);
        break;
      case 'timer':
        if (timerLock === 'me') { resendTimerState(); break; }   // locked by me — ignore and correct them
        applyTimer(Number(data.option), Number(data.ms), false, !!data.quiet);
        break;
      case 'timer-lock':
        onLockMessage(!!data.locked);
        break;
      case 'leaving-after':
        addSystem('They’ll leave once their files finish sending');
        break;
      case 'busy':
        failToHome('That chat already has two people in it.');
        break;
      // 'ping' just updates lastSeen
    }
  }

  // ---- Host: create a code and wait ----
  function startHost(attempt = 0) {
    teardown();
    ended = false;
    role = 'host';
    code = makeCode();
    $('host-code').textContent = '······';
    $('wait-err').textContent = '';
    setHostStatus('Getting a code…', true);
    show('waiting');

    peer = new Peer(ID_PREFIX + code, { debug: 0 });

    peer.on('open', () => {
      $('host-code').textContent = code;
      setHostStatus('Waiting for the other person to join…', true);
    });

    peer.on('connection', (c) => {
      // Only one guest allowed
      if (conn && conn.open) {
        c.on('open', () => { try { c.send({ t: 'busy' }); } catch (e) {} setTimeout(() => c.close(), 400); });
        return;
      }
      setHostStatus('Someone is joining…', true);
      attach(c);
    });

    peer.on('disconnected', () => {
      // Lost the matchmaking server while still waiting — try to get back on
      if (!connected && peer && !peer.destroyed) {
        try { peer.reconnect(); } catch (e) {}
      }
    });

    peer.on('error', (err) => {
      if (connected) return; // the data connection handles its own failures
      if (err.type === 'unavailable-id' && attempt < 5) {
        startHost(attempt + 1); // code already taken — pick a new one
        return;
      }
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

  // ---- Guest: join with a code ----
  function joinChat(theCode) {
    teardown();
    ended = false;
    role = 'guest';
    code = theCode;
    $('home-err').textContent = '';
    $('joining-code').textContent = code;
    $('join-status').textContent = 'Connecting…';
    show('joining');

    peer = new Peer({ debug: 0 });

    peer.on('open', () => {
      $('join-status').textContent = 'Finding the chat…';
      const c = peer.connect(ID_PREFIX + code, { reliable: true });
      attach(c);
      joinTimer = setTimeout(() => {
        if (!connected) failToHome('Couldn’t connect. Check the code, or ask the other person to make a new one.');
      }, JOIN_TIMEOUT_MS);
    });

    peer.on('error', (err) => {
      if (connected) return;
      if (err.type === 'peer-unavailable') {
        failToHome('No chat found with that code. Check it and try again.');
      } else {
        failToHome(friendlyError(err));
      }
    });
  }

  function friendlyError(err) {
    switch (err && err.type) {
      case 'browser-incompatible': return 'This browser doesn’t support direct connections. Try Chrome, Edge, Firefox or Safari.';
      case 'network':
      case 'server-error':
      case 'socket-error':
      case 'socket-closed': return 'Couldn’t reach the connection server. Check your internet and try again.';
      case 'webrtc': return 'The devices couldn’t connect directly (a strict network may be blocking it).';
      default: return 'Something went wrong. Please try again.';
    }
  }

  // ---- Leaving ----
  function leave() {
    if (alone) {
      showDialog('Erase this chat now?', 'All messages and files will be erased from this device.', [
        { label: 'Erase now', value: 'now', danger: true },
        { label: 'Keep until the timer ends', value: 'stay' }
      ]).then((c) => { if (c === 'now') endChat('Chat erased', 'You erased the conversation.'); });
      return;
    }
    const otherKeeps = deadline > Date.now();
    const keepText = otherKeeps
      ? `The chat will stay open for the other person until ${clockTime(deadline)}, then be erased.`
      : 'The conversation will be erased for both of you.';
    if (pendingJobs > 0 && !leaveWhenDone) {
      const options = [
        { label: (otherKeeps || timerLock === 'them') ? 'Finish sending, then leave' : 'Finish sending, then leave (keeps chat open 10 more min for them)', value: 'after', primary: true },
        { label: 'Leave now (stops the files)', value: 'now', danger: true },
        { label: 'Stay', value: 'stay' }
      ];
      showDialog('Files are still sending', 'If you leave now, the other person won’t get the rest of your files.', options).then((choice) => {
        if (choice === 'now') leaveNow();
        else if (choice === 'after') startLeaveWhenDone();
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
    showDialog('Leave the chat?', keepText, [
      { label: 'Leave & erase', value: 'now', danger: true },
      { label: 'Stay', value: 'stay' }
    ]).then((c) => { if (c === 'now') leaveNow(); });
  }

  function leaveNow() {
    if (!connected) { endChat('You left the chat', 'The conversation was erased on this device.'); return; }
    const kept = deadline > Date.now();
    send({ t: 'bye' });
    try { if (fileCh && fileCh.readyState === 'open') fileCh.send(JSON.stringify({ t: 'bye' })); } catch (e) {}
    // short delay so the goodbye gets out before the connection closes
    setTimeout(() => endChat('You left the chat', kept
      ? `The conversation was erased on this device. The other person can still see it until ${clockTime(deadline)}.`
      : 'The conversation was erased on both devices.'), leaveWhenDone ? 1500 : 150);
  }

  function startLeaveWhenDone() {
    if (!(deadline > Date.now()) && timerLock !== 'them') setTimer(10);   // give them time to save the files
    leaveWhenDone = true;
    send({ t: 'leaving-after' });
    addSystem('You’ll leave once your files finish sending — keep Piyak open');
    $('btn-leave').textContent = 'Leaving after send…';
    checkLeaveWhenDone();
  }

  function checkLeaveWhenDone() {
    if (leaveWhenDone && connected && pendingJobs === 0) leaveNow();
  }

  // The other person left (or the connection dropped)
  function remoteGone(title, reason) {
    if (alone || ended || !connected) return;
    // If a file is still arriving, give its last pieces a moment to land first
    if (rx && !rx.dropped && conn && conn.open && goneRetries < 5) {
      goneRetries++;
      setTimeout(() => remoteGone(title, reason), 1000);
      return;
    }
    playSound('leave');
    if (deadline > Date.now()) goAlone(title);
    else endChat(title, reason);
  }

  // Keep the conversation readable (and files saveable) until the timer runs out
  function goAlone(title) {
    alone = true;
    connected = false;
    clearInterval(heartbeatTimer); heartbeatTimer = null;
    // stop anything still moving
    outgoing.forEach((o) => { if (!o.cancelled) { o.cancelled = true; if (o.answer) o.answer('cancel'); markFailed(o.ui, 'Not sent — the other person left'); } });
    incoming.forEach((f) => { closeStream(f.stream, false); markFailed(f.ui, 'The other person left'); });
    incoming = new Map();
    if (rx && !rx.dropped) { closeStream(rx.stream, false); markFailed(rx.ui, 'Incomplete — the other person left'); }
    rx = null; sendingNow = false; pendingJobs = 0; updateWakeLock();
    if (fileCh) { try { fileCh.close(); } catch (e) {} fileCh = null; }
    if (conn) { try { conn.close(); } catch (e) {} }
    if (peer) { try { peer.destroy(); } catch (e) {} }
    conn = null; peer = null;
    clearTyping();

    $('chat-state').textContent = title;
    $('head-dot').classList.add('off');
    $('btn-leave').textContent = 'Erase now';
    $('timer-select').disabled = true;
    $('timer-lock').disabled = true;
    $('once-toggle').disabled = true;
    inputEl.disabled = true; inputEl.placeholder = 'The other person left';
    $('btn-attach').disabled = true; $('btn-send').disabled = true; $('btn-mic').disabled = true;
    cancelRecording();
    const el = document.createElement('div');
    el.className = 'sys alone';
    el.textContent = `${title}. You can still read this chat and save any files until ${clockTime(deadline)}. Then everything is erased.`;
    messagesEl.appendChild(el);
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }

  function resetChatChrome() {
    $('chat-state').textContent = 'Connected';
    $('head-dot').classList.remove('off');
    $('btn-leave').textContent = 'Leave & erase';
    const sel = $('timer-select'); sel.disabled = false; sel.value = '0';
    updateLockUi();
    const once = $('once-toggle'); once.disabled = false; once.setAttribute('aria-pressed', 'false'); once.textContent = '🔥 Read once: Off';
    inputEl.disabled = false; inputEl.placeholder = window.matchMedia('(pointer: fine)').matches ? 'Type a message or drop files here…' : 'Type a message…';
    $('btn-attach').disabled = false; $('btn-send').disabled = false; $('btn-mic').disabled = false;
    updateTimerText();
  }

  // ---- Chat timer ----
  function clockTime(ms) {
    return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  function optionLabel(min) {
    const o = [...$('timer-select').options].find((x) => Number(x.value) === min);
    return o ? o.textContent : min + ' min';
  }

  // Called when *I* pick a timer
  function setTimer(min) {
    if (timerLock === 'them') { $('timer-select').value = String(timerOption); return; }
    const ms = min > 0 ? min * 60 * 1000 : 0;
    applyTimer(min, ms, true);
    send({ t: 'timer', option: min, ms });
  }

  // ---- Timer lock ----
  function setLock(on) {
    if (timerLock === 'them') return;                 // only the person who locked it can unlock it
    timerLock = on ? 'me' : null;
    send({ t: 'timer-lock', locked: on });
    updateLockUi();
    addSetting('lock', on ? '🔒 You locked the timer' : '🔓 You unlocked the timer');
  }

  function onLockMessage(locked) {
    if (locked) {
      if (timerLock === 'me') {
        // Both tapped Lock at the same moment — the person who created the code keeps it
        if (role === 'host') { send({ t: 'timer-lock', locked: true }); resendTimerState(); return; }

      }
      timerLock = 'them';
      updateLockUi();
      addSetting('lock', '🔒 They locked the timer');
    } else if (timerLock === 'them') {
      timerLock = null;
      updateLockUi();
      addSetting('lock', '🔓 They unlocked the timer');
    }
  }

  // Remind the other device of my locked timer (quietly — no new chat notice)
  function resendTimerState() {
    send({ t: 'timer', option: timerOption, ms: deadline ? Math.max(1000, deadline - Date.now()) : 0, quiet: true });
  }

  function updateLockUi() {
    const box = $('timer-lock'), label = $('timer-lock-label'), wrap = $('lock-wrap');
    box.checked = timerLock !== null;
    box.disabled = timerLock === 'them' || alone;
    label.textContent = timerLock === 'them' ? 'Locked by them' : timerLock === 'me' ? 'Locked' : 'Lock';
    wrap.classList.toggle('locked', timerLock !== null);
    wrap.classList.toggle('theirs', timerLock === 'them');
    $('timer-select').disabled = timerLock === 'them' || alone;
    $('timer-select').title = timerLock === 'them' ? 'The other person locked the timer' : '';
  }

  function applyTimer(min, ms, mine, quiet) {
    if (!Number.isFinite(min) || !Number.isFinite(ms) || ms < 0 || ms > 24 * 60 * 60 * 1000 + 60000) return;
    timerOption = min;
    deadline = ms > 0 ? Date.now() + ms : 0;
    $('timer-select').value = String(min);
    clearInterval(timerTick); timerTick = null;
    if (deadline) timerTick = setInterval(checkDeadline, 1000);
    updateTimerText();
    updateLockUi();
    if (quiet) return;
    const who = mine ? 'You' : 'They';
    addSetting('timer', deadline
      ? `⏱ ${who} set a ${optionLabel(min)} timer · closes ${clockTime(deadline)}`
      : `⏱ ${who} turned the timer off`);
  }

  function updateTimerText() {
    const el = $('timer-left');
    if (!deadline) { el.textContent = 'Ends when anyone leaves'; return; }
    const left = Math.max(0, deadline - Date.now());
    const h = Math.floor(left / 3600000), m = Math.floor((left % 3600000) / 60000), sec = Math.floor((left % 60000) / 1000);
    const mmss = (h ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(sec).padStart(2, '0');
    el.textContent = `Closes ${clockTime(deadline)} · ${mmss} left`;
  }

  function checkDeadline() {
    if (!deadline) return;
    if (Date.now() >= deadline) {
      if (connected) send({ t: 'bye' });
      endChat('Time’s up', 'The chat timer ran out, so the conversation was erased.');
      return;
    }
    updateTimerText();
  }
  // Phones pause hidden apps — check the clock as soon as we're visible again
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkDeadline(); });

  // ---- Small in-app dialog (replaces confirm()) ----
  function showDialog(title, text, options) {
    return new Promise((resolve) => {
      const wrap = $('dialog');
      $('dialog-title').textContent = title;
      $('dialog-text').textContent = text;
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
      send({ t: 'bye' });
      endChat('Chat ended', 'You closed Piyak, so the conversation was erased.');
    } else if (alone) {
      endChat('Chat ended', 'You closed Piyak, so the conversation was erased.');
    } else {
      teardown();
      wipeConversation();
    }
  });

  // ---- Safety code ----
  // Both devices hash the two encryption-key fingerprints of this connection.
  // If nobody is in the middle, both screens show the same 6 digits.
  async function showSafetyCode(c) {
    try {
      const pc = c.peerConnection;
      const grab = (desc) => {
        const m = desc && desc.sdp && desc.sdp.match(/a=fingerprint:\S+ ([0-9A-F:]+)/i);
        return m ? m[1].toUpperCase() : '';
      };
      const a = grab(pc.localDescription), b = grab(pc.remoteDescription);
      if (!a || !b || !crypto.subtle) return;
      const data = new TextEncoder().encode([a, b].sort().join('|'));
      const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', data));
      const num = ((hash[0] << 24) >>> 0) + (hash[1] << 16) + (hash[2] << 8) + hash[3];
      const digits = String(num % 1000000).padStart(6, '0');
      const pretty = digits.slice(0, 3) + ' ' + digits.slice(3);
      if (!connected) return;
      $('safety-code').textContent = pretty;
      const line = document.createElement('div');
      line.className = 'safety-line';
      line.append('Safety code ');
      const b2 = document.createElement('b'); b2.textContent = pretty; line.appendChild(b2);
      line.append(' — the other person should see the same number');
      (welcomeEl && welcomeEl.isConnected ? welcomeEl : messagesEl).appendChild(line);
    } catch (e) { /* safety code is optional */ }
  }

  // ---- Rendering ----
  function timeNow() {
    return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }

  function validId(id) {
    return typeof id === 'string' && /^[a-z0-9]{1,32}$/.test(id) ? id : '';
  }

  function addMessage(text, mine, id) {
    const el = document.createElement('div');
    el.className = 'msg text ' + (mine ? 'mine' : 'theirs');
    if (id) el.dataset.mid = id;
    el.dataset.at = String(Date.now());
    el.dataset.final = '1';
    el.textContent = text;              // textContent = no HTML injection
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

  // ---- Read once ----
  // A message counts as "read" once at least 60% of it is on screen while the app is in front.
  // When a newer message has been read, every older read message is erased.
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
      if (!el.dataset.seen) { el.dataset.seen = '1'; el.dataset.seenAt = String(Date.now()); changed = true; } });
    if (changed) scheduleSweep();
  }
  document.addEventListener('visibilitychange', markVisibleAsRead);

  let sweepTimer = null;
  function scheduleSweep() {
    if (!onceMode) return;
    clearTimeout(sweepTimer);
    sweepTimer = setTimeout(sweep, 1000);   // a moment to notice the new message first
  }

  // Rule: a message (text or file) disappears from both screens once
  //   1) the person it was sent TO has seen it, and
  //   2) the person who SENT it has sent another message after it.
  // Each person's messages only make way for their own next message.
  // The receiving device decides (it knows what was seen) and tells the sender's device.
  function sweep() {
    if (!onceMode) return;
    const theirs = [...messagesEl.querySelectorAll('.msg.theirs:not(.vanishing)')];
    for (let i = 0; i < theirs.length; i++) {
      const el = theirs[i];
      if (!el.dataset.seen) continue;                   // never erase something you haven't seen
      if (!el.dataset.final) continue;                  // never erase a file that's still arriving
      if (i === theirs.length - 1) continue;            // they haven't sent anything after it
      // Files stay at least FILE_GRACE_MS after you've seen them finished, so there's time to save them
      if (el.classList.contains('file') && !el.dataset.voice) {
        const wait = (Number(el.dataset.seenAt) || 0) + FILE_GRACE_MS - Date.now();
        if (wait > 0) { setTimeout(scheduleSweep, wait); continue; }
      }
      eraseItem(el);
      if (el.dataset.mid) send({ t: 'erase', id: el.dataset.mid });
    }
  }

  // The other person read past one of MY messages → erase my copy too
  function onEraseRequest(id) {
    id = validId(id);
    if (!id || !onceMode) return;
    const el = messagesEl.querySelector('.msg.mine[data-mid="' + id + '"]');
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

  function setOnce(on) {
    applyOnce(on, true);
    send({ t: 'once', on });
  }

  function applyOnce(on, mine) {
    if (onceMode === on) { $('once-toggle').setAttribute('aria-pressed', String(on)); return; }
    onceMode = on;
    const btn = $('once-toggle');
    btn.setAttribute('aria-pressed', String(on));
    btn.textContent = on ? '🔥 Read once: On' : '🔥 Read once: Off';
    const who = mine ? 'You' : 'They';
    addSetting('once', on ? `🔥 ${who} turned on Read once` : `🔥 ${who} turned off Read once`);
    if (on) { markVisibleAsRead(); scheduleSweep(); }
  }

  // Setting changes (timer, lock, Read once) are gathered into ONE short line.
  // Changes in a row update that line instead of adding new ones; a new line only starts
  // after someone sends a message.
  let welcomeEl = null;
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
    messagesEl.appendChild(el);
  }

  // ---- Files ----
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

  function newId() {
    const a = new Uint32Array(2); crypto.getRandomValues(a);
    return a[0].toString(36) + a[1].toString(36);
  }

  function safeName(name) {
    return String(name || 'file').replace(/[\/\\?%*:|"<>\u0000-\u001f]/g, '_').slice(0, 200) || 'file';
  }

  // Build a file bubble; returns handles to update it
  function addFileBubble({ id, name, size, mime, mine, voice, dur }) {
    if (voice) return addVoiceBubble({ id, size, mine, dur });
    const el = document.createElement('div');
    el.className = 'msg file ' + (mine ? 'mine' : 'theirs');
    if (id) el.dataset.mid = id;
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

  function setProgress(ui, done) {
    const pct = ui.size ? Math.min(100, (done / ui.size) * 100) : 100;
    ui.fill.style.width = pct.toFixed(1) + '%';
  }

  function markFailed(ui, text) {
    if (!ui) return;
    ui.el.classList.add('failed');
    fileBecameFinal(ui.el);
    ui.meta.textContent = formatSize(ui.size) + ' · ' + text;
    ui.bar.remove();
    ui.actions.replaceChildren();
  }

  // Show download button + preview once a file is complete (both sides)
  // ---- Recording voice messages ----
  // The microphone is only on while you record; it's switched off the moment you stop or cancel.
  let rec = null;
  async function startRecording() {
    if (!connected || alone || rec) return;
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
    if (!rec || !connected || alone) { stream.getTracks().forEach((t) => t.stop()); rec = null; return; }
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
    if (!r.sendIt || r.session !== session || !connected) return;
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

  function addVoiceBubble({ id, size, mine, dur }) {
    const el = document.createElement('div');
    el.className = 'msg file voice ' + (mine ? 'mine' : 'theirs');
    el.dataset.voice = '1';
    if (id) el.dataset.mid = id;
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

  function finishFileUi(ui, blobParts, name, mime, mine) {
    if (ui.voice) { finishVoiceUi(ui, blobParts, mime, mine); return; }
    const previewable = PREVIEW_TYPES.test(mime);
    // Non-preview files are stored as generic data so the browser always downloads them
    // instead of opening them inside the app.
    const blob = new Blob(blobParts, { type: previewable ? mime : 'application/octet-stream' });
    const url = URL.createObjectURL(blob);
    objectUrls.push(url);

    ui.bar.remove();
    fileBecameFinal(ui.el);
    ui.meta.textContent = formatSize(blob.size) + (mine ? ' · Sent' : ' · Received');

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

  // ================= File transfer engine =================
  // • Files travel on their own data channel (separate from chat), in 64 KB raw pieces — no
  //   per-piece packaging overhead, so it's many times faster than before.
  // • Files up to ASK_BYTES arrive automatically and are kept in memory (with previews).
  // • Bigger files must be accepted first. Where the browser supports it they're written straight
  //   to the Downloads folder as they arrive, so even multi-GB files never fill up memory.

  function setupFileChannel(c) {
    try {
      const pc = c.peerConnection;
      // "negotiated" = both sides create the same channel id themselves, no extra handshake needed
      fileCh = pc.createDataChannel('piyak-files', { negotiated: true, id: 7, ordered: true });
      fileCh.binaryType = 'arraybuffer';
      fileCh.bufferedAmountLowThreshold = LOW_WATER;
      fileCh.onmessage = onFileChannelMessage;
      const max = pc.sctp && pc.sctp.maxMessageSize;
      chunkBytes = max && max < CHUNK_BYTES ? Math.max(16 * 1024, max) : CHUNK_BYTES;
    } catch (e) { fileCh = null; }
  }

  function fileChannelReady() {
    return new Promise((resolve, reject) => {
      if (!fileCh) return reject(new Error('no channel'));
      if (fileCh.readyState === 'open') return resolve();
      const t = setTimeout(() => reject(new Error('timeout')), 10000);
      fileCh.addEventListener('open', () => { clearTimeout(t); resolve(); }, { once: true });
    });
  }

  function waitForDrain() {
    return new Promise((resolve) => {
      if (!fileCh || fileCh.readyState !== 'open' || fileCh.bufferedAmount < HIGH_WATER) return resolve();
      const done = () => { fileCh && fileCh.removeEventListener('bufferedamountlow', done); clearInterval(poll); resolve(); };
      fileCh.addEventListener('bufferedamountlow', done);
      const poll = setInterval(() => { if (!fileCh || fileCh.readyState !== 'open' || fileCh.bufferedAmount < LOW_WATER) done(); }, 250);
    });
  }

  // ---- Keep the screen awake while a file is moving (phones pause apps when the screen sleeps) ----
  let wakeLock = null;
  async function updateWakeLock() {
    const busy = sendingNow || !!(rx && !rx.dropped);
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

  function openDownloadStream(id, name, size) {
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
          if (rx && rx.id === id && !rx.dropped) stopReceiving('Download cancelled');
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

  // ================= Sending =================
  function queueFiles(fileList, opts = {}) {
    if (!connected) { toast('Not connected'); return; }
    for (const file of fileList) {
      if (file.size > MAX_STREAM_BYTES) {
        toast(`"${file.name}" is too big (max ${formatSize(MAX_STREAM_BYTES)})`);
        continue;
      }
      const id = newId();
      const mime = (file.type || 'application/octet-stream').split(';')[0].trim().slice(0, 100);
      const voice = !!opts.voice;
      const ui = addFileBubble({ id, name: file.name, size: file.size, mime, mine: true, voice, dur: opts.dur });
      if (!voice) ui.meta.textContent = formatSize(file.size) + ' · Waiting…';
      const job = { cancelled: false, started: false, answer: null, ui, voice, dur: Math.round(opts.dur || 0) };
      outgoing.set(id, job);

      if (!voice) addButton(ui, 'Cancel', () => {
        if (job.cancelled) return;
        job.cancelled = true;
        send({ t: 'file-cancel', id });
        if (job.answer) job.answer('cancel');
        markFailed(ui, 'Cancelled');
      });

      const mySession = session;
      pendingJobs++;
      sendChain = sendChain.then(() => sendFile(file, id, mime, job, mySession)).catch(() => {})
        .then(() => { if (mySession === session) { pendingJobs = Math.max(0, pendingJobs - 1); checkLeaveWhenDone(); } });
    }
  }

  async function sendFile(file, id, mime, job, mySession) {
    const ui = job.ui;
    const live = () => !job.cancelled && mySession === session;
    if (!live()) return;
    const name = safeName(file.name);

    try {
      // Big files: ask first
      if (file.size > ASK_BYTES) {
        ui.meta.textContent = formatSize(file.size) + ' · Waiting for the other person to accept…';
        send({ t: 'offer', id, name, size: file.size, mime });
        const answer = await new Promise((res) => { job.answer = res; });
        job.answer = null;
        if (!live()) return;
        if (answer !== 'accept') {
          markFailed(ui, answer === 'too-big' ? 'Too large for their browser' : 'Declined');
          outgoing.delete(id);
          return;
        }
      }

      await fileChannelReady();
      if (!live()) return;
      sendingNow = true; updateWakeLock();
      fileCh.send(JSON.stringify(job.voice
        ? { t: 'start', id, name, size: file.size, mime, voice: true, dur: job.dur }
        : { t: 'start', id, name, size: file.size, mime }));
      job.started = true;
      ui.t0 = 0;
      trackProgress(ui, 0, true);

      const READ = 4 * 1024 * 1024;     // read 4 MB from the file at a time…
      let offset = 0;
      while (offset < file.size) {
        if (!live()) break;
        const block = new Uint8Array(await file.slice(offset, offset + READ).arrayBuffer());
        for (let p = 0; p < block.byteLength; p += chunkBytes) {   // …and send it in 64 KB pieces
          if (!live()) break;
          if (fileCh.bufferedAmount >= HIGH_WATER) await waitForDrain();
          if (!live() || fileCh.readyState !== 'open') break;
          fileCh.send(block.subarray(p, p + chunkBytes));
        }
        offset += block.byteLength;
        trackProgress(ui, offset);
      }

      if (!live()) {
        if (fileCh && fileCh.readyState === 'open') fileCh.send(JSON.stringify({ t: 'cancel', id }));
        return;
      }
      if (fileCh.readyState !== 'open') throw new Error('channel closed');
      fileCh.send(JSON.stringify({ t: 'end', id }));
      // wait until everything has actually left this device
      while (fileCh.readyState === 'open' && fileCh.bufferedAmount > 0 && mySession === session) {
        await new Promise((r) => setTimeout(r, 100));
      }
      if (mySession !== session) return;
      outgoing.delete(id);
      finishFileUi(ui, [file], file.name, mime, true);
    } catch (e) {
      if (mySession === session && !job.cancelled) {
        send({ t: 'file-cancel', id });
        markFailed(ui, 'Failed to send');
        outgoing.delete(id);
      }
    } finally {
      sendingNow = false; updateWakeLock();
    }
  }

  // Other side answered an offer, or asked us to stop
  function onFileControl(d) {
    const job = outgoing.get(d.id);
    if (!job) return;
    if (d.t === 'accept' || d.t === 'decline' || d.t === 'too-big') {
      if (job.answer) job.answer(d.t === 'accept' ? 'accept' : d.t);
    } else if (d.t === 'stop') {
      if (job.cancelled) return;
      job.cancelled = true;
      if (job.answer) job.answer('cancel');
      markFailed(job.ui, 'Stopped by the other person');
      outgoing.delete(d.id);
    }
  }

  // ================= Receiving =================
  // A big file is being offered to us
  function onOffer(d) {
    if (typeof d.id !== 'string' || incoming.has(d.id)) return;
    const size = Number(d.size);
    if (!Number.isFinite(size) || size < 0 || size > MAX_STREAM_BYTES) return;
    const name = safeName(d.name);
    const mime = typeof d.mime === 'string' ? d.mime.slice(0, 100).toLowerCase() : 'application/octet-stream';
    clearTyping();
    const ui = addFileBubble({ id: d.id, name, size, mime, mine: false });
    ui.bar.hidden = true;
    playSound('file');
    const entry = { id: d.id, name, size, mime, ui, accepted: false, mode: null, stream: null };
    incoming.set(d.id, entry);

    const streamOk = canStreamToDisk();
    if (!streamOk && size > MAX_MEMORY_BYTES) {
      send({ t: 'too-big', id: d.id });
      incoming.delete(d.id);
      markFailed(ui, `Too large for this browser (max ${formatSize(MAX_MEMORY_BYTES)} here)`);
      return;
    }
    ui.meta.textContent = formatSize(size) + (streamOk ? ' · Will save straight to Downloads' : ' · Wants to send you this file');

    addButton(ui, streamOk ? 'Save' : 'Accept', async () => {
      if (entry.accepted || !incoming.has(d.id)) return;
      entry.accepted = true;
      ui.actions.replaceChildren();
      ui.meta.textContent = formatSize(size) + ' · Starting…';
      entry.mode = 'memory';
      if (streamOk) {
        try { entry.stream = await openDownloadStream(d.id, name, size); entry.mode = 'stream'; }
        catch (e) {
          if (size > MAX_MEMORY_BYTES) {
            incoming.delete(d.id); send({ t: 'too-big', id: d.id });
            markFailed(ui, 'Couldn’t start the download'); return;
          }
        }
      }
      if (!incoming.has(d.id)) { closeStream(entry.stream, false); return; } // cancelled meanwhile
      ui.bar.hidden = false;
      addButton(ui, 'Stop', () => stopReceivingId(d.id));
      send({ t: 'accept', id: d.id });
    });
    addButton(ui, 'Decline', () => {
      incoming.delete(d.id);
      send({ t: 'decline', id: d.id });
      markFailed(ui, 'Declined');
    });
  }

  function stopReceivingId(id) {
    if (rx && rx.id === id) { stopReceiving('Stopped'); return; }
    const entry = incoming.get(id);
    if (entry) {
      incoming.delete(id);
      closeStream(entry.stream, false);
      send({ t: 'stop', id });
      markFailed(entry.ui, 'Stopped');
    }
  }

  function stopReceiving(text) {
    if (!rx || rx.dropped) return;
    send({ t: 'stop', id: rx.id });
    closeStream(rx.stream, false);
    markFailed(rx.ui, text);
    rx.parts = null;
    rx.dropped = true;       // ignore the rest of this file's pieces still in flight
    updateWakeLock();
  }

  function onFileChannelMessage(e) {
    const d = e.data;
    if (typeof d === 'string') {
      let m; try { m = JSON.parse(d); } catch (err) { return; }
      if (m && m.t === 'bye') { remoteGone('The other person left', 'The chat has ended and the whole conversation was erased.'); return; }
      if (!m || typeof m.id !== 'string') return;
      if (m.t === 'start') onRxStart(m);
      else if (m.t === 'end') onRxEnd(m);
      else if (m.t === 'cancel') onRxCancel(m);
      return;
    }
    if (!(d instanceof ArrayBuffer) || !rx || rx.dropped) return;
    lastSeen = Date.now();
    rx.received += d.byteLength;
    if (rx.received > rx.size) { stopReceiving('Transfer error'); return; }
    if (rx.mode === 'stream') {
      try { rx.stream.port.postMessage(d, [d]); } catch (err) { stopReceiving('Couldn’t save the file'); return; }
    } else {
      rx.parts.push(new Uint8Array(d));
    }
    trackProgress(rx.ui, rx.received);
  }

  function onRxStart(m) {
    if (rx && !rx.dropped) {                 // previous file never finished
      markFailed(rx.ui, 'Incomplete — try again');
      closeStream(rx.stream, false);
    }
    const size = Number(m.size);
    let entry = incoming.get(m.id);
    if (entry && !entry.accepted) entry = null;       // started without being accepted → refuse
    if (!entry) {
      if (!Number.isFinite(size) || size < 0 || size > ASK_BYTES || incoming.has(m.id)) {
        rx = { id: m.id, dropped: true };             // ignore it
        send({ t: 'stop', id: m.id });
        return;
      }
      const name = safeName(m.name);
      const mime = typeof m.mime === 'string' ? m.mime.split(';')[0].trim().slice(0, 100).toLowerCase() : 'application/octet-stream';
      const voice = m.voice === true && VOICE_TYPES.test(mime) && size <= MAX_VOICE_BYTES;
      const dur = Math.min(MAX_VOICE_MS + 5000, Math.max(0, Number(m.dur) || 0));
      clearTyping();
      const ui = addFileBubble({ id: m.id, name, size, mime, mine: false, voice, dur });
      entry = { id: m.id, name, size, mime, ui, accepted: true, mode: 'memory', stream: null };
      if (voice) playSound('message');
      else { addButton(ui, 'Stop', () => stopReceivingId(m.id)); playSound('file'); }
    }
    incoming.delete(m.id);
    rx = Object.assign(entry, { received: 0, parts: entry.mode === 'memory' ? [] : null, dropped: false });
    rx.ui.t0 = 0;
    trackProgress(rx.ui, 0, true);
    updateWakeLock();
  }

  function onRxEnd(m) {
    if (!rx || rx.id !== m.id) return;
    const f = rx; rx = null;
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
      finishFileUi(f.ui, f.parts, f.name, f.mime, false);
      f.parts = null;
    }
  }

  function onRxCancel(m) {
    if (rx && rx.id === m.id) {
      const f = rx; rx = null;
      updateWakeLock();
      if (!f.dropped) { closeStream(f.stream, false); markFailed(f.ui, 'Cancelled by sender'); }
    }
  }

  // Sender cancelled before the file started (sent on the chat channel)
  function onFileCancelControl(d) {
    const entry = incoming.get(d.id);
    if (entry) { incoming.delete(d.id); closeStream(entry.stream, false); markFailed(entry.ui, 'Cancelled by sender'); }
    else if (rx && rx.id === d.id && !rx.dropped) {
      closeStream(rx.stream, false); markFailed(rx.ui, 'Cancelled by sender'); rx.dropped = true; updateWakeLock();
    }
  }

  function showTyping() {
    $('typing').textContent = 'Typing…';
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

  // ---- UI events ----
  $('btn-start').addEventListener('click', () => { $('home-err').textContent = ''; startHost(); });

  const joinInput = $('join-code');
  joinInput.addEventListener('input', () => { joinInput.value = cleanCode(joinInput.value); });
  $('join-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const c = cleanCode(joinInput.value);
    if (c.length !== CODE_LEN) { $('home-err').textContent = `Codes are ${CODE_LEN} characters.`; return; }
    joinChat(c);
  });

  $('btn-cancel-host').addEventListener('click', () => failToHome(''));
  $('btn-cancel-join').addEventListener('click', () => failToHome(''));
  $('btn-leave').addEventListener('click', leave);
  $('btn-mic').addEventListener('click', () => { if (rec) stopRecording(true); else startRecording(); });
  $('btn-rec-cancel').addEventListener('click', () => cancelRecording());
  document.querySelectorAll('.sound-toggle').forEach((b) => b.addEventListener('click', () => setSound(!soundOn)));
  $('once-toggle').addEventListener('click', () => { if (connected) setOnce(!onceMode); });
  $('timer-lock').addEventListener('change', (e) => {
    if (!connected) { e.target.checked = timerLock !== null; return; }
    setLock(e.target.checked);
  });
  $('timer-select').addEventListener('change', (e) => {
    if (!connected) return;
    setTimer(Number(e.target.value));
  });
  $('btn-home').addEventListener('click', () => { ended = false; joinInput.value = ''; $('home-err').textContent = ''; show('home'); });

  $('btn-copy-code').addEventListener('click', async () => {
    if (!code) return;
    try { await navigator.clipboard.writeText(code); toast('Code copied'); }
    catch (e) { toast('Copy failed — select the code instead'); }
  });

  $('btn-share-link').addEventListener('click', async () => {
    if (!code) return;
    const url = location.origin + location.pathname + '?join=' + code;
    if (navigator.share) {
      try { await navigator.share({ title: 'Join my Piyak chat', text: 'Chat code: ' + code, url }); return; }
      catch (e) { if (e && e.name === 'AbortError') return; }
    }
    try { await navigator.clipboard.writeText(url); toast('Link copied'); }
    catch (e) { toast(url); }
  });

  $('composer').addEventListener('submit', (e) => {
    e.preventDefault();
    if (alone) return;
    if (rec) { stopRecording(true); return; }
    const text = inputEl.value.trim().slice(0, MAX_LEN);
    if (!text) return;
    const id = newId();
    if (send({ t: 'msg', id, text })) {
      addMessage(text, true, id);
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
    if (now - lastTypingSent > 1500 && inputEl.value) {
      lastTypingSent = now;
      send({ t: 'typing' });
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
  const canSendNow = () => chatActive() && connected && !alone;

  function showOverlay() {
    const ok = canSendNow();
    overlay.classList.toggle('blocked', !ok);
    $('drop-title').textContent = ok ? 'Drop to send' : 'Can’t send files right now';
    $('drop-sub').textContent = ok
      ? 'Files go straight to the other person’s device'
      : (alone ? 'The other person has left this chat' : 'Connect to someone first');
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
    if (!canSendNow()) { toast(alone ? 'The other person has left' : 'Not connected'); return; }
    const files = Array.from(e.dataTransfer.files || []).filter((f) => f.size > 0 || f.type);
    if (files.length) queueFiles(files);
    else toast('Folders can’t be sent — drop files instead');
  });
  window.addEventListener('dragend', hideOverlay);

  // On computers, hint that files can be dropped
  if (window.matchMedia('(pointer: fine)').matches) inputEl.placeholder = 'Type a message or drop files here…';

  // ---- Startup ----
  // ---- Install as an app (PWA) ----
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

  // The service worker only makes Piyak installable. It saves nothing: no cache, no data.
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }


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
