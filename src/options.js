const apiKeyEl = document.getElementById("apiKey");
const modelEl = document.getElementById("model");
const savedEl = document.getElementById("saved");

chrome.storage.local.get(["theme"]).then(({ theme }) => {
  if (theme) document.documentElement.dataset.theme = theme;
  else if (window.matchMedia("(prefers-color-scheme: dark)").matches)
    document.documentElement.dataset.theme = "dark";
});

chrome.storage.local.get(["geminiApiKey", "geminiModel"]).then((cfg) => {
  apiKeyEl.value = cfg.geminiApiKey || "";
  modelEl.value = cfg.geminiModel || "gemini-2.5-flash";
});

document.getElementById("save").addEventListener("click", async () => {
  await chrome.storage.local.set({
    geminiApiKey: apiKeyEl.value.trim(),
    geminiModel: modelEl.value.trim() || "gemini-2.5-flash"
  });
  savedEl.textContent = "Saved ✓";
  setTimeout(() => (savedEl.textContent = ""), 1500);
});
