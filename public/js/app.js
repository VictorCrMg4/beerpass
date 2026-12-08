/**
 * Puente - Lógica Principal de la Aplicación Web Progresiva
 * Enlace personal ligero y bidireccional entre iPhone y escritorio
 */
(function() {
  'use strict';

  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;

  const state = {
    currentRoomId: 'hoy',
    currentRoom: {
      id: 'hoy',
      name: 'hoy',
      pinned: false,
      createdAt: Date.now(),
      lastActivity: Date.now(),
      itemsCount: 0
    },
    roomsList: [],
    items: [],
    currentFilter: 'todo', // 'todo' | 'texto' | 'imágenes' | 'tablas' | 'archivos'
    deviceId: getOrCreateDeviceId(),
    deviceType: isIOS ? 'iphone' : 'desktop',
    peerCount: 1,
    ws: null,
    reconnectTimer: null,
    wakeLockSentinel: null,
    // transferId -> { cancelled, paused, resumeFn, file, fileId }
    activeTransfers: new Map()
  };

  let tableEditor = null;
  let readerItemId = null;

  function getOrCreateDeviceId() {
    // En escritorio (ventana privada) no persiste tras cerrarse; en iPhone conserva vínculo
    const storage = isIOS ? localStorage : sessionStorage;
    let id = storage.getItem('puente_device_id');
    if (!id) {
      id = 'dev_' + Math.random().toString(36).substring(2, 9);
      storage.setItem('puente_device_id', id);
    }
    return id;
  }

  function getSavedRoomId() {
    if (!isIOS) return null;
    return localStorage.getItem('puente_last_room');
  }

  function saveRoomId(roomId) {
    if (isIOS) {
      localStorage.setItem('puente_last_room', roomId);
    }
  }

  // ==========================================================================
  // Inicialización
  // ==========================================================================
  document.addEventListener('DOMContentLoaded', () => {
    tableEditor = new SmartTableEditor();

    const urlParams = new URLSearchParams(window.location.search);
    const roomParam = urlParams.get('room');
    const savedRoom = getSavedRoomId();

    if (roomParam && roomParam.trim()) {
      state.currentRoomId = roomParam.trim();
    } else if (savedRoom) {
      state.currentRoomId = savedRoom;
    }

    setupWebSocket();
    initSidebarState();

    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(err => {
        console.warn('SW registration failed:', err);
      });
    }

    setupUIListeners();
    setupPastingDetection();
    setupVisibilityResume();
    renderFeed();

    // Actualizar indicadores relativos cada minuto (sin depender de cambio de día)
    setInterval(updateRoomBarUI, 60000);
  });

  // ==========================================================================
  // WebSocket y Sincronización en Tiempo Real
  // ==========================================================================
  function setupWebSocket() {
    if (state.reconnectTimer) {
      clearTimeout(state.reconnectTimer);
      state.reconnectTimer = null;
    }

    if (state.ws && (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}`;
    state.ws = new WebSocket(wsUrl);

    state.ws.onopen = () => {
      sendWS({
        type: 'JOIN_ROOM',
        roomId: state.currentRoomId,
        roomName: state.currentRoom.name,
        deviceType: state.deviceType,
        deviceId: state.deviceId
      });
      sendWS({ type: 'GET_ROOMS_LIST' });
      updatePeerStatus(true);
    };

    state.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        handleServerMessage(msg);
      } catch (err) {
        console.error('Error parseando mensaje WS:', err);
      }
    };

    state.ws.onclose = () => {
      updatePeerStatus(false);
      state.reconnectTimer = setTimeout(setupWebSocket, 2000);
    };

    state.ws.onerror = () => {
      updatePeerStatus(false);
    };
  }

  function sendWS(msg) {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) {
      state.ws.send(JSON.stringify(msg));
    }
  }

  function handleServerMessage(msg) {
    switch (msg.type) {
      case 'ROOM_STATE':
        state.currentRoom = msg.room;
        state.items = mergeActiveUploads(msg.items || []);
        state.peerCount = msg.peersCount || 1;
        saveRoomId(state.currentRoom.id);
        updateRoomBarUI();
        updateFilterCounts();
        renderFeed();
        renderRoomsList();
        updatePeerStatus(state.peerCount > 1);
        break;

      case 'ITEM_ADDED':
        if (msg.room) state.currentRoom = msg.room;
        if (msg.item.transferId) {
          state.items = state.items.filter(i => i.id !== msg.item.transferId);
        }
        if (!state.items.some(i => i.id === msg.item.id)) {
          state.items.unshift(msg.item);
          updateRoomBarUI();
          updateFilterCounts();
          renderFeed();
          sendWS({ type: 'GET_ROOMS_LIST' });
          showToast('Recibido en el puente');
        }
        break;

      case 'ITEM_UPDATED': {
        const target = state.items.find(i => i.id === msg.itemId);
        if (target && msg.patch) {
          Object.assign(target, msg.patch);
          renderFeed();
          if (readerItemId === msg.itemId) {
            openReaderModal(target);
          }
        }
        break;
      }

      case 'ITEM_BURNED':
        if (msg.room) state.currentRoom = msg.room;
        animateBurnItem(msg.itemId);
        updateRoomBarUI();
        sendWS({ type: 'GET_ROOMS_LIST' });
        break;

      case 'ROOM_PINNED_TOGGLED':
        if (!msg.roomId || msg.roomId === state.currentRoomId) {
          state.currentRoom.pinned = msg.pinned;
          updateRoomBarUI();
        }
        sendWS({ type: 'GET_ROOMS_LIST' });
        break;

      case 'ROOM_BURNED':
        if (!msg.roomId || msg.roomId === state.currentRoomId) {
          showToast('Sala quemada en ambos lados');
          if (state.currentRoomId === 'hoy') {
            state.items = [];
            state.currentRoom.pinned = false;
            updateRoomBarUI();
            updateFilterCounts();
            renderFeed();
          } else {
            switchRoom('hoy');
          }
        }
        sendWS({ type: 'GET_ROOMS_LIST' });
        break;

      case 'ROOM_RENAMED':
        if (!msg.roomId || msg.roomId === state.currentRoomId) {
          state.currentRoom.name = msg.name;
          updateRoomBarUI();
        }
        sendWS({ type: 'GET_ROOMS_LIST' });
        break;

      case 'PEER_PRESENCE':
        state.peerCount = msg.peersCount;
        updatePeerStatus(state.peerCount > 1);
        if (msg.deviceJoined) {
          showToast(`${msg.deviceJoined === 'iphone' ? 'iPhone' : 'Escritorio'} conectado`);
        }
        break;

      case 'TRANSFER_PROGRESS':
        updateRemoteTransferProgressUI(msg);
        break;

      case 'TRANSFER_CANCELLED':
        cancelTransferLocal(msg.transferId);
        break;

      case 'ROOMS_LIST':
        state.roomsList = msg.rooms || [];
        renderRoomsList();
        break;
    }
  }

  function mergeActiveUploads(serverItems) {
    const activeLocal = state.items.filter(i => i.isUploading);
    const merged = [...activeLocal];
    for (const item of serverItems) {
      if (!merged.some(m => m.id === item.id)) {
        merged.push(item);
      }
    }
    return merged;
  }

  // ==========================================================================
  // Salas (Planas, Sin Anidar, Desechables)
  // ==========================================================================
  function switchRoom(newRoomId, roomName = null) {
    state.currentRoomId = newRoomId;
    state.items = [];
    saveRoomId(newRoomId);

    sendWS({
      type: 'JOIN_ROOM',
      roomId: newRoomId,
      roomName: roomName,
      deviceType: state.deviceType,
      deviceId: state.deviceId
    });

    const newUrl = new URL(window.location);
    if (newRoomId === 'hoy') {
      newUrl.searchParams.delete('room');
    } else {
      newUrl.searchParams.set('room', newRoomId);
    }
    window.history.replaceState({}, '', newUrl);
  }

  function togglePinRoom(roomId = state.currentRoomId) {
    sendWS({
      type: 'TOGGLE_PIN_ROOM',
      roomId
    });
  }

  function promptBurnRoom(roomId = state.currentRoomId, roomName = state.currentRoom.name) {
    openConfirmModal({
      badge: 'QUEMAR SALA',
      title: `¿Quemar "${roomName}"?`,
      body: 'Esto no es una nube. Al quemar esta sala, se borrará todo su contenido en ambos lados al instante.',
      confirmText: 'Quemar ahora',
      isDanger: true,
      onConfirm: () => {
        sendWS({
          type: 'BURN_ROOM',
          roomId
        });
      }
    });
  }

  function openRoomNameModal({ mode, initialName, onConfirm }) {
    const modal = document.getElementById('room-name-modal');
    const badge = document.getElementById('room-name-badge');
    const title = document.getElementById('room-name-modal-title');
    const input = document.getElementById('input-room-name');
    const confirmBtn = document.getElementById('btn-confirm-room-name');
    const cancelBtn = document.getElementById('btn-cancel-room-name');
    const closeBtn = document.getElementById('btn-close-room-name');

    badge.textContent = mode === 'create' ? 'NUEVA SALA' : 'RENOMBRAR';
    title.textContent = mode === 'create' ? 'Crear sala rápida' : 'Renombrar sala';
    input.value = initialName;

    modal.classList.add('active');
    document.body.classList.add('modal-open');

    setTimeout(() => {
      input.focus();
      input.select();
    }, 50);

    const close = () => {
      modal.classList.remove('active');
      document.body.classList.remove('modal-open');
    };

    const submit = () => {
      const value = input.value.trim();
      if (!value) return;
      close();
      onConfirm(value);
    };

    confirmBtn.onclick = submit;
    cancelBtn.onclick = close;
    closeBtn.onclick = close;
    input.onkeydown = (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        submit();
      } else if (e.key === 'Escape') {
        close();
      }
    };
  }

  function promptCreateRoom() {
    const suggested = `sala-${Math.random().toString(36).substring(2, 6)}`;
    openRoomNameModal({
      mode: 'create',
      initialName: suggested,
      onConfirm: (name) => {
        const cleanId = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || `sala-${Date.now().toString(36)}`;
        switchRoom(cleanId, name);
      }
    });
  }

  function promptRenameRoom() {
    openRoomNameModal({
      mode: 'rename',
      initialName: state.currentRoom.name,
      onConfirm: (name) => {
        if (name !== state.currentRoom.name) {
          sendWS({
            type: 'RENAME_ROOM',
            roomId: state.currentRoomId,
            name
          });
        }
      }
    });
  }

  // ==========================================================================
  // Detección de Pegado Tabular (Excel / Sheets)
  // ==========================================================================
  function setupPastingDetection() {
    const textInput = document.getElementById('main-text-input');

    textInput.addEventListener('paste', (e) => {
      const cb = e.clipboardData || window.clipboardData;
      const pasted = cb.getData('text');
      const tabular = SmartTableEditor.parseClipboardData(cb);

      if (tabular) {
        e.preventDefault();
        const colCount = tabular.rows[0] ? tabular.rows[0].length : 0;
        openConfirmModal({
          badge: 'TABLA DETECTADA',
          title: '¿Abrir en rejilla de tabla?',
          body: `Detectamos estructura tabular (${tabular.rows.length} filas, ${colCount} columnas). Conserva el formato y celdas al abrirla.`,
          confirmText: 'Abrir en rejilla',
          cancelText: 'Pegar como texto',
          isDanger: false,
          onConfirm: () => {
            tableEditor.open(tabular, (savedTable) => {
              sendItem({
                type: 'table',
                tableData: savedTable
              });
            });
          },
          onCancel: () => {
            textInput.value += pasted;
          }
        });
      }
    });
  }

  // ==========================================================================
  // Reanudación tras Suspensión de iOS (visibilitychange)
  // ==========================================================================
  function setupVisibilityResume() {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
          setupWebSocket();
        } else {
          sendWS({
            type: 'JOIN_ROOM',
            roomId: state.currentRoomId,
            roomName: state.currentRoom.name,
            deviceType: state.deviceType,
            deviceId: state.deviceId
          });
        }

        // Reanudar transferencias pausadas por suspensión de Safari en iOS
        for (const [, transfer] of state.activeTransfers.entries()) {
          if (transfer.paused && !transfer.cancelled && typeof transfer.resumeFn === 'function') {
            transfer.paused = false;
            transfer.resumeFn();
          }
        }
      }
    });
  }

  // ==========================================================================
  // Creación y Envío de Elementos
  // ==========================================================================
  function sendItem(itemPartial) {
    const item = {
      id: 'itm_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      roomId: state.currentRoomId,
      senderDeviceId: state.deviceId,
      senderDeviceType: state.deviceType,
      createdAt: Date.now(),
      pinned: false,
      ...itemPartial
    };

    state.items.unshift(item);
    state.currentRoom.lastActivity = Date.now();
    state.currentRoom.itemsCount = state.items.length;
    updateRoomBarUI();
    updateFilterCounts();
    renderFeed();

    sendWS({
      type: 'SEND_ITEM',
      roomId: state.currentRoomId,
      item
    });
  }

  function handleSendFromInput() {
    const input = document.getElementById('main-text-input');
    const rawValue = input.value.replace(/\r\n/g, '\n');
    if (!rawValue.trim()) return;

    // Conservar indentación exacta (espacios y tabulaciones al inicio de cada línea)
    const content = rawValue.replace(/\n+$/, '');
    const detectedLang = SyntaxHighlighter.detectLanguage(content);
    const isCode = detectedLang !== 'text';

    sendItem({
      type: isCode ? 'code' : 'text',
      content,
      lang: detectedLang
    });

    input.value = '';
    input.style.height = 'auto';
  }

  function handleFileSelected(file) {
    if (!file) return;
    const sizeMB = file.size / (1024 * 1024);

    if (sizeMB > 100) {
      openConfirmModal({
        badge: 'ARCHIVO > 100 MB',
        title: 'Sugerimos comprimir antes',
        body: `El archivo pesa ${sizeMB.toFixed(1)} MB. Comprimirlo acelera el paso entre iPhone y escritorio. ¿Continuar o cancelar?`,
        confirmText: 'Continuar',
        cancelText: 'Cancelar',
        isDanger: false,
        onConfirm: () => processAndTransferFile(file, sizeMB)
      });
      return;
    }

    processAndTransferFile(file, sizeMB);
  }

  function processAndTransferFile(file, sizeMB) {
    const isImage = file.type.startsWith('image/');

    if (sizeMB >= 30) {
      activateLargeFileMode(file.name);
    }

    // Imágenes ligeras (< 1.5 MB): inline rápido como DataURL en <img> real
    if (isImage && sizeMB < 1.5) {
      const reader = new FileReader();
      reader.onload = (e) => {
        sendItem({
          type: 'image',
          fileName: file.name,
          fileSize: file.size,
          dataUrl: e.target.result
        });
      };
      reader.readAsDataURL(file);
      return;
    }

    // Archivos e imágenes pesadas: subida real por trozos al servidor para disponibilidad en ambos extremos
    startChunkedFileTransfer(file, sizeMB, isImage);
  }

  // ==========================================================================
  // Transferencia Real por Trozos (Chunks + Reintentos + ETA + Wake Lock)
  // ==========================================================================
  async function startChunkedFileTransfer(file, sizeMB, asImage = false) {
    const transferId = 'tr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 5);
    const chunkSize = 512 * 1024; // 512 KB por trozo
    const totalChunks = Math.max(1, Math.ceil(file.size / chunkSize));

    const tempItem = {
      id: transferId,
      type: asImage ? 'image' : 'file',
      fileName: file.name,
      fileSize: file.size,
      fileMime: file.type || 'application/octet-stream',
      transferId,
      totalChunks,
      currentChunk: 0,
      percent: 0,
      speed: '0.0 MB/s',
      eta: '',
      retryInfo: null,
      isUploading: true,
      senderDeviceId: state.deviceId
    };

    state.items.unshift(tempItem);
    renderFeed();

    const transferState = {
      cancelled: false,
      paused: false,
      fileId: null,
      resumeFn: null
    };
    state.activeTransfers.set(transferId, transferState);

    try {
      const initRes = await fetch('/api/files/init', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: state.currentRoomId,
          name: file.name,
          mime: file.type || 'application/octet-stream',
          size: file.size,
          totalChunks
        })
      });

      if (!initRes.ok) throw new Error('No se pudo iniciar la transferencia');
      const initData = await initRes.json();
      const fileId = initData.fileId;
      transferState.fileId = fileId;

      const startTime = Date.now();
      let currentChunk = 0;

      const uploadLoop = async () => {
        while (currentChunk < totalChunks) {
          if (transferState.cancelled) return;

          // Si iOS ocultó la pestaña, pausar limpiamente y esperar visibilitychange
          if (document.visibilityState === 'hidden') {
            transferState.paused = true;
            transferState.resumeFn = uploadLoop;
            return;
          }

          const start = currentChunk * chunkSize;
          const end = Math.min(start + chunkSize, file.size);
          const slice = file.slice(start, end);

          let chunkUploaded = false;
          const maxRetries = 8;

          for (let attempt = 1; attempt <= maxRetries; attempt++) {
            if (transferState.cancelled) return;
            try {
              const chunkRes = await fetch(`/api/files/${fileId}/chunk?index=${currentChunk}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/octet-stream' },
                body: slice
              });
              if (!chunkRes.ok) throw new Error('Error en chunk');
              chunkUploaded = true;
              tempItem.retryInfo = null;
              break;
            } catch (err) {
              if (attempt === maxRetries) {
                throw new Error('Transferencia interrumpida tras 8 intentos');
              }
              tempItem.retryInfo = `reintentando ${attempt}/${maxRetries}`;
              updateSingleTransferUI(transferId, tempItem.percent, tempItem.speed, tempItem.retryInfo);
              await new Promise(r => setTimeout(r, Math.min(2000, attempt * 400)));
            }
          }

          if (!chunkUploaded) return;

          currentChunk++;
          const percent = Math.round((currentChunk / totalChunks) * 100);
          const elapsedSec = Math.max(0.1, (Date.now() - startTime) / 1000);
          const uploadedBytes = Math.min(currentChunk * chunkSize, file.size);
          const bytesPerSec = uploadedBytes / elapsedSec;
          const speedMBs = (bytesPerSec / (1024 * 1024)).toFixed(1);
          const remainingBytes = Math.max(0, file.size - uploadedBytes);
          const etaSec = bytesPerSec > 0 ? Math.ceil(remainingBytes / bytesPerSec) : 0;

          tempItem.currentChunk = currentChunk;
          tempItem.percent = percent;
          tempItem.speed = `${speedMBs} MB/s`;
          tempItem.eta = etaSec > 0 ? formatDuration(etaSec) : '';

          if (sizeMB >= 30) {
            const etaEl = document.getElementById('wake-lock-eta');
            if (etaEl) etaEl.textContent = tempItem.eta ? `~${tempItem.eta} · Wake Lock` : 'Wake Lock';
          }

          sendWS({
            type: 'CHUNK_TRANSFER_PROGRESS',
            roomId: state.currentRoomId,
            transferId,
            fileName: file.name,
            fileSize: file.size,
            chunkIndex: currentChunk,
            totalChunks,
            percent,
            speed: tempItem.speed
          });

          updateSingleTransferUI(transferId, percent, tempItem.speed, tempItem.retryInfo);
        }

        // Completar ensamblado en servidor
        const completeRes = await fetch(`/api/files/${fileId}/complete`, { method: 'POST' });
        if (!completeRes.ok) throw new Error('Error completando archivo');
        const completeData = await completeRes.json();

        state.activeTransfers.delete(transferId);
        deactivateLargeFileMode();

        // Convertir el item temporal en elemento definitivo
        state.items = state.items.filter(i => i.id !== transferId);

        const finalItem = {
          type: asImage ? 'image' : 'file',
          transferId,
          fileId,
          fileName: file.name,
          fileSize: file.size,
          fileMime: file.type || 'application/octet-stream',
          downloadUrl: completeData.url,
          dataUrl: asImage ? `${completeData.url}?inline=1` : undefined
        };

        sendItem(finalItem);
        showToast(`"${file.name}" listo en ambos lados`);
      };

      await uploadLoop();
    } catch (err) {
      console.error('Fallo transferencia:', err);
      state.activeTransfers.delete(transferId);
      deactivateLargeFileMode();
      state.items = state.items.filter(i => i.id !== transferId);
      renderFeed();
      showToast('Error al transferir archivo');
    }
  }

  function cancelTransfer(transferId) {
    const t = state.activeTransfers.get(transferId);
    let fileId = null;
    if (t) {
      t.cancelled = true;
      fileId = t.fileId;
      state.activeTransfers.delete(transferId);
    }
    state.items = state.items.filter(i => i.id !== transferId && i.transferId !== transferId);
    deactivateLargeFileMode();
    renderFeed();
    sendWS({
      type: 'CHUNK_TRANSFER_CANCEL',
      roomId: state.currentRoomId,
      transferId,
      fileId
    });
    showToast('Transferencia cancelada');
  }

  function cancelTransferLocal(transferId) {
    state.items = state.items.filter(i => i.id !== transferId && i.transferId !== transferId);
    deactivateLargeFileMode();
    renderFeed();
  }

  // ==========================================================================
  // Modo Archivo Grande (30 MB – 100 MB): Wake Lock + Atenuación
  // ==========================================================================
  async function activateLargeFileMode(fileName) {
    const banner = document.getElementById('wake-lock-banner');
    const hintText = document.getElementById('wake-lock-hint');
    const feed = document.getElementById('feed-container');

    if (banner && hintText) {
      hintText.textContent = `Pasando "${fileName}". Mantén la pantalla encendida.`;
      banner.classList.add('active');
    }
    if (feed) {
      feed.classList.add('dimmed');
    }

    if ('wakeLock' in navigator) {
      try {
        state.wakeLockSentinel = await navigator.wakeLock.request('screen');
      } catch (err) {
        console.warn('Wake Lock no disponible:', err);
      }
    }
  }

  function deactivateLargeFileMode() {
    const banner = document.getElementById('wake-lock-banner');
    const feed = document.getElementById('feed-container');
    if (banner) banner.classList.remove('active');
    if (feed) feed.classList.remove('dimmed');

    if (state.wakeLockSentinel) {
      state.wakeLockSentinel.release().catch(() => {});
      state.wakeLockSentinel = null;
    }
  }

  // ==========================================================================
  // Renderizado del Hilo Cronológico
  // ==========================================================================
  function renderFeed() {
    const container = document.getElementById('feed-container');
    if (!container) return;

    const filteredItems = state.items.filter(item => {
      if (state.currentFilter === 'todo') return true;
      if (state.currentFilter === 'texto') return item.type === 'text' || item.type === 'code';
      if (state.currentFilter === 'imágenes') return item.type === 'image';
      if (state.currentFilter === 'tablas') return item.type === 'table';
      if (state.currentFilter === 'archivos') return item.type === 'file';
      return true;
    });

    if (filteredItems.length === 0) {
      container.innerHTML = getEmptyStateHTML();
      return;
    }

    let html = '';
    for (const item of filteredItems) {
      html += renderItemCardHTML(item);
    }

    container.innerHTML = html;
    setupItemDOMInteractions(container);
  }

  function renderItemCardHTML(item) {
    const isSent = item.senderDeviceId === state.deviceId;
    const glyph = isSent ? '↗' : '↙';
    const glyphClass = isSent ? 'sent' : 'received';
    const typeLabel = getItemTypeLabel(item.type);
    const pinBadge = item.pinned ? '<span class="item-pin-badge">📌</span>' : '';

    let contentHTML = '';

    switch (item.type) {
      case 'text':
        contentHTML = `<div class="text-item-content" data-item-id="${item.id}">${escapeHtml(item.content)}</div>`;
        break;

      case 'code': {
        const highlighted = SyntaxHighlighter.highlight(item.content, item.lang);
        contentHTML = `
          <div class="code-block-wrap" data-item-id="${item.id}">
            <span class="code-lang-tag" data-lang-item="${item.id}" title="Toca para abrir/cambiar lenguaje">${highlighted.label}</span>
            <pre class="tabular-nums"><code>${highlighted.html}</code></pre>
          </div>`;
        break;
      }

      case 'image':
        if (item.isUploading) {
          contentHTML = renderUploadingRowHTML(item);
        } else {
          contentHTML = `
            <div class="image-item-content">
              <img src="${item.dataUrl}" alt="${escapeHtml(item.fileName || 'Imagen')}" class="real-img-preview" data-item-id="${item.id}" />
              <div class="image-meta-bar">
                <span class="image-thumb-name">${escapeHtml(item.fileName || 'Imagen')}</span>
                <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                  <span class="tabular-nums">${formatBytes(item.fileSize || 0)}</span>
                  <button type="button" class="btn-ghost btn-save-img" data-item-id="${item.id}">
                    ${isIOS ? 'Guardar en Fotos' : 'Descargar'}
                  </button>
                </div>
              </div>
            </div>`;
        }
        break;

      case 'table': {
        const t = item.tableData;
        const allRows = SmartTableEditor.getNormalizedRows(t);
        const allStyles = SmartTableEditor.getNormalizedStyles(t);
        const colCount = Math.max(1, ...allRows.map(r => r.length));
        const previewRows = allRows.slice(0, 8);
        const buildCss = (st, fallbackAlign) => {
          if (!st) return fallbackAlign ? `text-align:${fallbackAlign};` : '';
          const p = [];
          if (st.bold) p.push('font-weight:700');
          if (st.italic) p.push('font-style:italic');
          if (st.align) p.push(`text-align:${st.align}`);
          else if (fallbackAlign) p.push(`text-align:${fallbackAlign}`);
          if (st.bg) p.push(`background-color:${st.bg}`);
          if (st.color) p.push(`color:${st.color}`);
          return p.join(';');
        };
        let tableRowsHtml = '';
        previewRows.forEach((row, rIdx) => {
          tableRowsHtml += '<tr>';
          for (let i = 0; i < colCount; i++) {
            const isNum = t.columnTypes && t.columnTypes[i] === 'decimal';
            const st = allStyles[rIdx] && allStyles[rIdx][i];
            const css = buildCss(st, isNum ? 'right' : '');
            tableRowsHtml += `<td class="${isNum ? 'numeric' : ''}" style="${css}">${escapeHtml(row[i] || '')}</td>`;
          }
          tableRowsHtml += '</tr>';
        });

        contentHTML = `
          <div class="table-item-content">
            <div class="table-summary-preview" data-item-id="${item.id}">
              <table class="mini-preview-table">${tableRowsHtml}</table>
            </div>
            <div class="table-actions-strip">
              <button type="button" class="btn-tsv-copy" data-item-id="${item.id}">
                <span>📋</span> Copiar celdas
              </button>
              <button type="button" class="btn-ghost btn-open-grid" data-item-id="${item.id}">
                Editar / ver
              </button>
              <button type="button" class="btn-ghost btn-download-csv" data-item-id="${item.id}">
                .csv
              </button>
            </div>
          </div>`;
        break;
      }

      case 'file': {
        if (item.isUploading) {
          contentHTML = renderUploadingRowHTML(item);
        } else {
          const draggableAttr = !isIOS && item.downloadUrl ? 'draggable="true"' : '';
          contentHTML = `
            <div class="file-item-row" data-item-id="${item.id}" ${draggableAttr}>
              <div class="file-icon-box">${getFileIcon(item.fileName)}</div>
              <div class="file-details">
                <div class="file-name-truncated" title="${escapeHtml(item.fileName)}">${escapeHtml(item.fileName)}</div>
                <div class="file-meta-row">
                  <span class="tabular-nums">${formatBytes(item.fileSize)}</span>
                </div>
              </div>
              <div class="file-row-actions">
                <button type="button" class="btn-ghost btn-download-file" data-item-id="${item.id}">
                  ${isIOS ? 'Guardar en Archivos' : '⤓'}
                </button>
              </div>
            </div>`;
        }
        break;
      }
    }

    return `
      <article class="feed-item" id="item-${item.id}" data-item-id="${item.id}" data-item-type="${item.type}">
        <div class="item-top-bar">
          <div class="item-direction-wrap">
            <span class="direction-glyph ${glyphClass}">${glyph}</span>
            <span class="item-type-label">${typeLabel}</span>
            ${pinBadge}
          </div>
          <div class="item-actions-compact">
            <button type="button" class="btn-item-action burn" title="Quemar este elemento" data-burn-id="${item.id}">🔥</button>
          </div>
        </div>
        ${contentHTML}
      </article>`;
  }

  function renderUploadingRowHTML(item) {
    const percent = item.percent !== undefined ? item.percent : 0;
    return `
      <div class="file-item-row" data-item-id="${item.id}">
        <div class="file-icon-box">⏳</div>
        <div class="file-details">
          <div class="file-name-truncated" title="${escapeHtml(item.fileName)}">${escapeHtml(item.fileName)}</div>
          <div class="file-meta-row">
            <span class="tabular-nums">${formatBytes(item.fileSize)}</span>
            <span class="tabular-nums js-percent">${percent}%</span>
            <span class="tabular-nums js-speed">${item.speed || ''}</span>
            <span class="chunk-retry-badge js-retry" style="${item.retryInfo ? '' : 'display:none;'}">${item.retryInfo || ''}</span>
          </div>
          <div class="transfer-progress-track">
            <div class="transfer-progress-bar" style="width: ${percent}%;"></div>
          </div>
        </div>
        <div class="file-row-actions">
          <button type="button" class="btn-ghost btn-cancel-transfer" data-transfer-id="${item.id}" title="Cancelar">✕</button>
        </div>
      </div>`;
  }

  function setupItemDOMInteractions(container) {
    // 1. Texto y Código: tap copia limpio con pulso; long-press abre lectura cómoda
    container.querySelectorAll('.text-item-content, .code-block-wrap').forEach(el => {
      let pressTimer = null;
      let didLongPress = false;

      const startPress = () => {
        didLongPress = false;
        pressTimer = setTimeout(() => {
          didLongPress = true;
          const item = state.items.find(i => i.id === el.dataset.itemId);
          if (item) openReaderModal(item);
        }, 420);
      };

      const cancelPress = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      el.addEventListener('pointerdown', startPress);
      el.addEventListener('pointerup', cancelPress);
      el.addEventListener('pointercancel', cancelPress);
      el.addEventListener('pointermove', cancelPress);

      el.addEventListener('click', async (e) => {
        if (e.target.classList.contains('code-lang-tag')) {
          e.stopPropagation();
          const item = state.items.find(i => i.id === el.dataset.itemId);
          if (item) openReaderModal(item);
          return;
        }
        if (didLongPress) return;
        const item = state.items.find(i => i.id === el.dataset.itemId);
        if (!item) return;
        await copyToClipboardWithPulse(item.content, el.closest('.feed-item'));
      });
    });

    // 2. Imagen en miniatura: tap abre visor completo; long-press guarda/comparte
    container.querySelectorAll('.real-img-preview').forEach(img => {
      let pressTimer = null;
      let didLongPress = false;
      const itemId = img.dataset.itemId;

      const startPress = () => {
        didLongPress = false;
        pressTimer = setTimeout(() => {
          didLongPress = true;
          const item = state.items.find(i => i.id === itemId);
          if (item) shareOrDownloadImage(item.dataUrl, item.fileName || 'imagen-puente.png');
        }, 450);
      };
      const cancelPress = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      img.addEventListener('pointerdown', startPress);
      img.addEventListener('pointerup', cancelPress);
      img.addEventListener('pointercancel', cancelPress);
      img.addEventListener('pointermove', cancelPress);

      img.addEventListener('click', () => {
        if (didLongPress) return;
        const item = state.items.find(i => i.id === itemId);
        openImageViewer(img.src, item ? (item.fileName || 'imagen-puente.png') : 'imagen-puente.png');
      });
    });

    container.querySelectorAll('.btn-save-img').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = state.items.find(i => i.id === btn.dataset.itemId);
        if (item) shareOrDownloadImage(item.dataUrl, item.fileName || 'imagen-puente.png');
      });
    });

    // 3. Tablas: copiar con formato + TSV, abrir rejilla, exportar CSV
    container.querySelectorAll('.btn-tsv-copy').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const item = state.items.find(i => i.id === btn.dataset.itemId);
        if (!item || !item.tableData) return;
        await SmartTableEditor.copyTableToClipboard(item.tableData);
        const card = btn.closest('.feed-item');
        if (card) {
          card.classList.add('copy-pulse');
          setTimeout(() => card.classList.remove('copy-pulse'), 160);
        }
        showToast('Celdas copiadas con formato y TSV');
      });
    });

    container.querySelectorAll('.btn-open-grid, .table-summary-preview').forEach(el => {
      el.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = state.items.find(i => i.id === el.dataset.itemId);
        if (!item || !item.tableData) return;
        tableEditor.open(item.tableData, (updatedTable) => {
          sendWS({
            type: 'UPDATE_ITEM',
            roomId: state.currentRoomId,
            itemId: item.id,
            patch: { tableData: updatedTable }
          });
          item.tableData = updatedTable;
          renderFeed();
        });
      });
    });

    container.querySelectorAll('.btn-download-csv').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = state.items.find(i => i.id === btn.dataset.itemId);
        if (item && item.tableData) downloadCSVFromTable(item.tableData);
      });
    });

    // 4. Archivos: descargar / compartir, long-press acciones (renombrar, fijar, quemar), drag-out escritorio
    container.querySelectorAll('.file-item-row').forEach(row => {
      const itemId = row.dataset.itemId;
      const item = state.items.find(i => i.id === itemId);
      if (!item || item.isUploading) return;

      // Arrastrar fuera del navegador en escritorio
      if (!isIOS && item.downloadUrl) {
        row.addEventListener('dragstart', (e) => {
          const absUrl = `${window.location.origin}${item.downloadUrl}`;
          const mime = item.fileMime || 'application/octet-stream';
          e.dataTransfer.setData('DownloadURL', `${mime}:${item.fileName}:${absUrl}`);
        });
      }

      // Long-press para Renombrar / Fijar / Quemar
      let pressTimer = null;
      const startPress = () => {
        pressTimer = setTimeout(() => openFileActionsSheet(item), 450);
      };
      const cancelPress = () => {
        if (pressTimer) {
          clearTimeout(pressTimer);
          pressTimer = null;
        }
      };

      row.addEventListener('pointerdown', startPress);
      row.addEventListener('pointerup', cancelPress);
      row.addEventListener('pointercancel', cancelPress);
      row.addEventListener('pointermove', cancelPress);
      row.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        openFileActionsSheet(item);
      });
    });

    container.querySelectorAll('.btn-download-file').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const item = state.items.find(i => i.id === btn.dataset.itemId);
        if (item) handleFileDownloadOrShare(item);
      });
    });

    container.querySelectorAll('.btn-cancel-transfer').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        cancelTransfer(btn.dataset.transferId);
      });
    });

    container.querySelectorAll('.btn-item-action.burn').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        burnItem(btn.dataset.burnId);
      });
    });

    // 5. Deslizar para quemar elementos de peso ligero (texto, código, imagen, tabla)
    container.querySelectorAll('.feed-item').forEach(card => {
      const type = card.dataset.itemType;
      if (type === 'file') return; // Archivos solo en menú o botón

      let startX = 0;
      let startY = 0;
      let tracking = false;
      let currentDx = 0;

      card.addEventListener('touchstart', (e) => {
        if (e.touches.length !== 1) return;
        startX = e.touches[0].clientX;
        startY = e.touches[0].clientY;
        currentDx = 0;
        tracking = true;
      }, { passive: true });

      card.addEventListener('touchmove', (e) => {
        if (!tracking || e.touches.length !== 1) return;
        const dx = e.touches[0].clientX - startX;
        const dy = e.touches[0].clientY - startY;
        if (Math.abs(dy) > Math.abs(dx) && Math.abs(dx) < 16) {
          tracking = false;
          card.style.transform = '';
          card.style.opacity = '';
          return;
        }
        if (Math.abs(dx) > 18) {
          currentDx = dx;
          card.style.transform = `translateX(${dx * 0.55}px)`;
          card.style.opacity = String(Math.max(0.25, 1 - Math.abs(dx) / 220));
        }
      }, { passive: true });

      card.addEventListener('touchend', () => {
        if (!tracking) return;
        tracking = false;
        if (Math.abs(currentDx) > 105) {
          burnItem(card.dataset.itemId);
        } else {
          card.style.transform = '';
          card.style.opacity = '';
        }
      });
    });
  }

  // ==========================================================================
  // Acciones de Elemento (Copiar, Lectura Cómoda, Sheet, Quemar, Descarga)
  // ==========================================================================
  async function copyToClipboardWithPulse(text, cardElement) {
    try {
      await navigator.clipboard.writeText(text);
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
    }

    if (cardElement) {
      cardElement.classList.add('copy-pulse');
      setTimeout(() => cardElement.classList.remove('copy-pulse'), 160);
    }
    showToast('Copiado');
  }

  function burnItem(itemId) {
    sendWS({
      type: 'BURN_ITEM',
      roomId: state.currentRoomId,
      itemId
    });
    animateBurnItem(itemId);
  }

  function animateBurnItem(itemId) {
    const el = document.getElementById(`item-${itemId}`);
    if (el) {
      el.classList.add('burn-exit');
      setTimeout(() => {
        state.items = state.items.filter(i => i.id !== itemId);
        updateFilterCounts();
        renderFeed();
      }, 180);
    } else {
      state.items = state.items.filter(i => i.id !== itemId);
      updateFilterCounts();
      renderFeed();
    }
  }

  function openReaderModal(item) {
    readerItemId = item.id;
    const modal = document.getElementById('reader-modal');
    const badge = document.getElementById('reader-lang-badge');
    const body = document.getElementById('reader-body');
    const select = document.getElementById('reader-lang-select');
    const closeBtn = document.getElementById('btn-close-reader');
    const copyBtn = document.getElementById('btn-reader-copy');
    const burnBtn = document.getElementById('btn-reader-burn');

    const renderContent = (lang) => {
      if (lang && lang !== 'text') {
        const hl = SyntaxHighlighter.highlight(item.content, lang);
        badge.textContent = hl.label.toUpperCase();
        body.className = 'reader-body is-code tabular-nums';
        body.innerHTML = hl.html;
      } else {
        badge.textContent = 'TEXTO';
        body.className = 'reader-body';
        body.textContent = item.content;
      }
    };

    const currentLang = item.type === 'code' ? (item.lang || 'text') : 'text';
    select.value = SyntaxHighlighter.LANGUAGES[currentLang] ? currentLang : 'text';
    renderContent(select.value);

    select.onchange = () => {
      const nextLang = select.value;
      const nextType = nextLang === 'text' ? 'text' : 'code';
      item.lang = nextLang;
      item.type = nextType;
      renderContent(nextLang);
      renderFeed();
      sendWS({
        type: 'UPDATE_ITEM',
        roomId: state.currentRoomId,
        itemId: item.id,
        patch: { lang: nextLang, type: nextType }
      });
    };

    const close = () => {
      readerItemId = null;
      modal.classList.remove('active');
      document.body.classList.remove('modal-open');
    };

    closeBtn.onclick = close;
    copyBtn.onclick = async () => {
      await copyToClipboardWithPulse(item.content, null);
      close();
    };
    burnBtn.onclick = () => {
      close();
      burnItem(item.id);
    };

    modal.classList.add('active');
    document.body.classList.add('modal-open');
  }

  function openFileActionsSheet(item) {
    const modal = document.getElementById('item-actions-modal');
    const title = document.getElementById('sheet-item-title');
    const list = document.getElementById('sheet-actions-list');
    const closeBtn = document.getElementById('btn-close-sheet');

    title.textContent = item.fileName;
    list.innerHTML = `
      <button type="button" class="action-sheet-btn" id="sheet-act-save">
        <span>${isIOS ? 'Guardar en Archivos' : 'Descargar'}</span><span>⤓</span>
      </button>
      <button type="button" class="action-sheet-btn" id="sheet-act-rename">
        <span>Renombrar archivo</span><span>✎</span>
      </button>
      <button type="button" class="action-sheet-btn" id="sheet-act-pin">
        <span>${item.pinned ? 'Desfijar elemento' : 'Fijar elemento'}</span><span>📌</span>
      </button>
      <button type="button" class="action-sheet-btn danger" id="sheet-act-burn">
        <span>Quemar archivo</span><span>🔥</span>
      </button>
    `;

    const close = () => {
      modal.classList.remove('active');
      document.body.classList.remove('modal-open');
    };

    closeBtn.onclick = close;

    list.querySelector('#sheet-act-save').onclick = () => {
      close();
      handleFileDownloadOrShare(item);
    };

    list.querySelector('#sheet-act-rename').onclick = () => {
      close();
      openRoomNameModal({
        mode: 'rename',
        initialName: item.fileName,
        onConfirm: (newName) => {
          item.fileName = newName;
          renderFeed();
          sendWS({
            type: 'UPDATE_ITEM',
            roomId: state.currentRoomId,
            itemId: item.id,
            patch: { fileName: newName }
          });
        }
      });
    };

    list.querySelector('#sheet-act-pin').onclick = () => {
      close();
      item.pinned = !item.pinned;
      renderFeed();
      sendWS({
        type: 'UPDATE_ITEM',
        roomId: state.currentRoomId,
        itemId: item.id,
        patch: { pinned: item.pinned }
      });
    };

    list.querySelector('#sheet-act-burn').onclick = () => {
      close();
      burnItem(item.id);
    };

    modal.classList.add('active');
    document.body.classList.add('modal-open');
  }

  function shareOrDownloadImage(dataUrl, fileName) {
    if (isIOS && navigator.share) {
      fetch(dataUrl)
        .then(res => res.blob())
        .then(blob => {
          const file = new File([blob], fileName, { type: blob.type || 'image/png' });
          return navigator.share({ files: [file], title: 'BeerPass' });
        })
        .catch(() => triggerDirectDownload(dataUrl, fileName));
    } else {
      triggerDirectDownload(dataUrl, fileName);
    }
  }

  function handleFileDownloadOrShare(item) {
    const url = item.downloadUrl;
    if (!url) {
      showToast('Archivo aún no disponible');
      return;
    }

    if (isIOS && navigator.share) {
      showToast('Preparando para Archivos...');
      fetch(url)
        .then(r => r.blob())
        .then(blob => {
          const f = new File([blob], item.fileName, { type: item.fileMime || 'application/octet-stream' });
          return navigator.share({ files: [f] });
        })
        .catch(() => triggerDirectDownload(url, item.fileName));
    } else {
      triggerDirectDownload(url, item.fileName);
    }
  }

  function triggerDirectDownload(url, fileName) {
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
  }

  function downloadCSVFromTable(tableData) {
    const escapeCSV = (val) => {
      const s = String(val || '');
      return (s.includes(',') || s.includes('"') || s.includes('\n')) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const rows = SmartTableEditor.getNormalizedRows(tableData);
    const cols = Math.max(0, ...rows.map(r => r.length));
    const lines = rows.map(r => {
      const cells = [];
      for (let i = 0; i < cols; i++) cells.push(escapeCSV(r[i]));
      return cells.join(',');
    });
    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    triggerDirectDownload(url, `beerpass-tabla-${Date.now()}.csv`);
    URL.revokeObjectURL(url);
  }

  // ==========================================================================
  // Estados Vacíos Diseñados por Contexto
  // ==========================================================================
  function getEmptyStateHTML() {
    switch (state.currentFilter) {
      case 'texto':
        return `
          <div class="empty-state-view">
            <div class="empty-state-icon">⌘</div>
            <div class="empty-state-title">Sin texto ni código</div>
            <p class="empty-state-body">Pega scripts de Python, macros de Visual Basic o notas abajo. Toca para copiar limpio; mantén pulsado para leer.</p>
            <span class="empty-state-tagline">esto no es una nube</span>
          </div>`;

      case 'imágenes':
        return `
          <div class="empty-state-view">
            <div class="empty-state-icon">🖼</div>
            <div class="empty-state-title">Sin imágenes en esta sala</div>
            <p class="empty-state-body">Pasa capturas o documentos desde Archivo abajo, o arrastra imágenes al navegador en escritorio.</p>
            <span class="empty-state-tagline">queda en los dos lados</span>
          </div>`;

      case 'tablas':
        return `
          <div class="empty-state-view">
            <div class="empty-state-icon">⊞</div>
            <div class="empty-state-title">Sin tablas formateadas</div>
            <p class="empty-state-body">Pega celdas desde Excel en la caja de texto o toca "Tabla" para abrir la rejilla con copia TSV directa.</p>
            <span class="empty-state-tagline">tsv directo a excel</span>
          </div>`;

      case 'archivos':
        return `
          <div class="empty-state-view">
            <div class="empty-state-icon">📎</div>
            <div class="empty-state-title">Sin archivos pesados</div>
            <p class="empty-state-body">Envía documentos desde tu iPhone o suéltalos aquí desde Chrome para descargarlos arrastrando.</p>
            <span class="empty-state-tagline">sin carpetas ni cuentas</span>
          </div>`;

      default:
        return `
          <div class="empty-state-view">
            <div class="empty-state-icon">⇄</div>
            <div class="empty-state-title">BeerPass listo en "${escapeHtml(state.currentRoom.name)}"</div>
            <p class="empty-state-body">Esto no es una nube. Lo que pases aquí queda en los dos lados hasta que decidas quemarlo.</p>
            <span class="empty-state-tagline">${state.currentRoom.pinned ? 'sala fijada' : 'permanece aquí hasta que la quemes'}</span>
          </div>`;
    }
  }

  // ==========================================================================
  // Listeners e Indicadores de UI
  // ==========================================================================
  function setupUIListeners() {
    const textInput = document.getElementById('main-text-input');
    const sendBtn = document.getElementById('btn-send-main');

    sendBtn.addEventListener('click', handleSendFromInput);
    textInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !isIOS) {
        e.preventDefault();
        handleSendFromInput();
      }
    });

    textInput.addEventListener('input', () => {
      textInput.style.height = 'auto';
      textInput.style.height = `${Math.min(textInput.scrollHeight, 120)}px`;
    });

    document.getElementById('btn-quick-table').addEventListener('click', () => {
      tableEditor.open(null, (savedTable) => {
        sendItem({
          type: 'table',
          tableData: savedTable
        });
      });
    });

    document.getElementById('btn-quick-room').addEventListener('click', promptCreateRoom);

    const fileInput = document.getElementById('hidden-file-input');
    document.getElementById('btn-quick-file').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
      const file = e.target.files[0];
      if (file) handleFileSelected(file);
      fileInput.value = '';
    });

    document.querySelectorAll('.filter-pill').forEach(pill => {
      pill.addEventListener('click', () => {
        document.querySelectorAll('.filter-pill').forEach(p => p.classList.remove('active'));
        pill.classList.add('active');
        state.currentFilter = pill.dataset.filter;
        renderFeed();
      });
    });

    document.getElementById('btn-pin-room').addEventListener('click', () => togglePinRoom(state.currentRoomId));
    document.getElementById('btn-burn-room').addEventListener('click', () => promptBurnRoom(state.currentRoomId, state.currentRoom.name));
    document.getElementById('room-name-display').addEventListener('click', promptRenameRoom);

    document.getElementById('btn-toggle-sidebar').addEventListener('click', toggleSidebar);
    document.getElementById('btn-close-sidebar').addEventListener('click', closeSidebar);
    document.getElementById('sidebar-backdrop').addEventListener('click', closeSidebar);
    document.getElementById('btn-sidebar-new-room').addEventListener('click', () => {
      if (window.innerWidth < 860) closeSidebar();
      promptCreateRoom();
    });

    if (!isIOS) {
      window.addEventListener('dragover', (e) => e.preventDefault());
      window.addEventListener('drop', (e) => {
        e.preventDefault();
        if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
          handleFileSelected(e.dataTransfer.files[0]);
        }
      });
    }
  }

  function updateRoomBarUI() {
    const nameEl = document.getElementById('room-name-display');
    const metaEl = document.getElementById('room-meta-pill');
    const badgeEl = document.getElementById('lifespan-badge');
    const pinBtn = document.getElementById('btn-pin-room');

    if (nameEl) nameEl.textContent = state.currentRoom.name;
    if (metaEl) {
      const count = state.items.length;
      const activity = formatRelativeTime(state.currentRoom.lastActivity || Date.now());
      metaEl.textContent = `${count} · ${activity}`;
    }

    if (badgeEl) {
      if (state.currentRoom.pinned) {
        badgeEl.textContent = 'Fijada 📌';
        badgeEl.classList.add('pinned');
        badgeEl.style.display = 'inline-flex';
      } else {
        badgeEl.style.display = 'none';
      }
    }

    if (pinBtn) {
      pinBtn.classList.toggle('pinned', Boolean(state.currentRoom.pinned));
      pinBtn.title = state.currentRoom.pinned ? 'Desfijar sala' : 'Fijar sala';
    }
  }

  function updateFilterCounts() {
    const counts = {
      todo: state.items.length,
      texto: state.items.filter(i => i.type === 'text' || i.type === 'code').length,
      imágenes: state.items.filter(i => i.type === 'image').length,
      tablas: state.items.filter(i => i.type === 'table').length,
      archivos: state.items.filter(i => i.type === 'file').length
    };

    document.querySelectorAll('.filter-pill').forEach(pill => {
      const f = pill.dataset.filter;
      const countEl = pill.querySelector('.count');
      if (countEl && counts[f] !== undefined) {
        countEl.textContent = counts[f];
      }
    });
  }

  function updatePeerStatus(connected) {
    const dot = document.getElementById('peer-dot');
    const label = document.getElementById('peer-status-label');
    if (!dot || !label) return;

    if (connected) {
      dot.classList.add('connected');
      label.textContent = state.peerCount > 1 ? `${state.peerCount} en sala` : 'en línea';
    } else {
      dot.classList.remove('connected');
      label.textContent = 'reconectando';
    }
  }

  function openImageViewer(src, fileName = 'imagen-puente.png') {
    const modal = document.getElementById('image-viewer-modal');
    const img = document.getElementById('full-image-preview');
    const saveBtn = document.getElementById('btn-viewer-save');
    const closeBtn = document.getElementById('btn-viewer-close');

    img.src = src;
    modal.classList.add('active');
    document.body.classList.add('modal-open');

    const close = () => {
      modal.classList.remove('active');
      document.body.classList.remove('modal-open');
    };

    closeBtn.onclick = (e) => {
      e.stopPropagation();
      close();
    };
    saveBtn.onclick = (e) => {
      e.stopPropagation();
      shareOrDownloadImage(src, fileName);
    };
    modal.onclick = (e) => {
      if (e.target === modal) close();
    };
  }

  function openConfirmModal({ badge, title, body, confirmText, cancelText = 'Cancelar', isDanger, onConfirm, onCancel }) {
    const modal = document.getElementById('confirm-modal');
    const badgeEl = document.getElementById('confirm-badge');
    const titleEl = document.getElementById('confirm-title');
    const bodyEl = document.getElementById('confirm-body');
    const confirmBtn = document.getElementById('btn-confirm-action');
    const cancelBtn = document.getElementById('btn-confirm-cancel');

    badgeEl.textContent = badge;
    badgeEl.className = isDanger ? 'modal-badge-burn' : 'modal-badge-accent';
    titleEl.textContent = title;
    bodyEl.textContent = body;
    confirmBtn.textContent = confirmText;
    confirmBtn.className = isDanger ? 'btn-danger-burn' : 'btn-primary';
    cancelBtn.textContent = cancelText;

    modal.classList.add('active');
    document.body.classList.add('modal-open');

    const cleanup = () => {
      modal.classList.remove('active');
      document.body.classList.remove('modal-open');
    };

    confirmBtn.onclick = () => {
      cleanup();
      if (onConfirm) onConfirm();
    };

    cancelBtn.onclick = () => {
      cleanup();
      if (onCancel) onCancel();
    };
  }

  // ==========================================================================
  // Menú Desplegable Izquierdo de Salas (estilo chat de IA)
  // ==========================================================================
  function initSidebarState() {
    const sidebar = document.getElementById('rooms-sidebar');
    if (!sidebar) return;
    if (window.innerWidth >= 860) {
      sidebar.classList.remove('collapsed');
    } else {
      sidebar.classList.remove('mobile-open');
    }
  }

  function toggleSidebar() {
    const sidebar = document.getElementById('rooms-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (!sidebar) return;

    if (window.innerWidth < 860) {
      const opening = !sidebar.classList.contains('mobile-open');
      sidebar.classList.toggle('mobile-open', opening);
      if (backdrop) backdrop.classList.toggle('active', opening);
      if (opening) sendWS({ type: 'GET_ROOMS_LIST' });
    } else {
      const collapsing = !sidebar.classList.contains('collapsed');
      sidebar.classList.toggle('collapsed', collapsing);
      if (!collapsing) sendWS({ type: 'GET_ROOMS_LIST' });
    }
  }

  function closeSidebar() {
    const sidebar = document.getElementById('rooms-sidebar');
    const backdrop = document.getElementById('sidebar-backdrop');
    if (!sidebar) return;

    if (window.innerWidth < 860) {
      sidebar.classList.remove('mobile-open');
      if (backdrop) backdrop.classList.remove('active');
    } else {
      sidebar.classList.add('collapsed');
    }
  }

  function renderRoomsList() {
    const container = document.getElementById('rooms-list-container');
    if (!container) return;

    if (state.roomsList.length === 0) {
      container.innerHTML = `
        <div class="empty-state-view" style="padding: 20px;">
          <div class="empty-state-icon">⇄</div>
          <div class="empty-state-title">Sin salas activas</div>
          <p class="empty-state-body">Crea una sala plana arriba o usa "hoy" para pasar facturas, código o archivos en ambos lados.</p>
          <span class="empty-state-tagline">esto no es una nube</span>
        </div>`;
      return;
    }

    let html = '';
    for (const r of state.roomsList) {
      const isCurrent = r.id === state.currentRoomId;
      const activityText = formatRelativeTime(r.lastActivity);
      html += `
        <div class="room-list-item ${isCurrent ? 'active' : ''}" data-room-id="${escapeHtml(r.id)}">
          <div class="room-item-details">
            <span class="room-item-name">${escapeHtml(r.name)}</span>
            <div class="room-item-meta tabular-nums">
              <span>${r.itemsCount} elem.</span>
              <span>·</span>
              <span>${activityText}</span>
              ${r.pinned ? '<span class="lifespan-badge pinned">📌</span>' : ''}
            </div>
          </div>
          <div class="room-list-actions">
            <button type="button" class="room-list-btn ${r.pinned ? 'pinned' : ''}" data-pin-room="${escapeHtml(r.id)}" title="${r.pinned ? 'Desfijar' : 'Fijar'}">📌</button>
            <button type="button" class="room-list-btn burn" data-burn-room="${escapeHtml(r.id)}" data-burn-name="${escapeHtml(r.name)}" title="Quemar sala">🔥</button>
          </div>
        </div>`;
    }

    container.innerHTML = html;

    container.querySelectorAll('.room-list-item').forEach(itemEl => {
      itemEl.addEventListener('click', (e) => {
        if (e.target.closest('.room-list-actions')) return;
        const roomId = itemEl.dataset.roomId;
        switchRoom(roomId);
        if (window.innerWidth < 860) closeSidebar();
      });
    });

    container.querySelectorAll('[data-pin-room]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        togglePinRoom(btn.dataset.pinRoom);
      });
    });

    container.querySelectorAll('[data-burn-room]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        promptBurnRoom(btn.dataset.burnRoom, btn.dataset.burnName);
      });
    });
  }

  function showToast(msg) {
    const toast = document.getElementById('toast-notification');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.add('show');
    setTimeout(() => toast.classList.remove('show'), 1800);
  }

  function updateSingleTransferUI(transferId, percent, speed, retryInfo) {
    const card = document.getElementById(`item-${transferId}`);
    if (!card) return;
    const bar = card.querySelector('.transfer-progress-bar');
    if (bar) bar.style.width = `${percent}%`;
    const pctEl = card.querySelector('.js-percent');
    if (pctEl) pctEl.textContent = `${percent}%`;
    const speedEl = card.querySelector('.js-speed');
    if (speedEl) speedEl.textContent = speed || '';
    const retryEl = card.querySelector('.js-retry');
    if (retryEl) {
      if (retryInfo) {
        retryEl.textContent = retryInfo;
        retryEl.style.display = '';
      } else {
        retryEl.style.display = 'none';
      }
    }
  }

  function updateRemoteTransferProgressUI(msg) {
    let item = state.items.find(i => i.id === msg.transferId);
    if (!item) {
      item = {
        id: msg.transferId,
        type: 'file',
        fileName: msg.fileName || 'Recibiendo archivo...',
        fileSize: msg.fileSize || 0,
        percent: msg.percent || 0,
        speed: msg.speed || '',
        isUploading: true,
        senderDeviceId: 'remote'
      };
      state.items.unshift(item);
      renderFeed();
    } else {
      item.percent = msg.percent;
      item.speed = msg.speed;
      updateSingleTransferUI(msg.transferId, msg.percent, msg.speed, null);
    }
  }

  // ==========================================================================
  // Auxiliares
  // ==========================================================================
  function getItemTypeLabel(type) {
    switch (type) {
      case 'text': return 'Texto';
      case 'code': return 'Código';
      case 'image': return 'Imagen';
      case 'table': return 'Tabla';
      case 'file': return 'Archivo';
      default: return 'Elemento';
    }
  }

  function getFileIcon(name = '') {
    const ext = name.split('.').pop().toLowerCase();
    if (['pdf'].includes(ext)) return '📕';
    if (['zip', 'rar', '7z', 'tar', 'gz'].includes(ext)) return '🗜';
    if (['csv', 'tsv'].includes(ext)) return '📊';
    if (['py', 'bas', 'vba', 'js', 'ts', 'sql'].includes(ext)) return '💻';
    return '📄';
  }

  function formatBytes(bytes) {
    if (!bytes || bytes === 0) return '0 B';
    const k = 1024;
    const sizes = ['B', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(1)) + ' ' + sizes[i];
  }

  function formatDuration(sec) {
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${m}m ${s}s`;
  }

  function formatRelativeTime(ts) {
    const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60000));
    if (diffMin < 1) return 'ahora';
    if (diffMin < 60) return `hace ${diffMin}m`;
    const diffH = Math.floor(diffMin / 60);
    if (diffH < 24) return `hace ${diffH}h`;
    return `hace ${Math.floor(diffH / 24)}d`;
  }

  function escapeHtml(str) {
    if (!str) return '';
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
})();
