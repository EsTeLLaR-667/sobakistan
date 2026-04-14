const createScreen = document.getElementById("create-screen");
const viewScreen = document.getElementById("view-screen");

const shareInput = document.getElementById("share-input");
const createBtn = document.getElementById("create-btn");
const copyBtn = document.getElementById("copy-btn");
const statusEl = document.getElementById("status");
const resultBox = document.getElementById("result");
const resultLink = document.getElementById("result-link");
const byteCounter = document.getElementById("byte-counter");

const sharedTextEl = document.getElementById("shared-text");
const viewMeta = document.getElementById("view-meta");
const viewError = document.getElementById("view-error");

const MAX_BYTES = 100 * 1024;
const encoder = new TextEncoder();

function setStatus(text, isError = false) {
  statusEl.textContent = text;
  statusEl.classList.toggle("error", isError);
}

function formatKb(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function updateByteCounter() {
  const bytes = encoder.encode(shareInput.value).length;
  byteCounter.textContent = `${formatKb(bytes)} / 100 KB`;
  byteCounter.classList.toggle("error", bytes > MAX_BYTES);
}

async function readJson(res) {
  try {
    return await res.json();
  } catch {
    return {};
  }
}

async function createShare() {
  const text = shareInput.value;
  if (!text.trim()) {
    setStatus("Вставьте текст перед созданием ссылки.", true);
    return;
  }

  createBtn.disabled = true;
  createBtn.textContent = "Создаю ссылку...";
  setStatus("Отправляем данные...");
  resultBox.classList.add("hidden");

  try {
    const res = await fetch("/api/share", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text })
    });

    const data = await readJson(res);
    if (!res.ok) {
      setStatus(data.error || "Не удалось создать ссылку.", true);
      return;
    }

    resultLink.value = data.url;
    resultBox.classList.remove("hidden");
    setStatus("Ссылка готова. Можно отправлять получателю.");
  } catch {
    setStatus("Ошибка сети. Проверьте соединение и попробуйте снова.", true);
  } finally {
    createBtn.disabled = false;
    createBtn.textContent = "Создать временную ссылку";
  }
}

async function copyLink() {
  if (!resultLink.value) return;
  try {
    await navigator.clipboard.writeText(resultLink.value);
    setStatus("Ссылка скопирована.");
  } catch {
    resultLink.select();
    document.execCommand("copy");
    setStatus("Ссылка скопирована.");
  }
}

async function loadShare(token) {
  createScreen.classList.add("hidden");
  viewScreen.classList.remove("hidden");
  viewError.textContent = "";
  viewMeta.textContent = "Загрузка...";
  sharedTextEl.textContent = "";

  try {
    const res = await fetch(`/api/share/${encodeURIComponent(token)}`);
    const data = await readJson(res);
    if (!res.ok) {
      viewMeta.textContent = "Ссылка недоступна";
      viewError.textContent = data.error || "Ссылка истекла или неверна.";
      return;
    }

    sharedTextEl.textContent = data.text;
    if (typeof data.expiresAt === "number") {
      const expiresAt = new Date(data.expiresAt).toLocaleString("ru-RU");
      viewMeta.textContent = `Ссылка активна до ${expiresAt}.`;
    } else {
      viewMeta.textContent = "Ссылка активна в течение 3 часов после создания.";
    }
  } catch {
    viewMeta.textContent = "Ошибка загрузки";
    viewError.textContent = "Не удалось получить данные. Попробуйте позже.";
  }
}

function init() {
  const path = window.location.pathname;
  if (path.startsWith("/x/") || path.startsWith("/s/")) {
    const token = path.split("/").pop() || "";
    loadShare(token);
    return;
  }

  createBtn.addEventListener("click", createShare);
  copyBtn.addEventListener("click", copyLink);
  shareInput.addEventListener("input", updateByteCounter);
  shareInput.addEventListener("keydown", (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      createShare();
    }
  });
  updateByteCounter();
}

init();
