// Shared controls and the frame parts (plan 3.1 to 3.3, 3.7 to 3.14). A page uses these and has no style of its own.
// Button {kind?: "quiet"|"main"|"plain"|"harm", full?, small?, icon?, busy?, disabled?, reason?, href?, onClick, type, active?}   one height; busy swaps the icon for a turning arc and ignores a second press;
//        disabled with reason keeps focus and shows the reason on hover; full (with harm) is the filled red button inside its confirm dialog; active is a pressed toolbar toggle.
// IconButton {label, icon, kind?: "plain"|"quiet", small?, onClick, href?}   32 by 32 with its aria-label and tooltip.
// Fold {label, open, onToggle, count?}   a chevron and text, neither a button look nor a link look. Link: a plain <a> inside .lk-base is already the link look.
// MenuButton {label?, icon?, items: MenuItem[], kind?, small?, align?: "start"|"end", ariaLabel?, bare?, children?, search?}   a button that opens a Menu. bare: a class name for a custom trigger (side bar entries).
//        MenuItem: {label, icon?, hint?, checked?, harm?, href?, disabled?, onSelect?} | {group: "Text"} | "line". A harm item goes last, under a line. An item with checked is one of a choice (menuitemradio); a menu may hold more than one choice, each under its group words.
//        Keys: arrows, Home, End, Enter, Escape (back to the button), type to jump. More than 12 items adds a search field. On a phone it is a sheet.
// Select {label?, value, options: {value, label}[], onChange, disabled?, placeholder?, width?}   a menu button with a chevron; the 16 browser selects go.
// Field {label, help?, error?, width?: "s"|"m", children: (p: {id, "aria-describedby", "aria-invalid"}) => node}   label above, help and error below. TextField {label, help?, error?, width?, ...input props}, TextArea {same}.
// Checkbox {label, checked, indeterminate?, onChange, disabled?}, Radio {label, checked, onChange, name}, Switch {label, checked, onChange, disabled?}, Segmented {label, value, options, onChange}.
// focusFirstInvalid(root): focuses the first aria-invalid field, returns true when there was one (a form's main button stays active and does this when pressed too early).
// ReorderList {label, items: {id, label}[], onChange(ids)}   a list with a drag handle on each row; with keys Space lifts a row, the arrows move it, Space drops it, Escape puts it back.
// CopyButton {text: string | () => string, label?, small?, iconOnly?}: the one copy button. Tip {text, children}: a hint that opens on tap and on focus, in place of a title.
// useMedia(query)   true while the window matches the query (the frame uses it to fold the side bar under 1024 px).
// Tabs {label, tabs: {id, label, href, count?, hide?}[], current, inPage?}   underlined links, a Count after the word, a tab with hide is not drawn.
// Dialog {title, onClose, slim?, foot?, children}   native modal dialog: focus is trapped, Escape closes, focus goes back to the button that opened it. Foot is the actions, main last.
// ConfirmDialog {title, say, verb, onConfirm, onClose, typeName?, busy?}   the harm confirm: names the thing, one sentence, a filled red verb; typeName makes the person type it.
// SidePanel {title, onClose, full?, foot?, children, label?}   480 px (640 from 2560) beside a list from 1280 px; Escape closes and focus returns to where it was; a sheet with a back arrow on a phone. A page draws it anywhere: the frame puts it beside the view.
// toast({text, undo?, error?}) and <ToastHost />: bottom left, 6 s (an error stays, and so does one with Undo), three at most, role=status.
// Frame {folded, open?, side, top, phone, children}, SideBar, TopBar {crumbs, onSearch, unfold}, PhoneBar {entries, current, onNew, more}: the frame of every page; components/Shell.tsx fills them and is the only user.
// Chip {label, on?, onClick, icon?}: a quiet pill, a switch when on is given. FoldLine {label, state?, quiet?, open, onToggle, children}: one line that opens; nothing without a state or a quiet sentence.
// PageHead {title, state?, facts?, actions?}: the head of a page about one thing. vars({"--w": n}) is the one allowed inline style: a custom property that carries a number.
import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode, type InputHTMLAttributes, type TextareaHTMLAttributes } from "react";
import { createPortal } from "react-dom";
import { Icon, Logo, type IconId } from "./Icon";
import { Count, Offline, STATE_WORD, type WorkState } from "./Status";
import { Mark, type MarkState } from "./Mark";
import { MEDIA, copyText, useBackClose, useKeyboard, useSheetClose, useTouch } from "../lib/touch";
import { href } from "../lib/router";

export const vars = (v: Record<string, string | number>): CSSProperties => v as CSSProperties;
const cx = (...c: (string | false | null | undefined)[]): string => c.filter(Boolean).join(" ");

/* ---------- buttons ---------- */
/** Suspend actions while refreshing their authority, without destroying the form or its draft. */
export const ActionHold = createContext<string | null>(null);
export type ButtonKind = "quiet" | "main" | "plain" | "harm";
export interface ButtonProps {
  kind?: ButtonKind; full?: boolean; small?: boolean; icon?: IconId; busy?: boolean; disabled?: boolean; reason?: string; active?: boolean;
  href?: string; onClick?: (e: React.MouseEvent) => void; type?: "button" | "submit"; children?: ReactNode; className?: string; "aria-label"?: string; "aria-haspopup"?: "menu"; "aria-expanded"?: boolean; title?: string; target?: string; rel?: string; id?: string;
}
const kindClass = (k: ButtonKind | undefined, full?: boolean, small?: boolean, active?: boolean, icon?: boolean): string => cx("lk-btn", k && k !== "quiet" && `lk-${k}`, k === "harm" && full && "lk-full", small && "lk-small", active && "lk-on", icon && "lk-icon", (small || k === "plain") && "lk-tap");
export function Button({ kind = "quiet", full, small, icon, busy, disabled, reason, active, href, onClick, type = "button", children, className, ...aria }: ButtonProps) {
  const hold = useContext(ActionHold);
  if (hold && !href && !disabled) { disabled = true; reason = hold; }
  const off = !!disabled || !!busy;
  const cls = cx(kindClass(kind, full, small, active), className);
  const inner = <>{icon || busy ? <Icon id={busy ? "running" : icon!} spin={!!busy} /> : null}{children}</>;
  const guard = (e: React.MouseEvent): void => { if (off) { e.preventDefault(); return; } onClick?.(e); };
  const tip = disabled && reason ? reason : aria.title;
  if (href && !off) return <a className={cls} href={href} {...aria} title={tip} data-testid="button" onClick={onClick}>{inner}</a>;
  return <button type={type} className={cls} aria-disabled={disabled || undefined} aria-busy={busy || undefined} {...aria} title={tip} data-testid="button" onClick={guard}>{inner}</button>;
}
export function IconButton({ label, icon, kind = "plain", small, onClick, href, className, busy, disabled, ...aria }: { label: string; icon: IconId; kind?: "plain" | "quiet"; small?: boolean; onClick?: (e: React.MouseEvent) => void; href?: string; className?: string; busy?: boolean; disabled?: boolean; "aria-haspopup"?: "menu"; "aria-expanded"?: boolean }) {
  const cls = cx(kindClass(kind, false, small, false, true), className);
  if (href) return <a className={cls} href={href} aria-label={label} title={label} data-testid="icon-button">{<Icon id={icon} />}</a>;
  return <button type="button" className={cls} aria-label={label} title={label} aria-disabled={disabled || undefined} aria-busy={busy || undefined} data-testid="icon-button" onClick={(e) => { if (!disabled && !busy) onClick?.(e); }} {...aria}><Icon id={busy ? "running" : icon} spin={!!busy} /></button>;
}
export function Fold({ label, open, onToggle, count }: { label: string; open: boolean; onToggle: () => void; count?: number }) {
  return <button type="button" className="lk-line lk-name lk-tap" aria-expanded={open} onClick={onToggle} data-testid="fold"><Icon id={open ? "down" : "right"} />{label}{count !== undefined ? <span className="lk-f3">{count}</span> : null}</button>;
}

export function CopyButton({ text, label = "Copy", small = false, iconOnly = false, what }: { text: string | (() => string); label?: string; small?: boolean; iconOnly?: boolean; /** what a screen reader hears it copies: "the bot address" */ what?: string }) {
  const copy = (): void => { void copyText(typeof text === "function" ? text() : text); };
  const named = what ? `${label} ${what}` : undefined;
  return iconOnly ? <IconButton label={named ?? label} icon="copy" small={small} onClick={copy} /> : <Button icon="copy" small={small} onClick={copy} aria-label={named}>{label}</Button>;
}
export function Tip({ text, children }: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLButtonElement>(null), box = useRef<HTMLDivElement>(null), was = useRef(false), id = useId();
  useLayoutEffect(() => {
    const el = box.current, a = ref.current;
    if (!open || !el || !a) return;
    const r = a.getBoundingClientRect(), h = el.offsetHeight;
    el.style.setProperty("--x", `${Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8))}px`);
    el.style.setProperty("--y", `${r.bottom + 4 + h > window.innerHeight - 8 ? r.top - h - 4 : r.bottom + 4}px`);
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent): void => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    const esc = (e: KeyboardEvent): void => { if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); setOpen(false); } };
    document.addEventListener("pointerdown", away, true);
    document.addEventListener("keydown", esc, true);
    return () => { document.removeEventListener("pointerdown", away, true); document.removeEventListener("keydown", esc, true); };
  }, [open]);
  return (
    <>
      <button ref={ref} type="button" className="lk-line lk-tap" aria-describedby={open ? id : undefined} data-testid="tip" onPointerDown={() => { was.current = open; }} onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
        onClick={(e) => { e.stopPropagation(); setOpen(!was.current); was.current = !was.current; }}>{children}</button>
      {open && ref.current ? createPortal(<div ref={box} id={id} role="tooltip" className="lk-menu lk-base"><p>{text}</p></div>, (ref.current.closest("dialog, main, nav, header, aside") as HTMLElement | null) ?? document.body) : null}
    </>
  );
}

/* ---------- menu ---------- */
export type MenuItem = { label: string; icon?: IconId; hint?: string; checked?: boolean; harm?: boolean; href?: string; disabled?: boolean; onSelect?: () => void } | { group: string } | "line";
const isItem = (i: MenuItem): i is Extract<MenuItem, { label: string }> => typeof i === "object" && "label" in i;
function Menu({ anchor, items, onClose, align = "start", search, matchWidth, label, sheet }: { sheet?: string; anchor: HTMLElement; items: MenuItem[]; onClose: (back: boolean) => void; align?: "start" | "end"; search?: boolean; matchWidth?: boolean; label?: string }) {
  const box = useRef<HTMLDivElement>(null), typed = useRef({ s: "", t: 0 });
  const [q, setQ] = useState(""), mid = useId();
  const withSearch = search ?? items.filter(isItem).length > 12;
  const shown = q ? items.filter((i) => isItem(i) && i.label.toLowerCase().includes(q.toLowerCase())) : items;
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const r = anchor.getBoundingClientRect();
    if (matchWidth) el.style.setProperty("min-width", `${r.width}px`);
    const w = el.offsetWidth, h = el.offsetHeight;
    const x = Math.max(8, Math.min(align === "end" ? r.right - w : r.left, window.innerWidth - w - 8));
    const y = r.bottom + 4 + h > window.innerHeight - 8 && r.top - h - 4 > 8 ? r.top - h - 4 : r.bottom + 4;
    el.style.setProperty("--x", `${x}px`);
    el.style.setProperty("--y", `${y}px`);
  }, [anchor, align, matchWidth, shown.length]);
  const focusables = (): HTMLElement[] => Array.from(box.current?.querySelectorAll<HTMLElement>("[role^=menuitem]:not([aria-disabled=true])") ?? []);
  useEffect(() => {
    // a picker opens on its choice; a menu that also goes somewhere (the phone's More) opens on its first line
    const all = focusables(), picker = all.every((e) => e.getAttribute("role") === "menuitemradio");
    (box.current?.querySelector<HTMLElement>("input") ?? (picker ? all.find((e) => e.getAttribute("aria-checked") === "true") : undefined) ?? all[0])?.focus();
    const away = (e: PointerEvent): void => { if (!box.current?.contains(e.target as Node) && !anchor.contains(e.target as Node)) onClose(false); };
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const key = (e: React.KeyboardEvent): void => {
    const list = focusables(), at = list.indexOf(document.activeElement as HTMLElement);
    const go = (i: number): void => { e.preventDefault(); list[(i + list.length) % list.length]?.focus(); };
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onClose(true); }
    else if (e.key === "Tab") { if (matchMedia(MEDIA.phone).matches) go(at + (e.shiftKey ? -1 : 1)); else onClose(true); } // back on the trigger first, so the browser's own Tab moves on from there
    else if (e.key === "ArrowDown") go(at + 1);
    else if (e.key === "ArrowUp") go(at < 0 ? -1 : at - 1);
    else if (e.key === "Home") go(0);
    else if (e.key === "End") go(-1);
    else if (e.key.length === 1 && !withSearch && !e.metaKey && !e.ctrlKey) {
      const now = Date.now(), t = typed.current;
      t.s = now - t.t > 600 ? e.key.toLowerCase() : t.s + e.key.toLowerCase(); t.t = now;
      const hit = list.find((n) => (n.textContent ?? "").trim().toLowerCase().startsWith(t.s));
      if (hit) { e.preventDefault(); hit.focus(); }
    }
  };
  // the words over a group describe each of its choices: a menu's own children are only its items
  let head: string | undefined;
  const node = (
    <div ref={box} className={cx("lk-menu lk-sheet lk-base", sheet)} onKeyDown={key} data-testid="menu">
      {withSearch ? <input className="lk-in" type="search" placeholder="Search" aria-label="Search the list" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => { if (e.key === "ArrowDown") { e.preventDefault(); focusables()[0]?.focus(); } }} /> : null}
      <div role="menu" aria-label={label}>
      {shown.map((it, i) => {
        if (it === "line") { head = undefined; return <hr key={i} />; }
        if (!isItem(it)) { head = `${mid}g${i}`; return <p key={i} id={head} role="presentation" className="lk-group">{it.group}</p>; }
        const body = <>{it.icon ? <Icon id={it.icon} /> : null}<span className="lk-cut lk-grow">{it.label}</span>{it.hint ? <span className="lk-hint">{it.hint}</span> : null}{it.checked ? <Icon id="check" className="lk-tick" tone="ac" /> : null}</>;
        const radio = it.checked !== undefined, role = radio ? "menuitemradio" : "menuitem", done = (): void => { it.onSelect?.(); onClose(true); };
        return it.href && !it.disabled
          ? <a key={i} role={role} aria-describedby={head} aria-checked={radio ? !!it.checked : undefined} tabIndex={-1} href={it.href} className={it.harm ? "lk-harm" : undefined} onClick={done}>{body}</a>
          : <button key={i} type="button" role={role} aria-describedby={head} aria-checked={radio ? !!it.checked : undefined} aria-disabled={it.disabled || undefined} tabIndex={-1} className={it.harm ? "lk-harm" : undefined} onClick={() => { if (!it.disabled) done(); }}>{body}</button>;
      })}
      </div>
      {withSearch ? <p className="lk-f3 lk-sm" role="status">{shown.length === 0 ? "Nothing matches." : ""}</p> : null}
    </div>
  );
  return createPortal(node, (anchor.closest("dialog, main, nav, header, aside") as HTMLElement | null) ?? document.body);
}
export function MenuButton({ label, icon, items, kind = "plain", small, align = "start", ariaLabel, bare, children, search, sheet, chevron = !!label && !icon }: { sheet?: string; label?: string; icon?: IconId; items: MenuItem[]; kind?: ButtonKind; small?: boolean; align?: "start" | "end"; ariaLabel?: string; bare?: string; children?: ReactNode; search?: boolean; chevron?: boolean }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLButtonElement>(null);
  const close = (back: boolean): void => { setOpen(false); if (back) ref.current?.focus(); };
  const narrow = useMedia(MEDIA.narrow);
  useBackClose(open && narrow, () => close(true));
  const iconOnly = !label && !children;
  const cls = bare ?? cx(kindClass(kind, false, small, false, iconOnly));
  return (
    <>
      <button ref={ref} type="button" className={cls} aria-haspopup="menu" aria-expanded={open} aria-label={ariaLabel ?? (iconOnly ? "More" : undefined)} title={iconOnly ? ariaLabel ?? "More" : undefined} data-testid="menu-button" onClick={() => setOpen(!open)}>
        {icon ? <Icon id={icon} /> : iconOnly ? <Icon id="more" /> : null}{label}{children}{chevron ? <Icon id="down" /> : null}
      </button>
      {open && ref.current ? <Menu anchor={ref.current} items={items} onClose={close} align={align} search={search} label={ariaLabel ?? label} sheet={sheet} /> : null}
    </>
  );
}
export function Select({ label, value, options, onChange, disabled, placeholder = "Choose", id }: { label?: string; value: string | null; options: { value: string; label: string }[]; onChange: (v: string) => void; disabled?: boolean; placeholder?: string; id?: string }) {
  const [open, setOpen] = useState(false), ref = useRef<HTMLButtonElement>(null);
  const cur = options.find((o) => o.value === value), said = useId();
  const close = (back: boolean): void => { setOpen(false); if (back) ref.current?.focus(); };
  const narrow = useMedia(MEDIA.narrow);
  useBackClose(open && narrow, () => close(true));
  return (
    <>
      <button ref={ref} id={id} type="button" className="lk-pick" disabled={disabled} aria-haspopup="menu" aria-expanded={open} aria-label={label} aria-describedby={said} data-testid="select" onClick={() => setOpen(!open)}>
        <span id={said} className={cx("lk-cut", !cur && "lk-f3")}>{cur?.label ?? placeholder}</span><Icon id="down" tone="f3" />
      </button>
      {open && ref.current ? <Menu anchor={ref.current} matchWidth label={label} onClose={close} items={options.map((o) => ({ label: o.label, checked: o.value === value, onSelect: () => onChange(o.value) }))} /> : null}
    </>
  );
}

/* ---------- fields ---------- */
type FieldProps = { id: string; "aria-describedby"?: string; "aria-invalid"?: boolean };
export function Field({ label, help, error, width, children }: { label: string; help?: string; error?: string; width?: "s" | "m"; children: (p: FieldProps) => ReactNode }) {
  const id = useId(), hid = `${id}-h`, eid = `${id}-e`;
  const d = [help ? hid : "", error ? eid : ""].filter(Boolean).join(" ") || undefined;
  return (
    <div className={cx("lk-field", width === "s" && "lk-w1", width === "m" && "lk-w2")} data-testid="field">
      <label className="lk-label" htmlFor={id}>{label}</label>
      {children({ id, "aria-describedby": d, "aria-invalid": error ? true : undefined })}
      {help ? <span className="lk-help" id={hid}>{help}</span> : null}
      {error ? <span className="lk-error" id={eid} role="alert">{error}</span> : null}
    </div>
  );
}
export type FieldKind = "text" | "email" | "url" | "search" | "code" | "number" | "name" | "secret";
type KindProps = Pick<InputHTMLAttributes<HTMLInputElement>, "type" | "inputMode" | "autoCapitalize" | "autoCorrect" | "spellCheck" | "enterKeyHint">;
/** What each kind of field asks of a phone keyboard. */
const PLAIN: KindProps = { autoCapitalize: "none", autoCorrect: "off", spellCheck: false };
const KINDS: Record<FieldKind, KindProps> = {
  text: { type: "text", enterKeyHint: "done" },
  email: { ...PLAIN, type: "email", inputMode: "email", enterKeyHint: "next" },
  url: { ...PLAIN, type: "url", inputMode: "url", enterKeyHint: "go" },
  search: { type: "search", inputMode: "search", autoCapitalize: "none", enterKeyHint: "search" },
  code: { ...PLAIN, type: "text", enterKeyHint: "done" },
  number: { type: "text", inputMode: "decimal", enterKeyHint: "done" },
  name: { type: "text", autoCapitalize: "words", autoCorrect: "off", spellCheck: false, enterKeyHint: "next" },
  secret: { ...PLAIN, type: "password", enterKeyHint: "done" },
};
type FieldPass = { label: string; help?: string; error?: string; width?: "s" | "m" };
export function TextField({ label, help, error, width, kind, ...input }: FieldPass & { kind?: FieldKind } & Omit<InputHTMLAttributes<HTMLInputElement>, "width" | "className">) {
  return <Field label={label} help={help} error={error} width={width}>{(p) => <input className="lk-in" {...p} {...(kind ? KINDS[kind] : {})} {...input} />}</Field>;
}
export function TextArea({ label, help, error, width, kind, ...input }: FieldPass & { kind?: FieldKind } & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "className">) {
  const { type: _type, ...keys } = kind ? KINDS[kind] : {} as KindProps;
  return <Field label={label} help={help} error={error} width={width}>{(p) => <textarea className="lk-in" rows={3} {...p} {...keys} {...input} />}</Field>;
}
export const focusFirstInvalid = (root: HTMLElement | null): boolean => { const el = root?.querySelector<HTMLElement>("[aria-invalid=true]"); el?.focus(); return !!el; };
export function Checkbox({ label, checked, indeterminate, onChange, disabled }: { label: string; checked: boolean; indeterminate?: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = !!indeterminate; }, [indeterminate]);
  return <label className="lk-check lk-tap"><input ref={ref} type="checkbox" className="lk-box" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />{label}</label>;
}
export function Radio({ label, checked, onChange, name, disabled }: { label: string; checked: boolean; onChange: () => void; name: string; disabled?: boolean }) {
  return <label className="lk-check lk-tap"><input type="radio" className="lk-box" name={name} checked={checked} disabled={disabled} onChange={onChange} />{label}</label>;
}
export function Switch({ label, checked, onChange, disabled }: { label: string; checked: boolean; onChange: (v: boolean) => void; disabled?: boolean }) {
  return <button type="button" role="switch" className="lk-switch" aria-checked={checked} aria-label={label} disabled={disabled} data-testid="switch" onClick={() => onChange(!checked)} />;
}
export function Segmented({ label, value, options, onChange }: { label: string; value: string; options: { value: string; label: string }[]; onChange: (v: string) => void }) {
  return <div className="lk-seg" role="group" aria-label={label}>{options.map((o) => <button key={o.value} type="button" aria-pressed={o.value === value} onClick={() => onChange(o.value)}>{o.label}</button>)}</div>;
}

/* ---------- reorder ---------- */
export function useMedia(query: string): boolean {
  const [on, setOn] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const m = matchMedia(query), f = (): void => setOn(m.matches);
    f(); m.addEventListener("change", f);
    return () => m.removeEventListener("change", f);
  }, [query]);
  return on;
}
export function ReorderList({ label, items, onChange }: { label: string; items: { id: string; label: string; act?: ReactNode }[]; onChange: (ids: string[]) => void }) {
  const [lifted, setLifted] = useState<string | null>(null), [drag, setDrag] = useState<string | null>(null), [say, setSay] = useState(""), was = useRef<string[]>([]), grips = useRef<Record<string, HTMLButtonElement | null>>({});
  const ids = items.map((i) => i.id);
  const move = (id: string, to: number): void => {
    const at = ids.indexOf(id), next = ids.filter((x) => x !== id);
    if (to < 0 || to >= ids.length || at === to) return;
    next.splice(to, 0, id);
    onChange(next);
    setSay(`${items.find((i) => i.id === id)?.label ?? ""}, position ${to + 1} of ${ids.length}`);
    requestAnimationFrame(() => grips.current[id]?.focus());
  };
  const key = (e: React.KeyboardEvent, id: string): void => {
    if (e.key === " " || e.key === "Enter") { e.preventDefault(); if (lifted === id) { setLifted(null); setSay("Dropped"); } else { setLifted(id); was.current = ids; setSay("Lifted. Use the arrow keys to move it, Space to drop it."); } }
    else if (lifted === id && (e.key === "ArrowUp" || e.key === "ArrowDown")) { e.preventDefault(); move(id, ids.indexOf(id) + (e.key === "ArrowUp" ? -1 : 1)); }
    else if (lifted === id && e.key === "Escape") { e.preventDefault(); e.stopPropagation(); onChange(was.current); setLifted(null); setSay("Put back"); }
  };
  return (
    <div data-testid="reorder">
      <ul className="lk-reorder" aria-label={label}>
        {items.map((it) => (
          <li key={it.id} className={lifted === it.id || drag === it.id ? "is-lifted" : undefined} draggable onDragStart={() => setDrag(it.id)} onDragEnd={() => setDrag(null)} onDragOver={(e) => { e.preventDefault(); if (drag && drag !== it.id) move(drag, ids.indexOf(it.id)); }}>
            <button ref={(el) => { grips.current[it.id] = el; }} type="button" className="lk-btn lk-plain lk-icon lk-small" aria-label={`Move ${it.label}`} aria-pressed={lifted === it.id} onKeyDown={(e) => key(e, it.id)} onBlur={() => lifted === it.id && setLifted(null)}><Icon id="grip" /></button>
            <span className="lk-cut lk-grow">{it.label}</span>{it.act}
          </li>))}
      </ul>
      <span className="lk-sr" role="status" aria-live="assertive">{say}</span>
    </div>
  );
}

/* ---------- tabs ---------- */
export interface TabItem { id: string; label: string; href: string; count?: number; hide?: boolean }
export function Tabs({ label, tabs, current, inPage }: { label: string; tabs: TabItem[]; current: string; inPage?: boolean }) {
  const box = useRef<HTMLElement>(null);
  useEffect(() => {
    const nav = box.current, a = nav?.querySelector<HTMLElement>("[aria-current=page]");
    if (!nav || !a) return;
    const n = nav.getBoundingClientRect(), r = a.getBoundingClientRect();
    if (r.left < n.left) nav.scrollLeft -= n.left - r.left;
    else if (r.right > n.right) nav.scrollLeft += r.right - n.right;
  }, [current]);
  return (
    <nav ref={box} className={cx("lk-tabs", inPage && "lk-in-page")} aria-label={label} data-testid="tabs">
      {tabs.filter((t) => !t.hide).map((t) => <a key={t.id} href={t.href} aria-current={t.id === current ? "page" : undefined}>{t.label}{t.count !== undefined ? <Count n={t.count} /> : null}</a>)}
    </nav>
  );
}

/* ---------- dialog and side panel ---------- */
export function Dialog({ title, onClose, held = false, slim, full, foot, children }: { title: string; onClose: () => void; /** what is open is in the address (setQuery) */ held?: boolean; slim?: boolean; full?: boolean; foot?: ReactNode; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null), id = useId();
  const narrow = useMedia(MEDIA.narrow);
  const shut = useSheetClose(narrow, held, onClose);
  useLayoutEffect(() => {
    const d = ref.current, opener = document.activeElement as HTMLElement | null;
    if (d && !d.open) d.showModal();
    return () => { if (d?.open) d.close(); opener?.focus?.(); };
  }, []);
  return (
    <dialog ref={ref} className={cx("lk-dialog lk-sheet lk-base", slim && "lk-slim", full && "lk-full")} aria-labelledby={id} data-testid="dialog" onCancel={(e) => { e.preventDefault(); shut(); }}>
      <div className="lk-dhead"><h2 id={id}>{title}</h2><IconButton label="Close" icon="x" onClick={shut} /></div>
      <div className="lk-dbody">{children}</div>
      {foot ? <footer>{foot}</footer> : null}
    </dialog>
  );
}
export function ConfirmDialog({ title, say, verb, onConfirm, onClose, typeName, busy, children }: { title: string; say: string; verb: string; onConfirm: () => void; onClose: () => void; typeName?: string; busy?: boolean; children?: ReactNode }) {
  const [typed, setTyped] = useState("");
  const locked = !!typeName && typed !== typeName;
  return (
    <Dialog title={title} slim onClose={onClose} foot={<><Button onClick={onClose}>Cancel</Button><Button kind="harm" full busy={busy} disabled={locked} reason={locked ? `Type ${typeName} to go on` : undefined} onClick={onConfirm}>{verb}</Button></>}>
      <p>{say}</p>
      {children}
      {typeName ? <TextField autoFocus kind="code" label={`Type ${typeName} to confirm`} value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" /> : null}
    </Dialog>
  );
}
/** Where the frame wants a side panel: beside the view, not inside it. Null outside the frame (the parts page), where the panel stands where it is drawn. */
const PanelPlace = createContext<HTMLElement | null>(null);
export function SidePanel({ title, onClose, held = false, full, foot, children, label = "The open row" }: { title: ReactNode; onClose: () => void; /** the open row is in the address (setQuery) */ held?: boolean; full?: string; foot?: ReactNode; children: ReactNode; label?: string }) {
  const ref = useRef<HTMLElement>(null), place = useContext(PanelPlace), id = useId();
  const narrow = useMedia(MEDIA.narrow), phone = useMedia(MEDIA.phone);
  const shut = useSheetClose(narrow, held, onClose);
  // on a phone the panel covers the page, so the focus stays in it
  const keep = (e: React.KeyboardEvent): void => {
    if (!phone || e.key !== "Tab") return;
    const all = Array.from(ref.current?.querySelectorAll<HTMLElement>("a[href],button:not([disabled]),input:not([disabled]),textarea,select,summary,[tabindex='0']") ?? []).filter((n) => n.offsetParent !== null);
    const first = all[0], last = all[all.length - 1], at = document.activeElement;
    if (e.shiftKey && (at === first || at === ref.current)) { e.preventDefault(); last?.focus(); }
    else if (!e.shiftKey && at === last) { e.preventDefault(); first?.focus(); }
  };
  useEffect(() => {
    const was = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const esc = (e: KeyboardEvent): void => { if (e.key === "Escape" && !e.defaultPrevented && !document.querySelector("dialog[open], .lk-menu")) shut(); };
    document.addEventListener("keydown", esc);
    return () => { document.removeEventListener("keydown", esc); if (was?.isConnected) was.focus?.(); else document.querySelector<HTMLElement>("main.main")?.focus(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const node = (
    <aside ref={ref} className="lk-panel lk-sheet" aria-label={label} aria-labelledby={phone ? id : undefined} onKeyDown={keep} tabIndex={-1} data-testid="side-panel">
      <header><span className="lk-phoneonly"><IconButton label="Back" icon="back" onClick={shut} /></span><h2 id={id} className="lk-cut lk-grow">{title}</h2>
        {full ? <IconButton label="Open full page" icon="ext" href={full} /> : null}<span className="lk-phonehide"><IconButton label="Close" icon="x" onClick={shut} /></span></header>
      <div className="lk-pbody" tabIndex={0}>{children}</div>
      {foot ? <footer>{foot}</footer> : null}
    </aside>
  );
  return place ? createPortal(node, place) : node;
}

/* ---------- toast ---------- */
interface ToastItem { id: number; text: string; undo?: () => void; error?: boolean }
let list: ToastItem[] = [], seq = 0;
const subs = new Set<() => void>();
const emit = (): void => subs.forEach((f) => f());
export function dismissToast(id: number): void { list = list.filter((t) => t.id !== id); emit(); }
export function toast(t: Omit<ToastItem, "id">): void {
  const id = ++seq;
  list = [...list, { ...t, id }].slice(-3);
  emit();
  if (!t.error && !t.undo) setTimeout(() => dismissToast(id), 6000);
}
export function ToastHost({ children }: { children?: ReactNode }) {
  const items = useSyncExternalStore((f) => { subs.add(f); return () => { subs.delete(f); }; }, () => list, () => list);
  return (
    <div className="lk-toasts" role="status" aria-live="polite" data-testid="toasts">
      {children}
      {items.map((t) => (
        <div key={t.id} className="lk-toast lk-base" data-testid="toast"><span>{t.text}</span>
          {t.undo ? <Button kind="plain" small onClick={() => { t.undo?.(); dismissToast(t.id); }}>Undo</Button> : null}<IconButton label="Close" icon="x" small onClick={() => dismissToast(t.id)} /></div>
      ))}
    </div>
  );
}

/* ---------- the frame ---------- */
export interface NavEntry { id: string; label: string; icon: IconId; href: string; count?: number | null }
const Waits = ({ e }: { e: NavEntry }) => (e.count || e.count === null ? <Count n={e.count} say="need you" /> : null);
/** The class names nav, w and n (and main, skip, gsearch and app below) are second names: the legs in tests/min find the frame by them. No rule but .skip is written for them. */
export function SideBar({ quietNew = false, entries, current, onNew, recent = [], onStop, stopped, more, org, note, person, onFold }: {
  entries: readonly NavEntry[]; current: string; /** absent: this viewer cannot put work in, and the button is not drawn */ onNew?: () => void; /** the page holds the one filled button itself, so New work is an outline */ quietNew?: boolean;
  /** the last pieces of work */ recent?: readonly { id: string; title: string; href: string }[];
  /** asks to stop everything; absent: nothing is drawn */ onStop?: () => void; /** a stop is in force */ stopped?: boolean; more: MenuItem[];
  /** its name is on hover; menu: only for a person with more than one organisation */ org?: { name: string; menu?: MenuItem[] };
  /** one quiet line above the person: a newer release is out */ note?: { text: string; href: string };
  person?: { name: string; role: string; menu: MenuItem[] }; onFold?: () => void;
}) {
  const rows = recent.filter((r) => r.href);
  return (
    <aside className="lk-side" aria-label="Navigation" data-testid="side-bar">
      <div className="lk-brand"><Logo />
        <b className="lk-word lk-wordmark" title={org?.name}>Loki</b>
        {org?.menu ? <MenuButton bare="lk-org lk-word" items={org.menu} ariaLabel="Organisation" chevron><span className="lk-cut">{org.name}</span></MenuButton> : null}
        <span className="lk-grow lk-word" />{onFold ? <span className="lk-word"><IconButton label="Fold the side bar" icon="fold" small onClick={onFold} /></span> : null}</div>
      {onNew ? <button type="button" className={cx("lk-new", quietNew && "is-quiet")} title="New work" aria-label="New work" onClick={onNew}><Icon id="plus" /><span className="lk-word">New work</span></button> : null}
      <nav className="lk-nav nav" aria-label="Pages">
        {entries.map((e) => <a key={e.id} href={e.href} title={e.label} aria-current={current === e.id ? "page" : undefined}><Icon id={e.icon} /><span className="lk-grow lk-word w">{e.label}</span><Waits e={e} /></a>)}
        {rows.length ? (
          <div className="lk-recent">
            <p className="lk-group">Recent</p>
            {rows.map((r) => <a key={r.id} className="lk-sub" href={r.href} title={r.title || "Work with no title"}><span className="lk-cut">{r.title || "Work with no title"}</span></a>)}
          </div>
        ) : null}
      </nav>
      <div className="lk-foot">
        {note ? <a className="lk-update lk-word" href={note.href}>{note.text}</a> : null}
        {!onStop ? null : stopped
          ? <a className="lk-stop is-on" href={href.settings("runners")} title="Everything is stopped"><Icon id="stop" /><span className="lk-word">Everything is stopped</span></a>
          : <button type="button" className="lk-stop" title="Stop everything" aria-label="Stop everything" onClick={onStop}><Icon id="stop" /><span className="lk-word">Stop everything</span></button>}
        <MenuButton bare={cx("lk-who", current === "more" && "is-current")} items={more} ariaLabel="More"><Icon id="more" /><span className="lk-grow lk-word">More</span></MenuButton>
        {person ? <MenuButton bare="lk-who" items={person.menu} ariaLabel={`Your menu, ${person.name}`}><span className="lk-face lk-big" aria-hidden="true">{person.name.slice(0, 1).toUpperCase()}</span><span className="lk-grow lk-cut lk-word">{person.name}</span><span className="lk-xs lk-f3 lk-word">{person.role}</span></MenuButton> : null}
      </div>
    </aside>
  );
}
export function TopBar({ crumbs, titled = false, onSearch, hint = "/", unfold, banner = true }: { banner?: boolean; crumbs: readonly { label: string; href?: string }[]; /** the page draws its own heading: the last crumb is not said twice */ titled?: boolean; onSearch?: () => void; hint?: string; unfold?: () => void }) {
  const last = crumbs.length - 1, up = crumbs[last - 1];
  const Bar = banner ? "header" : "section";
  return (
    <Bar aria-label={banner ? undefined : "Page context"} className="lk-top" data-testid="top-bar">
      {unfold ? <IconButton label="Open the side bar" icon="fold" small onClick={unfold} /> : null}
      {last <= 0 ? (titled ? <span className="lk-line lk-phoneonly"><Logo /><b>Autonomi</b></span> : <h1 className="lk-toptitle lk-cut">{crumbs[0]?.label}</h1>) : (
        <nav className="lk-crumb" aria-label="Where you are">
          {up?.href ? <a className="lk-phoneonly lk-line" href={up.href} aria-label={`Back to ${up.label}`}><Icon id="back" />{titled ? <span className="lk-cut">{up.label}</span> : null}</a> : null}
          {crumbs.map((c, i) => (i === last ? (titled ? null : <h1 key={i} className="lk-cut" title={c.label}>{c.label}</h1>) : <span key={i} className="lk-phonehide lk-line">{c.href ? <a href={c.href} title={c.label}>{c.label}</a> : c.label}{titled && i === last - 1 ? null : <span aria-hidden="true">/</span>}</span>))}
        </nav>)}
      <span className="lk-grow" />
      {onSearch ? <button type="button" className="lk-find gsearch" onClick={onSearch} aria-label="Search or do anything" aria-keyshortcuts="/ Shift+K Control+K Meta+K" data-testid="search-field"><Icon id="search" /><span className="lk-grow lk-phonehide">Search</span><kbd className="lk-kbd">{hint}</kbd></button> : null}
    </Bar>
  );
}
/** The phone bar: two places, New work, and More, a sheet with the rest. */
export function PhoneBar({ entries, current, onNew, more }: { entries: readonly NavEntry[]; current: string; onNew?: () => void; more: { current: boolean; groups: { heading?: string; items: MenuItem[] }[] } }) {
  const items = more.groups.flatMap((g, i): MenuItem[] => (g.heading ? [{ group: g.heading }, ...g.items] : i ? ["line", ...g.items] : g.items));
  return (
    <nav className="lk-phone" aria-label="Main" data-testid="phone-bar">
      {entries.map((e) => <a key={e.id} className="lk-place" href={e.href} aria-current={current === e.id ? "page" : undefined}><Icon id={e.icon} /><span>{e.label}</span><Waits e={e} /></a>)}
      {onNew ? <button type="button" className="lk-place lk-new" onClick={onNew}><Icon id="plus" /><span>New</span></button> : null}
      <MenuButton bare={cx("lk-place", more.current && "is-current")} sheet="lk-more" search={false} items={items} ariaLabel="More"><Icon id="more" /><span>More</span></MenuButton>
    </nav>
  );
}
/** A quiet pill with its words; a switch when `on` is given. */
export function Chip({ label, on, expanded, onClick, icon }: { label: string; on?: boolean; expanded?: boolean; onClick?: () => void; icon?: IconId }) {
  return <button type="button" className="lk-chip" aria-pressed={on} aria-expanded={expanded} onClick={onClick}>{icon ? <Icon id={icon} /> : null}{label}</button>;
}
/** What each line of a repository's About is given. */
export interface AboutLineProps { repo: string; folder: boolean; open: boolean; onToggle: () => void }
/** One line: its name and state, and the whole part under it when open. With no state and no quiet sentence there is nothing to say, so a closed one is not drawn; one an address opened is. */
export function FoldLine({ label, state, quiet, open, onToggle, children }: { label: string; state?: string | null; quiet?: ReactNode; open: boolean; onToggle: () => void; children?: ReactNode }) {
  if (!state && !quiet && !open) return null;
  return (
    <>
      <button type="button" className="lk-foldline" aria-expanded={open} onClick={onToggle}><Icon id={open ? "down" : "right"} /><span className="lk-name">{label}</span>{state ? <span className="lk-grow lk-cut lk-f3">{state}</span> : null}</button>
      {quiet ? <p className="lk-quiet">{quiet}</p> : null}
      {open ? <div className="lk-foldline-body">{children}</div> : null}
    </>
  );
}
/** open: a page about one thing is on screen beside its list (an unmoved page shows it alone on a phone). */
export function Frame({ folded, open, side, top, phone, children }: { folded?: boolean; open?: boolean; side: ReactNode; top: ReactNode; phone?: ReactNode; children: ReactNode }) {
  const narrow = useMedia(MEDIA.narrow), touch = useTouch(), main = useRef<HTMLElement>(null), [place, setPlace] = useState<HTMLElement | null>(null);
  useKeyboard();
  return (
    <div className={cx("lk-app lk-base app", (folded || narrow) && "is-folded", open && "open")} data-touch={touch || undefined}>
      <button type="button" className="skip" onClick={() => main.current?.focus()}>Skip to the page</button>
      {side}
      <div className="lk-body">{top}<Offline />
        <main className="lk-page main" ref={main} tabIndex={-1}><PanelPlace value={place}><div className="lk-view">{children}</div></PanelPlace><div className="lk-aside" ref={setPlace} /></main>
      </div>
      {phone}
    </div>
  );
}
/** A page about one thing: the title (two lines at most), its state, a line of quiet facts, then at most one main, two quiet and a more menu. Harm acts go in the menu, last. */
export function PageHead({ title, seal, state, facts, actions }: { title: string; /** the page mark of a piece of work */ seal?: ReactNode; state?: WorkState; facts?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="lk-head" data-testid="page-head">
      {seal}
      <div className="lk-grow"><h1>{title}</h1>{state || facts ? <p className="lk-facts">{state ? <span data-testid="state-mark" data-state={state}>{STATE_WORD[state]}</span> : null}{facts}</p> : null}</div>
      {actions ? <div className="lk-acts">{actions}</div> : null}
    </div>
  );
}
