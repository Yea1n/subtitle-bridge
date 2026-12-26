const queryInput = document.querySelector("#query");
const titleLabel = document.querySelector("#page-title");
const statusLabel = document.querySelector("#status");
const resultsElement = document.querySelector("#results");
const searchButton = document.querySelector("#search-button");
const optionsButton = document.querySelector("#options-button");
const fileInput = document.querySelector("#subtitle-file");
const cancelButton = document.querySelector("#cancel-task");
const offsetPanel = document.querySelector("#offset-panel");
const offsetValue = document.querySelector("#offset-value");
const offsetButtons = document.querySelectorAll("[data-offset]");

const supportedHost = "missav.ws";
const subtitleCatOrigin = "https://www.subtitlecat.com/*";
let activeTab;
let tabContext;
let currentState;
let querySaveTimer;

function getVideoId(value) {
  const segments = new URL(value).pathname.split("/").filter(Boolean);
  for (const segment of segments) {
    const catalogId = segment.match(/^(fc2-ppv-\d+|[a-z]{2,10}-\d{2,8})(?=$|-)/i);
    if (catalogId) return catalogId[1].toUpperCase();
  }
  return segments.at(-1) || "";
}

function isBusy(state) {
  return ["searching", "loadingLanguages", "loadingSubtitle"].includes(state?.phase);
}

function setLocalStatus(message) {
  statusLabel.textContent = message;
}

function setState(state) {
  if (!state) return;
  currentState = state;
  titleLabel.textContent = `番号：${tabContext.videoId} · 播放器已就绪`;
  if (document.activeElement !== queryInput && state.query !== undefined) {
    queryInput.value = state.query;
  }
  setLocalStatus(state.status || "选择本地字幕文件，或搜索字幕。");
  const busy = isBusy(state);
  searchButton.disabled = busy;
  queryInput.disabled = busy;
  fileInput.disabled = isBusy(state);
  cancelButton.hidden = !busy;
  offsetPanel.hidden = !state.subtitleAttached;
  const offset = Number(state.subtitleOffsetSeconds) || 0;
  offsetValue.textContent = `${offset > 0 ? "+" : ""}${offset} 秒`;
  offsetButtons.forEach((button) => {
    button.disabled = busy;
  });
  renderResults(state.results || [], state.view === "languages", state.searchMatches || []);
}

function sendCommand(type, values = {}) {
  if (!tabContext) return;
  chrome.runtime.sendMessage({
    type,
    ...tabContext,
    ...values
  }).then((response) => {
    if (response?.state) setState(response.state);
    else if (!response?.ok && response?.error) setLocalStatus(response.error);
  }).catch((error) => {
    setLocalStatus(error.message || "无法启动后台任务。");
  });
}

function renderResults(results, showingLanguages, searchMatches) {
  resultsElement.replaceChildren();
  const busy = isBusy(currentState);
  if (showingLanguages) {
    const backButton = document.createElement("button");
    backButton.type = "button";
    backButton.className = "btn btn-ghost";
    backButton.textContent = "← 返回匹配列表";
    backButton.disabled = busy;
    backButton.addEventListener("click", () => sendCommand("SET_VIEW"));
    resultsElement.append(backButton);
  }

  if (results.length === 0) {
    if (showingLanguages && currentState?.phase !== "languages") return;
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = showingLanguages
      ? "没有找到可下载的简体中文字幕。"
      : searchMatches.length === 0 && currentState?.phase === "matches"
        ? "没有找到匹配的字幕。"
        : "搜索结果会显示在这里。";
    resultsElement.append(empty);
    return;
  }

  for (const result of results) {
    const row = document.createElement("div");
    row.className = "result";

    const text = document.createElement("div");
    text.className = "result-title";
    text.append(document.createTextNode(result.title));
    const meta = document.createElement("span");
    meta.className = "result-meta";
    meta.textContent = [result.source, result.language].filter(Boolean).join(" · ");
    text.append(meta);

    const action = document.createElement("button");
    action.type = "button";
    action.className = "btn btn-primary btn-small";
    action.disabled = busy;
    action.textContent = result.kind === "detail" ? "查看语言" : "加载字幕";
    action.addEventListener("click", () => {
      if (result.kind === "detail") {
        sendCommand("OPEN_LANGUAGES", { candidate: result });
      } else {
        loadRemoteSubtitle(result);
      }
    });
    row.append(text, action);
    resultsElement.append(row);
  }
}

function createTabContext(tab) {
  let url;
  try {
    url = new URL(tab.url || "");
  } catch {
    throw new Error("无法读取当前标签页地址。");
  }
  if (url.protocol !== "https:" || url.hostname !== supportedHost) {
    throw new Error(`请打开 https://${supportedHost}/ 上的视频页面。`);
  }

  const videoId = getVideoId(url.href);
  if (!videoId) throw new Error("未能从当前页面地址中识别视频番号。");
  return {
    tabId: tab.id,
    pageUrl: `${url.origin}${url.pathname}`,
    videoId
  };
}

async function initialize() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  activeTab = tab;
  if (!tab?.id) {
    titleLabel.textContent = "无法识别当前标签页";
    setLocalStatus("请打开 MissAV 视频页面后重试。");
    searchButton.disabled = true;
    queryInput.disabled = true;
    fileInput.disabled = true;
    return;
  }

  try {
    tabContext = createTabContext(tab);
    titleLabel.textContent = `番号：${tabContext.videoId} · 播放器已就绪`;
    const response = await chrome.runtime.sendMessage({
      type: "GET_STATE",
      ...tabContext
    });
    if (!response?.ok) throw new Error(response?.error || "无法恢复当前标签页状态。");
    setState(response.state);
  } catch (error) {
    titleLabel.textContent = error.message;
    setLocalStatus("请打开 HTTPS 的 MissAV 视频页面。");
    searchButton.disabled = true;
    queryInput.disabled = true;
    fileInput.disabled = true;
  }
}

searchButton.addEventListener("click", async () => {
  const query = queryInput.value.trim();
  if (!query) {
    setLocalStatus("请输入视频番号后再搜索。");
    return;
  }
  searchButton.disabled = true;
  setLocalStatus("正在请求 SubtitleCat 访问权限…");
  try {
    const granted = await chrome.permissions.request({
      origins: [subtitleCatOrigin]
    });
    if (!granted) throw new Error("未获得访问 www.subtitlecat.com 的权限。");
    sendCommand("START_SEARCH", { query });
  } catch (error) {
    searchButton.disabled = false;
    setLocalStatus(error.message);
  }
});

async function loadRemoteSubtitle(result) {
  try {
    setLocalStatus("正在请求字幕下载权限…");
    const origin = `${new URL(result.url).origin}/*`;
    const granted = await chrome.permissions.request({ origins: [origin] });
    if (!granted) throw new Error(`未获得访问 ${new URL(result.url).origin} 的权限。`);
    sendCommand("LOAD_REMOTE", { url: result.url });
  } catch (error) {
    setLocalStatus(error.message);
  }
}

queryInput.addEventListener("input", () => {
  if (!tabContext) return;
  clearTimeout(querySaveTimer);
  querySaveTimer = setTimeout(() => {
    sendCommand("SAVE_QUERY", { query: queryInput.value });
  }, 250);
});

optionsButton.addEventListener("click", () => chrome.runtime.openOptionsPage());
cancelButton.addEventListener("click", () => sendCommand("CANCEL_TASK"));
offsetButtons.forEach((button) => {
  button.addEventListener("click", () => {
    sendCommand("ADJUST_OFFSET", { delta: Number(button.dataset.offset) });
  });
});

fileInput.addEventListener("change", async () => {
  const file = fileInput.files?.[0];
  if (!file) return;
  try {
    setLocalStatus("正在将本地字幕交给后台加载…");
    const text = await file.text();
    sendCommand("LOAD_LOCAL", { text, filename: file.name });
  } catch (error) {
    setLocalStatus(error.message);
  }
});

chrome.storage.onChanged.addListener((changes, areaName) => {
  if (!tabContext || areaName !== "session") return;
  const updated = changes[`subtitle-bridge:tab:${tabContext.tabId}`]?.newValue;
  if (updated && updated.pageUrl === tabContext.pageUrl) setState(updated);
});

setInterval(() => {
  if (tabContext && isBusy(currentState)) sendCommand("GET_STATE");
}, 10000);

initialize();
