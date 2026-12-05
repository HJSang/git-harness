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
fig, ax = plt.subplots(figsize=(11.4, 5.85), dpi=300)
ax.set_xlim(0.0, 1.0)
ax.set_ylim(0.0, 1.0)
ax.axis("off")

# Layer 5 (Top)
draw_box(
    ax, 0.02, 0.85, 0.96, 0.125,
    "Layer 5: Surfaces & Evaluation Adapters (CLI / JSON-RPC 2.0 / Harbor)",
    "Interactive & headless CLI  |  --profile NDJSON  |  --bundle-out (100% timeout survival)  |  share / import handoff",
    "#f8fafc", "#64748b", title_y=0.69, body_y=0.28, fs_t=10.3, fs_b=8.4
)

# Narrow tool/hook attachment rail connecting Layers 3 & 4 into Layer 2
rail_y = 0.778
ax.plot([0.22, 0.78], [rail_y, rail_y], color="#64748b", ls=":", lw=1.2, zorder=3)
ax.plot([0.475, 0.475], [0.735, rail_y], color="#7c3aed", ls=":", lw=1.2, zorder=3)
ax.plot([0.78, 0.78], [0.735, rail_y], color="#059669", ls=":", lw=1.2, zorder=3)
draw_arrow(ax, 0.22, rail_y, 0.22, 0.732, "", "#2563eb", ls=":")
ax.text(
    0.50, rail_y + 0.002, "optional plugins attach to Layer 2 via narrow tool & hook interfaces",
    ha="center", va="center", fontsize=7.6, style="italic", color="#475569", zorder=5,
    bbox=dict(boxstyle="round,pad=0.16", facecolor="white", edgecolor="#cbd5e1", lw=0.7)
)

# Middle Row: Layers 2, 3, 4 (clean horizontal gaps + right margin at x=0.955 for bundle rail)
draw_box(
    ax, 0.02, 0.43, 0.285, 0.295,
    "Layer 2: Agent Runtime",
    "4-tool core (read / write / edit / bash)\nWave-parallel read/write execution\nOptional python_repl + host-RPC bridge\nturn/blobs offload  |  StuckLoop & Meter hooks",
    "#eff6ff", "#2563eb", title_y=0.83, body_y=0.39, fs_t=10.0, fs_b=7.9
)

draw_box(
    ax, 0.34, 0.43, 0.27, 0.295,
    "Layer 3: Subagent Orchestrator",
    "spawn (fork / orphan modes)\nLinked git worktrees\nReview gates -> Git notes\nsquashMerge / provenance-only / drop",
    "#faf5ff", "#7c3aed", title_y=0.83, body_y=0.39, fs_t=10.0, fs_b=7.9
)

draw_box(
    ax, 0.645, 0.43, 0.27, 0.295,
    "Layer 4: Knowledge, Review & Safety",
    "MemoryStore & SkillStore (orphan refs)\nCollaborationStore (refs/harness/reviews/*)\nDisposable SQLite FTS5 RecallIndex\nMCP stdio + OS Sandbox (seatbelt / bwrap)",
    "#ecfdf5", "#059669", title_y=0.83, body_y=0.39, fs_t=9.7, fs_b=7.8
)

# Layer 1: Session Store (two balanced lines)
draw_box(
    ax, 0.02, 0.205, 0.96, 0.145,
    "Layer 1: Git-Backed Session Store (refs/harness/sessions/*, archive/*, abandoned/*, imported/*)",
    "Coupled turn commits (events + turn/blobs + workspace tree)  |  --first-parent KV-cache projection\n"
    "Dual-parent compact & merge anchors  |  history show/diff/rewind  |  secret-scrubbed handoff bundles",
    "#fffbeb", "#d97706", title_y=0.75, body_y=0.31, fs_t=10.1, fs_b=8.2
)

# Layer 0: Git Plumbing (two balanced lines, no internal src/ path)
draw_box(
    ax, 0.02, 0.02, 0.96, 0.125,
    "Layer 0: Zero-Dependency Git Plumbing & Isolated Shadow Index",
    "Native loose-object I/O + private GIT_INDEX_FILE (zero host-repo pollution, bounded caches)\n"
    "Detached --git-dir mode (auto-excludes >25 MiB files, VM images, compiled binaries, unborn .git)",
    "#f0fdfa", "#0d9488", title_y=0.74, body_y=0.30, fs_t=10.1, fs_b=8.2
)

# Vertical Arrows (strictly acyclic downward dependencies)
draw_arrow(ax, 0.12, 0.838, 0.12, 0.735, "turn / events", "#334155", lx=0.056)

# Layer 5 -> Layer 1 bundle/share/import rail on far right (bypasses Layer 3 & 4 cleanly)
rail_x = 0.955
ax.plot([rail_x, rail_x], [0.838, 0.375], color="#64748b", ls="--", lw=1.3, zorder=4)
draw_arrow(ax, rail_x, 0.395, rail_x, 0.360, "", "#64748b", ls="--")
ax.text(
    rail_x, 0.585, "bundle / share / import",
    ha="center", va="center", rotation=90, fontsize=7.8, color="#475569", zorder=5,
    bbox=dict(boxstyle="round,pad=0.16", facecolor="white", edgecolor="none", alpha=0.95)
)

draw_arrow(ax, 0.172, 0.418, 0.172, 0.362, "commitTurn / project", "#2563eb", lx=0.082)
draw_arrow(ax, 0.485, 0.418, 0.485, 0.362, "squashMerge / archive", "#7c3aed", lx=0.088)
draw_arrow(ax, 0.782, 0.418, 0.782, 0.362, "ensureFresh FTS5", "#059669", ls="--", lx=-0.075)
draw_arrow(ax, 0.50, 0.193, 0.50, 0.157, "pure Git plumbing (p50 = 47 ms @ 10K files)", "#0d9488", lx=0.185)

fig.subplots_adjust(left=0.005, right=0.995, top=0.995, bottom=0.005)
plt.savefig(os.path.join(OUT_DIR, "fig_architecture.pdf"), bbox_inches="tight", pad_inches=0.06)
plt.close()

# ==============================================================================
# Figure 2: Mapping Agent State onto Git's Native Object Model
# ==============================================================================
fig, ax = plt.subplots(figsize=(11.4, 4.45), dpi=300)
ax.set_xlim(0.0, 1.0)
ax.set_ylim(0.0, 1.0)
ax.axis("off")

# Left side: Active Prompt Window (model-visible)
prompt_box = FancyBboxPatch(
    (0.015, 0.165), 0.245, 0.715,
    boxstyle="round,pad=0.012,rounding_size=0.020",
    facecolor="#eff6ff", edgecolor="#2563eb", linewidth=1.6, zorder=2
)
ax.add_patch(prompt_box)
ax.text(0.1375, 0.805, "Active Prompt Window", ha="center", va="center",
        fontweight="bold", fontsize=10.3, color="#0f172a", zorder=3)
ax.text(0.1375, 0.725, "(Model-Visible Context)", ha="center", va="center",
        fontsize=8.2, style="italic", color="#1d4ed8", zorder=3)
ax.text(
    0.1375, 0.45,
    "Compact Turn-0 prompt\n"
    "(<1.5K tok, 4 core tools)\n\n"
    "--first-parent projected\n"
    "conversation spine\n\n"
    "Head/tail previews +\n"
    "blob://<sha> pointers\n\n"
    "Append-only prefix for\n"
    "KV-cache reuse",
    ha="center", va="center", fontsize=8.3, color="#334155", linespacing=1.28, zorder=3
)

# Dashed vertical boundary (generous horizontal channel x=0.275..0.415)
bx = 0.345
ax.plot([bx, bx], [0.15, 0.90], color="#dc2626", ls="--", lw=1.4, zorder=3)
ax.text(
    bx, 0.932, "Prompt / Git Boundary",
    ha="center", va="bottom", fontsize=9.0, fontweight="bold", color="#dc2626"
)

# Bidirectional transition arrows across the boundary (clean white pill labels)
draw_arrow(ax, 0.274, 0.65, 0.408, 0.65, "offload / commitTurn", "#2563eb", ly=0.058)
draw_arrow(ax, 0.408, 0.38, 0.274, 0.38, "project / read / recall", "#0f766e", ls="--", ly=-0.058)

# Right container: Git Object Database (refs/harness/*)
git_bg = FancyBboxPatch(
    (0.420, 0.165), 0.565, 0.715,
    boxstyle="round,pad=0.012,rounding_size=0.020",
    facecolor="#f8fafc", edgecolor="#94a3b8", linewidth=1.2, zorder=1
)
ax.add_patch(git_bg)
ax.text(
    0.7025, 0.932, "Git Object Database  (isolated refs/harness/*, zero host-repo pollution)",
    ha="center", va="bottom", fontsize=9.0, fontweight="bold", color="#0f172a"
)

# 2x2 Grid of native Git primitives matching Section 2.2 bullets
cards = [
    (
        0.438, 0.545, 0.252, 0.305, "#f0fdfa", "#0d9488",
        "Blobs  (Tool Outputs)",
        "Attached at turn/blobs/<sha> (>8 KiB)\nGC-safe & content-addressed\nExact retrieval via read"
    ),
    (
        0.715, 0.545, 0.252, 0.305, "#faf5ff", "#7c3aed",
        "Shadow Trees  (Snapshots)",
        "Private GIT_INDEX_FILE\nwrite-tree per mutating turn\nUser index & branches untouched"
    ),
    (
        0.438, 0.195, 0.252, 0.305, "#fffbeb", "#d97706",
        "Commits & Refs  (History)",
        "Events + turn/blobs + workspace tree\nsessions, agents, memory, skills, imported\nCoupled chat + code rewind"
    ),
    (
        0.715, 0.195, 0.252, 0.305, "#ecfdf5", "#059669",
        "Parent2, Notes & FTS5",
        "parent2 compact & subagent merges\nReview notes + scrubbed git bundles\nDisposable SQLite FTS5 cold recall"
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
            fontweight="bold", fontsize=9.1, color="#0f172a", zorder=3)
    ax.text(cx + cw / 2, cy + ch * 0.34, body, ha="center", va="center",
            fontsize=7.9, color="#334155", linespacing=1.35, zorder=3)

# Bottom summary bar
ax.text(
    0.50, 0.065,
    "Every external harness artifact (outputs, snapshots, transcripts, subagents, memory, skills) maps onto immutable Git objects\n"
    "and exports as a single portable session.bundle (or secret-scrubbed handoff bundle) without touching git status or user branches.",
    ha="center", va="center", fontsize=8.1, color="#334155", linespacing=1.42,
    bbox=dict(boxstyle="round,pad=0.35", facecolor="#f8fafc", edgecolor="#cbd5e1", lw=0.9)
)

fig.subplots_adjust(left=0.005, right=0.995, top=0.995, bottom=0.005)
plt.savefig(os.path.join(OUT_DIR, "fig_state_hierarchy.pdf"), bbox_inches="tight", pad_inches=0.06)
plt.close()
print("Regenerated fig_architecture.pdf and fig_state_hierarchy.pdf")
