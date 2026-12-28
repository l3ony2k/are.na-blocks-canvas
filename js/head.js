// Runs in the head, before the first paint, so the page never flashes in the
// wrong colours. A file, not an inline script: the CSP allows no inline script.
(() => {
  const root = document.documentElement;
  try {
    root.dataset.theme = localStorage.getItem("theme") || "system";
    const color = localStorage.getItem("color");
    if (color) root.dataset.color = color;
  } catch {}

  // Overlay scrollbars (Mac, phones) are the system's own and stay. Classic
  // ones, which take up room (Windows, many Linux desktops), are hidden and
  // drawn by scroll.js; only those browsers load it.
  if (/^Mac|^iP/.test(navigator.platform) || !CSS.supports("scrollbar-width", "none") || matchMedia("(forced-colors: active)").matches) return;
  const probe = document.createElement("div");
  probe.style.cssText = "position:absolute;top:-99px;width:50px;height:50px;overflow:scroll";
  root.append(probe);
  const classic = probe.offsetWidth > probe.clientWidth;
  probe.remove();
  if (!classic) return;
  const script = document.createElement("script");
  script.src = "js/scroll.js";
  script.onerror = () => root.classList.remove("lok-draw");
  root.classList.add("lok-draw");
  document.head.append(script);
})();
