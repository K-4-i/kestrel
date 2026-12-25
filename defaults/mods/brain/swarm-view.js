// Copyright 2026 Kestrel Contributors. Licensed under Apache-2.0. See NOTICE.
// Native Antigravity Swarm Studio: discovers and visualizes native /swarm boards
// and invoke_subagent runs (Overview, 2D SVG Topology, Message Board, and Live Members).
import { div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input } from "gpui-base";
import { agents, spaces, exec, hc, openOverlay, home, theme, run, shared } from "herdr";
import { fnv1a, ensureSvgAsset, ensureImageAsset } from "./doc-render.js";

function buildAgyArgv(extra = []) {
  const vx = { model: "", effort: "", mode: "", shared_server: false, ...(shared("vertex") ?? {}) };
  const argv = ["agy"];
  if (vx.shared_server) argv.push("--server");
  argv.push(...extra);
  if (vx.model?.trim()) argv.push("--model", vx.model.trim());
  if (vx.effort?.trim()) argv.push("--effort", vx.effort.trim());
  if (vx.mode?.trim()) argv.push("--mode", vx.mode.trim());
  return argv;
}

const SWARM_PY_SCRIPT = `
import json, os, pathlib, re, sqlite3, time, sys

cwd = sys.argv[1] if len(sys.argv) > 1 else ""
target_id = sys.argv[2] if len(sys.argv) > 2 else ""
peek_conv = sys.argv[3] if len(sys.argv) > 3 else ""

home_dir = os.path.expanduser("~")
gemini_root = pathlib.Path(home_dir) / ".gemini"
now = time.time()

QUOTA_RE = re.compile(r"RESOURCE_EXHAUSTED|quota|\\b429\\b|exhausted your capacity|rate.?limit", re.I)
ROLE_WORKER_RE = re.compile(r"^(?:narrator|monitor)(?:-\\d+)?$")
DONE_RE = re.compile(r"\\[\\s*done\\s*\\]", re.I)
STALL_RE = re.compile(r"\\[\\s*stall\\s*\\]", re.I)
SCREENSHOT_RE = re.compile(r"^Screenshot:\\s*(.+?)\\s*\\|\\s*(.+)$", re.M)
NAME_RUNE_RE = re.compile(r"[\\w-]", re.U)
CHAN_MENTION_RE = re.compile(r"(?<![\\w-])@#([a-z][a-z0-9-]{0,23}|main)(?![\\w-])", re.I)
WF_PHASE_RE = re.compile(r"^\\s*-\\s*\\[phase\\]\\s*(.+)$")
WF_AGENT_RE = re.compile(r"^\\s*-\\s*\\[agent:([^\\]]+)\\]\\s*(.+?):\\s*(running|done|failed|cancelled|error)\\s*\\(([0-9a-f-]{8,})\\)(?::\\s*(.*))?$", re.I)

def read_json_safe(p, max_bytes=2097152):
    try:
        st = p.stat()
        if st.st_size > max_bytes:
            return None
        return json.loads(p.read_text(encoding="utf-8", errors="replace"))
    except Exception:
        return None

def in_workspace(conv_dir):
    if not cwd or cwd == home_dir:
        return False
    tlog = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
    if not tlog.is_file():
        return False
    try:
        size = tlog.stat().st_size
        with tlog.open("r", encoding="utf-8", errors="replace") as f:
            head = f.read(32768)
            if cwd in head:
                return True
            if size > 32768:
                f.seek(max(0, size - 32768))
                if cwd in f.read():
                    return True
    except Exception:
        pass
    return False

def clean_one_line(text, limit=96):
    s = " ".join(str(text or "").split())
    if len(s) > limit:
        return s[: limit - 1] + "…"
    return s

def inspect_transcript(conv_dir):
    tlog = conv_dir / ".system_generated" / "logs" / "transcript.jsonl"
    info = {"stepCount": 0, "lastActivity": "", "lastType": "", "lastStatus": "", "hasTools": False, "isQuota": False, "isError": False, "mtime": 0.0, "isSwarmWaitDone": False, "isFinishDone": False, "hasRunningStep": False}
    if not tlog.is_file():
        return info
    try:
        st = tlog.stat()
        info["mtime"] = st.st_mtime
        with tlog.open("r", encoding="utf-8", errors="replace") as f:
            if st.st_size > 28672:
                f.seek(st.st_size - 28672)
                f.readline()
            tail = f.read()
        steps = []
        for line in tail.splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                steps.append(json.loads(line))
            except Exception:
                pass
        if not steps:
            return info
        last = steps[-1]
        max_idx = max((int(s.get("step_index", 0)) for s in steps if isinstance(s.get("step_index"), int)), default=len(steps) - 1)
        info["stepCount"] = max_idx + 1
        info["lastType"] = str(last.get("type") or "")
        info["lastStatus"] = str(last.get("status") or "")
        info["hasTools"] = bool(last.get("tool_calls"))
        info["hasRunningStep"] = any(s.get("status") == "RUNNING" for s in steps[-3:])
        last_err_text = json.dumps(last, ensure_ascii=False) if info["lastStatus"] == "ERROR" else ""
        if QUOTA_RE.search(last_err_text or str(last.get("content") or "")):
            info["isQuota"] = True
        elif info["lastStatus"] == "ERROR" and (now - info["mtime"] > 60):
            info["isError"] = True
        for s in reversed(steps):
            t = s.get("type")
            tcalls = s.get("tool_calls") or []
            content = str(s.get("content") or "")
            if t == "PLANNER_RESPONSE":
                if tcalls:
                    names = [str(tc.get("name") or "") for tc in tcalls if tc.get("name")]
                    info["lastActivity"] = " · ".join(names[:3]) if names else clean_one_line(content, 84)
                    if names == ["swarm_wait"] and s.get("status") == "DONE":
                        info["isSwarmWaitDone"] = True
                    if "finish" in names and info["lastStatus"] == "DONE":
                        info["isFinishDone"] = True
                else:
                    info["lastActivity"] = clean_one_line(content, 84)
                if info["lastActivity"]:
                    break
            elif not info["lastActivity"] and content and not content.startswith("<"):
                info["lastActivity"] = clean_one_line(content, 84)
        if not info["hasRunningStep"] and info["lastType"] == "PLANNER_RESPONSE" and info["hasTools"] and not info["isFinishDone"] and not info["isSwarmWaitDone"] and (now - info["mtime"] < 120):
            info["hasRunningStep"] = True
    except Exception:
        pass
    return info

def find_mentions(text, names):
    lower = str(text or "").lower()
    matched = []
    for n in names:
        ln = str(n).lower()
        candidates = [ln]
        m = re.match(r"^(.+)-\\d+$", ln)
        if m:
            candidates.append(m.group(1))
        hit = False
        for cand in candidates:
            idx = lower.find("@" + cand)
            while idx >= 0:
                before_ok = idx == 0 or not NAME_RUNE_RE.match(lower[idx - 1])
                after_pos = idx + 1 + len(cand)
                after_ok = after_pos >= len(lower) or not NAME_RUNE_RE.match(lower[after_pos])
                if before_ok and after_ok:
                    hit = True
                    break
                idx = lower.find("@" + cand, idx + 1)
            if hit:
                break
        if hit:
            matched.append(n)
    all_hit = False
    idx = lower.find("@all")
    while idx >= 0:
        before_ok = idx == 0 or not NAME_RUNE_RE.match(lower[idx - 1])
        after_ok = (idx + 4 >= len(lower)) or not NAME_RUNE_RE.match(lower[idx + 4])
        if before_ok and after_ok:
            all_hit = True
            break
        idx = lower.find("@all", idx + 1)
    chans = []
    for cm in CHAN_MENTION_RE.finditer(lower):
        c = cm.group(1)
        if c not in chans:
            chans.append(c)
    return matched, all_hit, chans

app_dirs = []
if gemini_root.is_dir():
    for d in sorted(gemini_root.iterdir()):
        if d.is_dir() and (d / "brain").is_dir():
            app_dirs.append(d)

candidates = []
seen_convs = set()

def conv_activity_mtime(cd):
    mt = 0.0
    for rel in (".system_generated/logs/transcript.jsonl", ".system_generated/swarm/board.jsonl", ".system_generated/swarm/members.json", ".system_generated/subagents", ".system_generated/tasks"):
        p = cd / rel
        if p.exists():
            try:
                mt = max(mt, p.stat().st_mtime)
                if p.is_dir():
                    for child in p.iterdir():
                        mt = max(mt, child.stat().st_mtime)
            except Exception:
                pass
    try:
        mt = max(mt, cd.stat().st_mtime)
    except Exception:
        pass
    return mt

def workflow_desc_from_transcript(cd):
    tlog = cd / ".system_generated" / "logs" / "transcript.jsonl"
    if not tlog.is_file():
        return ""
    try:
        sz = tlog.stat().st_size
        with tlog.open("r", encoding="utf-8", errors="replace") as f:
            if sz > 131072:
                f.seek(sz - 131072)
                f.readline()
            raw = f.read()
        for line in reversed(raw.splitlines()):
            line = line.strip()
            if not line or "run_workflow" not in line:
                continue
            try:
                s = json.loads(line)
                for tc in (s.get("tool_calls") or []):
                    if tc.get("name") == "run_workflow":
                        desc = str((tc.get("args") or {}).get("Description") or "").strip()
                        if desc:
                            return clean_one_line(desc, 64)
            except Exception:
                pass
    except Exception:
        pass
    return ""

def load_sqlite_summaries(app_dir):
    """Read agy 1.5.32+ SQLite conversation summaries (read-only) for fresher titles, models & mtimes."""
    out = {}
    db_files = []
    for sub in (app_dir, app_dir / "conversations", app_dir / "db"):
        try:
            if not sub.is_dir():
                continue
            for p in sub.iterdir():
                if p.is_file() and p.suffix.lower() in (".db", ".sqlite", ".sqlite3"):
                    db_files.append(p)
        except Exception:
            pass
    for dbp in db_files[:4]:
        con = None
        try:
            con = sqlite3.connect(f"file:{dbp}?mode=ro", uri=True, timeout=0.3)
            cur = con.cursor()
            tables = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()]
            for tbl in tables:
                if not re.match(r"^[A-Za-z0-9_]+$", tbl):
                    continue
                cols = [r[1] for r in cur.execute(f"PRAGMA table_info({tbl})").fetchall()]
                low = {c.lower(): c for c in cols}
                id_col = low.get("conversation_id") or low.get("cascade_id") or low.get("id")
                title_col = low.get("title") or low.get("summary") or low.get("name")
                model_col = low.get("model") or low.get("active_model") or low.get("applied_model")
                ts_col = low.get("updated_at") or low.get("last_modified") or low.get("modified_at") or low.get("mtime")
                if not id_col or not (title_col or model_col or ts_col):
                    continue
                sel = [id_col, title_col or "''", model_col or "''", ts_col or "0"]
                rows = cur.execute(f"SELECT {', '.join(sel)} FROM {tbl} LIMIT 500").fetchall()
                for cid, title, model, ts in rows:
                    cid = str(cid or "").strip()
                    if len(cid) < 8:
                        continue
                    rec = out.setdefault(cid, {})
                    if title and not rec.get("title"):
                        rec["title"] = clean_one_line(title, 64)
                    if model and not rec.get("model"):
                        rec["model"] = str(model).strip()
                    try:
                        tv = float(ts or 0)
                        if tv > 1e12:
                            tv /= 1000.0
                        if tv > rec.get("mtime", 0):
                            rec["mtime"] = tv
                    except Exception:
                        pass
        except Exception:
            pass
        finally:
            if con is not None:
                try:
                    con.close()
                except Exception:
                    pass
    return out

for app_dir in app_dirs:
    brain_dir = app_dir / "brain"
    sql_summaries = load_sqlite_summaries(app_dir)
    conv_dirs = []
    try:
        for cd in brain_dir.iterdir():
            if cd.is_dir():
                mt = max(conv_activity_mtime(cd), float(sql_summaries.get(cd.name, {}).get("mtime") or 0.0))
                if mt > 0:
                    conv_dirs.append((mt, cd))
    except Exception:
        continue
    conv_dirs.sort(key=lambda x: x[0], reverse=True)

    # 1. Native /swarm boards
    for mtime, cd in conv_dirs:
        sdir = cd / ".system_generated" / "swarm"
        mfile = sdir / "members.json"
        bfile = sdir / "board.jsonl"
        if not (mfile.is_file() or bfile.is_file()):
            continue
        roster = read_json_safe(mfile) or {}
        members_dict = roster.get("members") if isinstance(roster.get("members"), dict) else {}
        latest = max((p.stat().st_mtime for p in (mfile, bfile) if p.exists()), default=mtime)
        any_live = False
        for m in members_dict.values():
            if isinstance(m, dict) and not m.get("killed"):
                cid = str(m.get("conversation_id") or "")
                mt_path = brain_dir / cid / ".system_generated" / "logs" / "transcript.jsonl"
                if mt_path.is_file():
                    try:
                        cm = mt_path.stat().st_mtime
                        latest = max(latest, cm)
                        if now - cm < 90:
                            any_live = True
                    except Exception:
                        pass
        ws = in_workspace(cd)
        sql_title = str(sql_summaries.get(cd.name, {}).get("title") or "").strip()
        title = str(roster.get("title") or "").strip() or sql_title or f"Swarm {cd.name[:8]}"
        non_sys = [k for k, v in members_dict.items() if (v.get("role") in (None, "", "worker", "coordinator") and not ROLE_WORKER_RE.match(k))]
        candidates.append({
            "id": cd.name,
            "kind": "native_swarm",
            "title": title,
            "memberCount": len(non_sys) or len(members_dict),
            "inWorkspace": ws,
            "isLive": any_live or (now - latest < 90),
            "updatedAt": latest,
            "appLabel": app_dir.name,
            "_brainDir": str(brain_dir),
            "_convDir": str(cd),
        })
        seen_convs.add(cd.name)
        if len(candidates) >= 18:
            break

    # 2. run_workflow & invoke_subagent swarms from recent conversations
    checked = 0
    for mtime, cd in conv_dirs[:30]:
        if cd.name in seen_convs:
            continue
        checked += 1
        if checked > 18:
            break
        tlog = cd / ".system_generated" / "logs" / "transcript.jsonl"

        # 2a. Check run_workflow task logs (.system_generated/tasks/task-*.log)
        tasks_dir = cd / ".system_generated" / "tasks"
        best_task_log = None
        wf_agents = []
        wf_first_phase = ""
        wf_running = False
        wf_latest = mtime
        if tasks_dir.is_dir():
            task_logs = []
            for tl in tasks_dir.glob("task-*.log"):
                try:
                    task_logs.append((tl.stat().st_mtime, tl))
                except Exception:
                    pass
            task_logs.sort(key=lambda x: x[0], reverse=True)
            for tl_mt, tl in task_logs:
                try:
                    text = tl.read_text(encoding="utf-8", errors="replace")
                except Exception:
                    continue
                found_agents = []
                first_phase = ""
                any_run = False
                for line in text.splitlines():
                    pm = WF_PHASE_RE.match(line)
                    if pm and not first_phase:
                        first_phase = pm.group(1).strip()
                    am = WF_AGENT_RE.match(line)
                    if am:
                        if am.group(3).lower() == "running":
                            any_run = True
                        found_agents.append(am.group(4))
                if found_agents:
                    best_task_log = tl
                    wf_agents = list(dict.fromkeys(found_agents))
                    wf_first_phase = first_phase
                    wf_running = any_run
                    wf_latest = max(wf_latest, tl_mt)
                    for child_id in wf_agents:
                        ct = brain_dir / child_id / ".system_generated" / "logs" / "transcript.jsonl"
                        if ct.is_file():
                            try:
                                cmt = ct.stat().st_mtime
                                wf_latest = max(wf_latest, cmt)
                                if now - cmt < 60:
                                    wf_running = True
                            except Exception:
                                pass
                    break

        if best_task_log is not None:
            ws = in_workspace(cd)
            wf_title = workflow_desc_from_transcript(cd) or wf_first_phase or f"Workflow {cd.name[:8]}"
            candidates.append({
                "id": cd.name,
                "kind": "workflow_swarm",
                "title": wf_title,
                "memberCount": len(wf_agents) + 1,
                "inWorkspace": ws,
                "isLive": wf_running or (now - wf_latest < 90),
                "updatedAt": wf_latest,
                "appLabel": app_dir.name,
                "_brainDir": str(brain_dir),
                "_convDir": str(cd),
                "_taskLog": str(best_task_log),
            })
            seen_convs.add(cd.name)
            continue

        # 2b. Check invoke_subagent runs (.system_generated/subagents/*.json)
        sub_dir = cd / ".system_generated" / "subagents"
        sub_files = list(sub_dir.glob("*.json")) if sub_dir.is_dir() else []
        has_sub = len(sub_files) > 0
        if not has_sub and tlog.is_file():
            try:
                sz = tlog.stat().st_size
                with tlog.open("r", encoding="utf-8", errors="replace") as f:
                    if sz > 131072:
                        f.seek(sz - 131072)
                    if "invoke_subagent" in f.read():
                        has_sub = True
            except Exception:
                pass
        if not has_sub:
            continue
        sub_live = (now - mtime < 90)
        sub_latest = mtime
        for sf in sub_files:
            ct = brain_dir / sf.stem / ".system_generated" / "logs" / "transcript.jsonl"
            if ct.is_file():
                try:
                    cmt = ct.stat().st_mtime
                    sub_latest = max(sub_latest, cmt)
                    if now - cmt < 60:
                        sub_live = True
                except Exception:
                    pass
        ws = in_workspace(cd)
        candidates.append({
            "id": cd.name,
            "kind": "subagent_group",
            "title": f"Subagents {cd.name[:8]}",
            "memberCount": len(sub_files) + 1 if sub_files else 0,
            "inWorkspace": ws,
            "isLive": sub_live,
            "updatedAt": sub_latest,
            "appLabel": app_dir.name,
            "_brainDir": str(brain_dir),
            "_convDir": str(cd),
        })
        seen_convs.add(cd.name)

candidates.sort(key=lambda c: (1 if (c["inWorkspace"] and c["isLive"]) else 0, 1 if c["isLive"] else 0, 1 if c["inWorkspace"] else 0, c["updatedAt"]), reverse=True)
candidates = candidates[:18]

selected = None
if target_id:
    selected = next((c for c in candidates if c["id"] == target_id), None)
if selected is None and candidates:
    selected = candidates[0]

def build_native_detail(cand):
    brain_dir = pathlib.Path(cand["_brainDir"])
    cd = pathlib.Path(cand["_convDir"])
    sdir = cd / ".system_generated" / "swarm"
    roster = read_json_safe(sdir / "members.json") or {}
    raw_members = roster.get("members") if isinstance(roster.get("members"), dict) else {}
    plan = read_json_safe(sdir / "plan.json") or {}

    raw_posts = []
    bfile = sdir / "board.jsonl"
    if bfile.is_file():
        try:
            for line in bfile.read_text(encoding="utf-8", errors="replace").splitlines():
                line = line.strip()
                if not line:
                    continue
                try:
                    raw_posts.append(json.loads(line))
                except Exception:
                    pass
        except Exception:
            pass

    head_seq = max((int(p.get("seq", 0)) for p in raw_posts), default=0)
    names = list(raw_members.keys())
    members_out = []
    narrator_conv = None
    channels_set = ["main"]

    for name, m in raw_members.items():
        if not isinstance(m, dict):
            continue
        role = str(m.get("role") or "worker")
        if role == "worker" and ROLE_WORKER_RE.match(name):
            role = "monitor" if name.startswith("monitor") else "narrator"
        is_coord = role == "coordinator" or name == "coordinator"
        is_sys = (role not in ("coordinator", "worker")) or bool(ROLE_WORKER_RE.match(name))
        if role == "narrator" and not m.get("killed"):
            narrator_conv = m.get("conversation_id")

        cid = str(m.get("conversation_id") or "")
        tinfo = inspect_transcript(brain_dir / cid) if cid else {"stepCount": 0, "lastActivity": "", "lastType": "", "lastStatus": "", "hasTools": False, "isQuota": False, "isError": False, "mtime": 0.0, "isSwarmWaitDone": False}

        killed = bool(m.get("killed")) or m.get("phase") == "KILLED" or m.get("desired_state") == "KILLED"
        if killed:
            state = "killed"
        elif tinfo["isQuota"]:
            state = "quota"
        elif tinfo["isError"]:
            state = "error"
        elif tinfo["isSwarmWaitDone"]:
            state = "waiting"
        elif tinfo["lastType"] == "PLANNER_RESPONSE" and tinfo["lastStatus"] == "DONE" and not tinfo["hasTools"]:
            state = "waiting"
        elif m.get("wake_mode") in ("mentions", "anything") and (now - tinfo["mtime"] > 20) and tinfo["lastStatus"] in ("DONE", ""):
            state = "waiting"
        elif tinfo["mtime"] > 0 and (now - tinfo["mtime"] > 600):
            state = "stuck"
        else:
            state = "waiting" if m.get("wake_mode") in ("mentions", "anything") and tinfo["mtime"] == 0 else "working"

        unread = max(0, head_seq - int(m.get("last_read_seq") or 0)) if not killed else 0
        # agy 1.6.0 updates desired_model / current_model / applied_model on mid-run model switches
        model_name = str(m.get("current_model") or m.get("applied_model") or m.get("desired_model") or m.get("model") or "").strip()
        if "MODEL_" in model_name:
            model_name = model_name.split("MODEL_")[-1].lower().replace("_", "-")
        members_out.append({
            "name": name,
            "conversationId": cid,
            "role": role,
            "isCoordinator": is_coord,
            "isSystem": is_sys,
            "model": model_name,
            "workspaceMode": str(m.get("workspace_mode") or "inherit"),
            "state": state,
            "wakeMode": str(m.get("wake_mode") or ""),
            "unreadCount": unread,
            "stepCount": tinfo["stepCount"],
            "lastActivity": tinfo["lastActivity"],
        })

    def sort_key(x):
        return (0 if x["isCoordinator"] else (2 if x["isSystem"] else 1), 1 if x["state"] == "killed" else 0, x["name"])
    members_out.sort(key=sort_key)

    view_json = read_json_safe(sdir / "view.json", 65536)
    if not view_json and narrator_conv:
        view_json = read_json_safe(brain_dir / narrator_conv / "swarm_view" / "view.json", 65536)

    member_role_map = {x["name"]: x for x in members_out}
    edges_map = {}
    posts_out = []
    reel = []

    for p in raw_posts:
        seq = int(p.get("seq", 0))
        agent = str(p.get("agent") or "unknown")
        ch = str(p.get("channel") or "main") or "main"
        if ch not in channels_set:
            channels_set.append(ch)
        text = str(p.get("text") or "")
        kind = str(p.get("kind") or "post")
        matched, all_hit, ch_mentions = find_mentions(text, names)
        has_done = bool(DONE_RE.search(text))
        has_stall = bool(STALL_RE.search(text))
        for sm in SCREENSHOT_RE.finditer(text):
            reel.append({"path": sm.group(1).strip(), "caption": sm.group(2).strip(), "seq": seq, "agent": agent})
        posts_out.append({
            "seq": seq,
            "agent": agent,
            "channel": ch,
            "kind": kind,
            "time": p.get("time") or "",
            "text": text,
            "mentions": matched,
            "mentionAll": all_hit,
            "channelMentions": ch_mentions,
            "hasDone": has_done,
            "hasStall": has_stall,
        })
        from_sys = member_role_map.get(agent, {}).get("isSystem", False)
        if from_sys and not has_stall:
            continue
        targets = matched[:]
        if all_hit:
            targets = [x["name"] for x in members_out if not x["isSystem"] and x["name"] != agent]
        for dst in targets:
            if dst == agent:
                continue
            if member_role_map.get(dst, {}).get("isSystem") and not has_stall:
                continue
            ek = (agent, dst)
            cur = edges_map.get(ek)
            if cur is None:
                edges_map[ek] = {"from": agent, "to": dst, "count": 1, "lastSeq": seq, "hasDone": has_done, "hasStall": has_stall}
            else:
                cur["count"] += 1
                cur["lastSeq"] = max(cur["lastSeq"], seq)
                cur["hasDone"] = cur["hasDone"] or has_done
                cur["hasStall"] = cur["hasStall"] or has_stall

    # Ensure coordinator connects to workers added without explicit post target edges
    coord_name = next((x["name"] for x in members_out if x["isCoordinator"]), None)
    if coord_name:
        connected = {e["to"] for e in edges_map.values() if e["from"] == coord_name} | {e["from"] for e in edges_map.values() if e["to"] == coord_name}
        for m in members_out:
            if not m["isSystem"] and not m["isCoordinator"] and m["name"] not in connected:
                edges_map[(coord_name, m["name"])] = {"from": coord_name, "to": m["name"], "count": 1, "lastSeq": 0, "hasDone": False, "hasStall": False}

    # Attention items (quota / error / stuck + narrator attention)
    attention = []
    for m in members_out:
        if m["state"] in ("quota", "error", "stuck"):
            attention.append({
                "id": f"sys-{m['name']}",
                "kind": m["state"],
                "severity": "high",
                "title": f"{m['name']} ({m['state']})",
                "why": m["lastActivity"] or f"Member is {m['state']}",
                "member": m["name"],
            })
    if isinstance(view_json, dict):
        for att in (view_json.get("attention") or []):
            if isinstance(att, dict):
                attention.append({
                    "id": str(att.get("id") or ""),
                    "kind": str(att.get("kind") or "fyi"),
                    "severity": str(att.get("severity") or "med"),
                    "title": str(att.get("title") or ""),
                    "why": str(att.get("why") or ""),
                    "member": "",
                })

    threads = []
    if isinstance(view_json, dict) and isinstance(view_json.get("threads"), list):
        threads = view_json.get("threads")
    elif isinstance(plan, dict) and isinstance(plan.get("threads"), list):
        tasks_map = plan.get("tasks") if isinstance(plan.get("tasks"), dict) else {}
        for th in plan.get("threads"):
            if isinstance(th, dict):
                threads.append({
                    "id": th.get("id", ""),
                    "title": th.get("title", ""),
                    "goal": th.get("goal", ""),
                    "now": ", ".join(tasks_map.get(w, w) for w in (th.get("tasks") or [])[:3]),
                    "owners": th.get("tasks") or [],
                })

    goal_obj = (view_json.get("goal") if isinstance(view_json, dict) else None) or (plan.get("goal") if isinstance(plan, dict) else None) or {}
    counts = {
        "active": sum(1 for m in members_out if not m["isSystem"] and m["state"] == "working"),
        "waiting": sum(1 for m in members_out if not m["isSystem"] and m["state"] == "waiting"),
        "blocked": sum(1 for m in members_out if not m["isSystem"] and m["state"] in ("quota", "error", "stuck")),
        "killed": sum(1 for m in members_out if not m["isSystem"] and m["state"] == "killed"),
        "alerts": len(attention),
        "workers": sum(1 for m in members_out if not m["isSystem"] and not m["isCoordinator"]),
    }

    return {
        "id": cand["id"],
        "kind": "native_swarm",
        "title": cand["title"],
        "appLabel": cand["appLabel"],
        "inWorkspace": cand["inWorkspace"],
        "headSeq": head_seq,
        "counts": counts,
        "channels": channels_set,
        "members": members_out,
        "posts": posts_out[-250:],
        "totalPosts": len(posts_out),
        "edges": list(edges_map.values()),
        "attention": attention,
        "overview": {
            "goalTitle": str(goal_obj.get("title") or cand["title"]),
            "goalLine": str(goal_obj.get("line") or ""),
            "headline": str((view_json or {}).get("headline") or ""),
            "phase": (view_json or {}).get("phase") or None,
            "threads": threads,
            "reel": ((view_json or {}).get("reel") or {}).get("frames") or reel,
        },
    }

def build_subagent_detail(cand):
    brain_dir = pathlib.Path(cand["_brainDir"])
    cd = pathlib.Path(cand["_convDir"])
    tlog = cd / ".system_generated" / "logs" / "transcript.jsonl"
    coord_info = inspect_transcript(cd)
    title = cand["title"]
    members_map = {}
    cid_to_name = {}
    posts = []
    edges_map = {}
    seq = 1

    # Read structured subagent metadata files (.system_generated/subagents/*.json)
    sub_dir = cd / ".system_generated" / "subagents"
    if sub_dir.is_dir():
        for sf in sorted(sub_dir.glob("*.json")):
            obj = read_json_safe(sf)
            if not isinstance(obj, dict):
                continue
            sub_cid = str(obj.get("conversationId") or sf.stem)
            desc = obj.get("subagentDescriptor") if isinstance(obj.get("subagentDescriptor"), dict) else {}
            role_label = str(desc.get("role") or desc.get("typeName") or sub_cid[:8])
            base_slug = re.sub(r"[^a-z0-9-]+", "-", role_label.lower()).strip("-")[:24] or sub_cid[:8]
            sub_key = base_slug
            suffix = 2
            while sub_key in members_map:
                sub_key = f"{base_slug}-{suffix}"
                suffix += 1
            tinfo = inspect_transcript(brain_dir / sub_cid)
            raw_st = str(obj.get("state") or "")
            if tinfo["isQuota"]:
                m_state = "quota"
            elif tinfo["isError"]:
                m_state = "error"
            elif tinfo["mtime"] > 0 and (now - tinfo["mtime"] < 15) and tinfo["lastStatus"] != "DONE":
                m_state = "working"
            elif "KILLED" in raw_st or "STOPPED" in raw_st or "DONE" in raw_st:
                m_state = "waiting"
            else:
                m_state = "waiting" if tinfo["lastStatus"] == "DONE" and not tinfo["hasTools"] else "working"
            members_map[sub_key] = {
                "name": sub_key,
                "conversationId": sub_cid,
                "role": str(desc.get("typeName") or "subagent"),
                "isCoordinator": False,
                "isSystem": False,
                "model": "inherit",
                "workspaceMode": "inherit",
                "state": m_state,
                "wakeMode": "",
                "unreadCount": 0,
                "stepCount": tinfo["stepCount"],
                "lastActivity": tinfo["lastActivity"] or role_label,
            }
            cid_to_name[sub_cid] = sub_key
            edges_map[("coordinator", sub_key)] = {"from": "coordinator", "to": sub_key, "count": 1, "lastSeq": int(obj.get("spawnStepIndex") or 1), "hasDone": False, "hasStall": False}

    if tlog.is_file():
        try:
            st = tlog.stat()
            with tlog.open("r", encoding="utf-8", errors="replace") as f:
                head = f.read(32768)
                if st.st_size > 163840:
                    f.seek(st.st_size - 131072)
                    f.readline()
                    raw_lines = head.splitlines()[:25] + f.read().splitlines()
                else:
                    raw_lines = (head + f.read()).splitlines()
            for line in raw_lines:
                line = line.strip()
                if not line:
                    continue
                try:
                    s = json.loads(line)
                except Exception:
                    continue
                if title.startswith("Subagents ") and s.get("type") == "USER_INPUT" and s.get("content"):
                    title = clean_one_line(s.get("content"), 52)
                for tc in (s.get("tool_calls") or []):
                    tname = tc.get("name")
                    args = tc.get("args") or {}
                    if tname == "invoke_subagent":
                        role = str(args.get("Role") or args.get("TypeName") or f"subagent-{len(members_map)+1}")
                        sub_key = re.sub(r"[^a-z0-9-]+", "-", role.lower()).strip("-")[:24] or f"sub-{seq}"
                        prompt = str(args.get("Prompt") or "")
                        if sub_key not in members_map and sub_key not in cid_to_name.values():
                            members_map[sub_key] = {
                                "name": sub_key,
                                "conversationId": "",
                                "role": str(args.get("TypeName") or "subagent"),
                                "isCoordinator": False,
                                "isSystem": False,
                                "model": str(args.get("Model") or "inherit"),
                                "workspaceMode": str(args.get("Workspace") or "inherit"),
                                "state": "waiting",
                                "wakeMode": "",
                                "unreadCount": 0,
                                "stepCount": 1,
                                "lastActivity": clean_one_line(prompt, 78),
                            }
                        posts.append({
                            "seq": seq,
                            "agent": "coordinator",
                            "channel": "main",
                            "kind": "brief",
                            "time": s.get("created_at") or "",
                            "text": f"@{sub_key} {prompt}",
                            "mentions": [sub_key],
                            "mentionAll": False,
                            "channelMentions": [],
                            "hasDone": False,
                            "hasStall": False,
                        })
                        seq += 1
                        if ("coordinator", sub_key) not in edges_map and sub_key in members_map:
                            edges_map[("coordinator", sub_key)] = {"from": "coordinator", "to": sub_key, "count": 1, "lastSeq": seq - 1, "hasDone": False, "hasStall": False}
                    elif tname == "send_message":
                        msg_text = str(args.get("Message") or "")
                        rcpt = cid_to_name.get(str(args.get("Recipient") or ""), str(args.get("Recipient") or "")[:8])
                        posts.append({
                            "seq": seq,
                            "agent": "coordinator",
                            "channel": "main",
                            "kind": "post",
                            "time": s.get("created_at") or "",
                            "text": f"@{rcpt} {msg_text}" if rcpt else msg_text,
                            "mentions": [rcpt] if rcpt in members_map else [],
                            "mentionAll": False,
                            "channelMentions": [],
                            "hasDone": False,
                            "hasStall": False,
                        })
                        seq += 1
                        if rcpt in members_map:
                            ek = ("coordinator", rcpt)
                            if ek in edges_map:
                                edges_map[ek]["count"] += 1
        except Exception:
            pass

    if not posts and members_map:
        for idx, sm in enumerate(members_map.values(), start=1):
            posts.append({
                "seq": idx,
                "agent": "coordinator",
                "channel": "main",
                "kind": "brief",
                "time": "",
                "text": f"@{sm['name']} {sm['lastActivity']}",
                "mentions": [sm["name"]],
                "mentionAll": False,
                "channelMentions": [],
                "hasDone": False,
                "hasStall": False,
            })
        seq = len(posts) + 1

    coord_entry = {
        "name": "coordinator",
        "conversationId": cand["id"],
        "role": "coordinator",
        "isCoordinator": True,
        "isSystem": False,
        "model": "",
        "workspaceMode": "inherit",
        "state": "waiting" if coord_info["lastStatus"] == "DONE" and not coord_info["hasTools"] else "working",
        "wakeMode": "",
        "unreadCount": 0,
        "stepCount": coord_info["stepCount"],
        "lastActivity": coord_info["lastActivity"],
    }
    members_out = [coord_entry] + list(members_map.values())
    cand["memberCount"] = len(members_out)
    cand["title"] = title
    counts = {
        "active": sum(1 for m in members_out if m["state"] == "working"),
        "waiting": sum(1 for m in members_out if m["state"] == "waiting"),
        "blocked": 0,
        "killed": 0,
        "alerts": 0,
        "workers": len(members_map),
    }
    return {
        "id": cand["id"],
        "kind": "subagent_group",
        "title": title,
        "appLabel": cand["appLabel"],
        "inWorkspace": cand["inWorkspace"],
        "headSeq": max(0, seq - 1),
        "counts": counts,
        "channels": ["main"],
        "members": members_out,
        "posts": posts[-150:],
        "totalPosts": len(posts),
        "edges": list(edges_map.values()),
        "attention": [],
        "overview": {"goalTitle": title, "goalLine": f"{len(members_map)} subagents orchestrated via invoke_subagent", "headline": "", "phase": None, "threads": [], "reel": []},
    }

def build_workflow_detail(cand):
    brain_dir = pathlib.Path(cand["_brainDir"])
    cd = pathlib.Path(cand["_convDir"])
    tl = pathlib.Path(cand["_taskLog"])
    coord_info = inspect_transcript(cd)
    title = cand["title"]

    phases = []
    agents_ordered = {}
    posts = []
    edges_map = {}
    attention = []
    seq = 1
    current_phase = ""

    try:
        lines = tl.read_text(encoding="utf-8", errors="replace").splitlines()
    except Exception:
        lines = []

    for line in lines:
        pm = WF_PHASE_RE.match(line)
        if pm:
            current_phase = pm.group(1).strip()
            phases.append({"name": current_phase, "agents": []})
            posts.append({
                "seq": seq,
                "agent": "coordinator",
                "channel": "main",
                "kind": "brief",
                "time": "",
                "text": f"[phase] {current_phase}",
                "mentions": [],
                "mentionAll": True,
                "channelMentions": [],
                "hasDone": False,
                "hasStall": False,
            })
            seq += 1
            continue

        am = WF_AGENT_RE.match(line)
        if not am:
            continue
        atype = am.group(1).strip()
        role_label = am.group(2).strip()
        raw_st = am.group(3).lower()
        cid = am.group(4).strip()
        snippet = (am.group(5) or "").strip()

        tinfo = inspect_transcript(brain_dir / cid)
        base_slug = re.sub(r"[^a-z0-9-]+", "-", role_label.lower()).strip("-")[:26] or cid[:8]
        existing = next((k for k, v in agents_ordered.items() if v["conversationId"] == cid), None)
        if existing:
            slug = existing
        else:
            slug = base_slug
            suffix = 2
            while slug in agents_ordered:
                slug = f"{base_slug}-{suffix}"
                suffix += 1

        if raw_st == "running":
            m_state = "quota" if tinfo["isQuota"] else "working"
        elif raw_st == "done":
            m_state = "waiting"
        elif raw_st in ("failed", "error"):
            m_state = "error"
        elif raw_st == "cancelled":
            m_state = "killed"
        else:
            m_state = "waiting"

        activity = tinfo["lastActivity"] or clean_one_line(snippet, 92) or role_label
        agents_ordered[slug] = {
            "name": slug,
            "conversationId": cid,
            "role": atype,
            "isCoordinator": False,
            "isSystem": False,
            "model": "workflow",
            "workspaceMode": "inherit",
            "state": m_state,
            "wakeMode": current_phase,
            "unreadCount": 0,
            "stepCount": tinfo["stepCount"],
            "lastActivity": activity,
        }
        if phases and slug not in phases[-1]["agents"]:
            phases[-1]["agents"].append(slug)

        if m_state in ("quota", "error"):
            attention.append({
                "id": f"wf-{slug}",
                "kind": m_state,
                "severity": "high",
                "title": f"{slug} ({m_state})",
                "why": activity,
                "member": slug,
            })

        status_tag = "[DONE]" if raw_st == "done" else ("[ERROR]" if raw_st in ("failed", "error") else "[RUNNING]")
        posts.append({
            "seq": seq,
            "agent": slug if raw_st in ("done", "failed", "error") else "coordinator",
            "channel": "main",
            "kind": "post" if raw_st in ("done", "failed", "error") else "brief",
            "time": "",
            "text": f"{status_tag} @{slug}: {clean_one_line(snippet or activity, 260)}" if raw_st == "running" else f"@coordinator {status_tag} {clean_one_line(snippet or activity, 260)}",
            "mentions": [slug] if raw_st == "running" else ["coordinator"],
            "mentionAll": False,
            "channelMentions": [],
            "hasDone": raw_st == "done",
            "hasStall": raw_st in ("failed", "error"),
        })
        seq += 1

        ek = ("coordinator", slug)
        edges_map[ek] = {
            "from": "coordinator",
            "to": slug,
            "count": (edges_map[ek]["count"] + 1) if ek in edges_map else 1,
            "lastSeq": seq - 1,
            "hasDone": raw_st == "done",
            "hasStall": raw_st in ("failed", "error"),
        }
        if raw_st == "done":
            rek = (slug, "coordinator")
            edges_map[rek] = {"from": slug, "to": "coordinator", "count": 1, "lastSeq": seq - 1, "hasDone": True, "hasStall": False}

    any_worker_running = any(m["state"] == "working" for m in agents_ordered.values())
    coord_state = "working" if (any_worker_running or coord_info["hasRunningStep"] or (coord_info["mtime"] > 0 and now - coord_info["mtime"] < 15 and coord_info["lastStatus"] != "DONE")) else "waiting"
    coord_entry = {
        "name": "coordinator",
        "conversationId": cand["id"],
        "role": "coordinator",
        "isCoordinator": True,
        "isSystem": False,
        "model": "",
        "workspaceMode": "inherit",
        "state": coord_state,
        "wakeMode": current_phase,
        "unreadCount": 0,
        "stepCount": coord_info["stepCount"],
        "lastActivity": current_phase or coord_info["lastActivity"],
    }
    members_out = [coord_entry] + list(agents_ordered.values())
    cand["memberCount"] = len(members_out)
    counts = {
        "active": sum(1 for m in members_out if m["state"] == "working"),
        "waiting": sum(1 for m in members_out if m["state"] == "waiting"),
        "blocked": sum(1 for m in members_out if m["state"] in ("quota", "error", "stuck")),
        "killed": sum(1 for m in members_out if m["state"] == "killed"),
        "alerts": len(attention),
        "workers": len(agents_ordered),
    }
    threads = []
    for i, ph in enumerate(phases, start=1):
        running_cnt = sum(1 for a in ph["agents"] if agents_ordered.get(a, {}).get("state") == "working")
        done_cnt = sum(1 for a in ph["agents"] if agents_ordered.get(a, {}).get("state") == "waiting")
        threads.append({
            "id": f"wf-phase-{i}",
            "title": ph["name"],
            "goal": f"{len(ph['agents'])} agent(s)",
            "now": f"{done_cnt} done · {running_cnt} running" if ph["agents"] else "Active phase",
            "owners": ph["agents"],
        })
    phase_obj = {"label": current_phase, "index": len(phases), "total": len(phases)} if current_phase else None
    return {
        "id": cand["id"],
        "kind": "workflow_swarm",
        "title": title,
        "appLabel": cand["appLabel"],
        "inWorkspace": cand["inWorkspace"],
        "headSeq": max(0, seq - 1),
        "counts": counts,
        "channels": ["main"],
        "members": members_out,
        "posts": posts[-150:],
        "totalPosts": len(posts),
        "edges": list(edges_map.values()),
        "attention": attention,
        "overview": {
            "goalTitle": title,
            "goalLine": f"run_workflow · {len(agents_ordered)} parallel agent(s) across {max(1, len(phases))} phase(s)",
            "headline": "",
            "phase": phase_obj,
            "threads": threads,
            "reel": [],
        },
    }

detail = None
if selected:
    if selected["kind"] == "native_swarm":
        detail = build_native_detail(selected)
    elif selected["kind"] == "workflow_swarm":
        detail = build_workflow_detail(selected)
    else:
        detail = build_subagent_detail(selected)

peek_steps = []
if peek_conv:
    for app_dir in app_dirs:
        p = app_dir / "brain" / peek_conv / ".system_generated" / "logs" / "transcript.jsonl"
        if p.is_file():
            try:
                st = p.stat()
                with p.open("r", encoding="utf-8", errors="replace") as f:
                    if st.st_size > 49152:
                        f.seek(st.st_size - 49152)
                        f.readline()
                    raw = f.read()
                parsed = []
                for l in raw.splitlines():
                    l = l.strip()
                    if not l:
                        continue
                    try:
                        parsed.append(json.loads(l))
                    except Exception:
                        pass
                for s in parsed[-10:]:
                    tools = [str(tc.get("name") or "") for tc in (s.get("tool_calls") or []) if tc.get("name")]
                    peek_steps.append({
                        "stepIndex": s.get("step_index"),
                        "type": s.get("type") or "",
                        "status": s.get("status") or "",
                        "tools": tools,
                        "summary": clean_one_line(s.get("content") or "", 140),
                        "createdAt": s.get("created_at") or "",
                    })
                peek_steps.reverse()
            except Exception:
                pass
            break

public_list = [{k: v for k, v in c.items() if not k.startswith("_")} for c in candidates]
print(json.dumps({"swarms": public_list, "active": detail, "peekConv": peek_conv, "peekSteps": peek_steps}, ensure_ascii=False))
`;

function hex6(c, fallback = "#888888") {
  if (!c || typeof c !== "string") return fallback;
  if (c.startsWith("#") && c.length === 9) return c.slice(0, 7);
  return c;
}

function xmlEsc(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function shortTime(iso) {
  if (!iso || typeof iso !== "string") return "";
  const m = iso.match(/T(\d{2}:\d{2}:\d{2})/);
  return m ? m[1] : iso.slice(0, 16);
}

const HIVE_PALETTE = [
  "#61afef",
  "#98c379",
  "#c678dd",
  "#e5c07b",
  "#56b6c2",
  "#e06c75",
  "#d19a66",
  "#7aa2f7",
];

function memberColor(name, isCoord, t) {
  if (isCoord) return t.accent;
  const h = [...String(name || "w")].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
  return HIVE_PALETTE[h % HIVE_PALETTE.length];
}

function stateMeta(st, t) {
  switch (st) {
    case "working":
      return { label: "Active", color: t.working };
    case "waiting":
      return { label: "Waiting", color: t.muted };
    case "quota":
      return { label: "Quota 429", color: t.blocked };
    case "error":
      return { label: "Error", color: t.blocked };
    case "stuck":
      return { label: "Stuck", color: t.ansi3 ?? t.blocked };
    case "killed":
      return { label: "Retired", color: t.dim };
    default:
      return { label: st || "Idle", color: t.dim };
  }
}

export function isAntigravityAgent(a) {
  const app = (a?.app || a?.program?.key || a?.program?.name || "").toLowerCase();
  return app === "antigravity" || app === "agy" || app.includes("antigravity");
}

function findActiveAgyAgent(loc) {
  const all = agents();
  const agys = all.filter(isAntigravityAgent);
  const inSpace = agys.filter((a) => !loc?.space || a.space === loc.space);
  return inSpace.find((a) => a.focused) ?? inSpace[0] ?? agys.find((a) => a.focused) ?? agys[0] ?? null;
}

export function createSwarmState(docState) {
  const state = {
    docState,
    swarms: [],
    pinnedId: "", // "" = Auto-Follow top live/workspace swarm
    active: null,
    tab: "overview", // "overview" | "topology" | "board" | "members"
    pickerOpen: false,
    loading: false,
    inflight: false,
    pendingForce: false,
    error: "",
    channelFilter: "", // "" = all
    memberFilter: "", // "" = all
    searchQuery: "",
    searchFocused: false,
    sendFocused: false,
    sendStatus: "",
    selectedNode: "",
    peekConvId: "",
    peekMemberName: "",
    peekSteps: [],
    showSystem: false,
    showKilled: false,
    expandedBriefs: new Set(),
    lastRefreshAt: 0,
    lastCwd: null,
    lastSpaceId: "",
    lastLoc: null,
    lastTopoSvg: null,
    topoWidth: 0,
    searchInput: InputState.new({ placeholder: "Filter posts, @mentions, [done]…" }),
    sendInput: InputState.new({ placeholder: "Message active Antigravity agent… (↵)" }),
  };

  state.searchInput.on("focus", (_e, cx) => {
    state.searchFocused = true;
    cx.notify();
  });
  state.searchInput.on("blur", (_e, cx) => {
    state.searchFocused = false;
    cx.notify();
  });
  state.searchInput.on("change", (_e, cx) => {
    state.searchQuery = state.searchInput.value();
    cx.notify();
  });
  state.sendInput.on("focus", (_e, cx) => {
    state.sendFocused = true;
    cx.notify();
  });
  state.sendInput.on("blur", (_e, cx) => {
    state.sendFocused = false;
    cx.notify();
  });
  state.sendInput.on("submit", (_e, cx) => {
    sendTerminalPrompt(state, state.lastLoc || {}, cx);
  });
  return state;
}

export function refreshSwarmData(state, loc, cx, opts = {}) {
  if (home() === "/fixture") return;
  if (state.inflight) {
    if (opts.force) state.pendingForce = true;
    return;
  }
  state.inflight = true;
  state.pendingForce = false;
  if (!state.active) state.loading = true;
  state.lastCwd = loc?.cwd ?? "";
  state.lastSpaceId = loc?.space ?? "";

  cx.spawn(async (cx) => {
    try {
      const r = await exec(
        "python3",
        ["-c", SWARM_PY_SCRIPT, loc?.cwd || "", state.pinnedId || "", state.peekConvId || ""],
        { on: loc?.on ?? null, timeout: 8000 },
      );
      if (r.code === 0 && r.stdout) {
        const parsed = JSON.parse(r.stdout);
        state.swarms = Array.isArray(parsed.swarms) ? parsed.swarms : [];
        state.active = parsed.active ?? null;
        if (state.pinnedId && state.swarms.length && !state.swarms.some((s) => s.id === state.pinnedId)) {
          state.pinnedId = "";
        }
        if (parsed.peekConv && parsed.peekConv === state.peekConvId) {
          state.peekSteps = Array.isArray(parsed.peekSteps) ? parsed.peekSteps : [];
        }
        state.error = "";
        state.lastRefreshAt = Date.now();
      } else if (r.stderr) {
        state.error = r.stderr.trim().split("\n")[0];
      }
    } catch (e) {
      state.error = String(e || "Failed to read swarm files");
    } finally {
      state.inflight = false;
      state.loading = false;
      cx.notify();
      if (state.pendingForce) {
        state.pendingForce = false;
        refreshSwarmData(state, state.lastLoc || loc, cx, { force: true });
      }
    }
  });
}

function sendTerminalKeys(state, loc, keysText, label, cx) {
  const target = findActiveAgyAgent(loc);
  if (!target) {
    state.sendStatus = "No running Antigravity agent found";
    cx.notify();
    return;
  }
  state.sendStatus = `Sent ${label} → ${target.address}`;
  cx.spawn(async (cx) => {
    try {
      await hc(["keys", target.address, keysText]);
    } catch (e) {
      state.sendStatus = `Failed: ${e}`;
    }
    cx.notify();
  });
  cx.notify();
}

function sendTerminalPrompt(state, loc, cx) {
  const text = state.sendInput.value().trim();
  if (!text) return;
  const target = findActiveAgyAgent(loc);
  if (!target) {
    state.sendStatus = "No running Antigravity agent found";
    cx.notify();
    return;
  }
  state.sendInput.set_value("");
  state.sendStatus = `Dispatched to ${target.title || target.address}`;
  cx.spawn(async (cx) => {
    try {
      await hc(["send", target.address, text]);
    } catch (e) {
      state.sendStatus = `Failed: ${e}`;
    }
    cx.notify();
  });
  cx.notify();
}

function renderOverviewTab(t, state, act, loc, cx, idPfx) {
  const members = act.members || [];
  const taskMembers = members.filter((m) => !m.isSystem && m.state !== "killed");
  const ov = act.overview || {};
  const attention = act.attention || [];
  const threads = Array.isArray(ov.threads) ? ov.threads : [];
  const reel = Array.isArray(ov.reel) ? ov.reel : [];

  return div()
    .relative()
    .flex_1()
    .min_h(0)
    .child(
      v_flex()
        .id(`${idPfx}-ov-scroll`)
        .size_full()
        .p(10)
        .gap(10)
        .overflow_y_scroll()
        .child(
          // Goal & Phase Card
          v_flex()
            .p(10)
            .gap(5)
            .rounded(8)
            .bg(t.chrome)
            .border(1)
            .border_color(t.border)
            .child(
              h_flex()
                .justify_between()
                .items_center()
                .gap(8)
                .child(div().flex_1().min_w(0).font_semibold().text_size(13).text_color(t.foreground).child(ov.goalTitle || act.title))
                .when(Boolean(ov.phase?.label), (el) =>
                  el.child(
                    div()
                      .px(6)
                      .py(1)
                      .rounded(4)
                      .bg(t.selected)
                      .text_size(10)
                      .font_semibold()
                      .text_color(t.accent)
                      .child(
                        ov.phase.index && ov.phase.total
                          ? `${ov.phase.label} (${ov.phase.index}/${ov.phase.total})`
                          : ov.phase.label,
                      ),
                  ),
                ),
            )
            .when(Boolean(ov.goalLine || ov.headline), (el) =>
              el.child(div().text_size(11.5).text_color(t.muted).child(ov.headline || ov.goalLine)),
            )
            .child(
              h_flex()
                .gap(8)
                .flex_wrap()
                .pt(2)
                .child(div().text_size(10.5).text_color(t.working).child(`● ${act.counts?.active ?? 0} Active`))
                .child(div().text_size(10.5).text_color(t.muted).child(`○ ${act.counts?.waiting ?? 0} Waiting`))
                .when((act.counts?.blocked ?? 0) > 0, (el) =>
                  el.child(div().text_size(10.5).font_semibold().text_color(t.blocked).child(`⚠ ${act.counts.blocked} Stuck/Quota`)),
                )
                .child(div().text_size(10.5).text_color(t.dim).child(`${act.totalPosts ?? 0} board posts · ${(act.channels || ["main"]).length} channel(s)`)),
            ),
        )
        .when(attention.length > 0, (el) =>
          el.child(
            // System & Narrator Attention Strip
            v_flex()
              .p(9)
              .gap(6)
              .rounded(8)
              .bg(t.chrome)
              .border(1)
              .border_color(t.blocked)
              .child(div().text_size(11).font_semibold().text_color(t.blocked).child(`Attention (${attention.length})`))
              .children(
                attention.slice(0, 5).map((att, idx) =>
                  h_flex()
                    .id(`${idPfx}-att-${idx}`)
                    .px(7)
                    .py(5)
                    .gap(6)
                    .rounded(5)
                    .bg(t.background)
                    .items_center()
                    .cursor_pointer()
                    .hover((s) => s.bg(t.hover))
                    .on_click((_e, cx) => {
                      if (att.member) {
                        state.memberFilter = att.member;
                        state.tab = "board";
                        cx.notify();
                      }
                    })
                    .child(
                      div()
                        .px(5)
                        .py(1)
                        .rounded(4)
                        .bg(t.raised)
                        .text_size(9.5)
                        .font_semibold()
                        .text_color(t.blocked)
                        .child(String(att.kind || "alert").toUpperCase()),
                    )
                    .child(
                      v_flex()
                        .flex_1()
                        .min_w(0)
                        .gap(1)
                        .child(div().text_size(11.5).font_medium().text_color(t.foreground).truncate().child(att.title || "Attention"))
                        .when(Boolean(att.why), (sub) =>
                          sub.child(div().text_size(10.5).text_color(t.muted).truncate().child(att.why)),
                        ),
                    ),
                ),
              ),
          ),
        )
        .child(
          // Live Hex-Hive Roster Strip
          v_flex()
            .p(9)
            .gap(7)
            .rounded(8)
            .bg(t.chrome)
            .border(1)
            .border_color(t.border)
            .child(
              h_flex()
                .justify_between()
                .items_center()
                .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Active Swarm Hive (${taskMembers.length})`))
                .child(
                  div()
                    .id(`${idPfx}-ov-to-topo`)
                    .text_size(10.5)
                    .text_color(t.accent)
                    .cursor_pointer()
                    .on_click((_e, cx) => {
                      state.tab = "topology";
                      cx.notify();
                    })
                    .child("Open Topology Graph →"),
                ),
            )
            .child(
              h_flex()
                .gap(6)
                .flex_wrap()
                .children(
                  taskMembers.map((m) => {
                    const col = memberColor(m.name, m.isCoordinator, t);
                    const sm = stateMeta(m.state, t);
                    return v_flex()
                      .id(`${idPfx}-hive-${m.name}`)
                      .w(162)
                      .p(7)
                      .gap(3)
                      .rounded(7)
                      .bg(t.background)
                      .border(1)
                      .border_color(m.isCoordinator ? t.accent : t.border)
                      .hover((s) => s.bg(t.hover))
                      .cursor_pointer()
                      .tooltip(`${m.name} (${m.role})\nModel: ${m.model || "default"}\nSteps: ${m.stepCount}\nClick to filter Board & inspect`)
                      .on_click((_e, cx) => {
                        state.selectedNode = m.name;
                        state.peekConvId = m.conversationId || "";
                        state.peekMemberName = m.name;
                        state.tab = "members";
                        refreshSwarmData(state, loc, cx, { force: true });
                      })
                      .child(
                        h_flex()
                          .gap(5)
                          .items_center()
                          .child(
                            m.state === "working"
                              ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
                              : div().size(7).rounded_full().flex_none().bg(sm.color),
                          )
                          .child(
                            div()
                              .flex_1()
                              .min_w(0)
                              .truncate()
                              .text_size(11.5)
                              .font_semibold()
                              .text_color(m.isCoordinator ? t.accent : col)
                              .child(m.isCoordinator ? `👑 ${m.name}` : m.name),
                          )
                          .when(m.unreadCount > 0, (sub) =>
                            sub.child(
                              div()
                                .px(4)
                                .rounded(4)
                                .bg(t.selected)
                                .text_size(9.5)
                                .text_color(t.accent)
                                .child(`${m.unreadCount}`),
                            ),
                          ),
                      )
                      .child(
                        h_flex()
                          .justify_between()
                          .items_center()
                          .child(div().text_size(9.8).text_color(sm.color).child(sm.label))
                          .child(div().text_size(9.8).text_color(t.dim).child(`${m.stepCount} steps`)),
                      )
                      .when(Boolean(m.lastActivity), (sub) =>
                        sub.child(div().text_size(10).text_color(t.dim).truncate().child(m.lastActivity)),
                      );
                  }),
                ),
            ),
        )
        .when(threads.length > 0, (el) =>
          el.child(
            v_flex()
              .p(9)
              .gap(6)
              .rounded(8)
              .bg(t.chrome)
              .border(1)
              .border_color(t.border)
              .child(div().text_size(11).font_semibold().text_color(t.muted).child("Workstreams & Threads"))
              .children(
                threads.map((th, idx) =>
                  v_flex()
                    .id(`${idPfx}-th-${idx}`)
                    .p(7)
                    .gap(3)
                    .rounded(6)
                    .bg(t.background)
                    .border(1)
                    .border_color(t.border)
                    .child(div().text_size(11.5).font_semibold().text_color(t.foreground).child(th.title || th.id))
                    .when(Boolean(th.now || th.goal), (sub) =>
                      sub.child(div().text_size(10.5).text_color(t.muted).child(th.now || th.goal)),
                    ),
                ),
              ),
          ),
        )
        .when(reel.length > 0, (el) =>
          el.child(
            v_flex()
              .p(9)
              .gap(6)
              .rounded(8)
              .bg(t.chrome)
              .border(1)
              .border_color(t.border)
              .child(div().text_size(11).font_semibold().text_color(t.muted).child(`Progress Reel (${reel.length})`))
              .children(
                reel.slice(-6).map((frame, idx) => {
                  const asset = ensureImageAsset(state.docState, frame.path, loc?.on ?? null, cx);
                  return v_flex()
                    .id(`${idPfx}-reel-${idx}`)
                    .p(6)
                    .gap(5)
                    .rounded(6)
                    .bg(t.background)
                    .when(Boolean(asset), (sub) =>
                      sub.child(
                        div()
                          .id(`${idPfx}-reel-open-${idx}`)
                          .cursor_pointer()
                          .on_click(() =>
                            openOverlay({
                              mod: "files",
                              kind: "dialog",
                              width: 920,
                              height: 700,
                              props: { modalPreview: true, previewFile: frame.path, previewRoot: "", previewOn: loc?.on ?? null },
                            }),
                          )
                          .child(image(asset).max_w_full().rounded(5)),
                      ),
                    )
                    .child(
                      div()
                        .text_size(10.5)
                        .text_color(t.muted)
                        .child(`#${frame.seq ?? "?"} ${frame.caption || frame.path}`),
                    );
                }),
              ),
          ),
        ),
    )
    .child(Scrollbar.vertical(`${idPfx}-ov-scroll`).absolute().inset_0());
}

function renderTopologyTab(t, state, act, loc, cx, idPfx, isModal) {
  const members = (act.members || []).filter((m) => !m.isSystem && m.state !== "killed");
  const edges = act.edges || [];

  if (members.length === 0) {
    return div().flex_1().p(16).text_size(12).text_color(t.dim).child("No active swarm nodes to graph.");
  }

  const coord = members.find((m) => m.isCoordinator) ?? members[0];
  const others = members.filter((m) => m.name !== coord.name);

  // Split secondary verifiers/synthesizers onto bottom tier when workers mention them
  const workerSet = new Set(others.map((m) => m.name));
  const peerInbound = new Map();
  for (const e of edges) {
    if (e.from !== coord.name && workerSet.has(e.to)) {
      peerInbound.set(e.to, (peerInbound.get(e.to) || 0) + e.count);
    }
  }
  const tier1 = [];
  const tier2 = [];
  for (const m of others) {
    if (/verif|synth|audit-synth|review|critic/i.test(m.name) || (peerInbound.get(m.name) || 0) > 0) {
      tier2.push(m);
    } else {
      tier1.push(m);
    }
  }

  const availW = state.topoWidth > 120 ? state.topoWidth : isModal ? 960 : 340;
  const cols = availW >= 780 ? 4 : availW >= 520 ? 3 : 2;
  const nodeW = availW >= 780 ? 176 : availW >= 520 ? 156 : 144;
  const nodeH = 58;
  const colGap = 20;
  const rowGap = 46;
  const padX = 20;
  const padY = 18;

  const chunkRows = (arr) => {
    const out = [];
    for (let i = 0; i < arr.length; i += cols) out.push(arr.slice(i, i + cols));
    return out;
  };
  const tiers = [[coord], ...chunkRows(tier1), ...chunkRows(tier2)].filter((r) => r.length > 0);
  const maxRowCols = Math.max(1, ...tiers.map((r) => r.length));
  const canvasW = Math.max(availW - 18, padX * 2 + maxRowCols * nodeW + Math.max(0, maxRowCols - 1) * colGap);
  const canvasH = padY * 2 + tiers.length * nodeH + Math.max(0, tiers.length - 1) * rowGap;

  const posMap = new Map();
  tiers.forEach((row, rIdx) => {
    const rowW = row.length * nodeW + Math.max(0, row.length - 1) * colGap;
    const startX = Math.round((canvasW - rowW) / 2);
    const y = padY + rIdx * (nodeH + rowGap);
    row.forEach((m, cIdx) => {
      posMap.set(m.name, { member: m, x: startX + cIdx * (nodeW + colGap), y, w: nodeW, h: nodeH, row: rIdx });
    });
  });

  const strokeAccent = hex6(t.accent, "#61afef");
  const strokeDone = hex6(t.done, "#98c379");
  const strokeWarn = hex6(t.blocked, "#e06c75");
  const strokeDim = hex6(t.dim, "#5c6370");

  const svgParts = [];
  const edgeBadges = [];
  for (const e of edges) {
    const u = posMap.get(e.from);
    const v = posMap.get(e.to);
    if (!u || !v || e.from === e.to) continue;

    const highlighted = !state.selectedNode || state.selectedNode === e.from || state.selectedNode === e.to;
    const baseColor = e.hasStall ? strokeWarn : e.hasDone ? strokeDone : highlighted ? strokeAccent : strokeDim;
    const opacity = highlighted ? "0.92" : "0.24";
    const sw = Math.min(3.2, 1.4 + e.count * 0.35).toFixed(1);

    const sameRow = u.row === v.row;
    let x1, y1, x2, y2, cx1, cy1, cx2, cy2, tipAngleRefX, tipAngleRefY;
    if (sameRow) {
      const right = u.x < v.x;
      x1 = right ? u.x + u.w : u.x;
      y1 = u.y + u.h / 2;
      x2 = right ? v.x : v.x + v.w;
      y2 = v.y + v.h / 2;
      cx1 = (x1 + x2) / 2;
      cy1 = y1 - 24;
      cx2 = (x1 + x2) / 2;
      cy2 = y2 - 24;
      tipAngleRefX = cx2;
      tipAngleRefY = cy2;
    } else {
      const down = u.y < v.y;
      x1 = u.x + u.w / 2;
      y1 = down ? u.y + u.h : u.y;
      x2 = v.x + v.w / 2;
      y2 = down ? v.y : v.y + v.h;
      const dy = Math.max(20, Math.abs(y2 - y1) * 0.45);
      cx1 = x1;
      cy1 = down ? y1 + dy : y1 - dy;
      cx2 = x2;
      cy2 = down ? y2 - dy : y2 + dy;
      tipAngleRefX = cx2;
      tipAngleRefY = cy2;
    }

    svgParts.push(
      `<path d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${cx1.toFixed(1)} ${cy1.toFixed(1)}, ${cx2.toFixed(1)} ${cy2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}" fill="none" stroke="${baseColor}" stroke-opacity="${opacity}" stroke-width="${sw}"/>`,
    );
    const angle = Math.atan2(y2 - tipAngleRefY, x2 - tipAngleRefX);
    const sz = 6.5;
    const p1x = (x2 + sz * Math.cos(angle - Math.PI * 0.82)).toFixed(1);
    const p1y = (y2 + sz * Math.sin(angle - Math.PI * 0.82)).toFixed(1);
    const p2x = (x2 + sz * Math.cos(angle + Math.PI * 0.82)).toFixed(1);
    const p2y = (y2 + sz * Math.sin(angle + Math.PI * 0.82)).toFixed(1);
    svgParts.push(
      `<polygon points="${x2.toFixed(1)},${y2.toFixed(1)} ${p1x},${p1y} ${p2x},${p2y}" fill="${baseColor}" fill-opacity="${opacity}"/>`,
    );

    if (e.count > 1 && highlighted) {
      edgeBadges.push({
        x: Math.round((x1 + x2) / 2 - 12),
        y: Math.round((y1 + y2) / 2 - 9),
        text: `×${e.count}`,
        color: baseColor,
      });
    }
  }

  const svgXml = `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}">${svgParts.join("")}</svg>`;
  const hash = fnv1a(`topo|${t.accent}|${t.done}|${t.blocked}|${canvasW}x${canvasH}|${svgXml}`);
  const svgRel = ensureSvgAsset(state.docState, hash, svgXml, cx);
  const displaySvg =
    svgRel ||
    (state.lastTopoSvg?.id === act.id &&
    state.lastTopoSvg?.w === canvasW &&
    state.lastTopoSvg?.h === canvasH
      ? state.lastTopoSvg.rel
      : null);
  if (svgRel) {
    state.lastTopoSvg = { id: act.id, rel: svgRel, w: canvasW, h: canvasH };
  }
  const selMember = members.find((m) => m.name === state.selectedNode) ?? null;

  return v_flex()
    .flex_1()
    .min_h(0)
    .on_size_change((sz, cx) => {
      if (Math.abs(state.topoWidth - sz.width) > 8) {
        state.topoWidth = sz.width;
        cx.notify();
      }
    })
    .child(
      h_flex()
        .px(10)
        .py(5)
        .gap(8)
        .items_center()
        .justify_between()
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .child(div().text_size(10.5).text_color(t.muted).child(`${members.length} nodes · ${edges.length} @mention edge(s)`))
        .when(Boolean(state.selectedNode), (el) =>
          el.child(
            div()
              .id(`${idPfx}-topo-clear`)
              .text_size(10.5)
              .text_color(t.accent)
              .cursor_pointer()
              .on_click((_e, cx) => {
                state.selectedNode = "";
                cx.notify();
              })
              .child(`Clear highlight (${state.selectedNode})`),
          ),
        ),
    )
    .child(
      div()
        .relative()
        .flex_1()
        .min_h(0)
        .bg(t.background)
        .child(
          v_flex()
            .id(`${idPfx}-topo-scroll`)
            .size_full()
            .overflow_y_scroll()
            .child(
              div()
                .w_full()
                .overflow_x_scrollbar()
                .child(
                  div()
                    .relative()
                    .w(canvasW)
                    .h(canvasH)
                    .when(Boolean(displaySvg), (el) =>
                      el.child(image(displaySvg).w(canvasW).h(canvasH).absolute().left(0).top(0)),
                    )
                    .children(
                      edgeBadges.map((b, i) =>
                        div()
                          .id(`${idPfx}-eb-${i}`)
                          .absolute()
                          .left(b.x)
                          .top(b.y)
                          .px(4)
                          .rounded(4)
                          .bg(t.chrome)
                          .border(1)
                          .border_color(t.border)
                          .text_size(9.5)
                          .font_semibold()
                          .text_color(b.color)
                          .child(b.text),
                      ),
                    )
                    .children(
                      [...posMap.values()].map(({ member: m, x, y, w, h }) => {
                        const selected = state.selectedNode === m.name;
                        const sm = stateMeta(m.state, t);
                        const col = memberColor(m.name, m.isCoordinator, t);
                        return v_flex()
                          .id(`${idPfx}-node-${m.name}`)
                          .absolute()
                          .left(x)
                          .top(y)
                          .w(w)
                          .h(h)
                          .p(7)
                          .gap(3)
                          .rounded(8)
                          .bg(selected ? t.selected : t.chrome)
                          .border(selected ? 2 : 1)
                          .border_color(selected ? t.accent : m.isCoordinator ? t.accent : t.border)
                          .hover((s) => s.bg(t.hover))
                          .cursor_pointer()
                          .tooltip(`${m.name}\nRole: ${m.role} · State: ${sm.label}\nSteps: ${m.stepCount} · Unread: ${m.unreadCount}\n${m.lastActivity || ""}`)
                          .on_click((_e, cx) => {
                            state.selectedNode = selected ? "" : m.name;
                            cx.notify();
                          })
                          .child(
                            h_flex()
                              .gap(5)
                              .items_center()
                              .child(
                                m.state === "working"
                                  ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
                                  : div().size(7).rounded_full().flex_none().bg(sm.color),
                              )
                              .child(
                                div()
                                  .flex_1()
                                  .min_w(0)
                                  .truncate()
                                  .text_size(11)
                                  .font_semibold()
                                  .text_color(m.isCoordinator ? t.accent : col)
                                  .child(m.isCoordinator ? `👑 ${m.name}` : m.name),
                              ),
                          )
                          .child(
                            h_flex()
                              .justify_between()
                              .items_center()
                              .child(div().text_size(9.5).text_color(sm.color).child(sm.label))
                              .child(div().text_size(9.5).text_color(t.dim).child(`${m.stepCount} st · ✉${m.unreadCount}`)),
                          );
                      }),
                    ),
                ),
            ),
        )
        .child(Scrollbar.vertical(`${idPfx}-topo-scroll`).absolute().inset_0()),
    )
    .when(Boolean(selMember), (el) =>
      el.child(
        h_flex()
          .px(10)
          .py(6)
          .gap(8)
          .items_center()
          .justify_between()
          .bg(t.chrome)
          .border_t(1)
          .border_color(t.border)
          .child(
            v_flex()
              .flex_1()
              .min_w(0)
              .gap(1)
              .child(div().text_size(11.5).font_semibold().text_color(t.foreground).truncate().child(`${selMember.name} (${selMember.model || selMember.role})`))
              .when(Boolean(selMember.lastActivity), (sub) =>
                sub.child(div().text_size(10.5).text_color(t.muted).truncate().child(selMember.lastActivity)),
              ),
          )
          .child(
            h_flex()
              .gap(5)
              .child(
                div()
                  .id(`${idPfx}-insp-board`)
                  .px(7)
                  .py(3)
                  .rounded(5)
                  .bg(t.raised)
                  .border(1)
                  .border_color(t.border)
                  .text_size(10.5)
                  .text_color(t.foreground)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    state.memberFilter = selMember.name;
                    state.tab = "board";
                    cx.notify();
                  })
                  .child("Board Posts"),
              )
              .child(
                div()
                  .id(`${idPfx}-insp-steps`)
                  .px(7)
                  .py(3)
                  .rounded(5)
                  .bg(t.accent)
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(t.accent_foreground)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    state.peekConvId = selMember.conversationId || "";
                    state.peekMemberName = selMember.name;
                    state.tab = "members";
                    refreshSwarmData(state, loc, cx, { force: true });
                  })
                  .child("Peek Steps"),
              ),
          ),
      ),
    );
}

function renderBoardTab(t, state, act, loc, cx, idPfx) {
  const channels = act.channels || ["main"];
  const q = (state.searchQuery || "").trim().toLowerCase();
  const filteredPosts = (act.posts || [])
    .filter((p) => !state.channelFilter || p.channel === state.channelFilter)
    .filter((p) => !state.memberFilter || p.agent === state.memberFilter || (p.mentions || []).includes(state.memberFilter))
    .filter((p) => !q || `${p.agent} ${p.channel} ${p.text}`.toLowerCase().includes(q))
    .slice()
    .reverse();

  return v_flex()
    .flex_1()
    .min_h(0)
    .child(
      // Channel pills + Search filter bar
      v_flex()
        .px(8)
        .py(6)
        .gap(5)
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .child(
          h_flex()
            .gap(4)
            .flex_wrap()
            .items_center()
            .child(
              div()
                .id(`${idPfx}-ch-all`)
                .px(6)
                .py(2)
                .rounded(4)
                .bg(!state.channelFilter ? t.selected : t.raised)
                .text_size(10.5)
                .text_color(!state.channelFilter ? t.foreground : t.muted)
                .cursor_pointer()
                .on_click((_e, cx) => {
                  state.channelFilter = "";
                  cx.notify();
                })
                .child("All channels"),
            )
            .children(
              channels.map((ch) => {
                const active = state.channelFilter === ch;
                return div()
                  .id(`${idPfx}-ch-${ch}`)
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .bg(active ? t.selected : t.raised)
                  .text_size(10.5)
                  .text_color(active ? t.accent : t.muted)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    state.channelFilter = active ? "" : ch;
                    cx.notify();
                  })
                  .child(`#${ch}`);
              }),
            )
            .when(Boolean(state.memberFilter), (el) =>
              el.child(
                div()
                  .id(`${idPfx}-clr-mem`)
                  .px(6)
                  .py(2)
                  .rounded(4)
                  .bg(t.selected)
                  .text_size(10.5)
                  .text_color(t.accent)
                  .cursor_pointer()
                  .on_click((_e, cx) => {
                    state.memberFilter = "";
                    cx.notify();
                  })
                  .child(`@${state.memberFilter} ✕`),
              ),
            ),
        )
        .child(
          Input.new(state.searchInput)
            .h(26)
            .px(8)
            .items_center()
            .rounded(5)
            .border(1)
            .border_color(state.searchFocused ? t.accent : t.input)
            .bg(t.background)
            .text_size(11)
            .text_color(t.foreground),
        ),
    )
    .child(
      div()
        .relative()
        .flex_1()
        .min_h(0)
        .bg(t.background)
        .child(
          v_flex()
            .id(`${idPfx}-board-scroll`)
            .size_full()
            .p(8)
            .gap(6)
            .overflow_y_scroll()
            .when(filteredPosts.length === 0, (el) =>
              el.child(div().p(12).text_size(11.5).text_color(t.dim).child("No matching board posts.")),
            )
            .children(
              filteredPosts.map((p) => {
                const col = memberColor(p.agent, p.agent === "coordinator", t);
                const isLong = (p.text || "").length > 320;
                const expanded = state.expandedBriefs.has(p.seq);
                const shownText = isLong && !expanded ? p.text.slice(0, 320) + "…" : p.text;
                return v_flex()
                  .id(`${idPfx}-post-${p.seq}`)
                  .p(8)
                  .gap(4)
                  .rounded(7)
                  .bg(t.chrome)
                  .border(1)
                  .border_color(p.hasStall ? t.blocked : p.hasDone ? t.done : t.border)
                  .child(
                    h_flex()
                      .justify_between()
                      .items_center()
                      .gap(6)
                      .child(
                        h_flex()
                          .gap(5)
                          .items_center()
                          .child(div().text_size(10).text_color(t.dim).child(`#${p.seq}`))
                          .child(div().text_size(11.5).font_semibold().text_color(col).child(p.agent === "coordinator" ? "👑 coordinator" : `@${p.agent}`))
                          .when(p.channel !== "main", (sub) =>
                            sub.child(div().px(4).rounded(3).bg(t.raised).text_size(9.5).text_color(t.muted).child(`#${p.channel}`)),
                          )
                          .when(p.kind === "brief", (sub) =>
                            sub.child(div().px(4).rounded(3).bg(t.raised).text_size(9.5).text_color(t.dim).child("BRIEF")),
                          )
                          .when(p.hasDone, (sub) =>
                            sub.child(div().px(4).rounded(3).bg(t.raised).text_size(9.5).font_semibold().text_color(t.done).child("DONE")),
                          )
                          .when(p.hasStall, (sub) =>
                            sub.child(div().px(4).rounded(3).bg(t.raised).text_size(9.5).font_semibold().text_color(t.blocked).child("STALL")),
                          ),
                      )
                      .child(div().text_size(10).text_color(t.dim).child(shortTime(p.time))),
                  )
                  .child(div().text_size(11.5).text_color(t.foreground).child(shownText))
                  .when(isLong, (el) =>
                    el.child(
                      div()
                        .id(`${idPfx}-exp-${p.seq}`)
                        .text_size(10)
                        .text_color(t.accent)
                        .cursor_pointer()
                        .on_click((_e, cx) => {
                          if (expanded) state.expandedBriefs.delete(p.seq);
                          else state.expandedBriefs.add(p.seq);
                          cx.notify();
                        })
                        .child(expanded ? "Collapse ▲" : "Show full post ▾"),
                    ),
                  );
              }),
            ),
        )
        .child(Scrollbar.vertical(`${idPfx}-board-scroll`).absolute().inset_0()),
    )
    .child(
      // Live terminal send bar
      h_flex()
        .px(8)
        .py(6)
        .gap(6)
        .items_center()
        .bg(t.chrome)
        .border_t(1)
        .border_color(t.border)
        .child(
          div()
            .flex_1()
            .min_w(0)
            .child(
              Input.new(state.sendInput)
                .h(26)
                .px(8)
                .items_center()
                .rounded(5)
                .border(1)
                .border_color(state.sendFocused ? t.accent : t.input)
                .bg(t.background)
                .text_size(11)
                .text_color(t.foreground),
            ),
        )
        .child(
          div()
            .id(`${idPfx}-send-btn`)
            .px(8)
            .py(4)
            .rounded(5)
            .bg(t.accent)
            .text_size(11)
            .font_semibold()
            .text_color(t.accent_foreground)
            .cursor_pointer()
            .on_click((_e, cx) => sendTerminalPrompt(state, loc, cx))
            .child("Send"),
        ),
    );
}

function renderMembersTab(t, state, act, loc, cx, idPfx) {
  const members = (act.members || []).filter((m) => {
    if (!state.showSystem && m.isSystem) return false;
    if (!state.showKilled && m.state === "killed") return false;
    return true;
  });

  return v_flex()
    .flex_1()
    .min_h(0)
    .child(
      h_flex()
        .px(8)
        .py(6)
        .gap(6)
        .items_center()
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .child(
          div()
            .id(`${idPfx}-tog-sys`)
            .px(7)
            .py(2)
            .rounded(4)
            .bg(state.showSystem ? t.selected : t.raised)
            .text_size(10.5)
            .text_color(state.showSystem ? t.foreground : t.muted)
            .cursor_pointer()
            .on_click((_e, cx) => {
              state.showSystem = !state.showSystem;
              cx.notify();
            })
            .child("System (monitor/narrator)"),
        )
        .child(
          div()
            .id(`${idPfx}-tog-kill`)
            .px(7)
            .py(2)
            .rounded(4)
            .bg(state.showKilled ? t.selected : t.raised)
            .text_size(10.5)
            .text_color(state.showKilled ? t.foreground : t.muted)
            .cursor_pointer()
            .on_click((_e, cx) => {
              state.showKilled = !state.showKilled;
              cx.notify();
            })
            .child("Retired"),
        ),
    )
    .child(
      div()
        .relative()
        .flex_1()
        .min_h(0)
        .bg(t.background)
        .child(
          v_flex()
            .id(`${idPfx}-mem-scroll`)
            .size_full()
            .p(8)
            .gap(6)
            .overflow_y_scroll()
            .children(
              members.map((m) => {
                const sm = stateMeta(m.state, t);
                const col = memberColor(m.name, m.isCoordinator, t);
                const isPeeking = Boolean(m.conversationId && state.peekConvId === m.conversationId);
                return v_flex()
                  .id(`${idPfx}-mem-${m.name}`)
                  .p(8)
                  .gap(5)
                  .rounded(7)
                  .bg(t.chrome)
                  .border(1)
                  .border_color(isPeeking ? t.accent : t.border)
                  .child(
                    h_flex()
                      .justify_between()
                      .items_center()
                      .gap(6)
                      .child(
                        h_flex()
                          .gap(6)
                          .items_center()
                          .min_w(0)
                          .flex_1()
                          .child(
                            m.state === "working"
                              ? svg("mods/workspace-chrome/spinner.svg").size(11).flex_none().text_color(t.working).spin(900)
                              : div().size(7).rounded_full().flex_none().bg(sm.color),
                          )
                          .child(div().text_size(12).font_semibold().text_color(m.isCoordinator ? t.accent : col).truncate().child(m.isCoordinator ? `👑 ${m.name}` : m.name))
                          .child(div().px(5).rounded(4).bg(t.raised).text_size(9.5).text_color(sm.color).child(sm.label)),
                      )
                      .child(
                        h_flex()
                          .gap(4)
                          .child(
                            div()
                              .id(`${idPfx}-mboard-${m.name}`)
                              .px(6)
                              .py(2)
                              .rounded(4)
                              .bg(t.raised)
                              .text_size(10)
                              .text_color(t.muted)
                              .hover((s) => s.bg(t.hover).text_color(t.foreground))
                              .cursor_pointer()
                              .on_click((_e, cx) => {
                                state.memberFilter = m.name;
                                state.tab = "board";
                                cx.notify();
                              })
                              .child("Board"),
                          )
                          .when(Boolean(m.conversationId), (el) =>
                            el.child(
                              div()
                                .id(`${idPfx}-mpeek-${m.name}`)
                                .px(6)
                                .py(2)
                                .rounded(4)
                                .bg(isPeeking ? t.selected : t.raised)
                                .text_size(10)
                                .text_color(isPeeking ? t.accent : t.foreground)
                                .cursor_pointer()
                                .on_click((_e, cx) => {
                                  if (isPeeking) {
                                    state.peekConvId = "";
                                    state.peekMemberName = "";
                                    state.peekSteps = [];
                                    cx.notify();
                                  } else {
                                    state.peekConvId = m.conversationId;
                                    state.peekMemberName = m.name;
                                    refreshSwarmData(state, loc, cx, { force: true });
                                  }
                                })
                                .child(isPeeking ? "Hide Steps ▲" : "Peek Steps ▾"),
                            ),
                          ),
                      ),
                  )
                  .child(
                    h_flex()
                      .gap(10)
                      .flex_wrap()
                      .text_size(10)
                      .text_color(t.dim)
                      .child(`Role: ${m.role}`)
                      .when(Boolean(m.model), (el) => el.child(`Model: ${m.model}`))
                      .child(`Workspace: ${m.workspaceMode}`)
                      .child(`Steps: ${m.stepCount}`)
                      .when(m.unreadCount > 0, (el) => el.child(div().text_color(t.accent).child(`Unread: ${m.unreadCount}`))),
                  )
                  .when(Boolean(m.lastActivity), (el) =>
                    el.child(div().text_size(10.8).text_color(t.muted).child(m.lastActivity)),
                  )
                  .when(isPeeking, (el) =>
                    el.child(
                      v_flex()
                        .mt(3)
                        .p(7)
                        .gap(4)
                        .rounded(5)
                        .bg(t.background)
                        .border(1)
                        .border_color(t.border)
                        .when(state.peekSteps.length === 0, (sub) =>
                          sub.child(div().text_size(10.5).text_color(t.dim).child("Loading transcript steps…")),
                        )
                        .children(
                          state.peekSteps.map((st, idx) =>
                            v_flex()
                              .id(`${idPfx}-step-${m.name}-${idx}`)
                              .pb(3)
                              .border_b(idx + 1 < state.peekSteps.length ? 1 : 0)
                              .border_color(t.border)
                              .child(
                                h_flex()
                                  .justify_between()
                                  .text_size(9.8)
                                  .child(
                                    div()
                                      .font_semibold()
                                      .text_color(st.status === "ERROR" ? t.blocked : t.accent)
                                      .child(`#${st.stepIndex ?? "?"} ${st.type}${st.tools?.length ? ` · ${st.tools.join(", ")}` : ""}`),
                                  )
                                  .child(div().text_color(t.dim).child(shortTime(st.createdAt))),
                              )
                              .when(Boolean(st.summary), (sub) =>
                                sub.child(div().text_size(10.5).text_color(t.foreground).child(st.summary)),
                              ),
                          ),
                        ),
                    ),
                  );
              }),
            ),
        )
        .child(Scrollbar.vertical(`${idPfx}-mem-scroll`).absolute().inset_0()),
    );
}

export function renderSwarmStudio(t, state, loc, cx, opts = {}) {
  const isModal = Boolean(opts.isModal);
  const idPfx = isModal ? "swm" : "swp";
  state.lastLoc = loc;
  if (home() !== "/fixture" && loc?.space && state.lastSpaceId && loc.space !== state.lastSpaceId) {
    refreshSwarmData(state, loc, cx);
  }
  const act = state.active;
  const activeAgy = findActiveAgyAgent(loc);
  const liveStamp = state.lastRefreshAt ? new Date(state.lastRefreshAt).toTimeString().slice(0, 8) : "";
  const badgeMeta = (kind) =>
    kind === "native_swarm"
      ? { label: "SWARM", color: t.accent }
      : kind === "workflow_swarm"
        ? { label: "WORKFLOW", color: t.done }
        : { label: "SUBAGENTS", color: t.ansi5 };

  return v_flex()
    .id(`${idPfx}-root`)
    .flex_1()
    .min_h(0)
    .bg(t.background)
    .when(isModal, (el) => el.size_full().border(1).border_color(t.border).rounded(10).overflow_hidden())
    .child(
      // Swarm Selector + Quick Control Toolbar
      h_flex()
        .px(10)
        .py(6)
        .gap(6)
        .items_center()
        .justify_between()
        .bg(t.chrome)
        .border_b(1)
        .border_color(t.border)
        .child(
          h_flex()
            .id(`${idPfx}-pick-btn`)
            .flex_1()
            .min_w(0)
            .px(7)
            .py(3)
            .gap(6)
            .items_center()
            .rounded(6)
            .bg(t.raised)
            .border(1)
            .border_color(state.pickerOpen ? t.accent : t.border)
            .hover((s) => s.bg(t.hover))
            .cursor_pointer()
            .tooltip("Switch between detected Antigravity swarms and subagent runs")
            .on_click((_e, cx) => {
              state.pickerOpen = !state.pickerOpen;
              cx.notify();
            })
            .child(svg("mods/brain/swarm.svg").size(13).flex_none().text_color(t.accent))
            .child(
              div()
                .flex_1()
                .min_w(0)
                .truncate()
                .text_size(11.5)
                .font_semibold()
                .text_color(t.foreground)
                .child(act ? act.title : state.loading ? "Scanning Antigravity swarms…" : "No swarm selected"),
            )
            .when(Boolean(act?.inWorkspace), (el) =>
              el.child(div().px(4).rounded(3).bg(t.selected).text_size(9.5).text_color(t.accent).child("★ Space")),
            )
            .child(div().text_size(10).text_color(t.dim).child(`${state.swarms.length} ▾`)),
        )
        .child(
          h_flex()
            .gap(4)
            .items_center()
            .when(Boolean(act?.id), (el) =>
              el.child(
                div()
                  .id(`${idPfx}-resume`)
                  .px(6)
                  .py(3)
                  .rounded(5)
                  .bg(t.raised)
                  .border(1)
                  .border_color(t.border)
                  .text_size(10.5)
                  .text_color(t.foreground)
                  .hover((s) => s.bg(t.selected))
                  .cursor_pointer()
                  .tooltip(`Resume coordinator ${act.id.slice(0, 8)} in a new tab (agy -r)`)
                  .on_click(() =>
                    run("tab.new", {
                      name: `Swarm ${act.id.slice(0, 8)}`,
                      space: loc?.space,
                      folder: loc?.cwd,
                      argv: buildAgyArgv(["-r", act.id]),
                    }),
                  )
                  .child("▶ Resume"),
              ),
            )
            .when(Boolean(activeAgy), (el) =>
              el.child(
                div()
                  .id(`${idPfx}-ctrlk`)
                  .px(6)
                  .py(3)
                  .rounded(5)
                  .bg(activeAgy.status === "blocked" ? t.blocked : t.raised)
                  .border(1)
                  .border_color(activeAgy.status === "blocked" ? t.blocked : t.border)
                  .text_size(10.5)
                  .font_semibold()
                  .text_color(activeAgy.status === "blocked" ? t.accent_foreground : t.foreground)
                  .cursor_pointer()
                  .tooltip(`Send Ctrl+K to active Antigravity agent (${activeAgy.address})`)
                  .on_click((_e, cx) => sendTerminalKeys(state, loc, "ctrl+k", "Ctrl+K", cx))
                  .child("⚡ ^K"),
              ),
            )
            .when(!isModal, (el) =>
              el
                .child(
                  div()
                    .id(`${idPfx}-split`)
                    .px(6)
                    .py(3)
                    .rounded(5)
                    .bg(t.raised)
                    .border(1)
                    .border_color(t.border)
                    .text_size(10.5)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .tooltip("Split Swarm Studio beside active terminal")
                    .on_click(() =>
                      run("pane.split", { direction: "right", mod: "brain", props: { mode: "swarm" } }),
                    )
                    .child("◫"),
                )
                .child(
                  div()
                    .id(`${idPfx}-tab-open`)
                    .px(6)
                    .py(3)
                    .rounded(5)
                    .bg(t.raised)
                    .border(1)
                    .border_color(t.border)
                    .text_size(10.5)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .tooltip("Open Swarm Studio in full tab")
                    .on_click(() =>
                      run("tab.new", { name: "Swarm Studio", mod: "brain", props: { mode: "swarm" } }),
                    )
                    .child("⊞"),
                )
                .child(
                  div()
                    .id(`${idPfx}-expand`)
                    .px(6)
                    .py(3)
                    .rounded(5)
                    .bg(t.raised)
                    .border(1)
                    .border_color(t.border)
                    .text_size(10.5)
                    .text_color(t.muted)
                    .hover((s) => s.bg(t.hover).text_color(t.foreground))
                    .cursor_pointer()
                    .tooltip("Open large Swarm Studio window (Esc to close)")
                    .on_click(() =>
                      openOverlay({
                        mod: "brain",
                        kind: "dialog",
                        width: 1040,
                        height: 740,
                        props: { mode: "swarm", modalSwarm: true },
                      }),
                    )
                    .child("⤢"),
                ),
            )
            .child(
              div()
                .id(`${idPfx}-ref`)
                .px(6)
                .py(3)
                .rounded(5)
                .bg(t.raised)
                .border(1)
                .border_color(t.border)
                .text_size(10.5)
                .text_color(t.muted)
                .hover((s) => s.bg(t.hover).text_color(t.foreground))
                .cursor_pointer()
                .on_click((_e, cx) => refreshSwarmData(state, loc, cx, { force: true }))
                .child("↻"),
            )
            .when(Boolean(isModal && opts.onClose), (el) =>
              el.child(
                div()
                  .id(`${idPfx}-close`)
                  .px(7)
                  .py(3)
                  .rounded(5)
                  .bg(t.raised)
                  .text_size(11)
                  .text_color(t.muted)
                  .hover((s) => s.bg(t.hover).text_color(t.foreground))
                  .cursor_pointer()
                  .on_click(() => opts.onClose())
                  .child("×"),
              ),
            ),
        ),
    )
    .when(state.pickerOpen, (el) =>
      el.child(
        v_flex()
          .max_h(230)
          .p(6)
          .gap(3)
          .bg(t.chrome)
          .border_b(1)
          .border_color(t.accent)
          .overflow_y_scrollbar()
          .child(
            h_flex()
              .id(`${idPfx}-pick-auto`)
              .px(8)
              .py(5)
              .gap(7)
              .rounded(5)
              .items_center()
              .bg(!state.pinnedId ? t.selected : t.background)
              .hover((s) => s.bg(t.hover))
              .cursor_pointer()
              .on_click((_e, cx) => {
                state.pinnedId = "";
                state.pickerOpen = false;
                state.selectedNode = "";
                state.channelFilter = "";
                state.memberFilter = "";
                state.peekConvId = "";
                state.peekSteps = [];
                refreshSwarmData(state, loc, cx, { force: true });
              })
              .child(div().px(5).py(1).rounded(3).bg(t.raised).text_size(9.5).font_semibold().text_color(t.working).child("AUTO"))
              .child(div().flex_1().text_size(11.5).font_medium().text_color(t.foreground).child("Auto-Follow Latest Live Swarm"))
              .child(div().text_size(10).text_color(t.dim).child(!state.pinnedId ? "Active" : "Switch")),
          )
          .when(state.swarms.length === 0, (sub) =>
            sub.child(div().p(6).text_size(11).text_color(t.dim).child("No Antigravity swarms, workflows, or subagent runs found under ~/.gemini/*/brain/")),
          )
          .children(
            state.swarms.map((sw, idx) => {
              const selected = act?.id === sw.id;
              const bm = badgeMeta(sw.kind);
              return h_flex()
                .id(`${idPfx}-pick-${idx}`)
                .px(8)
                .py(5)
                .gap(7)
                .rounded(5)
                .items_center()
                .bg(selected ? t.selected : t.background)
                .hover((s) => s.bg(t.hover))
                .cursor_pointer()
                .on_click((_e, cx) => {
                  state.pinnedId = sw.id;
                  state.pickerOpen = false;
                  state.selectedNode = "";
                  state.channelFilter = "";
                  state.memberFilter = "";
                  state.peekConvId = "";
                  state.peekSteps = [];
                  refreshSwarmData(state, loc, cx, { force: true });
                })
                .child(
                  div()
                    .px(5)
                    .py(1)
                    .rounded(3)
                    .bg(t.raised)
                    .text_size(9.5)
                    .font_semibold()
                    .text_color(bm.color)
                    .child(bm.label),
                )
                .when(Boolean(sw.isLive), (sub) =>
                  sub.child(div().size(6).rounded_full().flex_none().bg(t.working)),
                )
                .child(div().flex_1().min_w(0).truncate().text_size(11.5).text_color(t.foreground).child(sw.title))
                .when(sw.inWorkspace, (sub) => sub.child(div().text_size(10).text_color(t.accent).child("★")))
                .child(div().text_size(10).text_color(t.dim).child(`${sw.memberCount || 0} · ${sw.id.slice(0, 8)}`));
            }),
          ),
      ),
    )
    .when(Boolean(state.error), (el) =>
      el.child(div().px(10).py(4).bg(t.chrome).border_b(1).border_color(t.blocked).text_size(10.5).text_color(t.blocked).child(state.error)),
    )
    .when(Boolean(state.sendStatus), (el) =>
      el.child(div().px(10).py(3).bg(t.chrome).border_b(1).border_color(t.border).text_size(10.5).text_color(t.accent).child(state.sendStatus)),
    )
    .when(!act, (el) =>
      el.child(
        v_flex()
          .flex_1()
          .p(16)
          .gap(8)
          .child(
            div()
              .text_size(12.5)
              .font_semibold()
              .text_color(t.foreground)
              .child(state.loading ? "Scanning Antigravity swarms…" : "No Antigravity Swarm or Subagent run detected yet."),
          )
          .child(
            div()
              .text_size(11.5)
              .text_color(t.dim)
              .child("Run `/swarm` inside Antigravity (`agy`) in any space and Kestrel will automatically visualize its live Topology Graph, Message Board, Channels, and Worker Transcripts here."),
          ),
      ),
    )
    .when(Boolean(act), (el) =>
      el
        .child(
          // Sub-view Tab Strip (Overview | Topology | Board | Members) + Live Heartbeat
          h_flex()
            .px(8)
            .py(5)
            .gap(4)
            .items_center()
            .justify_between()
            .bg(t.chrome)
            .border_b(1)
            .border_color(t.border)
            .child(
              h_flex()
                .gap(4)
                .items_center()
                .children(
                  [
                    ["overview", "Overview"],
                    ["topology", "Topology"],
                    ["board", `Board (${act.totalPosts ?? 0})`],
                    ["members", `Members (${(act.members || []).filter((m) => !m.isSystem).length})`],
                  ].map(([tid, tlabel]) => {
                    const on = state.tab === tid;
                    return div()
                      .id(`${idPfx}-tab-${tid}`)
                      .px(8)
                      .py(3)
                      .rounded(5)
                      .bg(on ? t.selected : t.raised)
                      .border(1)
                      .border_color(on ? t.accent : t.border)
                      .text_size(10.8)
                      .font_semibold()
                      .text_color(on ? t.foreground : t.muted)
                      .hover((s) => s.bg(on ? t.selected : t.hover).text_color(t.foreground))
                      .cursor_pointer()
                      .on_click((_e, cx) => {
                        state.tab = tid;
                        cx.notify();
                      })
                      .child(tlabel);
                  }),
                ),
            )
            .child(
              state.pinnedId
                ? div()
                    .id(`${idPfx}-unpin`)
                    .px(6)
                    .py(2)
                    .rounded(4)
                    .bg(t.raised)
                    .border(1)
                    .border_color(t.accent)
                    .text_size(9.8)
                    .text_color(t.accent)
                    .cursor_pointer()
                    .tooltip("Pinned to selected swarm — click to return to Auto-Follow live swarms")
                    .on_click((_e, cx) => {
                      state.pinnedId = "";
                      refreshSwarmData(state, loc, cx, { force: true });
                    })
                    .child("📌 Pinned · Live")
                : h_flex()
                    .gap(4)
                    .items_center()
                    .child(div().size(6).rounded_full().bg(t.working))
                    .child(
                      div()
                        .text_size(9.8)
                        .text_color(t.dim)
                        .child(liveStamp ? `Live · ${liveStamp}` : "Live"),
                    ),
            ),
        )
        .child(
          state.tab === "topology"
            ? renderTopologyTab(t, state, act, loc, cx, idPfx, isModal)
            : state.tab === "board"
              ? renderBoardTab(t, state, act, loc, cx, idPfx)
              : state.tab === "members"
                ? renderMembersTab(t, state, act, loc, cx, idPfx)
                : renderOverviewTab(t, state, act, loc, cx, idPfx),
        ),
    );
}
