const $ = (id) => document.getElementById(id);
chrome.storage.sync.get({ enabled: true, quality: 64, speed: 2 }, (s) => {
  $("enabled").checked = s.enabled;
  $("quality").value = String(s.quality);
  $("speed").value = String(s.speed);
});
$("enabled").onchange = (e) => chrome.storage.sync.set({ enabled: e.target.checked });
$("quality").onchange = (e) => chrome.storage.sync.set({ quality: Number(e.target.value) });
$("speed").onchange = (e) => chrome.storage.sync.set({ speed: Number(e.target.value) });
$("replay").onclick = async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (tab?.id != null) chrome.tabs.sendMessage(tab.id, { type: "obamify-replay" }).catch(() => {});
};
