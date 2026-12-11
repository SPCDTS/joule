import { mountJoulePixels } from "../../site/pixel-engine";
import { $ } from "./dom";

let art: ReturnType<typeof mountJoulePixels> | undefined;

/** Lazily initialize and redraw the interactive Joule pixel canvas on the login screen. */
export function mountLoginArt(): void {
  art ??= mountJoulePixels($("login-joule") as HTMLCanvasElement);
  art.redraw();
}
