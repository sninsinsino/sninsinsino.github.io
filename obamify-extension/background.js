// Fetches cross-origin images the content script can't read (tainted canvas).
// Extension host permissions let this fetch bypass CORS.
chrome.runtime.onInstalled.addListener(() => {
  chrome.storage.sync.get({ enabled: true, quality: 64, speed: 2 }, (s) => chrome.storage.sync.set(s));
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type !== "obamify-fetch") return;
  (async () => {
    try {
      const resp = await fetch(msg.url, { credentials: "include" });
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const bmp = await createImageBitmap(await resp.blob());
      const n = msg.n;
      const side = Math.min(bmp.width, bmp.height);
      const c = new OffscreenCanvas(n, n);
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, n, n);
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(bmp, (bmp.width - side) / 2, (bmp.height - side) / 2, side, side, 0, 0, n, n);
      const data = ctx.getImageData(0, 0, n, n).data;
      let bin = "";
      for (let i = 0; i < data.length; i++) bin += String.fromCharCode(data[i]);
      sendResponse({ ok: true, rgba: btoa(bin) });
    } catch (e) {
      sendResponse({ ok: false, error: String(e) });
    }
  })();
  return true;
});
