#!/usr/bin/env python3
"""A second verifier for Loki statements (docs/STATEMENT-SPEC.md). It shares no code with Loki.

Python 3 standard library only. No network, no subprocess.

  statement-verify.py --pubkey KEY.jwk FILE     FILE: a DSSE envelope, or a bare receipt.json
  statement-verify.py --conformance DIR         DIR holds manifest.json

A bare receipt.json never gets 0: what sits beside it in the run's folder is not checked, so one that would pass gets 2.

The first line is the answer. Exit codes (the specification's "Results"): 0 holds and the label passes, 1 does not hold,
2 not checked, 4 holds and the label does not pass, 64 usage. Get the key from the signer by another road, never from the statement.
"""

import base64
import hashlib
import json
import math
import os
import re
import sys
from decimal import Decimal

PAYLOAD_TYPE = "application/vnd.in-toto+json"
STATEMENT_TYPE = "https://in-toto.io/Statement/v1"
RECEIPT_TYPE = "https://autonomi.dev/loki/receipt/v10"
PR_KEY_TYPE = "https://autonomi.dev/loki/pr-check-key/v1"
PLANTED_TYPE = "https://autonomi.dev/loki/planted/v1"
PR_KEY_SCHEMA = "loki.pr-check-key/1"
PLANTED_SCHEMA = "loki.planted/1"
SIGSTORE = "application/vnd.dev.sigstore.bundle"
MAX_DEPTH = 256
LABEL_DEFINITION_VERSION = 1


class Answer(Exception):
    def __init__(self, code, why="", more=()):
        super().__init__(why)
        self.code, self.why, self.more = code, why, list(more)


WORDS = {
    0: "The statement holds, and its label passes.",
    1: "It does not hold",
    2: "It was not checked",
    4: "It holds, and its label does not pass",
}


def clean(text):
    """Text from a file as one printable line."""
    return "".join(c if " " <= c <= "~" else "?" for c in str(text))[:200]


# ---- JSON, read one way only --------------------------------------------------------------------------------------------------

class Twice(ValueError):
    pass


def _pairs(pairs):
    out = {}
    for name, value in pairs:
        if name in out:
            raise Twice(name)
        out[name] = value
    return out


def _constant(word):
    raise ValueError("not JSON: " + word)


def too_deep(value):
    stack = [(value, 1)]
    while stack:
        node, depth = stack.pop()
        if not isinstance(node, (dict, list)):
            continue
        if depth > MAX_DEPTH:
            return True
        stack.extend((child, depth + 1) for child in (node.values() if isinstance(node, dict) else node))
    return False


def parse(data, what, broken):
    """Every number is read as ECMAScript reads it: a double. `broken` is the answer for bytes that are not JSON."""
    try:
        value = json.loads(data.decode("utf-8"), object_pairs_hook=_pairs, parse_int=float, parse_constant=_constant)
    except Twice as e:
        raise Answer(1, "%s holds the name %s twice in one object" % (what, clean(e.args[0])))
    except RecursionError:
        raise Answer(2, what + " is nested too deeply")
    except ValueError:
        raise Answer(broken, what + " is not JSON")
    if too_deep(value):
        raise Answer(2, what + " is nested too deeply")
    return value


# ---- canonical JSON and the receipt hash --------------------------------------------------------------------------------------

_SHORT = {'"': '\\"', "\\": "\\\\", "\b": "\\b", "\t": "\\t", "\n": "\\n", "\f": "\\f", "\r": "\\r"}


def quote(text):
    out = ['"']
    for c in text:
        n = ord(c)
        if c in _SHORT:
            out.append(_SHORT[c])
        elif n < 0x20:
            out.append("\\u%04x" % n)
        elif n < 0x80:  # U+007F stays as it is, as in JSON.stringify
            out.append(c)
        elif n <= 0xFFFF:
            out.append("\\u%04x" % n)
        else:
            n -= 0x10000
            out.append("\\u%04x\\u%04x" % (0xD800 + (n >> 10), 0xDC00 + (n & 0x3FF)))
    out.append('"')
    return "".join(out)


def number(x):
    """A double as ECMAScript's Number::toString writes it; JSON.stringify writes null for one that is not finite."""
    if not math.isfinite(x):
        return "null"
    if x == 0:
        return "0"
    sign, digits, exp = Decimal(repr(abs(x))).as_tuple()
    text = "".join(map(str, digits)).rstrip("0")
    point = len(digits) + exp  # the value is 0.text times ten to the power `point`
    k = len(text)
    if k <= point <= 21:
        body = text + "0" * (point - k)
    elif 0 < point <= 21:
        body = text[:point] + "." + text[point:]
    elif -6 < point <= 0:
        body = "0." + "0" * -point + text
    else:
        body = text[0] + ("." + text[1:] if k > 1 else "") + "e%+d" % (point - 1)
    return ("-" if x < 0 else "") + body


def canonical(value):
    if value is None:
        return "null"
    if value is True:
        return "true"
    if value is False:
        return "false"
    if isinstance(value, str):
        return quote(value)
    if isinstance(value, (int, float)):
        return number(float(value))
    if isinstance(value, list):
        return "[" + ",".join(canonical(v) for v in value) + "]"
    keys = sorted(value, key=lambda k: k.encode("utf-16-be", "surrogatepass"))
    return "{" + ",".join(quote(k) + ":" + canonical(value[k]) for k in keys) + "}"


def sha256_hex(text):
    return hashlib.sha256(text.encode("ascii")).hexdigest()


def receipt_hash(receipt):
    return sha256_hex(canonical({k: v for k, v in receipt.items() if k not in ("receipt_sha256", "verification")}))


# ---- Ed25519 verification, RFC 8032 section 5.1.7 ----------------------------------------------------------------------------

P = 2 ** 255 - 19
L = 2 ** 252 + 27742317777372353535851937790883648493
D = -121665 * pow(121666, P - 2, P) % P
SQRT_M1 = pow(2, (P - 1) // 4, P)


def _add(a, b):
    x1, y1, z1, t1 = a
    x2, y2, z2, t2 = b
    e1, e2 = (y1 - x1) * (y2 - x2) % P, (y1 + x1) * (y2 + x2) % P
    c, d = 2 * t1 * t2 * D % P, 2 * z1 * z2 % P
    e, f, g, h = e2 - e1, d - c, d + c, e2 + e1
    return (e * f % P, g * h % P, f * g % P, e * h % P)


def _mul(n, point):
    out = (0, 1, 1, 0)
    while n:
        if n & 1:
            out = _add(out, point)
        point = _add(point, point)
        n >>= 1
    return out


def _decode(raw):
    n = int.from_bytes(raw, "little")
    sign, y = n >> 255, n & ((1 << 255) - 1)
    if y >= P:
        return None
    u, v = (y * y - 1) % P, (D * y * y + 1) % P
    x = u * v ** 3 * pow(u * v ** 7, (P - 5) // 8, P) % P
    if (v * x * x - u) % P:
        x = x * SQRT_M1 % P
    if (v * x * x - u) % P or (x == 0 and sign):
        return None
    if x & 1 != sign:
        x = P - x
    return (x, y, 1, x * y % P)


def _encode(point):
    x, y, z, _ = point
    inv = pow(z, P - 2, P)
    x, y = x * inv % P, y * inv % P
    return (y | ((x & 1) << 255)).to_bytes(32, "little")


BASE = _decode((4 * pow(5, P - 2, P) % P).to_bytes(32, "little"))


def ed25519_verify(public, message, signature):
    if len(public) != 32 or len(signature) != 64:
        return False
    a, s = _decode(public), int.from_bytes(signature[32:], "little")
    if a is None or s >= L:
        return False
    r = signature[:32]
    k = int.from_bytes(hashlib.sha512(r + public + message).digest(), "little") % L
    minus_a = (P - a[0], a[1], a[2], P - a[3])
    return _encode(_add(_mul(s, BASE), _mul(k, minus_a))) == r


# ---- base64 and the key -------------------------------------------------------------------------------------------------------

def unbase64(text):
    body = re.sub(r"[^A-Za-z0-9+/]", "", text.split("=")[0].replace("-", "+").replace("_", "/"))
    if len(body) % 4 == 1:
        body = body[:-1]
    return base64.b64decode(body + "=" * (-len(body) % 4))


def load_key(path):
    """(the 32 key bytes, the key's name: its RFC 7638 thumbprint)."""
    try:
        with open(path, "rb") as f:
            jwk = json.loads(f.read().decode("utf-8"))
        if jwk["kty"] != "OKP" or jwk["crv"] != "Ed25519":
            raise ValueError
        public = unbase64(jwk["x"])
        if len(public) != 32:
            raise ValueError
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        raise Answer(2, "the public key file is not a readable Ed25519 JWK")
    x = base64.urlsafe_b64encode(public).rstrip(b"=").decode("ascii")
    thumb = hashlib.sha256(('{"crv":"Ed25519","kty":"OKP","x":"%s"}' % x).encode("ascii")).digest()
    return public, base64.urlsafe_b64encode(thumb).rstrip(b"=").decode("ascii")


# ---- the label rule: does a VERIFIED receipt hold a check that stands? -------------------------------------------------------
# Written again from the rule of loki-ts/src/util/label_gate.ts. A key or a word these tables lack means it does not stand.

READINGS = ("old-test", "own-test", "own-step", "separate-step", "wall", "task-check", "app-script", "scan")
AUTHORS = ("old", "separate", "task", "change")
BEFORE = ("assertion", "missing name", "crash", "timeout", "pass", "not run")
STANDIN = ("assertion", "passes", "looks", "did not run", "not supported", "not needed")
AFTER = ("pass", "fail", "not there", "not run", "case unconfirmed", "inputs unconfirmed", "unsupported case")
BEYOND = ("no example", "fails", "passes", "asks no example", "not known")
BEYOND_STANDS = ("no example", "fails", "asks no example")
CANDIDATE_KEYS = frozenset((
    "obligations", "id", "reading", "author", "before", "standin", "after", "statement", "rests_on", "kept_lines_ran", "beyond",
    "unentered", "unread", "unasked", "alike", "undecided", "loose", "near", "left"))
BLOCK_KEYS = frozenset(("stands", "by", "why", "candidates", "children", "defects", "tree"))
OBLIGATION_KEYS = frozenset(("source", "owner", "counterexample", "observation", "unresolved"))

_SPACE = r"[\s\ufeff]"
_WORD_END = r"(?![A-Za-z0-9_])"
DEFECT_LINE = re.compile(r"^(?:a reviewer's finding is open \(D-[0-9a-f]{12}, [^)]*\)|a reviewer found a fault and it is still open):", re.I)
OLD_DEFECT_LINE = re.compile(r"^cross-review (?:flag|block) \([^)]*\):" + _SPACE + r"*\**DEFECT" + _WORD_END)
FINDING_LINE = re.compile(r"^" + _SPACE + r"*\**DEFECT" + _WORD_END)


def _strings(value):
    return isinstance(value, list) and all(isinstance(v, str) for v in value)


def readable(c):
    """Is every key and word of this candidate one this rule knows, with the type it expects?"""
    if not isinstance(c, dict) or not set(c) <= CANDIDATE_KEYS or "rests_on" not in c:
        return False
    words = (("reading", READINGS), ("author", AUTHORS), ("before", BEFORE), ("standin", STANDIN), ("after", AFTER))
    if not isinstance(c.get("id"), str) or not all(isinstance(c.get(k), str) and c[k] in table for k, table in words):
        return False
    if "beyond" in c and not (isinstance(c["beyond"], str) and c["beyond"] in BEYOND):
        return False
    statement, rests = c.get("statement"), c.get("rests_on")
    if statement is not None and not (isinstance(statement, dict) and set(statement) <= {"text", "line"}):
        return False
    if rests is not None and not (isinstance(rests, dict) and set(rests) <= {"kept", "invented", "beside"}
                                  and _strings(rests.get("kept")) and _strings(rests.get("invented"))
                                  and _strings(rests.get("beside", []))):
        return False
    for key in ("kept_lines_ran", "unentered"):
        if c.get(key) is not None and not _strings(c[key]):
            return False
    if not all(_strings(c.get(k, [])) for k in ("unread", "unasked", "alike", "undecided")):
        return False
    if "near" in c and not (c["near"] is None or isinstance(c["near"], str)):
        return False
    left = c.get("left", [])
    if not (isinstance(left, list) and all(isinstance(x, dict) and set(x) <= {"fn", "why"} and isinstance(x.get("fn"), str) for x in left)):
        return False
    obligations = c.get("obligations", [])
    return isinstance(obligations, list) and all(isinstance(o, dict) and set(o) <= OBLIGATION_KEYS for o in obligations)


def stands(c):
    """One check stands: it tells the change from the code before it, and the session that wrote the change did not write it."""
    if not readable(c) or c["after"] != "pass" or c["author"] == "change" or "loose" in c:
        return False
    if "near" in c:
        if c["near"] != "":
            return False
    elif "beyond" in c and c["beyond"] not in BEYOND_STANDS:
        return False
    rests = c.get("rests_on")
    if (c["before"] == "missing name" and c["standin"] not in ("passes", "looks") and rests is not None
            and rests["kept"] and not rests["invented"]):
        return True
    if c["before"] != "assertion" or c["standin"] not in ("assertion", "not needed"):
        return False
    kept, beside, invented = ((rests or {}).get(k, []) for k in ("kept", "beside", "invented"))
    if c["author"] not in ("old", "task") and invented:
        return False
    return not (c["author"] != "task" and not kept and beside)


def _everywhere(lists):
    """What every one of these lists holds."""
    return [x for x in lists[0] if all(x in other for other in lists)] if lists else []


def _text(value):
    return isinstance(value, str) and re.fullmatch(_SPACE + "*", value) is None


def proof_stands(candidates):
    standing = [c for c in candidates if stands(c)]
    if not standing:
        return False
    measured = [c["unentered"] + [x["fn"] for x in c.get("left", [])] for c in standing if isinstance(c.get("unentered"), list)]
    if _everywhere(measured):
        return False
    for key in ("unasked", "alike"):
        if _everywhere([c[key] for c in standing if key in c]):
            return False
    obligations = [o for c in standing for o in c.get("obligations", [])]
    for o in obligations:
        seen = o.get("unresolved") if o.get("unresolved") is not None else o.get("observation")
        if not all(_text(v) for v in (o.get("source"), o.get("owner"), o.get("counterexample"), seen)):
            return False
        if "unresolved" in o and ("observation" not in o or o["observation"] is not None):
            return False
    for o in obligations:
        if o.get("unresolved") and not any(
                w.get("source") == o.get("source") and w.get("counterexample") == o.get("counterexample")
                and not w.get("unresolved") and w.get("observation") for w in obligations):
            return False
    return not (not measured and any("unentered" in c and c["unentered"] is None for c in standing))


def runs_place(c, place):
    """Did this check run the place of a reviewer's finding?"""
    ran, kept = c.get("kept_lines_ran") or [], (c.get("rests_on") or {}).get("kept", [])
    if place is None:
        return bool(ran or kept)
    path, symbol = place["path"], place.get("symbol")
    return any(line.startswith("%s:" % path) for line in ran) or (
        bool(symbol) and any(n == symbol or re.split(r"[.:#/]", n)[-1] == symbol for n in kept))


def defect_open(d, tree, candidates):
    """A stored reviewer finding is open unless it was closed on the final tree by an edit, or by a check that stands."""
    d = d if isinstance(d, dict) else {}
    closed = d.get("closed")
    if not (all(isinstance(d.get(k), str) for k in ("id", "text", "tree")) and isinstance(closed, dict)
            and isinstance(closed.get("edited"), list) and isinstance(closed.get("tree"), str)):
        return True
    if tree == "" or closed["tree"] != tree:
        return True
    place = d.get("place")
    if place is not None and not (isinstance(place, dict) and isinstance(place.get("path"), str)):
        return True  # a finding whose place cannot be read stays open
    if closed.get("how") == "fixed":
        path = None if place is None else place["path"]
        return not (closed["edited"] and (place is None or path in closed["edited"]))
    if closed.get("how") == "disproved":
        return not any(isinstance(k, dict) and d["id"] in str(k.get("id")) and stands(k) and runs_place(k, place) for k in candidates)
    return True


def lines_hold_a_defect(receipt):
    """A receipt sealed before the findings ledger names an open finding in its own lines."""
    lines = receipt.get("not_proven")
    for line in lines if isinstance(lines, list) else []:
        if isinstance(line, str) and (DEFECT_LINE.match(line) or ("(disclosed, does not cap" not in line and OLD_DEFECT_LINE.match(line))):
            return True
    review = receipt.get("review")
    found = review.get("findings") if isinstance(review, dict) else None
    return any(isinstance(f, str) and FINDING_LINE.match(f) for f in (found if isinstance(found, list) else []))


def block_stands(block, receipt, top):
    """A proof block of a receipt, judged again: its own `stands` is never taken. `top` is False for a part of a larger receipt."""
    if not isinstance(block, dict) or not set(block) <= BLOCK_KEYS:
        return False
    candidates, children = block.get("candidates"), block.get("children")
    if candidates is not None and not (isinstance(candidates, list) and all(readable(c) for c in candidates)):
        return False
    tree = block.get("tree")
    if not isinstance(tree, str):
        tree = receipt.get("tree") if top and isinstance(receipt.get("tree"), str) else ""
    if "defects" in block:
        stored = block["defects"]
        ledger = stored if isinstance(stored, list) else [stored]
    else:
        ledger = None
    if isinstance(children, list):
        if not children or not all(block_stands(c, receipt if top else {}, False) for c in children):
            return False
        # As a part is judged: it has no supply block, so its scan checks do not count, and one built from parts hands none up.
        inner = [k for c in children if not isinstance(c.get("children"), list) for k in (c.get("candidates") or []) if k["reading"] != "scan"]
        return ledger is None or not any(defect_open(d, tree, inner) for d in ledger)
    if candidates is None:
        return False
    supply = receipt.get("supply") if top else None
    holes = supply.get("holes") if isinstance(supply, dict) else None
    scan_counts = isinstance(holes, dict) and holes.get("only_dependency_files") is True and holes.get("stands") is True
    kept = [c for c in candidates if c["reading"] != "scan" or scan_counts]
    if ledger is None and top and lines_hold_a_defect(receipt):
        return False
    if ledger is not None and any(defect_open(d, tree, kept) for d in ledger):
        return False
    return proof_stands(kept)


def judge_receipt(receipt):
    """Step 7."""
    word = receipt.get("verdict")
    if word not in ("VERIFIED", "ALREADY_SATISFIED"):
        raise Answer(4, "the outcome is %s" % clean(word))
    if "label_definition_version" in receipt:
        version = receipt["label_definition_version"]
        if type(version) is not float or version != LABEL_DEFINITION_VERSION:
            raise Answer(4, "the label was decided under a definition this tool does not know")
    if word == "VERIFIED" and not block_stands(receipt.get("proof"), receipt, True):
        raise Answer(4, "it reads VERIFIED and holds no check that stands, or a finding is open")


# ---- the three kinds of statement --------------------------------------------------------------------------------------------

def check_receipt(receipt, key, bare=False):
    """Steps 5 to 7."""
    public, kid = key
    computed = receipt_hash(receipt)
    if receipt.get("receipt_sha256") != computed:
        raise Answer(1, "receipt_sha256 is not the hash of the receipt")
    verification = receipt.get("verification")
    jwt = verification.get("jwt") if isinstance(verification, dict) else None
    parts = jwt.split(".") if isinstance(jwt, str) else []
    if len(parts) != 3 or not all(parts):
        raise Answer(1, "the receipt has no signature of its own")
    header, payload = (parse(unbase64(p), "the receipt's signature", 1) for p in parts[:2])
    if not isinstance(header, dict) or header.get("alg") != "EdDSA":
        raise Answer(1, "the receipt's signature does not use EdDSA")
    if header.get("kid") != kid:
        raise Answer(2, "the receipt is signed by a key other than the one given")
    if not ed25519_verify(public, (parts[0] + "." + parts[1]).encode("utf-8", "replace"), unbase64(parts[2])):
        raise Answer(1, "the receipt's signature does not verify")
    if not isinstance(payload, dict) or payload.get("receipt_sha256") != computed:
        raise Answer(1, "the receipt's signature names another hash")
    if bare and "kid" in verification and verification["kid"] != header.get("kid"):
        raise Answer(1, "verification.kid is not the key named in the signature")
    judge_receipt(receipt)


def open_envelope(envelope, key):
    """Steps 1 to 3: the statement of an envelope this key signed."""
    public, kid = key
    signatures = envelope.get("signatures")
    if set(envelope) != {"payloadType", "payload", "signatures"} or not isinstance(signatures, list):
        raise Answer(1, "the envelope does not have exactly the fields DSSE defines")
    if any((isinstance(s, dict) and not set(s) <= {"keyid", "sig"}) or (isinstance(s, list) and s) for s in signatures):
        raise Answer(1, "a signature holds a field DSSE does not define")
    if envelope["payloadType"] != PAYLOAD_TYPE or not isinstance(envelope["payload"], str):
        raise Answer(1, "the payload type is not the in-toto one")
    body = unbase64(envelope["payload"])
    kind = PAYLOAD_TYPE.encode("ascii")
    signed = b"DSSEv1 %d %s %d %s" % (len(kind), kind, len(body), body)
    unknown = known = False
    for s in signatures:
        if not isinstance(s, dict) or not isinstance(s.get("keyid"), str) or not isinstance(s.get("sig"), str):
            continue
        if s["keyid"] != kid:
            unknown = True
            continue
        known = True
        if ed25519_verify(public, signed, unbase64(s["sig"])):
            break
    else:
        if unknown and not known:
            raise Answer(2, "no signature names the key given")
        raise Answer(1, "the signature does not verify")
    statement = parse(body, "the payload", 1)
    if not isinstance(statement, dict) or statement.get("_type") != STATEMENT_TYPE:
        raise Answer(1, "the payload is not an in-toto Statement v1")
    return statement


def subject_digest(statement):
    subject = statement.get("subject")
    if not isinstance(subject, list) or len(subject) != 1 or not isinstance(subject[0], dict) or not isinstance(subject[0].get("digest"), dict):
        raise Answer(1, "the statement does not have one subject with a digest")
    return subject[0]["digest"]


def planted_counts(rows):
    """Counts from the rows. A count that needs a value nobody recorded is unknown."""
    if any(not isinstance(r.get("wrong"), bool) for r in rows):
        wrong = None
    else:
        wrong = [r for r in rows if r["wrong"]]
    def count(test):
        return "unknown" if wrong is None else str(sum(1 for r in wrong if test(r)))
    suite_unknown = wrong is None or any(r.get("suite") not in ("pass", "fail") for r in wrong)
    return [
        "wrong: %s" % ("unknown" if wrong is None else len(wrong)),
        "passed by the tests: %s" % ("unknown" if suite_unknown else count(lambda r: r.get("suite") == "pass")),
        "passed by the check: %s" % count(lambda r: r.get("check") == "verified"),
        "not judged: %s" % count(lambda r: r.get("check") in (None, "blocked", "stalled", "stale")),
    ]


def check_statement(statement, key):
    kind = statement.get("predicateType")
    if kind not in (RECEIPT_TYPE, PR_KEY_TYPE, PLANTED_TYPE):
        raise Answer(1, "this is not a predicate type this tool knows")
    predicate = statement.get("predicate")
    if not isinstance(predicate, dict):
        raise Answer(1, "the statement has no predicate")
    digest = subject_digest(statement)
    if kind == RECEIPT_TYPE:
        head = predicate.get("head_sha")
        if not isinstance(head, str) or digest.get("gitCommit") != head or ("gitTree" in digest and ("tree" not in predicate or digest["gitTree"] != predicate["tree"])):
            raise Answer(1, "the subject is not the receipt's commit and tree")
        check_receipt(predicate, key)
    elif kind == PR_KEY_TYPE:
        if predicate.get("schema") != PR_KEY_SCHEMA:
            raise Answer(1, "the statement's schema is not " + PR_KEY_SCHEMA)
        head = predicate.get("head")
        if not isinstance(head, str) or not re.fullmatch("[0-9a-f]{40,64}", head) or digest.get("gitCommit") != head:
            raise Answer(1, "the subject is not the checked commit")
        version = predicate.get("label_definition_version")
        if not (predicate.get("label") == "VERIFIED" and "limit" in predicate and predicate["limit"] is None
                and type(version) is float and version == LABEL_DEFINITION_VERSION):
            raise Answer(4, "the label is %s" % clean(predicate.get("label")))
    else:
        if predicate.get("schema") != PLANTED_SCHEMA:
            raise Answer(1, "the statement's schema is not " + PLANTED_SCHEMA)
        rows, repository = predicate.get("rows"), predicate.get("repository")
        if not isinstance(rows, list) or not all(isinstance(r, dict) for r in rows):
            raise Answer(1, "the statement holds no list of rows")
        if (not isinstance(repository, str) or statement["subject"][0].get("name") != "planted:" + repository
                or digest.get("sha256") != sha256_hex(canonical(rows))):
            raise Answer(1, "the subject does not match the rows")
        raise Answer(4, "a planted-fault statement has no label", planted_counts(rows))


def verify(path, keyfile):
    """(exit code, the lines to print)."""
    note = []
    try:
        key = load_key(keyfile)
        try:
            with open(path, "rb") as f:
                data = f.read()
        except OSError:
            raise Answer(2, "the file cannot be read")
        value = parse(data, "the file", 2)
        if not isinstance(value, dict):
            raise Answer(2, "the file is not a JSON object")
        if str(value.get("mediaType", "")).startswith(SIGSTORE):
            raise Answer(2, "this is a Sigstore bundle, and this tool does not check Sigstore")
        if any(k in value for k in ("payloadType", "payload", "signatures")):
            check_statement(open_envelope(value, key), key)
        else:
            note = ["A bare receipt. Not checked: its event log and the log's seal, the Wall files, the screenshots, "
                    "an attestation bundle beside it, and the receipts of a group's parts."]
            if value.get("schema") not in ("loki.v10.receipt/1", "loki.v10.group/1"):
                raise Answer(1, "this is not a receipt schema this tool knows")
            if value["schema"] == "loki.v10.group/1" and not isinstance(value.get("group"), dict):
                raise Answer(1, "a group receipt has no group section")
            check_receipt(value, key, bare=True)
            raise Answer(2, "the receipt's own hash, signature and label hold, and what it rests on beside it was not read")
    except Answer as a:
        return a.code, ["%s: %s." % (WORDS[a.code], a.why)] + a.more + note
    except (RecursionError, MemoryError):
        return 2, ["%s: the file is too large or too deep." % WORDS[2]] + note
    return 0, [WORDS[0]] + note


def conformance(folder):
    try:
        with open(os.path.join(folder, "manifest.json"), "rb") as f:
            cases = json.loads(f.read().decode("utf-8"))["cases"]
        rows = [(c["file"], c["statement"], c["exit"], c["verify"]) for c in cases]
    except (OSError, ValueError, KeyError, TypeError):
        print("%s: the manifest cannot be read." % WORDS[2])
        return 2
    lines, apart, agreed, compared = [], [], 0, 0
    for name, kind, listed, given in rows:
        if kind == "pull-request":
            apart.append("  %s  listed %s  Sigstore: not checked by this tool" % (clean(name), listed))
            continue
        compared += 1
        if kind not in ("receipt", "pr-check-key", "planted"):
            lines.append("  %s  listed %s  unknown statement kind %s  DIFFERS" % (clean(name), listed, clean(kind)))
            continue
        code, _ = verify(os.path.join(folder, name), os.path.join(folder, given.get("public_key", "")))
        agreed += code == listed
        lines.append("  %s  listed %s  here %s%s" % (clean(name), listed, code, "" if code == listed else "  DIFFERS"))
    good = compared > 0 and agreed == compared
    print("%d of %d key-signed cases agree; %d Sigstore cases were not checked." % (agreed, compared, len(apart)))
    print("\n".join(lines + apart))
    return 0 if good else 1


def main(argv):
    if len(argv) == 2 and argv[0] == "--conformance":
        return conformance(argv[1])
    if len(argv) == 3 and argv[0] == "--pubkey" and not argv[2].startswith("--"):
        code, lines = verify(argv[2], argv[1])
        print("\n".join(lines))
        return code
    print("Usage: statement-verify.py --pubkey KEY.jwk FILE | --conformance DIR", file=sys.stderr)
    return 64


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
