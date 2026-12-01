#!/usr/bin/env python3
"""
Cheat-proof localhost HTTP server wrapping an official ARC-AGI-3 game for
apples-to-apples multi-harness benchmarking (e.g. Prime Agent vs git-harness).

Runs with cwd in an isolated cache dir outside the agent workspace so the agent
can never read downloaded environment_files/*.py source code. Writes `frame.json`
and annotated `frame.png` into the agent's workspace on every reset/step, and
tracks an untamperable ground-truth ledger (levels_completed, per_level_actions,
total_actions).
"""

import json
import sys
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import Any

import numpy as np
import arc_agi
from arcengine.enums import GameAction

# Reuse rendering & summary helpers from arc_agi3_bridge.py
sys.path.insert(0, str(Path(__file__).resolve().parent))
from arc_agi3_bridge import summarize_grid, write_outputs


def main() -> None:
    if len(sys.argv) < 5:
        sys.stderr.write(
            "Usage: arc_agi3_server.py <game_id> <workspace_dir> <target_levels> <max_actions>\n"
        )
        sys.exit(2)

    game_id = sys.argv[1]
    out_dir = Path(sys.argv[2]).resolve()
    target_levels = int(sys.argv[3])
    max_actions = int(sys.argv[4])

    proto_out = sys.stdout
    sys.stdout = sys.stderr

    arcade = arc_agi.Arcade()
    env = arcade.make(game_id)
    if env is None:
        raise RuntimeError(f"Failed to load ARC-AGI-3 game: {game_id}")

    state: dict[str, Any] = {
        "prev_grid": None,
        "total_actions": 0,
        "prev_levels": 0,
        "level_clear_actions": [],
        "latest": None,
    }

    def record_obs(obs: Any, executed: int) -> dict[str, Any]:
        grid = np.asarray(obs.frame[-1], dtype=np.int16)
        summary = summarize_grid(grid, state["prev_grid"])
        cur_levels = int(obs.levels_completed)
        if cur_levels > state["prev_levels"]:
            prev_total = sum(state["level_clear_actions"])
            state["level_clear_actions"].append(state["total_actions"] - prev_total)
            state["prev_levels"] = cur_levels

        meta = {
            "ok": True,
            "game_id": game_id,
            "state": str(obs.state).split(".")[-1],
            "levels_completed": cur_levels,
            "win_levels": int(obs.win_levels),
            "target_levels": target_levels,
            "available_actions": [int(a) for a in obs.available_actions],
            "actions_executed": executed,
            "total_actions": state["total_actions"],
            "max_actions": max_actions,
            "level_clear_actions": list(state["level_clear_actions"]),
            **summary,
        }
        write_outputs(out_dir, grid, meta)
        state["prev_grid"] = grid.copy()
        state["latest"] = meta
        return meta

    # Initial reset
    obs0 = env.reset()
    record_obs(obs0, 0)

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, format: str, *args: Any) -> None:
            return  # keep quiet

        def _send_json(self, code: int, obj: dict[str, Any]) -> None:
            body = json.dumps(obj).encode("utf-8")
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_GET(self) -> None:
            if self.path == "/status":
                self._send_json(200, state["latest"])
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

        def do_POST(self) -> None:
            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8") if length else "{}"
            try:
                req = json.loads(raw)
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": f"bad json: {exc}"})
                return

            if self.path == "/step":
                if state["latest"]["levels_completed"] >= target_levels:
                    self._send_json(
                        200,
                        {
                            **state["latest"],
                            "note": f"TARGET REACHED ({target_levels} levels cleared)! Stop now.",
                        },
                    )
                    return
                if state["total_actions"] >= max_actions:
                    self._send_json(
                        200,
                        {
                            **state["latest"],
                            "note": f"ACTION BUDGET EXHAUSTED ({max_actions}). Stop now.",
                        },
                    )
                    return
                actions = req.get("actions") or []
                if not isinstance(actions, list) or len(actions) == 0:
                    self._send_json(400, {"ok": False, "error": "actions list required"})
                    return
                remaining = max_actions - state["total_actions"]
                clipped = actions[: min(15, remaining)]
                obs = None
                executed = 0
                start_levels = state["latest"]["levels_completed"]
                try:
                    for item in clipped:
                        act_id = int(item["action"])
                        ga = GameAction.from_id(act_id)
                        data = None
                        if ga == GameAction.ACTION6:
                            data = {"x": int(item.get("x", 0)), "y": int(item.get("y", 0))}
                        obs = env.step(ga, data=data)
                        if act_id != 0:
                            state["total_actions"] += 1
                        executed += 1
                        state_str = str(obs.state).split(".")[-1]
                        if state_str in ("WIN", "GAME_OVER"):
                            break
                        if int(obs.levels_completed) > start_levels:
                            break
                    resp = record_obs(obs, executed)
                    if resp["levels_completed"] >= target_levels:
                        resp["note"] = f"TARGET REACHED ({target_levels} levels cleared)! Stop now."
                    self._send_json(200, resp)
                except Exception as exc:
                    self._send_json(400, {"ok": False, "error": str(exc)})
            else:
                self._send_json(404, {"ok": False, "error": "not found"})

    server = HTTPServer(("127.0.0.1", 0), Handler)
    port = server.server_address[1]
    proto_out.write(json.dumps({"ready": True, "port": port, "game_id": game_id}) + "\n")
    proto_out.flush()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
