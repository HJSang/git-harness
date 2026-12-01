#!/usr/bin/env python3
"""
Persistent JSON-line bridge between git-harness (TypeScript) and an official
ARC-AGI-3 game environment (arc_agi).

Run this script with cwd set to an isolated cache directory OUTSIDE the agent's
workspace (e.g. /tmp/arc-agi3-cache) so the downloaded environment_files/*.py
source code is never accessible inside the agent workspace.

Protocol (stdin/stdout, one JSON object per line):
  -> {"cmd": "reset"}
  -> {"cmd": "step", "actions": [{"action": 6, "x": 32, "y": 32}]}
  -> {"cmd": "quit"}
"""

import json
import os
import sys
from pathlib import Path
from typing import Any

import numpy as np
from PIL import Image, ImageDraw
import arc_agi
from arc_agi.rendering import COLOR_MAP
from arcengine.enums import GameAction


def hex_to_rgb(hex_color: str) -> tuple[int, int, int]:
    h = hex_color.lstrip("#")
    return (int(h[0:2], 16), int(h[2:4], 16), int(h[4:6], 16))


PALETTE_RGB = {k: hex_to_rgb(v) for k, v in COLOR_MAP.items()}


def render_frame_png(grid: np.ndarray, out_path: Path, scale: int = 8) -> None:
    """Render 64x64 color-ID grid to an annotated PNG with coordinate ticks."""
    h, w = grid.shape
    rgb = np.zeros((h, w, 3), dtype=np.uint8)
    for color_id, color_rgb in PALETTE_RGB.items():
        mask = grid == color_id
        if mask.any():
            rgb[mask] = color_rgb

    margin = 24
    img_w = w * scale + margin
    img_h = h * scale + margin
    canvas = Image.new("RGB", (img_w, img_h), (24, 24, 24))
    board = Image.fromarray(rgb, mode="RGB").resize(
        (w * scale, h * scale), resample=Image.Resampling.NEAREST
    )
    canvas.paste(board, (margin, margin))

    draw = ImageDraw.Draw(canvas)
    # Subtle grid lines and coordinate labels every 8 cells (0, 8, 16, ..., 56)
    for c in range(0, w, 8):
        px = margin + c * scale
        draw.line([(px, margin), (px, img_h)], fill=(60, 60, 60), width=1)
        draw.text((px + 2, 4), str(c), fill=(210, 210, 210))
    for r in range(0, h, 8):
        py = margin + r * scale
        draw.line([(margin, py), (img_w, py)], fill=(60, 60, 60), width=1)
        draw.text((2, py + 2), str(r), fill=(210, 210, 210))

    canvas.save(out_path, format="PNG", optimize=True)


def summarize_grid(grid: np.ndarray, prev_grid: np.ndarray | None) -> dict[str, Any]:
    unique, counts = np.unique(grid, return_counts=True)
    color_counts = {int(k): int(v) for k, v in zip(unique, counts)}

    diff_info: dict[str, Any] = {"changed_pixels": 0}
    if prev_grid is not None and prev_grid.shape == grid.shape:
        diff_mask = grid != prev_grid
        changed = int(diff_mask.sum())
        diff_info["changed_pixels"] = changed
        if changed > 0:
            ys, xs = np.where(diff_mask)
            diff_info["changed_bbox"] = {
                "x_min": int(xs.min()),
                "y_min": int(ys.min()),
                "x_max": int(xs.max()),
                "y_max": int(ys.max()),
            }
            # Summarize color transitions (old -> new) for top 8 transitions
            transitions: dict[str, int] = {}
            for y, x in zip(ys[:2000], xs[:2000]):
                key = f"{int(prev_grid[y, x])}->{int(grid[y, x])}"
                transitions[key] = transitions.get(key, 0) + 1
            top = sorted(transitions.items(), key=lambda kv: -kv[1])[:8]
            diff_info["color_transitions"] = dict(top)

    return {
        "shape": [int(grid.shape[0]), int(grid.shape[1])],
        "color_counts": color_counts,
        **diff_info,
    }


def write_outputs(
    out_dir: Path,
    grid: np.ndarray,
    meta: dict[str, Any],
) -> None:
    out_dir.mkdir(parents=True, exist_ok=True)
    frame_json = {
        "game_id": meta["game_id"],
        "state": meta["state"],
        "levels_completed": meta["levels_completed"],
        "win_levels": meta["win_levels"],
        "available_actions": meta["available_actions"],
        "total_actions": meta["total_actions"],
        "grid": grid.tolist(),
    }
    (out_dir / "frame.json").write_text(json.dumps(frame_json), encoding="utf-8")
    render_frame_png(grid, out_dir / "frame.png")


def main() -> None:
    if len(sys.argv) < 3:
        sys.stderr.write("Usage: arc_agi3_bridge.py <game_id> <output_dir>\n")
        sys.exit(2)

    game_id = sys.argv[1]
    out_dir = Path(sys.argv[2]).resolve()

    # Keep all library prints/logs on stderr so protocol stdout stays pure JSON lines.
    proto_out = sys.stdout
    sys.stdout = sys.stderr

    arcade = arc_agi.Arcade()
    env = arcade.make(game_id)
    if env is None:
        raise RuntimeError(f"Failed to load ARC-AGI-3 game: {game_id}")

    prev_grid: np.ndarray | None = None
    total_actions = 0

    def send(obj: dict[str, Any]) -> None:
        proto_out.write(json.dumps(obj) + "\n")
        proto_out.flush()

    def obs_payload(obs: Any, executed: int) -> dict[str, Any]:
        nonlocal prev_grid
        grid = np.asarray(obs.frame[-1], dtype=np.int16)
        summary = summarize_grid(grid, prev_grid)
        meta = {
            "ok": True,
            "game_id": game_id,
            "state": str(obs.state).split(".")[-1],
            "levels_completed": int(obs.levels_completed),
            "win_levels": int(obs.win_levels),
            "available_actions": [int(a) for a in obs.available_actions],
            "actions_executed": executed,
            "total_actions": total_actions,
            **summary,
        }
        write_outputs(out_dir, grid, meta)
        prev_grid = grid.copy()
        return meta

    # Emit ready signal
    send({"ready": True, "game_id": game_id})

    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            cmd = req.get("cmd")
            if cmd == "quit":
                send({"ok": True, "quit": True})
                break
            if cmd == "reset":
                prev_grid = None
                total_actions = 0
                obs = env.reset()
                resp = obs_payload(obs, 0)
            elif cmd == "step":
                actions = req.get("actions") or []
                if not isinstance(actions, list) or len(actions) == 0:
                    raise ValueError("step requires non-empty 'actions' list")
                obs = None
                executed = 0
                start_levels = None
                for item in actions[:20]:
                    act_id = int(item["action"])
                    ga = GameAction.from_id(act_id)
                    data = None
                    if ga == GameAction.ACTION6:
                        data = {"x": int(item.get("x", 0)), "y": int(item.get("y", 0))}
                    obs = env.step(ga, data=data)
                    if act_id != 0:
                        total_actions += 1
                    executed += 1
                    if start_levels is None:
                        start_levels = int(obs.levels_completed)
                    state_str = str(obs.state).split(".")[-1]
                    if state_str in ("WIN", "GAME_OVER"):
                        break
                    if int(obs.levels_completed) > start_levels:
                        break
                resp = obs_payload(obs, executed)
            else:
                resp = {"ok": False, "error": f"Unknown cmd: {cmd}"}
        except Exception as exc:
            resp = {"ok": False, "error": str(exc)}

        send(resp)


if __name__ == "__main__":
    main()
