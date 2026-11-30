#!/usr/bin/env python3
"""Independent PyTorch tiny decoder and offline auditAdapter() submission.

Requires Python, NumPy and PyTorch. It does not import the TypeScript engine or
NumPy reference implementation. Build the Node package once, then run:

    python examples/pytorch_decoder.py --output artifacts/pytorch-adapter.json

The generated JSON contains all 130 frozen cases in fixture order. The script
invokes the local `audit-adapter` CLI, which compares both decoder paths against
the checked-in NumPy oracle. No server, registry, network or model download is
used. `--inject cache-overwrite` or `--inject position-offset` changes case 1 at
position 1 through real cache writes or positional embeddings, respectively;
the audit must exit 1 and localize the earliest fault there.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import math
from pathlib import Path
import shutil
import subprocess
import sys

import numpy as np
import torch

ROOT = Path(__file__).resolve().parents[1]
VOCAB, CONTEXT, LAYERS, HEADS, HEAD_DIM, WIDTH, FF = 32, 64, 2, 2, 8, 16, 32
EPSILON = 1e-5
F32 = torch.float32
F64 = torch.float64
torch.set_num_threads(1)


def make_weights(seed: int) -> dict[str, torch.Tensor]:
    """Reproduce the contract LCG directly; all stored weights are float32."""
    if isinstance(seed, bool) or not isinstance(seed, int) or not 0 <= seed < 2**32:
        raise ValueError("seed must be an integer in [0, 4294967295]")
    # Explicit contract order: E, P, then Wq/Wk/Wv/Wo/W1/W2 per layer, then Wlm.
    layer_shapes = [(WIDTH, WIDTH)] * 4 + [(WIDTH, FF), (FF, WIDTH)]
    shapes = [(VOCAB, WIDTH), (CONTEXT, WIDTH)] + layer_shapes * LAYERS + [(WIDTH, FF)]
    count = sum(rows * columns for rows, columns in shapes)
    state = seed
    values = np.empty(count, dtype=np.float32)
    for index in range(count):
        state = (1664525 * state + 1013904223) % 2**32
        values[index] = np.float32((state / 2**32 - 0.5) * 0.6)
    tensors = iter(torch.from_numpy(values).split([rows * columns for rows, columns in shapes]))
    matrices = [next(tensors).reshape(shape).clone() for shape in shapes]
    offset = 2
    layers = []
    for _ in range(LAYERS):
        names = ("Wq", "Wk", "Wv", "Wo", "W1", "W2")
        layers.append({name: matrices[offset + i] for i, name in enumerate(names)})
        offset += 6
    return {"E": matrices[0], "P": matrices[1], "layers": layers, "Wlm": matrices[-1]}


def weights_sha256(weights: dict[str, torch.Tensor]) -> str:
    digest = hashlib.sha256()
    arrays = [weights["E"], weights["P"]]
    arrays += [layer[name] for layer in weights["layers"]
               for name in ("Wq", "Wk", "Wv", "Wo", "W1", "W2")]
    arrays.append(weights["Wlm"])
    for tensor in arrays:
        flat = tensor.detach().cpu().numpy().astype("<f4", copy=False).ravel()
        digest.update(flat.tobytes())
    return digest.hexdigest()


def layer_norm(x: torch.Tensor) -> torch.Tensor:
    values = x.to(F64)
    centered = values - values.mean(dim=-1, keepdim=True)
    variance = (centered * centered).mean(dim=-1, keepdim=True)
    return (centered / torch.sqrt(variance + EPSILON)).to(F32)


def project(x: torch.Tensor, weight: torch.Tensor) -> torch.Tensor:
    return (x.to(F64) @ weight.to(F64)).to(F32)


def full_forward(tokens: list[int], weights: dict[str, torch.Tensor]) -> dict:
    """Independent full-matrix, causal multi-head forward pass."""
    if not tokens or len(tokens) > CONTEXT:
        raise ValueError("tokens must contain 1..64 ids")
    ids = torch.tensor(tokens, dtype=torch.long)
    length = len(tokens)
    state = (weights["E"][ids].to(F64) + weights["P"][:length].to(F64)).to(F32)
    hidden, cache = [], []
    for layer in weights["layers"]:
        normalized = layer_norm(state)
        q, k, v = (project(normalized, layer[name]) for name in ("Wq", "Wk", "Wv"))
        attended = torch.empty((length, WIDTH), dtype=F32)
        visible = torch.tril(torch.ones((length, length), dtype=torch.bool))
        for head in range(HEADS):
            start = head * HEAD_DIM
            qh = q[:, start:start + HEAD_DIM].to(F64)
            kh = k[:, start:start + HEAD_DIM].to(F64)
            vh = v[:, start:start + HEAD_DIM].to(F64)
            scores = (qh @ kh.T) / math.sqrt(HEAD_DIM)
            probabilities = torch.softmax(scores.masked_fill(~visible, -torch.inf), dim=-1).to(F32)
            attended[:, start:start + HEAD_DIM] = (probabilities.to(F64) @ vh).to(F32)
        residual = (state.to(F64) + attended.to(F64) @ layer["Wo"].to(F64)).to(F32)
        ff = project(torch.relu(project(layer_norm(residual), layer["W1"])), layer["W2"])
        state = (residual.to(F64) + ff.to(F64)).to(F32)
        hidden.append(state)
        cache.append({"keys": k, "values": v})
    logits = project(layer_norm(state), weights["Wlm"])
    return {"logits": logits, "hidden": hidden, "cache": cache}


def cached_decode(tokens: list[int], weights: dict[str, torch.Tensor], inject: str = "none") -> dict:
    """Independent incremental K/V path; returns full histories for auditing."""
    if inject not in ("none", "cache-overwrite", "position-offset"):
        raise ValueError("inject must be none, cache-overwrite, or position-offset")
    if not tokens or len(tokens) > CONTEXT:
        raise ValueError("tokens must contain 1..64 ids")
    keys = [torch.empty((CONTEXT, WIDTH), dtype=F32) for _ in range(LAYERS)]
    values = [torch.empty((CONTEXT, WIDTH), dtype=F32) for _ in range(LAYERS)]
    logits, hidden_steps = [], []
    for position, token in enumerate(tokens):
        position_index = (
            (position + 1) % CONTEXT
            if inject == "position-offset" and position > 0
            else position
        )
        state = (weights["E"][token].to(F64) + weights["P"][position_index].to(F64)).to(F32)
        step_hidden = []
        for index, layer in enumerate(weights["layers"]):
            normalized = layer_norm(state)
            q, k, v = (project(normalized, layer[name]) for name in ("Wq", "Wk", "Wv"))
            if inject == "cache-overwrite" and position > 0:
                keys[index][0] = k
                values[index][0] = v
            keys[index][position] = k
            values[index][position] = v
            attended = torch.empty(WIDTH, dtype=F32)
            for head in range(HEADS):
                start = head * HEAD_DIM
                qh = q[start:start + HEAD_DIM].to(F64)
                kh = keys[index][:position + 1, start:start + HEAD_DIM].to(F64)
                vh = values[index][:position + 1, start:start + HEAD_DIM].to(F64)
                scores = (kh @ qh) / math.sqrt(HEAD_DIM)
                probabilities = torch.softmax(scores, dim=0).to(F32)
                attended[start:start + HEAD_DIM] = (probabilities.to(F64) @ vh).to(F32)
            residual = (state.to(F64) + attended.to(F64) @ layer["Wo"].to(F64)).to(F32)
            ff = project(torch.relu(project(layer_norm(residual), layer["W1"])), layer["W2"])
            state = (residual.to(F64) + ff.to(F64)).to(F32)
            step_hidden.append(state)
        logits.append(project(layer_norm(state), weights["Wlm"]))
        hidden_steps.append(step_hidden)
    return {
        "logits": torch.stack(logits),
        "hidden": hidden_steps,
        "cache": [{"keys": layer[:len(tokens)], "values": values[i][:len(tokens)]}
                  for i, layer in enumerate(keys)],
    }


def _numpy(tensor: torch.Tensor) -> list:
    return tensor.detach().cpu().numpy().tolist()


def build_run(seed: int, tokens: list[int], inject: str = "none") -> dict:
    weights = make_weights(seed)
    full = full_forward(tokens, weights)
    cached = cached_decode(tokens, weights, inject)
    steps = []
    for position, token in enumerate(tokens):
        steps.append({
            "position": position,
            "token": token,
            "fullLogits": _numpy(full["logits"][position]),
            "fullHidden": [_numpy(layer[position]) for layer in full["hidden"]],
            "cachedLogits": _numpy(cached["logits"][position]),
            "cachedHidden": [_numpy(layer) for layer in cached["hidden"][position]],
            # The Node harness derives work from these declared cache traces.
            "cacheEvents": [{
                "layer": layer, "writeSlot": position,
                "readSlots": list(range(position + 1)),
                "overwrittenSlot": 0 if inject == "cache-overwrite" and position > 0 else None,
            } for layer in range(LAYERS)],
        })
    return {
        "weightsSha256": weights_sha256(weights),
        "steps": steps,
        "cache": [{"length": len(tokens), "keys": layer["keys"].reshape(-1).tolist(),
                   "values": layer["values"].reshape(-1).tolist()} for layer in cached["cache"]],
    }


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--audit-node", type=Path, default=ROOT / "dist" / "src" / "cli.js")
    parser.add_argument("--inject", choices=("none", "cache-overwrite", "position-offset"), default="none")
    args = parser.parse_args(argv)
    fixture = json.loads((ROOT / "tests" / "fixtures" / "reference.json").read_text(encoding="utf-8"))
    runs = [build_run(case["seed"], case["tokens"], args.inject) for case in fixture["cases"]]
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({"runs": runs}, allow_nan=False, separators=(",", ":")) + "\n", encoding="utf-8")
    print(f"wrote {len(runs)} PyTorch runs to {args.output}", flush=True)
    node = shutil.which("node")
    if node is None:
        parser.error("Node.js is required for the local audit")
    result = subprocess.run(
        [node, str(args.audit_node), "audit-adapter", str(args.output)],
        check=False,
    )
    if result.stdout:
        print(result.stdout, end="")
    if result.stderr:
        print(result.stderr, end="", file=sys.stderr)
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
