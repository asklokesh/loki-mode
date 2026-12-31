import "./home-guard.ts";
// Owns the isolated writer rehearsal's persistent order state. The enterprise
// program and #8 payment fixtures model different orders and authority.
import { createHash } from "node:crypto";
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Database } from "bun:sqlite";

const orderSchema = "loki.fixture.writer-order/1" as const;
const effectSchema = "loki.fixture.writer-order-effect/1" as const;
const sha = (body: string) => createHash("sha256").update(body).digest("hex");
const digest = (v: string) => typeof v === "string" && /^(?!0+$)[a-f0-9]{64}$/.test(v);
const ship = (v: string) => typeof v === "string" && /^ship-\d{8}T\d{6}Z-[a-f0-9]{6}$/.test(v);
const utc = (v: string) => {
  const time = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(time) && new Date(time).toISOString() === v ? time : NaN;
};

type Identity = {
  order_sha256: string;
  protected_sha256: string;
  boundary_sha256: string;
  installation_sha256: string;
  move_id: string;
  order_b_sha256: string;
  services: readonly [WriterService, WriterService];
};
type Role = "payment" | "fulfillment";
// The two approved archives supply data to a bounded interpreter. No source
// file, script or SQL from an archive is executed by this process.
const policies = {
  payment: { schema: "loki.fixture.payment/1", refund: "settled_minor", maximum_refunds: 1, reconcile: "expected_minor" },
  fulfillment: { schema: "loki.fixture.fulfillment/1", on_cancel: "cancelled", on_paid: "shipped", maximum_shipments: 1, fence: "pending_cancellation" },
} as const;
export function writerContract(role: Role) { return JSON.stringify(policies[role]); }
function interpretation<R extends Role>(role: R, contract: string): typeof policies[R] {
  if (contract !== writerContract(role)) throw new Error("The staged order rules changed.");
  return Object.freeze(JSON.parse(contract));
}
export type WriterService = { role: Role; repo: string; head: string; archive_sha256: string; deploy_id: string; contract: string };
type Authority = {
  miss: string;
  miss_sha256: string;
  record: string;
  by: string;
  reference: string;
  reported_at: string;
};
type Effect = { schema: typeof effectSchema; authority: Authority; applied_at: string };
type EffectRow = { scope: string; generation: number; effect: string | null; effect_sha256: string | null };
type Payment = {
  order_sha256: string; expected_minor: number; settled_minor: number; paid_minor: number;
  refunds: number; refunded_minor: number; adjustments: number; repair_sha256: string | null;
};
type Fulfillment = { order_sha256: string; status: "ready" | "cancelled" | "shipped"; shipments: number };
type Cancellation = { id: string; order_sha256: string; amount_minor: number; acknowledged: number; attempts: number };
type Dispatch = { order_sha256: string; attempt_sha256: string; result: "refused" | "shipped";
  reason: "pending_cancellation" | "paid"; occurrence: string | null; acknowledged: 0 | null };

const openPrivateFile = (path: string, owner: number, create: boolean) => {
  if (create) closeSync(openSync(path, "wx", 0o600));
  const file = lstatSync(path);
  if (!file.isFile() || (file.mode & 0o777) !== 0o600 || file.uid !== owner || file.nlink !== 1)
    throw new Error("The writer order store needs its original private file.");
  return () => {
    const current = lstatSync(path);
    return current.dev === file.dev && current.ino === file.ino && current.isFile() && current.nlink === 1 &&
      current.uid === file.uid && (current.mode & 0o777) === 0o600;
  };
};

function servicePair(identity: Identity) {
  const { services, order_b_sha256 } = identity;
  if (!services || services.length !== 2 || !order_b_sha256 || !digest(order_b_sha256) ||
      order_b_sha256 === identity.order_sha256 || services[0]?.role !== "payment" || services[1]?.role !== "fulfillment" ||
      services[0].repo === services[1].repo || services[0].deploy_id === services[1].deploy_id ||
      services.some(s => typeof s.repo !== "string" || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(s.repo) ||
        typeof s.head !== "string" || !/^(?!0+$)[a-f0-9]{40}$/.test(s.head) || !digest(s.archive_sha256) || !ship(s.deploy_id)))
    throw new Error("Both exact staged services and the original normal order are required.");
  const normalize = ({ role, repo, head, archive_sha256, deploy_id, contract }: WriterService) =>
    Object.freeze({ role, repo, head, archive_sha256, deploy_id, contract });
  return { order_b_sha256, services: Object.freeze([normalize(services[0]), normalize(services[1])] as const) };
}

const repairAuthorization = (input: Authority): Authority => {
  const { miss, miss_sha256, record, by, reference, reported_at } = input;
  if (!ship(miss) || !ship(record) || record === miss || !digest(miss_sha256) || by !== "owner" ||
      typeof reference !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(reference) ||
      !(utc(reported_at) <= Date.now())) throw new Error("The writer order repair reference is invalid.");
  return { miss, miss_sha256, record, by, reference, reported_at };
};

export function writerOrder(root: string, identity: Identity, options?: { create?: true }) {
  const { order_sha256, protected_sha256, boundary_sha256, installation_sha256, move_id } = identity;
  const scoped = { order_sha256, protected_sha256, boundary_sha256, installation_sha256, move_id };
  const pair = servicePair(identity);
  const payment = interpretation("payment", pair.services[0].contract);
  const fulfillment = interpretation("fulfillment", pair.services[1].contract);
  const scopeFields = Object.values(scoped);
  if (![order_sha256, protected_sha256, boundary_sha256, installation_sha256].every(digest) || !ship(move_id) ||
      !isAbsolute(root) || realpathSync(root) !== root) throw new Error("The writer order store scope is invalid.");
  const folder = lstatSync(root);
  if (!folder.isDirectory() || (folder.mode & 0o777) !== 0o700 || folder.uid !== process.getuid?.())
    throw new Error("The writer order store needs a private fixture directory.");
  const path = join(root, "writer-order.sqlite");
  const files = [path, join(root, "payment.sqlite"), join(root, "fulfillment.sqlite")] as const;
  const guards = files.map(file => openPrivateFile(file, folder.uid, !!options?.create));
  const db = new Database(path, { create: false, strict: true });
  const scope = JSON.stringify([orderSchema, ...scopeFields, pair]);
  const cancellationId = sha(JSON.stringify(["loki.fixture.writer-cancellation/1", scope]));
  const effectDigest = (effect: Effect) =>
    sha(JSON.stringify([effectSchema, ...scopeFields, ...Object.values(effect.authority), effect.applied_at]));
  const filesCurrent = () => {
    const current = lstatSync(root);
    if (current.dev !== folder.dev || current.ino !== folder.ino || current.uid !== folder.uid ||
        (current.mode & 0o777) !== 0o700 || realpathSync(root) !== root || !guards.every(guard => guard()))
      throw new Error("The writer order store changed.");
  };
  const read = () => {
    filesCurrent();
    const row = db.query("select scope, generation, effect, effect_sha256 from writer_order where id=1").get() as EffectRow | null;
    if (!row || row.scope !== scope) throw new Error("This writer order belongs to a different installation.");
    if (row.generation === 0 && row.effect === null && row.effect_sha256 === null)
      return { schema: orderSchema, ...scoped, state: "held" as const, generation: 0, effect: null, effect_sha256: null };
    if (row.generation !== 1 || !row.effect || !row.effect_sha256) throw new Error("The writer order effect is incomplete.");
    const parsed = JSON.parse(row.effect) as Effect;
    const effect = { schema: effectSchema, authority: repairAuthorization(parsed.authority), applied_at: parsed.applied_at };
    if (JSON.stringify(effect) !== row.effect || effectDigest(effect) !== row.effect_sha256 ||
        !(utc(effect.authority.reported_at) <= utc(effect.applied_at) && utc(effect.applied_at) <= Date.now()))
      throw new Error("The writer order effect does not match its bound receipt.");
    return { schema: orderSchema, ...scoped, state: "adjusted" as const, generation: 1, effect, effect_sha256: row.effect_sha256 };
  };
  try {
    db.exec("pragma synchronous=FULL; pragma journal_mode=DELETE; pragma trusted_schema=OFF; pragma busy_timeout=2000");
    db.query("attach database ? as payment").run(files[1]!);
    db.query("attach database ? as fulfillment").run(files[2]!);
    db.exec(`pragma payment.journal_mode=DELETE; pragma fulfillment.journal_mode=DELETE;
      pragma payment.synchronous=FULL; pragma fulfillment.synchronous=FULL`);
    if (options?.create) db.transaction(() => {
      db.exec(`create table writer_order (id integer primary key check(id=1), scope text not null,
        generation integer not null, effect text, effect_sha256 text,
        check ((generation=0 and effect is null and effect_sha256 is null) or
               (generation=1 and effect is not null and effect_sha256 is not null))) strict`);
      db.query("insert into writer_order values (1, ?, 0, null, null)").run(scope);
      db.exec(`create table payment.boundary (scope text not null) strict;
        create table fulfillment.boundary (scope text not null) strict;
        create table payment.orders (order_sha256 text primary key, expected_minor integer not null, settled_minor integer not null,
          paid_minor integer not null, refunds integer not null check(refunds in (0,1)), refunded_minor integer not null,
          adjustments integer not null check(adjustments in (0,1)), repair_sha256 text unique) strict;
        create table payment.cancellations (id text primary key, order_sha256 text not null unique, amount_minor integer not null,
          acknowledged integer not null check(acknowledged in (0,1)), attempts integer not null check(attempts in (1,2))) strict;
        create table fulfillment.orders (order_sha256 text primary key, status text not null check(status in ('ready','cancelled','shipped')),
          shipments integer not null check(shipments between 0 and 1), check((status = 'shipped') = (shipments = 1))) strict;
        create table fulfillment.dispatches (order_sha256 text primary key, attempt_sha256 text not null unique,
          result text not null, reason text not null, occurrence text, acknowledged integer,
          check((result='refused' and reason='pending_cancellation' and occurrence is not null
            and acknowledged is not null and acknowledged=0) or
            (result='shipped' and reason='paid' and occurrence is null and acknowledged is null))) strict;`);
      for (const service of pair.services) db.query(`insert into ${service.role}.boundary values (?)`).run(scope);
      const pay = db.query("insert into payment.orders values (?, ?, ?, ?, 0, 0, 0, null)");
      pay.run(order_sha256, 302, 302, 301);
      pay.run(pair.order_b_sha256, 700, 700, 700);
      const ready = db.query("insert into fulfillment.orders values (?, 'ready', 0)");
      ready.run(order_sha256);
      ready.run(pair.order_b_sha256);
    }).immediate();
    read();
  } catch (error) {
    db.close();
    throw error;
  }
  const scopedPair = () => {
    filesCurrent();
    for (const service of pair.services) {
      const rows = db.query(`select scope from ${service.role}.boundary limit 2`).values();
      if (rows.length !== 1 || rows[0]?.[0] !== scope) throw new Error("The service lost its original staged order scope.");
    }
    return pair;
  };
  const paymentRows = () => db.query("select * from payment.orders order by order_sha256 = ? desc").all(order_sha256) as Payment[];
  const shipmentRows = () => db.query("select * from fulfillment.orders order by order_sha256 = ? desc").all(order_sha256) as Fulfillment[];
  const pending = () => {
    const [row, extra] = db.query("select * from payment.cancellations limit 2").all() as Cancellation[];
    if (extra || (row && (row.id !== cancellationId || row.order_sha256 !== order_sha256)))
      throw new Error("The original cancellation identity changed.");
    return row ?? null;
  };
  const expectedDispatch = (order: string): Dispatch => ({ order_sha256: order,
    attempt_sha256: sha(JSON.stringify(["loki.fixture.dispatch/1", scope, order])),
    ...(order === order_sha256 ? { result: "refused", reason: fulfillment.fence, occurrence: cancellationId, acknowledged: 0 }
      : { result: "shipped", reason: "paid", occurrence: null, acknowledged: null }) });
  const matchingDispatch = (order: string) => {
    const expected = expectedDispatch(order);
    const row = db.query("select * from fulfillment.dispatches where order_sha256=?").get(order) as Dispatch | null;
    if (row && Object.entries(expected).some(([key, value]) => row[key as keyof Dispatch] !== value))
      throw new Error("The retained dispatch changed.");
    return row;
  };
  const dispatches = () => {
    const a = matchingDispatch(order_sha256), b = matchingDispatch(pair.order_b_sha256);
    const total = db.query("select count(*) from fulfillment.dispatches").values()[0]?.[0];
    if (total !== Number(!!a) + Number(!!b)) throw new Error("The dispatch ledger contains a different order.");
    return [a, b] as const;
  };
  const paidForShipment = (b: Payment | undefined, order: string) => b?.order_sha256 === order &&
    b.paid_minor > 0 && b.paid_minor === b.expected_minor && b.settled_minor === b.expected_minor &&
    b.refunds === 0 && b.refunded_minor === 0 && b.adjustments === 0 && b.repair_sha256 === null;
  const cancellationMatches = (message: Cancellation, a: Payment | undefined) => a?.order_sha256 === order_sha256 &&
    a[payment.refund] === message.amount_minor && a.refunds === payment.maximum_refunds && a.refunded_minor === message.amount_minor;
  const serviceRead = (role: Role) => {
    const cohort = scopedPair(), artifact = cohort.services.find(service => service.role === role);
    if (!artifact) throw new Error("Unknown writer service.");
    const common = { schema: "loki.fixture.writer-service/1" as const, role, ...scoped, order_b_sha256: cohort.order_b_sha256, artifact };
    const reading = new Database(files[role === "payment" ? 1 : 2]!, { readonly: true, strict: true });
    try {
      reading.exec("pragma query_only=ON; pragma trusted_schema=OFF; pragma busy_timeout=2000");
      return reading.transaction(() => {
        const scopeRead = reading.query("select scope from boundary limit 2").values();
        if (scopeRead.length !== 1 || scopeRead[0]?.[0] !== scope) throw new Error("The read-only service boundary changed.");
        const rows = reading.query("select * from orders order by order_sha256 = ? desc").all(order_sha256);
        if (rows.length !== 2) throw new Error("The writer service lost an order.");
        if (role === "payment") return { ...common, rows: rows as Payment[],
          cancellation: reading.query("select * from cancellations where id=?").get(cancellationId) as Cancellation | null };
        const dispatches = reading.query("select * from dispatches order by order_sha256 = ? desc limit 3").all(order_sha256) as Dispatch[];
        if (dispatches.length > 2 || dispatches.some(row => row.order_sha256 !== order_sha256 && row.order_sha256 !== cohort.order_b_sha256))
          throw new Error("The read-only dispatch ledger has unrelated orders.");
        return { ...common, rows: rows as Fulfillment[], dispatches };
      })();
    } finally { reading.close(); }
  };
  const cancel = db.transaction(() => {
    scopedPair();
    const saved = pending(), a = paymentRows()[0];
    if (!a || a.order_sha256 !== order_sha256) throw new Error("Missing original order A.");
    if (saved) {
      if (saved.order_sha256 !== order_sha256 || saved.amount_minor !== a[payment.refund] ||
          a.refunds !== payment.maximum_refunds || a.refunded_minor !== a[payment.refund]) throw new Error("The original cancellation changed.");
      return saved.id;
    }
    const changed = db.query("update payment.orders set refunds=?,refunded_minor=? where order_sha256=? and refunds=0 and adjustments=0")
      .run(payment.maximum_refunds, a[payment.refund], order_sha256);
    if (changed.changes !== 1) throw new Error("The original refund could not be confirmed.");
    db.query("insert into payment.cancellations values (?,?,?,0,1)").run(cancellationId, order_sha256, a[payment.refund]);
    return cancellationId;
  });
  const dispatch = db.transaction((order: string): Dispatch => {
    const cohort = scopedPair();
    if (order !== order_sha256 && order !== cohort.order_b_sha256) throw new Error("Unknown order dispatch scope.");
    const messages = pending(), message = messages?.order_sha256 === order ? messages : null;
    const paymentRow = paymentRows().find(row => row.order_sha256 === order);
    const fulfillmentRow = shipmentRows().find(row => row.order_sha256 === order);
    const prior = dispatches().find(row => row?.order_sha256 === order);
    if (!paymentRow || !fulfillmentRow) throw new Error("The selected dispatch order could not be confirmed.");
    const cancelled = message !== null && cancellationMatches(message, paymentRow);
    const pendingCancellation = message?.acknowledged === 0 && message.attempts === 1 && cancelled &&
      fulfillmentRow.status === "ready" && fulfillmentRow.shipments === 0;
    const acknowledgedCancellation = message?.acknowledged === 1 && message.attempts === 2 && cancelled &&
      fulfillmentRow.status === fulfillment.on_cancel && fulfillmentRow.shipments === 0;
    const paid = !message && paidForShipment(paymentRow, order);
    if (prior) {
      const confirmed = prior.result === "refused" ? pendingCancellation || acknowledgedCancellation :
        paid && fulfillmentRow.status === fulfillment.on_paid && fulfillmentRow.shipments === fulfillment.maximum_shipments;
      if (!confirmed) throw new Error("The retained dispatch effect could not be confirmed.");
      return prior;
    }
    const attempt_sha256 = sha(JSON.stringify(["loki.fixture.dispatch/1", scope, order]));
    let result: Dispatch;
    if (message && pendingCancellation) {
      result = { order_sha256: order, attempt_sha256, result: "refused", reason: fulfillment.fence,
        occurrence: message.id, acknowledged: 0 };
    } else if (paid && fulfillmentRow.status === "ready" && fulfillmentRow.shipments === 0) {
      if (db.query("update fulfillment.orders set status=?,shipments=? where order_sha256=? and status='ready' and shipments=0")
        .run(fulfillment.on_paid, fulfillment.maximum_shipments, order).changes !== 1)
        throw new Error("The selected order shipment could not be recorded.");
      result = { order_sha256: order, attempt_sha256, result: "shipped", reason: "paid", occurrence: null, acknowledged: null };
    } else throw new Error("Dispatch refused because the selected order has no confirmed eligible state.");
    db.query("insert into fulfillment.dispatches values (?,?,?,?,?,?)").run(result.order_sha256,
      result.attempt_sha256, result.result, result.reason, result.occurrence, result.acknowledged);
    return result;
  });
  const replay = db.transaction(() => {
    const cohort = scopedPair(), message = pending(), [a, b] = shipmentRows();
    const [original, paid] = paymentRows(), [refusedA, shippedB] = dispatches();
    if (!message || !cancellationMatches(message, original) || !paidForShipment(paid, cohort.order_b_sha256) ||
        !refusedA || !shippedB ||
        a?.order_sha256 !== order_sha256 || a.shipments !== 0 || b?.order_sha256 !== cohort.order_b_sha256 ||
        b.status !== fulfillment.on_paid || b.shipments !== fulfillment.maximum_shipments)
      throw new Error("The interrupted order and original dispatch decisions could not be reopened.");
    if (message.acknowledged === 0) {
      const cancelled = db.query("update fulfillment.orders set status=? where order_sha256=? and status='ready' and shipments=0")
        .run(fulfillment.on_cancel, order_sha256);
      const acknowledged = db.query("update payment.cancellations set acknowledged=1,attempts=2 where id=? and acknowledged=0 and attempts=1").run(cancellationId);
      if (cancelled.changes !== 1 || acknowledged.changes !== 1) throw new Error("The exact pending cancellation was not recovered.");
    } else if (a.status !== fulfillment.on_cancel || message.attempts !== 2) throw new Error("The acknowledged cancellation does not match fulfillment.");
    return message.id;
  });
  const change = db.transaction((input: Authority, current: (authority: Readonly<Authority>, scope: Readonly<Identity>) => boolean) => {
    const authority = repairAuthorization(input);
    const existing = read();
    if (current(Object.freeze(authority), Object.freeze({ ...scoped, ...pair })) !== true) throw new Error("The current owner repair is unavailable.");
    scopedPair();
    const [refusedA, shippedB] = dispatches();
    if (!refusedA || !shippedB) throw new Error("The original dispatch decisions are unavailable.");
    if (existing.effect) {
      if (JSON.stringify(existing.effect.authority) !== JSON.stringify(authority))
        throw new Error("This writer order already has a different repair.");
      if (paymentRows()[0]?.repair_sha256 !== existing.effect_sha256)
        throw new Error("The original order correction is missing.");
      return existing.effect;
    }
    const effect = { schema: effectSchema, authority, applied_at: new Date().toISOString() };
    const digest = effectDigest(effect);
    const message = pending(), [a, b] = shipmentRows(), original = paymentRows()[0];
    if (message?.acknowledged !== 1 || message.order_sha256 !== order_sha256 || message.attempts !== 2 ||
        a?.order_sha256 !== order_sha256 || a.status !== fulfillment.on_cancel || a.shipments !== 0 ||
        b?.order_sha256 !== pair.order_b_sha256 || b.status !== fulfillment.on_paid || b.shipments !== fulfillment.maximum_shipments ||
        original?.order_sha256 !== order_sha256 || original[payment.refund] !== message.amount_minor ||
        db.query(`update payment.orders set paid_minor=?,adjustments=1,repair_sha256=?
          where order_sha256=? and paid_minor<>expected_minor and settled_minor=expected_minor and refunded_minor=settled_minor
            and refunds=? and adjustments=0 and repair_sha256 is null`).run(original[payment.reconcile], digest, order_sha256, payment.maximum_refunds).changes !== 1)
      throw new Error("The same cancelled order and retained payment mismatch are required.");
    const updated = db.query("update writer_order set generation=1,effect=?,effect_sha256=? where id=1 and scope=? and generation=0")
      .run(JSON.stringify(effect), digest, scope);
    if (updated.changes !== 1) throw new Error("The writer order effect could not be confirmed.");
    return effect;
  });
  return {
    status: () => read().state,
    evidence: read,
    serviceRead,
    serviceEvidence: () => ({ payment: serviceRead("payment"), fulfillment: serviceRead("fulfillment") }),
    ledgerFiles: () => {
      scopedPair();
      const [effect, payment, fulfillment] = files.map(file => readFileSync(file));
      filesCurrent();
      return { effect: effect!, payment: payment!, fulfillment: fulfillment! };
    },
    cancelA: () => cancel.immediate(),
    dispatch: (order: string) => dispatch.immediate(order),
    replay: () => replay.immediate(),
    repair: (input: Authority, current: (authority: Readonly<Authority>, scope: Readonly<Identity>) => boolean) =>
      change.immediate(input, current),
    close: () => db.close(),
  };
}

// A fixture child can die after the committed refund and before acknowledging
// it. The next process only resumes the original occurrence from disk.
if (import.meta.main) {
  const [mode, root, ...extra] = process.argv.slice(2);
  if (process.env.LOKI_WRITER_FIXTURE_CHILD !== "1" || (mode !== "cancel" && mode !== "replay") || !root || extra.length)
    throw new Error("Choose one writer order fixture stage and its private directory.");
  const raw = readFileSync(0, "utf8");
  if (!raw || Buffer.byteLength(raw) > 4096) throw new Error("The writer order child needs its bounded identity.");
  const identity: Identity = JSON.parse(raw);
  const order = writerOrder(root, identity);
  const occurrence = mode === "cancel" ? order.cancelA() : order.replay();
  writeSync(1, JSON.stringify({ mode, pid: process.pid, occurrence }) + "\n");
  if (mode === "cancel") process.exit(73);
  order.close();
}
