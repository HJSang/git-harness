import os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.patches import FancyBboxPatch, FancyArrowPatch

OUT_DIR = os.path.dirname(os.path.abspath(__file__))
plt.rcParams.update({
    "font.family": "serif",
    "font.size": 9.5,
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
})


def draw_box(ax, x, y, w, h, title, body, fc, ec, title_color="#0f172a", lw=1.4, fs_t=10.5, fs_b=8.6, title_y=0.73, body_y=0.33):
    p = FancyBboxPatch(
        (x, y), w, h,
        boxstyle="round,pad=0.012,rounding_size=0.018",
        facecolor=fc, edgecolor=ec, linewidth=lw, zorder=2
    )
    ax.add_patch(p)
    ax.text(
        x + w / 2, y + h * title_y, title,
        ha="center", va="center", fontweight="bold",
        color=title_color, fontsize=fs_t, zorder=3
    )
    ax.text(
        x + w / 2, y + h * body_y, body,
        ha="center", va="center", color="#334155",
        fontsize=fs_b, linespacing=1.35, zorder=3
    )


def draw_arrow(ax, x1, y1, x2, y2, label="", color="#475569", ls="-", lx=0.0, ly=0.0, ha="center"):
    arr = FancyArrowPatch(
        (x1, y1), (x2, y2),
        arrowstyle="-|>,head_length=5.5,head_width=3.2",
        color=color, linewidth=1.3, linestyle=ls, zorder=4
    )
    ax.add_patch(arr)
    if label:
        mx, my = (x1 + x2) / 2 + lx, (y1 + y2) / 2 + ly
        ax.text(
            mx, my, label, ha=ha, va="center", fontsize=8.0, color=color, zorder=5,
            bbox=dict(boxstyle="round,pad=0.18", facecolor="white", edgecolor="none", alpha=0.92)
        )


# ==============================================================================
# Figure 1: Six-Layer Git-First Architecture Diagram
# ==============================================================================
fig, ax = plt.subplots(figsize=(11.2, 5.5), dpi=300)
ax.set_xlim(0.0, 1.0)
ax.set_ylim(0.0, 1.0)
ax.axis("off")

# Layer 5 (Top)
draw_box(
    ax, 0.02, 0.83, 0.96, 0.14,
    "Layer 5: Surfaces & Evaluation Adapters (CLI / JSON-RPC 2.0 / Harbor)",
    "Streaming REPL  |  Headless run  |  --profile NDJSON  |  Atomic --bundle-out (100% timeout survival)  |  SIGTERM abort",
    "#f8fafc", "#64748b", title_y=0.69, body_y=0.28
)

# Middle Row: Layers 2, 3, 4 (generous horizontal widths & gaps)
draw_box(
    ax, 0.02, 0.43, 0.30, 0.30,
    "Layer 2: Agent Runtime",
    "4-tool core (read / write / edit / bash)\nWave-parallel Promise.all\nblob://<sha> offload + Vision read\nmaxSteps synthesis + StuckLoopHook",
    "#eff6ff", "#2563eb", title_y=0.82, body_y=0.38
)

draw_box(
    ax, 0.35, 0.43, 0.30, 0.30,
    "Layer 3: Subagent Orchestrator",
    "spawn (fork / orphan modes)\nLinked git worktrees\nReview gates -> refs/notes/*\nsquash / provenance-only / drop",
    "#faf5ff", "#7c3aed", title_y=0.82, body_y=0.38
)

draw_box(
    ax, 0.68, 0.43, 0.30, 0.30,
    "Layer 4: Knowledge & Safety",
    "MemoryStore (refs/harness/memory)\nSkillStore (refs/harness/skills)\nDisposable SQLite FTS5 RecallIndex\nMCP stdio + OS Sandbox (seatbelt/bwrap)",
    "#ecfdf5", "#059669", title_y=0.82, body_y=0.38
)

# Layer 1: Session Store
draw_box(
    ax, 0.02, 0.21, 0.96, 0.14,
    "Layer 1: Git-Backed Session Store (refs/harness/sessions/*, archive/*, abandoned/*)",
    "Co-atomic turn commits (events + Workspace-Tree)  |  --first-parent KV-cache projection  |  Dual-parent compact & merge anchors  |  history show/diff/rewind",
    "#fffbeb", "#d97706", title_y=0.69, body_y=0.28
)

# Layer 0: Git Plumbing
draw_box(
    ax, 0.02, 0.02, 0.96, 0.125,
    "Layer 0: Zero-Dependency Git Plumbing & Isolated Shadow Index (src/git-store/)",
    "hash-object / write-tree / commit-tree / update-ref via private GIT_INDEX_FILE  |  Zero host-repo pollution  |  Detached --git-dir + >25 MiB / unborn .git guards",
    "#f0fdfa", "#0d9488", title_y=0.68, body_y=0.27
)

# Arrows
draw_arrow(ax, 0.17, 0.818, 0.17, 0.742, "turn / events", "#334155", lx=0.065)
draw_arrow(ax, 0.50, 0.818, 0.50, 0.742, "bundle export", "#64748b", ls="--", lx=0.072)
draw_arrow(ax, 0.332, 0.58, 0.338, 0.58, "", "#7c3aed")
draw_arrow(ax, 0.662, 0.58, 0.668, 0.58, "", "#059669")
draw_arrow(ax, 0.17, 0.418, 0.17, 0.362, "commitTurn / project", "#2563eb", lx=0.088)
draw_arrow(ax, 0.50, 0.418, 0.50, 0.362, "squashMerge / archive", "#7c3aed", lx=0.095)
draw_arrow(ax, 0.83, 0.418, 0.83, 0.362, "ensureFresh FTS5", "#059669", ls="--", lx=-0.085)
draw_arrow(ax, 0.50, 0.198, 0.50, 0.157, "pure Git plumbing (p50 = 47 ms @ 10K files)", "#0d9488", lx=0.185)

fig.subplots_adjust(left=0.005, right=0.995, top=0.995, bottom=0.005)
plt.savefig(os.path.join(OUT_DIR, "fig_architecture.pdf"), bbox_inches="tight", pad_inches=0.06)
plt.close()

# ==============================================================================
# Figure 2: Mapping Agent State onto Git's Native Object Model (no L0-L3 framing)
# ==============================================================================
fig, ax = plt.subplots(figsize=(11.2, 4.35), dpi=300)
ax.set_xlim(0.0, 1.0)
ax.set_ylim(0.0, 1.0)
ax.axis("off")

# Left side: Active Prompt Window (model-visible)
prompt_box = FancyBboxPatch(
    (0.015, 0.16), 0.255, 0.72,
    boxstyle="round,pad=0.012,rounding_size=0.020",
    facecolor="#eff6ff", edgecolor="#2563eb", linewidth=1.6, zorder=2
)
ax.add_patch(prompt_box)
ax.text(0.1425, 0.80, "Active Prompt Window", ha="center", va="center",
        fontweight="bold", fontsize=10.4, color="#0f172a", zorder=3)
ax.text(0.1425, 0.715, "(Model-Visible Context)", ha="center", va="center",
        fontsize=8.3, style="italic", color="#1d4ed8", zorder=3)
ax.text(
    0.1425, 0.45,
    "Fixed model weights\n"
    "(model-agnostic adapters)\n\n"
    "--first-parent projected\n"
    "conversation spine\n\n"
    "Head/tail previews +\n"
    "blob://<sha> pointers\n\n"
    "Append-only prefix across\n"
    "forward turns",
    ha="center", va="center", fontsize=8.4, color="#334155", linespacing=1.30, zorder=3
)

# Dashed vertical boundary
bx = 0.340
ax.plot([bx, bx], [0.14, 0.91], color="#dc2626", ls="--", lw=1.5, zorder=4)
ax.text(
    bx, 0.935, "Prompt / Git Boundary",
    ha="center", va="bottom", fontsize=9.0, fontweight="bold", color="#dc2626"
)

# Bidirectional transition arrows across the boundary
draw_arrow(ax, 0.282, 0.64, 0.395, 0.64, "offload / commitTurn", "#2563eb", ly=0.048)
draw_arrow(ax, 0.395, 0.40, 0.282, 0.40, "project / read / recall", "#0f766e", ls="--", ly=-0.048)

# Right container: Git Object Database (refs/harness/*)
git_bg = FancyBboxPatch(
    (0.405, 0.16), 0.580, 0.72,
    boxstyle="round,pad=0.012,rounding_size=0.020",
    facecolor="#f8fafc", edgecolor="#94a3b8", linewidth=1.2, zorder=1
)
ax.add_patch(git_bg)
ax.text(
    0.695, 0.935, "Git Object Database  (isolated refs/harness/*, zero host-repo pollution)",
    ha="center", va="bottom", fontsize=9.0, fontweight="bold", color="#0f172a"
)

# 2x2 Grid of native Git primitives matching Section 2.2 bullets
cards = [
    (
        0.424, 0.542, 0.254, 0.305, "#f0fdfa", "#0d9488",
        "Blobs  (Tool Outputs)",
        "git hash-object -w (>8 KiB)\nContent-addressed dedup\nExact retrieval via read"
    ),
    (
        0.712, 0.542, 0.254, 0.305, "#faf5ff", "#7c3aed",
        "Shadow Trees  (Snapshots)",
        "Private GIT_INDEX_FILE\nwrite-tree per mutating turn\nUser index & branches untouched"
    ),
    (
        0.424, 0.192, 0.254, 0.305, "#fffbeb", "#d97706",
        "Commits & Refs  (History)",
        "Co-atomic events + tree SHA\nsessions / agents / memory / skills\nAtomic chat + code rewind"
    ),
    (
        0.712, 0.192, 0.254, 0.305, "#ecfdf5", "#059669",
        "Parent2, Notes & FTS5",
        "parent2 compact & subagent merges\nGit notes verdicts + git bundle\nDisposable SQLite FTS5 cold recall"
    ),
]

for cx, cy, cw, ch, fc, ec, title, body in cards:
    p = FancyBboxPatch(
        (cx, cy), cw, ch,
        boxstyle="round,pad=0.008,rounding_size=0.016",
        facecolor=fc, edgecolor=ec, linewidth=1.4, zorder=2
    )
    ax.add_patch(p)
    ax.text(cx + cw / 2, cy + ch * 0.77, title, ha="center", va="center",
            fontweight="bold", fontsize=9.2, color="#0f172a", zorder=3)
    ax.text(cx + cw / 2, cy + ch * 0.34, body, ha="center", va="center",
            fontsize=8.0, color="#334155", linespacing=1.35, zorder=3)

# Bottom summary bar
ax.text(
    0.50, 0.065,
    "Every external harness artifact (outputs, snapshots, transcripts, subagents, memory, skills) maps onto immutable Git objects\n"
    "and exports atomically as a single portable session.bundle without touching git status or user branches.",
    ha="center", va="center", fontsize=8.2, color="#334155", linespacing=1.42,
    bbox=dict(boxstyle="round,pad=0.35", facecolor="#f8fafc", edgecolor="#cbd5e1", lw=0.9)
)

fig.subplots_adjust(left=0.005, right=0.995, top=0.995, bottom=0.005)
plt.savefig(os.path.join(OUT_DIR, "fig_state_hierarchy.pdf"), bbox_inches="tight", pad_inches=0.06)
plt.close()
print("Regenerated fig_architecture.pdf and fig_state_hierarchy.pdf")
