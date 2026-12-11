import { mountJoulePixels } from "./pixel-engine";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

/* Sticky Navbar, Theme Persistence & ScrollSpy */
const nav = $("top-nav");
const themeBtn = $<HTMLButtonElement>("theme-toggle");
const themeLabel = $("theme-label");
const navLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>(".nav-links a[data-nav]"));

function applyTheme(dark: boolean, persist: boolean) {
  document.body.classList.toggle("dark", dark);
  themeLabel.textContent = dark ? "LIGHT" : "DARK";
  if (persist) {
    try {
      window.sessionStorage.setItem("joule-landing-theme", dark ? "dark" : "light");
    } catch {
      /* ignore sessionStorage restrictions */
    }
  }
}

let savedTheme: string | null = null;
try {
  savedTheme = window.sessionStorage.getItem("joule-landing-theme");
} catch {
  savedTheme = null;
}

const initialDark =
  savedTheme === "dark"
    ? true
    : savedTheme === "light"
      ? false
      : !window.matchMedia("(prefers-color-scheme: light)").matches;

applyTheme(initialDark, false);

function syncScroll() {
  nav.classList.toggle("scrolled", window.scrollY > 8);
  if (window.scrollY < 180) {
    for (const link of navLinks) link.classList.remove("active");
  }
}

window.addEventListener("scroll", syncScroll, { passive: true });
syncScroll();

const spyChapters = Array.from(document.querySelectorAll<HTMLElement>("main section.chap[id]"));
if ("IntersectionObserver" in window && navLinks.length > 0) {
  const spyIo = new IntersectionObserver(
    entries => {
      if (window.scrollY < 180) return;
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const id = entry.target.id;
        for (const link of navLinks) {
          link.classList.toggle("active", link.dataset.nav === id);
        }
      }
    },
    { rootMargin: "-22% 0px -62% 0px", threshold: 0 },
  );
  for (const s of spyChapters) spyIo.observe(s);
}

/* Interactive Colored Pixel-Matrix Joule Canvas (with visibility/offscreen pause) */
const joule = mountJoulePixels($<HTMLCanvasElement>("joule-canvas"));

themeBtn.addEventListener("click", () => {
  const dark = !document.body.classList.contains("dark");
  applyTheme(dark, true);
  joule.redraw();
});

/* Scroll Reveal for Chapters */
const chapters = Array.from(document.querySelectorAll<HTMLElement>("main section.chap"));
if ("IntersectionObserver" in window) {
  for (const s of chapters) s.classList.add("reveal");
  const io = new IntersectionObserver(
    entries => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add("in");
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.08 },
  );
  for (const s of chapters) io.observe(s);
}
