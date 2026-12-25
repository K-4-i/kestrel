// Modified by Kestrel Contributors (2026) from upstream Herdr (herdr-app, Apache-2.0). See NOTICE.
// Worktree dialog: { space, action: "new" | "open" | "remove" } or
// { folder, machine } for a repo without a space; optional { branch, tab, argv }.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, Scrollbar } from "gpui-base";
import { run, props, closeOverlay, theme, spaces, panes, exec, home, shared } from "herdr";

const WORKTREE_AGENTS = [
  [
    "antigravity",
    "Antigravity",
    () => {
      const vx = { model: "", effort: "", mode: "", shared_server: false, ...(shared("vertex") ?? {}) };
      const argv = ["agy"];
      if (vx.shared_server) argv.push("--server");
      if (vx.model?.trim()) argv.push("--model", vx.model.trim());
      if (vx.effort?.trim()) argv.push("--effort", vx.effort.trim());
      if (vx.mode?.trim()) argv.push("--mode", vx.mode.trim());
      return argv;
    },
  ],
  ["claude", "Claude", () => ["claude"]],
  ["codex", "Codex", () => ["codex", "--no-daemon"]],
  ["gemini", "Gemini", () => ["gemini"]],
  ["shell", "Terminal", () => undefined],
];

const ROLE_PRESETS = [
  ["none", "Standard", ""],
  ["reviewer", "Code Review", "[Role: Senior Code Reviewer — inspect thoroughly for bugs, edge cases, and regressions] "],
  ["bughunt", "Bug Hunter", "[Role: Bug Hunter — isolate root cause and write a minimal fix + test] "],
  ["security", "Security Audit", "[Role: Security Auditor — audit for vulnerabilities, auth/injection flaws, and secrets] "],
  ["planner", "Architect", "[Role: Staff Architect — design a clear step-by-step plan in PLAN.md before coding] "],
];

// Where a space is now: its first terminal's live folder, else where it was made.
function place(s, all = panes()) {
  if (!s) return null;
  const tabs = new Set((s.tabs ?? []).map((c) => c.id));
  return all.find((p) => tabs.has(p.tab) && p.cwd)?.cwd || s.folder || null;
}

// Checkouts go to <ROOT>/<repo>/<branch, slashes as dashes>.
const ROOT = (home) => `${home}/.herdr/worktrees`;
// Home as ~ (git says C:/Users/x where Windows says C:\Users\x).
const tilde = (path, userHome) => {
  const [p, h] = [path, userHome].map((s) => s.replace(/\\/g, "/"));
  return p.startsWith(h) ? `~${p.slice(h.length)}` : path;
};
const slug = (branch) => branch.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
const ago = (s) => {
  const d = Date.now() / 1000 - s;
  return d < 3600 ? `${Math.max(1, Math.round(d / 60))}m` : d < 86400 ? `${Math.round(d / 3600)}h` : d < 86400 * 60 ? `${Math.round(d / 86400)}d` : `${Math.round(d / 86400 / 30)}mo`;
};

// Every checkout of a repo (`git worktree list`), the main one first, then
// the most recently committed: { path, branch, main, at }.
async function checkouts(repo, on) {
  const list = await git(repo.main, ["worktree", "list", "--porcelain"], on);
  if (!list.ok) return [];
  const refs = await git(repo.main, ["for-each-ref", "--format=%(refname:short)%09%(committerdate:unix)", "refs/heads"], on);
  const when = new Map(refs.out.split("\n").map((l) => l.split("\t")).map(([b, at]) => [b, Number(at) || 0]));
  const out = [];
  for (const block of list.out.split(/\n\n+/)) {
    const lines = block.split("\n");
    const path = lines.find((l) => l.startsWith("worktree "))?.slice(9);
    if (!path || lines.some((l) => l === "bare" || l.startsWith("prunable"))) continue;
    const branch = lines.find((l) => l.startsWith("branch "))?.slice(7).replace(/^refs\/heads\//, "") ?? null;
    out.push({ path, branch, main: out.length === 0, at: branch ? (when.get(branch) ?? 0) : 0 });
  }
  return out.sort((a, b) => b.main - a.main || b.at - a.at);
}

// The space showing a checkout: its first terminal is in it (the deepest checkout wins).
function spaceOf(path, all, on, spaceList, paneList) {
  const inside = (p, dir) => p === dir || p.startsWith(dir + "/");
  return spaceList.find((s) => (s.machine ?? null) === (on ?? null) && (() => {
    const at = place(s, paneList)?.replace(/\\/g, "/");
    if (!at || !inside(at, path)) return false;
    return !all.some((c) => c.path !== path && c.path.length > path.length && inside(at, c.path));
  })());
}

async function git(cwd, args, on, timeout) {
  const r = await exec("git", args, { cwd, on, ...(timeout === undefined ? {} : { timeout }) });
  return { ok: r.code === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? r.stdout ?? "").trim() };
}

// The submodule repos git keeps for a checkout (nested ones too, checked out
// or not): { name, dir, pinned }. `config` is the args that read its
// .gitmodules; `pinned` is the commit its parent records ("" if none).
async function modules(gitDir, config, on, out = [], parent = "") {
  const keys = await git(gitDir, ["--git-dir", gitDir, "config", ...config, "-z", "--get-regexp", "^submodule\\..*\\.path$"], on);
  if (!keys.ok) return out; // no .gitmodules, or no submodules in it
  // -z: "key\nvalue" records ended by NUL, so names and paths may hold spaces.
  for (const record of keys.out.split("\0").filter(Boolean)) {
    const at = record.indexOf("\n");
    const name = record.slice("submodule.".length, at - ".path".length);
    const dir = `${gitDir}/modules/${name}`;
    if (!(await git(gitDir, ["--git-dir", dir, "rev-parse", "--git-dir"], on)).ok) continue; // never checked out
    const pinned = await git(gitDir, ["--git-dir", gitDir, "rev-parse", `HEAD:${record.slice(at + 1)}`], on);
    // Names are only unique within their parent: nested ones carry its name.
    out.push({ name: parent + name, dir, pinned: pinned.ok ? pinned.out : "" });
    if ((await git(gitDir, ["--git-dir", dir, "cat-file", "-e", "HEAD:.gitmodules"], on)).ok) await modules(dir, ["--blob", "HEAD:.gitmodules"], on, out, `${parent + name}/`);
  }
  return out;
}

// The worktree's submodules, and the names of those with commits that exist
// nowhere else: not on a remote, and not the commit the parent pins (git
// fetches that by hash, so it is often on no remote branch here).
async function submodules(top, on) {
  const gitDir = await git(top, ["rev-parse", "--absolute-git-dir"], on);
  if (!gitDir.ok) throw new Error(gitDir.err || "git rev-parse failed.");
  const mods = await modules(gitDir.out, ["--file", `${top}/.gitmodules`], on);
  const unpushed = [];
  for (const m of mods) {
    const local = await git(gitDir.out, ["--git-dir", m.dir, "rev-list", "-n1", "--all", "--not", "--remotes", ...(m.pinned ? [m.pinned] : [])], on);
    if (!local.ok) throw new Error(local.err || `Couldn't check submodule ${m.name}.`);
    if (local.out) unpushed.push(m.name);
  }
  return { mods, unpushed };
}

// The repo a folder belongs to: its main checkout and name, and whether
// the folder is itself a linked worktree. null outside git.
async function repoOf(folder, on) {
  const top = await git(folder, ["rev-parse", "--show-toplevel"], on);
  const common = await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"], on);
  if (!top.ok || !common.ok) return null;
  const main = common.out.endsWith("/.git") ? common.out.slice(0, -5) : common.out;
  return { top: top.out, main, name: main.split("/").pop(), linked: main !== top.out };
}

export default class Worktree extends View {
  init(_props, cx) {
    this.on = this.space()?.machine;
    this.userHome = this.on ? null : home();
    this.opening = props()?.action === "open";
    this.merging = props()?.action === "merge";
    this.cleanupAfterMerge = false;
    this.currentBranch = "";
    this.text = props()?.branch ?? "";
    this.taskText = props()?.task ?? "";
    const initialAgent = props()?.argv?.[0] === "agy" || props()?.tab === "Antigravity" ? "antigravity" : props()?.argv ? "custom" : "antigravity";
    this.agentChoice = initialAgent;
    this.selectedAgents = [initialAgent === "custom" ? "antigravity" : initialAgent];
    this.roleChoice = "none";
    this.list = undefined; // open: the checkouts, once read
    this.at = 0;
    this.input = InputState.new({ value: this.text, placeholder: this.opening ? "filter worktrees" : "branch name (or leave blank to auto-name from task)" });
    this.input.on("change", (_e, cx) => { this.text = this.input.value(); this.error = ""; this.at = 0; cx.notify(); });
    this.input.on("submit", (_e, cx) => this.go(cx));
    this.inputFocused = true;
    this.input.on("focus", (_e, cx) => { this.inputFocused = true; cx.notify(); });
    this.input.on("blur", (_e, cx) => { this.inputFocused = false; cx.notify(); });
    this.taskFocused = false;
    this.taskInput = InputState.new({ value: this.taskText, placeholder: "optional initial task prompt for the agent(s)…" });
    this.taskInput.on("change", (_e, cx) => { this.taskText = this.taskInput.value(); this.error = ""; cx.notify(); });
    this.taskInput.on("submit", (_e, cx) => this.go(cx));
    this.taskInput.on("focus", (_e, cx) => { this.taskFocused = true; cx.notify(); });
    this.taskInput.on("blur", (_e, cx) => { this.taskFocused = false; cx.notify(); });
    if (props()?.action !== "remove" && !this.merging) {
      this.input.focus();
      cx.timer.after(600, () => this.input.focus());
    }
    this.busy = false;
    this.error = "";
    this.repo = undefined; // undefined: looking, null: not in git
    this.dirty = false;
    this.unpushed = [];
    this.handle = cx.focus_handle();
    if (props()?.action === "remove" || this.merging) this.handle.focus();
    cx.spawn(async (cx) => {
      try {
        if (this.on) {
          let result;
          try { result = await exec("sh", ["-c", 'printf %s "$HOME"'], { on: this.on }); } catch {}
          if (!result || result.code !== 0 || !result.stdout.trim()) result = await exec("powershell.exe", ["-NoProfile", "-Command", "[Console]::Write($HOME)"], { on: this.on });
          if (result.code !== 0 || !result.stdout.trim()) throw new Error("Could not find the remote home folder.");
          this.userHome = result.stdout.trim().replace(/\\/g, "/");
        }
        this.folder = props()?.folder || place(this.space()) || this.userHome;
        // The repo is set last: Enter does nothing until the warnings it consents to are known.
        const repo = await repoOf(this.folder, this.on);
        if (repo && (props().action === "remove" || this.merging)) {
          this.dirty = (await git(repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], this.on)).out !== "";
          if (props().action === "remove") this.unpushed = (await submodules(repo.top, this.on)).unpushed;
          if (this.merging) this.currentBranch = (await git(repo.top, ["rev-parse", "--abbrev-ref", "HEAD"], this.on)).out;
        }
        if (repo && this.opening) this.list = await checkouts(repo, this.on);
        this.repo = repo;
        cx.notify();
        if (props().branch) await this.work(cx);
      } catch (error) { this.repo = null; this.error = String(error); cx.notify(); }
    });
  }

  space() {
    const p = props() ?? {};
    return spaces().find((s) => s.id === p.space) ?? (p.folder ? { folder: p.folder, machine: p.machine ?? null, name: "" } : spaces().find((s) => s.active));
  }

  close() {
    closeOverlay(props().overlay);
  }

  go(cx) {
    if (this.busy || !this.repo) return;
    cx.spawn(async (cx) => this.work(cx));
  }

  async work(cx) {
    if (this.busy || !this.repo) return;
    this.busy = true;
    this.error = "";
    cx.notify();
    try {
      this.error =
        props().action === "remove"
          ? await this.remove()
          : this.merging
            ? await this.merge()
            : await this.create();
    } catch (error) { this.error = String(error); }
    this.busy = false;
    if (!this.error) this.close();
    cx.notify();
  }

  async create() {
    let baseBranch = this.text.trim();
    const rawTask = (this.taskText ?? "").trim();
    const rolePrefix = ROLE_PRESETS.find(([id]) => id === this.roleChoice)?.[2] ?? "";
    const task = rawTask ? `${rolePrefix}${rawTask}` : "";
    if (!baseBranch && rawTask) {
      const autoSlug = slug(rawTask.toLowerCase()).slice(0, 32).replace(/-+$/, "");
      if (autoSlug) baseBranch = `feat/${autoSlug}`;
    }
    if (!baseBranch) return "Type a branch name (or a task prompt to auto-name the branch).";
    const chosen = this.selectedAgents?.length ? this.selectedAgents : [this.agentChoice];
    const multi = chosen.length > 1;
    const p = props();
    for (const agentId of chosen) {
      const branch = multi ? `${baseBranch}-${agentId}` : baseBranch;
      const path = `${ROOT(this.userHome)}/${this.repo.name}/${slug(branch)}`;
      const exists = (await git(this.repo.main, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`], this.on)).ok;
      const add = exists ? ["worktree", "add", path, branch] : ["worktree", "add", "-b", branch, path, "HEAD"];
      const r = await git(this.repo.top, add, this.on, 600_000);
      if (!r.ok) return r.err || `git worktree add failed for ${branch}.`;
      const picked = WORKTREE_AGENTS.find(([id]) => id === agentId);
      const tab = picked ? (picked[0] === "shell" ? undefined : picked[1]) : p.tab;
      const argv = picked ? picked[2]() : p.argv;
      // Leave spaces unnamed so they follow the checkout folder and nest under the repo.
      run("space.new", { folder: path, machine: this.on, tab, argv, ...(task ? { task } : {}) });
    }
    return "";
  }

  async merge() {
    if (!this.repo?.linked) return "This is the repository's main checkout, not a linked worktree.";
    const branch = this.currentBranch || (await git(this.repo.top, ["rev-parse", "--abbrev-ref", "HEAD"], this.on)).out;
    if (!branch || branch === "HEAD") return "Worktree is on a detached HEAD and cannot be merged by branch name.";
    const wtStatus = await git(this.repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], this.on);
    if (wtStatus.out !== "") return "Commit or discard uncommitted changes in this worktree before merging.";
    const mainStatus = await git(this.repo.main, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], this.on);
    if (mainStatus.out !== "") return "The main checkout has uncommitted changes. Commit or stash them before merging.";
    const m = await git(this.repo.main, ["merge", "--no-ff", branch, "-m", `Merge worktree branch '${branch}'`], this.on, 120_000);
    if (!m.ok) return m.err || "git merge failed (conflicts may need resolution in the main checkout).";
    if (this.cleanupAfterMerge) {
      const s = this.space();
      if (s?.id) run("space.close", { id: s.id, confirmed: true });
      await git(this.repo.main, ["worktree", "remove", this.repo.top], this.on, 600_000);
    }
    return "";
  }

  shown() {
    const f = this.text.trim().toLowerCase();
    return (this.list ?? []).filter((c) => !f || `${c.branch ?? ""} ${c.path}`.toLowerCase().includes(f));
  }

  open(c) {
    if (!c) return;
    this.close();
    const s = spaceOf(c.path, this.list, this.on, spaces(), panes());
    if (s) run("space.select", { id: s.id });
    else run("space.new", { folder: c.path, machine: this.on });
  }

  async remove() {
    const s = this.space();
    const status = await git(this.repo.top, ["--no-optional-locks", "-c", "core.fsmonitor=false", "status", "--porcelain"], this.on);
    if (!status.ok) return status.err || "git status failed.";
    // git refuses a worktree with submodules unless forced, because their
    // history goes with it. The popup already showed what's at risk; only
    // risk that appeared since it opened gets one more warning.
    const { mods, unpushed } = await submodules(this.repo.top, this.on);
    const changed = (status.out && !this.dirty) || unpushed.some((name) => !this.unpushed.includes(name));
    this.dirty ||= status.out !== "";
    this.unpushed = [...new Set([...this.unpushed, ...unpushed])];
    if (changed) return "It changed since this opened. Enter again removes it anyway.";
    // Terminals first: a shell sitting in the folder keeps it busy on Windows.
    run("space.close", { id: s.id, confirmed: true });
    const force = this.dirty || mods.length > 0;
    const r = await git(this.repo.main, ["worktree", "remove", ...(force ? ["--force"] : []), this.repo.top], this.on, 600_000);
    return r.ok ? "" : r.err || "git worktree remove failed.";
  }

  key(e, cx) {
    if (e.key === "escape") return this.close();
    if (this.opening) {
      const n = this.shown().length;
      if (e.key === "enter") this.open(this.shown()[this.at]);
      else if ((e.key === "down" || e.key === "up") && n) this.at = (this.at + (e.key === "down" ? 1 : n - 1)) % n;
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (e.key === "enter" && (props()?.action === "remove" || this.merging)) return this.go(cx);
  }

  renderOpen(t) {
    const r = this.repo;
    const rows = this.shown();
    const all = this.list ?? [];
    const spaceList = spaces();
    const paneList = panes();
    const row = (c, i) => {
      const on = i === this.at;
      const there = spaceOf(c.path, all, this.on, spaceList, paneList);
      return v_flex()
        .id(`wt-${i}`)
        .flex_none()
        .h(44)
        .px(10)
        .justify_center()
        .rounded(7)
        .cursor_pointer()
        .when(on, (el) => el.bg(t.selected))
        .when(!on, (el) => el.hover((s) => s.bg(t.hover)))
        .on_click(() => this.open(c))
        .child(
          h_flex()
            .gap(8)
            .items_center()
            .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).child(c.branch ?? "detached"))
            .when(c.main, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child("main checkout")))
            .when(Boolean(there), (el) => el.child(div().flex_none().text_size(11).text_color(t.accent).child("open")))
            .when(!there && c.at > 0, (el) => el.child(div().flex_none().text_size(11).text_color(t.dim).child(ago(c.at)))),
        )
        .child(div().truncate().text_size(11.5).text_color(t.dim).child(tilde(c.path, this.userHome ?? "")));
    };
    const count = rows.length === all.length ? `${all.length} checkouts` : `${rows.length}/${all.length} checkouts`;
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(10)
      .bg(t.popover)
      .text_size(13)
      .child(h_flex().child(div().flex_1().font_semibold().text_color(t.foreground).child(`Open worktree${r ? ` of ${r.name}` : ""}`)).child(div().text_size(11).text_color(t.dim).child(r ? count : "")))
      .when(r === undefined || (r && this.list === undefined), (el) => el.child(div().text_color(t.muted).child("\u2026")))
      .when(r === null, (el) => el.child(div().text_color(t.muted).child(`${this.folder ? tilde(this.folder, this.userHome ?? "") : "This folder"} is not in a git repository.`)))
      .when(Boolean(r && this.list), (el) =>
        el
          .child(Input.new(this.input).h(32).px(10).items_center().rounded(6).border(1).border_color(this.inputFocused ? t.accent : t.input).bg(t.background).text_color(t.foreground))
          .child(
            div()
              .relative()
              .flex_1()
              .min_h(0)
              .child(
                v_flex()
                  .id("wt-list")
                  .size_full()
                  .overflow_y_scroll()
                  .children(rows.map(row))
                  .when(rows.length === 0, (el) => el.child(div().p(10).text_color(t.dim).child("No matching worktrees."))),
              )
              .child(Scrollbar.vertical("wt-list").absolute().inset_0()),
          ),
      )
      .child(h_flex().justify_end().text_size(11).text_color(t.dim).child("\u2191\u2193 choose \u00b7 \u21b5 open \u00b7 esc close"));
  }

  render(cx) {
    const t = theme();
    if (this.opening) return this.renderOpen(t);
    const remove = props()?.action === "remove";
    const merge = this.merging;
    const s = this.space();
    const r = this.repo;
    const chosen = this.selectedAgents?.length ? this.selectedAgents : [this.agentChoice];
    const arenaMode = chosen.length > 1;
    const title = remove
      ? `Remove worktree ${s?.name ?? ""}?`
      : merge
        ? `Merge worktree ${this.currentBranch || s?.name || ""} into main?`
        : arenaMode
          ? `Multi-Agent Arena (${chosen.length} worktrees${r ? ` in ${r.name}` : ""})`
          : `New worktree${r ? ` of ${r.name}` : ""}`;
    const detail =
      r === undefined
        ? "…"
        : r === null
          ? `${this.folder ? tilde(this.folder, this.userHome) : "This folder"} is not in a git repository.`
          : remove
            ? !r.linked
              ? "This is the repository's main checkout, not a worktree."
              : `Closes the space and deletes ${tilde(r.top, this.userHome)}. The branch stays.`
            : merge
              ? !r.linked
                ? "This is the repository's main checkout, not a linked worktree."
                : `Merges '${this.currentBranch || "current branch"}' (--no-ff) into ${tilde(r.main, this.userHome)}.`
              : arenaMode
                ? `Spawns ${chosen.length} isolated worktrees (<branch>-${chosen.join(", -")}) in parallel with the same task.`
                : `A new space on a checkout in ${tilde(ROOT(this.userHome), this.userHome)}/${r.name}/. A branch that exists is checked out; a new one starts from here.`;
    const blocked = !r || ((remove || merge) && !r.linked);
    return v_flex()
      .id("worktree")
      .track_focus(this.handle)
      .on_key_down((e, cx) => this.key(e, cx))
      .size_full()
      .p(16)
      .gap(9)
      .bg(t.popover)
      .text_size(13)
      .child(div().font_semibold().text_color(t.foreground).child(title))
      .child(div().text_color(t.muted).child(detail))
      .when(remove && this.dirty, (el) => el.child(div().text_color(t.blocked).child("It has uncommitted changes: they will be lost.")))
      .when(merge && this.dirty, (el) => el.child(div().text_color(t.blocked).child("This worktree has uncommitted changes. Commit or discard them before merging.")))
      .when(remove && this.unpushed.length > 0, (el) => el.child(div().text_color(t.blocked).child(`Submodule ${this.unpushed.join(", ")} has commits that aren't pushed anywhere: they will be lost.`)))
      .when(merge && !blocked, (el) =>
        el.child(
          h_flex()
            .id("wt-merge-cleanup")
            .gap(8)
            .px(10)
            .py(6)
            .rounded(6)
            .border(1)
            .border_color(this.cleanupAfterMerge ? t.accent : t.border)
            .bg(this.cleanupAfterMerge ? t.selected : t.raised)
            .items_center()
            .cursor_pointer()
            .on_click((_e, cx) => {
              this.cleanupAfterMerge = !this.cleanupAfterMerge;
              cx.notify();
            })
            .child(div().text_size(12).font_semibold().text_color(this.cleanupAfterMerge ? t.accent : t.dim).child(this.cleanupAfterMerge ? "✓" : "○"))
            .child(div().text_size(12).text_color(t.foreground).child("Also close space & remove worktree after successful merge")),
        ),
      )
      .when(!remove && !merge && !blocked, (el) =>
        el
          .child(
            h_flex()
              .gap(5)
              .items_center()
              .flex_wrap()
              .child(div().text_size(11.5).text_color(t.dim).child("Agents:"))
              .children(
                WORKTREE_AGENTS.map(([id, label]) => {
                  const active = chosen.includes(id);
                  return div()
                    .id(`wt-ag-${id}`)
                    .px(8)
                    .py(3)
                    .rounded(5)
                    .border(1)
                    .border_color(active ? t.accent : t.border)
                    .bg(active ? t.selected : t.raised)
                    .text_size(11.5)
                    .text_color(active ? t.foreground : t.muted)
                    .cursor_pointer()
                    .on_click((e, cx) => {
                      if (id === "shell") {
                        this.selectedAgents = ["shell"];
                        this.agentChoice = "shell";
                      } else if (e.modifiers?.shift || arenaMode) {
                        const withoutShell = chosen.filter((x) => x !== "shell");
                        const next = withoutShell.includes(id)
                          ? withoutShell.filter((x) => x !== id)
                          : [...withoutShell, id];
                        this.selectedAgents = next.length ? next : [id];
                        this.agentChoice = this.selectedAgents[0];
                      } else {
                        this.selectedAgents = [id];
                        this.agentChoice = id;
                      }
                      cx.notify();
                    })
                    .child(active && arenaMode ? `✓ ${label}` : label);
                }),
              )
              .child(
                div()
                  .id("wt-arena-toggle")
                  .px(8)
                  .py(3)
                  .rounded(5)
                  .border(1)
                  .border_color(arenaMode ? t.working : t.border)
                  .bg(arenaMode ? t.selected : t.chrome)
                  .text_size(11)
                  .font_semibold()
                  .text_color(arenaMode ? t.working : t.dim)
                  .cursor_pointer()
                  .tooltip("Toggle Multi-Agent Arena (spawns isolated worktrees for multiple agents in parallel)")
                  .on_click((_e, cx) => {
                    if (arenaMode) {
                      this.selectedAgents = [chosen[0] || "antigravity"];
                    } else {
                      this.selectedAgents = ["antigravity", "claude"];
                    }
                    this.agentChoice = this.selectedAgents[0];
                    cx.notify();
                  })
                  .child(arenaMode ? `⚔ Arena (${chosen.length})` : "⚔ Arena"),
              ),
          )
          .when(!chosen.includes("shell"), (el) =>
            el.child(
              h_flex()
                .gap(5)
                .items_center()
                .flex_wrap()
                .child(div().text_size(11.5).text_color(t.dim).child("Role:"))
                .children(
                  ROLE_PRESETS.map(([id, label]) => {
                    const active = this.roleChoice === id;
                    return div()
                      .id(`wt-role-${id}`)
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
                        this.roleChoice = id;
                        cx.notify();
                      })
                      .child(label);
                  }),
                ),
            ),
          )
          .child(
            Input.new(this.input)
              .h(32)
              .px(10)
              .items_center()
              .rounded(6)
              .border(1)
              .border_color(this.inputFocused ? t.accent : t.input)
              .bg(t.background)
              .text_color(t.foreground),
          )
          .when(!chosen.includes("shell"), (el) =>
            el.child(
              Input.new(this.taskInput)
                .h(32)
                .px(10)
                .items_center()
                .rounded(6)
                .border(1)
                .border_color(this.taskFocused ? t.accent : t.input)
                .bg(t.background)
                .text_color(t.foreground),
            ),
          ),
      )
      .when(Boolean(this.error), (el) => el.child(div().text_color(t.blocked).child(this.error)))
      .child(div().flex_1())
      .child(
        h_flex()
          .justify_end()
          .text_size(11)
          .text_color(t.dim)
          .gap(6)
          .when(this.busy, (el) => el.child(div().frames(["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"], 90)))
          .child(
            this.busy
              ? "working…"
              : blocked
                ? "esc close"
                : remove
                  ? "↵ remove · esc cancel"
                  : merge
                    ? "↵ merge · esc cancel"
                    : arenaMode
                      ? `↵ launch ${chosen.length} worktrees · esc cancel`
                      : "↵ create · esc cancel",
          ),
      );
  }
}
