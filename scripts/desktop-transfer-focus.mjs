import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// The offscreen fixture sets 320 × 250 and 200% text before the final reply.
export async function checkTransferFocus(web) {
  const maxWidth = process.platform === "win32" ? 324 : 320;
  const maxHeight = process.platform === "win32" ? 254 : 250;
  async function expectFocus(target) {
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const focused = await web.executeJavaScript(`(() => {
        const button = document.querySelector("button");
        const status = document.querySelector("[role=status]");
        if (button.disabled || button.textContent !== "Close" || !status.textContent.trim()) return;
        const node = document.activeElement;
        const box = node.getBoundingClientRect();
        if (innerWidth < 320 || innerWidth > ${maxWidth} || innerHeight > ${maxHeight} || document.documentElement.scrollWidth > innerWidth ||
            parseFloat(getComputedStyle(document.documentElement).fontSize) < 32 ||
            box.left < 0 || box.right > innerWidth || box.top < 0 || box.bottom > innerHeight ||
            document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) !== node) return;
        return node === status ? "summary" : node === button ? "Close" : "";
      })()`);
      if (focused === target) return;
      await delay(20);
    }
    throw Error("Expected visible transfer focus on " + target);
  }
  web.focus();
  await expectFocus("summary");
  web.sendInputEvent({ type: "keyDown", keyCode: "Tab" });
  web.sendInputEvent({ type: "keyUp", keyCode: "Tab" });
  await expectFocus("Close");
  const closed = once(web, "destroyed", { signal: AbortSignal.timeout(5000) });
  web.sendInputEvent({ type: "keyDown", keyCode: "Enter" });
  web.sendInputEvent({ type: "char", keyCode: "\r" });
  web.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
  await closed;
}
