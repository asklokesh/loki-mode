#!/usr/bin/env python3
"""Deterministic re-verifier for Loki Mode proof-of-run receipts.

Companion to proof-generator.py. The generator writes proof.json with an
integrity hash so a skeptic can prove the JSON bytes were not edited since
they were hashed. This module goes further: it re-checks the receipt's
recorded FACTS against the live repo, so a skeptic can prove the recorded
diff STILL matches what is in git, not merely that the JSON bytes are
unaltered. It also re-derives the honesty headline from the recorded facts
(see headline_consistent below) to catch an INCONSISTENT edit -- a proof
whose headline was flipped to VERIFIED while the facts still say not_run.

What this does NOT do -- honest scope. On the UNSIGNED path (no valid gpg
signature) the generator is TRUSTED: the recorded facts are taken at face
value. A forger who rewrites BOTH the facts AND the headline to a mutually
consistent lie, then recomputes the integrity hash, still passes every
check here -- the hash proves only bytes-unedited-since-hashing, and the
re-derived diff can be made to match a repo the forger controls. Neutral,
adversarial non-forgeability (the generator is NOT trusted) requires the
SIGNED record: a detached gpg signature from a key the verifier trusts.
When gpg_ok is True the generator is not trusted; when gpg_ok is "n/a" it
is. This module reports that distinction (generator_trusted) rather than
overclaiming that re-checking the diff makes a receipt non-forgeable. It
does not.

Three checks (mirrors dashboard/audit.py verify-CLI style):

  1. TAMPER CHECK (hash_ok): strip verification.hash, re-canonicalize exactly
     as the generator does (sort_keys=True, compact separators, the same
     ensure_ascii setting), sha256, compare to the recorded verification.hash.
     Any mismatch means the JSON was edited after signing.

  2. DRIFT CHECK (diff_drift): from the recorded git base sha, re-derive the
     final committed, staged, unstaged, deleted, and untracked workspace diff.
     Compare its stat and diff_sha256 to the receipt. When tree_sha256 is
     present, also bind exact final file content so equal line counts cannot
     hide content drift.

  3. GPG (gpg_ok): if a detached signature is present and gpg is available,
     verify it over the canonical bytes. Otherwise "n/a".

Honesty rules (CLAUDE.md binding):
  - Never claim "verified" when a check could not run. If the base ref is
    missing or unresolvable, diff_drift is reported as None and `ok` is False
    with a reason; we never silently pass an undrifted-but-unchecked receipt.
  - Surface honesty.degraded from the proof so the verifier output also shows
    the gaps the generator already disclosed.
  - set -u / robust: missing file, malformed JSON, missing fields produce a
    clear error and exit 2, never a traceback-as-UX.

Schema compatibility:
  - Generator schema v1.0 records the diff under top-level files_changed{} and
    diffs[], with NO recorded base sha, so drift cannot be re-derived (the
    verifier says so honestly rather than pretending).
  - Schema v1.1 (if/when the generator slice lands it) records
    facts.git.{base_sha, head_sha, diff, diff_sha256}. This verifier prefers
    facts.git when present and falls back to the v1.0 layout otherwise.

CLI:
    python3 autonomy/lib/proof-verify.py <proof.json> [repo_dir]
  Prints the JSON result. Exit 0 if ok, 1 on tamper / drift / bad signature,
  2 on a usage / load error (missing file, malformed JSON) OR when every check
  that ran passed but drift could not be re-derived (not a git tree, no
  base_sha, an unresolvable base ref) -- an inability to measure drift is not
  evidence of tampering, so it must not share exit 1 with a genuine failure.
"""

import hashlib
import json
import os
import platform
import re
import subprocess
import sys

_HERE = os.path.dirname(os.path.abspath(__file__))
if _HERE not in sys.path:
    sys.path.insert(0, _HERE)

from tree_digest import compute_tree_digest
from workspace_diff import collect_workspace_diff

# Receipt schema major this verifier understands. proof-generator.py writes
# schema_version ("1.1" today) and NOTHING read it -- a version stamped on
# every receipt and enforced nowhere, so a future incompatible receipt would
# have been verified against rules written for a different shape and reported
# as a clean pass.
#
# FAIL CLOSED on absent or unknown: a receipt we cannot place is not a receipt
# we can verify, and "cannot tell" must never render as "verified".
#
# ACCEPT EVERY MINOR of the supported major -- that is the legacy compatibility
# guarantee, and it is what keeps this from being a breaking change. Minor bumps
# are additive by convention, so 1.0 and today's 1.1 both verify; only a MAJOR
# bump (2.x) means the shape changed enough that these rules no longer apply.
SUPPORTED_SCHEMA_MAJOR = 1


def check_schema_version(proof):
    """Return None when the receipt's schema is supported, else a reason string.

    Returns a reason rather than raising so the caller folds it into the normal
    reason/reasons/ok contract, which every consumer (loki proof verify, the
    remote receipt path, the dashboard) already handles.
    """
    raw = proof.get("schema_version")
    if raw is None:
        return ("receipt has no schema_version, so the rules to verify it "
                "cannot be established (expected major %d)" % SUPPORTED_SCHEMA_MAJOR)
    text = str(raw).strip()
    major_text = text.split(".", 1)[0]
    try:
        major = int(major_text)
    except (TypeError, ValueError):
        return ("receipt schema_version %r is not a parseable version, so the "
                "rules to verify it cannot be established" % raw)
    if major != SUPPORTED_SCHEMA_MAJOR:
        return ("receipt schema_version %s is major %d; this verifier "
                "understands major %d only, so its checks may not apply"
                % (text, major, SUPPORTED_SCHEMA_MAJOR))
    return None


# ---------------------------------------------------------------------------
# canonicalization (MUST match proof-generator._canonical exactly)
# ---------------------------------------------------------------------------

def _canonical(obj):
    """Canonical JSON form used for the integrity hash.

    Mirrors proof-generator.py _canonical(): json.dumps with sort_keys=True
    and compact separators. The generator does not pass ensure_ascii, so it
    defaults to True; we match that here so the recomputed hash is identical.
    """
    return json.dumps(obj, sort_keys=True, separators=(",", ":"))


# ---------------------------------------------------------------------------
# git helpers
# ---------------------------------------------------------------------------

def _git(repo_dir, args, timeout=30, env=None, config=()):
    """Run git in repo_dir. Returns stdout string, or None on any failure.

    env replaces the child environment; config entries become `-c key=value`.
    """
    cfg = []
    for c in config:
        cfg += ["-c", c]
    try:
        out = subprocess.run(
            ["git", "-C", repo_dir] + cfg + list(args),
            capture_output=True, text=True, timeout=timeout, env=env,
        )
        if out.returncode != 0:
            return None
        return out.stdout
    except Exception:
        return None


def _is_git_repo(repo_dir):
    return _git(repo_dir, ["rev-parse", "--is-inside-work-tree"]) is not None


def _rev_resolvable(repo_dir, ref):
    """True iff `ref` names something in repo_dir that a diff can be taken from.

    Accepts a COMMIT or a TREE. The tree case is load-bearing: a greenfield run
    starts in a repo with no commits, so the generator records the EMPTY TREE
    (4b825dc6...) as its baseline -- "everything that now exists". That object
    is a tree, not a commit, so a commit-only check rejects it and the verifier
    reports "base ref unresolvable" for a perfectly genuine proof.

    `git diff <empty-tree>` works fine, so the diff really is re-derivable; only
    the resolvability probe was too narrow. This does NOT loosen the forgery
    defense -- an unknown or fabricated SHA still resolves as neither and is
    still rejected.
    """
    if not ref:
        return False
    for kind in ("commit", "tree"):
        out = _git(repo_dir, ["rev-parse", "--verify", "--quiet", "%s^{%s}" % (ref, kind)])
        if out and out.strip():
            return True
    return False


def _numstat(repo_dir, base, head):
    """Return final-worktree stats relative to ``base``.

    ``head`` remains in the signature for installed-layout compatibility. The
    live working tree is the proof target, not only its current commit.
    """
    stat, _ = collect_workspace_diff(repo_dir, str(base), False)
    return stat


def _diff_sha256_from_stat(files_changed):
    """Recompute the generator's diff_sha256 from a stat object.

    MUST match proof-generator._diff_sha256: sha256 of the canonical
    {count, insertions, deletions, files} object (NOT the full patch text)."""
    fc = files_changed or {}
    canon = {
        "count": fc.get("count", 0),
        "insertions": fc.get("insertions", 0),
        "deletions": fc.get("deletions", 0),
        "files": fc.get("files", []),
    }
    return hashlib.sha256(_canonical(canon).encode("utf-8")).hexdigest()


def _full_diff(repo_dir, base, head):
    """Return the full `git diff base head` patch text, or None."""
    return _git(repo_dir, ["diff", str(base), str(head)])


def _to_int(v, default=0):
    try:
        return int(v)
    except Exception:
        return default


# ---------------------------------------------------------------------------
# headline re-derivation (MUST match proof-generator._compute_headline exactly)
# ---------------------------------------------------------------------------

# DRIFT-GUARD: mirrored from proof-generator.py. A gate the AGENT authored the
# input to (it writes both the test and the fix) or that is an LLM judgment
# cannot be independent evidence, so it must never force or lift a headline.
# Keyed on the ADVISORY set so an unknown or renamed gate defaults to EXOGENOUS
# and keeps its power to block -- fail-closed, never fail-open.
#
# This block exists because the generator gained a provenance split while this
# file did not, and the two then disagreed about what a receipt meant. The
# verifier is the INDEPENDENT re-derivation users are told to trust; if it
# cannot reproduce the generator's headline, `loki proof verify` reports drift
# on a receipt that was never tampered with -- a false alarm from our own trust
# artifact, which is worse than no verifier at all.
_ADVISORY_GATES = frozenset((
    "test_coverage", "unit_tests", "test_suite", "semantic_tests", "tests",
    "code_review", "devils_advocate", "devil_advocate", "magic_debate",
    "council", "anti_sycophancy",
))


def _gate_key(name):
    """Normalize a gate name for provenance lookup (mirrors the generator).

    Gate names arrive under multiple spellings (`static-analysis` vs
    `static_analysis`) and the removed legacy loop's track_gate_failure
    appended `_PAUSED`/`_ESCALATED`, so an exact-match lookup would misfile
    real gates.
    """
    s = str(name or "").strip().lower().replace("-", "_")
    return re.sub(r"_(paused|escalated|not_run|blocked)$", "", s)


def _gate_provenance(name):
    """'advisory' for a model-authored gate, else 'exogenous' (fail-closed)."""
    return "advisory" if _gate_key(name) in _ADVISORY_GATES else "exogenous"


def _is_exogenous(gate):
    """Provenance of a gate dict, honoring a stamped value when present.

    The generator stamps `provenance` so its `unresolved` override survives (a
    gate that HALTED the run is an execution fact, not a model opinion). We
    honor that stamp and fall back to name lookup for older receipts written
    before the split existed.
    """
    if not isinstance(gate, dict):
        return True
    stamped = gate.get("provenance")
    if stamped:
        return stamped == "exogenous"
    return _gate_provenance(gate.get("name")) == "exogenous"


def _compute_headline(facts, degraded):
    """Deterministic headline re-derived from the recorded facts.

    MUST match proof-generator.py _compute_headline() byte-for-byte in logic
    (same DRIFT-GUARD contract as _canonical / _diff_sha256_from_stat above).
    We mirror rather than import because proof-generator.py has a hyphen in its
    filename (not a plain import) and this file already mirrors its sibling's
    hashing helpers with the same "MUST match" discipline. If the generator's
    rules change, this copy MUST be updated in lockstep.

    Redaction note: proof_redact.py only rewrites secret/path substrings inside
    string values; it never touches the status enums, integer counts, exit_code,
    or the shape/length of the degraded list that this function reads, and it
    leaves bool(command) truthy. So re-deriving from the STORED (post-redaction)
    facts yields the identical headline the generator computed pre-redaction.
    """
    tests = facts.get("tests") or {}
    build = facts.get("build") or {}
    git = facts.get("git") or {}
    diff_nonempty = bool((git.get("diff") or {}).get("count"))

    sec = facts.get("security") or {}
    sec_high = bool(sec.get("ran") and (sec.get("high_active") or 0) > 0)
    fn = facts.get("functional") or {}
    fn_failed = bool(
        os.environ.get("LOKI_FV_GATE") == "1"
        and fn.get("ran")
        and fn.get("functional_status") == "failed"
    )
    execution = facts.get("execution") or {}
    execution_outcome = str(execution.get("outcome") or "").lower()
    failed_run_statuses = {
        "failed",
        "force_stopped",
        "inconclusive_spec_contradiction",
        "interrupted",
        "max_iterations_reached",
        "max_retries_exceeded",
        "paused",
        "policy_blocked",
        "provider_deadline_partial_mutation",
    }
    execution_failed = bool(
        execution.get("terminated")
        or execution.get("exit_code") not in (None, 0)
        or str(execution.get("run_status") or "").lower() in failed_run_statuses
        or (
            execution_outcome
            and execution_outcome not in ("complete", "completed", "success")
        )
    )
    any_failed = (
        execution_failed
        or tests.get("status") == "failed"
        or build.get("status") == "failed"
        or any(g.get("status") == "failed"
               for g in (facts.get("quality_gates") or [])
               if _is_exogenous(g))
        or sec_high
        or fn_failed
        or bool((facts.get("tests_integrity") or {}).get("weakened"))
    )
    if any_failed:
        return "NOT VERIFIED"

    tests_verified = (
        tests.get("status") == "verified"
        and bool(tests.get("command"))
        and tests.get("exit_code") == 0
    )
    if tests_verified and not degraded and diff_nonempty:
        # S-113 mirror: a not_load_bearing ablation never yields VERIFIED.
        ablation = facts.get("ablation")
        if isinstance(ablation, dict) and ablation.get("status") == "not_load_bearing":
            return "VERIFIED WITH GAPS"
        return "VERIFIED"
    any_verified = (
        tests.get("status") == "verified"
        or build.get("status") == "verified"
        or any(g.get("status") == "passed"
               for g in (facts.get("quality_gates") or [])
               if _is_exogenous(g))
    )
    if any_verified and degraded:
        return "VERIFIED WITH GAPS"
    return "NOT VERIFIED"


# ---------------------------------------------------------------------------
# proof field extraction (schema v1.0 + v1.1 tolerant)
# ---------------------------------------------------------------------------

def _recorded_git_refs(proof):
    """Return (base_sha, head_sha) the receipt recorded, or (None, None).

    Prefers schema v1.1 facts.git.{base_sha,head_sha}. Schema v1.0 records no
    base sha, so this returns (None, None) there and the caller reports drift
    as unverifiable rather than passing it silently.
    """
    facts = proof.get("facts")
    if isinstance(facts, dict):
        git = facts.get("git")
        if isinstance(git, dict):
            base = git.get("base_sha")
            head = git.get("head_sha")
            return (str(base) if base else None,
                    str(head) if head else None)
    return None, None


def _recorded_diff_stat(proof):
    """Return the recorded {count, insertions, deletions}, schema-tolerant.

    v1.1 records facts.git.diff = {count, insertions, deletions, ...}.
    v1.0 records top-level files_changed = {count, insertions, deletions, ...}.
    Returns None if neither is present / usable.
    """
    facts = proof.get("facts")
    if isinstance(facts, dict):
        git = facts.get("git")
        if isinstance(git, dict) and isinstance(git.get("diff"), dict):
            d = git["diff"]
            return {
                "count": _to_int(d.get("count")),
                "insertions": _to_int(d.get("insertions")),
                "deletions": _to_int(d.get("deletions")),
            }
    fc = proof.get("files_changed")
    if isinstance(fc, dict):
        return {
            "count": _to_int(fc.get("count")),
            "insertions": _to_int(fc.get("insertions")),
            "deletions": _to_int(fc.get("deletions")),
        }
    return None


def _recorded_diff_sha256(proof):
    """Return facts.git.diff_sha256 if recorded (v1.1 only), else None."""
    facts = proof.get("facts")
    if isinstance(facts, dict):
        git = facts.get("git")
        if isinstance(git, dict):
            v = git.get("diff_sha256")
            if v:
                return str(v)
    return None


def _recorded_tree_sha256(proof):
    facts = proof.get("facts")
    if isinstance(facts, dict):
        git = facts.get("git")
        if isinstance(git, dict) and git.get("tree_sha256"):
            return str(git["tree_sha256"])
    value = proof.get("tree_sha256")
    return str(value) if value else None


def _recorded_degraded(proof):
    """Return the honesty.degraded list the generator disclosed, or []."""
    honesty = proof.get("honesty")
    if isinstance(honesty, dict):
        deg = honesty.get("degraded")
        if isinstance(deg, list):
            # Disabled-gate entries are appended by the generator AFTER it
            # computes the headline (v8.19.0), so they were never an input to
            # the recorded value. Re-deriving WITH them made an honest proof
            # look edited: on a run with security switched off the generator
            # recorded "VERIFIED" and this function re-derived "VERIFIED WITH
            # GAPS", and the mismatch is reported to the user as "the headline
            # was edited to misrepresent the facts".
            #
            # Accusing an honest receipt of forgery is the worst failure this
            # verifier can have, so the re-derivation must use exactly the list
            # the generator used: everything except the post-hoc gate entries.
            # Entries the generator appended AFTER computing the headline were
            # never an input to the recorded value, so re-deriving with them
            # makes an honest proof look edited. Keyed on the explicit
            # post_headline flag, not on a status string: the first version of
            # this filter matched status=="disabled" and broke the moment a
            # second post-headline entry arrived with a different status.
            # status=="disabled" is still honoured for proofs written by
            # v8.19.0-v8.19.2, which predate the flag.
            deg = [d for d in deg
                   if not (isinstance(d, dict)
                           and (d.get("post_headline") is True
                                or d.get("status") == "disabled"))]
            return [str(x) for x in deg]
    return []


def _recorded_degraded_raw(proof):
    """Return honesty.degraded EXACTLY as recorded (for headline re-derivation).

    _recorded_degraded coerces items to str for the report; _compute_headline
    only cares whether the list is empty, so we pass the raw list to preserve
    the generator's exact truthiness semantics.
    """
    honesty = proof.get("honesty")
    if isinstance(honesty, dict):
        deg = honesty.get("degraded")
        if isinstance(deg, list):
            # Disabled-gate entries are appended by the generator AFTER it
            # computes the headline (v8.19.0), so they were never an input to
            # the recorded value. Re-deriving WITH them made an honest proof
            # look edited: on a run with security switched off the generator
            # recorded "VERIFIED" and this function re-derived "VERIFIED WITH
            # GAPS", and the mismatch is reported to the user as "the headline
            # was edited to misrepresent the facts".
            #
            # Accusing an honest receipt of forgery is the worst failure this
            # verifier can have, so the re-derivation must use exactly the list
            # the generator used: everything except the post-hoc gate entries.
            # Entries the generator appended AFTER computing the headline were
            # never an input to the recorded value, so re-deriving with them
            # makes an honest proof look edited. Keyed on the explicit
            # post_headline flag, not on a status string: the first version of
            # this filter matched status=="disabled" and broke the moment a
            # second post-headline entry arrived with a different status.
            # status=="disabled" is still honoured for proofs written by
            # v8.19.0-v8.19.2, which predate the flag.
            deg = [d for d in deg
                   if not (isinstance(d, dict)
                           and (d.get("post_headline") is True
                                or d.get("status") == "disabled"))]
            return deg
    return []


def _recorded_headline(proof):
    """Return honesty.headline as recorded (stripped str), or None if absent."""
    honesty = proof.get("honesty")
    if isinstance(honesty, dict):
        h = honesty.get("headline")
        if isinstance(h, str) and h.strip():
            return h.strip()
    return None


# ---------------------------------------------------------------------------
# gpg
# ---------------------------------------------------------------------------

def _gpg_available():
    try:
        out = subprocess.run(["gpg", "--version"], capture_output=True,
                             text=True, timeout=10)
        return out.returncode == 0
    except Exception:
        return False


def _verify_gpg(canonical_bytes, signature):
    """Verify a detached signature over canonical_bytes.

    Returns True (good sig), False (bad sig / gpg failure), or "n/a" when no
    signature is present or gpg is unavailable.
    """
    if not signature:
        return "n/a"
    if not _gpg_available():
        return "n/a"
    import tempfile
    data_path = None
    sig_path = None
    try:
        with tempfile.NamedTemporaryFile(delete=False, suffix=".bin") as df:
            df.write(canonical_bytes)
            data_path = df.name
        sig_bytes = signature
        if isinstance(sig_bytes, str):
            sig_bytes = sig_bytes.encode("utf-8")
        with tempfile.NamedTemporaryFile(delete=False, suffix=".sig") as sf:
            sf.write(sig_bytes)
            sig_path = sf.name
        out = subprocess.run(
            ["gpg", "--verify", sig_path, data_path],
            capture_output=True, text=True, timeout=30,
        )
        return out.returncode == 0
    except Exception:
        return False
    finally:
        for p in (data_path, sig_path):
            if p:
                try:
                    os.unlink(p)
                except OSError:
                    pass


# ---------------------------------------------------------------------------
# the verifier
# ---------------------------------------------------------------------------

class ProofLoadError(Exception):
    """Raised for a missing file / malformed JSON / unusable proof shape."""


MAX_PROOF_DEPTH = 256  # mirrors MAX_RECEIPT_DEPTH in loki-ts verify_cmd.ts; real proofs are under 20 deep


def _too_deep(data):
    """Iterative nesting check, so every interpreter version gives the same answer."""
    stack = [(data, 1)]
    while stack:
        node, depth = stack.pop()
        if not isinstance(node, (dict, list)):
            continue
        if depth > MAX_PROOF_DEPTH:
            return True
        for child in (node.values() if isinstance(node, dict) else node):
            if isinstance(child, (dict, list)):
                stack.append((child, depth + 1))
    return False


def _load_proof(proof_path):
    if not os.path.isfile(proof_path):
        raise ProofLoadError("proof file not found: %s" % proof_path)
    try:
        with open(proof_path, "r") as f:
            data = json.load(f)
    except json.JSONDecodeError as exc:
        raise ProofLoadError("malformed JSON in %s: %s" % (proof_path, exc))
    except RecursionError:
        raise ProofLoadError("proof nested too deeply: %s" % proof_path)
    except OSError as exc:
        raise ProofLoadError("could not read %s: %s" % (proof_path, exc))
    if not isinstance(data, dict):
        raise ProofLoadError("proof root is not a JSON object: %s" % proof_path)
    if _too_deep(data):
        raise ProofLoadError("proof nested too deeply: %s" % proof_path)
    return data


def verify_integrity(proof):
    """Verify the receipt hash, signature, and recorded headline.

    This is the canonical in-memory integrity check shared by the CLI verifier
    and supervised execution binding. Repository drift is intentionally left to
    verify(), whose caller supplies the repository path.
    """
    result = {
        "hash_ok": False,
        "gpg_ok": "n/a",
        "generator_trusted": True,
        "headline_consistent": None,
        "degraded": _recorded_degraded(proof) if isinstance(proof, dict) else [],
        "reason": "",
        "reasons": [],
        "ok": False,
    }
    if not isinstance(proof, dict):
        result["reason"] = "proof root is not a JSON object"
        result["reasons"].append(result["reason"])
        return result

    verification = proof.get("verification")
    if not isinstance(verification, dict) or not verification.get("hash"):
        result["reason"] = "no verification.hash recorded; cannot prove integrity"
        result["reasons"].append(
            "integrity hash missing: the receipt records no verification.hash, "
            "so there is nothing to re-compute against and tampering cannot be "
            "ruled out")
        return result

    unsigned = dict(proof)
    unsigned.pop("verification", None)
    canonical_bytes = _canonical(unsigned).encode("utf-8")
    recorded_hash = str(verification.get("hash"))
    recomputed = hashlib.sha256(canonical_bytes).hexdigest()
    result["hash_ok"] = recomputed == recorded_hash
    if not result["hash_ok"]:
        result["reason"] = (
            "integrity hash mismatch (proof.json was edited after signing)"
        )
        result["reasons"].append(
            "hash mismatch: recorded %s, computed %s -- proof.json was edited "
            "after it was written" % (recorded_hash, recomputed))

    result["gpg_ok"] = _verify_gpg(
        canonical_bytes, verification.get("gpg_signature")
    )
    result["generator_trusted"] = result["gpg_ok"] is not True
    if result["gpg_ok"] is False:
        result["reasons"].append(
            "gpg signature verification failed: a signature is recorded but "
            "gpg could not verify it against the canonical receipt bytes")

    recorded_headline = _recorded_headline(proof)
    facts = proof.get("facts")
    if recorded_headline is not None and isinstance(facts, dict):
        derived = _compute_headline(facts, _recorded_degraded_raw(proof))
        result["headline_consistent"] = derived == recorded_headline
        if not result["headline_consistent"]:
            _headline_reason = (
                "honesty.headline (%r) disagrees with the headline re-derived "
                "from the recorded facts (%r); the headline was edited to "
                "misrepresent the facts" % (recorded_headline, derived)
            )
            if not result["reason"]:
                result["reason"] = _headline_reason
            result["reasons"].append(_headline_reason)

    # COST COHERENCE. The receipt is the product's trust artifact, and the
    # verifier checked hashes, diffs, gates and the headline -- but never cost.
    # A receipt could therefore claim ANY cost, $0.00 or $10,000, and
    # `loki proof verify` would still pass it.
    #
    # That was not hypothetical. A real FireLater receipt shipped
    # {"usd": 0.0, ..., "available": true} -- a shareable document asserting the
    # run was FREE, because the collector keyed availability on a record file
    # existing rather than carrying data (fixed v8.52.0). The verifier could not
    # see it.
    #
    # This checks INTERNAL COHERENCE, which is what a verifier can honestly
    # assert: the receipt must not contradict itself. It deliberately does NOT
    # re-price the run -- that would require the token counts and price table at
    # verify time, and a verifier that guesses is worse than one that abstains.
    #
    # The incoherent shapes:
    #   available=True with every field zero/None -> claims measurement, has none
    #   available=False with a non-zero usd       -> claims unmeasured, shows a number
    #   usd present but no tokens at all          -> a cost from nowhere
    result["cost_coherent"] = None
    _cost = proof.get("cost") if isinstance(proof.get("cost"), dict) else None
    if _cost is not None:
        _avail = _cost.get("available")
        _usd = _cost.get("usd")
        _toks = [
            _cost.get(k) for k in
            ("input_tokens", "output_tokens", "cache_read_tokens", "cache_creation_tokens")
        ]
        _any_tok = any(isinstance(t, (int, float)) and t > 0 for t in _toks)
        _usd_pos = isinstance(_usd, (int, float)) and _usd > 0

        _bad = ""
        if _avail is True and not _any_tok and not _usd_pos:
            _bad = ("cost.available is true but every token count and usd is "
                    "zero or absent; the receipt claims a measurement it does "
                    "not have (an unmeasured run is unknown, not free)")
        elif _avail is False and (_usd_pos or _any_tok):
            _bad = ("cost.available is false but the receipt carries non-zero "
                    "cost or token values")
        elif _usd_pos and not _any_tok:
            _bad = ("cost.usd is non-zero but no tokens were recorded; the "
                    "cost has no basis in the receipt")

        result["cost_coherent"] = not _bad
        if _bad and not result["reason"]:
            result["reason"] = _bad
        # Keyed on cost_coherent, not on _bad: a mutation that forces the
        # verdict True must not keep emitting the explanation it contradicts.
        if result["cost_coherent"] is False:
            result["reasons"].append(
                "cost claim is incoherent: %s (unmeasured must read UNKNOWN, "
                "never $0.00)" % _bad)

    result["ok"] = bool(
        result["hash_ok"]
        and result["gpg_ok"] in (True, "n/a")
        and result["headline_consistent"] is not False
        and result["cost_coherent"] is not False
    )
    if result["ok"]:
        result["reason"] = ""
        result["reasons"] = []
    elif not result["reason"]:
        result["reason"] = (
            "gpg signature verification failed"
            if result["gpg_ok"] is False
            else "verification failed"
        )
    return result


def verify(proof_path, repo_dir="."):
    """Re-verify a proof.json against the repo.

    Returns a dict:
      {
        hash_ok:            bool                tamper check passed
        diff_drift:         bool | None         True=drift, False=match,
                                                 None=could not check
        diff_recheck:       {recorded, current} the two diff stats compared
        gpg_ok:             True | False | "n/a"  signature verdict
        generator_trusted:  bool                see note below
        headline_consistent: bool | None        see note below
        degraded:           [str]               honesty.degraded from the proof
        reason:             str                 why ok is False (when it is)
        reasons:            [str]               EVERY failed check, spelled out
        ok:                 bool                overall verdict
      }

    reason vs reasons: `reason` is the FIRST failure only (first-wins
    precedence, unchanged -- callers and tests depend on it). `reasons` lists
    every check that failed, so a receipt failing on both cost and drift says
    so instead of naming one. It is empty exactly when ok is True.

    `ok` = hash_ok AND diff_drift is False AND gpg_ok in (True, "n/a")
           AND headline_consistent is not False.
    Note: diff_drift None (unverifiable) makes ok False, by design -- we never
    report "verified" when the central fact could not be re-checked.

    generator_trusted: True on the UNSIGNED path (gpg_ok != True), False when a
    valid signature is present (gpg_ok is True). On the unsigned path the facts
    are taken at face value; neutral non-forgeability is NOT guaranteed. This
    field exists so the report can state that honestly even when ok is True (at
    which point `reason` is cleared).

    headline_consistent: defense-in-depth. We re-derive the honesty headline
    from the RECORDED facts (same logic as proof-generator._compute_headline)
    and compare it to the stored honesty.headline. False means an INCONSISTENT
    edit -- e.g. the headline was flipped to VERIFIED while the facts still say
    not_run. That catches a careless/partial forgery. It does NOT catch a
    CONSISTENT forger who rewrites both the facts AND the headline to a matching
    lie and recomputes the integrity hash: on the unsigned path that still
    passes (generator_trusted stays True). None means we could not re-derive
    (no recorded headline, or no facts to derive from) -- not a failure.
    """
    proof = _load_proof(proof_path)

    integrity = verify_integrity(proof)
    result = {
        **integrity,
        "reasons": list(integrity.get("reasons") or []),
        "diff_drift": None,
        "diff_recheck": {"recorded": None, "current": None},
        "tree_drift": None,
        "tree_recheck": {"recorded": None, "current": None},
        "ok": False,
    }

    if not integrity["hash_ok"] and not (
        isinstance(proof.get("verification"), dict)
        and proof["verification"].get("hash")
    ):
        return result

    # ----- 2. DRIFT CHECK --------------------------------------------------
    recorded_stat = _recorded_diff_stat(proof)
    result["diff_recheck"]["recorded"] = recorded_stat

    base_sha, head_sha = _recorded_git_refs(proof)

    if not _is_git_repo(repo_dir):
        result["diff_drift"] = None
        if not result["reason"]:
            result["reason"] = ("could not check drift: repo_dir is not a git "
                                "work tree; drift unverifiable")
        result["reasons"].append(
            "could not check drift: %r is not a git work tree, so the recorded "
            "diff cannot be re-derived (re-run from the repository the receipt "
            "was generated in)" % repo_dir)
    elif not base_sha:
        # Schema v1.0 (or a v1.1 proof missing base_sha): no recorded base ref,
        # so the diff cannot be re-derived. Report honestly, do NOT pass.
        result["diff_drift"] = None
        if not result["reason"]:
            result["reason"] = ("could not check drift: base ref unresolvable "
                                "(no recorded base_sha; drift unverifiable)")
        result["reasons"].append(
            "could not check drift: the receipt records no base_sha, so there "
            "is no starting point to re-derive the diff from (schema v1.0 "
            "receipt)")
    elif not _rev_resolvable(repo_dir, base_sha):
        result["diff_drift"] = None
        if not result["reason"]:
            result["reason"] = ("could not check drift: base ref unresolvable "
                                "(%s not found in repo; drift unverifiable)"
                                % base_sha)
        result["reasons"].append(
            "could not check drift: recorded base ref %s is not present in "
            "this repository (fetch the branch, or verify against the repo "
            "the receipt was generated in)" % base_sha)
    else:
        # Drift answers "does this receipt still describe the CURRENT branch
        # state". A receipt is for verifying the work as it stands now, so we
        # diff base..live-HEAD: a new commit since the receipt was generated is
        # genuine drift (the receipt no longer matches the branch). The recorded
        # head_sha is used for the tamper/hash check, not here. (The integrity
        # hash already proves the receipt's own bytes are unedited; drift proves
        # the recorded FACTS still match the repo.)
        head_ref = "HEAD"
        current_stat = _numstat(repo_dir, base_sha, head_ref)
        result["diff_recheck"]["current"] = current_stat

        if current_stat is None:
            result["diff_drift"] = None
            if not result["reason"]:
                result["reason"] = ("could not check drift: git diff could not "
                                    "be computed; drift unverifiable")
            result["reasons"].append(
                "could not check drift: git diff %s..HEAD could not be "
                "computed" % base_sha)
        else:
            drift = False
            if recorded_stat is not None:
                drift = (
                    recorded_stat.get("count") != current_stat.get("count")
                    or recorded_stat.get("insertions") != current_stat.get("insertions")
                    or recorded_stat.get("deletions") != current_stat.get("deletions")
                )
            else:
                # We can re-derive the diff but the receipt recorded no stat to
                # compare against -- cannot confirm the facts match.
                result["diff_drift"] = None
                if not result["reason"]:
                    result["reason"] = ("could not check drift: no recorded "
                                        "diff stat to compare; drift "
                                        "unverifiable")
                result["reasons"].append(
                    "could not check drift: the repository diff was "
                    "re-derived, but the receipt recorded no diff stat to "
                    "compare it against")

            # diff_sha256: a stronger content check than the counts. Only when
            # the receipt recorded one (v1.1).
            recorded_dsha = _recorded_diff_sha256(proof)
            if result["diff_drift"] is not False and recorded_stat is not None:
                # only evaluate sha when we are still in the comparable branch
                pass
            if recorded_dsha is not None and current_stat is not None:
                # Recompute the SAME canonical stat-hash the generator wrote
                # (proof-generator._diff_sha256), NOT a hash of the patch text.
                cur_dsha = _diff_sha256_from_stat(current_stat)
                result["diff_recheck"]["current_diff_sha256"] = cur_dsha
                result["diff_recheck"]["recorded_diff_sha256"] = recorded_dsha
                if cur_dsha != recorded_dsha:
                    drift = True

            if recorded_stat is not None:
                result["diff_drift"] = drift
                if drift and not result["reason"]:
                    result["reason"] = "recorded diff no longer matches the repo (drift detected)"
                if drift:
                    result["reasons"].append(
                        "diff drift: the receipt recorded %s files / +%s / -%s, "
                        "the repository now has %s files / +%s / -%s -- the "
                        "branch changed after the receipt was generated" % (
                            recorded_stat.get("count"),
                            recorded_stat.get("insertions"),
                            recorded_stat.get("deletions"),
                            current_stat.get("count"),
                            current_stat.get("insertions"),
                            current_stat.get("deletions")))

    recorded_tree = _recorded_tree_sha256(proof)
    result["tree_recheck"]["recorded"] = recorded_tree
    if recorded_tree:
        current_tree = compute_tree_digest(repo_dir)
        result["tree_recheck"]["current"] = current_tree or None
        if not current_tree:
            if not result["reason"]:
                result["reason"] = "final workspace tree could not be re-derived"
            result["reasons"].append(
                "workspace tree unverifiable: the receipt records a final tree "
                "digest, but the current workspace tree could not be re-derived")
        else:
            result["tree_drift"] = current_tree != recorded_tree
            if result["tree_drift"] and not result["reason"]:
                result["reason"] = "recorded final workspace tree no longer matches the repo"
            if result["tree_drift"]:
                result["reasons"].append(
                    "workspace tree drift: recorded %s, computed %s -- the "
                    "working tree changed after the receipt was generated" % (
                        recorded_tree, current_tree))

    # ----- schema version --------------------------------------------------
    # Folded into the verdict rather than raised, so every existing caller
    # inherits it through reason/reasons/ok with no signature change. ANDed in
    # below: an unsupported schema cannot be rescued by a passing hash, because
    # the hash only proves the bytes are unedited -- not that these rules are
    # the right ones to judge them by.
    schema_reason = check_schema_version(proof)
    result["schema_version"] = proof.get("schema_version")
    result["schema_supported"] = schema_reason is None
    if schema_reason:
        result["reasons"].append(schema_reason)

    # ----- overall verdict -------------------------------------------------
    result["ok"] = bool(
        integrity["ok"]
        and result["diff_drift"] is False
        and (not recorded_tree or result["tree_drift"] is False)
        and schema_reason is None
    )
    if result["ok"]:
        result["reason"] = ""
        result["reasons"] = []
    else:
        if not result["reason"]:
            if result["gpg_ok"] is False:
                result["reason"] = "gpg signature verification failed"
            else:
                result["reason"] = "verification failed"
        # A failed verdict with no explanation is the bug this list exists to
        # fix, so never emit one. Reaching here means a check failed without a
        # matching append -- say so, rather than printing nothing.
        if not result["reasons"]:
            result["reasons"].append(result["reason"])
    return result


# ---------------------------------------------------------------------------
# CLI shim (mirrors dashboard/audit.py _unified_cli style)
# ---------------------------------------------------------------------------

def drift_unverifiable(result):
    """True iff every check that ran passed and drift alone could not be
    re-derived (not a git tree, no base_sha, an unresolvable base ref, or the
    diff/tree could not be recomputed) -- the exit-2 "could not check" case
    from docs/exit-codes.md, distinct from a genuine tamper/drift failure.

    Fail-safe direction: this is an ALLOWLIST, not a check on `diff_drift is
    None` alone. `diff_drift` (and `tree_drift`) can be None for reasons OTHER
    than "unmeasurable" -- e.g. an early return on a missing/mismatched
    integrity hash never reaches the drift block at all, leaving diff_drift at
    its initial None while the receipt is genuinely tampered. Requiring every
    OTHER check to have passed before honoring a None here keeps a real
    failure from being laundered into "could not check". Any check added
    later that is not explicitly listed here defaults to exit 1, never 2.

    Known ceiling (not a new regression): this allowlist only covers a
    genuinely unmeasurable check. A forger who re-hashes the receipt after
    stripping base_sha, tree_sha256, and the diff stat produces a receipt
    that passes hash_ok and every other listed check, then reaches this
    function with the same unresolvable-drift signature as an honest
    outside-the-repo verification -- so it also exits 2 ("could not check"),
    not 1 ("failed"). `ok` stays False either way, so nothing here reports
    VERIFIED; the ceiling is only that a deliberately stripped receipt and an
    honestly unverifiable one are not distinguished from each other.
    """
    if result.get("ok"):
        return False
    if not result.get("hash_ok"):
        return False
    if result.get("gpg_ok") not in (True, "n/a"):
        return False
    if result.get("headline_consistent") is False:
        return False
    if result.get("cost_coherent") is False:
        return False
    if result.get("schema_supported") is not True:
        return False
    if result.get("diff_drift") is True:
        return False
    if result.get("tree_drift") is True:
        return False
    # tree_drift is None also means "no tree was recorded to check" (not
    # applicable), which is not itself a reason to report exit 2 -- only count
    # it as unmeasured when a tree digest was actually recorded.
    tree_unmeasured = (
        bool(result.get("tree_recheck", {}).get("recorded"))
        and result.get("tree_drift") is None
    )
    return result.get("diff_drift") is None or tree_unmeasured


def render_reasons(result):
    """Render a verdict as human-readable lines.

    The JSON report is the machine surface; this is the one a person reads.
    A passing receipt renders the verdict alone -- never a fabricated reason.
    """
    if result.get("ok"):
        header = "VERIFIED"
    elif drift_unverifiable(result):
        header = "COULD NOT CHECK"
    else:
        header = "FAILED"
    lines = [header]
    for reason in (result.get("reasons") or []):
        lines.append("  - %s" % reason)
    return "\n".join(lines)


def _cli(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] in ("-h", "--help"):
        print(json.dumps(
            {"error":
             "usage: proof-verify.py [--human] <proof.json> [repo_dir]"}))
        return 2
    # Flags are stripped BEFORE positional parsing: proof.ts pipes this
    # command's stdout through verbatim, so --human must not shift repo_dir.
    if argv[0] in ("label", "summary", "json"):
        return _vr_cli(argv)
    human = "--human" in argv
    argv = [a for a in argv if a != "--human"]
    if not argv:
        print(json.dumps(
            {"error":
             "usage: proof-verify.py [--human] <proof.json> [repo_dir]"}))
        return 2
    proof_path = argv[0]
    repo_dir = argv[1] if len(argv) > 1 else "."
    try:
        result = verify(proof_path, repo_dir)
    except ProofLoadError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 2
    except Exception as exc:  # defensive: never a traceback-as-UX
        print(json.dumps({"ok": False, "error": "verify failed: %s" % exc}))
        return 2
    # Additive: the three-property record (integrity / execution validity /
    # requirement coverage). Existing fields are untouched.
    vrec = None
    try:
        proof_dir = os.path.dirname(os.path.abspath(proof_path))
        vrec = build_for_proof(
            _load_proof(proof_path), repo_dir=repo_dir,
            loki_dir=os.path.dirname(os.path.dirname(proof_dir)),
            record_path=proof_path)
        result["verification"] = vrec
    except Exception as exc:  # never a traceback-as-UX
        result["verification"] = {"error": "verification record unavailable: %s" % exc}
    if human:
        print(render_reasons(result))
        if vrec is not None:
            print("")
            print(render_compact(vrec))
    else:
        print(json.dumps(result, indent=2))
    if result.get("ok"):
        return 0
    if drift_unverifiable(result):
        # An inability to measure drift is not evidence of tampering (BACKLOG
        # 31 / docs/exit-codes.md: 2 = could not check, never 1 = failed).
        return 2
    return 1


# ===========================================================================
# Verification record: what an outcome record proves, as three separate
# properties (formerly autonomy/lib/verification_record.py; contract in
# docs/PROOF-PASSPORT.md, "Verification record").
#
#   (a) integrity: the record's hash (and signature, when checkable here).
#   (b) execution validity: the git revision (sha plus dirty flag) and
#       environment the checks ran against; a HEAD/tree mismatch is STALE.
#   (c) requirement coverage: <loki_dir>/state/requirements-map.json when
#       present. Absence is "not recorded", never "covered".
# Per-check status is passed, failed, skipped, not_run or stale. The label never
# reads as a bare pass when any check did not run. Used by verify.sh (evidence
# "verification" block), `loki proof show`, `loki proof verify`, proof.ts and
# proof-generator.py. CLI: proof-verify.py <label|summary|json> <file>.
# ===========================================================================

SCHEMA_VERSION = "1.0"

PASSED, FAILED, SKIPPED, NOT_RUN, STALE = "passed", "failed", "skipped", "not_run", "stale"
CHECK_STATUSES = (PASSED, FAILED, SKIPPED, NOT_RUN, STALE)

_PASS_WORDS = {"pass", "passed", "verified", "ok", "proven", "success", "completed"}
_FAIL_WORDS = {"fail", "failed", "blocked", "weakened", "error", "findings"}
_SKIP_WORDS = {"skipped", "disabled", "not_applicable", "n/a"}

# Single definition of "a test file"; proof-generator reads it via _PV.
_TEST_FILE = re.compile(
    r"(^|/)(tests?|__tests__|spec|specs)/|\.(test|spec)\.[\w]+$"
    r"|(^|/)test_[^/]*\.py$|_test\.(py|go|rs)$|(^|/)conftest\.py$")


def normalize_status(raw):
    """Map any recorded status word to one of CHECK_STATUSES.

    Unknown, empty and inconclusive all read not_run: a check that did not
    reach a conclusion has not run to completion, and must not read as passed.
    """
    s = str(raw if raw is not None else "").strip().lower().replace("-", "_")
    if s in _PASS_WORDS:
        return PASSED
    if s in _FAIL_WORDS:
        return FAILED
    if s in _SKIP_WORDS:
        return SKIPPED
    if s == STALE:
        return STALE
    return NOT_RUN


# ---------------------------------------------------------------------------
# git and environment helpers (explicit minimal env, bounded time)
# ---------------------------------------------------------------------------

def _scoped_env():
    keep = ("PATH", "HOME", "LANG", "LC_ALL", "TMPDIR", "SYSTEMROOT")
    env = {k: os.environ[k] for k in keep if k in os.environ}
    env["GIT_TERMINAL_PROMPT"] = "0"
    return env


def _run(argv, cwd=None, timeout=10):
    try:
        r = subprocess.run(argv, cwd=cwd, capture_output=True, text=True,
                           timeout=timeout, env=_scoped_env())
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if r.returncode != 0:
        return None
    return r.stdout


def _vr_git_args(repo, args):
    """Verification-record git call: scoped env, short timeout, raw paths."""
    return _git(repo or ".", args, timeout=10, env=_scoped_env(),
                config=("core.quotePath=false",))


def git_head(repo):
    out = _vr_git_args(repo, ["rev-parse", "HEAD"])
    return out.strip() if out and out.strip() else ""


def _sparse_included(repo, paths):
    """Set of `paths` git's own sparse matcher includes; None when git cannot answer.

    One `git sparse-checkout check-rules` call for the whole batch: it echoes
    the paths the patterns include, for cone, non-cone and negation alike.
    Known limit: a .git directory writable by the subject can drop paths from
    info/sparse-checkout. That hole predates this check (core.sparseCheckout=true
    alone was enough).
    """
    enc = [p.encode("utf-8", "surrogateescape") for p in paths]
    try:
        r = subprocess.run(
            ["git", "-C", repo or ".", "sparse-checkout", "check-rules", "-z"],
            input=b"".join(e + b"\0" for e in enc),
            capture_output=True, timeout=60, env=_scoped_env())
    except (OSError, subprocess.SubprocessError, ValueError):
        return None
    if r.returncode != 0:
        return None
    out = set(r.stdout.split(b"\0"))
    return set(p for p, e in zip(paths, enc) if e in out)


def git_dirty(repo):
    """True/False, or None when git cannot answer. .loki/ is excluded: the
    verifier writes its own artifacts there."""
    out = _vr_git_args(repo, ["status", "--porcelain", "--untracked-files=all",
                                "--no-renames", "--ignore-submodules=none"])
    if out is None:
        return None
    for line in out.splitlines():
        path = line[3:] if len(line) > 3 else line
        if path.startswith('"'):
            path = path.strip('"')
        if not (path.startswith(".loki/") or path == ".loki"):
            return True
    # A skip-worktree (S/s) or assume-unchanged (lowercase tag) flag hides edits
    # from status. A flagged path is dirty only when its content differs from
    # the index; a skip-worktree path absent on disk is sparse-excluded (clean).
    flagged = _vr_git_args(repo, ["ls-files", "-v", "-z"])
    if flagged is None:
        return None
    cand = []
    for ent in flagged.split("\0"):
        tag, path = ent[:1], ent[2:]
        if not path or path.startswith(".loki/"):
            continue
        if tag in ("S", "s") or tag.islower():
            cand.append((tag in ("S", "s"), path))
    if not cand:
        return False
    staged = _vr_git_args(repo, ["ls-files", "-s", "-z"])
    if staged is None:
        return None
    blobs = {}
    for ent in staged.split("\0"):
        meta, _, p = ent.partition("\t")
        f = meta.split()
        if len(f) == 3 and f[2] == "0":
            blobs[p] = (f[0], f[1])
    sparse = (_vr_git_args(repo, ["config", "--bool", "core.sparseCheckout"]) or "").strip() == "true"
    root = repo or "."
    bad = None
    todo = []
    sparse_missing = []
    for skip, path in cand:
        full = os.path.join(root, path)
        mode, want = blobs.get(path, ("", ""))
        if not os.path.lexists(full):
            if skip and sparse:
                # Decided after the loop in one batched git call: clean only when
                # git's sparse patterns exclude the path. An in-cone path flagged
                # by hand and deleted is a real deletion; fail closed otherwise.
                sparse_missing.append(path)
                continue
            bad = (skip, path)
            break
        if mode == "160000":
            continue
        if os.path.islink(full):
            data = os.readlink(full).encode("utf-8", "surrogateescape")
            if hashlib.sha1(b"blob %d\0" % len(data) + data).hexdigest() != want:
                bad = (skip, path)
                break
            continue
        todo.append((skip, path))
    if sparse_missing and not bad:
        included = _sparse_included(repo, sparse_missing)
        for path in sparse_missing:
            if included is None or path in included:
                bad = (True, path)
                break
    for i in range(0, len(todo), 200):
        if bad:
            break
        chunk = todo[i:i + 200]
        out = _vr_git_args(repo, ["hash-object", "--"] + [p for _, p in chunk])
        if out is None:
            return None
        miss = [(s, p) for (s, p), h in zip(chunk, out.split())
                if h != blobs.get(p, ("", ""))[1]]
        if miss:
            # Identical raw bytes mean clean (CRLF in the index plus autocrlf).
            # The clean filter is not idempotent: the index may hold unfiltered
            # bytes that a filtered hash of the worktree file never reproduces,
            # so the filtered hash alone would call such a file dirty.
            raw = _vr_git_args(repo, ["hash-object", "--no-filters", "--"] + [p for _, p in miss])
            if raw is None:
                return None
            for (skip, path), h in zip(miss, raw.split()):
                if h != blobs.get(path, ("", ""))[1]:
                    bad = (skip, path)
                    break
    if bad:
        skip, path = bad
        kind, fix = (("skip-worktree", "--no-skip-worktree") if skip
                     else ("assume-unchanged", "--no-assume-unchanged"))
        sys.stderr.write("dirty: %s is flagged %s and differs from the index, which hides edits from the proof. "
                         "Run: git update-index %s -- %s\n" % (path, kind, fix, path))
        return True
    return False


def _tool_version(argv):
    out = _run(argv, timeout=3)
    if not out:
        return None
    line = out.strip().splitlines()[0] if out.strip() else ""
    return line[:60] or None


def capture_environment():
    """Measured, not assumed: only what this process can read right now."""
    env = {
        "os": "%s %s" % (platform.system(), platform.release()),
        "machine": platform.machine(),
        "python": platform.python_version(),
    }
    for key, argv in (("node", ["node", "--version"]),
                      ("bun", ["bun", "--version"]),
                      ("git", ["git", "--version"])):
        v = _tool_version(argv)
        if v:
            env[key] = v
    return env


def _tree_digest(repo):
    try:
        return compute_tree_digest(repo) or None
    except Exception:
        return None


# ---------------------------------------------------------------------------
# (a) integrity
# ---------------------------------------------------------------------------

def integrity_for_proof(proof):
    try:
        res = verify_integrity(proof)
    except Exception as exc:  # never a traceback-as-UX
        return {"status": "unchecked", "hash_ok": None, "signature": "unchecked",
                "detail": "integrity check could not run: %s" % exc}
    verification = proof.get("verification") if isinstance(proof, dict) else None
    verification = verification if isinstance(verification, dict) else {}
    if not verification.get("hash"):
        status = "not_recorded"
    elif res.get("hash_ok") and res.get("gpg_ok") in (True, "n/a") \
            and res.get("headline_consistent") is not False \
            and res.get("cost_coherent") is not False:
        status = "valid"
    else:
        status = "invalid"
    gpg = res.get("gpg_ok")
    sig = "gpg verified" if gpg is True else "gpg FAILED" if gpg is False else None
    if sig is None:
        sig = ("ed25519 attestation present (not checked here; use loki proof "
               "verify --jwks)" if verification.get("attestation")
               or verification.get("seal") else "none")
    return {
        "status": status,
        "hash_ok": bool(res.get("hash_ok")),
        "signature": sig,
        "detail": "; ".join(res.get("reasons") or []) or "sha256 of canonical bytes matches",
    }


def integrity_for_evidence(doc):
    return {"status": "not_recorded", "hash_ok": None, "signature": "none",
            "detail": "evidence.json carries no hash or signature"}


# ---------------------------------------------------------------------------
# per-check extraction
# ---------------------------------------------------------------------------

def checks_from_proof(proof):
    facts = proof.get("facts") if isinstance(proof, dict) else None
    if not isinstance(facts, dict):
        return []
    out = []

    def add(cid, status, detail=""):
        out.append({"id": cid, "status": status, "detail": detail})

    tests = facts.get("tests") or {}
    add("tests", normalize_status(tests.get("status")),
        "exit_code=%s" % tests.get("exit_code") if tests.get("command") else "no test command recorded")
    build = facts.get("build") or {}
    add("build", normalize_status(build.get("status")),
        "" if build.get("ran") else "build not run")
    for g in facts.get("quality_gates") or []:
        if isinstance(g, dict) and g.get("name"):
            add(str(g["name"]), normalize_status(g.get("status")),
                "provenance=%s" % g.get("provenance") if g.get("provenance") else "")
    sec = facts.get("security") or {}
    if sec.get("ran"):
        add("security", FAILED if (sec.get("high_active") or 0) > 0 else PASSED,
            "%s active HIGH finding(s)" % (sec.get("high_active") or 0))
    else:
        add("security", NOT_RUN, "security scan did not run")
    fn = facts.get("functional") or {}
    if isinstance(fn, dict) and fn:
        add("functional", normalize_status(fn.get("functional_status")) if fn.get("ran") else NOT_RUN, "")
    ti = facts.get("tests_integrity") or {}
    if ti.get("weakened"):
        add("tests_integrity", FAILED, "; ".join(ti["weakened"])[:200])
    return out


def checks_from_evidence(doc):
    out = []
    for g in (doc.get("deterministic_gates") or []) if isinstance(doc, dict) else []:
        if isinstance(g, dict) and g.get("gate"):
            out.append({"id": str(g["gate"]), "status": normalize_status(g.get("status")),
                        "detail": str(g.get("summary") or "")})
    return out


# ---------------------------------------------------------------------------
# (c) requirement coverage
# ---------------------------------------------------------------------------

def read_requirements(loki_dir, checks):
    path = os.path.join(loki_dir or ".loki", "state", "requirements-map.json")
    if not os.path.isfile(path):
        return {"status": "not_recorded", "total": None, "covered": None,
                "uncovered": None, "uncovered_ids": [], "covered_but_check_not_passed": [],
                "detail": "no requirements map recorded; coverage is unknown, not zero"}
    try:
        with open(path, "r", encoding="utf-8") as fh:
            doc = json.load(fh)
        reqs = doc["requirements"]
        if not isinstance(reqs, list):
            raise ValueError("requirements is not a list")
    except (OSError, ValueError, KeyError, TypeError) as exc:
        return {"status": "unreadable", "total": None, "covered": None,
                "uncovered": None, "uncovered_ids": [], "covered_but_check_not_passed": [],
                "detail": "requirements map unreadable: %s" % exc}
    by_id = {c["id"]: c["status"] for c in checks}
    covered, uncovered_ids, weak = 0, [], []
    for r in reqs:
        r = r if isinstance(r, dict) else {}
        rid = str(r.get("id") or "?")
        if str(r.get("status") or "").lower() == "covered":
            covered += 1
            known = [by_id[c] for c in (r.get("checks") or []) if c in by_id]
            if known and any(s != PASSED for s in known):
                weak.append(rid)
        else:
            uncovered_ids.append(rid)
    return {"status": "recorded", "total": len(reqs), "covered": covered,
            "uncovered": len(uncovered_ids), "uncovered_ids": uncovered_ids,
            "covered_but_check_not_passed": weak, "detail": ""}


# ---------------------------------------------------------------------------
# implementer-modified tests
# ---------------------------------------------------------------------------

def modified_tests(repo, base, head=None):
    """Existing test files the change modified, deleted or renamed.

    Added test files are not listed: adding a test does not weaken one. Status
    is "unknown" when the diff cannot be derived, never an empty "none".
    """
    if not base:
        return {"status": "unknown", "files": [], "detail": "no base revision recorded"}
    args = ["diff", "--name-status", "-M", "-z", base]
    if head:
        args.append(head)
    out = _vr_git_args(repo, args + ["--"])
    if out is None:
        return {"status": "unknown", "files": [], "detail": "git diff could not be computed"}
    toks = out.split("\0")
    files, i = [], 0
    while i < len(toks) and toks[i]:
        st = toks[i][:1]
        if st in "RC" and i + 2 < len(toks):
            old, new, i = toks[i + 1], toks[i + 2], i + 3
        else:
            old = new = toks[i + 1] if i + 1 < len(toks) else ""
            i += 2
        if st in ("M", "D", "R", "T") and _TEST_FILE.search(old):
            files.append({"path": old, "change": {"M": "modified", "D": "deleted",
                                                  "R": "renamed", "T": "type-changed"}[st]})
    return {"status": "measured", "files": files, "detail": ""}


# ---------------------------------------------------------------------------
# (b) execution validity
# ---------------------------------------------------------------------------

def _short(sha):
    return (sha or "")[:7] or "none"


def execution_validity(recorded, repo_dir, environment=None):
    """Compare the recorded revision with the live one.

    recorded: {"head_sha", "dirty", "tree_sha256"} as stored with the record.
    status: fresh | stale | unknown. Unknown is never promoted to fresh.
    """
    cur_head = git_head(repo_dir)
    cur_dirty = git_dirty(repo_dir) if cur_head else None
    rec_head = recorded.get("head_sha") or ""
    rec_tree = recorded.get("tree_sha256") or ""
    result = {"status": "unknown", "reason": "", "recorded": dict(recorded),
              "current": {"head_sha": cur_head, "dirty": cur_dirty},
              "environment": environment or {}}
    if not rec_head:
        result["reason"] = "record stores no git revision, so freshness cannot be judged"
    elif not cur_head:
        result["reason"] = "current directory is not a git work tree, so freshness cannot be judged"
    elif rec_head != cur_head:
        result["status"] = "stale"
        result["reason"] = "HEAD moved: recorded %s, now %s" % (_short(rec_head), _short(cur_head))
    elif rec_tree:
        now_tree = _tree_digest(repo_dir)
        result["current"]["tree_sha256"] = now_tree
        if not now_tree:
            result["reason"] = "tree digest could not be recomputed"
        elif now_tree != rec_tree:
            result["status"] = "stale"
            result["reason"] = "working tree differs from the tree the checks ran against"
        else:
            result["status"] = "fresh"
    elif recorded.get("dirty") is False and cur_dirty is False:
        result["status"] = "fresh"
    elif recorded.get("dirty") is False and cur_dirty is True:
        result["status"] = "stale"
        result["reason"] = "working tree modified since the checks ran"
    else:
        result["reason"] = ("same HEAD, but the checks ran on a dirty tree and no tree "
                            "digest was recorded, so the tree cannot be compared")
    return result


# ---------------------------------------------------------------------------
# assembly and label
# ---------------------------------------------------------------------------

def _counts(checks):
    c = {s: 0 for s in CHECK_STATUSES}
    for ch in checks:
        c[ch["status"]] += 1
    c["total"] = len(checks)
    c["ran"] = c[PASSED] + c[FAILED]
    return c


def _names(checks, *statuses):
    return [c["id"] for c in checks if c["status"] in statuses]


def compute_label(base, integrity, execution, checks, counts, requirements, mod_tests, complete,
                  kind="proof"):
    base = (base or "").strip().upper()
    failed = _names(checks, FAILED)
    if integrity["status"] == "invalid":
        return "NOT VERIFIED (integrity failed: record was altered or is inconsistent)"
    if failed:
        return "NOT VERIFIED (failed: %s)" % ", ".join(failed)
    if not complete:
        return "INCOMPLETE (record has no usable check results)"
    if kind == "proof" and integrity["status"] != "valid":
        if integrity["status"] == "unchecked":
            return "NOT VERIFIED (integrity could not be checked)"
        return "NOT VERIFIED (integrity not provable: no hash recorded)"
    if base not in ("VERIFIED", "VERIFIED WITH GAPS"):
        return base or "NOT VERIFIED"
    if execution["status"] == "stale":
        return "STALE (%s; re-run the checks)" % execution["reason"]
    not_run = _names(checks, NOT_RUN, SKIPPED, STALE)
    parts = []
    if kind != "proof" and integrity["status"] != "valid":
        parts.append("integrity not recorded")
    if not_run:
        parts.append("%d of %d checks ran; not run: %s" % (
            counts["ran"], counts["total"], ", ".join(not_run)))
    if base == "VERIFIED WITH GAPS" and not not_run:
        parts.append("recorded gaps")
    if requirements["status"] == "recorded" and requirements["uncovered"]:
        parts.append("%d requirement(s) uncovered" % requirements["uncovered"])
    if requirements.get("covered_but_check_not_passed"):
        parts.append("covered by a check that did not pass: %s" %
                     ", ".join(requirements["covered_but_check_not_passed"]))
    if mod_tests["files"]:
        parts.append("%d existing test file(s) modified" % len(mod_tests["files"]))
    if execution["status"] == "unknown":
        parts.append("revision freshness unknown")
    if parts:
        return "VERIFIED (scoped: %s)" % "; ".join(parts)
    return "VERIFIED"


def _assemble(kind, base, integrity, execution, checks, requirements, mod_tests,
              complete, record_path):
    if execution["status"] == "stale":
        for c in checks:
            if c["status"] == PASSED:
                c["status"] = STALE
    counts = _counts(checks)
    # Label uses pre-stale statuses for "not run" names: recompute from the
    # current list, where stale checks are named as not run on a stale record.
    label = compute_label(base, integrity, execution, checks, counts,
                          requirements, mod_tests, complete, kind)
    return {
        "schema_version": SCHEMA_VERSION,
        "kind": kind,
        "label": label,
        "base_verdict": base,
        "integrity": integrity,
        "execution": execution,
        "requirements": requirements,
        "checks": checks,
        "counts": counts,
        "modified_tests": mod_tests,
        "complete": complete,
        "record_path": record_path,
    }


def build_for_proof(proof, repo_dir=".", loki_dir=".loki", record_path=""):
    proof = proof if isinstance(proof, dict) else {}
    facts = proof.get("facts") if isinstance(proof.get("facts"), dict) else {}
    git = facts.get("git") if isinstance(facts.get("git"), dict) else {}
    recorded = {"head_sha": git.get("head_sha") or "", "dirty": git.get("dirty"),
                "tree_sha256": git.get("tree_sha256") or ""}
    env = facts.get("environment") if isinstance(facts.get("environment"), dict) else {}
    checks = checks_from_proof(proof)
    base = str((proof.get("honesty") or {}).get("headline") or "")
    complete = bool(facts) and bool(base)
    mod = modified_tests(repo_dir, git.get("base_sha") or "")
    if mod["status"] == "unknown" and isinstance(facts.get("tests_integrity"), dict):
        weak = [w for w in facts["tests_integrity"].get("weakened") or []
                if str(w).startswith("test file")]
        if weak:
            mod = {"status": "measured", "files": [{"path": w, "change": "recorded"} for w in weak],
                   "detail": "from the receipt's tests_integrity"}
    return _assemble("proof", base, integrity_for_proof(proof),
                     execution_validity(recorded, repo_dir, env), checks,
                     read_requirements(loki_dir, checks), mod, complete, record_path)


def build_for_evidence(doc, repo_dir=".", loki_dir=".loki", record_path="", fresh_capture=False):
    """Build the record for an evidence.json document.

    fresh_capture=True is the emit-time call: the checks just ran here, so the
    revision and environment are captured from the live tree. Otherwise the
    revision recorded in doc["verification"] (or doc["subject"]) is compared
    with the live tree.
    """
    doc = doc if isinstance(doc, dict) else {}
    subject = doc.get("subject") if isinstance(doc.get("subject"), dict) else {}
    prior = doc.get("verification") if isinstance(doc.get("verification"), dict) else {}
    checks = checks_from_evidence(doc)
    base = str(doc.get("verdict") or "")
    complete = bool(checks) and bool(base)
    if fresh_capture:
        recorded = {"head_sha": subject.get("head_sha") or git_head(repo_dir),
                    "dirty": not subject.get("worktree_clean_at_grade", False),
                    "tree_sha256": _tree_digest(repo_dir) or ""}
        env = capture_environment()
    else:
        rec = (prior.get("execution") or {}).get("recorded") or {}
        recorded = {"head_sha": rec.get("head_sha") or subject.get("head_sha") or "",
                    "dirty": rec.get("dirty") if "dirty" in rec
                    else (not subject.get("worktree_clean_at_grade", False)),
                    "tree_sha256": rec.get("tree_sha256") or ""}
        env = (prior.get("execution") or {}).get("environment") or {}
    mod = modified_tests(repo_dir, subject.get("merge_base_sha") or "",
                         subject.get("head_sha") or None)
    return _assemble("evidence", base, integrity_for_evidence(doc),
                     execution_validity(recorded, repo_dir, env), checks,
                     read_requirements(loki_dir, checks), mod, complete, record_path)


# ---------------------------------------------------------------------------
# compact reviewer summary
# ---------------------------------------------------------------------------

def _list(items, limit=4):
    items = list(items)
    shown = ", ".join(items[:limit])
    return shown + (" (+%d more)" % (len(items) - limit) if len(items) > limit else "")


def render_compact(rec):
    ex, integ, req, cnt = rec["execution"], rec["integrity"], rec["requirements"], rec["counts"]
    cur, recd = ex["current"], ex["recorded"]
    dirty = {True: "dirty", False: "clean", None: "dirty flag unknown"}[recd.get("dirty")]
    lines = [rec["label"]]
    if ex["status"] == "fresh":
        lines.append("revision: %s (%s), fresh: HEAD and tree match" % (_short(recd.get("head_sha")), dirty))
    elif ex["status"] == "stale":
        lines.append("revision: %s (%s), STALE: %s" % (_short(recd.get("head_sha")), dirty, ex["reason"]))
    else:
        lines.append("revision: %s (%s), freshness unknown: %s" % (
            _short(recd.get("head_sha")), dirty, ex["reason"]))
    env = ex.get("environment") or {}
    lines.append("environment: %s" % (", ".join("%s %s" % (k, v) for k, v in env.items())
                                      if env else "not recorded"))
    lines.append("integrity: %s (%s)" % (integ["status"], integ["signature"]))
    lines.append("checks: %d passed, %d failed, %d skipped, %d not run, %d stale (of %d)" % (
        cnt[PASSED], cnt[FAILED], cnt[SKIPPED], cnt[NOT_RUN], cnt[STALE], cnt["total"]))
    if rec["checks"]:
        bad = _names(rec["checks"], FAILED, NOT_RUN, SKIPPED, STALE)
        if bad:
            lines.append("  not passed: %s" % _list(bad, 6))
    if req["status"] == "recorded":
        extra = " (uncovered: %s)" % _list(req["uncovered_ids"]) if req["uncovered"] else ""
        lines.append("requirements: %d covered, %d uncovered%s" % (req["covered"], req["uncovered"], extra))
    else:
        lines.append("requirements: %s" % req["status"].replace("_", " "))
    mt = rec["modified_tests"]
    if mt["status"] == "unknown":
        lines.append("modified tests: unknown (%s)" % mt["detail"])
    elif mt["files"]:
        lines.append("modified tests: %d existing test file(s): %s" % (
            len(mt["files"]), _list("%s %s" % (f["change"], f["path"]) for f in mt["files"])))
    else:
        lines.append("modified tests: none")
    lines.append("A signature proves integrity only, not execution validity or requirement coverage.")
    if rec.get("record_path"):
        lines.append("full record: %s" % rec["record_path"])
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def _vr_cli(argv):
    usage = ("usage: proof-verify.py <label|summary|json> <proof.json|evidence.json> "
             "[--repo DIR] [--loki-dir DIR] [--embedded]")
    args = [a for a in argv]
    # --embedded: render the record already stored in evidence.json instead of
    # re-deriving it (used right after emit, when re-deriving adds nothing).
    embedded = "--embedded" in args
    args = [a for a in args if a != "--embedded"]
    if len(args) < 2 or args[0] not in ("label", "summary", "json"):
        sys.stderr.write(usage + "\n")
        return 2
    mode, path = args[0], args[1]
    repo, loki_dir = ".", None
    rest = args[2:]
    while rest:
        flag = rest.pop(0)
        if flag == "--repo" and rest:
            repo = rest.pop(0)
        elif flag == "--loki-dir" and rest:
            loki_dir = rest.pop(0)
        else:
            sys.stderr.write(usage + "\n")
            return 2
    try:
        doc = _load_proof(path)
    except ProofLoadError as exc:
        sys.stderr.write("cannot read %s: %s\n" % (path, exc))
        return 2
    if loki_dir is None:
        loki_dir = os.environ.get("LOKI_DIR") or os.path.join(repo, ".loki")
    is_evidence = isinstance(doc, dict) and "deterministic_gates" in doc
    if embedded and is_evidence and isinstance(doc.get("verification"), dict) \
            and doc["verification"].get("checks") is not None:
        rec = dict(doc["verification"])
        rec["record_path"] = path
    else:
        rec = (build_for_evidence(doc, repo, loki_dir, path) if is_evidence
               else build_for_proof(doc, repo, loki_dir, path))
    if mode == "label":
        print(rec["label"])
    elif mode == "json":
        print(json.dumps(rec, indent=2))
    else:
        print(render_compact(rec))
    return 0


if __name__ == "__main__":
    sys.exit(_cli())
