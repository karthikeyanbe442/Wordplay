const state = {
  token: null,
  role: null,
  email: null,
  words: [],
  currentCardIndex: -1,
  stats: {
    streak: 0,
    xp: 0,
    canCheckInToday: false,
    writeQuota: null
  },
  accessibilityMode: false
};

const config = window.APP_CONFIG || {};

const loginSection = document.getElementById("loginSection");
const appSection = document.getElementById("appSection");
const adminPanel = document.getElementById("adminPanel");
const card = document.getElementById("card");
const toast = document.getElementById("toast");
const dailyCheckInBtn = document.getElementById("dailyCheckInBtn");
const a11yToggleBtn = document.getElementById("a11yToggleBtn");

document.getElementById("loginForm").addEventListener("submit", onLogin);
document.getElementById("logoutBtn").addEventListener("click", onLogout);
document.getElementById("loadWordsBtn").addEventListener("click", loadWords);
document.getElementById("nextCardBtn").addEventListener("click", nextCard);
document.getElementById("wordForm").addEventListener("submit", onCreateWord);
document.getElementById("refreshAdminList").addEventListener("click", refreshAdminList);
document.getElementById("refreshStatsBtn").addEventListener("click", refreshStats);
document.getElementById("dailyCheckInBtn").addEventListener("click", onDailyCheckIn);
document.getElementById("a11yToggleBtn").addEventListener("click", toggleAccessibilityMode);
document.addEventListener("keydown", onKeyboardNavigate);

bootstrapFromStorage();
renderAccessibilityMode();
renderAuth();
renderStats();

if (state.token) {
  refreshStats().catch(() => undefined);
}

async function onLogin(event) {
  event.preventDefault();
  const username = document.getElementById("email").value.trim();
  const password = document.getElementById("password").value.trim();

  try {
    const payload = await request("POST", "/auth/login", { username, password }, false);
    state.token = payload.idToken;
    state.role = payload.role;
    state.email = payload.email;
    persistSession();
    renderAuth();
    await refreshStats();
    showToast("Logged in");
  } catch (error) {
    showToast(error.message || "Login failed", true);
  }
}

function onLogout() {
  state.token = null;
  state.role = null;
  state.email = null;
  state.words = [];
  state.currentCardIndex = -1;
  state.stats = { streak: 0, xp: 0, canCheckInToday: false, writeQuota: null };
  localStorage.removeItem("wordplay-session");
  renderAuth();
  renderCard();
  renderStats();
}

async function loadWords() {
  const gradeLevel = document.getElementById("gradeFilter").value.trim();
  const languageCode = document.getElementById("languageFilter").value.trim();

  if (!gradeLevel) {
    showToast("Grade level is required", true);
    return;
  }

  const query = new URLSearchParams({ gradeLevel });
  if (languageCode) {
    query.set("languageCode", languageCode);
  }

  try {
    const payload = await request("GET", `/words?${query.toString()}`);
    state.words = payload.words || [];
    state.currentCardIndex = state.words.length ? 0 : -1;
    renderCard();
    showToast(`Loaded ${state.words.length} words`);
  } catch (error) {
    showToast(error.message || "Unable to load words", true);
  }
}

function nextCard() {
  if (!state.words.length) {
    showToast("No words loaded", true);
    return;
  }

  state.currentCardIndex = (state.currentCardIndex + 1) % state.words.length;
  renderCard();
}

function onKeyboardNavigate(event) {
  if (!state.token) {
    return;
  }

  if (event.key === "ArrowRight" || event.key === " ") {
    event.preventDefault();
    nextCard();
  }
}

async function onCreateWord(event) {
  event.preventDefault();
  const gradeLevel = document.getElementById("adminGrade").value.trim();
  const word = document.getElementById("adminWord").value.trim();
  const languageCode = document.getElementById("adminLanguage").value.trim();
  const glyphFallback = document.getElementById("adminGlyph").value.trim();
  const file = document.getElementById("adminImage").files[0];

  try {
    let imageUrl;
    if (file) {
      imageUrl = await uploadImage(file);
    }

    await request("POST", "/words", {
      gradeLevel,
      word,
      languageCode,
      glyphFallback,
      imageUrl
    });

    showToast("Word created");
    document.getElementById("wordForm").reset();
    document.getElementById("adminListGrade").value = gradeLevel;
    await refreshAdminList();
    await refreshStats();
  } catch (error) {
    showToast(error.message || "Unable to create word", true);
  }
}

async function refreshAdminList() {
  const gradeLevel = document.getElementById("adminListGrade").value.trim();
  if (!gradeLevel) {
    showToast("Grade level is required", true);
    return;
  }

  const payload = await request("GET", `/words?gradeLevel=${encodeURIComponent(gradeLevel)}`);
  const list = document.getElementById("adminWordList");
  list.innerHTML = "";

  if (!payload.words.length) {
    const li = document.createElement("li");
    li.textContent = "No words for this grade.";
    list.appendChild(li);
    return;
  }

  for (const item of payload.words) {
    const li = document.createElement("li");
    li.className = "word-item";
    li.innerHTML = `
      <div>
        <strong>${escapeHtml(item.word)}</strong>
        <span>${escapeHtml(item.languageCode)}</span>
      </div>
      <div class="row compact">
        <button data-edit="${item.wordId}" class="secondary">Edit</button>
        <button data-delete="${item.wordId}" class="danger">Delete</button>
      </div>
    `;

    li.querySelector("[data-delete]").addEventListener("click", async () => {
      await request("DELETE", `/words/${item.wordId}?gradeLevel=${encodeURIComponent(gradeLevel)}`);
      await refreshAdminList();
      await refreshStats();
      showToast("Word deleted");
    });

    li.querySelector("[data-edit]").addEventListener("click", async () => {
      const nextWord = prompt("New word", item.word);
      if (!nextWord) {
        return;
      }
      await request("PUT", `/words/${item.wordId}`, {
        gradeLevel,
        word: nextWord,
        languageCode: item.languageCode,
        glyphFallback: item.glyphFallback || ""
      });
      await refreshAdminList();
      await refreshStats();
      showToast("Word updated");
    });

    list.appendChild(li);
  }
}

async function refreshStats() {
  if (!state.token) {
    return;
  }

  try {
    const stats = await request("GET", "/me/stats");
    state.stats = {
      streak: Number(stats.streak || 0),
      xp: Number(stats.xp || 0),
      canCheckInToday: Boolean(stats.canCheckInToday),
      writeQuota: stats.writeQuota || null
    };
    renderStats();
  } catch (error) {
    showToast(error.message || "Unable to load stats", true);
  }
}

async function onDailyCheckIn() {
  try {
    const result = await request("POST", "/me/daily-checkin", {});
    showToast(result.message || "Check-in updated");
    await refreshStats();
  } catch (error) {
    showToast(error.message || "Daily check-in failed", true);
  }
}

function renderStats() {
  document.getElementById("streakValue").textContent = String(state.stats.streak || 0);
  document.getElementById("xpValue").textContent = String(state.stats.xp || 0);

  if (state.role === "admin" && state.stats.writeQuota) {
    document.getElementById("quotaValue").textContent = String(state.stats.writeQuota.remainingThisHour);
  } else {
    document.getElementById("quotaValue").textContent = "N/A";
  }

  dailyCheckInBtn.disabled = !state.stats.canCheckInToday;
  dailyCheckInBtn.textContent = state.stats.canCheckInToday ? "Claim Daily XP" : "Claimed Today";
}

function toggleAccessibilityMode() {
  state.accessibilityMode = !state.accessibilityMode;
  persistSession();
  renderAccessibilityMode();
}

function renderAccessibilityMode() {
  document.body.classList.toggle("a11y", state.accessibilityMode);
  a11yToggleBtn.textContent = state.accessibilityMode
    ? "Accessibility Mode: On"
    : "Accessibility Mode: Off";
}

async function uploadImage(file) {
  const presign = await request("POST", "/uploads/presign", {
    fileName: file.name,
    contentType: file.type || "application/octet-stream"
  });

  const uploadResponse = await fetch(presign.signedUrl, {
    method: "PUT",
    headers: {
      "content-type": file.type || "application/octet-stream"
    },
    body: file
  });

  if (!uploadResponse.ok) {
    throw new Error("Image upload failed");
  }

  return presign.fileUrl;
}

function renderCard() {
  if (!state.words.length || state.currentCardIndex < 0) {
    card.innerHTML = '<p class="empty">Load words to start.</p>';
    return;
  }

  const item = state.words[state.currentCardIndex];
  const media = item.imageUrl
    ? `<img src="${escapeHtml(item.imageUrl)}" alt="${escapeHtml(item.word)}" />`
    : `<div class="glyph">${escapeHtml(item.glyphFallback || "?")}</div>`;

  card.innerHTML = `
    <div class="card-content">
      ${media}
      <h3>${escapeHtml(item.word)}</h3>
      <p>Language: ${escapeHtml(item.languageCode)}</p>
      <p>Grade: ${escapeHtml(item.gradeLevel)}</p>
    </div>
  `;
}

function renderAuth() {
  const loggedIn = Boolean(state.token);
  loginSection.classList.toggle("hidden", loggedIn);
  appSection.classList.toggle("hidden", !loggedIn);

  if (loggedIn) {
    document.getElementById("userEmail").textContent = state.email || "";
    document.getElementById("userRole").textContent = state.role || "user";
    adminPanel.classList.toggle("hidden", state.role !== "admin");
  }
}

function bootstrapFromStorage() {
  try {
    const saved = JSON.parse(localStorage.getItem("wordplay-session") || "null");
    if (!saved) {
      return;
    }
    state.token = saved.token || null;
    state.role = saved.role || null;
    state.email = saved.email || null;
    state.accessibilityMode = Boolean(saved.accessibilityMode);
  } catch (_error) {
    localStorage.removeItem("wordplay-session");
  }
}

function persistSession() {
  localStorage.setItem(
    "wordplay-session",
    JSON.stringify({
      token: state.token,
      role: state.role,
      email: state.email,
      accessibilityMode: state.accessibilityMode
    })
  );
}

async function request(method, path, body, includeAuth = true) {
  if (!config.apiBaseUrl || config.apiBaseUrl.includes("REPLACE_WITH_API_BASE_URL")) {
    throw new Error("Set frontend/config.js apiBaseUrl first");
  }

  const headers = {
    "content-type": "application/json"
  };

  if (includeAuth && state.token) {
    headers.authorization = `Bearer ${state.token}`;
  }

  const response = await fetch(`${config.apiBaseUrl}${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined
  });

  const payload = await response.json().catch(() => ({}));

  if (!response.ok) {
    throw new Error(payload.message || `Request failed (${response.status})`);
  }

  return payload;
}

function showToast(message, isError = false) {
  toast.textContent = message;
  toast.classList.remove("hidden", "error");
  if (isError) {
    toast.classList.add("error");
  }
  setTimeout(() => toast.classList.add("hidden"), 3000);
}

function escapeHtml(text) {
  return String(text || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
