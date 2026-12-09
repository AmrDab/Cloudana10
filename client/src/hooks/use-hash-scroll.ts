import { useEffect } from "react";

/** The element id a location hash names ("#faq" → "faq", escapes decoded), or null for no hash. */
export function hashId(hash: string): string | null {
  const raw = hash.replace(/^#/, "");
  if (!raw) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/**
 * Deep links into lazy pages (/control/docs#security, /lab#faq): the browser jumps to the hash before the page's chunk
 * has rendered, finds nothing and stays at the top. On mount, wait up to `timeoutMs` for the element, then (once the
 * web fonts are in, so the text above it has its final height) scroll to it once, instantly with reduced motion.
 */
export function useHashScroll(timeoutMs = 5000) {
  useEffect(() => {
    const id = hashId(window.location.hash);
    if (!id) return;
    const behavior: ScrollBehavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
    let done = false;
    const tryScroll = () => {
      const el = document.getElementById(id);
      if (!el) return false;
      el.getBoundingClientRect(); // lay the page out now, so the fonts it uses start loading and `ready` waits for them
      void document.fonts.ready.then(() => !done && el.scrollIntoView({ behavior, block: "start" }));
      return true;
    };
    if (tryScroll()) {
      return () => {
        done = true;
      };
    }
    const observer = new MutationObserver(() => tryScroll() && stop());
    const timer = window.setTimeout(() => stop(), timeoutMs);
    function stop() {
      observer.disconnect();
      window.clearTimeout(timer);
    }
    observer.observe(document.body, { childList: true, subtree: true });
    return () => {
      done = true;
      stop();
    };
  }, [timeoutMs]);
}
