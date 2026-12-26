"""Workbench Protocol v2 frame/manifest validation and RFC 8785 (JCS) canonicalization."""

from __future__ import annotations

import json
import math
import re
from typing import Any

PROTOCOL_VERSION = "2.0.0"
WORKBENCH_WS_SUBPROTOCOL = "workbench.v2"

MAX_ID_LENGTH = 128
MAX_IDEMPOTENCY_KEY_LENGTH = 128
MAX_NAME_LENGTH = 128
MAX_VERSION_LENGTH = 128
MAX_DESCRIPTION_LENGTH = 512
MAX_PROVIDES_COUNT = 128
MAX_REQUIRES_COUNT = 128
MAX_AUTH_TOKEN_LENGTH = 1024
MAX_JCS_DEPTH = 64

SAFE_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
TRUST_TIERS = frozenset({"owner-inproc", "isolated-proc", "remote-node"})
CAP_KINDS = frozenset({"command", "state", "event", "stream"})
SIDE_EFFECTS = frozenset({"none", "read", "write", "physical"})
STREAM_ENCODINGS = frozenset({"json", "utf8", "base64"})
STREAM_ACTIONS = frozenset({"open", "close", "pause", "resume"})


def _is_safe_id(value: Any) -> bool:
    return isinstance(value, str) and len(value) <= MAX_ID_LENGTH and bool(SAFE_ID_RE.match(value))


def _is_non_empty_str(value: Any, max_len: int | None = None) -> bool:
    if not isinstance(value, str) or not value.strip():
        return False
    return max_len is None or len(value) <= max_len


def _is_finite_num(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def validate_node_manifest(raw: Any) -> tuple[bool, str | None]:
    if not isinstance(raw, dict):
        return False, "manifest must be an object"
    pv = raw.get("protocolVersion")
    if not _is_non_empty_str(pv, MAX_VERSION_LENGTH):
        return False, "manifest.protocolVersion is required"
    if str(pv).split(".")[0] != PROTOCOL_VERSION.split(".")[0]:
        return False, f"incompatible protocolVersion major: {pv}"
    if not _is_safe_id(raw.get("nodeId")):
        return False, "manifest.nodeId is invalid"
    if not _is_non_empty_str(raw.get("name"), MAX_NAME_LENGTH):
        return False, "manifest.name is invalid"
    if not _is_non_empty_str(raw.get("version"), MAX_VERSION_LENGTH):
        return False, "manifest.version is invalid"
    if raw.get("trustTier") not in TRUST_TIERS:
        return False, "manifest.trustTier is invalid"

    provides = raw.get("provides")
    if not isinstance(provides, list) or len(provides) > MAX_PROVIDES_COUNT:
        return False, "manifest.provides must be a bounded array"

    seen: set[str] = set()
    for idx, cap in enumerate(provides):
        if not isinstance(cap, dict):
            return False, f"provides[{idx}] must be an object"
        cid = cap.get("id")
        if not _is_safe_id(cid):
            return False, f"provides[{idx}].id is invalid"
        if cid in seen:
            return False, f"duplicate capability id: {cid}"
        seen.add(cid)
        if cap.get("kind") not in CAP_KINDS:
            return False, f"provides[{idx}].kind is invalid"
        desc = cap.get("description")
        if not isinstance(desc, str) or len(desc) > MAX_DESCRIPTION_LENGTH:
            return False, f"provides[{idx}].description is invalid"
        if "exposeToAgent" in cap and not isinstance(cap["exposeToAgent"], bool):
            return False, f"provides[{idx}].exposeToAgent must be boolean"
        if "sideEffects" in cap and cap["sideEffects"] is not None and cap["sideEffects"] not in SIDE_EFFECTS:
            return False, f"provides[{idx}].sideEffects is invalid"

    for key in ("requires", "optionalRequires"):
        if key in raw and raw[key] is not None:
            val = raw[key]
            if not isinstance(val, list) or len(val) > MAX_REQUIRES_COUNT or not all(_is_safe_id(x) for x in val):
                return False, f"manifest.{key} is invalid"

    return True, None


def validate_wire_frame(raw: Any) -> tuple[bool, str | None]:
    if not isinstance(raw, dict) or not _is_non_empty_str(raw.get("type"), MAX_ID_LENGTH):
        return False, "frame must be an object with non-empty type"

    ftype = raw["type"]
    if ftype == "hello":
        ok, err = validate_node_manifest(raw.get("manifest"))
        if not ok:
            return False, err
        tok = raw.get("authToken")
        if tok is not None and (not isinstance(tok, str) or len(tok) > MAX_AUTH_TOKEN_LENGTH):
            return False, "hello.authToken is invalid"
        return True, None
    if ftype == "hello:ack":
        if not isinstance(raw.get("ok"), bool) or not _is_non_empty_str(raw.get("protocolVersion"), MAX_VERSION_LENGTH):
            return False, "hello:ack requires boolean ok and protocolVersion"
        return True, None
    if ftype == "rpc:req":
        if not _is_non_empty_str(raw.get("id"), MAX_ID_LENGTH) or not _is_safe_id(raw.get("method")):
            return False, "rpc:req requires bounded id and safe method"
        if "targetNodeId" in raw and raw["targetNodeId"] is not None and not _is_safe_id(raw["targetNodeId"]):
            return False, "rpc:req.targetNodeId is invalid"
        return True, None
    if ftype == "rpc:res":
        if not _is_non_empty_str(raw.get("id"), MAX_ID_LENGTH) or not isinstance(raw.get("ok"), bool):
            return False, "rpc:res requires bounded id and boolean ok"
        return True, None
    if ftype in ("state:sub", "state:unsub"):
        if not _is_safe_id(raw.get("nodeId")) or not _is_safe_id(raw.get("key")):
            return False, f"{ftype} requires safe nodeId and key"
        return True, None
    if ftype in ("state:snapshot", "state:patch"):
        if not _is_safe_id(raw.get("nodeId")) or not _is_safe_id(raw.get("key")) or not _is_finite_num(raw.get("version")):
            return False, f"{ftype} fields are invalid"
        return True, None
    if ftype == "event:pub":
        env = raw.get("envelope")
        if not isinstance(env, dict):
            return False, "event:pub requires envelope object"
        if (
            not _is_safe_id(env.get("channelId"))
            or not _is_finite_num(env.get("seq"))
            or not _is_non_empty_str(env.get("idempotencyKey"), MAX_IDEMPOTENCY_KEY_LENGTH)
            or not _is_safe_id(env.get("topic"))
            or not _is_safe_id(env.get("sourceNodeId"))
            or not _is_finite_num(env.get("ts"))
        ):
            return False, "event:pub envelope fields are invalid"
        return True, None
    if ftype == "event:resume":
        if not _is_safe_id(raw.get("channelId")) or not _is_finite_num(raw.get("afterSeq")):
            return False, "event:resume fields are invalid"
        return True, None
    if ftype == "event:ack":
        if not _is_safe_id(raw.get("channelId")) or not _is_finite_num(raw.get("seq")):
            return False, "event:ack fields are invalid"
        return True, None
    if ftype == "stream:data":
        if (
            not _is_safe_id(raw.get("channelId"))
            or not _is_safe_id(raw.get("streamId"))
            or not _is_finite_num(raw.get("seq"))
            or raw.get("encoding") not in STREAM_ENCODINGS
        ):
            return False, "stream:data fields are invalid"
        return True, None
    if ftype == "stream:ctrl":
        if (
            not _is_safe_id(raw.get("channelId"))
            or not _is_safe_id(raw.get("streamId"))
            or raw.get("action") not in STREAM_ACTIONS
        ):
            return False, "stream:ctrl fields are invalid"
        if "targetNodeId" in raw and raw["targetNodeId"] is not None and not _is_safe_id(raw["targetNodeId"]):
            return False, "stream:ctrl.targetNodeId is invalid"
        if "maxHz" in raw and raw["maxHz"] is not None:
            if not _is_finite_num(raw["maxHz"]) or raw["maxHz"] <= 0:
                return False, "stream:ctrl.maxHz must be positive finite"
        return True, None
    if ftype in ("ping", "pong"):
        if not _is_finite_num(raw.get("ts")):
            return False, f"{ftype} requires finite numeric ts"
        return True, None
    return False, f"unknown frame type: {ftype}"


def _utf16_sort_key(text: str) -> bytes:
    return text.encode("utf-16-be")


def _serialize_jcs(value: Any, depth: int, seen: set[int]) -> str:
    if depth > MAX_JCS_DEPTH:
        raise ValueError(f"JCS_MAX_DEPTH_EXCEEDED: nesting exceeds {MAX_JCS_DEPTH}")
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, (int, float)):
        if not math.isfinite(value):
            raise ValueError("JCS_INVALID_NUMBER: non-finite numbers are forbidden by RFC 8785")
        if value == 0:
            return "0"
        if isinstance(value, float) and value.is_integer() and abs(value) < 1e21:
            return str(int(value))
        return json.dumps(value, allow_nan=False)
    obj_id = id(value)
    if obj_id in seen:
        raise ValueError("JCS_CIRCULAR_REFERENCE: circular structures cannot be canonicalized")
    seen.add(obj_id)
    try:
        if isinstance(value, (list, tuple)):
            return "[" + ",".join(_serialize_jcs(item, depth + 1, seen) for item in value) + "]"
        if isinstance(value, dict):
            keys = sorted(value.keys(), key=lambda k: _utf16_sort_key(str(k)))
            parts: list[str] = []
            for k in keys:
                if not isinstance(k, str):
                    raise ValueError("JCS_UNSUPPORTED_KEY: object keys must be strings")
                parts.append(f"{json.dumps(k, ensure_ascii=False)}:{_serialize_jcs(value[k], depth + 1, seen)}")
            return "{" + ",".join(parts) + "}"
    finally:
        seen.discard(obj_id)
    raise ValueError(f"JCS_UNSUPPORTED_VALUE: cannot canonicalize type {type(value).__name__}")


def canonicalize_json_jcs(value: Any) -> str:
    """Deterministic RFC 8785 JSON Canonicalization Scheme (JCS)."""
    return _serialize_jcs(value, 0, set())
