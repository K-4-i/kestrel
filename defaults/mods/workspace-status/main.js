// Modified by Kestrel Contributors (2026) from upstream Herdr (herdr-app, Apache-2.0). See NOTICE.
import { View, div, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { spaces, panes, focused, agents, theme, run, window, keys, shared, exec, home, layout, updates } from "herdr";

function parseQuotaSnapshot(raw) {
  const txt = (raw || "").trim();
  if (!txt) return null;
  try {
    const data = JSON.parse(txt);
    let minRem = null;
    let maxUsed = null;
    let plan = "";
    let reset = "";
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      for (const [k, v] of Object.entries(node)) {
        const lk = k.toLowerCase();
        if (typeof v === "string" && !plan && (lk === "plan" || lk === "tier" || lk === "plan_name" || lk === "planname")) {
          plan = v.trim();
        }
        if (typeof v === "string" && !reset && (lk.includes("reset") && v.trim())) {
          reset = v.trim();
        }
        if (typeof v === "number" && Number.isFinite(v)) {
          if (lk.includes("remaining") && (lk.includes("pct") || lk.includes("percent"))) {
            const pct = v <= 1 && v >= 0 && lk.includes("frac") ? v * 100 : v;
            if (pct >= 0 && pct <= 100) minRem = minRem === null ? pct : Math.min(minRem, pct);
          } else if (lk.includes("remaining") && lk.includes("frac")) {
            const pct = v * 100;
            if (pct >= 0 && pct <= 100) minRem = minRem === null ? pct : Math.min(minRem, pct);
          } else if (lk.includes("used") && (lk.includes("pct") || lk.includes("percent"))) {
            if (v >= 0 && v <= 100) maxUsed = maxUsed === null ? v : Math.max(maxUsed, v);
          }
        }
        if (typeof v === "object") walk(v);
      }
    };
    walk(data);
    const remaining = minRem !== null ? Math.round(minRem) : maxUsed !== null ? Math.round(100 - maxUsed) : null;
    if (remaining !== null) {
      return {
        remaining,
        label: `Quota ${remaining}%`,
        detail: [plan, `${remaining}% remaining`, reset ? `resets ${reset}` : ""].filter(Boolean).join(" · "),
      };
    }
    if (plan) return { remaining: null, label: plan.slice(0, 18), detail: plan };
  } catch {
    const m = txt.match(/(\d{1,3})\s*%\s*(?:remaining|left)/i) || txt.match(/(?:remaining|quota)[^\d]{0,12}(\d{1,3})\s*%/i);
    if (m) {
      const rem = Math.max(0, Math.min(100, parseInt(m[1], 10)));
      return { remaining: rem, label: `Quota ${rem}%`, detail: txt.split("\n")[0].slice(0, 120) };
    }
  }
  return null;
}

function findNode(node, id) {
  if (!node) return null;
  if (node.id === id) return node;
  for (const c of node.children ?? []) {
    const f = findNode(c, id);
    if (f) return f;
  }
  return null;
}

export default class WorkspaceStatus extends View {
  init(_props, cx) {
    this.gitDiff = null;
    this.lastCwd = null;
    this.agyServerActive = false;
    this.quota = null;
    this.quotaLoading = false;
    if (home() !== "/fixture") {
      this.refreshDiff(cx);
      this.refreshAgyServer(cx);
      this.refreshQuota(cx);
      cx.timer.every(5000, (cx) => this.refreshDiff(cx));
      cx.timer.every(30000, (cx) => this.refreshAgyServer(cx));
      cx.timer.every(300000, (cx) => this.refreshQuota(cx));
    }
  }

  refreshAgyServer(cx) {
    if (home() === "/fixture") return;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; agy server status 2>&1'], { timeout: 4000 });
        const out = (r.stdout || r.stderr || "").trim();
        this.agyServerActive = r.code === 0 && !/\binactive\b|\bnot running\b|\bstopped\b/i.test(out);
      } catch {
        this.agyServerActive = false;
      }
      cx.notify();
    });
  }

  refreshQuota(cx) {
    if (home() === "/fixture" || this.quotaLoading) return;
    this.quotaLoading = true;
    cx.spawn(async (cx) => {
      try {
        const r = await exec("sh", ["-c", 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; agy usage --json 2>/dev/null'], { timeout: 10000 });
        if (r.code === 0 && r.stdout) {
          this.quota = parseQuotaSnapshot(r.stdout);
        }
      } catch {}
      this.quotaLoading = false;
      cx.notify();
    });
  }

  refreshDiff(cx) {
    if (home() === "/fixture") return;
    const space = spaces().find((s) => s.active);
    const f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const cwd = pane?.cwd || f?.cwd || space?.folder;
    const on = space?.machine ?? null;
    this.lastCwd = cwd;
    if (!cwd) {
      this.gitDiff = null;
      return;
    }
    cx.spawn(async (cx) => {
      try {
        const st = await exec("git", ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], { cwd, on });
        if (st.code !== 0) {
          this.gitDiff = null;
        } else {
          const files = (st.stdout || "").split("\n").filter((l) => l.trim().length > 0).length;
          let added = 0;
          let removed = 0;
          if (files > 0) {
            const num = await exec("git", ["--no-optional-locks", "diff", "--numstat", "HEAD"], { cwd, on });
            if (num.code === 0 && num.stdout) {
              for (const line of num.stdout.split("\n")) {
                const [a, d] = line.split("\t");
                if (Number.isFinite(Number(a))) added += Number(a);
                if (Number.isFinite(Number(d))) removed += Number(d);
              }
            }
          }
          this.gitDiff = { files, added, removed };
        }
      } catch {
        this.gitDiff = null;
      }
      cx.notify();
    });
  }

  // The palette key as actually bound, not a hardcoded one; without a
  // binding the hint stays useful ("commands") instead of lying.
  hint(t) {
    const mac = window()?.platform === "macos";
    const mod = { cmd: mac ? "⌘" : "Ctrl+", ctrl: mac ? "⌃" : "Ctrl+", shift: mac ? "⇧" : "Shift+", alt: mac ? "⌥" : "Alt+", option: mac ? "⌥" : "Alt+" };
    const b = keys().find((k) => k.section === "global" && k.action === "app.palette");
    const parts = b && b.keys.endsWith("--") ? [...b.keys.slice(0, -2).split("-"), "-"] : b?.keys.split("-");
    const key = parts && parts.map((p) => mod[p.toLowerCase()] ?? p.toUpperCase()).join("");
    return key ? `${key}  commands` : "commands";
  }

  render(cx) {
    const t = theme();
    const space = spaces().find(s => s.active);
    const f = focused();
    const pane = f?.pane ? panes().find((p) => p.pane === f.pane) : null;
    const cwd = pane?.cwd || f?.cwd || space?.folder;
    if (home() !== "/fixture" && cwd !== this.lastCwd) {
      this.refreshDiff(cx);
    }
    const list = agents();
    const needs = list.filter(a => a.status === "blocked").length;
    const vx = { enabled: false, project: "", location: "global", model: "", shared_server: false, effort: "", mode: "", ...(shared("vertex") ?? {}) };
    const vxText = vx.enabled
      ? `Vertex AI: ${vx.project || "configured"} (${vx.location || "global"})${vx.model ? ` · ${vx.model}` : ""}`
      : vx.model
        ? `agy: ${vx.model}${vx.effort ? ` (${vx.effort})` : ""}`
        : "Vertex AI: off";
    const up = updates();
    const quotaColor = this.quota?.remaining !== null && this.quota?.remaining !== undefined
      ? this.quota.remaining <= 15
        ? t.blocked
        : this.quota.remaining <= 35
          ? t.working
          : t.ansi2
      : t.dim;
    const label = (icon, text) => h_flex().gap(6).items_center().child(svg(`mods/workspace-chrome/${icon}.svg`).size(13)).child(text);
    return h_flex().size_full().px(14).gap(12).items_center().bg(t.chrome).border_t(1).border_color(t.border).text_size(11.8).text_color(t.muted)
      .child(label(space?.machine ? "server" : "monitor", space?.machine ?? "This computer"))
      .when(Boolean(space?.branch), el => el.child(label("branch", space.branch)))
      .when(Boolean(this.gitDiff && this.gitDiff.files > 0), el =>
        el.child(
          h_flex()
            .id("git-diff-badge")
            .gap(5)
            .px(6)
            .py(1)
            .rounded(4)
            .bg(t.raised)
            .items_center()
            .cursor_pointer()
            .hover(s => s.bg(t.hover).text_color(t.foreground))
            .on_click(() => {
              const L = layout();
              const panel = findNode(L, "panel");
              const body = findNode(L, "panel-body");
              if (panel && !panel.hidden && body?.active === "changes") {
                run("layout.hide", { id: "panel" });
              } else {
                run("layout.select", { stack: "panel-body", child: "changes" });
                run("layout.show", { id: "panel" });
              }
            })
            .child(div().text_color(t.foreground).child(`${this.gitDiff.files} changed`))
            .when(this.gitDiff.added > 0 || this.gitDiff.removed > 0, sub =>
              sub.child(div().text_color(t.done).child(`+${this.gitDiff.added}`)).child(div().text_color(t.blocked).child(`-${this.gitDiff.removed}`)),
            ),
        ),
      )
      .child(h_flex().gap(6).items_center().child(div().size(6).rounded(3).bg(t.dim)).child(`${list.length} agents`)
        .when(needs > 0, el => el.child(div().text_color(t.blocked).child(`· ${needs} needs you`))))
      .child(
        h_flex()
          .id("vertex-status")
          .gap(6)
          .px(7)
          .py(2)
          .rounded(5)
          .items_center()
          .cursor_pointer()
          .hover(s => s.bg(t.hover).text_color(t.foreground))
          .on_click(() => run("app.settings", { section: "vertex" }))
          .child(div().size(6).rounded(3).bg(vx.enabled ? t.accent : t.dim))
          .child(vxText),
      )
      .when(Boolean(vx.shared_server || this.agyServerActive), (el) =>
        el.child(
          h_flex()
            .id("agy-server-pill")
            .gap(5)
            .px(6)
            .py(2)
            .rounded(5)
            .items_center()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(this.agyServerActive ? "Antigravity shared CLI server is running (click to manage)" : "Shared server mode enabled but server is stopped (click to start)")
            .on_click(() => run("app.settings", { section: "vertex" }))
            .child(div().size(6).rounded(3).bg(this.agyServerActive ? t.ansi2 : t.working))
            .child(this.agyServerActive ? "agy srv" : "srv off"),
        ),
      )
      .when(Boolean(this.quota), (el) =>
        el.child(
          h_flex()
            .id("agy-quota-pill")
            .gap(5)
            .px(6)
            .py(2)
            .rounded(5)
            .items_center()
            .cursor_pointer()
            .hover((s) => s.bg(t.hover).text_color(t.foreground))
            .tooltip(`${this.quota?.detail || "Antigravity account quota"} — click to refresh`)
            .on_click((_e, cx) => this.refreshQuota(cx))
            .child(div().size(6).rounded(3).bg(quotaColor))
            .child(this.quotaLoading ? "Quota…" : this.quota?.label || "Quota"),
        ),
      )
      .child(
        div()
          .id("launch-agy")
          .px(7)
          .py(2)
          .rounded(5)
          .text_color(t.foreground)
          .bg(t.raised)
          .hover(s => s.bg(t.selected))
          .cursor_pointer()
          .on_click(() => {
            const argv = [
              "agy",
              ...(vx.shared_server ? ["--server"] : []),
              ...(vx.model?.trim() ? ["--model", vx.model.trim()] : []),
              ...(vx.effort?.trim() ? ["--effort", vx.effort.trim()] : []),
              ...(vx.mode?.trim() ? ["--mode", vx.mode.trim()] : []),
            ];
            run("tab.new", { name: "Antigravity", space: space?.id, argv });
          })
          .child("+ agy"),
      )
      .when(Boolean(up?.app?.ready), (el) =>
        el.child(
          div()
            .id("kestrel-update-pill")
            .px(7)
            .py(2)
            .rounded(5)
            .bg(t.accent)
            .text_color(t.accent_foreground)
            .font_semibold()
            .cursor_pointer()
            .tooltip(`Kestrel ${up.app.ready} is downloaded and ready — click to review and restart`)
            .on_click(() => run("app.settings", { section: "updates" }))
            .child(`⬆ Update ${up.app.ready}`),
        ),
      )
      .child(div().flex_1())
      .child(div().id("palette").text_color(t.dim).on_click(() => run("app.palette")).child(this.hint(t)));
  }
}
