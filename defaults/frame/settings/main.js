// Modified by Kestrel Contributors (2026) from upstream Herdr (herdr-app, Apache-2.0). See NOTICE.
// App-owned settings mod. Writes changes immediately; no Save step.

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { hc, exec, run, theme, themes, fonts, updates, telemetry, settings, layouts, shared, setShared, home, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, window } from "herdr";

const I = (name) => `frame/settings/${name}.svg`;

const SECTIONS = [
  { id: "look", title: "Look", icon: "palette" },
  { id: "vertex", title: "Vertex AI", icon: "server" },
  ...(window()?.platform === "macos" ? [{ id: "keyboard", title: "Keyboard", icon: "keyboard" }] : []),
  { id: "machines", title: "Machines", icon: "server" },
  { id: "alerts", title: "Alerts", icon: "bell" },
  { id: "updates", title: "Updates", icon: "refresh" },
  { id: "privacy", title: "Privacy", icon: "shield" },
];

const VERTEX_DEFAULTS = {
  enabled: false,
  adc_auth: true,
  project: "",
  quota_project: "",
  location: "global",
  key_file: "",
  model: "",
  shared_server: false,
  effort: "",
  mode: "",
  sync_theme: false,
  hub_port: "4400",
};

function vertexConfig() {
  return { ...VERTEX_DEFAULTS, ...(shared("vertex") ?? {}) };
}

function buildAgyArgv(vx, extra = []) {
  const argv = ["agy"];
  if (vx.shared_server) argv.push("--server");
  argv.push(...extra);
  if (vx.model?.trim()) argv.push("--model", vx.model.trim());
  if (vx.effort?.trim()) argv.push("--effort", vx.effort.trim());
  if (vx.mode?.trim()) argv.push("--mode", vx.mode.trim());
  return argv;
}

function semverNewer(a, b) {
  const parse = (v) => String(v || "").trim().replace(/^v/i, "").split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
  const pa = parse(a), pb = parse(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0, y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

const LOOKS = { main: "Kestrel", board: "Fleet Board", terminals: "Terminals", win98: "Kestrel 98" };
const APPEARANCES = [
  [null, "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Geist";

export default class Settings extends View {
  init(_props, cx) {
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : "look";
    this.picking = null; // "font" | "ui_font" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "Type to search fonts" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    const vx = vertexConfig();
    this.vxFocused = null;
    const bindVx = (key, value, placeholder) => {
      const inp = InputState.new({ value: value ?? "", placeholder });
      inp.on("focus", (_e, cx) => { this.vxFocused = key; cx.notify(); });
      inp.on("blur", (_e, cx) => { if (this.vxFocused === key) this.vxFocused = null; cx.notify(); });
      inp.on("change", (_e, cx) => {
        setShared("vertex", { ...vertexConfig(), [key]: inp.value() });
        cx.notify();
      });
      return inp;
    };
    this.vxProjectInput = bindVx("project", vx.project, "my-gcp-project");
    this.vxQuotaInput = bindVx("quota_project", vx.quota_project, "same as project");
    this.vxLocationInput = bindVx("location", vx.location, "global");
    this.vxKeyInput = bindVx("key_file", vx.key_file, "/path/to/service-account.json (optional)");
    this.vxModelInput = bindVx("model", vx.model, "default (or e.g. gemini-4-neon)");
    this.vxHubPortInput = bindVx("hub_port", vx.hub_port || "4400", "4400");
    this.vxTesting = false;
    this.vxHealth = null;
    this.agyServer = { status: "unknown", detail: "", busy: false };
    this.agyRemote = { status: "", busy: false };
    this.agyModels = [];
    this.agyModelsBusy = false;
    this.agyModelsErr = "";
    this.agyVersion = null;
    this.ghRelease = null;
    this.themeSyncMsg = "";
    this.person = {};
    this.raw = null;
    this.previews = {}; // layout name -> its "preview" picture
    this.previewsOf = "";
    this.showData = false;
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      if (home() !== "/fixture") {
        if (this.section === "vertex") await this.loadAgyRuntime();
        if (this.section === "updates") await this.loadAgyVersion();
      }
      cx.notify();
    });
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section !== "machines") return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name a picture of itself (`"preview"` on its root).
  loadPreviews(names, cx) {
    this.previewsOf = names.join("\n");
    cx.spawn(async (cx) => {
      const found = {};
      for (const name of names) {
        try {
          const preview = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}").preview;
          if (typeof preview === "string" && preview) found[name] = preview;
        } catch {}
      }
      this.previews = found;
      cx.notify();
    });
  }

  async load() {
    this.raw = await readTextFile(this.file());
    try {
      this.person = this.raw ? JSON.parse(this.raw) : {};
    } catch {
      this.person = {};
    }
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo).
  change(edit, cx) {
    cx.spawn(async (cx) => {
      for (let attempt = 0; attempt < 3; attempt++) {
        await this.load();
        const next = JSON.parse(JSON.stringify(this.person));
        edit(next);
        try {
          await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
          this.person = next;
          break;
        } catch {}
      }
      cx.notify();
    });
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Pieces ---------------------------------------------------------------

  heading(t, text) {
    return div().pt(6).pb(8).text_size(12).font_semibold().text_color(t.dim).child(text.toUpperCase());
  }

  // One setting: what it is on the left, the control on the right.
  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .gap(16)
      .py(12)
      .items_center()
      .border_b(1)
      .border_color(t.border)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12.5).line_height("18px").text_color(t.dim).child(about))),
      )
      .child(div().flex_none().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  // − value +
  stepper(t, id, value, onMinus, onPlus) {
    const b = (k, label, f) =>
      div()
        .id(`${id}-${k}`)
        .w(28)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(15)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(f)
        .child(label);
    return h_flex()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .overflow_hidden()
      .child(b("minus", "\u2212", onMinus))
      .child(div().w(54).text_size(13).text_color(t.foreground).flex().justify_center().child(value))
      .child(b("plus", "+", onPlus));
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click(onClick)
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  // Look -----------------------------------------------------------------

  // A small drawing of each layout, in the theme's colors (as the welcome draws them).
  preview(t, name) {
    const row = () => div().flex().flex_row();
    const col = () => div().flex().flex_col();
    const term = (bg = t.background, edge = t.border) => div().flex_1().rounded(2).bg(bg).border_1().border_color(edge);
    const line = (w, c = t.dim) => div().h(3).w(w).flex_none().rounded(2).bg(c);
    const lines = (n, c) => col().gap(4).p(5).children([...Array(n)].map((_, i) => line(i % 2 ? 22 : 32, c)));
    const frame = (el) => el.size_full().rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.surface);
    if (name === "main")
      return frame(row())
        .child(col().w(42).border_r(1).border_color(t.border).child(lines(4)))
        .child(
          col()
            .flex_1()
            .child(row().h(11).gap(2).p(2).border_b(1).border_color(t.border).child(div().w(20).rounded(2).bg(t.accent)).child(div().w(16).rounded(2).bg(t.raised)).child(div().w(16).rounded(2).bg(t.raised)))
            .child(row().flex_1().p(4).gap(3).child(term()).child(term())),
        );
    if (name === "terminals") {
      const card = () => col().flex_1().rounded(4).border_1().border_color("#2c2f34").bg("#17191c").child(row().h(7).px(3).items_center().border_b(1).border_color("#25282c").child(line(14, "#5d6168")));
      return frame(col())
        .bg("#131619")
        .p(4)
        .gap(4)
        .child(row().h(10).gap(3).p(1).rounded(4).bg("#1d1f22").child(div().w(30).rounded(3).bg("#34373c").border_1().border_color("#4a4d53")).child(div().w(30)))
        .child(row().flex_1().gap(4).child(card()).child(card()));
    }
    // A layout of the person's own: a plain frame.
    return frame(col()).child(row().h(11).border_b(1).border_color(t.border)).child(row().flex_1().p(4).child(term()));
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    const names = [...layouts()].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    if (names.join("\n") !== this.previewsOf) this.loadPreviews(names, cx);
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        names.map((name) => {
          const on = name === current;
          return v_flex()
            .id(`st-l-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .bg(on ? t.raised : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("layout.switch", { name });
              cx.notify();
            })
            .child(
              div()
                .h(62)
                .w_full()
                .overflow_hidden()
                .child(
                  this.previews[name]
                    ? image(this.previews[name]).w_full().h(62).rounded(6).border_1().border_color(t.border)
                    : this.preview(t, name),
                ),
            )
            .child(
              h_flex()
                .gap(5)
                .items_center()
                .child(div().text_size(12.5).text_color(on ? t.foreground : t.muted).child(LOOKS[name] ?? name))
                .when(on, (el) => el.child(svg(I("check")).size(12).text_color(t.accent))),
            );
        }),
      );
  }

  appearancePicker(t, cx) {
    const now = this.person.appearance ?? null;
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        APPEARANCES.map(([value, label]) =>
          div()
            .id(`st-ap-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(now === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(now !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) =>
              this.change((p) => {
                if (value === null) delete p.appearance;
                else p.appearance = value;
              }, cx),
            )
            .child(label),
        ),
      );
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex()
      .w_full()
      .flex_wrap()
      .gap(8)
      .children(
        // A theme named like a layout (themes/win98.json) is that layout's own.
        themes()
          .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
          .map(({ name, colors: c }) => {
          const on = name === current;
          const label = name.replace(/-/g, " ");
          const dot = (color) => div().w(8).h(8).rounded(4).bg(color);
          return v_flex()
            .id(`st-t-${name}`)
            .w(124)
            .gap(6)
            .p(6)
            .rounded(10)
            .border_2()
            .border_color(on ? t.accent : "#00000000")
            .cursor_pointer()
            .hover((s) => s.bg(t.raised))
            .on_click((_e, cx) => {
              run("app.theme", { name });
              cx.notify();
            })
            .child(
              v_flex()
                .h(46)
                .w_full()
                .p(7)
                .gap(6)
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(c.background)
                .child(div().h(4).w(44).rounded(2).bg(c.terminal_foreground))
                .child(h_flex().gap(4).child(dot(c.accent)).child(dot(c.ansi1)).child(dot(c.ansi2)).child(dot(c.ansi3)).child(dot(c.ansi5))),
            )
            .child(
              h_flex()
                .w_full()
                .min_w(0)
                .gap(5)
                .items_center()
                .child(div().min_w(0).truncate().tooltip(label).text_size(12.5).text_color(on ? t.foreground : t.muted).child(label))
                .when(on, (el) => el.child(svg(I("check")).size(12).flex_none().text_color(t.accent))),
            );
        }),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family) {
    const open = this.picking === which;
    return div()
      .id(`st-f-${which}`)
      .w(220)
      .px(12)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(family));
  }

  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(5)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(label));
    return v_flex()
      .w_full()
      .mb(8)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        div()
          .px(12)
          .py(8)
          .border_b(1)
          .border_color(t.border)
          .text_size(13)
          .child(Input.new(this.fontInput).h(28).text_color(t.foreground)),
      )
      .child(
        div()
          .id(`st-fl-${which}`)
          .h(200)
          .p(4)
          .overflow_y_scrollbar()
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `Default (${def})`, def, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, (_e, cx) => choose(f, cx)))),
      );
  }

  look(t, cx) {
    const s = settings();
    const p = this.person;
    const own = (key, composed, def) => (p[key] ?? def) !== composed;
    const size = (key, value, d, cx) => this.change((q) => (q[key] = Math.max(8, Math.min(32, (q[key] ?? value) + d))), cx);
    const fontRow = (which, sizeKey, title, family, def, sizeNow) =>
      v_flex()
        .w_full()
        .child(
          this.row(
            t,
            title,
            own(which, family, def) ? "This layout sets its own; yours shows in the others." : null,
            h_flex()
              .gap(8)
              .items_center()
              .child(this.fontButton(t, which, family))
              // The panels' text follows zoom: they size their rows to it.
              .when(Boolean(sizeKey), (el) => el.child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => size(sizeKey, sizeNow, -1, cx), (_e, cx) => size(sizeKey, sizeNow, 1, cx)))),
          ),
        )
        .when(this.picking === which, (el) => el.child(this.fontList(t, which, def)));
    return v_flex()
      .w_full()
      .child(this.heading(t, "Layout"))
      .child(this.layoutPicker(t, cx))
      .child(div().h(18))
      .child(this.heading(t, "Theme"))
      .child(this.row(t, "Appearance", "Light or dark, or as your system is now.", this.appearancePicker(t, cx)))
      .child(div().pt(12).pb(8).text_size(12.5).text_color(t.dim).child("For the layout you're in: each layout keeps its own light and dark theme."))
      .child(div().pb(6).text_size(12.5).font_medium().text_color(t.muted).child("Dark"))
      .child(this.themePicker(t, false))
      .child(div().pt(10).pb(6).text_size(12.5).font_medium().text_color(t.muted).child("Light"))
      .child(this.themePicker(t, true))
      .child(div().h(18))
      .child(this.heading(t, "Size and fonts"))
      .child(
        this.row(
          t,
          "Zoom",
          "Everything: terminals, panels, text.",
          h_flex()
            .gap(8)
            .items_center()
            .child(this.stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
            .child(this.button(t, "st-zoom-reset", "Reset", () => run("app.zoom_reset"))),
        ),
      )
      .child(fontRow("font", "font_size", "Terminal font", s.font_family, DEFAULT_FONT, s.font_size))
      .child(fontRow("ui_font", null, "Interface font", s.ui_font_family, DEFAULT_UI_FONT));
  }

  keyboard(t) {
    const choices = [
      ["auto", "Automatic (Alt on US keyboards)"],
      ["on", "Alt"],
      ["off", "Types characters"],
      ["left", "Left Option is Alt"],
      ["right", "Right Option is Alt"],
    ];
    return v_flex()
      .w_full()
      .child(this.heading(t, "Option key"))
      .child(div().pb(12).text_size(13).text_color(t.dim).child("Use Option for terminal shortcuts or to type accents and special characters."))
      .children(choices.map(([value, label]) => {
        const on = (this.person.option_as_alt ?? "auto") === value;
        return h_flex()
          .id(`st-option-${value}`)
          .gap(10)
          .px(12)
          .py(10)
          .rounded(7)
          .items_center()
          .cursor_pointer()
          .hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
          .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
          .child(div().text_size(14).text_color(t.foreground).child(label));
      }));
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    try {
      const r = await hc(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Couldn't read machines.");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("Couldn't read machines.");
      this.machineList = list.filter((m) => !m.temporary);
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await hc(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "It didn't work.").trim());
        const message = action === "update"
          ? `Updated ${machine}${payload?.version ? ` to hc ${payload.version}` : ""}; its terminals kept running.`
          : action === "rename" ? `Renamed ${machine} to ${name.trim()}.` : `Removed ${machine}; its terminals keep running there.`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        delete this.machineBusy[machine];
      }
      await this.loadMachines();
      cx.notify();
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = String(m.state ?? "unknown").replace(/[_-]/g, " ");
    const color = ["connected", "online"].includes(m.state) ? t.ansi2 : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.blocked;
    const result = this.machineResults[m.name];
    const controls = h_flex().gap(6).items_center();
    if (busy) controls.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child(busy === "update" ? "Updating…" : busy === "rename" ? "Renaming…" : "Removing…"));
    else {
      if (this.olderCore(m.version, localVersion)) controls.child(this.button(t, `st-m-update-${m.name}`, "Update", (_e, cx) => this.machineAction(m.name, "update", cx)));
      for (const [action, label] of [["rename", "Rename"], ["rm", "Remove"]]) {
        controls.child(this.button(t, `st-m-${action}-${m.name}`, label, (_e, cx) => {
          this.machineEdit = { machine: m.name, action, name: m.name };
          if (action === "rename") {
            this.renameInput.set_value(m.name);
            this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(m.name).replace(/%[0-9A-F]{2}/g, "_").length });
            this.renameFocused = true;
            this.renameInput.focus();
          }
          cx.notify();
        }));
      }
    }
    const row = v_flex().w_full().py(12).gap(8).border_b(1).border_color(t.border)
      .child(h_flex().gap(10).items_center()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_1().min_w(0).gap(3)
          .child(div().text_size(14).text_color(t.foreground).child(m.name))
          .child(div().text_size(12.5).text_color(t.dim).child(`${m.target ?? ""} · ${state} · ${m.version ? `hc ${m.version}` : "hc version unknown"}`)))
        .child(controls.flex_none()));
    if (busy === "update") row.child(div().text_size(12.5).text_color(t.dim).child("Copying this computer's herdr-core. Its terminals keep running."));
    if (edit && !busy) {
      const cancel = this.button(t, `st-m-cancel-${m.name}`, "Cancel", (_e, cx) => { this.machineEdit = null; this.handle.focus(); cx.notify(); });
      if (edit.action === "rm") row.child(v_flex().gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child(`Remove ${m.name}? Its terminals keep running there.`))
        .child(h_flex().gap(6).child(cancel).child(this.button(t, `st-m-confirm-${m.name}`, "Remove machine", (_e, cx) => this.machineAction(m.name, "rm", cx)))));
      else row.child(v_flex().gap(6)
        .child(div().text_size(12).text_color(t.dim).child("New name (addresses using the old name stop working)"))
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.renameInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(this.renameFocused ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground))
          .child(cancel).child(this.button(t, `st-m-save-${m.name}`, "Save", (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name)))));
    }
    if (result) row.child(div().text_size(12.5).text_color(result.ok ? t.ansi2 : t.blocked).child(result.message));
    return row;
  }

  machines(t) {
    const version = updates().core.version;
    return v_flex().w_full()
      .child(this.heading(t, "Machines"))
      .child(div().pb(8).text_size(12.5).line_height("18px").text_color(t.dim).child("Your computers, reached over ssh. Their terminals keep running when you disconnect."))
      .child(this.row(t, "This computer", `Connected · ${version ? `hc ${version}` : "hc version unknown"}`, div().w(7).h(7).rounded(4).bg(t.ansi2)))
      .children((this.machineList ?? []).map((m) => this.machineRow(t, m, version)))
      .when(this.machineList === null && !this.machineError, (el) => el.child(h_flex().py(14).gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12.5).text_color(t.dim).child("Reading machines…"))))
      .when(this.machineList?.length === 0, (el) => el.child(div().py(14).text_size(12.5).text_color(t.dim).child("No other machines yet.")))
      .when(Boolean(this.machineError), (el) => el.child(div().py(10).text_size(12.5).text_color(t.blocked).child(this.machineError)))
      .when(Boolean(this.machineNotice), (el) => el.child(div().py(10).text_size(12.5).text_color(t.ansi2).child(this.machineNotice)))
      .child(h_flex().pt(16).child(this.button(t, "st-m-add", "Add a machine", () => run("mod.open", { name: "machine-add" }))));
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Kestrel's sound");
    return v_flex()
      .w_full()
      .child(this.heading(t, "Sounds"))
      .child(
        this.row(
          t,
          "Play sounds",
          "When an agent needs you, and when one finishes while you're not looking. A note shows in the corner either way.",
          this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx)),
        ),
      )
      .child(this.row(t, "An agent needs you", file(sounds.blocked), this.button(t, "st-play-blocked", "Play", () => playSound("blocked"))))
      .child(this.row(t, "An agent finished", file(sounds.done), this.button(t, "st-play-done", "Play", () => playSound("done"))))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Want your own sounds? Ask your agent to set sounds.done and sounds.blocked in settings.json to an MP3."));
  }

  // Updates --------------------------------------------------------------

  async loadAgyVersion() {
    const r = await exec("sh", ["-c", 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; agy --version 2>/dev/null']).catch(() => null);
    this.agyVersion = r?.code === 0 ? (r.stdout || "").trim().split("\n")[0] : "";
  }

  checkGitHubRelease(cx) {
    if (this.ghRelease?.checking) return;
    this.ghRelease = { checking: true };
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        let ver = "";
        let url = "https://github.com/K-4-i/kestrel/releases/latest";
        const r = await exec("curl", ["-fsSL", "--max-time", "12", "https://github.com/K-4-i/kestrel/releases/latest/download/latest.json"]).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          const parsed = JSON.parse(r.stdout);
          ver = String(parsed.version || "").trim();
        } else {
          const api = await exec("curl", ["-fsSL", "--max-time", "12", "-H", "Accept: application/vnd.github+json", "https://api.github.com/repos/K-4-i/kestrel/releases/latest"]).catch(() => null);
          if (api?.code === 0 && api.stdout) {
            const parsed = JSON.parse(api.stdout);
            ver = String(parsed.tag_name || "").replace(/^v/i, "").trim();
            if (parsed.html_url) url = parsed.html_url;
          }
        }
        if (!ver) {
          this.ghRelease = { checking: false, error: "Could not reach GitHub Releases (offline or no release published yet)." };
        } else {
          const current = updates().app.version;
          this.ghRelease = { checking: false, version: ver, newer: semverNewer(ver, current), url };
        }
      } catch (e) {
        this.ghRelease = { checking: false, error: String(e) };
      }
      cx.notify();
    });
  }

  updates(t, cx) {
    const u = updates();
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const checked = u.checked ? ` Checked at ${at(u.checked)}.` : "";
    const result = u.checking ? "Checking\u2026" : u.checked
      ? `Up to date.${checked}`
      : "No successful check. Check your connection and try again.";
    // Pressed: "Checking\u2026" while it looks, then "Up to date" for a moment
    // (a find changes the row instead). One per row: an element shows once.
    const asked = this.asked && Date.now() - this.asked < 3000;
    const check = (id) =>
      !u.checks
        ? null
        : u.checking && this.asked
          ? div().px(12).py(5).text_size(13).text_color(t.dim).child("Checking\u2026")
          : asked && u.checked && !u.checking
            ? div().px(12).py(5).text_size(13).text_color(t.ansi2).child("\u2713 Up to date")
            : this.button(t, id, "Check now", (_e, cx) => {
                this.asked = Date.now();
                run("app.check_updates");
                cx.notify();
              });
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
    const gh = this.ghRelease;
    const ghDesc = gh?.checking
      ? "Checking GitHub Releases…"
      : gh?.error
        ? gh.error
        : gh?.version
          ? gh.newer
            ? `Kestrel ${gh.version} is available on GitHub Releases! Download the new release or pull & rebuild.`
            : `✓ Up to date with GitHub Releases (latest: v${gh.version}).`
          : "Packaged release builds auto-update from GitHub Releases; source builds can check manually here.";
    const ghControl = gh?.newer
      ? h_flex()
          .gap(6)
          .child(
            primary("st-gh-open", `Get v${gh.version}`, () => {
              const opener = window()?.platform === "macos" ? "open" : "xdg-open";
              exec(opener, [gh.url || "https://github.com/K-4-i/kestrel/releases/latest"]).catch(() => {});
            }),
          )
          .child(this.button(t, "st-gh-recheck", "Re-check", (_e, cx) => this.checkGitHubRelease(cx)))
      : this.button(t, "st-gh-check", gh?.checking ? "Checking…" : "Check GitHub", (_e, cx) => this.checkGitHubRelease(cx));
    const app = !u.app.updates
      ? [ghDesc, ghControl]
      : u.app.ready
        ? [`${u.app.ready} is ready. Restart to switch now; it also switches when you quit.`, primary("st-app-update", "Restart to update", () => run("app.update"))]
        : [result, check("st-check-app")];
    const c = u.core;
    const core = c.managed
      ? [`Managed by ${c.managed}: update it there.`, null]
      : c.updating
        ? ["Updating\u2026 your terminals keep running.", null]
        : c.error
          ? [`The update failed: ${c.error}`, primary("st-core-retry", "Try again", () => run("app.update_core"))]
          : c.ready
            ? [`${c.ready} is ready. Your terminals keep running through it.`, primary("st-core-update", "Update herdr-core", () => run("app.update_core"))]
            : u.checks
              ? [result, check("st-check-core")]
              : ["Updates via `hc update` (terminals keep running).", this.button(t, "st-core-manual", "Update hc", () => run("app.update_core"))];
    return v_flex()
      .w_full()
      .child(this.heading(t, "Kestrel"))
      .child(this.row(t, `Kestrel ${u.app.version}`, app[0], h_flex().gap(8).flex_none()
        .child(this.button(t, "st-whats-new", "What's new", () => { closeOverlay(props()?.overlay); run("app.whats_new"); }))
        .when(Boolean(app[1]), (el) => el.child(app[1]))))
      .child(div().h(18))
      .child(this.heading(t, "Antigravity CLI (agy)"))
      .child(
        this.row(
          t,
          `Antigravity CLI ${this.agyVersion ? `v${this.agyVersion}` : "(checking…)"}`,
          this.agyVersion === "" ? "agy CLI was not found on PATH." : "Runs `agy update` in a new terminal tab so you can upgrade to the latest Antigravity CLI release.",
          this.button(t, "st-agy-update", "Upgrade agy", () => {
            this.close();
            run("tab.new", { name: "Upgrade agy", argv: ["agy", "update"] });
          }),
        ),
      )
      .child(div().h(18))
      .child(this.heading(t, "herdr-core (Terminal Engine)"))
      .child(this.row(t, `herdr-core ${c.version ?? ""}`, core[0], core[1] ?? div()))
      .child(div().pt(12).text_size(12.5).line_height("18px").text_color(t.dim).child("Kestrel is powered by herdr-core (Apache 2.0), which runs your terminals in the background so they stay alive across app restarts and updates. Use kc or hc on the command line."))
      .child(div().h(18))
      .child(this.heading(t, "About & Open-Source Attribution"))
      .child(
        v_flex()
          .w_full()
          .p(12)
          .gap(6)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.raised)
          .text_size(12.2)
          .line_height("18px")
          .child(div().font_semibold().text_color(t.foreground).child("Kestrel · Apache License 2.0"))
          .child(div().text_color(t.muted).child("Derived from Herdr (herdr-app) & herdr-core — Copyright 2025–2026 Can Çelik (ogulcancelik) and the Herdr Contributors (Apache-2.0)."))
          .child(div().text_color(t.dim).child("Built with GPUI (Zed Industries, Apache-2.0), gpui-kit (Longbridge, Apache-2.0), Ghostty libghostty-vt (Mitchell Hashimoto & Contributors, MIT), QuickJS / quickjs-jit (Fabrice Bellard, Charlie Gordon & Contributors, MIT), Taffy (DioxusLabs, MIT), Lucide / Feather / LobeHub Icons, JetBrains Mono & Geist."))
          .child(div().text_color(t.dim).child("Full notices and license texts ship in LICENSE, NOTICE, and THIRD-PARTY-NOTICES inside Kestrel.app/Contents/Resources/.")),
      );
  }


  // Privacy --------------------------------------------------------------

  // A report as it goes out, one line per line of JSON.
  report(t, id, title, about, report) {
    const lines = JSON.stringify(report, null, 2).split("\n");
    return v_flex()
      .w_full()
      .pt(14)
      .gap(4)
      .child(div().text_size(13.5).text_color(t.foreground).child(title))
      .when(Boolean(about), (el) => el.child(div().text_size(12.5).text_color(t.dim).child(about)))
      .child(
        v_flex()
          .id(id)
          .mt(4)
          .w_full()
          .p(10)
          .rounded(8)
          .border_1()
          .border_color(t.border)
          .bg(t.background)
          .children(lines.map((l) => div().font_family(DEFAULT_FONT).text_size(12).line_height("17px").text_color(t.muted).whitespace_nowrap().child(l || " "))),
      );
  }

  privacy(t) {
    const s = telemetry();
    const on = s ? s.setting : this.person.telemetry !== false;
    const at = (secs) => new Date(secs * 1000).toLocaleString();
    const why = s?.off_because ? `Off for now: ${s.off_because} is set where Kestrel started.` : null;
    const body = v_flex()
      .w_full()
      .child(this.heading(t, "Usage data"))
      .child(
        this.row(
          t,
          "Share anonymous usage data",
          why ?? "Once a day: which agents and features you use, how many spaces and tabs, your system and Kestrel's version. Never what's in your terminals, never names of files, folders or projects.",
          this.toggle(t, "st-telemetry", on, (_e, cx) =>
            this.change((p) => {
              if (on) p.telemetry = false;
              else delete p.telemetry;
            }, cx),
          ),
        ),
      )
      .child(
        this.row(
          t,
          "What we send",
          s && !s.sends ? "Outbound telemetry is disabled in Kestrel local builds — nothing leaves your computer. You can inspect the local structure below." : "Exactly what leaves your computer, word for word.",
          this.button(t, "st-telemetry-show", this.showData ? "Hide" : "Show", (_e, cx) => {
            this.showData = !this.showData;
            cx.notify();
          }),
        ),
      );
    if (!this.showData) return body;
    if (!s?.enabled) return body.child(div().pt(14).text_size(13).text_color(t.dim).child("Nothing is collected or sent while it's off."));
    return body
      .children(s.queued.map((r, i) => this.report(t, `st-tq-${i}`, `Waiting to send: ${r.day}`, "Sent as is, soon.", r)))
      .when(Boolean(s.draft), (el) => el.child(this.report(t, "st-td", "Today so far", "A draft: it changes until the day ends (UTC), then goes out once.", s.draft)))
      .when(Boolean(s.last_sent), (el) => el.child(this.report(t, "st-tl", `Last sent: ${s.last_sent.report.day}`, `Sent ${at(s.last_sent.at)}.`, s.last_sent.report)));
  }

  // Vertex AI & Antigravity ----------------------------------------------

  async loadAgyRuntime() {
    const shEnv = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ';
    const [srv, rc, ver] = await Promise.all([
      exec("sh", ["-c", `${shEnv}agy server status 2>&1`]).catch(() => null),
      exec("sh", ["-c", `${shEnv}agy remote-control status 2>&1`]).catch(() => null),
      exec("sh", ["-c", `${shEnv}agy --version 2>/dev/null`]).catch(() => null),
    ]);
    const srvOut = (srv?.stdout || srv?.stderr || "").trim();
    const active = srv?.code === 0 && !/\binactive\b|\bnot running\b|\bstopped\b/i.test(srvOut);
    this.agyServer = { status: active ? "active" : "inactive", detail: srvOut.split("\n").slice(0, 2).join(" · ") || "inactive", busy: false };
    const rcOut = (rc?.stdout || rc?.stderr || "").trim().split("\n")[0] || "";
    this.agyRemote = { status: rcOut, busy: false };
    if (ver?.code === 0) this.agyVersion = (ver.stdout || "").trim().split("\n")[0];
  }

  agyServerAction(action, cx) {
    if (this.agyServer.busy) return;
    this.agyServer = { ...this.agyServer, busy: true };
    cx.notify();
    cx.spawn(async (cx) => {
      const shEnv = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ';
      const r = await exec("sh", ["-c", `${shEnv}agy server ${action} 2>&1`]).catch((e) => ({ code: 1, stdout: String(e) }));
      await this.loadAgyRuntime();
      if (r?.code !== 0 && (r?.stdout || r?.stderr)) {
        this.agyServer.detail = (r.stdout || r.stderr).trim().split("\n")[0];
      }
      cx.notify();
    });
  }

  agyRemoteAction(action, cx) {
    if (this.agyRemote.busy) return;
    this.agyRemote = { ...this.agyRemote, busy: true };
    cx.notify();
    cx.spawn(async (cx) => {
      const shEnv = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ';
      const r = await exec("sh", ["-c", `${shEnv}agy remote-control ${action} 2>&1`]).catch((e) => ({ code: 1, stdout: String(e) }));
      await this.loadAgyRuntime();
      if (r?.code !== 0 && (r?.stdout || r?.stderr)) {
        this.agyRemote.status = (r.stdout || r.stderr).trim().split("\n")[0];
      }
      cx.notify();
    });
  }

  refreshAgyModels(cx) {
    if (this.agyModelsBusy) return;
    this.agyModelsBusy = true;
    this.agyModelsErr = "";
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const shEnv = 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; ';
        const r = await exec("sh", ["-c", `${shEnv}agy models 2>&1`], { timeout: 10000 }).catch(() => null);
        if (r?.code === 0 && r.stdout) {
          const seen = new Set();
          const found = [];
          for (const raw of r.stdout.split("\n")) {
            const line = raw.trim();
            if (!line || /^(available|models|model\b|---)/i.test(line)) continue;
            const m = line.match(/^(?:[-*•]\s+)?([a-z0-9][a-z0-9._:@/-]{1,64})(?:\s+[-–—:(]?\s*(.+))?$/i);
            if (!m) continue;
            const id = m[1];
            if (seen.has(id) || /^(error|warn|info|http)/i.test(id)) continue;
            seen.add(id);
            found.push([id, (m[2] || id).replace(/\)$/, "").trim().slice(0, 28) || id]);
          }
          if (found.length > 0) this.agyModels = found.slice(0, 12);
          else this.agyModelsErr = "No models parsed from `agy models`.";
        } else {
          this.agyModelsErr = ((r?.stdout || r?.stderr || "").trim().split("\n")[0]) || "Could not run `agy models`.";
        }
      } catch (e) {
        this.agyModelsErr = String(e);
      } finally {
        this.agyModelsBusy = false;
      }
      cx.notify();
    });
  }

  writeSyncedAgyTheme(t, cx) {
    const h = home() || "";
    if (!h || h === "/fixture") return;
    const isLight = (() => {
      const hex = String(t.background || "#17191d").replace("#", "").slice(0, 6);
      const v = parseInt(hex, 16) || 0;
      const r = (v >> 16) & 255, g = (v >> 8) & 255, b = v & 255;
      return r * 0.299 + g * 0.587 + b * 0.114 > 150;
    })();
    const payload = {
      name: `Kestrel (${settings().theme || "active"})`,
      base: isLight ? "light" : "dark",
      light: isLight,
      paintScreen: false,
      colors: {
        accent: t.accent,
        userFg: t.ansi4 || t.accent,
        border: t.border,
        muted: t.muted,
        dim: t.dim,
        success: t.ansi2,
        warning: t.working,
        error: t.blocked,
        addFg: t.ansi2,
        delFg: t.ansi1,
      },
      code: {
        comment: t.dim,
        keyword: t.ansi5,
        string: t.ansi2,
        number: t.ansi3,
        function: t.ansi4,
        type: t.ansi6,
      },
    };
    const path = `${h}/.gemini/antigravity-cli/themes/kestrel.json`;
    cx.spawn(async (cx) => {
      try {
        await exec("mkdir", ["-p", `${h}/.gemini/antigravity-cli/themes`]);
        await writeTextFile(path, JSON.stringify(payload, null, 2) + "\n", null);
        this.themeSyncMsg = "Synced ~/.gemini/antigravity-cli/themes/kestrel.json — pick it in `agy` with `/theme`.";
      } catch (e) {
        this.themeSyncMsg = `Could not sync theme: ${e}`;
      }
      cx.notify();
    });
  }

  async testVertex(cx) {
    if (this.vxTesting) return;
    this.vxTesting = true;
    this.vxHealth = null;
    cx.notify();
    const vx = vertexConfig();
    const checks = [];
    const h = home() || "";
    const rawKey = (vx.key_file || "").trim();
    const keyPath = rawKey.startsWith("~/") ? `${h}/${rawKey.slice(2)}` : rawKey;

    checks.push({
      ok: Boolean(vx.project?.trim()),
      label: "GCP Project ID",
      detail: vx.project?.trim() ? `${vx.project.trim()} (region: ${vx.location || "global"})` : "Not set — set GCP Project ID above",
    });

    if (keyPath) {
      const r = await exec("sh", ["-c", 'test -f "$1" && cat "$1"', "sh", keyPath]).catch(() => ({ code: 1, stdout: "" }));
      if (r.code !== 0 || !r.stdout) {
        checks.push({ ok: false, label: "Service Account Key JSON", detail: `File not found: ${rawKey}` });
      } else {
        try {
          const parsed = JSON.parse(r.stdout);
          const email = parsed.client_email || "missing client_email";
          const proj = parsed.project_id || "unknown project";
          const valid = Boolean(parsed.client_email && parsed.private_key);
          checks.push({
            ok: valid,
            label: "Service Account Key JSON",
            detail: valid ? `${email} (project: ${proj})` : "JSON is missing client_email or private_key",
          });
        } catch {
          checks.push({ ok: false, label: "Service Account Key JSON", detail: "File is not valid JSON" });
        }
      }
    } else if (vx.adc_auth) {
      const adcFile = `${h}/.config/gcloud/application_default_credentials.json`;
      const r = await exec("sh", ["-c", 'test -f "$1" && printf "found"', "sh", adcFile]).catch(() => ({ code: 1, stdout: "" }));
      checks.push({
        ok: r.stdout === "found",
        label: "Application Default Credentials (ADC)",
        detail: r.stdout === "found" ? "Found ~/.config/gcloud/application_default_credentials.json" : "No SA key or gcloud ADC file found (run `gcloud auth application-default login` or set a key file)",
      });
    }

    const agyRes = await exec("sh", ["-c", 'export PATH="$HOME/.local/bin:$HOME/.cargo/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; b=$(command -v agy 2>/dev/null); v=$(agy --version 2>/dev/null | head -n1); printf "%s\\t%s" "$b" "$v"']).catch(() => ({ code: 1, stdout: "" }));
    const [agyBin, agyVer] = (agyRes.stdout || "").split("\t").map((s) => s.trim());
    checks.push({
      ok: Boolean(agyBin),
      label: "Antigravity CLI (agy)",
      detail: agyBin ? `${agyBin}${agyVer ? ` (v${agyVer})` : ""}` : "Not found on PATH",
    });
    await this.loadAgyRuntime();
    checks.push({
      ok: true,
      label: "Shared CLI Server (`agy server`)",
      detail: `${this.agyServer.status}${this.agyServer.detail ? ` — ${this.agyServer.detail}` : ""}`,
    });

    this.vxTesting = false;
    this.vxHealth = { ok: checks.every((c) => c.ok), checks };
    cx.notify();
  }

  vertex(t, _cx) {
    const vx = vertexConfig();
    const saveVx = (patch, cx) => {
      setShared("vertex", { ...vertexConfig(), ...patch });
      cx.notify();
    };
    const textInput = (key, state, width = 260) =>
      Input.new(state)
        .w(width)
        .h(30)
        .px(10)
        .items_center()
        .rounded(6)
        .border(1)
        .border_color(this.vxFocused === key ? t.accent : t.input)
        .bg(t.background)
        .text_size(12.5)
        .text_color(t.foreground);
    const regions = ["global", "us-central1", "us-east5", "europe-west1", "asia-northeast1"];
    const defaultModels = [
      ["", "Default"],
      ["gemini-4-neon", "Gemini 4 Neon"],
      ["gemini-4-carbon", "Gemini 4 Carbon"],
      ["gemini-4-hydrogen", "Gemini 4 Hydrogen"],
      ["orchestrator", "Orchestrator"],
      ["claude-sonnet-4@20250514", "Claude Sonnet"],
      ["claude-opus-4@20250514", "Claude Opus"],
    ];
    const models = this.agyModels.length > 0 ? [["", "Default"], ...this.agyModels] : defaultModels;
    const efforts = [
      ["", "Default"],
      ["low", "Low"],
      ["medium", "Medium"],
      ["high", "High"],
      ["xhigh", "XHigh"],
      ["max", "Max"],
    ];
    const modes = [
      ["", "Default"],
      ["auto", "Auto"],
      ["plan", "Plan"],
      ["accept-edits", "Accept Edits"],
    ];
    const pill = (id, label, active, onClick) =>
      div()
        .id(id)
        .px(7)
        .py(2)
        .rounded(5)
        .border(1)
        .border_color(active ? t.accent : t.border)
        .bg(active ? t.selected : t.raised)
        .text_size(11)
        .text_color(active ? t.foreground : t.muted)
        .cursor_pointer()
        .on_click(onClick)
        .child(label);
    return v_flex()
      .w_full()
      .gap(6)
      .child(this.heading(t, "Vertex AI Environment"))
      .child(
        this.row(
          t,
          "Enable Vertex AI",
          "Automatically injects GOOGLE_GENAI_USE_VERTEXAI, project, region, and ADC variables into new terminals and Antigravity sessions.",
          this.toggle(t, "st-vx-enabled", Boolean(vx.enabled), (_e, cx) => saveVx({ enabled: !vx.enabled }, cx)),
        ),
      )
      .child(
        this.row(
          t,
          "Antigravity ADC Auth (AGY_ADC_AUTH)",
          "Exports AGY_ADC_AUTH=true so Antigravity CLI authenticates via Application Default Credentials / Service Account.",
          this.toggle(t, "st-vx-adc", Boolean(vx.adc_auth), (_e, cx) => saveVx({ adc_auth: !vx.adc_auth }, cx)),
        ),
      )
      .child(
        this.row(
          t,
          "GCP Project ID",
          "Exported as GOOGLE_CLOUD_PROJECT.",
          textInput("project", this.vxProjectInput),
        ),
      )
      .child(
        this.row(
          t,
          "Quota Project ID",
          "Exported as GOOGLE_CLOUD_QUOTA_PROJECT (defaults to GCP Project ID).",
          textInput("quota_project", this.vxQuotaInput),
        ),
      )
      .child(
        this.row(
          t,
          "Vertex AI Location",
          "Exported as GOOGLE_CLOUD_LOCATION (e.g. global, us-central1).",
          v_flex()
            .gap(6)
            .items_end()
            .child(textInput("location", this.vxLocationInput, 200))
            .child(
              h_flex()
                .gap(4)
                .children(
                  regions.map((r) => {
                    const active = (vx.location || "global") === r;
                    return div()
                      .id(`st-vx-loc-${r}`)
                      .px(7)
                      .py(2)
                      .rounded(5)
                      .border(1)
                      .border_color(active ? t.accent : t.border)
                      .bg(active ? t.selected : t.raised)
                      .text_size(11)
                      .text_color(active ? t.foreground : t.muted)
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        this.vxLocationInput.set_value(r);
                        saveVx({ location: r }, cx);
                      })
                      .child(r);
                  }),
                ),
            ),
        ),
      )
      .child(
        this.row(
          t,
          "Service Account Key JSON",
          "Exported as GOOGLE_APPLICATION_CREDENTIALS when the file exists on disk.",
          textInput("key_file", this.vxKeyInput, 290),
        ),
      )
      .child(
        this.row(
          t,
          "Credential & CLI Health Check",
          "Validates your Service Account JSON key, ADC credentials, and Antigravity binary on PATH.",
          this.button(t, "st-vx-verify", this.vxTesting ? "Verifying…" : "Verify Setup", (_e, cx) => {
            cx.spawn(async (cx) => this.testVertex(cx));
          }),
        ),
      )
      .when(Boolean(this.vxHealth), (el) =>
        el.child(
          v_flex()
            .id("st-vx-health")
            .w_full()
            .mt(4)
            .p(12)
            .gap(8)
            .rounded(8)
            .border_1()
            .border_color(this.vxHealth?.ok ? t.ansi2 : t.blocked)
            .bg(t.raised)
            .children(
              (this.vxHealth?.checks ?? []).map((c, idx) =>
                h_flex()
                  .id(`st-vx-hc-${idx}`)
                  .gap(8)
                  .items_center()
                  .child(
                    div()
                      .text_size(12)
                      .font_semibold()
                      .text_color(c.ok ? t.ansi2 : t.blocked)
                      .child(c.ok ? "✓" : "✕"),
                  )
                  .child(div().text_size(12.5).font_semibold().text_color(t.foreground).child(`${c.label}:`))
                  .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(c.detail)),
              ),
            ),
        ),
      )
      .child(div().h(14))
      .child(this.heading(t, "Antigravity CLI 1.6 Runtime & Launch Presets"))
      .child(
        this.row(
          t,
          "Shared Local CLI Server (--server)",
          `Share one background agy server across all Kestrel tabs & Fleet Board panes so turns keep running on detach. Status: ${this.agyServer.status}${this.agyServer.detail ? ` (${this.agyServer.detail})` : ""}`,
          v_flex()
            .gap(6)
            .items_end()
            .child(this.toggle(t, "st-vx-server", Boolean(vx.shared_server), (_e, cx) => saveVx({ shared_server: !vx.shared_server }, cx)))
            .child(
              h_flex()
                .gap(5)
                .child(this.button(t, "st-agy-srv-start", this.agyServer.busy ? "…" : "Start", (_e, cx) => this.agyServerAction("start", cx)))
                .child(this.button(t, "st-agy-srv-restart", "Restart", (_e, cx) => this.agyServerAction("restart", cx)))
                .child(this.button(t, "st-agy-srv-stop", "Stop", (_e, cx) => this.agyServerAction("stop", cx))),
            ),
        ),
      )
      .child(
        this.row(
          t,
          "Default Model (--model)",
          this.agyModelsErr || "Optional --model flag passed when launching Antigravity. Click Refresh to query live `agy models`.",
          v_flex()
            .gap(6)
            .items_end()
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(textInput("model", this.vxModelInput, 210))
                .child(this.button(t, "st-agy-models-ref", this.agyModelsBusy ? "Loading…" : "↻ Models", (_e, cx) => this.refreshAgyModels(cx))),
            )
            .child(
              h_flex()
                .gap(4)
                .flex_wrap()
                .justify_end()
                .children(
                  models.map(([id, label]) =>
                    pill(`st-vx-mod-${id.replace(/[^a-z0-9_-]/gi, "_") || "default"}`, label, (vx.model || "") === id, (_e, cx) => {
                      this.vxModelInput.set_value(id);
                      saveVx({ model: id }, cx);
                    }),
                  ),
                ),
            ),
        ),
      )
      .child(
        this.row(
          t,
          "Default Reasoning Effort (--effort)",
          "Passed as --effort when launching Antigravity tabs, Fleet Board cards, and Worktree agents.",
          h_flex()
            .gap(4)
            .flex_wrap()
            .justify_end()
            .children(efforts.map(([id, label]) => pill(`st-vx-eff-${id || "default"}`, label, (vx.effort || "") === id, (_e, cx) => saveVx({ effort: id }, cx)))),
        ),
      )
      .child(
        this.row(
          t,
          "Default Execution Mode (--mode)",
          "Passed as --mode (auto, plan, or accept-edits) on new Antigravity launches.",
          h_flex()
            .gap(4)
            .flex_wrap()
            .justify_end()
            .children(modes.map(([id, label]) => pill(`st-vx-mode-${id || "default"}`, label, (vx.mode || "") === id, (_e, cx) => saveVx({ mode: id }, cx)))),
        ),
      )
      .child(
        this.row(
          t,
          "Sync Kestrel Theme to Antigravity CLI",
          this.themeSyncMsg || "Auto-writes ~/.gemini/antigravity-cli/themes/kestrel.json whenever you change Kestrel's theme (live-reloaded by agy 1.6+).",
          h_flex()
            .gap(8)
            .items_center()
            .child(this.button(t, "st-vx-theme-now", "Sync now", (_e, cx) => this.writeSyncedAgyTheme(t, cx)))
            .child(
              this.toggle(t, "st-vx-sync-theme", Boolean(vx.sync_theme), (_e, cx) => {
                const next = !vx.sync_theme;
                saveVx({ sync_theme: next }, cx);
                if (next) this.writeSyncedAgyTheme(t, cx);
              }),
            ),
        ),
      )
      .child(
        this.row(
          t,
          "Agent View, Local Web Hub & Remote Control",
          this.agyRemote.status ? `Remote Control: ${this.agyRemote.status}` : "Launch agy 1.6 Agent View (`--needs-you`), embedded Web Hub (`--hub`), or Remote Control daemon.",
          v_flex()
            .gap(6)
            .items_end()
            .child(
              h_flex()
                .gap(6)
                .items_center()
                .child(this.button(t, "st-agy-av", "Agent View", () => {
                  this.close();
                  run("tab.new", { name: "Agent View", argv: ["agy", "agentview", "--needs-you"] });
                }))
                .child(textInput("hub_port", this.vxHubPortInput, 68))
                .child(this.button(t, "st-agy-hub", "Start Web Hub", () => {
                  const port = (vx.hub_port || "4400").trim() || "4400";
                  this.close();
                  run("tab.new", { name: `Antigravity Hub :${port}`, argv: ["agy", "--hub", "--hub-port", port] });
                })),
            )
            .child(
              h_flex()
                .gap(5)
                .child(this.button(t, "st-agy-rc-start", this.agyRemote.busy ? "…" : "RC Start", (_e, cx) => this.agyRemoteAction("start", cx)))
                .child(this.button(t, "st-agy-rc-stop", "RC Stop", (_e, cx) => this.agyRemoteAction("stop", cx))),
            ),
        ),
      )
      .child(
        this.row(
          t,
          "Launch Antigravity",
          `Starts \`${buildAgyArgv(vx).join(" ")}\` in a new tab${vx.project ? ` (${vx.project})` : ""}.`,
          this.button(t, "st-vx-launch", "Launch Antigravity", () => {
            const argv = buildAgyArgv(vx);
            this.close();
            run("tab.new", { name: "Antigravity", argv });
          }),
        ),
      );
  }

  // ----------------------------------------------------------------------

  render(cx) {
    const t = theme();
    const u = updates();
    const waiting = Boolean(u.app.ready || (u.core.ready && !u.core.managed));
    const nav = v_flex()
      .flex_none()
      .w(190)
      .p(10)
      .gap(2)
      .border_r(1)
      .border_color(t.border)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child("Settings"))
      .children(
        SECTIONS.map((s) => {
          const on = s.id === this.section;
          return h_flex()
            .id(`st-s-${s.id}`)
            .gap(10)
            .px(10)
            .py(7)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(on ? t.raised : "#00000000")
            .hover((st) => st.bg(t.raised))
            .on_click((_e, cx) => {
              this.section = s.id;
              this.picking = null;
              this.machineEdit = null;
              this.handle.focus();
              if (s.id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
              if (s.id === "vertex" && home() !== "/fixture") cx.spawn(async (cx) => { await this.loadAgyRuntime(); cx.notify(); });
              if (s.id === "updates" && home() !== "/fixture") cx.spawn(async (cx) => { await this.loadAgyVersion(); cx.notify(); });
              cx.notify();
            })
            .child(svg(I(s.icon)).size(15).text_color(on ? t.accent : t.dim))
            .child(div().flex_1().text_size(13.5).text_color(on ? t.foreground : t.muted).child(s.title))
            .when(s.id === "updates" && waiting, (el) => el.child(div().w(7).h(7).rounded(4).bg(t.accent)));
        }),
      );
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .w_full()
      .h(620)
      .min_h(0)
      .items_start()
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.machineEdit) {
          if (k === "escape") this.machineEdit = null;
          else return;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape") {
          if (this.picking) this.picking = null;
          else return this.close();
          this.handle.focus();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(nav.h_full().child(div().flex_1()).child(this.button(t, "st-feedback", "Send feedback", () => { closeOverlay(props()?.overlay); run("app.feedback"); })))
      .child(
        // A bar that always shows: the pages are taller than the dialog and
        // people should see that they scroll.
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("st-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(
                div()
                  .px(28)
                  .py(22)
                  .child(
                    this.section === "look"
                      ? this.look(t, cx)
                      : this.section === "vertex"
                        ? this.vertex(t, cx)
                      : this.section === "keyboard"
                        ? this.keyboard(t)
                      : this.section === "machines"
                        ? this.machines(t)
                      : this.section === "alerts"
                        ? this.alerts(t)
                        : this.section === "privacy"
                          ? this.privacy(t)
                          : this.updates(t, cx),
                  ),
              ),
          )
          .child(Scrollbar.vertical("st-body").mode("always").absolute().inset_0()),
      );
  }
}
