function normalizeText(text) {
  return text.replace(/\s+/g, " ").trim().toLowerCase();
}

function parseSearchResults({ html, url, query }) {
  const searchUrl = new URL(url);
  const document = new DOMParser().parseFromString(html, "text/html");
  const table = document.querySelector("table.table.sub-table");
  if (!table) {
    throw new Error("未找到 SubtitleCat 搜索结果表格，网站可能返回了其他页面。");
  }

  const searchId = query.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (!searchId) throw new Error("请输入包含字母或数字的视频番号。");

  const seen = new Set();
  const candidates = [];
  for (const row of table.querySelectorAll("tbody tr")) {
    const link = row.querySelector("td:first-child a[href]");
    if (!link) continue;

    const resultUrl = new URL(link.getAttribute("href"), searchUrl);
    if (resultUrl.origin !== searchUrl.origin
        || !/^\/subs\/\d+\/[^/]+\.html$/i.test(resultUrl.pathname)
        || seen.has(resultUrl.href)) {
      continue;
    }

    const title = link.textContent?.trim();
    if (!title) continue;
    const searchableText = `${title} ${resultUrl.pathname}`.toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (!searchableText.includes(searchId)) continue;

    seen.add(resultUrl.href);
    candidates.push({
      kind: "detail",
      title,
      url: resultUrl.href,
      source: "SubtitleCat"
    });
    if (candidates.length === 3) break;
  }
  return candidates;
}

function parseSubtitleLanguages({ html, url }) {
  const detailUrl = new URL(url);
  const document = new DOMParser().parseFromString(html, "text/html");
  const languageLabel = "chinese (simplified)";
  const languageSpans = Array.from(document.querySelectorAll("span"))
    .filter((span) => normalizeText(span.textContent || "") === languageLabel);

  for (const languageSpan of languageSpans) {
    const card = languageSpan.closest(".sub-single");
    if (!card) continue;

    const link = Array.from(card.querySelectorAll("a[href]")).find((anchor) => {
      try {
        return /\.srt$/i.test(new URL(anchor.getAttribute("href"), detailUrl).pathname);
      } catch {
        return false;
      }
    });
    if (!link) continue;

    const subtitleUrl = new URL(link.getAttribute("href"), detailUrl);
    if (subtitleUrl.origin !== detailUrl.origin) {
      throw new Error("SubtitleCat 返回了非预期网站的下载链接。");
    }
    const languageCode = link.id.startsWith("download_")
      ? link.id.slice("download_".length)
      : /-([a-z]{2}-[a-z]{2})\.srt$/i.exec(subtitleUrl.pathname)?.[1] || "";
    if (languageCode.toLowerCase() !== "zh-cn") continue;

    return [{
      kind: "subtitle",
      title: "简体中文",
      language: "zh-CN",
      url: subtitleUrl.href,
      source: "SubtitleCat"
    }];
  }
  return [];
}

function parseConfiguredHtml({ html, url, source }) {
  const document = new DOMParser().parseFromString(html, "text/html");
  return Array.from(document.querySelectorAll(source.resultSelector)).flatMap((element) => {
    const titleElement = element.matches(source.titleSelector)
      ? element
      : element.querySelector(source.titleSelector);
    const linkElement = element.matches(source.linkSelector)
      ? element
      : element.querySelector(source.linkSelector);
    if (!titleElement || !linkElement) return [];

    const href = linkElement.getAttribute("href");
    const title = titleElement.textContent?.trim();
    if (!href || !title) return [];

    const languageElement = source.languageSelector
      ? (element.matches(source.languageSelector)
          ? element
          : element.querySelector(source.languageSelector))
      : null;
    const resultUrl = new URL(href, url);
    return [{
      kind: "direct",
      title,
      url: resultUrl.href,
      language: languageElement?.textContent?.trim() || "",
      source: source.name
    }];
  });
}

const activeTasks = new Map();
const requestTimeoutMs = 45000;

async function fetchText(url, task) {
  const taskEntry = task ? activeTasks.get(task.taskId) : null;
  if (taskEntry?.cancelled) throw new Error("任务已取消。");

  const controller = new AbortController();
  taskEntry?.controllers.add(controller);
  const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
  try {
    const response = await fetch(url, {
      cache: "no-store",
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`请求失败（${response.status}）：${new URL(url).origin}`);
    }
    return await response.text();
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error(`请求 ${new URL(url).origin} 超时（${requestTimeoutMs / 1000} 秒）。`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    taskEntry?.controllers.delete(controller);
  }
}

function replaceTemplate(template, query) {
  return template.replaceAll("{query}", encodeURIComponent(query));
}

async function notifyBackground(type, task, payload) {
  const response = await chrome.runtime.sendMessage({
    type,
    taskId: task.taskId,
    tabId: task.tabId,
    payload
  });
  if (!response?.ok) {
    throw new Error(response?.error || "后台无法保存任务进度。");
  }
}

async function searchAdditionalSources(task) {
  const results = [];
  const errors = [];
  for (const source of task.sources || []) {
    try {
      const url = replaceTemplate(source.searchUrl, task.query);
      await notifyBackground("OFFSCREEN_PROGRESS", task, {
        status: `正在 ${source.name} 搜索 ${task.query}…`
      });
      const html = await fetchText(url, task);
      if (source.type === "json") {
        const payload = JSON.parse(html);
        const rows = Array.isArray(payload) ? payload : payload?.results;
        if (!Array.isArray(rows)) {
          throw new Error("JSON 来源必须返回数组，或包含 results 数组的对象。");
        }
        for (const row of rows) {
          const resultUrl = row?.[source.urlField || "url"];
          const title = row?.[source.titleField || "title"];
          if (typeof resultUrl !== "string" || typeof title !== "string") continue;
          results.push({
            kind: "direct",
            title,
            url: new URL(resultUrl, url).href,
            language: String(row[source.languageField || "language"] || ""),
            source: source.name
          });
        }
      } else {
        results.push(...parseConfiguredHtml({ html, url, source }));
      }
    } catch (error) {
      errors.push(`${source.name}: ${error.message}`);
    }
  }
  return { results, errors };
}

async function executeSubtitleTask(task) {
  if (task.kind === "search") {
    const searchUrl = new URL("https://www.subtitlecat.com/index.php");
    searchUrl.searchParams.set("search", task.query);
    await notifyBackground("OFFSCREEN_PROGRESS", task, {
      status: `正在 SubtitleCat 搜索 ${task.query}…`
    });
    const html = await fetchText(searchUrl.href, task);
    const subtitleCatResults = parseSearchResults({
      html,
      url: searchUrl.href,
      query: task.query
    });
    await notifyBackground("OFFSCREEN_PROGRESS", task, {
      status: subtitleCatResults.length
        ? `SubtitleCat 找到 ${subtitleCatResults.length} 个结果，正在检查其他来源…`
        : "SubtitleCat 没有精确匹配，正在检查其他来源…"
    });
    const additional = await searchAdditionalSources(task);
    await notifyBackground("OFFSCREEN_RESULT", task, {
      kind: "search",
      query: task.query,
      matches: [...subtitleCatResults, ...additional.results],
      errors: additional.errors
    });
    return;
  }

  if (task.kind === "languages") {
    await notifyBackground("OFFSCREEN_PROGRESS", task, {
      status: "正在读取可用字幕语言…"
    });
    const html = await fetchText(task.candidate.url, task);
    const results = parseSubtitleLanguages({
      html,
      url: task.candidate.url
    });
    await notifyBackground("OFFSCREEN_RESULT", task, {
      kind: "languages",
      candidate: task.candidate,
      results
    });
    return;
  }

  if (task.kind === "load-remote") {
    await notifyBackground("OFFSCREEN_PROGRESS", task, {
      status: "正在后台下载所选字幕…"
    });
    const text = await fetchText(task.url, task);
    await notifyBackground("OFFSCREEN_RESULT", task, {
      kind: "subtitle",
      filename: new URL(task.url).pathname.split("/").pop() || "subtitle.srt",
      language: task.language || "und",
      text,
      title: task.title
    });
    return;
  }

  if (task.kind === "load-local") {
    if (!task.text || !task.filename) {
      throw new Error("本地字幕任务已中断，请重新选择字幕文件。");
    }
    await notifyBackground("OFFSCREEN_RESULT", task, {
      kind: "subtitle",
      filename: task.filename,
      language: "und",
      text: task.text,
      title: task.filename
    });
    return;
  }

  throw new Error(`无法识别的后台任务：${task.kind}`);
}

function startSubtitleTask(task) {
  if (activeTasks.has(task.taskId)) return;
  const entry = {
    controllers: new Set(),
    cancelled: false,
    promise: null
  };
  activeTasks.set(task.taskId, entry);
  entry.promise = Promise.resolve()
    .then(() => executeSubtitleTask(task))
    .catch(async (error) => {
      try {
        await notifyBackground("OFFSCREEN_FAILURE", task, { error: error.message });
      } catch (reportError) {
        console.error("无法向后台报告字幕任务错误。", reportError);
      }
    })
    .finally(() => activeTasks.delete(task.taskId));
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target === "offscreen-task") {
    if (message.action === "cancel" && message.taskId) {
      const entry = activeTasks.get(message.taskId);
      if (entry) {
        entry.cancelled = true;
        entry.controllers.forEach((controller) => controller.abort());
      }
      sendResponse({ ok: true, cancelled: Boolean(entry) });
      return false;
    }
    if (message.action !== "start" || !message.task?.taskId) {
      sendResponse({ ok: false, error: "后台任务请求无效。" });
      return false;
    }
    startSubtitleTask(message.task);
    sendResponse({ ok: true });
    return false;
  }

  if (message?.target !== "offscreen-parser") return false;

  try {
    let result;
    if (message.action === "parse-search") {
      result = parseSearchResults(message.payload);
    } else if (message.action === "parse-languages") {
      result = parseSubtitleLanguages(message.payload);
    } else if (message.action === "parse-configured-html") {
      result = parseConfiguredHtml(message.payload);
    } else {
      throw new Error(`无法识别的解析操作：${message.action}`);
    }
    sendResponse({ ok: true, result });
  } catch (error) {
    sendResponse({ ok: false, error: error.message });
  }
  return false;
});
