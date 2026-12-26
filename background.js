const subtitleCatOrigin = "https://www.subtitlecat.com/*";
const statePrefix = "subtitle-bridge:tab:";
const staleTaskMs = 65000;
const activeDispatches = new Map();
const offsetQueues = new Map();
let offscreenCreation;

function stateKey(tabId) {
  return `${statePrefix}${tabId}`;
}

function canonicalPageUrl(value) {
  const url = new URL(value);
  return `${url.origin}${url.pathname}`;
}

function getVideoId(value) {
  const segments = new URL(value).pathname.split("/").filter(Boolean);
  for (const segment of segments) {
    const catalogId = segment.match(/^(fc2-ppv-\d+|[a-z]{2,10}-\d{2,8})(?=$|-)/i);
    if (catalogId) return catalogId[1].toUpperCase();
  }
  return segments.at(-1) || "";
}

function createInitialState(context) {
  return {
    tabId: context.tabId,
    pageUrl: canonicalPageUrl(context.pageUrl),
    videoId: context.videoId,
    query: context.videoId,
    phase: "idle",
    view: "matches",
    status: "选择本地字幕文件，或搜索字幕。",
    error: "",
    subtitleAttached: false,
    subtitleOffsetSeconds: 0,
    searchMatches: [],
    results: [],
    selectedCandidate: null,
    pending: null,
    updatedAt: Date.now()
  };
}

async function saveState(tabId, patch) {
  const key = stateKey(tabId);
  const stored = await chrome.storage.session.get(key);
  const current = stored[key] || {};
  const next = { ...current, ...patch, updatedAt: Date.now() };
  await chrome.storage.session.set({ [key]: next });
  return next;
}

async function loadState(context) {
  const key = stateKey(context.tabId);
  const stored = await chrome.storage.session.get(key);
  let state = stored[key];
  const expectedPageUrl = canonicalPageUrl(context.pageUrl);

  if (!state || state.pageUrl !== expectedPageUrl || state.videoId !== context.videoId) {
    state = createInitialState({ ...context, pageUrl: expectedPageUrl });
    await chrome.storage.session.set({ [key]: state });
  }
  return state;
}

async function ensureCurrentPage(state) {
  const tab = await chrome.tabs.get(state.tabId);
  const currentUrl = tab.url || "";
  let parsedUrl;
  try {
    parsedUrl = new URL(currentUrl);
  } catch {
    throw new Error("当前 MissAV 标签页地址已不可用。");
  }

  if (parsedUrl.protocol !== "https:" || parsedUrl.hostname !== "missav.ws") {
    throw new Error("此扩展仅支持 https://missav.ws/。");
  }
  if (canonicalPageUrl(currentUrl) !== state.pageUrl || getVideoId(currentUrl) !== state.videoId) {
    throw new Error("MissAV 页面已切换。请在当前视频页重新打开扩展并重试。");
  }
}

function hostPattern(value) {
  const url = new URL(value);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("字幕来源地址仅支持 HTTP 或 HTTPS。");
  }
  return `${url.origin}/*`;
}

async function ensureOffscreenDocument() {
  if (!chrome.offscreen || !chrome.runtime.getContexts) {
    throw new Error("当前浏览器版本不支持扩展所需的后台页面功能，请更新浏览器后重试。");
  }
  if (!offscreenCreation) {
    offscreenCreation = (async () => {
      const url = chrome.runtime.getURL("offscreen.html");
      const contexts = await chrome.runtime.getContexts({
        contextTypes: ["OFFSCREEN_DOCUMENT"],
        documentUrls: [url]
      });
      if (contexts.length === 0) {
        await chrome.offscreen.createDocument({
          url: "offscreen.html",
          reasons: ["DOM_PARSER"],
          justification: "弹窗关闭后继续搜索和下载字幕，并解析字幕页面。"
        });
      }
    })().catch((error) => {
      offscreenCreation = null;
      throw error;
    });
  }
  await offscreenCreation;
}

async function cancelOffscreenTask(taskId) {
  const offscreenUrl = chrome.runtime.getURL("offscreen.html");
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl]
  });
  if (contexts.length === 0) return;
  const response = await chrome.runtime.sendMessage({
    target: "offscreen-task",
    action: "cancel",
    taskId
  });
  if (!response?.ok) {
    throw new Error(response?.error || "无法取消后台字幕任务。");
  }
}

function logCancelFailure(error) {
  console.error("无法停止已取消的字幕网络请求。", error);
}

function toWebVtt(text, filename) {
  const content = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  const isVtt = filename.toLowerCase().endsWith(".vtt") || content.startsWith("WEBVTT");
  if (isVtt) {
    if (!content.startsWith("WEBVTT")) {
      throw new Error("所选文件不是有效的 WebVTT 字幕。");
    }
    return content;
  }
  if (!/^\s*(?:\d+\s*\n)?\d{2}:\d{2}:\d{2},\d{3}\s+-->/.test(content)) {
    throw new Error("字幕文件格式不正确，请选择 SRT 或 WebVTT 文件。");
  }
  return `WEBVTT\n\n${content.replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, "$1.$2")}`;
}

async function injectSubtitle(tabId, subtitleText, filename, language, offsetSeconds = 0) {
  const vtt = toWebVtt(subtitleText, filename);
  const trackId = `subtitle-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const label = filename.replace(/\.(srt|vtt)$/i, "") || "外挂字幕";
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [vtt, label, language, trackId, offsetSeconds],
    world: "MAIN",
    func: (subtitleVtt, trackLabel, lang, id, initialOffsetSeconds) => {
      const video = document.querySelector("video.player");
      if (!video) throw new Error('未找到视频播放器元素 video.player。');

      const playerRoot = video.closest(".plyr") || video.parentElement;
      if (!playerRoot) throw new Error("未找到 video.player 对应的播放器容器。");

      for (const oldTrack of video.querySelectorAll('track[data-subtitle-bridge="true"]')) {
        if (typeof oldTrack.__subtitleBridgeCleanup === "function") {
          oldTrack.__subtitleBridgeCleanup();
        } else if (oldTrack.src.startsWith("blob:")) {
          URL.revokeObjectURL(oldTrack.src);
        }
        oldTrack.remove();
      }
      playerRoot.querySelectorAll('[data-subtitle-bridge-overlay="true"]').forEach((overlay) => overlay.remove());

      const originalPlayerPosition = playerRoot.style.position;
      if (getComputedStyle(playerRoot).position === "static") {
        playerRoot.style.position = "relative";
      }
      const overlay = document.createElement("div");
      overlay.dataset.subtitleBridgeOverlay = "true";
      Object.assign(overlay.style, {
        bottom: "12%",
        color: "#fff",
        fontSize: "clamp(16px, 2.5vw, 30px)",
        left: "5%",
        lineHeight: "1.45",
        pointerEvents: "none",
        position: "absolute",
        right: "5%",
        textAlign: "center",
        textShadow: "0 2px 4px rgba(0, 0, 0, 0.95)",
        whiteSpace: "pre-line",
        width: "90%",
        zIndex: "9999"
      });
      playerRoot.append(overlay);

      const track = document.createElement("track");
      const blobUrl = URL.createObjectURL(new Blob([subtitleVtt], { type: "text/vtt" }));
      track.kind = "subtitles";
      track.label = trackLabel;
      track.srclang = /^[a-z]{2,3}(-[A-Z]{2})?$/.test(lang) ? lang : "und";
      track.dataset.subtitleBridge = "true";
      track.dataset.subtitleBridgeId = id;
      track.dataset.subtitleBridgeOffset = String(initialOffsetSeconds);
      const textTrack = track.track;
      let subtitleCues = [];
      let maxEndPrefix = [];
      let lastCaptionText = null;
      const renderCaptions = () => {
        const subtitleTime = video.currentTime - (Number(track.dataset.subtitleBridgeOffset) || 0);
        let low = 0;
        let high = subtitleCues.length;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (subtitleCues[middle].startTime <= subtitleTime) low = middle + 1;
          else high = middle;
        }
        const upperBound = low;
        low = 0;
        high = upperBound;
        while (low < high) {
          const middle = Math.floor((low + high) / 2);
          if (maxEndPrefix[middle] > subtitleTime) high = middle;
          else low = middle + 1;
        }
        const activeCues = [];
        for (let index = low; index < upperBound; index += 1) {
          const cue = subtitleCues[index];
          if (cue.endTime > subtitleTime) activeCues.push(cue);
        }
        const captionText = activeCues.map((cue) => cue.text).join("\n");
        if (captionText === lastCaptionText) return;
        lastCaptionText = captionText;
        overlay.replaceChildren(...activeCues.map((cue) => {
          const span = document.createElement("span");
          span.textContent = cue.text;
          Object.assign(span.style, {
            background: "rgba(0, 0, 0, 0.7)",
            boxDecorationBreak: "clone",
            padding: "0.08em 0.25em"
          });
          return span;
        }));
      };
      const handleTrackLoad = () => {
        subtitleCues = Array.from(textTrack.cues || []);
        let maxEnd = Number.NEGATIVE_INFINITY;
        maxEndPrefix = subtitleCues.map((cue) => {
          maxEnd = Math.max(maxEnd, cue.endTime);
          return maxEnd;
        });
        lastCaptionText = null;
        const cueCount = subtitleCues.length;
        track.dataset.subtitleBridgeState = cueCount > 0 ? "loaded" : "empty";
        track.dataset.subtitleBridgeCueCount = String(cueCount);
        renderCaptions();
      };
      const handleTrackError = () => {
        track.dataset.subtitleBridgeState = "error";
        overlay.replaceChildren();
      };
      const cleanup = () => {
        track.removeEventListener("load", handleTrackLoad);
        track.removeEventListener("error", handleTrackError);
        track.removeEventListener("subtitlebridgeoffset", renderCaptions);
        textTrack.removeEventListener("cuechange", renderCaptions);
        ["timeupdate", "seeked", "playing", "pause", "loadedmetadata"].forEach((eventName) => {
          video.removeEventListener(eventName, renderCaptions);
        });
        if (track.src.startsWith("blob:")) URL.revokeObjectURL(track.src);
        overlay.remove();
        playerRoot.style.position = originalPlayerPosition;
      };

      try {
        track.addEventListener("load", handleTrackLoad, { once: true });
        track.addEventListener("error", handleTrackError, { once: true });
        track.addEventListener("subtitlebridgeoffset", renderCaptions);
        textTrack.addEventListener("cuechange", renderCaptions);
        ["timeupdate", "seeked", "playing", "pause", "loadedmetadata"].forEach((eventName) => {
          video.addEventListener(eventName, renderCaptions);
        });
        track.__subtitleBridgeCleanup = cleanup;
        track.dataset.subtitleBridgeState = "loading";
        video.append(track);
        track.src = blobUrl;
        textTrack.mode = "hidden";
        renderCaptions();
        return {
          attached: track.isConnected,
          registered: Array.from(video.textTracks).includes(textTrack),
          mode: textTrack.mode,
          overlayFound: overlay.isConnected
        };
      } catch (error) {
        cleanup();
        track.remove();
        throw error;
      }
    }
  });

  if (!injection?.result?.attached || !injection.result.registered
      || injection.result.mode !== "hidden" || !injection.result.overlayFound) {
    throw new Error("页面未确认字幕轨道和字幕显示层已成功挂载。");
  }
}

async function applySubtitleOffset(tabId, offsetSeconds) {
  const [injection] = await chrome.scripting.executeScript({
    target: { tabId },
    args: [offsetSeconds],
    world: "MAIN",
    func: (offset) => {
      const video = document.querySelector("video.player");
      const track = video?.querySelector('track[data-subtitle-bridge="true"]');
      if (!track) throw new Error("当前视频没有已加载的外挂字幕轨道。");
      track.dataset.subtitleBridgeOffset = String(offset);
      track.dispatchEvent(new Event("subtitlebridgeoffset"));
      return { applied: true, offset: Number(track.dataset.subtitleBridgeOffset) };
    }
  });
  if (!injection?.result?.applied) {
    throw new Error("未能更新字幕时间偏移。");
  }
}

function queueOffsetAdjustment(tabId, operation) {
  const previous = offsetQueues.get(tabId) || Promise.resolve();
  const work = previous.then(operation, operation);
  let queued;
  queued = work.finally(() => {
    if (offsetQueues.get(tabId) === queued) offsetQueues.delete(tabId);
  });
  offsetQueues.set(tabId, queued);
  return queued;
}

function pendingJob(job, taskId) {
  const pending = { kind: job.kind, taskId };
  if (job.kind === "search") pending.query = job.query;
  if (job.kind === "languages") pending.candidate = job.candidate;
  if (job.kind === "load-remote") {
    pending.url = job.url;
    pending.language = job.language;
    pending.title = job.title;
  }
  if (job.kind === "load-local") pending.filename = job.filename;
  return pending;
}

async function dispatchOffscreenJob(state, job) {
  const taskId = job.taskId || state.pending?.taskId;
  if (!taskId) throw new Error("后台任务编号缺失。");
  if (activeDispatches.has(taskId)) return activeDispatches.get(taskId);

  const dispatch = (async () => {
    await ensureOffscreenDocument();
    const { sources = [] } = job.kind === "search"
      ? await chrome.storage.local.get("sources")
      : { sources: [] };
    const task = {
      ...job,
      taskId,
      tabId: state.tabId,
      pageUrl: state.pageUrl,
      videoId: state.videoId,
      sources
    };
    const response = await chrome.runtime.sendMessage({
      target: "offscreen-task",
      action: "start",
      task
    });
    if (!response?.ok) {
      throw new Error(response?.error || "无法启动后台任务。");
    }
    return response;
  })().catch(async (error) => saveState(state.tabId, {
    phase: "error",
    pending: null,
    taskHeartbeatAt: null,
    error: error.message,
    status: error.message
  })).finally(() => activeDispatches.delete(taskId));

  activeDispatches.set(taskId, dispatch);
  return dispatch;
}

async function beginJob(context, job) {
  const state = await loadState(context);
  if (["searching", "loadingLanguages", "loadingSubtitle"].includes(state.phase)) {
    if (state.pending) {
      await dispatchOffscreenJob(state, state.pending);
      return loadState(context);
    }
    throw new Error("当前视频已有任务正在运行，请稍候。");
  }

  const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  if (job.kind === "languages") {
    const allowedCandidate = state.searchMatches.some(
      (item) => item.kind === "detail" && item.url === job.candidate.url
    );
    if (!allowedCandidate) throw new Error("该搜索结果已失效，请重新搜索。");
  }
  if (job.kind === "load-remote") {
    const result = state.results.find((item) => item.url === job.url);
    if (!result || !["subtitle", "direct"].includes(result.kind)) {
      throw new Error("该字幕下载项已失效，请重新打开搜索结果后重试。");
    }
    job = {
      ...job,
      language: result.language || "und",
      title: result.title
    };
  }
  const initial = {
    phase: job.kind === "search"
      ? "searching"
      : job.kind === "languages"
        ? "loadingLanguages"
        : "loadingSubtitle",
    pending: pendingJob(job, taskId),
    taskHeartbeatAt: Date.now(),
    error: "",
    status: job.kind === "search"
      ? `正在 SubtitleCat 搜索 ${job.query}…`
      : job.kind === "languages"
        ? "正在读取可用字幕语言…"
        : "正在加载所选字幕…"
  };
  if (job.kind === "search") {
    Object.assign(initial, {
      query: job.query,
      view: "matches",
      results: [],
      searchMatches: [],
      selectedCandidate: null
    });
  } else if (job.kind === "languages") {
    Object.assign(initial, {
      view: "languages",
      results: [],
      selectedCandidate: job.candidate
    });
  }

  await saveState(context.tabId, initial);
  const dispatchJob = { ...job, taskId };
  const latestState = await loadState(context);
  await dispatchOffscreenJob(latestState, dispatchJob);
  const updated = await chrome.storage.session.get(stateKey(context.tabId));
  return updated[stateKey(context.tabId)];
}

async function getStateAndResume(context) {
  const state = await loadState(context);
  if (state.pending && ["searching", "loadingLanguages", "loadingSubtitle"].includes(state.phase)) {
    const lastProgressAt = state.taskHeartbeatAt || state.updatedAt;
    if (Date.now() - lastProgressAt > staleTaskMs) {
      const taskId = state.pending.taskId;
      const reset = await saveState(context.tabId, {
        phase: "error",
        pending: null,
        taskHeartbeatAt: null,
        error: "字幕站响应超时，任务已解除。可以重新搜索或选择字幕。",
        status: "字幕站响应超时，任务已解除。可以重新搜索或选择字幕。"
      });
      void cancelOffscreenTask(taskId).catch(logCancelFailure);
      return reset;
    }
    await dispatchOffscreenJob(state, state.pending);
    const updated = await chrome.storage.session.get(stateKey(context.tabId));
    return updated[stateKey(context.tabId)] || state;
  }
  if (["searching", "loadingLanguages", "loadingSubtitle"].includes(state.phase)) {
    return saveState(context.tabId, {
      phase: "error",
      error: "上一个任务已中断，请重新执行刚才的操作。",
      status: "上一个任务已中断，请重新执行刚才的操作。"
    });
  }
  return state;
}

async function handleOffscreenEvent(message) {
  const stored = await chrome.storage.session.get(stateKey(message.tabId));
  const state = stored[stateKey(message.tabId)];
  if (!state || state.pending?.taskId !== message.taskId) {
    return { ok: true, stale: true };
  }

  if (message.type === "OFFSCREEN_PROGRESS") {
    return saveState(state.tabId, {
      status: message.payload?.status || state.status,
      taskHeartbeatAt: Date.now()
    });
  }
  if (message.type === "OFFSCREEN_FAILURE") {
    const error = message.payload?.error || "后台字幕任务失败。";
    return saveState(state.tabId, {
      phase: "error",
      pending: null,
      taskHeartbeatAt: null,
      error,
      status: error
    });
  }
  if (message.type !== "OFFSCREEN_RESULT") {
    throw new Error(`未知的后台页面消息：${message.type}`);
  }

  const result = message.payload;
  if (result?.kind === "search") {
    const matches = Array.isArray(result.matches) ? result.matches : [];
    return saveState(state.tabId, {
      phase: "matches",
      view: "matches",
      query: result.query,
      searchMatches: matches,
      results: matches,
      selectedCandidate: null,
      pending: null,
      taskHeartbeatAt: null,
      error: "",
      status: result.errors?.length
        ? `找到 ${matches.length} 个结果。部分已配置来源搜索失败：${result.errors.join(" ")}`
        : matches.length
          ? `找到 ${matches.length} 个字幕结果。`
          : `没有找到 ${result.query} 的匹配字幕。`
    });
  }
  if (result?.kind === "languages") {
    const results = Array.isArray(result.results) ? result.results : [];
    return saveState(state.tabId, {
      phase: "languages",
      view: "languages",
      selectedCandidate: result.candidate,
      results,
      pending: null,
      taskHeartbeatAt: null,
      error: "",
      status: results.length
        ? `“${result.candidate.title}” 有可下载的简体中文字幕。`
        : `“${result.candidate.title}” 没有可下载的简体中文字幕。`
    });
  }
  if (result?.kind === "subtitle") {
    try {
      await ensureCurrentPage(state);
      await injectSubtitle(
        state.tabId,
        result.text,
        result.filename,
        result.language || "und",
        state.subtitleOffsetSeconds || 0
      );
      return saveState(state.tabId, {
        phase: "loaded",
        pending: null,
        taskHeartbeatAt: null,
        subtitleAttached: true,
        error: "",
        status: `${result.title === result.filename ? "本地字幕" : "字幕"}已加载到当前视频：${result.title}。`
      });
    } catch (error) {
      return saveState(state.tabId, {
        phase: "error",
        pending: null,
        taskHeartbeatAt: null,
        subtitleAttached: false,
        subtitleOffsetSeconds: 0,
        error: error.message,
        status: error.message
      });
    }
  }
  throw new Error("后台页面返回了无法识别的任务结果。");
}

async function handleMessage(message) {
  const context = {
    tabId: message.tabId,
    pageUrl: message.pageUrl,
    videoId: message.videoId
  };
  if (!Number.isInteger(context.tabId) || !context.pageUrl || !context.videoId) {
    throw new Error("当前 MissAV 标签页信息缺失。");
  }

  if (message.type === "GET_STATE") {
    return getStateAndResume(context);
  }
  if (message.type === "SAVE_QUERY") {
    await loadState(context);
    return saveState(context.tabId, { query: String(message.query || "") });
  }
  if (message.type === "SET_VIEW") {
    const state = await loadState(context);
    return saveState(context.tabId, {
      view: "matches",
      results: state.searchMatches,
      status: state.phase === "loaded"
        ? `字幕仍在当前视频上。找到 ${state.searchMatches.length} 个候选结果。`
        : `找到 ${state.searchMatches.length} 个候选结果。`
    });
  }
  if (message.type === "ADJUST_OFFSET") {
    const delta = Number(message.delta);
    if (![ -10, -1, 0, 1, 10 ].includes(delta)) {
      throw new Error("不支持这个时间偏移值。");
    }
    return queueOffsetAdjustment(context.tabId, async () => {
      const state = await loadState(context);
      if (["searching", "loadingLanguages", "loadingSubtitle"].includes(state.phase)) {
        throw new Error("请等待当前字幕任务完成后再调整时间轴。");
      }
      if (!state.subtitleAttached) {
        throw new Error("当前视频还没有加载外挂字幕。");
      }
      const offsetSeconds = delta === 0
        ? 0
        : (Number(state.subtitleOffsetSeconds) || 0) + delta;
      await ensureCurrentPage(state);
      try {
        await applySubtitleOffset(context.tabId, offsetSeconds);
      } catch (error) {
        return saveState(context.tabId, {
          subtitleAttached: false,
          subtitleOffsetSeconds: 0,
          status: error.message
        });
      }
      const offsetLabel = `${offsetSeconds > 0 ? "+" : ""}${offsetSeconds}`;
      return saveState(context.tabId, {
        subtitleOffsetSeconds: offsetSeconds,
        status: `字幕偏移已调整为 ${offsetLabel} 秒（正值延后，负值提前）。`
      });
    });
  }
  if (message.type === "CANCEL_TASK") {
    const state = await loadState(context);
    if (!state.pending || !["searching", "loadingLanguages", "loadingSubtitle"].includes(state.phase)) {
      return state;
    }
    const taskId = state.pending.taskId;
    const cancelled = await saveState(context.tabId, {
      phase: "error",
      pending: null,
      taskHeartbeatAt: null,
      error: "已取消当前任务。",
      status: "已取消当前任务，可以重新搜索或加载字幕。"
    });
    void cancelOffscreenTask(taskId).catch(logCancelFailure);
    return cancelled;
  }
  if (message.type === "START_SEARCH") {
    const query = String(message.query || "").trim();
    if (!query) throw new Error("请输入视频番号后再搜索。");
    if (!await chrome.permissions.contains({ origins: [subtitleCatOrigin] })) {
      throw new Error("未获得访问 www.subtitlecat.com 的权限。");
    }
    return beginJob(context, { kind: "search", query });
  }
  if (message.type === "OPEN_LANGUAGES") {
    const candidate = message.candidate;
    if (!candidate?.url || candidate.source !== "SubtitleCat") {
      throw new Error("所选搜索结果无效，请重新搜索。");
    }
    if (!await chrome.permissions.contains({ origins: [hostPattern(candidate.url)] })) {
      throw new Error(`扩展尚未获得访问 ${new URL(candidate.url).origin} 的权限。`);
    }
    return beginJob(context, { kind: "languages", candidate });
  }
  if (message.type === "LOAD_REMOTE") {
    const url = String(message.url || "");
    const originPermission = hostPattern(url);
    if (!await chrome.permissions.contains({ origins: [originPermission] })) {
      throw new Error(`扩展尚未获得访问 ${new URL(url).origin} 的权限。`);
    }
    return beginJob(context, { kind: "load-remote", url });
  }
  if (message.type === "LOAD_LOCAL") {
    const text = String(message.text || "");
    const filename = String(message.filename || "");
    if (!text || !filename) throw new Error("所选字幕文件为空。");
    return beginJob(context, { kind: "load-local", text, filename });
  }
  throw new Error(`无法识别的扩展操作：${message.type}`);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.target === "offscreen-parser" || message?.target === "offscreen-task") return false;
  if (message?.type?.startsWith("OFFSCREEN_")) {
    if (sender.url !== chrome.runtime.getURL("offscreen.html")) {
      sendResponse({ ok: false, error: "已拒绝来自非受信任扩展页面的任务更新。" });
      return false;
    }
    handleOffscreenEvent(message).then((state) => {
      sendResponse({ ok: true, stale: state?.stale || false });
    }).catch(async (error) => {
      const state = await chrome.storage.session.get(stateKey(message.tabId));
      const current = state[stateKey(message.tabId)];
      if (current?.pending?.taskId === message.taskId) {
        await saveState(message.tabId, {
          phase: "error",
          pending: null,
          error: error.message,
          status: error.message
        });
      }
      sendResponse({ ok: false, error: error.message });
    });
    return true;
  }

  handleMessage(message).then((state) => {
    sendResponse({ ok: state?.phase !== "error", state, error: state?.error || "" });
  }).catch((error) => {
    sendResponse({ ok: false, error: error.message });
  });
  return true;
});

async function clearTabSession(tabId) {
  const key = stateKey(tabId);
  const stored = await chrome.storage.session.get(key);
  const state = stored[key];
  await chrome.storage.session.remove(key);
  if (state?.pending?.taskId) {
    await cancelOffscreenTask(state.pending.taskId);
  }
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status !== "loading") return;
  clearTabSession(tabId).catch((error) => {
    console.error("页面刷新时无法清理字幕任务状态。", error);
  });
});

chrome.tabs.onRemoved.addListener((tabId) => {
  clearTabSession(tabId).catch((error) => {
    console.error("标签页关闭时无法清理字幕任务状态。", error);
  });
});
