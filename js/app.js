(() => {
  const API_URL = ((window.APP_CONFIG && window.APP_CONFIG.API_URL) || 'http://localhost:3000').replace(/\/$/, '');

  if (window.pdfjsLib) {
    window.pdfjsLib.GlobalWorkerOptions.workerSrc =
      'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
  }

  const CATEGORIES = [
    'ciencia',
    'ciencia ficción',
    'cuentos',
    'filosofía',
    'historia',
    'literatura',
    'otros',
    'poesía',
    'teatro'
  ];

  let authToken = localStorage.getItem('biblioteca_token') || '';
  let currentUser = JSON.parse(localStorage.getItem('biblioteca_user') || 'null');
  let activeCategory = 'todas';
  let searchQuery = '';
  let currentBooks = [];
  let activeBook = null;
  let socket = null;
  let pendingReportMsg = null;
  let pendingEscalateReportId = null;

  // Estado del visor PDF.js y enlaces a citas
  let pdfDocInstance = null;
  let currentPageNum = 1;
  let pdfScale = 1.15;
  let isRenderingPage = false;
  let pendingPageTarget = null;
  let activeHighlightQuote = '';
  let selectedPdfText = '';
  let pendingDeepLink = parseDeepLinkFromUrl();

  // Modales Bootstrap
  const authModal = new bootstrap.Modal(document.getElementById('authModal'));
  const uploadBookModal = new bootstrap.Modal(document.getElementById('uploadBookModal'));
  const readerModal = new bootstrap.Modal(document.getElementById('readerModal'));
  const reportMsgModal = new bootstrap.Modal(document.getElementById('reportMsgModal'));
  const escalateModal = new bootstrap.Modal(document.getElementById('escalateModal'));

  // =========================================================================
  // UTILIDADES
  // =========================================================================
  function parseDeepLinkFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const bookId = params.get('book');
    if (!bookId) return null;
    const page = Math.max(1, parseInt(params.get('page') || '1', 10) || 1);
    const quote = (params.get('quote') || '').trim();
    return { bookId, page, quote };
  }

  function buildShareUrl(bookId, page, quote = '') {
    const base = window.location.href.split('?')[0].split('#')[0];
    const params = new URLSearchParams();
    params.set('book', bookId);
    params.set('page', String(page));
    if (quote && quote.trim()) {
      params.set('quote', quote.trim().slice(0, 180));
    }
    return `${base}?${params.toString()}`;
  }

  async function copyToClipboard(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) {
      // Fallback abajo
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      ta.remove();
      return ok;
    } catch (_) {
      window.prompt('Copia este enlace:', text);
      return false;
    }
  }

  function normalizeText(str) {
    return String(str || '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function showToast(message, type = 'dark') {
    const container = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = `toast align-items-center text-bg-${type} border-0`;
    el.setAttribute('role', 'alert');
    el.innerHTML = `
      <div class="d-flex">
        <div class="toast-body">${escapeHtml(message)}</div>
        <button type="button" class="btn-close btn-close-white me-2 m-auto" data-bs-dismiss="toast"></button>
      </div>
    `;
    container.appendChild(el);
    const toast = new bootstrap.Toast(el, { delay: 3600 });
    toast.show();
    el.addEventListener('hidden.bs.toast', () => el.remove());
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');
  }

  async function apiFetch(url, options = {}) {
    const headers = options.headers || {};
    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`;
    }
    const fullUrl = url.startsWith('http') ? url : `${API_URL}${url}`;
    const res = await fetch(fullUrl, { ...options, headers });
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('application/json') ? await res.json() : await res.text();
    if (!res.ok) {
      const msg = (data && data.error) || `Error HTTP ${res.status}`;
      throw new Error(msg);
    }
    return data;
  }

  // =========================================================================
  // NAVEGACIÓN Y SESIÓN
  // =========================================================================
  function switchSection(sectionId) {
    ['catalogSection', 'moderationSection', 'adminSection'].forEach((id) => {
      document.getElementById(id).classList.toggle('d-none', id !== sectionId);
    });
    document.querySelectorAll('[data-section]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.section === sectionId);
    });

    if (sectionId === 'moderationSection') loadModerationReports();
    if (sectionId === 'adminSection') loadAdminDashboard();
  }

  document.querySelectorAll('[data-section]').forEach((btn) => {
    btn.addEventListener('click', () => switchSection(btn.dataset.section));
  });

  document.getElementById('brandLink').addEventListener('click', (e) => {
    e.preventDefault();
    switchSection('catalogSection');
  });

  document.querySelectorAll('[data-auth-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tab = btn.dataset.authTab === 'register' ? '#tabRegisterBtn' : '#tabLoginBtn';
      bootstrap.Tab.getOrCreateInstance(document.querySelector(tab)).show();
    });
  });

  function updateSessionUI() {
    const isAuth = Boolean(authToken && currentUser);
    document.getElementById('guestActions').classList.toggle('d-none', isAuth);
    document.getElementById('userActions').classList.toggle('d-none', !isAuth);
    document.getElementById('userActions').classList.toggle('d-flex', isAuth);
    document.getElementById('btnOpenUpload').classList.toggle('d-none', !isAuth);

    const isModOrAdmin = isAuth && ['MODERATOR', 'ADMIN'].includes(currentUser.globalRole);
    const isAdmin = isAuth && currentUser.globalRole === 'ADMIN';

    document.getElementById('navModerationItem').classList.toggle('d-none', !isModOrAdmin);
    document.getElementById('navAdminItem').classList.toggle('d-none', !isAdmin);

    if (isAuth) {
      document.getElementById('navUsername').textContent = currentUser.displayName || currentUser.username;
      const roleBadge = document.getElementById('navRoleBadge');
      roleBadge.textContent = currentUser.globalRole;
      roleBadge.className = `badge ms-1 badge-role-${currentUser.globalRole}`;
      if (isModOrAdmin) refreshNotificationBadges();
    } else {
      switchSection('catalogSection');
    }
  }

  async function refreshSession() {
    if (!authToken) {
      updateSessionUI();
      return;
    }
    try {
      const data = await apiFetch('/api/users/me');
      currentUser = data.user;
      localStorage.setItem('biblioteca_user', JSON.stringify(currentUser));
    } catch {
      authToken = '';
      currentUser = null;
      localStorage.removeItem('biblioteca_token');
      localStorage.removeItem('biblioteca_user');
    }
    updateSessionUI();
  }

  async function tryOpenPendingDeepLink() {
    if (!pendingDeepLink) return;

    if (!authToken || !currentUser) {
      showToast('Inicia sesión para abrir la página y fragmento compartido', 'warning');
      authModal.show();
      return;
    }

    const link = pendingDeepLink;
    const book = currentBooks.find((b) => String(b.id) === String(link.bookId));
    if (!book) {
      showToast('El libro del enlace compartido no fue encontrado', 'danger');
      pendingDeepLink = null;
      return;
    }

    pendingDeepLink = null;
    await openBookReader(book, { page: link.page, quote: link.quote });
  }

  document.getElementById('loginForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          identifier: document.getElementById('loginIdentifier').value.trim(),
          password: document.getElementById('loginPassword').value
        })
      });
      authToken = data.token;
      currentUser = data.user;
      localStorage.setItem('biblioteca_token', authToken);
      localStorage.setItem('biblioteca_user', JSON.stringify(currentUser));
      authModal.hide();
      e.target.reset();
      updateSessionUI();
      await loadBooks();
      showToast(`Bienvenido, ${currentUser.displayName || currentUser.username}`, 'success');
      if (pendingDeepLink) {
        await tryOpenPendingDeepLink();
      }
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  document.getElementById('registerForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await apiFetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: document.getElementById('regUsername').value.trim(),
          displayName: document.getElementById('regDisplayName').value.trim(),
          email: document.getElementById('regEmail').value.trim(),
          password: document.getElementById('regPassword').value
        })
      });
      e.target.reset();
      bootstrap.Tab.getOrCreateInstance(document.querySelector('#tabLoginBtn')).show();
      showToast('Cuenta creada. Ahora puedes iniciar sesión.', 'success');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  document.getElementById('btnLogout').addEventListener('click', () => {
    authToken = '';
    currentUser = null;
    localStorage.removeItem('biblioteca_token');
    localStorage.removeItem('biblioteca_user');
    if (socket) {
      socket.disconnect();
      socket = null;
    }
    updateSessionUI();
    loadBooks();
    showToast('Sesión cerrada', 'secondary');
  });

  // =========================================================================
  // CATEGORÍAS Y CATÁLOGO DE LIBROS (CARDS GRANDES 350x500)
  // =========================================================================
  function renderCategories() {
    const pillsContainer = document.getElementById('categoryPills');
    const select = document.getElementById('bookCategorySelect');

    const allCats = ['todas', ...CATEGORIES];
    pillsContainer.innerHTML = allCats
      .map(
        (cat) =>
          `<button class="category-pill ${cat === activeCategory ? 'active' : ''}" data-cat="${cat}">${cat}</button>`
      )
      .join('');

    pillsContainer.querySelectorAll('.category-pill').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCategory = btn.dataset.cat;
        renderCategories();
        loadBooks();
      });
    });

    select.innerHTML = CATEGORIES.map(
      (cat) => `<option value="${cat}">${cat.charAt(0).toUpperCase() + cat.slice(1)}</option>`
    ).join('');
  }

  let searchTimer = null;
  document.getElementById('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      searchQuery = e.target.value.trim();
      loadBooks();
    }, 250);
  });

  async function loadBooks() {
    const grid = document.getElementById('booksGrid');
    try {
      const params = new URLSearchParams();
      if (activeCategory !== 'todas') params.set('category', activeCategory);
      if (searchQuery) params.set('search', searchQuery);

      const data = await apiFetch(`/api/pdfs?${params.toString()}`);
      currentBooks = data.pdfs || [];
      document.getElementById('booksCountLabel').textContent =
        `${currentBooks.length} ${currentBooks.length === 1 ? 'libro' : 'libros'}`;

      if (currentBooks.length === 0) {
        grid.innerHTML = `
          <div class="col-12 text-center py-5">
            <i class="bi bi-journal-x fs-1 text-muted d-block mb-2"></i>
            <p class="text-muted mb-0">No hay libros publicados en esta categoría todavía.</p>
          </div>
        `;
        return;
      }

      grid.innerHTML = currentBooks
        .map((book) => {
          const canDelete =
            currentUser &&
            (['ADMIN', 'MODERATOR'].includes(currentUser.globalRole) ||
              (book.uploadedBy && String(book.uploadedBy._id || book.uploadedBy) === String(currentUser.id)));

          const coverHtml = book.hasCover
            ? `<img src="${API_URL}${book.coverUrl}" alt="${escapeHtml(book.title)}" class="book-cover-img" loading="lazy" />`
            : `<div class="book-cover-placeholder">
                 <i class="bi bi-book"></i>
                 <div class="font-serif fw-bold fs-5">${escapeHtml(book.title)}</div>
               </div>`;

          return `
            <div class="col-12 col-sm-6 col-lg-4">
              <article class="book-card">
                <div class="book-cover-wrapper">
                  ${coverHtml}
                  <span class="book-category-tag">${escapeHtml(book.category)}</span>
                </div>
                <div class="book-card-body">
                  <h3 class="book-title">${escapeHtml(book.title)}</h3>
                  <div class="book-author"><i class="bi bi-feather me-1"></i>${escapeHtml(book.author)}</div>
                  <p class="book-desc">${escapeHtml(book.description || 'Sin reseña disponible.')}</p>
                  <div class="d-flex gap-2 mt-auto">
                    <button class="btn btn-terracotta btn-sm flex-grow-1 py-2 btn-open-reader" data-id="${book.id}">
                      <i class="bi bi-book-half me-1"></i>Leer y Chat
                    </button>
                    ${
                      canDelete
                        ? `<button class="btn btn-outline-danger btn-sm px-3 btn-delete-book" data-id="${book.id}" title="Eliminar libro">
                             <i class="bi bi-trash"></i>
                           </button>`
                        : ''
                    }
                  </div>
                </div>
              </article>
            </div>
          `;
        })
        .join('');

      grid.querySelectorAll('.btn-open-reader').forEach((btn) => {
        btn.addEventListener('click', () => {
          const book = currentBooks.find((b) => String(b.id) === btn.dataset.id);
          if (book) openBookReader(book);
        });
      });

      grid.querySelectorAll('.btn-delete-book').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('¿Eliminar este libro y su chat asociado?')) return;
          try {
            await apiFetch(`/api/pdfs/${btn.dataset.id}`, { method: 'DELETE' });
            showToast('Libro eliminado', 'success');
            loadBooks();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });
    } catch (err) {
      grid.innerHTML = `<div class="col-12 text-center text-danger py-4">${escapeHtml(err.message)}</div>`;
    }
  }

  // Vista previa de portada 350x500 al subir libro
  document.getElementById('bookCoverInput').addEventListener('change', (e) => {
    const file = e.target.files[0];
    const box = document.getElementById('coverPreviewBox');
    if (!file) {
      box.innerHTML = '<span class="text-muted small px-2">Vista previa 350×500</span>';
      return;
    }
    const url = URL.createObjectURL(file);
    box.innerHTML = `<img src="${url}" alt="Vista previa" />`;
  });

  document.getElementById('uploadBookForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pdfInput = document.getElementById('bookPdfInput');
    const coverInput = document.getElementById('bookCoverInput');
    if (!pdfInput.files.length) return;

    const formData = new FormData();
    formData.append('title', document.getElementById('bookTitleInput').value.trim());
    formData.append('author', document.getElementById('bookAuthorInput').value.trim());
    formData.append('category', document.getElementById('bookCategorySelect').value);
    formData.append('description', document.getElementById('bookDescInput').value.trim());
    formData.append('file', pdfInput.files[0]);
    if (coverInput.files.length) {
      formData.append('cover', coverInput.files[0]);
    }

    const submitBtn = document.getElementById('btnSubmitBook');
    submitBtn.disabled = true;
    try {
      await apiFetch('/api/pdfs', { method: 'POST', body: formData });
      uploadBookModal.hide();
      e.target.reset();
      document.getElementById('coverPreviewBox').innerHTML =
        '<span class="text-muted small px-2">Vista previa 350×500</span>';
      showToast('Libro publicado en la biblioteca', 'success');
      loadBooks();
    } catch (err) {
      showToast(err.message, 'danger');
    } finally {
      submitBtn.disabled = false;
    }
  });

  // =========================================================================
  // LECTOR PDF.JS + SELECCIÓN Y COMPARTIR ENLACE EXACTO
  // =========================================================================
  function hideSelectionPopover() {
    selectedPdfText = '';
    document.getElementById('selectionSharePopover').classList.add('d-none');
    document.getElementById('btnShareQuoteToolbar').classList.add('d-none');
  }

  function updateHighlightBanner() {
    const banner = document.getElementById('sharedQuoteBanner');
    const label = document.getElementById('sharedQuoteText');
    if (activeHighlightQuote) {
      label.textContent = `Cita resaltada (hoja ${currentPageNum}): "${activeHighlightQuote}"`;
      banner.classList.remove('d-none');
    } else {
      banner.classList.add('d-none');
    }
  }

  function highlightQuoteInTextLayer(quote) {
    if (!quote) return;
    const textLayer = document.getElementById('pdfTextLayer');
    const spans = Array.from(textLayer.querySelectorAll('span'));
    if (!spans.length) return;

    const normQuote = normalizeText(quote);
    if (!normQuote) return;

    // Construir mapa continuo del texto normalizado de la página
    let fullText = '';
    const spanRanges = [];
    spans.forEach((span) => {
      const part = normalizeText(span.textContent);
      if (!part) return;
      if (fullText.length > 0) fullText += ' ';
      const start = fullText.length;
      fullText += part;
      const end = fullText.length;
      spanRanges.push({ span, start, end });
    });

    let matchStart = fullText.indexOf(normQuote);
    let matchLen = normQuote.length;

    // Respaldo si el PDF partió alguna palabra con guion o salto
    if (matchStart === -1 && normQuote.length > 24) {
      const shortPrefix = normQuote.slice(0, 28);
      matchStart = fullText.indexOf(shortPrefix);
      matchLen = shortPrefix.length;
    }

    if (matchStart === -1) return;
    const matchEnd = matchStart + matchLen;

    let firstMatchedSpan = null;
    spanRanges.forEach(({ span, start, end }) => {
      if (end > matchStart && start < matchEnd) {
        span.classList.add('quote-highlight');
        if (!firstMatchedSpan) firstMatchedSpan = span;
      }
    });

    if (firstMatchedSpan) {
      firstMatchedSpan.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  async function renderPdfPage(pageNum, { keepHighlight = false } = {}) {
    if (!pdfDocInstance) return;
    const clampedPage = Math.min(Math.max(1, pageNum), pdfDocInstance.numPages);

    if (isRenderingPage) {
      pendingPageTarget = { pageNum: clampedPage, keepHighlight };
      return;
    }

    isRenderingPage = true;
    hideSelectionPopover();
    if (!keepHighlight) {
      activeHighlightQuote = '';
      updateHighlightBanner();
    }

    try {
      currentPageNum = clampedPage;
      document.getElementById('pdfPageInput').value = clampedPage;
      document.getElementById('pdfTotalPages').textContent = pdfDocInstance.numPages;
      document.getElementById('pdfZoomLabel').textContent = `${Math.round(pdfScale * 100)}%`;

      const page = await pdfDocInstance.getPage(clampedPage);
      const viewport = page.getViewport({ scale: pdfScale });
      const outputScale = window.devicePixelRatio || 1;

      const wrapper = document.getElementById('pdfPageWrapper');
      const canvas = document.getElementById('pdfCanvas');
      const textLayerDiv = document.getElementById('pdfTextLayer');
      const ctx = canvas.getContext('2d');

      wrapper.style.width = `${Math.floor(viewport.width)}px`;
      wrapper.style.height = `${Math.floor(viewport.height)}px`;
      wrapper.style.setProperty('--scale-factor', viewport.scale);

      canvas.width = Math.floor(viewport.width * outputScale);
      canvas.height = Math.floor(viewport.height * outputScale);
      canvas.style.width = `${Math.floor(viewport.width)}px`;
      canvas.style.height = `${Math.floor(viewport.height)}px`;

      const renderContext = {
        canvasContext: ctx,
        viewport,
        transform: outputScale !== 1 ? [outputScale, 0, 0, outputScale, 0, 0] : null
      };

      await page.render(renderContext).promise;

      // Renderizar capa de texto seleccionable
      textLayerDiv.innerHTML = '';
      textLayerDiv.style.width = `${Math.floor(viewport.width)}px`;
      textLayerDiv.style.height = `${Math.floor(viewport.height)}px`;
      textLayerDiv.style.setProperty('--scale-factor', viewport.scale);

      const textContent = await page.getTextContent();
      const textLayerTask = window.pdfjsLib.renderTextLayer({
        textContentSource: textContent,
        container: textLayerDiv,
        viewport,
        textDivs: []
      });
      await textLayerTask.promise;

      if (activeHighlightQuote) {
        updateHighlightBanner();
        highlightQuoteInTextLayer(activeHighlightQuote);
      } else {
        document.getElementById('pdfScrollArea').scrollTop = 0;
      }
    } catch (err) {
      showToast(`Error al renderizar página: ${err.message}`, 'danger');
    } finally {
      isRenderingPage = false;
      if (pendingPageTarget) {
        const next = pendingPageTarget;
        pendingPageTarget = null;
        renderPdfPage(next.pageNum, { keepHighlight: next.keepHighlight });
      }
    }
  }

  async function openBookReader(book, { page = 1, quote = '' } = {}) {
    if (!authToken || !currentUser) {
      showToast('Inicia sesión para leer el libro y participar en su chat', 'warning');
      authModal.show();
      return;
    }

    activeBook = book;
    activeHighlightQuote = quote || '';
    pdfDocInstance = null;
    currentPageNum = page;
    pdfScale = 1.15;
    hideSelectionPopover();
    updateHighlightBanner();

    document.getElementById('readerBookTitle').textContent = book.title;
    document.getElementById('readerBookMeta').textContent =
      `${book.author} · Categoría: ${book.category}`;

    const isAdmin = currentUser.globalRole === 'ADMIN';
    document.getElementById('btnResetBookChat').classList.toggle('d-none', !isAdmin);

    const loading = document.getElementById('pdfLoadingState');
    const wrapper = document.getElementById('pdfPageWrapper');
    wrapper.classList.add('d-none');
    loading.classList.remove('d-none');
    loading.textContent = 'Cargando documento PDF...';

    readerModal.show();

    // 1. Conectar chat del libro
    connectBookChat(`book:${book.id}`);

    // 2. Cargar PDF con PDF.js
    try {
      if (!window.pdfjsLib) {
        throw new Error('No se pudo cargar la librería PDF.js');
      }

      const res = await fetch(`${API_URL}/api/pdfs/${book.id}`, {
        headers: { Authorization: `Bearer ${authToken}` }
      });
      if (!res.ok) throw new Error('No se pudo descargar el archivo PDF');

      const arrayBuffer = await res.arrayBuffer();
      const loadingTask = window.pdfjsLib.getDocument({ data: arrayBuffer });
      pdfDocInstance = await loadingTask.promise;

      loading.classList.add('d-none');
      wrapper.classList.remove('d-none');

      await renderPdfPage(page, { keepHighlight: Boolean(quote) });
    } catch (err) {
      loading.textContent = err.message;
    }
  }

  // Controles de navegación y zoom del visor PDF.js
  document.getElementById('btnPrevPage').addEventListener('click', () => {
    if (pdfDocInstance && currentPageNum > 1) renderPdfPage(currentPageNum - 1);
  });

  document.getElementById('btnNextPage').addEventListener('click', () => {
    if (pdfDocInstance && currentPageNum < pdfDocInstance.numPages) renderPdfPage(currentPageNum + 1);
  });

  document.getElementById('pdfPageInput').addEventListener('change', (e) => {
    const target = parseInt(e.target.value, 10);
    if (pdfDocInstance && target >= 1 && target <= pdfDocInstance.numPages) {
      renderPdfPage(target);
    } else {
      e.target.value = currentPageNum;
    }
  });

  document.getElementById('btnZoomIn').addEventListener('click', () => {
    if (!pdfDocInstance) return;
    pdfScale = Math.min(2.4, +(pdfScale + 0.15).toFixed(2));
    renderPdfPage(currentPageNum, { keepHighlight: Boolean(activeHighlightQuote) });
  });

  document.getElementById('btnZoomOut').addEventListener('click', () => {
    if (!pdfDocInstance) return;
    pdfScale = Math.max(0.65, +(pdfScale - 0.15).toFixed(2));
    renderPdfPage(currentPageNum, { keepHighlight: Boolean(activeHighlightQuote) });
  });

  document.getElementById('btnClearHighlight').addEventListener('click', () => {
    activeHighlightQuote = '';
    updateHighlightBanner();
    document.querySelectorAll('#pdfTextLayer .quote-highlight').forEach((el) => {
      el.classList.remove('quote-highlight');
    });
  });

  // Selección de texto dentro de la hoja PDF
  document.getElementById('pdfScrollArea').addEventListener('mouseup', () => {
    const sel = window.getSelection();
    const text = sel ? sel.toString().replace(/\s+/g, ' ').trim() : '';
    const textLayer = document.getElementById('pdfTextLayer');

    if (!text || text.length < 3 || !sel.rangeCount || !textLayer.contains(sel.anchorNode)) {
      hideSelectionPopover();
      return;
    }

    selectedPdfText = text.slice(0, 180);
    document.getElementById('btnShareQuoteToolbar').classList.remove('d-none');

    const range = sel.getRangeAt(0);
    const rect = range.getBoundingClientRect();
    const scrollArea = document.getElementById('pdfScrollArea');
    const areaRect = scrollArea.getBoundingClientRect();
    const popover = document.getElementById('selectionSharePopover');

    popover.classList.remove('d-none');
    const top = rect.top - areaRect.top + scrollArea.scrollTop - popover.offsetHeight - 8;
    const left = Math.max(
      12,
      Math.min(
        rect.left - areaRect.left + scrollArea.scrollLeft,
        scrollArea.clientWidth - popover.offsetWidth - 16
      )
    );
    popover.style.top = `${Math.max(8, top)}px`;
    popover.style.left = `${left}px`;
  });

  async function shareCurrentQuoteOrPage(includeQuote) {
    if (!activeBook) return;
    const quote = includeQuote ? selectedPdfText : '';
    const url = buildShareUrl(activeBook.id, currentPageNum, quote);
    await copyToClipboard(url);
    showToast(
      quote
        ? `Enlace copiado (hoja ${currentPageNum} + cita seleccionada)`
        : `Enlace copiado a la hoja ${currentPageNum}`,
      'success'
    );
    if (includeQuote) {
      hideSelectionPopover();
      window.getSelection().removeAllRanges();
    }
  }

  document.getElementById('btnSharePage').addEventListener('click', () => shareCurrentQuoteOrPage(false));
  document.getElementById('btnShareQuoteToolbar').addEventListener('click', () => shareCurrentQuoteOrPage(true));
  document.getElementById('btnPopCopyQuote').addEventListener('click', () => shareCurrentQuoteOrPage(true));

  // Enviar la cita y enlace directo al chat del libro
  document.getElementById('btnPopSendToChat').addEventListener('click', () => {
    if (!activeBook || !selectedPdfText || !socket || !socket.connected) {
      showToast('Conéctate al chat del libro para compartir la cita', 'warning');
      return;
    }
    const url = buildShareUrl(activeBook.id, currentPageNum, selectedPdfText);
    const preview = selectedPdfText.length > 90 ? `${selectedPdfText.slice(0, 90)}...` : selectedPdfText;
    const msgText = `📖 Hoja ${currentPageNum}: "${preview}" → ${url}`;
    socket.emit('chat:send', { roomId: `book:${activeBook.id}`, text: msgText });
    hideSelectionPopover();
    window.getSelection().removeAllRanges();
    showToast('Cita compartida en el chat del libro', 'success');
  });

  // =========================================================================
  // CHAT DEDICADO POR LIBRO (SOCKET.IO + REDIS)
  // =========================================================================
  function ensureSocketConnected() {
    if (socket && socket.connected) return socket;
    if (socket) socket.disconnect();

    socket = io(API_URL, { auth: { token: authToken } });

    const badge = document.getElementById('chatSocketBadge');

    socket.on('connect', () => {
      badge.textContent = 'En línea';
      badge.className = 'badge text-bg-success';
      if (activeBook) {
        socket.emit('chat:join', { roomId: `book:${activeBook.id}` });
      }
    });

    socket.on('disconnect', () => {
      badge.textContent = 'Desconectado';
      badge.className = 'badge text-bg-secondary';
    });

    socket.on('connect_error', (err) => {
      badge.textContent = 'Error';
      badge.className = 'badge text-bg-danger';
      showToast(`Chat: ${err.message}`, 'danger');
    });

    socket.on('chat:history', ({ roomId, messages }) => {
      if (!activeBook || roomId !== `book:${activeBook.id}`) return;
      const box = document.getElementById('bookChatMessages');
      if (!messages.length) {
        box.innerHTML =
          '<div class="text-center text-muted small my-auto">Aún no hay comentarios en este libro. ¡Inicia la conversación!</div>';
        return;
      }
      box.innerHTML = '';
      messages.forEach(appendChatMessage);
    });

    socket.on('chat:new', (msg) => {
      if (!activeBook || msg.roomId !== `book:${activeBook.id}`) return;
      const box = document.getElementById('bookChatMessages');
      if (box.querySelector('.text-muted.my-auto')) box.innerHTML = '';
      appendChatMessage(msg);
    });

    socket.on('chat:reset', (info) => {
      if (!activeBook) return;
      if (info.roomId === 'ALL' || info.roomId === `book:${activeBook.id}`) {
        document.getElementById('bookChatMessages').innerHTML =
          '<div class="text-center text-muted small my-auto">El chat de este libro fue reiniciado por un administrador.</div>';
      }
    });

    socket.on('chat:error', (err) => {
      showToast(err.error || 'Error en el chat', 'danger');
    });

    return socket;
  }

  function connectBookChat(roomId) {
    const box = document.getElementById('bookChatMessages');
    box.innerHTML = '<div class="text-center text-muted small my-auto">Conectando a la sala del libro...</div>';
    const s = ensureSocketConnected();
    if (s.connected) {
      s.emit('chat:join', { roomId });
    }
  }

  function extractInternalQuoteLink(text) {
    const match = String(text || '').match(/https?:\/\/[^\s]+\?[^\s]*book=[^\s]+|file:\/\/[^\s]+\?[^\s]*book=[^\s]+/i);
    if (!match) return null;
    try {
      const urlObj = new URL(match[0]);
      const bookId = urlObj.searchParams.get('book');
      const page = parseInt(urlObj.searchParams.get('page') || '1', 10) || 1;
      const quote = urlObj.searchParams.get('quote') || '';
      if (bookId) return { rawUrl: match[0], bookId, page, quote };
    } catch (_) {}
    return null;
  }

  function appendChatMessage(msg) {
    const box = document.getElementById('bookChatMessages');
    const isOwn = currentUser && String(msg.userId) === String(currentUser.id);
    const roleClass =
      msg.globalRole === 'ADMIN'
        ? 'role-admin'
        : msg.globalRole === 'MODERATOR'
          ? 'role-moderator'
          : '';

    const time = msg.timestamp
      ? new Date(msg.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';

    const quoteLink = extractInternalQuoteLink(msg.text);
    const displayText = quoteLink ? msg.text.replace(quoteLink.rawUrl, '').replace(/→\s*$/, '').trim() : msg.text;

    const div = document.createElement('div');
    div.className = `chat-bubble ${roleClass}`;
    div.innerHTML = `
      <div class="chat-meta">
        <span>
          <strong>${escapeHtml(msg.displayName || msg.username)}</strong>
          <span class="badge badge-role-${escapeHtml(msg.globalRole || 'USER')} ms-1">${escapeHtml(msg.globalRole || 'USER')}</span>
          <span class="ms-1">${time}</span>
        </span>
        ${
          !isOwn
            ? `<button class="btn-report-msg" title="Reportar mensaje ofensivo">
                 <i class="bi bi-flag"></i> Reportar
               </button>`
            : ''
        }
      </div>
      <div class="chat-text">${escapeHtml(displayText)}</div>
      ${
        quoteLink
          ? `<button type="button" class="chat-quote-link">
               <i class="bi bi-box-arrow-in-right"></i>Ir a la hoja ${quoteLink.page}
             </button>`
          : ''
      }
    `;

    const jumpBtn = div.querySelector('.chat-quote-link');
    if (jumpBtn && quoteLink) {
      jumpBtn.addEventListener('click', () => {
        if (activeBook && String(activeBook.id) === String(quoteLink.bookId)) {
          activeHighlightQuote = quoteLink.quote;
          renderPdfPage(quoteLink.page, { keepHighlight: Boolean(quoteLink.quote) });
        } else {
          const otherBook = currentBooks.find((b) => String(b.id) === String(quoteLink.bookId));
          if (otherBook) openBookReader(otherBook, { page: quoteLink.page, quote: quoteLink.quote });
        }
      });
    }

    const reportBtn = div.querySelector('.btn-report-msg');
    if (reportBtn) {
      reportBtn.addEventListener('click', () => {
        pendingReportMsg = msg;
        document.getElementById('reportTargetUser').textContent = msg.username;
        document.getElementById('reportTargetText').textContent = msg.text;
        document.getElementById('reportReasonInput').value = '';
        reportMsgModal.show();
      });
    }

    box.appendChild(div);
    box.scrollTop = box.scrollHeight;
  }

  document.getElementById('bookChatForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const input = document.getElementById('bookChatInput');
    const text = input.value.trim();
    if (!text || !activeBook || !socket || !socket.connected) return;
    socket.emit('chat:send', { roomId: `book:${activeBook.id}`, text });
    input.value = '';
  });

  document.getElementById('btnResetBookChat').addEventListener('click', () => {
    if (!activeBook || !socket || !socket.connected) return;
    if (!confirm('¿Vaciar todos los mensajes temporales del chat de este libro?')) return;
    socket.emit('chat:reset', { roomId: `book:${activeBook.id}` });
  });

  document.getElementById('readerModal').addEventListener('hidden.bs.modal', () => {
    activeBook = null;
    pdfDocInstance = null;
    activeHighlightQuote = '';
    hideSelectionPopover();
    updateHighlightBanner();
    document.getElementById('pdfTextLayer').innerHTML = '';
  });

  // =========================================================================
  // REPORTAR MENSAJE (USER -> MODERATOR)
  // =========================================================================
  document.getElementById('reportMsgForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!pendingReportMsg || !activeBook) return;
    try {
      await apiFetch('/api/reports', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomId: pendingReportMsg.roomId || `book:${activeBook.id}`,
          bookId: activeBook.id,
          messageId: pendingReportMsg.id,
          messageText: pendingReportMsg.text,
          reportedUserId: pendingReportMsg.userId,
          reportedUsername: pendingReportMsg.username,
          reason: document.getElementById('reportReasonInput').value.trim()
        })
      });
      reportMsgModal.hide();
      pendingReportMsg = null;
      showToast('Reporte enviado al moderador para revisión', 'success');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  // =========================================================================
  // PANEL DE MODERACIÓN (MODERATOR / ADMIN)
  // =========================================================================
  async function refreshNotificationBadges() {
    try {
      const data = await apiFetch('/api/reports');
      const reports = data.reports || [];
      const pendingCount = reports.filter((r) => r.status === 'PENDING').length;
      const escalatedCount = reports.filter((r) => r.status === 'ESCALATED').length;

      const modBadge = document.getElementById('pendingReportsBadge');
      modBadge.textContent = pendingCount;
      modBadge.classList.toggle('d-none', pendingCount === 0);

      const adminBadge = document.getElementById('escalatedReportsBadge');
      adminBadge.textContent = escalatedCount;
      adminBadge.classList.toggle('d-none', escalatedCount === 0);
    } catch {
      // Silencioso si no tiene permisos
    }
  }

  async function loadModerationReports() {
    const tbody = document.getElementById('modReportsTableBody');
    try {
      const data = await apiFetch('/api/reports');
      const reports = data.reports || [];
      refreshNotificationBadges();

      if (!reports.length) {
        tbody.innerHTML = '<tr><td colspan="6" class="text-center text-muted py-4">No hay mensajes reportados</td></tr>';
        return;
      }

      tbody.innerHTML = reports
        .map((r) => {
          const statusMap = {
            PENDING: '<span class="badge text-bg-warning">Pendiente</span>',
            ESCALATED: `<span class="badge text-bg-danger">Escalado (${r.recommendedAction})</span>`,
            RESOLVED: `<span class="badge text-bg-success">Resuelto (${r.adminActionTaken})</span>`,
            DISMISSED: '<span class="badge text-bg-secondary">Desestimado</span>'
          };

          const actionsHtml =
            r.status === 'PENDING'
              ? `<div class="d-flex gap-1">
                   <button class="btn btn-terracotta btn-sm btn-escalate" data-id="${r._id}" data-user="${escapeHtml(r.reportedUsername)}">
                     Pedir sanción al Admin
                   </button>
                   <button class="btn btn-outline-secondary btn-sm btn-dismiss-report" data-id="${r._id}">
                     Desestimar
                   </button>
                 </div>`
              : `<small class="text-muted">${escapeHtml(r.moderatorNotes || 'Revisado')}</small>`;

          return `
            <tr>
              <td class="small fw-semibold">${escapeHtml(r.bookTitle)}</td>
              <td>
                <strong>${escapeHtml(r.reportedUsername)}</strong>
                <div class="small text-muted">Reportado por: ${escapeHtml(r.reportedBy ? r.reportedBy.username : 'N/A')}</div>
              </td>
              <td class="small fst-italic">"${escapeHtml(r.messageText)}"</td>
              <td class="small">${escapeHtml(r.reason)}</td>
              <td>${statusMap[r.status] || r.status}</td>
              <td>${actionsHtml}</td>
            </tr>
          `;
        })
        .join('');

      tbody.querySelectorAll('.btn-escalate').forEach((btn) => {
        btn.addEventListener('click', () => {
          pendingEscalateReportId = btn.dataset.id;
          document.getElementById('escalateUsername').textContent = btn.dataset.user;
          document.getElementById('escalateNotesInput').value = '';
          escalateModal.show();
        });
      });

      tbody.querySelectorAll('.btn-dismiss-report').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await apiFetch(`/api/reports/${btn.dataset.id}/dismiss`, { method: 'PATCH' });
            showToast('Reporte desestimado', 'secondary');
            loadModerationReports();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="6" class="text-danger text-center">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  document.getElementById('escalateForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!pendingEscalateReportId) return;
    try {
      await apiFetch(`/api/reports/${pendingEscalateReportId}/escalate`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recommendedAction: document.getElementById('escalateActionSelect').value,
          moderatorNotes: document.getElementById('escalateNotesInput').value.trim()
        })
      });
      escalateModal.hide();
      pendingEscalateReportId = null;
      showToast('Solicitud enviada al Administrador', 'success');
      loadModerationReports();
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  document.getElementById('btnRefreshModReports').addEventListener('click', loadModerationReports);

  // =========================================================================
  // PANEL DE ADMINISTRACIÓN (SOLO ADMIN)
  // =========================================================================
  async function loadAdminDashboard() {
    await Promise.all([loadAdminEscalatedReports(), loadAdminUsers()]);
    refreshNotificationBadges();
  }

  async function loadAdminEscalatedReports() {
    const tbody = document.getElementById('adminEscalatedTableBody');
    try {
      const data = await apiFetch('/api/reports?status=ESCALATED');
      const reports = data.reports || [];

      if (!reports.length) {
        tbody.innerHTML =
          '<tr><td colspan="5" class="text-center text-muted py-3">No hay solicitudes pendientes de moderadores</td></tr>';
        return;
      }

      tbody.innerHTML = reports
        .map((r) => {
          const recBadge =
            r.recommendedAction === 'DELETE'
              ? '<span class="badge text-bg-danger">Eliminar cuenta</span>'
              : '<span class="badge text-bg-warning">Suspender cuenta</span>';

          return `
            <tr>
              <td>
                <strong>${escapeHtml(r.reportedUsername)}</strong>
                <div class="small text-muted">Libro: ${escapeHtml(r.bookTitle)}</div>
              </td>
              <td class="small">
                <div class="fst-italic">"${escapeHtml(r.messageText)}"</div>
                <div class="text-muted">Motivo: ${escapeHtml(r.reason)}</div>
              </td>
              <td>
                ${recBadge}
                <div class="small text-muted">Por: ${escapeHtml(r.reviewedByModerator ? r.reviewedByModerator.username : 'Moderador')}</div>
              </td>
              <td class="small">${escapeHtml(r.moderatorNotes || '-')}</td>
              <td>
                <div class="d-flex flex-wrap gap-1">
                  <button class="btn btn-warning btn-sm btn-admin-resolve" data-id="${r._id}" data-action="SUSPEND">
                    Suspender
                  </button>
                  <button class="btn btn-danger btn-sm btn-admin-resolve" data-id="${r._id}" data-action="DELETE">
                    Eliminar
                  </button>
                  <button class="btn btn-outline-secondary btn-sm btn-admin-resolve" data-id="${r._id}" data-action="DISMISS">
                    Desestimar
                  </button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');

      tbody.querySelectorAll('.btn-admin-resolve').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const action = btn.dataset.action;
          const labels = {
            SUSPEND: 'suspender esta cuenta',
            DELETE: 'eliminar permanentemente esta cuenta',
            DISMISS: 'desestimar esta solicitud'
          };
          if (!confirm(`¿Confirmas ${labels[action]}?`)) return;
          try {
            await apiFetch(`/api/reports/${btn.dataset.id}/resolve`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ action })
            });
            showToast('Decisión aplicada correctamente', 'success');
            loadAdminDashboard();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-danger text-center">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  async function loadAdminUsers() {
    const tbody = document.getElementById('adminUsersTableBody');
    try {
      const data = await apiFetch('/api/users');
      const users = data.users || [];

      tbody.innerHTML = users
        .map((u) => {
          const isSelf = currentUser && String(u.id) === String(currentUser.id);
          const statusBadge =
            u.status === 'ACTIVE'
              ? '<span class="badge text-bg-success">ACTIVE</span>'
              : '<span class="badge text-bg-danger">SUSPENDED</span>';

          return `
            <tr>
              <td>
                <strong>${escapeHtml(u.username)}</strong>
                <div class="small text-muted">${escapeHtml(u.displayName)}</div>
              </td>
              <td class="small">${escapeHtml(u.email)}</td>
              <td>${statusBadge}</td>
              <td>
                <div class="input-group input-group-sm" style="max-width: 210px;">
                  <select class="form-select user-role-select" ${isSelf ? 'disabled' : ''}>
                    <option value="USER" ${u.globalRole === 'USER' ? 'selected' : ''}>USER</option>
                    <option value="MODERATOR" ${u.globalRole === 'MODERATOR' ? 'selected' : ''}>MODERATOR</option>
                    <option value="ADMIN" ${u.globalRole === 'ADMIN' ? 'selected' : ''}>ADMIN</option>
                  </select>
                  <button class="btn btn-outline-wood btn-save-role" data-id="${u.id}" ${isSelf ? 'disabled' : ''}>
                    Guardar
                  </button>
                </div>
              </td>
              <td>
                <div class="d-flex gap-1">
                  <button
                    class="btn btn-sm ${u.status === 'ACTIVE' ? 'btn-outline-warning' : 'btn-outline-success'} btn-toggle-status"
                    data-id="${u.id}"
                    data-next-status="${u.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE'}"
                    ${isSelf ? 'disabled' : ''}
                  >
                    ${u.status === 'ACTIVE' ? 'Suspender' : 'Reactivar'}
                  </button>
                  <button class="btn btn-outline-danger btn-sm btn-del-user" data-id="${u.id}" ${isSelf ? 'disabled' : ''}>
                    <i class="bi bi-trash"></i>
                  </button>
                </div>
              </td>
            </tr>
          `;
        })
        .join('');

      tbody.querySelectorAll('.btn-save-role').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const select = btn.closest('tr').querySelector('.user-role-select');
          try {
            await apiFetch(`/api/users/${btn.dataset.id}/role`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ globalRole: select.value })
            });
            showToast('Rol actualizado', 'success');
            loadAdminUsers();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });

      tbody.querySelectorAll('.btn-toggle-status').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            await apiFetch(`/api/users/${btn.dataset.id}/status`, {
              method: 'PATCH',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ status: btn.dataset.nextStatus })
            });
            showToast('Estado de la cuenta actualizado', 'success');
            loadAdminUsers();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });

      tbody.querySelectorAll('.btn-del-user').forEach((btn) => {
        btn.addEventListener('click', async () => {
          if (!confirm('¿Eliminar esta cuenta de usuario permanentemente?')) return;
          try {
            await apiFetch(`/api/users/${btn.dataset.id}`, { method: 'DELETE' });
            showToast('Cuenta eliminada', 'success');
            loadAdminUsers();
          } catch (err) {
            showToast(err.message, 'danger');
          }
        });
      });
    } catch (err) {
      tbody.innerHTML = `<tr><td colspan="5" class="text-danger text-center">${escapeHtml(err.message)}</td></tr>`;
    }
  }

  document.getElementById('btnResetAllChats').addEventListener('click', async () => {
    if (!confirm('¿Vaciar los mensajes temporales de TODOS los libros en Redis?')) return;
    try {
      const data = await apiFetch('/api/chat/messages?all=true', { method: 'DELETE' });
      showToast(data.message, 'success');
    } catch (err) {
      showToast(err.message, 'danger');
    }
  });

  document.getElementById('btnRefreshAdmin').addEventListener('click', loadAdminDashboard);

  // =========================================================================
  // INICIALIZACIÓN
  // =========================================================================
  renderCategories();
  refreshSession()
    .then(() => loadBooks())
    .then(() => tryOpenPendingDeepLink());
})();
