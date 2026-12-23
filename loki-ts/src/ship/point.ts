// A change said by pointing at a running preview: the script the preview serves, the reader of what it sends and the brief made from it.
// New file: nothing owned input from a preview. Every field is data: clipped, shown as text, never run.
export interface Point { route: string; element: string; text: string; area: string | null }

const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

export function readPoint(body: unknown): Point | { error: string } {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { error: "A point is a JSON object with a route, an element and a text." };
  const b = body as Record<string, unknown>;
  const read = (k: string, max: number, lines: boolean): string | null => {
    const v = typeof b[k] === "string" ? (b[k] as string).replace(/\r\n?/g, "\n").trim() : "";
    if (CONTROL.test(v) || (!lines && /[\n\t]/.test(v))) return null;
    return v.slice(0, max);
  };
  const route = read("route", 300, false);
  const element = read("element", 300, false);
  const text = read("text", 2000, true);
  const area = read("area", 100, false);
  if (route === null || element === null || text === null || area === null) return { error: "A point carries no control characters." };
  if (!route || !element || !text) return { error: "A point needs a route, an element and the change to make." };
  return { route, element, text, area: area || null };
}

export const pointBrief = (p: Point): string => `On ${p.route}, the part ${p.element}: ${p.text}`;

/** Served by the preview on its own origin. No outside request: it posts to /__loki/point only. */
export const POINT_SCRIPT = `(function () {
  if (window.__lokiPoint) return;
  window.__lokiPoint = true;
  var on = false, box = null;
  var make = function (tag, text, css) {
    var e = document.createElement(tag);
    e.setAttribute("data-loki-point", "1");
    if (text) e.textContent = text;
    e.style.cssText = css;
    return e;
  };
  var base = "position:fixed;right:12px;z-index:2147483647;font:13px sans-serif;background:#fff;color:#111;border:1px solid #111;border-radius:6px;padding:6px 10px;";
  var button = make("button", "Point", base + "bottom:12px;cursor:pointer");
  button.onclick = function () {
    on = !on;
    button.textContent = on ? "Point: click a part" : "Point";
    if (box) box.remove();
  };
  var describe = function (el) {
    var name = el.tagName.toLowerCase();
    if (el.id) name += "#" + el.id;
    if (typeof el.className === "string" && el.className.trim()) name += "." + el.className.trim().split(/\\s+/).join(".");
    var words = (el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 80);
    return words ? name + " \\"" + words + "\\"" : name;
  };
  var ask = function (element) {
    if (box) box.remove();
    box = make("div", "", base + "bottom:56px;width:280px");
    var label = make("div", element.slice(0, 120), "margin-bottom:4px;word-break:break-all");
    var input = make("textarea", "", "width:100%;box-sizing:border-box;height:70px");
    input.placeholder = "What should change?";
    var send = make("button", "Send", "margin-top:4px;cursor:pointer");
    var said = make("div", "", "margin-top:4px");
    send.onclick = function () {
      fetch("/__loki/point", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ route: location.pathname, element: element.replace(/[\\x00-\\x1f\\x7f]/g, " "), text: input.value }) })
        .then(function (r) { return r.json(); })
        .then(function (a) { said.textContent = a.say || a.error || "No answer."; }, function () { said.textContent = "The preview did not answer."; });
    };
    box.append(label, input, send, said);
    document.body.appendChild(box);
    input.focus();
  };
  document.addEventListener("click", function (ev) {
    var el = ev.target;
    if (!on || !el || !el.closest || el.closest("[data-loki-point]")) return;
    ev.preventDefault();
    ev.stopPropagation();
    on = false;
    button.textContent = "Point";
    ask(describe(el));
  }, true);
  document.body.appendChild(button);
})();
`;
