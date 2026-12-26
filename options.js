const form = document.querySelector("#source-form");
const typeSelect = document.querySelector("#type");
const htmlFields = document.querySelector("#html-fields");
const jsonFields = document.querySelector("#json-fields");
const sourcesElement = document.querySelector("#sources");
const statusElement = document.querySelector("#status");

function updateTypeFields() {
  const isHtml = typeSelect.value === "html";
  htmlFields.hidden = !isHtml;
  jsonFields.hidden = isHtml;
  for (const input of htmlFields.querySelectorAll("input")) {
    input.required = isHtml && input.id !== "language-selector";
  }
}

async function renderSources() {
  const { sources = [] } = await chrome.storage.local.get("sources");
  sourcesElement.replaceChildren();
  if (sources.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty-sources";
    empty.textContent = "暂无已配置的字幕来源。";
    sourcesElement.append(empty);
    return;
  }

  sources.forEach((source, index) => {
    const row = document.createElement("div");
    row.className = "source";
    const details = document.createElement("span");
    const typeLabel = source.type === "json" ? "JSON 接口" : "网页 HTML";
    details.textContent = `${source.name} · ${typeLabel} · ${source.searchUrl}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "btn-remove";
    remove.textContent = "删除";
    remove.addEventListener("click", async () => {
      sources.splice(index, 1);
      await chrome.storage.local.set({ sources });
      await renderSources();
    });
    row.append(details, document.createTextNode(" "), remove);
    sourcesElement.append(row);
  });
}

typeSelect.addEventListener("change", updateTypeFields);

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  statusElement.textContent = "";
  try {
    const searchUrl = document.querySelector("#search-url").value.trim();
    let parsedUrl;
    try {
      parsedUrl = new URL(searchUrl.replaceAll("{query}", "test"));
    } catch {
      throw new Error("请输入有效的 HTTP 或 HTTPS 搜索地址。");
    }
    if (!["http:", "https:"].includes(parsedUrl.protocol)) {
      throw new Error("搜索地址必须使用 HTTP 或 HTTPS 协议。");
    }

    const source = {
      name: document.querySelector("#name").value.trim(),
      type: typeSelect.value,
      searchUrl
    };
    if (!source.name || !searchUrl.includes("{query}")) {
      throw new Error("请填写来源名称，并在搜索地址中包含 {query}。");
    }

    const permissionGranted = await chrome.permissions.request({
      origins: [`${parsedUrl.origin}/*`]
    });
    if (!permissionGranted) {
      throw new Error(`未获得访问 ${parsedUrl.origin} 的权限。`);
    }

    if (source.type === "html") {
      source.resultSelector = document.querySelector("#result-selector").value.trim();
      source.titleSelector = document.querySelector("#title-selector").value.trim();
      source.linkSelector = document.querySelector("#link-selector").value.trim();
      source.languageSelector = document.querySelector("#language-selector").value.trim();
    } else {
      source.titleField = document.querySelector("#title-field").value.trim() || "title";
      source.urlField = document.querySelector("#url-field").value.trim() || "url";
      source.languageField = document.querySelector("#language-field").value.trim() || "language";
    }

    const { sources = [] } = await chrome.storage.local.get("sources");
    sources.push(source);
    await chrome.storage.local.set({ sources });
    form.reset();
    typeSelect.value = "html";
    updateTypeFields();
    statusElement.textContent = "来源已添加。";
    await renderSources();
  } catch (error) {
    statusElement.textContent = error.message;
  }
});

updateTypeFields();
renderSources();
