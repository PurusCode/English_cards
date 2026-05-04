// 📴 Регистрация Service Worker
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js')
      .then(registration => {
        console.log('[SW] Registration successful:', registration.scope);
      })
      .catch(error => {
        console.log('[SW] Registration failed:', error);
      });
  });
}
// 🗃️ IndexedDB обёртка
const DB_NAME = 'srs-db';
const STORE = 'words';
const db = {
  async open() {
    return new Promise((res, rej) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id', autoIncrement: true });
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  },
  async getAll() {
    const conn = await this.open();
    return new Promise((res, rej) => {
      const tx = conn.transaction(STORE, 'readonly');
      const req = tx.objectStore(STORE).getAll();
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  },
  async put(item) {
    const conn = await this.open();
    return new Promise((res, rej) => {
      const tx = conn.transaction(STORE, 'readwrite');
      const req = tx.objectStore(STORE).put(item);
      req.onsuccess = () => res(req.result);
      req.onerror = () => rej(req.error);
    });
  },
  async update(id, updates) {
    const words = await this.getAll();
    const idx = words.findIndex(w => w.id === id);
    if (idx !== -1) {
      Object.assign(words[idx], updates);
      return this.put(words[idx]);
    }
  }
};

// 📊 Состояние приложения
const state = {
  queue: [],
  currentIndex: 0,
  flipped: false,
  undo: null,
  focus: localStorage.getItem('focus') === 'true',
  dark: localStorage.getItem('theme') === 'dark'
};

// 🔄 Инициализация
document.addEventListener('DOMContentLoaded', async () => {
  applyTheme();
  updateStreak();
  await loadQueue();
  renderCard();
  updateStats();
  
  // Слушатели
  document.getElementById('card').addEventListener('click', () => flipCard());
  document.getElementById('card').addEventListener('touchend', handleTouchEnd);
  document.getElementById('btn-dict').addEventListener('click', openDict);
  document.querySelectorAll('.btn-difficulty').forEach(btn => {
    btn.addEventListener('click', (e) => handleAnswer(e.target.dataset.level));
  });
  document.getElementById('search').addEventListener('input', (e) => filterQueue(e.target.value));
  document.getElementById('btn-undo').addEventListener('click', undoAction);
  
  // Модальные окна
  setupModals();
});

// 📱 Темы и фокус
function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
  document.getElementById('btn-theme').textContent = state.dark ? '☀️' : '🌙';
  document.getElementById('btn-focus').textContent = state.focus ? '👁️‍🗨️' : '👁️';
  document.body.classList.toggle('focus-mode', state.focus);
  document.getElementById('controls').classList.toggle('visible', !state.focus);
  document.getElementById('stats').style.display = state.focus ? 'none' : 'flex';
}
document.getElementById('btn-theme').onclick = () => { state.dark = !state.dark; localStorage.setItem('theme', state.dark ? 'dark' : 'light'); applyTheme(); };
document.getElementById('btn-focus').onclick = () => { state.focus = !state.focus; localStorage.setItem('focus', state.focus); applyTheme(); };

// 🔥 Streak
function updateStreak() {
  const today = new Date().toDateString();
  const last = localStorage.getItem('lastVisit');
  let streak = parseInt(localStorage.getItem('streak') || '0');
  if (last !== today) {
    const yesterday = new Date(); yesterday.setDate(yesterday.getDate() - 1);
    streak = (last === yesterday.toDateString()) ? streak + 1 : 1;
    localStorage.setItem('lastVisit', today);
    localStorage.setItem('streak', streak);
  }
  document.getElementById('streak').textContent = `🔥 ${streak}`;
}

// 📦 Загрузка очереди (SRS фильтр)
async function loadQueue(filter = '') {
  const now = Date.now();
  let words = await db.getAll();
  words = words.filter(w => {
    if (filter && !(w.wordEn.toLowerCase().includes(filter) || w.meaningRu.toLowerCase().includes(filter))) return false;
    return (w.state === 'unknown' || (w.state === 'learning' && w.nextReview <= now));
  });
  state.queue = words.sort(() => 0.5 - Math.random()); // 🔀 Перемешивание
  state.currentIndex = 0;
}

// 🎴 Рендер карточки
function renderCard() {
  const card = state.queue[state.currentIndex];
  if (!card) {
    document.getElementById('card-wrapper').classList.add('hidden');
    document.getElementById('controls').classList.remove('visible');
    document.getElementById('empty-state').classList.remove('hidden');
    return;
  }
  document.getElementById('empty-state').classList.add('hidden');
  document.getElementById('card-wrapper').classList.remove('hidden');
  if (state.focus) document.getElementById('controls').classList.remove('visible');

  document.getElementById('word-en').textContent = card.wordEn;
  document.getElementById('transcription').textContent = card.transcription || '';
  document.getElementById('example').textContent = card.example ? `🗣️ ${card.example}` : '';
  document.getElementById('mnemonic').textContent = card.mnemonic ? `🧠 ${card.mnemonic}` : '';
  document.getElementById('word-ru').textContent = card.meaningRu;

  state.flipped = false;
  document.getElementById('card').classList.remove('flipped');
  
  // 🔊 TTS
  if ('speechSynthesis' in window) {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(card.wordEn);
    u.lang = 'en-US';
    speechSynthesis.speak(u);
  }
}

// 🔄 Переворот
function flipCard() {
  state.flipped = !state.flipped;
  document.getElementById('card').classList.toggle('flipped');
}

// 📐 Свайп (упрощённый)
let touchStartX = 0;
document.getElementById('card').addEventListener('touchstart', e => touchStartX = e.touches[0].clientX);
function handleTouchEnd(e) {
  const diff = e.changedTouches[0].clientX - touchStartX;
  if (Math.abs(diff) > 60) handleAnswer(diff > 0 ? 'easy' : 'hard');
}

// 🧠 Логика SRS + Ответ
function handleAnswer(level) {
  const card = state.queue[state.currentIndex];
  if (!card) return;

  // Сохраняем для Undo (но показываем только при ошибке)
  state.undo = { ...card, prevState: card.state, prevCount: card.correctCount, prevNext: card.nextReview };

  let days = 1;
  let newCount = card.correctCount;

  if (level === 'hard') {
    // 🔴 Сложно: сброс прогресса, повтор завтра
    days = 1;
    newCount = 0;
    card.state = 'unknown';
  } else if (level === 'normal') {
    // 🔵 Нормально: стандартный прогресс
    newCount = card.correctCount + 1;
    days = getSRSInterval(newCount);
    card.state = (newCount >= 4) ? 'known' : 'learning';
  } else if (level === 'easy') {
    // 🟢 Легко: ускоряем прогресс (сразу +2)
    newCount = card.correctCount + 2;
    days = getSRSInterval(newCount);
    card.state = (newCount >= 4) ? 'known' : 'learning';
  }

  card.correctCount = newCount;
  card.nextReview = Date.now() + days * 24 * 60 * 60 * 1000;
  
  // Показываем, когда следующее повторение
  const nextDate = new Date(card.nextReview);
  const msg = days === 0 ? 'сегодня' : 
              days === 1 ? 'завтра' : 
              `через ${days} дн. (${nextDate.toLocaleDateString('ru-RU', {day:'numeric', month:'short'})})`;
  
  db.put(card).then(() => {
    // НЕ показываем Undo автоматически
    // showUndo(); // ← закомментировали
    showToast(`✓ Следующее повторение: ${msg}`);
    nextCard();
    updateStats();
  });
}

// 📅 Расчет интервала SRS
function getSRSInterval(count) {
  if (count <= 1) return 1;      // 1 день
  if (count === 2) return 3;     // 3 дня
  if (count === 3) return 7;     // 7 дней
  return 30;                      // 30 дней
}

// 🔔 Всплывающее уведомление (вместо Undo)
function showToast(message) {
  const toast = document.createElement('div');
  toast.style.cssText = `
    position: fixed;
    bottom: 100px;
    left: 50%;
    transform: translateX(-50%);
    background: #334155;
    color: white;
    padding: 12px 24px;
    border-radius: 8px;
    font-size: 0.9rem;
    z-index: 1000;
    animation: fadeIn 0.3s;
  `;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => {
    toast.style.opacity = '0';
    setTimeout(() => toast.remove(), 300);
  }, 2500);
}

function nextCard() {
  state.currentIndex++;
  if (state.currentIndex >= state.queue.length) loadQueue(document.getElementById('search').value).then(renderCard);
  else renderCard();
}

// 🔄 Undo
function showUndo() {
  const bar = document.getElementById('undo-bar');
  bar.classList.remove('hidden');
  setTimeout(() => bar.classList.add('hidden'), 3000);
}
function undoAction() {
  if (!state.undo) return;
  const u = state.undo;
  db.update(u.id, { state: u.prevState, correctCount: u.prevCount, nextReview: u.prevNext }).then(() => {
    state.undo = null;
    loadQueue(document.getElementById('search').value).then(renderCard);
    updateStats();
  });
}

// 🌐 Словарь
function openDict() {
  const word = document.getElementById('word-en').textContent;
  window.open(`https://translate.google.com/?sl=en&tl=ru&text=${encodeURIComponent(word)}`, '_blank');
}

// 📊 Статистика
async function updateStats() {
  const words = await db.getAll();
  document.getElementById('stat-known').textContent = words.filter(w => w.state === 'known').length;
  document.getElementById('stat-learning').textContent = words.filter(w => w.state === 'learning').length;
  document.getElementById('stat-unknown').textContent = words.filter(w => w.state === 'unknown').length;
}
async function filterQueue(q) { loadQueue(q).then(renderCard); }

// 📝 Модальные окна и форма добавления
function setupModals() {
  document.getElementById('btn-add').onclick = () => document.getElementById('modal-add').classList.remove('hidden');
  document.getElementById('btn-cancel-add').onclick = () => document.getElementById('modal-add').classList.add('hidden');
  document.getElementById('btn-save').onclick = async () => {
    const en = document.getElementById('add-en').value.trim();
    const ru = document.getElementById('add-ru').value.trim();
    if (!en || !ru) return alert('Заполните EN и RU');
    await db.put({
      wordEn: en, meaningRu: ru,
      transcription: document.getElementById('add-tr').value.trim(),
      example: document.getElementById('add-ex').value.trim(),
      mnemonic: document.getElementById('add-mn').value.trim(),
      state: 'unknown', nextReview: 0, correctCount: 0
    });
    document.getElementById('modal-add').classList.add('hidden');
    loadQueue().then(renderCard).then(updateStats);
    ['add-en','add-ru','add-tr','add-ex','add-mn'].forEach(id => document.getElementById(id).value = '');
  };

  document.getElementById('btn-import').onclick = () => document.getElementById('modal-ie').classList.remove('hidden');
  document.getElementById('btn-close-ie').onclick = () => document.getElementById('modal-ie').classList.add('hidden');
  
  document.getElementById('btn-trigger-import').onclick = () => document.getElementById('csv-import').click();
  document.getElementById('csv-import').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split('\n').filter(l => l.trim()).slice(1); // Пропуск заголовка
    for (const line of lines) {
      const [en, ru, tr, ex, mn] = parseCSV(line);
      if (en && ru) await db.put({ wordEn: en, meaningRu: ru, transcription: tr||'', example: ex||'', mnemonic: mn||'', state:'unknown', nextReview:0, correctCount:0 });
    }
    document.getElementById('modal-ie').classList.add('hidden');
    loadQueue().then(renderCard).then(updateStats);
  };

  document.getElementById('btn-export').onclick = async () => {
    const words = await db.getAll();
    const csv = 'Слово,Значение,Транскрипция,Пример,Мнемоника\n' + 
      words.map(w => `"${w.wordEn}","${w.meaningRu}","${w.transcription}","${w.example}","${w.mnemonic}"`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `srs_export_${new Date().toISOString().slice(0,10)}.csv`;
    link.click();
  };
}

// 📄 CSV парсер
function parseCSV(line) {
  const res = []; let cur = '', inQ = false;
  for (const c of line) {
    if (c === '"') inQ = !inQ;
    else if (c === ',' && !inQ) { res.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  res.push(cur.trim()); return res;
}