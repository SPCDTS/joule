import { loginSession, readToken, restoreSession, seedCookieSessionHint } from "./api";
import type { JoulePixelHandle } from "./d7-pixel";

function startPreAuthBoot(): void {
  const loginForm = document.getElementById("login-form") as HTMLFormElement;
  const loginToken = document.getElementById("login-token") as HTMLInputElement;
  const loginMessage = document.getElementById("login-message")!;
  const commandBox = document.getElementById("command-box") as HTMLFormElement;
  const logoutBtn = document.getElementById("logout") as HTMLButtonElement;
  const jouleWrap = document.getElementById("joule-wrap")!;
  const jouleCanvas = document.getElementById("joule-canvas") as HTMLCanvasElement | null;

  document.body.classList.add("is-locked");
  loginForm.hidden = false;
  commandBox.hidden = true;
  logoutBtn.hidden = true;

  let booted = false;
  let loginInFlight = false;
  const ac = new AbortController();
  const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const pixelPromise: Promise<JoulePixelHandle | null> | null = jouleCanvas
    ? import("./d7-pixel")
        .then(({ mountJoulePixels }) => {
          const handle = mountJoulePixels(jouleCanvas);
          handle.redraw();
          return handle;
        })
        .catch(() => null)
    : null;

  seedCookieSessionHint();
  const hasHint = Boolean(readToken());
  const eagerAppPromise = hasHint ? import("./d7-app") : null;

  const showError = (msg: string) => {
    loginMessage.textContent = msg;
    loginMessage.classList.add("is-visible");
    if (!reducedMotion) {
      loginForm.animate(
        [{ transform: "translateX(-6px)" }, { transform: "translateX(6px)" }, { transform: "translateX(-3px)" }, { transform: "translateX(0)" }],
        { duration: 240, easing: "ease-out" },
      );
    }
    requestAnimationFrame(() => {
      if (!booted) loginToken.focus({ preventScroll: true });
    });
  };

  // Register submit and input handlers synchronously so fast clicks never trigger native form GET reload.
  loginForm.addEventListener(
    "submit",
    (e) => {
      e.preventDefault();
      if (booted || loginInFlight) return;
      const raw = loginToken.value.trim();
      if (!raw) {
        showError("口令无效");
        return;
      }
      loginInFlight = true;
      void loginSession(raw)
        .catch(() => false)
        .then(async (ok) => {
          if (booted) return;
          if (!ok) {
            showError("口令无效");
            return;
          }
          booted = true;
          loginToken.value = "";
          loginMessage.textContent = "";
          loginMessage.classList.remove("is-visible");
          ac.abort();
          const { bootD7App } = await (eagerAppPromise ?? import("./d7-app"));
          bootD7App({ preauthenticated: true, justUnlocked: true, pixelPromise });
        })
        .finally(() => {
          loginInFlight = false;
        });
    },
    { signal: ac.signal },
  );

  loginToken.addEventListener(
    "input",
    () => {
      if (loginMessage.textContent) {
        loginMessage.textContent = "";
        loginMessage.classList.remove("is-visible");
      }
    },
    { signal: ac.signal },
  );
  loginToken.addEventListener("focus", () => loginForm.classList.add("focused"), { signal: ac.signal });
  loginToken.addEventListener("blur", () => loginForm.classList.remove("focused"), { signal: ac.signal });
  loginToken.addEventListener("pointerdown", (e) => e.stopPropagation(), { signal: ac.signal });
  jouleWrap.addEventListener(
    "click",
    (e) => {
      e.stopPropagation();
      loginToken.focus({ preventScroll: true });
    },
    { signal: ac.signal },
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        loginToken.focus();
        loginToken.select();
      }
    },
    { signal: ac.signal },
  );

  void restoreSession(true)
    .catch(() => false)
    .then(async (restored) => {
      if (booted) return;
      if (restored) {
        booted = true;
        ac.abort();
        const { bootD7App } = await (eagerAppPromise ?? import("./d7-app"));
        bootD7App({ preauthenticated: true, pixelPromise });
        return;
      }
      requestAnimationFrame(() => {
        if (!booted) loginToken.focus({ preventScroll: true });
      });
    });
}

startPreAuthBoot();
