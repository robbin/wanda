(() => {
  const STORAGE_KEY = "wanda-theme";
  const root = document.documentElement;

  function applyTheme(theme) {
    root.dataset.theme = theme;
    root.style.colorScheme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#0A0A0F" : "#FAF8F5");
  }

  document.addEventListener("DOMContentLoaded", () => {
    const toggle = document.getElementById("theme-toggle");
    if (toggle) {
      toggle.addEventListener("click", () => {
        const next = root.dataset.theme === "dark" ? "light" : "dark";
        applyTheme(next);
        try { localStorage.setItem(STORAGE_KEY, next); } catch (_) {}
      });
    }

    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", (e) => {
      try {
        if (!localStorage.getItem(STORAGE_KEY)) {
          applyTheme(e.matches ? "dark" : "light");
        }
      } catch (_) {}
    });

    document.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-copy") || "";
        const label = btn.getAttribute("data-label") || btn.textContent;
        const done = btn.getAttribute("data-done") || "Copied";
        try {
          await navigator.clipboard.writeText(text);
          btn.textContent = done;
          btn.setAttribute("data-copied", "true");
          setTimeout(() => {
            btn.textContent = label;
            btn.removeAttribute("data-copied");
          }, 1600);
        } catch (_) {}
      });
    });
  });
})();
