// Modified by Kestrel Contributors (2026) from upstream Herdr (herdr-app, Apache-2.0). See NOTICE.
import { View, div, svg, image } from "gpui-kit";
import { h_flex, v_flex, InputState, Input } from "gpui-base";
import { theme, spaces, panes, knownAgents, run, openOverlay, closeOverlay, props, window, keys, shared, setShared } from "herdr";

// The last agents each machine reported, shown at once while knownAgents() checks again.
const KNOWN = "new-menu.agents";

function shortcut(name) {
  const k = keys().find(b => b.section === "global" && b.action === name);
  if (!k?.keys.trim()) return "";
  const mac = window()?.platform === "macos";
  const names = mac ? { ctrl: "⌃", alt: "⌥", shift: "⇧", cmd: "⌘", fn: "fn" } : { ctrl: "Ctrl", alt: "Alt", shift: "Shift", cmd: "Super", fn: "Fn" };
  const alias = { secondary: mac ? "cmd" : "ctrl", super: "cmd", win: "cmd" };
  return k.keys.trim().split(/\s+/).map(stroke => {
    const parts = stroke.split("-");
    let key = parts.pop();
    if (key === "") { key = "-"; parts.pop(); }
    const held = new Set(parts.map(m => alias[m.toLowerCase()] ?? m.toLowerCase()));
    if (/^[A-Z]$/.test(key)) held.add("shift");
    const label = key.length === 1 ? key.toUpperCase() : key[0].toUpperCase() + key.slice(1).toLowerCase();
    return [...Object.keys(names).filter(m => held.has(m)).map(m => names[m]), label].join(mac ? "" : "+");
  }).join(" ");
}

export default class NewMenu extends View {
  init(_props, cx) {
    const machine = spaces().find(s => s.active)?.machine;
    const where = machine ?? "";
    this.agents = shared(KNOWN)?.[where] ?? [];
    this.customName = "";
    this.nameFocused = false;
    this.nameInput = InputState.new({ placeholder: "Custom tab name (optional)…" });
    this.nameInput.on("focus", (_e, cx) => { this.nameFocused = true; cx.notify(); });
    this.nameInput.on("blur", (_e, cx) => { this.nameFocused = false; cx.notify(); });
    this.nameInput.on("change", (_e, cx) => { this.customName = this.nameInput.value(); cx.notify(); });
    this.nameInput.on("submit", () => {
      const space = spaces().find(s => s.active);
      const name = this.customName.trim() || undefined;
      closeOverlay(props().overlay);
      run("tab.new", { space: space?.id, ...(name ? { name } : {}) });
    });
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async cx => {
      try {
        this.agents = await knownAgents({ on: machine });
        setShared(KNOWN, { ...shared(KNOWN), [where]: this.agents });
      }
      catch { this.failed = true; }
      cx.notify();
    });
  }
  row(id, icon, name, action, hint = "", enabled = true) {
    const t = theme();
    return h_flex().id(id).h(31).px(9).gap(10).rounded(7).items_center().flex_none()
      .text_color(enabled ? t.foreground : t.dim).when(enabled, el => el.hover(s => s.bg(t.selected)))
      .on_click(() => { if (enabled) { closeOverlay(props().overlay); action(); } })
      .child(icon).child(div().flex_1().child(name)).child(div().text_size(11).text_color(t.dim).child(hint));
  }
  render() {
    const t = theme();
    const space = spaces().find(s => s.active);
    const custom = this.customName?.trim();
    const vx = { enabled: false, project: "", location: "global", model: "", shared_server: false, effort: "", mode: "", hub_port: "4400", ...(shared("vertex") ?? {}) };
    const agyArgv = (runArgs) => {
      if (runArgs?.[0] !== "agy") return runArgs;
      const out = ["agy"];
      if (vx.shared_server) out.push("--server");
      if (runArgs.length > 1) out.push(...runArgs.slice(1));
      if (vx.model?.trim()) out.push("--model", vx.model.trim());
      if (vx.effort?.trim()) out.push("--effort", vx.effort.trim());
      if (vx.mode?.trim()) out.push("--mode", vx.mode.trim());
      return out;
    };
    const installed = this.agents.filter(a => a.installed);
    const choices = [...installed, ...this.agents.filter(a => !a.installed).slice(0, 2)];
    return v_flex().min_h(0).w_full().h(Math.min(620, 329 + Math.max(1, choices.length) * 31)).bg(t.popover).p(5).text_size(12.8)
      .id("new-menu").track_focus(this.handle)
      .on_key_down((e) => {
        if (this.nameFocused) return;
        if (e.modifiers.control || e.modifiers.platform || e.modifiers.alt) return;
        const agent = /^[1-9]$/.test(e.key) ? installed[Number(e.key) - 1] : null;
        if (!agent) return;
        closeOverlay(props().overlay);
        run("tab.new", { name: custom || agent.name, space: space?.id, argv: agyArgv(agent.run) });
      })
      .child(
        div()
          .px(5)
          .pt(4)
          .pb(4)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(
            h_flex()
              .h(30)
              .px(8)
              .items_center()
              .rounded(6)
              .border_1()
              .border_color(this.nameFocused ? t.accent : t.input)
              .bg(t.background)
              .child(Input.new(this.nameInput).flex_1().h_full().text_size(12).text_color(t.foreground)),
          ),
      )
      .child(this.row("terminal", svg("icons/shell.svg").size(14), custom ? `Terminal (“${custom}”)` : "Terminal", () => run("tab.new", { space: space?.id, ...(custom ? { name: custom } : {}) }), shortcut("tab.new")))
      .child(this.row("artifacts-tab", svg("mods/brain/brain.svg").size(14).text_color(t.accent), custom ? `Artifacts & Notes (“${custom}”)` : "Artifacts & Notes Studio", () => run("tab.new", { name: custom || "Artifacts", space: space?.id, mod: "brain", props: { mode: "artifacts" } }), "Markdown · Mermaid", Boolean(space)))
      .child(this.row("agy-agentview", image("icons/antigravity.svg").size(14), "Antigravity Agent View", () => run("tab.new", { name: custom || "Agent View", space: space?.id, argv: ["agy", "agentview", "--needs-you"] }), "agy 1.6", Boolean(space)))
      .child(this.row("agy-hub", svg("mods/brain/swarm.svg").size(14).text_color(t.accent), `Antigravity Web Hub (:${(vx.hub_port || "4400").trim() || "4400"})`, () => run("tab.new", { name: custom || "Antigravity Hub", space: space?.id, argv: ["agy", "--hub", "--hub-port", (vx.hub_port || "4400").trim() || "4400"] }), "--hub", Boolean(space)))
      .child(div().px(9).pt(8).pb(4).text_size(11).text_color(t.dim).child("Start an agent"))
      .child(v_flex().flex_1().min_h(0).overflow_y_scrollbar()
        .children(choices.map((a, i) => this.row(a.key, a.tint ? svg(a.icon).size(14).text_color(t.foreground) : image(a.icon).size(14), a.key === "antigravity" && vx.enabled ? "Antigravity (Vertex AI)" : a.name,
          () => run("tab.new", { name: custom || a.name, space: space?.id, argv: agyArgv(a.run) }), a.installed ? (i < 9 ? String(i + 1) : "") : "not installed", a.installed)))
        .when(this.agents.length === 0, el => el.child(div().px(9).py(6).text_color(t.dim).child(this.failed ? "Could not load agents" : "Checking installed agents…"))))
      .child(div().h(1).mx(4).my(5).bg(t.border))
      .child(this.row("space", div().w(14).child("+"), "New space", () => run("space.new"), shortcut("space.new")))
      .child(this.row("worktree-agy", image("icons/antigravity.svg").size(14), "New worktree + Antigravity…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 500, height: 360, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new", tab: "Antigravity", argv: agyArgv(["agy"]) } }), "", Boolean(space)))
      .child(this.row("worktree", svg("mods/workspace-chrome/branch.svg").size(14), "New worktree…", () => openOverlay({ mod: "worktree", kind: "dialog", width: 500, height: 360, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "new" } }), "", Boolean(space)))
      .child(this.row("worktree-open", svg("mods/workspace-chrome/branch.svg").size(14), "Open worktree\u2026", () => openOverlay({ mod: "worktree", kind: "dialog", width: 560, height: 480, props: { space: space?.id, folder: panes().find(p => p.focused)?.cwd, action: "open" } }), "", Boolean(space)));
  }
}
