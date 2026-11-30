import json, os
import matplotlib
matplotlib.use("Agg")
import matplotlib.pyplot as plt
from matplotlib.lines import Line2D
import numpy as np

plt.rcParams.update({
    "font.family": "serif",
    "font.size": 9,
    "axes.titlesize": 10,
    "axes.labelsize": 9,
    "legend.fontsize": 8,
    "xtick.labelsize": 8,
    "ytick.labelsize": 8,
    "axes.spines.top": False,
    "axes.spines.right": False,
    "axes.grid": True,
    "grid.alpha": 0.25,
    "grid.linestyle": "--",
    "pdf.fonttype": 42,
    "ps.fonttype": 42,
})

OUT_DIR = os.path.dirname(os.path.abspath(__file__))
data = json.load(open(os.path.join(OUT_DIR, "stats_summary.json")))
pi, gh = data["pi"], data["v71"]
tasks = sorted(set(pi) & set(gh))

# ---- Figure: KV-Cache Hit Rate CDF + Uncached Prefill Comparison (2-panel) ----
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(8.6, 2.95), dpi=300)

paired_cr = [(100 * pi[t]["cache_rate"], 100 * gh[t]["cache_rate"])
             for t in tasks if pi[t]["cache_rate"] is not None and gh[t]["cache_rate"] is not None]
cr_pi = sorted(x for x, _ in paired_cr)
cr_gh = sorted(y for _, y in paired_cr)
med_pi, med_gh = float(np.median(cr_pi)), float(np.median(cr_gh))

try:
    from scipy.stats import wilcoxon
    w_stat, w_pval = wilcoxon([y - x for x, y in paired_cr])
    p_str = f"Wilcoxon p = {w_pval:.3f}"
except Exception:
    p_str = f"n = {len(paired_cr)}"

ax1.plot(cr_pi, np.linspace(1 / len(cr_pi), 1.0, len(cr_pi)), label=f"pi (med {med_pi:.1f}%)", color="#64748b", lw=1.8, ls="--")
ax1.plot(cr_gh, np.linspace(1 / len(cr_gh), 1.0, len(cr_gh)), label=f"git-harness (med {med_gh:.1f}%)", color="#2563eb", lw=2.2)
ax1.set_xlim(60, 100)
ax1.set_xlabel("Per-Task KV-Cache Hit Rate (%)")
ax1.set_ylabel("Empirical CDF (89 Tasks)")
ax1.set_title(f"(a) Per-Task KV-Cache CDF ({p_str})", pad=8)
ax1.legend(loc="upper left", frameon=True, framealpha=0.92)

w_pi = 100 * (1 - sum(pi[t]["cache_tok"] for t in tasks) / sum(pi[t]["in_tok"] for t in tasks))
w_gh = 100 * (1 - sum(gh[t]["cache_tok"] for t in tasks) / sum(gh[t]["in_tok"] for t in tasks))
rel_red = 100 * (w_pi - w_gh) / w_pi

labels = ["pi", "git-harness"]
vals = [w_pi, w_gh]
colors = ["#94a3b8", "#2563eb"]
bars = ax2.bar(labels, vals, color=colors, width=0.42, edgecolor="#1e293b", lw=0.6)
for b, v in zip(bars, vals):
    ax2.text(b.get_x() + b.get_width() / 2, v + 0.16, f"{v:.2f}%", ha="center", va="bottom", fontweight="bold", fontsize=9.0)
ax2.text(0.5, max(vals) + 0.95, f"{rel_red:.1f}% lower uncached prefill", ha="center", va="bottom",
         fontsize=8.3, color="#1d4ed8", fontweight="bold")
ax2.set_ylim(0, max(vals) + 1.65)
ax2.set_ylabel("Uncached Prefill Rate (%)")
ax2.set_title("(b) Weighted Uncached Prefill (1 - R_cache)", pad=8)

plt.tight_layout(w_pad=3.0)
plt.savefig(os.path.join(OUT_DIR, "fig_kvcache.pdf"), bbox_inches="tight")
plt.close()

# ---- Figure: Cost Parity + Git Overhead CDF (2-panel) ----
fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(8.2, 2.9), dpi=300)

def est_cost(rec):
    return (rec["uncached_tok"] * 3.0 + rec["cache_tok"] * 0.30 + rec["out_tok"] * 15.0) / 1e6

xs = [max(0.005, est_cost(pi[t])) for t in tasks]
ys = [max(0.005, est_cost(gh[t])) for t in tasks]
n_both_pass = n_gh_win = n_pi_win = n_both_fail = 0
cols = []
for t in tasks:
    if gh[t]["pass_"] and not pi[t]["pass_"]:
        cols.append("#16a34a")
        n_gh_win += 1
    elif pi[t]["pass_"] and not gh[t]["pass_"]:
        cols.append("#d97706")
        n_pi_win += 1
    elif gh[t]["pass_"] and pi[t]["pass_"]:
        cols.append("#2563eb")
        n_both_pass += 1
    else:
        cols.append("#dc2626")
        n_both_fail += 1

med_cost_pi = float(np.median([est_cost(pi[t]) for t in tasks]))
med_cost_gh = float(np.median([est_cost(gh[t]) for t in tasks]))
mean_cost_pi = float(np.mean([est_cost(pi[t]) for t in tasks]))
mean_cost_gh = float(np.mean([est_cost(gh[t]) for t in tasks]))

ax1.scatter(xs, ys, c=cols, s=18, alpha=0.78, edgecolors="white", lw=0.3)
ax1.plot([0.005, 20], [0.005, 20], ls="--", color="#64748b", lw=1.0)
ax1.set_xscale("log")
ax1.set_yscale("log")
ax1.set_xlim(0.008, 12)
ax1.set_ylim(0.008, 12)
ax1.set_xlabel("pi Est. Cost per Task (USD, 10:1 cache)")
ax1.set_ylabel("git-harness Est. Cost (USD)")
ax1.set_title(f"(a) Per-Task Cost (Mean: \\${mean_cost_gh:.2f} vs \\${mean_cost_pi:.2f})", pad=8)
handles = [
    Line2D([0], [0], marker="o", color="w", markerfacecolor="#2563eb", markersize=5, label=f"Both Pass ({n_both_pass})"),
    Line2D([0], [0], marker="o", color="w", markerfacecolor="#16a34a", markersize=5, label=f"git-harness Win ({n_gh_win})"),
    Line2D([0], [0], marker="o", color="w", markerfacecolor="#d97706", markersize=5, label=f"pi Win ({n_pi_win})"),
    Line2D([0], [0], marker="o", color="w", markerfacecolor="#dc2626", markersize=5, label=f"Both Fail ({n_both_fail})"),
]
ax1.legend(handles=handles, loc="upper left", frameon=True, framealpha=0.92, fontsize=7.4)

gp_gh = sorted([gh[t]["git_pct"] for t in tasks if gh[t]["git_pct"] is not None])
med_gp, mean_gp = float(np.median(gp_gh)), float(np.mean(gp_gh))
ax2.plot(gp_gh, np.linspace(1 / len(gp_gh), 1.0, len(gp_gh)),
         label=f"git-harness (med {med_gp:.2f}%, mean {mean_gp:.2f}%)", color="#0d9488", lw=2.2)
ax2.set_xscale("log")
ax2.set_xlim(0.01, 35)
ax2.axvline(1.0, color="#dc2626", ls=":", lw=1.1, label="1.0% Overhead Line")
ax2.set_xlabel("Git Checkpoint Overhead (% of Wall Time, log)")
ax2.set_ylabel("Empirical CDF (89 Tasks)")
ax2.set_title("(b) Git Plumbing Overhead Across 89 Tasks", pad=8)
ax2.legend(loc="lower right", frameon=True, framealpha=0.92, fontsize=7.4)

plt.tight_layout(w_pad=2.8)
plt.savefig(os.path.join(OUT_DIR, "fig_cost_overhead.pdf"), bbox_inches="tight")
plt.close()

# ---- Figure: Multi-Scale Latency Scaling ----
scale_path = os.path.join(OUT_DIR, "bench_scale.json")
if os.path.exists(scale_path):
    sc = json.load(open(scale_path))
    ns = [r["n"] for r in sc]
    p50 = [r["commit_p50"] for r in sc]
    p95 = [r["commit_p95"] for r in sc]
    proj = [r["proj_cold"] for r in sc]
    fig, ax = plt.subplots(figsize=(3.6, 2.35), dpi=300)
    ax.plot(ns, p50, marker="o", color="#2563eb", lw=2.0, label="commitTurn p50")
    ax.plot(ns, p95, marker="s", color="#60a5fa", lw=1.4, ls="--", label="commitTurn p95")
    ax.plot(ns, proj, marker="^", color="#0d9488", lw=1.6, label="project(HEAD) cold")
    ax.axhline(100, color="#dc2626", ls=":", lw=1.0, label="P0-6 Target (100 ms)")
    ax.set_xscale("log")
    ax.set_xlabel("Tracked Repository Files (N, log scale)")
    ax.set_ylabel("Latency (ms)")
    ax.set_title("Shadow-Index Scaling (100 to 20,000 Files)")
    ax.legend(loc="upper left", frameon=True, framealpha=0.92, fontsize=7.2)
    plt.tight_layout()
    plt.savefig(os.path.join(OUT_DIR, "fig_scaling.pdf"), bbox_inches="tight")
    plt.close()

# ---- Figure: 4-Arm Live Causal Component Ablation ----
abl_path = os.path.join(OUT_DIR, "ablation_summary.json")
if os.path.exists(abl_path):
    abl = json.load(open(abl_path))
    order = ["No blob://", "No StuckLoopHook", "Full v0.7.1", "pi v0.83.0", "No subagent"]
    disp  = ["No blob://\noffload", "No Stuck\nHook", "Full\ngit-harness", "pi\n(ref)", "git-harness\n(Git core)"]
    cols  = ["#ef4444", "#f97316", "#0ea5e9", "#64748b", "#16a34a"]

    pass_pct = [100 * abl[k]["pass"] / 15.0 for k in order]
    tos      = [abl[k]["timeouts"] for k in order]
    med_cost = [abl[k]["med_cost"] for k in order]
    mean_dur = [abl[k]["mean_dur"] for k in order]

    fig, (ax1, ax2) = plt.subplots(1, 2, figsize=(7.4, 2.85), dpi=300)

    bars1 = ax1.bar(disp, pass_pct, color=cols, width=0.56, edgecolor="#1e293b", lw=0.6)
    for b, p, to in zip(bars1, pass_pct, tos):
        lbl = f"{p:.1f}%\n({to} TO)"
        ax1.text(b.get_x() + b.get_width() / 2, p + 1.8, lbl, ha="center", va="bottom", fontsize=7.2, fontweight="bold")
    ax1.set_ylim(0, 114)
    ax1.set_ylabel("Pass@1 on 15 Hard Tasks (%)")
    ax1.set_title("(a) Accuracy & Timeouts (Single-Seed Ablation)")

    bars2 = ax2.bar(disp, med_cost, color=cols, width=0.56, edgecolor="#1e293b", lw=0.6)
    for b, c, md in zip(bars2, med_cost, mean_dur):
        ax2.text(b.get_x() + b.get_width() / 2, c + 0.015, f"${c:.2f}\n({int(round(md))}s)", ha="center", va="bottom", fontsize=7.0, fontweight="bold")
    ax2.set_ylim(0, 0.72)
    ax2.set_ylabel("Median Est. Cost / Task (USD)")
    ax2.set_title("(b) Median Cost & Mean Duration")

    plt.tight_layout()
    plt.savefig(os.path.join(OUT_DIR, "fig_ablation.pdf"), bbox_inches="tight")
    plt.close()

print("Regenerated clean unversioned core figures.")
