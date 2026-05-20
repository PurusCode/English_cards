// ============================================
// 🗃️ 1. БАЗА ДАННЫХ (IndexedDB)
// ============================================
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

// ============================================
// 📊 2. СОСТОЯНИЕ ПРИЛОЖЕНИЯ
// ============================================
const state = {
  queue: [],
  currentIndex: 0,
  flipped: false,
  focus: localStorage.getItem('focus') === 'true',
  dark: localStorage.getItem('theme') === 'dark',
  touchStartX: 0
};

// ============================================
// 🔄 3. ИНИЦИАЛИЗАЦИЯ
// ============================================
document.addEventListener('DOMContentLoaded', async () => {
  applyTheme();
  updateStreak();
  await loadQueue();
  renderCard();
  updateStats();
  
  // 🚀 ЗАПУСК АВТОСИНХРОНИЗАЦИИ
  autoSyncFromGoogleSheets();

  // --- Слушатели событий ---
  
  // Переворот карточки (без ограничений)
  document.getElementById('card').addEventListener('click', () => {
    flipCard(); // ← убрали условие, теперь просто переключает туда-обратно
  });

  // Свайпы
  document.getElementById('card').addEventListener('touchstart', e => state.touchStartX = e.touches[0].clientX);
  document.getElementById('card').addEventListener('touchend', handleTouchEnd);

  // Кнопки оценки
  document.querySelectorAll('.btn-difficulty').forEach(btn => {
    btn.addEventListener('click', (e) => handleAnswer(e.target.dataset.level));
  });

  // Словарь
  document.getElementById('btn-dict').addEventListener('click', openDict);

  // Поиск
  document.getElementById('search').addEventListener('input', (e) => filterQueue(e.target.value));

  // Настройки
  document.getElementById('btn-theme').onclick = () => { 
    state.dark = !state.dark; 
    localStorage.setItem('theme', state.dark ? 'dark' : 'light'); 
    applyTheme(); 
  };
  document.getElementById('btn-focus').onclick = () => { 
    state.focus = !state.focus; 
    localStorage.setItem('focus', state.focus); 
    applyTheme(); 
  };

  // Модалки
  setupModals();
});

// ============================================
//  4. АВТОСИНХРОНИЗАЦИЯ С GOOGLE SHEETS
// ============================================
async function autoSyncFromGoogleSheets() {
  // ВАША ТАБЛИЦА: ID 1EGtK9UFCOGau36xsDJ7NAS0vyuar6VBW, GID 2027068253
  const GOOGLE_CSV = 'https://docs.google.com/spreadsheets/d/1EGtK9UFCOGau36xsDJ7NAS0vyuar6VBW/export?format=csv&gid=2027068253';
  
  if (!navigator.onLine) {
    console.log('[Sync] Нет интернета, пропускаем');
    return;
  }
  
  try {
    // Загружаем CSV
    const response = await fetch(GOOGLE_CSV, { cache: 'no-cache' });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    
    const csvText = await response.text();
    const lines = csvText.split('\n').filter(line => line.trim()).slice(1); // Пропускаем заголовок
    
    let added = 0, updated = 0;
    const existing = await db.getAll();
    // Карта для быстрого поиска: "слово|значение" -> объект
    const existingMap = new Map(existing.map(w => [w.wordEn.toLowerCase() + '|' + w.meaningRu.toLowerCase(), w]));
    
    for (const line of lines) {
      const [en, ru, tr, ex, mn] = parseCSV(line);
      if (!en?.trim() || !ru?.trim()) continue; // Пропускаем пустые строки
      
      const key = en.toLowerCase() + '|' + ru.toLowerCase();
      const existingWord = existingMap.get(key);
      
      if (existingWord) {
        // Слово уже есть -> проверяем изменения
        const needsUpdate = 
          (tr?.trim() && tr.trim() !== existingWord.transcription) ||
          (ex?.trim() && ex.trim() !== existingWord.example) ||
          (mn?.trim() && mn.trim() !== existingWord.mnemonic);
        
        if (needsUpdate) {
          await db.update(existingWord.id, {
            transcription: tr?.trim() || existingWord.transcription,
            example: ex?.trim() || existingWord.example,
            mnemonic: mn?.trim() || existingWord.mnemonic
          });
          updated++;
        }
      } else {
        // Новое слово -> добавляем
        await db.put({
          wordEn: en.trim(),
          meaningRu: ru.trim(),
          transcription: tr?.trim() || '',
          example: ex?.trim() || '',
          mnemonic: mn?.trim() || '',
          state: 'unknown',
          nextReview: 0,
          correctCount: 0
        });
        added++;
      }
    }
    
    if (added > 0 || updated > 0) {
      showToast(`🔄 Обновление: +${added} новых,  ${updated} изменено`);
      await loadQueue(); // Перезагружаем очередь
      await updateStats();
      renderCard();
    }
    
    console.log(`[Sync] Готово: +${added}, ${updated}`);
    
  } catch (error) {
    console.error('[Sync] Ошибка:', error);
  }
}

// ============================================
// 🧠 5. ЛОГИКА SRS (ИНТЕРВАЛЫ)
// ============================================
function handleAnswer(level) {
  const card = state.queue[state.currentIndex];
  if (!card) return;

  let days = 1;
  let newCount = card.correctCount;

  if (level === 'hard') {
    // 🔴 Сложно: сброс на 0, повтор завтра
    days = 1;
    newCount = 0;
    card.state = 'unknown';
  } else if (level === 'normal') {
    // 🔵 Нормально: шаг вперед
    newCount = card.correctCount + 1;
    days = getSRSInterval(newCount);
    card.state = (newCount >= 4) ? 'known' : 'learning';
  } else if (level === 'easy') {
    //  Легко: шаг вперед + 1 (ускорение)
    newCount = card.correctCount + 2;
    days = getSRSInterval(newCount);
    card.state = (newCount >= 4) ? 'known' : 'learning';
  }

  card.correctCount = newCount;
  card.nextReview = Date.now() + days * 24 * 60 * 60 * 1000;
  
  // Расчет даты для уведомления
  const nextDate = new Date(card.nextReview);
  const msg = days === 0 ? 'сегодня' : 
              days === 1 ? 'завтра' : 
              `через ${days} дн.`;

  db.put(card).then(() => {
    showToast(`✅ Повтор: ${msg}`);
    nextCard();
    updateStats();
  });
}

function getSRSInterval(count) {
  if (count <= 1) return 1;      // 1 день
  if (count === 2) return 3;     // 3 дня
  if (count === 3) return 7;     // 7 дней
  return 30;                     // 30 дней
}

// ============================================
// 🎨 6. UI И ОТРИСОВКА
// ============================================
function applyTheme() {
  document.documentElement.setAttribute('data-theme', state.dark ? 'dark' : 'light');
  document.getElementById('btn-theme').textContent = state.dark ? '☀️' : '🌙';
  document.getElementById('btn-focus').textContent = state.focus ? '👁️‍🗨️' : '👁️';
  
  document.getElementById('controls').style.display = state.focus ? 'none' : 'flex';
  document.getElementById('stats').style.display = state.focus ? 'none' : 'flex';
  document.getElementById('search').style.display = state.focus ? 'none' : 'block';
}

function flipCard() {
  const cardEl = document.getElementById('card');
  cardEl.classList.toggle('flipped'); // Переключаем класс: добавил/убрал
}

function renderCard() {
  const card = state.queue[state.currentIndex];
  const wrapper = document.getElementById('card-wrapper');
  const controls = document.getElementById('controls');
  const empty = document.getElementById('empty-state');

  if (!card) {
    wrapper.style.display = 'none';
    controls.style.display = 'none';
    empty.style.display = 'block';
    return;
  }

  wrapper.style.display = 'block';
  empty.style.display = 'none';
  if (!state.focus) controls.style.display = 'flex';

  // Данные карточки
  document.getElementById('word-en').textContent = card.wordEn;
  document.getElementById('transcription').textContent = card.transcription ? `[${card.transcription}]` : '';
  document.getElementById('example').textContent = card.example ? `🗣️ ${card.example}` : '';
  document.getElementById('mnemonic').textContent = card.mnemonic ? ` ${card.mnemonic}` : '';
  document.getElementById('word-ru').textContent = card.meaningRu;

  // 🔄 СБРАСЫВАЕМ состояние переворота при загрузке НОВОЙ карточки
  // Но НЕ блокируем дальнейшие перевороты!
  document.getElementById('card').classList.remove('flipped');
  
  // 🔊 Озвучка (только при первом показе)
  if ('speechSynthesis' in window && !card.hasBeenSpoken) {
    speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(card.wordEn);
    u.lang = 'en-US';
    speechSynthesis.speak(u);
    // Помечаем, что уже озвучили, чтобы не повторять при переворотах
    card.hasBeenSpoken = true;
  }
}

function nextCard() {
  state.currentIndex++;
  if (state.currentIndex >= state.queue.length) {
    loadQueue(document.getElementById('search').value).then(renderCard);
  } else {
    renderCard();
  }
}

function handleTouchEnd(e) {
  const diff = e.changedTouches[0].clientX - state.touchStartX;
  if (Math.abs(diff) > 60) {
    handleAnswer(diff > 0 ? 'easy' : 'hard'); // Вправо - легко, Влево - сложно
  }
}

async function loadQueue(filter = '') {
  const now = Date.now();
  let words = await db.getAll();
  
  // Фильтрация
  words = words.filter(w => {
    if (filter && !(w.wordEn.toLowerCase().includes(filter) || w.meaningRu.toLowerCase().includes(filter))) return false;
    // Показываем: Неизвестные ИЛИ Те, у которых время пришло
    return (w.state === 'unknown' || (w.state === 'learning' && w.nextReview <= now));
  });
  
  // 🔀 Перемешивание
  state.queue = words.sort(() => 0.5 - Math.random());
  state.currentIndex = 0;
}

async function filterQueue(q) {
  await loadQueue(q);
  renderCard();
}

// Статистика
async function updateStats() {
  const words = await db.getAll();
  document.getElementById('stat-known').textContent = words.filter(w => w.state === 'known').length;
  document.getElementById('stat-learning').textContent = words.filter(w => w.state === 'learning').length;
  document.getElementById('stat-unknown').textContent = words.filter(w => w.state === 'unknown').length;
}

// Streak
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

// Словарь
function openDict() {
  const word = document.getElementById('word-en').textContent;
  window.open(`https://translate.google.com/?sl=en&tl=ru&text=${encodeURIComponent(word)}`, '_blank');
}

// Toast уведомление
function showToast(message) {
  const old = document.getElementById('toast-msg');
  if (old) old.remove();

  const toast = document.createElement('div');
  toast.id = 'toast-msg';
  toast.style.cssText = `
    position: fixed; bottom: 80px; left: 50%; transform: translateX(-50%);
    background: #334155; color: white; padding: 12px 24px; border-radius: 20px;
    font-size: 0.9rem; z-index: 1000; box-shadow: 0 4px 12px rgba(0,0,0,0.3);
    animation: fadeIn 0.3s; white-space: nowrap;
  `;
  toast.textContent = message;
  document.body.appendChild(toast);
  setTimeout(() => { toast.style.opacity = '0'; setTimeout(() => toast.remove(), 300); }, 2500);
}

// ============================================
// 📥 7. МОДАЛКИ (Добавление / Импорт / Экспорт)
// ============================================
function setupModals() {
  // Открытие
  document.getElementById('btn-add').onclick = () => document.getElementById('modal-add').classList.remove('hidden');
  document.getElementById('btn-cancel-add').onclick = () => document.getElementById('modal-add').classList.add('hidden');
  
  document.getElementById('btn-import').onclick = () => document.getElementById('modal-ie').classList.remove('hidden');
  document.getElementById('btn-close-ie').onclick = () => document.getElementById('modal-ie').classList.add('hidden');

  // Сохранение нового слова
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
    // Очистка полей
    ['add-en','add-ru','add-tr','add-ex','add-mn'].forEach(id => document.getElementById(id).value = '');
    
    loadQueue().then(renderCard).then(updateStats);
    showToast('✅ Слово добавлено');
  };

  // Импорт CSV
  document.getElementById('btn-trigger-import').onclick = () => document.getElementById('csv-import').click();
  document.getElementById('csv-import').onchange = async (e) => {
    const file = e.target.files[0];
    if (!file) return;
    const text = await file.text();
    const lines = text.split('\n').filter(l => l.trim()).slice(1);
    
    let count = 0;
    for (const line of lines) {
      const [en, ru, tr, ex, mn] = parseCSV(line);
      if (en && ru) {
        await db.put({ wordEn: en, meaningRu: ru, transcription: tr||'', example: ex||'', mnemonic: mn||'', state:'unknown', nextReview:0, correctCount:0 });
        count++;
      }
    }
    document.getElementById('modal-ie').classList.add('hidden');
    loadQueue().then(renderCard).then(updateStats);
    showToast(`📥 Импортировано: ${count}`);
  };

  // Экспорт CSV
  document.getElementById('btn-export').onclick = async () => {
    const words = await db.getAll();
    const csv = 'Слово,Значение,Транскрипция,Пример,Мнемоника\n' + 
      words.map(w => `"${w.wordEn}","${w.meaningRu}","${w.transcription}","${w.example}","${w.mnemonic}"`).join('\n');
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = `srs_backup_${new Date().toISOString().slice(0,10)}.csv`;
    link.click();
  };
}

// Парсер CSV (учитывает кавычки)
function parseCSV(line) {
  const res = []; let cur = '', inQ = false;
  for (const c of line) {
    if (c === '"') inQ = !inQ;
    else if (c === ',' && !inQ) { res.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  res.push(cur.trim()); return res;
}
