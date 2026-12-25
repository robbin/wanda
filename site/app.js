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

    const pageLang = document.documentElement.lang || "en";
    function track(eventName, params) {
      if (typeof window.gtag === "function") {
        window.gtag("event", eventName, Object.assign({ page_lang: pageLang }, params));
      }
    }

    function classifyCommand(cmd) {
      if (cmd.indexOf("install.sh") !== -1) return "install_script";
      if (cmd.indexOf("wanda install") !== -1) return "wanda_install";
      if (cmd.indexOf("wanda paseo") !== -1) return "paseo_sync";
      return "other";
    }

    document.querySelectorAll("[data-copy]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-copy") || "";
        const label = btn.getAttribute("data-label") || btn.textContent;
        const done = btn.getAttribute("data-done") || "Copied";
        try {
          await navigator.clipboard.writeText(text);
          track("copy_install_cmd", {
            command_id: classifyCommand(text),
            location: btn.closest(".hero") ? "hero" : "quickstart",
          });
          btn.textContent = done;
          btn.setAttribute("data-copied", "true");
          setTimeout(() => {
            btn.textContent = label;
            btn.removeAttribute("data-copied");
          }, 1600);
        } catch (_) {}
      });
    });

    document.addEventListener("click", (e) => {
      const link = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!link) return;
      const href = link.getAttribute("href") || "";
      if (href.indexOf("https://github.com/robbin/wanda") !== 0) return;
      const loc = link.closest("header") ? "header" : link.closest(".hero") ? "hero" : link.closest("footer") ? "footer" : "body";
      if (href.indexOf("/blob/") !== -1 || href.indexOf("/docs/") !== -1 || href.indexOf("/LICENSE") !== -1) {
        track("click_docs", {
          link_url: href,
          link_text: (link.textContent || "").trim().slice(0, 60),
          location: loc,
        });
      } else {
        track("click_github", {
          link_url: href,
          location: loc,
        });
      }
    });
  });
})();
