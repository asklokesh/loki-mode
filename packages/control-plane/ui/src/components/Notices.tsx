// Notices on this device: one switch, this person's devices and a test. New file: no screen part holds a person's notice choice.
import { useCallback, useEffect, useState } from "react";
import { deviceEndpoint, disable, enable, getPush, removeSub, supported, testPush, type PushAnswer } from "../lib/push";
import { Button, Checkbox, Switch } from "./Controls";
import { Loading, Note, plainTimes, Unread } from "./Status";
import { ListRow, ListRows } from "./Table";
import { href } from "../lib/router";

const why = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function Notices() {
  const [data, setData] = useState<PushAnswer | null>(null), [err, setErr] = useState<string | null>(null), [said, setSaid] = useState<{ ok: boolean; text: string } | null>(null);
  const [here, setHere] = useState<string | null>(null), [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    setErr(null);
    getPush().then(setData, (e) => setErr(why(e)));
    void deviceEndpoint().then(setHere, () => setHere(null));
  }, []);
  useEffect(load, [load]);
  const change = (p: Promise<PushAnswer>) => {
    setBusy(true);
    void p.then(async (a) => {
      setData(a);
      setSaid({ ok: true, text: a.say });
      setHere(await deviceEndpoint());
    }).catch((e) => setSaid({ ok: false, text: why(e) })).finally(() => setBusy(false));
  };
  if (err) return <Unread what="The notices could not be read." details={err} retry={load} />;
  if (!data) return <Loading what="Reading the notices" />;
  const own = data.subs.find((s) => s.endpoint === here), on = !!own;
  const whyNot = data.why_not ?? (supported() ? null : "This browser takes no notices from the Hub.");
  const dead = !on && (!!whyNot || !data.can.subscribe); // no switch that cannot be pressed: the line says why
  return (
    <section className="lk-sect" aria-label="Notices on this device">
      <h2>Notices on this device</h2>
      <p className="lk-f2">{dead ? whyNot ?? data.say : data.say}</p>
      {data.attention_notice || data.news?.also ? <p><strong>Recent attention notice.</strong> <a className="lk-link" href={href.home()}>Check what needs you</a>.</p> : null}
      {data.news ? <p className="lk-f2"><strong>Work update.</strong> {data.news.body}
        {/^#work\/[^/?#]+$/.test(data.news.open) ? <> <a className="lk-link" href={data.news.open}>Open the work</a>.</> : null}</p> : null}
      {!dead && whyNot && whyNot !== data.say ? <Note tone="bad">{whyNot}</Note> : null}
      {dead ? null : <p className="lk-line"><Switch label="Tell me when Loki needs me" checked={on} disabled={busy} onChange={(v) => change(v ? enable(data.key) : disable(data.subs))} /><span>Tell me when Loki needs me</span></p>}
      {!dead && own ? <Checkbox label="Also tell this device when work I started ends" checked={own.ends === true} disabled={busy} onChange={(v) => change(enable(data.key, v))} /> : null}
      {data.subs.length > 0 ? (
        <ListRows label="Your devices">
          {data.subs.map((s) => (
            <ListRow key={s.id} icon="inbox" title={s.endpoint === here ? `${s.label} (this one)` : s.label}
              facts={s.last_error ?? (s.last_ok_at ? `Last notice ${plainTimes(s.last_ok_at)}` : "No notice sent yet")}
              right={<Button kind="harm" small busy={busy} aria-label={`Remove ${s.label}`} onClick={() => change(removeSub(s.id))}>Remove</Button>} />
          ))}
        </ListRows>
      ) : null}
      {data.subs.length > 0 ? <Button busy={busy} onClick={() => change(testPush())}>Test</Button> : null}
      {said ? <Note tone={said.ok ? "ok" : "bad"}>{said.text}</Note> : null}
    </section>
  );
}
