import { setupTabs } from "./tabs";
import { version } from "../../package.json";
import { setupToolbar } from "./toolbar";
import { setupConnectionPanel } from "./connection-panel";
import { setupReading } from "./reading-panel";
import { compileSearch, lowerBound, type LogFilter } from "../log-search";
import { TrafficMeter, humanBytes } from "../traffic";
import { setupExport } from "./export-panel";
import { BAUD_RATES, parseBaudRate } from "../baud-rate";
import { rowsAfterClear } from "../clear-boundary";
import { mergeSnapshot } from "../snapshot";
import { setupViewControls } from "./view-controls";
import { LogViewport } from "./log-viewport";
import type { Api, Snapshot, Port } from "../shared";
import { setupLayout } from "./layout";
import { SendPanel } from "./send-panel";
declare global {
  interface Window {
    baudloom: Api;
  }
}
setupLayout();
setupToolbar();
const api = window.baudloom;
const el = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
el("app-version").textContent = "v" + version;
api.onClosePrompt((prompt) => {
  const dialog = el<HTMLDialogElement>("close-dialog");
  el("close-title").textContent = prompt.title;
  el("close-confirm").textContent = prompt.confirm;
  const groups = new Map<string, HTMLUListElement>();
  const sessions = el("close-sessions");
  sessions.replaceChildren();
  for (const { target, detail } of prompt.sessions) {
    let ports = groups.get(detail);
    if (!ports) {
      const section = document.createElement("section");
      const heading = document.createElement("h3");
      heading.textContent = detail;
      ports = document.createElement("ul");
      section.append(heading, ports);
      sessions.append(section);
      groups.set(detail, ports);
    }
    const port = document.createElement("li");
    port.textContent = target;
    ports.append(port);
  }
  dialog.returnValue = "cancel";
  dialog.showModal();
  return new Promise<boolean>((resolve) =>
    dialog.addEventListener(
      "close",
      () => resolve(dialog.returnValue === "confirm"),
      { once: true },
    ),
  );
});
const target = el<HTMLSelectElement>("target"),
  baud = el<HTMLInputElement>("baud"),
  command = el<HTMLTextAreaElement>("command");
const search = el<HTMLInputElement>("search"),
  kind = el<HTMLSelectElement>("log-kind"),
  context = el<HTMLSelectElement>("search-context"),
  markName = el<HTMLInputElement>("mark-name"),
  mode = el<HTMLSelectElement>("rx-format");
const presets = el<HTMLSelectElement>("baud-presets");
presets.append(
  ...BAUD_RATES.map((rate) => new Option(String(rate), String(rate))),
);
presets.onchange = () => {
  if (!presets.value) return;
  baud.value = presets.value;
  presets.value = "";
  baud.dispatchEvent(new Event("input"));
};
try {
  baud.value = String(
    parseBaudRate(localStorage.getItem("baudloom.baud.v1") ?? "115200"),
  );
} catch {}
baud.oninput = () => {
  try {
    parseBaudRate(baud.value);
    baud.setCustomValidity("");
  } catch (error) {
    baud.setCustomValidity((error as Error).message);
  }
  baud.setAttribute("aria-invalid", String(!baud.validity.valid));
};
let ports: Port[] = [];
let latest: Snapshot | null = null;
let paused = false;
let frozen: Snapshot | null = null;
let matches: number[] = [];
let activeMatch = 0;
let cleared: Snapshot["clearBoundaries"];
function clearBoundary() {
  return cleared?.[mode.value as "text" | "hex"] ?? { afterRowId: 0 };
}
let session = "";
let busy = false;
let polling = false;
let foreground = true;
let restartPolling: (() => void) | undefined;
let renderedKey = "";
let searchKey = "";
let compiled = compileSearch(currentFilter());
const meter = new TrafficMeter();
const syncTime = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
let uiError = "";
const logViewport = new LogViewport(el("log"));
function currentFilter(): LogFilter {
  return {
    query: search.value,
    exclude: el<HTMLInputElement>("search-exclude").value,
    caseSensitive: el<HTMLInputElement>("match-case").checked,
    onlyMatches: el<HTMLInputElement>("filter-matches").checked,
    kind: kind.value as LogFilter["kind"],
    context: Number(context.value) as LogFilter["context"],
  };
}
setupExport(
  api,
  () => logViewport.selectedText(),
  () => ({
    snapshot: latest,
    mode: mode.value as "text" | "hex",
    ...clearBoundary(),
    filter: currentFilter(),
  }),
);
function updateMatchCount() {
  setText(
    "match-count",
    matches.length
      ? `${lowerBound(matches, activeMatch) + 1} / ${matches.length} 个匹配行`
      : "0 个匹配行",
  );
  el<HTMLButtonElement>("match-previous").disabled = !matches.length;
  el<HTMLButtonElement>("match-next").disabled = !matches.length;
}
function navigateMatch(step: number) {
  if (!matches.length) return;
  const index =
    (lowerBound(matches, activeMatch) + step + matches.length) % matches.length;
  activeMatch = matches[index];
  logViewport.navigateTo(activeMatch);
  updateMatchCount();
}
el("match-previous").onclick = () => navigateMatch(-1);
el("match-next").onclick = () => navigateMatch(1);
function openSearch() {
  el("more-tools-panel").hidePopover();
  el("search-panel").hidden = false;
  el("search-options").setAttribute("aria-expanded", "true");
  search.focus();
  search.select();
}
function closeSearch() {
  search.value = "";
  el<HTMLInputElement>("search-exclude").value = "";
  el("search-panel").hidden = true;
  el<HTMLDetailsElement>("search-advanced").open = false;
  el("search-options").setAttribute("aria-expanded", "false");
  activeMatch = 0;
  renderedKey = "";
  if (latest) render(latest);
  el("search-options").focus();
}
el("search-options").onclick = () =>
  el("search-panel").hidden ? openSearch() : closeSearch();
el("search-close").onclick = closeSearch;
search.onkeydown = (event) => {
  if (event.key === "Enter" && !event.isComposing) {
    event.preventDefault();
    navigateMatch(event.shiftKey ? -1 : 1);
  }
};
const viewControls = setupViewControls(
  () => logViewport.refresh(),
  async (limits) => {
    await api.setViewLimits(limits);
    renderedKey = "";
    await poll();
  },
  failure,
);
const sendPanel = new SendPanel(
  (request) => {
    uiError = "";
    el("error").hidden = true;
    return api.send(request);
  },
  failure,
  api,
);
const connectionPanel = setupConnectionPanel(sendPanel, () => latest, failure);
const readingPanel = setupReading(
  (id) => {
    freeze();
    kind.value = "all";
    search.value = "";
    el<HTMLInputElement>("search-exclude").value = "";
    cleared = undefined;
    renderedKey = "";
    if (latest) render(latest);
    logViewport.navigateTo(id);
  },
  (ids) => logViewport.selectRows(ids),
);
function setPaused(value: boolean) {
  paused = value;
  frozen = value ? latest : null;
  logViewport.setFollowing(!value && !compiled.active && !compiled.excluding);
  const pause = el("pause");
  pause.title = pause.querySelector("span")!.textContent = value
    ? "继续跟随"
    : "暂停滚动";
  pause
    .querySelector("path")!
    .setAttribute("d", value ? "M8 5 18 12 8 19Z" : "M8 5v14m8-14v14");
  pause.setAttribute("aria-pressed", String(value));
}
function freeze() {
  if (paused) return;
  setPaused(true);
  if (latest) render(latest);
}
logViewport.onBrowse = freeze;
el("record-state").onclick = () =>
  el<HTMLDialogElement>("status-dialog").showModal();
el("status-close").onclick = () =>
  el<HTMLDialogElement>("status-dialog").close();
el("send-options").onclick = () =>
  el<HTMLDialogElement>("send-options-dialog").showModal();
el("send-options-close").onclick = () =>
  el<HTMLDialogElement>("send-options-dialog").close();
function updateDeviceName() {
  const selected = ports.find((p) => p.path === target.value);
  const label =
    selected?.label ??
    (target.value ? (target.selectedOptions[0]?.text ?? target.value) : "");
  target.title = label;
  const title =
    latest?.state === "connected" ? `Baudloom · ${latest.target}` : "Baudloom";
  if (document.title !== title) document.title = title;
  setText("device-name", label || "未选择");
  sendPanel.setContext(latest, selected, busy);
  el<HTMLButtonElement>("connect").disabled =
    busy ||
    ((!selected || selected.inUse) && latest?.state !== "connected") ||
    ["connecting", "stopping"].includes(latest?.state ?? "");
}

function failure(error: unknown) {
  uiError = error instanceof Error ? error.message : String(error);
  el("error").textContent = uiError;
  el("error").hidden = false;
}
async function action(fn: () => Promise<unknown>) {
  if (busy) return;
  busy = true;
  updateDeviceName();
  uiError = "";
  el("error").hidden = true;
  try {
    await fn();
  } catch (error) {
    failure(error);
  } finally {
    busy = false;
    await poll();
  }
}
function setText(id: string, text: string) {
  const node = el(id);
  if (node.textContent !== text) node.textContent = text;
}
function updateTraffic(s: Snapshot) {
  setText("rx-total", humanBytes(s.rxBytes));
  setText("tx-total", humanBytes(s.txBytes));
  const sample = meter.update(s, performance.now());
  if (sample === undefined) return;
  setText("rx-rate", sample ? humanBytes(sample.rxRate) + "/s" : "");
  setText("tx-rate", sample ? humanBytes(sample.txRate) + "/s" : "");
  const trend = el("rx-trend");
  trend.hidden = !sample || sample.history.length < 2;
  if (sample && !trend.hidden) {
    const peak = Math.max(1, ...sample.history);
    const step = 60 / (sample.history.length - 1);
    const points = sample.history.map(
      (value, i) =>
        (i * step).toFixed(1) + "," + (15 - (14 * value) / peak).toFixed(1),
    );
    trend.querySelector("polyline")!.setAttribute("points", points.join(" "));
  }
}
function renderConnection(s: Snapshot, active: boolean, connected: boolean) {
  el("connect").textContent = connected
    ? "断开"
    : s.state === "connecting"
      ? "连接中…"
      : s.state === "stopping"
        ? "停止中…"
        : "连接";
  target.disabled = active;
  baud.disabled = active;
  presets.disabled = active;
  (el("refresh") as HTMLButtonElement).disabled = active;
  (el("directory") as HTMLButtonElement).disabled = active;
  (el("history") as HTMLButtonElement).disabled = active;
  el("pause").hidden = s.state === "offline";
  markName.disabled = !connected;
  if (
    active &&
    target.value !== s.target &&
    ports.some((p) => p.path === s.target)
  ) {
    target.value = s.target;
  }
  connectionPanel.update();
  mode.disabled = s.fileKind === "text";
  document
    .querySelector("main")!
    .classList.toggle("plain-text", s.fileKind === "text");
  const names: Record<string, string> = {
    idle: "未连接",
    connecting: "连接中",
    connected: "已连接",
    stopping: "正在收尾",
    stopped: "已停止",
    offline: "离线阅读",
    error: "采集故障",
  };
  el("connection-state").dataset.state = s.state;
  el("connection-state").textContent =
    `${names[s.state]}${s.source === "synthetic" && s.sessionId && s.fileKind !== "text" ? "（合成）" : ""}`;
  el("session-title").textContent =
    s.state === "offline"
      ? s.fileKind === "text"
        ? s.sessionFile.split(/[\\/]/).at(-1)!
        : "历史会话"
      : active
        ? "实时接收"
        : s.sessionId
          ? "本次会话"
          : "接收";
  el("session-title").title = s.sessionFile;
}
function render(s: Snapshot, reopened = false) {
  const previous = latest;
  latest = s;
  const connected = s.state === "connected",
    active = ["connecting", "connected", "stopping"].includes(s.state);
  const newSession = reopened || session !== s.sessionId;
  if (newSession) {
    session = s.sessionId;
    cleared = undefined;
    setPaused(false);
    markName.value = "";
    if (s.fileKind === "text" && kind.value !== "alerts") kind.value = "all";
    for (const option of kind.options)
      option.hidden =
        s.fileKind === "text" && !["all", "alerts"].includes(option.value);
    activeMatch = 0;
    renderedKey = "";
  }
  if (newSession || s.state !== previous?.state)
    renderConnection(s, active, connected);
  updateDeviceName();
  const recording = el<HTMLInputElement>("save-session");
  const archive = el<HTMLButtonElement>("archive-draft");
  archive.hidden = !s.draft && !(connected && !s.sessionFile);
  archive.disabled = busy || s.state === "connecting" || s.state === "stopping";
  el<HTMLButtonElement>("mark").disabled = !connected || busy;
  setText("error", s.error ?? uiError);
  el("error").hidden = !(s.error || uiError);
  setText("notice", s.warning ?? "");
  el("notice").hidden = !s.warning;
  updateTraffic(s);
  el("restore-log").hidden = !cleared;
  el("clear").toggleAttribute("disabled", !s.rows.length);
  el("view-state").title =
    `缓存 ${s.rows.length} / ${s.viewLimits.maxRows} 行 · ${s.viewLimits.maxChars / 1048576} Mi 字符上限`;
  el("back-to-latest").hidden = !paused || s.state === "offline";
  if (paused && frozen)
    setText(
      "back-to-latest",
      "回到最新 · 新增 " + Math.max(0, s.totalRows - frozen.totalRows) + " 行",
    );
  const fileStatus = s.draft
    ? active
      ? "正在记录草稿"
      : "草稿已保留"
    : active
      ? "正在保存"
      : "已保存";
  let details =
    s.state === "offline"
      ? s.fileKind === "text"
        ? "只读文本 · 无接收时间与方向"
        : "只读 · 未修改原始记录"
      : s.sessionFile
        ? `${fileStatus} · ${s.segmentCount} 段 · 已写 ${humanBytes(s.writtenBytes)} · 待写 ${humanBytes(s.pendingBytes)} · ${s.syncedAt ? "最近同步 " + syncTime.format(new Date(s.syncedAt)) : "尚未同步"}`
        : !s.sessionId
          ? recording.checked
            ? "连接后直接归档"
            : "连接后自动记录完整草稿"
          : `未保存 · 可补写 ${s.bufferedEvents} 条事件${s.droppedEvents ? ` · 已淘汰 ${s.droppedEvents} 条` : ""}`;
  if (s.backfillActive) details += " · 正在补写缓存…";
  if (s.sessionFile && s.state !== "offline" && s.backfilledEvents)
    details += ` · 已补写 ${s.backfilledEvents} 条${s.droppedEvents ? `（已淘汰 ${s.droppedEvents} 条无法补写）` : ""}`;
  setText(
    "record-state",
    s.state === "offline"
      ? "只读"
      : s.backfillActive
        ? "正在补写…"
        : s.sessionFile
          ? fileStatus
          : recording.checked && !s.sessionId
            ? "连接后保存"
            : s.sessionId
              ? "未保存"
              : "记录设置",
  );
  details += " · " + s.eventCount + " 事件";
  setText("record-details", details);
  el("record-state").title = details + "；点击查看文件与目录";
  setText(
    "record-file",
    s.currentSessionFile || s.sessionFile || "尚未生成会话文件",
  );
  renderLog(s);
}
function renderLog(s: Snapshot) {
  const display = paused && frozen ? frozen : s;
  const filter = currentFilter();
  const filterKey = JSON.stringify([filter, clearBoundary(), mode.value]);
  const key = [
    display.sessionId,
    paused,
    display.totalRows,
    display.rxBytes,
    display.viewUpdate?.cursor.revision,
    filterKey,
    mode.value,
    display.state,
    display.rows.length,
    s.viewLimits.maxRows,
    s.viewLimits.maxChars,
  ].join("|");
  if (key === renderedKey) return;
  renderedKey = key;
  const filterChanged = searchKey !== filterKey;
  if (filterChanged) {
    searchKey = filterKey;
    compiled = compileSearch(filter);
  }
  readingPanel.update(display.rows, display.sessionId + ":" + mode.value);
  const retained = rowsAfterClear(display.rows, clearBoundary());
  const result = compiled.select(retained);
  const rows = result.rows;
  matches = result.matches;
  const lostMatch = matches[lowerBound(matches, activeMatch)] !== activeMatch;
  if (lostMatch) activeMatch = matches[0] ?? 0;
  const finding = compiled.active || compiled.excluding;
  const filtered = finding || kind.value !== "all";
  const welcome =
    !s.sessionId && s.state === "idle" && !filtered && !rows.length;
  el("welcome").hidden = !welcome;
  el("log").hidden = welcome;
  kind.classList.toggle("active", kind.value !== "all");
  context.disabled = !filter.onlyMatches;
  const state =
    paused && s.state !== "offline"
      ? "阅读中"
      : finding
        ? "查找中"
        : s.state === "offline"
          ? "只读"
          : !s.sessionId
            ? "待连接"
            : "跟随最新";
  const count =
    rows.length === display.rows.length
      ? String(rows.length)
      : rows.length + " / " + display.rows.length;
  setText(
    "view-state",
    state +
      " · " +
      count +
      " 行" +
      (display.totalRows > display.rows.length
        ? " · 更早内容已移出显示缓存"
        : ""),
  );
  updateMatchCount();
  logViewport.set(
    rows,
    !paused && !finding,
    welcome
      ? ""
      : filtered
        ? "没有符合条件的日志，请调整类型或关键词"
        : cleared
          ? "已清屏，可恢复仍在缓存中的日志"
          : s.state === "offline"
            ? "文件中没有可显示的日志"
            : "等待接收数据…",
    compiled.highlights,
    activeMatch,
    rows === display.rows,
  );
  if (activeMatch && (filterChanged || lostMatch))
    logViewport.navigateTo(activeMatch);
}
async function poll() {
  if (polling) return;
  polling = true;
  try {
    const requestedMode = mode.value as "text" | "hex";
    const previous = latest;
    const next = await api.snapshot(
      requestedMode,
      previous?.viewUpdate?.cursor,
    );
    if (foreground && mode.value === requestedMode && latest === previous)
      render(mergeSnapshot(previous, next));
  } catch (error) {
    failure(error);
    latest = null;
    sendPanel.setContext(
      null,
      ports.find((p) => p.path === target.value),
      busy,
    );
    el("connection-state").dataset.state = "error";
    el("connection-state").textContent = "采集进程不可用";
  } finally {
    polling = false;
  }
}
let refreshing = false;
async function refresh() {
  if (refreshing) return;
  refreshing = true;
  try {
    const discovered = await api.ports();
    if (
      JSON.stringify(discovered) === JSON.stringify(ports) &&
      target.options[0]?.text !== "正在枚举…"
    )
      return;
    const initial = target.options[0]?.text === "正在枚举…";
    const selected =
      target.value ||
      (initial
        ? sessionStorage.getItem("baudloom.window-port") ||
          connectionPanel.lastPort()
        : "");
    const previous = ports.find((p) => p.path === selected);
    ports = discovered;
    target.replaceChildren(
      ...ports.map((p) => {
        const o = new Option(
          p.inUse ? `${p.label}（其他标签页使用中）` : p.label,
          p.path,
        );
        o.disabled = Boolean(p.inUse);
        o.title = p.label;
        return o;
      }),
    );
    if (selected && !ports.some((p) => p.path === selected)) {
      target.add(
        new Option(`${previous?.label ?? selected}（未检测到）`, selected),
      );
      target.value = selected;
    } else
      target.value =
        (initial && ports.find((p) => p.path === selected)?.inUse
          ? ""
          : selected) ||
        ports.find((p) => !p.inUse)?.path ||
        "";
    if (initial) connectionPanel.restore(target.value);
    if (!target.options.length) target.add(new Option("未发现串口", ""));
    updateDeviceName();
  } finally {
    refreshing = false;
  }
}
el("archive-draft").onclick = () => {
  if (latest) {
    const id = latest.sessionId;
    void action(() => api.startRecording(id));
  }
};
el("refresh").onclick = () => void action(refresh);
target.onchange = () => {
  sessionStorage.setItem("baudloom.window-port", target.value);
  connectionPanel.restore(target.value);
  updateDeviceName();
};
el("connect").onclick = () =>
  void action(async () => {
    if (latest?.state === "connected") {
      await api.stop();
      return;
    }
    const port = ports.find((p) => p.path === target.value);
    if (!port) throw Error("请选择有效设备");
    const baudRate = parseBaudRate(baud.value);
    const serial = connectionPanel.read();
    await api.connect({
      target: port.path,
      source: port.source,
      baudRate,
      serial,
      saveSession: el<HTMLInputElement>("save-session").checked || undefined,
    });
    sessionStorage.setItem("baudloom.window-port", port.path);
    connectionPanel.remember({ path: port.path, baudRate, serial });
  });
el("pause").onclick = () => {
  setPaused(!paused);
  renderedKey = "";
  if (latest) render(latest);
};
function resumeFollowing() {
  setPaused(false);
  renderedKey = "";
  if (latest) render(latest);
}
logViewport.onReachTail = () => {
  if (paused && !search.value && !el<HTMLInputElement>("search-exclude").value)
    resumeFollowing();
};
el("back-to-latest").onclick = () => {
  search.value = "";
  el<HTMLInputElement>("search-exclude").value = "";
  resumeFollowing();
};
el("clear").onclick = () => {
  const end = { afterRowId: latest?.totalRows ?? 0 };
  cleared = latest?.clearBoundaries ?? { text: end, hex: end };
  resumeFollowing();
};
el("restore-log").onclick = () => {
  cleared = undefined;
  renderedKey = "";
  if (latest) render(latest);
};
search.oninput = () => {
  activeMatch = 0;
  if (latest) renderLog(latest);
};
for (const id of [
  "search-exclude",
  "match-case",
  "filter-matches",
  "log-kind",
  "search-context",
]) {
  el(id).addEventListener("input", () => {
    if (latest) renderLog(latest);
  });
}
mode.onchange = () => {
  setPaused(false);
  renderedKey = "";
  void poll();
};
el("mark").onclick = () =>
  void action(async () => {
    const value = markName.value;
    await api.mark(value.trim() || "手工标记");
    if (value === markName.value) markName.value = "";
  });
markName.onkeydown = (event) => {
  if (event.key === "Enter" && !event.isComposing && !event.repeat) {
    event.preventDefault();
    el("mark").click();
  }
};
el("welcome-open").onclick = () => el("history").click();
el("welcome-tab").onclick = () => el("add-tab").click();
el("history").onclick = () =>
  void action(async () => {
    el("history-label").textContent = "读取中…";
    try {
      const s = await api.openSession();
      if (s) {
        mode.value = "text";
        kind.value = "all";
        render(s, true);
      }
    } finally {
      el("history-label").textContent = "打开日志";
    }
  });
el("directory").onclick = () =>
  void action(async () => {
    const path = await api.chooseDirectory();
    if (path) {
      el("directory-path").textContent = path;
      el("directory-path").title = path;
    }
  });
setupTabs(api, failure, (visible) => {
  foreground = visible;
  if (restartPolling) {
    restartPolling();
    if (visible) void refresh().catch(failure);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.isComposing) return;
  if (document.querySelector("dialog[open]")) return;
  if (e.key === "F3") {
    e.preventDefault();
    if (el("search-panel").hidden) openSearch();
    else navigateMatch(e.shiftKey ? -1 : 1);
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    const key = e.key.toLowerCase();
    if (key === "b" && !e.shiftKey) {
      e.preventDefault();
      el("more-tools-panel").hidePopover();
      if (el("reading-panel").hidden) el("reading-options").click();
      if (markName.disabled) el("mark-list").focus();
      else markName.focus();
      return;
    }
    if (key === "l" || (key === "o" && !e.shiftKey)) {
      e.preventDefault();
      if (e.repeat) return;
      el("more-tools-panel").hidePopover();
      if (key === "o") el("history").click();
      else if (!e.shiftKey) el("clear").click();
      else if (cleared) el("restore-log").click();
      return;
    }
  }
  if (
    e.key === "Escape" &&
    !el("search-panel").hidden &&
    !(e.target as Element).closest("[popover]")
  ) {
    e.preventDefault();
    closeSearch();
    return;
  }
  if (
    (e.ctrlKey || e.metaKey) &&
    e.key === "Enter" &&
    document.activeElement === command
  ) {
    e.preventDefault();
    el<HTMLFormElement>("send-form").requestSubmit();
  }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
    e.preventDefault();
    openSearch();
  }
});
void (async () => {
  try {
    await api.setViewLimits(viewControls.limits);
    await Promise.all([
      refresh().catch(failure),
      api
        .directory()
        .then((path) => {
          el("directory-path").textContent = path;
          el("directory-path").title = path;
        })
        .catch(failure),
      poll(),
    ]);
  } catch (error) {
    failure(error);
  }
  let generation = 0;
  let timer = 0;
  restartPolling = () => {
    const epoch = ++generation;
    window.clearTimeout(timer);
    const tick = async () => {
      const before = latest;
      if (foreground) await poll();
      else await api.refreshTabStatus().catch(failure);
      if (epoch !== generation) return;
      let delay = 1000;
      if (foreground && !document.hidden && latest?.state === "connected") {
        const burst =
          before?.sessionId === latest.sessionId &&
          latest.totalRows - before.totalRows >= 2;
        delay = !paused && burst ? 40 : 100;
      }
      timer = window.setTimeout(tick, delay);
    };
    void tick();
  };
  restartPolling();
  const watchPorts = async () => {
    try {
      if (foreground) await refresh();
      el("ports-note").hidden = true;
    } catch {
      el("ports-note").hidden = false;
      el("ports-note").textContent = "设备列表更新失败，可点击刷新重试";
    }
    setTimeout(watchPorts, 2000);
  };
  setTimeout(watchPorts, 2000);
})();
