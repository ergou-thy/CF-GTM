"use strict";

(() => {
  const $ = (id) => document.getElementById(id);
  const POLL_MS = 5000;
  const STALE_MS = 20000;
  const MODE_LABEL = { failover: "主备切换", weighted: "按权重轮换", round_robin: "多 A 记录轮询" };
  const DECISION_LABEL = { smart: "TCP 优先", api_only: "仅国内 ICMP", tcp_only: "仅服务器 TCP" };
  const VIEWS = {
    overview: ["运行总览", "查看当前解析、可用节点和自动调度状态。"],
    nodes: ["节点管理", "管理探测目标、主备顺序与参与调度的节点。"],
    routing: ["调度策略", "配置健康探测与自动切换规则，修改后手动保存。"],
    "ping-api": ["国内 Ping API", "在国内服务器一键部署，使用原有接口检测国外节点。"],
    domain: ["域名与连接", "管理主域名和 Cloudflare 凭据，检查已保存的连接。"],
    logs: ["运行日志", "查看探测、配置和解析变更的服务端记录。"],
    security: ["账户安全", "更新面板密码，管理当前登录会话。"],
  };
  const state = {
    status: null, config: null, statusError: "", lastSuccessAt: 0,
    fetching: false, busy: false, redirecting: false, refreshQueued: false, requestSerial: 0,
    pollTimer: null, ticker: null, statusController: null, dirty: new Set(),
    roundValue: null, roundObservedAt: 0, pendingProbe: null, editingTarget: null,
    nodeDirty: false, cfTest: null, logSignature: "", recentLogSignature: "",
  };
  const overviewRows = new Map();
  const managementRows = new Map();

  function make(tag, className, text) {
    const item = document.createElement(tag);
    if (className) item.className = className;
    if (text !== undefined) item.textContent = String(text ?? "");
    return item;
  }
  function text(elementOrId, value) {
    const element = typeof elementOrId === "string" ? $(elementOrId) : elementOrId;
    const next = String(value ?? "");
    if (element && element.textContent !== next) element.textContent = next;
  }
  function tone(element, value) { element.dataset.tone = value; }
  function message(id, value, level = "neutral") { text(id, value); tone($(id), level); }
  function announce(value, level = "success") {
    text("operationMessage", value);
    tone($("operationNotice"), level);
    $("operationNotice").hidden = false;
  }
  function icon(name) {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    const use = document.createElementNS("http://www.w3.org/2000/svg", "use");
    svg.setAttribute("aria-hidden", "true");
    use.setAttribute("href", `#i-${name}`);
    svg.append(use);
    return svg;
  }
  function button(label, action, className = "button small") {
    const item = make("button", className, label);
    item.type = "button";
    item.dataset.action = action;
    item.dataset.write = "";
    return item;
  }
  function badge(value, level = "neutral") { const b = make("span", "badge", value); tone(b, level); return b; }
  function ageLabel(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 5) return "刚刚";
    if (seconds < 60) return `${seconds} 秒前`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
    return `${Math.floor(seconds / 3600)} 小时前`;
  }
  function currentConfigKey(config) {
    return JSON.stringify([config?.record_name, config?.record_type, config?.zone_id, config?.api_token_masked]);
  }
  function isStale() { return !!state.lastSuccessAt && Date.now() - state.lastSuccessAt > STALE_MS; }
  function canWrite() { return !!state.status && !state.statusError && navigator.onLine && !isStale() && !state.busy && !state.redirecting; }
  function setUnavailable(element, unavailable) { element.dataset.unavailable = unavailable ? "true" : "false"; }

  class ApiError extends Error {
    constructor(value, status = 0, uncertain = false) { super(value); this.status = status; this.uncertain = uncertain; }
  }
  async function api(url, { method = "GET", payload, signal } = {}) {
    const writing = method !== "GET";
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) controller.abort();
    else signal?.addEventListener("abort", cancel, { once: true });
    const timeout = window.setTimeout(() => controller.abort(), writing ? 45000 : 15000);
    const headers = { Accept: "application/json" };
    if (writing) {
      headers["Content-Type"] = "application/json";
      headers["X-CSRF-Token"] = document.querySelector('meta[name="csrf-token"]')?.content || "";
    }
    try {
      const response = await fetch(url, {
        method, headers, credentials: "same-origin", cache: "no-store", signal: controller.signal,
        ...(writing ? { body: JSON.stringify(payload ?? {}) } : {}),
      });
      if (response.status === 401 || (response.redirected && new URL(response.url, location.href).pathname === "/login")) {
        state.redirecting = true;
        location.assign("/login");
        throw new ApiError("登录已过期，请重新登录。", 401);
      }
      let data;
      try { data = await response.json(); }
      catch { throw new ApiError("服务器返回了无法识别的响应，请刷新状态后重试。", response.status, writing); }
      if (!response.ok || data?.ok === false) {
        const fallback = response.status === 403 ? "安全校验未通过，请刷新页面后重试。" : `请求失败（HTTP ${response.status}）。`;
        throw new ApiError(typeof data?.msg === "string" && data.msg ? data.msg : fallback, response.status);
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new ApiError("服务器响应格式不正确。", response.status, writing);
      if (writing && data.ok !== true) throw new ApiError("服务器未确认操作结果，请刷新状态后核对。", response.status, true);
      return data;
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error instanceof ApiError) throw error;
      throw new ApiError(writing ? "请求未获确认，请刷新状态核对结果，避免重复操作。" : "无法连接服务，请检查网络后重试。", 0, writing);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
    }
  }

  function setButtonBusy(element, active, label = "处理中…") {
    if (!element) return;
    if (active) {
      element.setAttribute("aria-busy", "true");
      if (element.getAttribute("role") === "switch") return;
      let textElement = element.querySelector(":scope > span");
      if (!textElement) {
        const textNodes = Array.from(element.childNodes).filter((node) => node.nodeType === Node.TEXT_NODE);
        textElement = make("span", "button-label", textNodes.map((node) => node.textContent).join("").trim());
        textNodes.forEach((node) => node.remove());
        element.append(textElement);
      }
      element._busyLabel = textElement;
      element._idleText = textElement.textContent;
      text(textElement, label);
    } else {
      if (element._busyLabel && element._idleText !== undefined) text(element._busyLabel, element._idleText);
      element.removeAttribute("aria-busy");
      delete element._busyLabel;
      delete element._idleText;
    }
  }
  function syncInteractivity() {
    const writable = canWrite();
    document.querySelectorAll("[data-write]").forEach((element) => {
      element.disabled = !writable || element.dataset.unavailable === "true";
    });
    document.querySelectorAll("[data-config-form] fieldset").forEach((field) => { field.disabled = !state.config || state.busy; });
    $("passwordForm").querySelector("fieldset").disabled = state.busy;
    $("nodeForm").querySelector("fieldset").disabled = state.busy;
    document.querySelectorAll("[data-reset-form]").forEach((element) => { element.disabled = !state.config || state.busy; });
    document.querySelectorAll("[data-logout]").forEach((element) => { element.disabled = state.busy || state.redirecting; });
    document.querySelectorAll("[data-close-dialog]").forEach((element) => { element.disabled = state.busy; });
    document.querySelectorAll('[data-action="edit"]').forEach((element) => { element.disabled = state.busy; });
    $("refreshButton").disabled = state.fetching || state.busy;
    $("retryButton").disabled = state.fetching || state.busy;
    const probing = state.status?.probing === true || !!state.pendingProbe;
    setUnavailable($("probeButton"), probing || !state.status?.nodes?.length);
    $("probeButton").disabled = !writable || probing || !state.status?.nodes?.length;
    if (!state.busy) {
      text($("probeButton").querySelector("span"), probing ? "探测进行中" : "立即探测");
      if (probing) $("probeButton").setAttribute("aria-busy", "true");
      else $("probeButton").removeAttribute("aria-busy");
    }
    $("modeRoundRobin").disabled = !state.config || state.busy || state.config.record_type !== "A";
  }
  function stopPolling(abort = false) {
    clearTimeout(state.pollTimer);
    state.pollTimer = null;
    if (abort) { state.requestSerial += 1; state.statusController?.abort(); }
  }
  function schedulePoll() {
    stopPolling();
    if (!document.hidden && !state.busy && !state.redirecting) state.pollTimer = window.setTimeout(loadStatus, POLL_MS);
  }
  async function loadStatus() {
    if (document.hidden || state.busy || state.redirecting) return;
    if (state.fetching) { state.refreshQueued = true; return; }
    state.refreshQueued = false;
    stopPolling();
    state.fetching = true;
    const serial = ++state.requestSerial;
    const controller = new AbortController();
    state.statusController = controller;
    $("refreshButton").setAttribute("aria-busy", "true");
    syncInteractivity();
    try {
      const status = await api("/api/status", { signal: controller.signal });
      if (serial !== state.requestSerial || state.busy) return;
      if (!Array.isArray(status.nodes) || !status.config || typeof status.config !== "object") throw new ApiError("状态响应不完整，请稍后重试。");
      state.status = status;
      state.statusError = "";
      state.lastSuccessAt = Date.now();
      if (state.roundValue !== status.last_round) { state.roundValue = status.last_round; state.roundObservedAt = Date.now(); }
      if (state.pendingProbe) {
        if (status.probing === true) state.pendingProbe.seen = true;
        if (status.last_round !== state.pendingProbe.baseline || (state.pendingProbe.seen && status.probing === false)) {
          state.pendingProbe = null;
          announce(status.last_probe_error ? "探测未完成，请查看错误详情。" : status.cf_error ? "已取得探测结果，DNS 状态待确认。" : "已更新本轮探测结果。", status.last_probe_error || status.cf_error ? "warning" : "success");
        } else if (Date.now() - state.pendingProbe.at > 15000 && status.probing === false) {
          state.pendingProbe = null;
          announce("探测请求已受理；尚未看到新的完成时间，请以最近探测记录为准。", "warning");
        }
      }
      applyConfig(status.config);
      renderStatus();
    } catch (error) {
      if (!controller.signal.aborted && !state.redirecting && serial === state.requestSerial) {
        state.statusError = error.message;
        if (!state.status) renderInitialFailure();
      }
    } finally {
      state.fetching = false;
      if (state.statusController === controller) state.statusController = null;
      $("refreshButton").removeAttribute("aria-busy");
      renderFreshness();
      syncInteractivity();
      if (state.refreshQueued && !document.hidden && !state.busy && !state.redirecting) {
        state.refreshQueued = false;
        void loadStatus();
      } else schedulePoll();
    }
  }

  function renderFreshness() {
    const stale = isStale();
    const offline = !navigator.onLine;
    let notice = "";
    if (offline) notice = state.status ? "网络已离线，当前显示的是上次同步的数据；恢复连接后将自动刷新。" : "网络已离线，暂时无法取得服务状态。";
    else if (state.statusError) notice = `${state.statusError}${state.status ? " 当前保留上次同步的数据，请刷新后再操作。" : " 尚未取得状态，无法确认服务健康。"}`;
    else if (stale) notice = `状态已过期，最近同步于 ${ageLabel(Date.now() - state.lastSuccessAt)}。请重新连接后再操作。`;
    $("connectionNotice").hidden = !notice;
    text("connectionMessage", notice);
    tone($("connectionNotice"), offline || stale ? "warning" : "danger");
    const level = offline || state.statusError || stale ? "warning" : state.status ? "success" : "neutral";
    tone($("sidebarDot"), level);
    tone($("syncDot"), level);
    text("sidebarConnection", offline ? "网络离线" : state.statusError || stale ? "状态更新中断" : state.status ? "服务状态已同步" : "等待同步状态");
    const syncLabel = state.lastSuccessAt ? `${offline || state.statusError || stale ? "上次同步" : "已同步"} · ${ageLabel(Date.now() - state.lastSuccessAt)}` : "等待首次同步";
    text("syncText", syncLabel);
    text("footerStatus", syncLabel);
    renderProbeNotice();
    syncInteractivity();
  }
  function renderProbeNotice() {
    const status = state.status;
    if (!status) return;
    let value = "";
    let level = "neutral";
    if (status.probing === true || state.pendingProbe) value = "正在执行健康探测，完成后将显示本轮结果。探测可能需要一些时间，请勿重复提交。";
    else if (status.last_probe_error) { value = `最近探测未完成：${status.last_probe_error}`; level = "danger"; }
    else if (status.nodes.length && !status.last_round) value = "尚无已完成的探测。节点保持未探测状态，可手动执行一次探测。";
    else {
      const limit = Math.max(90000, (Number(status.interval || 60) * 2 + Number(state.config?.timeout_seconds || 10) * Math.max(status.nodes.length, 1) * 2 + 15) * 1000);
      const age = status.round_age == null ? Date.now() - state.roundObservedAt : status.round_age * 1000 + Date.now() - state.lastSuccessAt;
      if (status.last_round && age > limit) {
        value = "最近探测时间长时间未更新，当前健康判定可能已过期。请检查日志或手动探测。";
        level = "warning";
      }
    }
    $("probeNotice").hidden = !value;
    text("probeNotice", value);
    tone($("probeNotice"), level);
  }
  function renderInitialFailure() {
    text("curTarget", "暂不可用"); text("lastRound", "未取得状态");
    for (const [bodyId, columns] of [["overviewNodeBody", 4], ["nodeBody", 5]]) setEmptyTable($(bodyId), columns, "无法加载节点状态", "请检查连接后，使用上方的刷新状态重试。");
    for (const id of ["recentLogBody", "logBody"]) $(id).replaceChildren(make("li", "empty-text", "尚未取得日志"));
  }

  function markDirty(form, dirty = true) {
    if (dirty) state.dirty.add(form.id); else state.dirty.delete(form.id);
    const indicator = form.querySelector(".unsaved-badge");
    if (indicator) indicator.hidden = !dirty;
  }
  function applyConfig(config, forceForm = "") {
    if (!config || typeof config !== "object") return;
    if (state.config && currentConfigKey(state.config) !== currentConfigKey(config)) state.cfTest = null;
    state.config = config;
    document.querySelectorAll("[data-config-form]").forEach((form) => {
      const force = form.id === forceForm;
      if (!force && (state.dirty.has(form.id) || form.contains(document.activeElement))) return;
      fillForm(form, config);
      if (force) markDirty(form, false);
    });
    const allowed = config.record_type === "A";
    $("roundRobinLabel").dataset.available = allowed ? "true" : "false";
    text("recordModeHint", allowed ? "多 A 记录仅管理本服务创建的记录；外部已有 A 记录会保留，不会自动接管或删除。DNS 缓存可能延迟实际流量变化。" : "当前已保存的主域名使用 CNAME；如需多 A 记录轮询，请先到“域名与连接”保存 A 记录类型。DNS 缓存可能延迟实际流量变化。");
    text("tokenHelp", config.has_token ? "服务端已保存 Token。此处留空保留原值；不会回填密钥或掩码。" : "服务端尚未配置 Token，请填写具有对应站点 DNS 权限的新 Token。");
    $("cfgToken").placeholder = config.has_token ? "已配置 · 留空保留原 Token" : "请输入新的 Cloudflare API Token";
    $("autoStart").required = $("autoWindowEnabled").checked;
    $("autoEnd").required = $("autoWindowEnabled").checked;
    syncInteractivity();
  }
  function fillForm(form, config) {
    const value = (id, data) => { $(id).value = String(data ?? ""); };
    if (form.id === "modeForm") {
      form.querySelectorAll('input[name="mode"]').forEach((input) => { input.checked = input.value === config.mode; });
    } else if (form.id === "probeForm") {
      value("cfgInterval", config.interval_seconds); value("cfgTimeout", config.timeout_seconds);
      value("cfgRecovery", config.recovery_success_threshold ?? 20);
      value("cfgDisabledInterval", config.disabled_probe_interval_seconds ?? 300);
      value("cfgThreshold", config.fail_threshold); value("cfgDecision", config.decision_mode); value("cfgApiUrl", config.api_url);
    } else if (form.id === "autoForm") {
      $("autoWindowEnabled").checked = config.auto_window?.enabled === true;
      value("autoStart", config.auto_window?.start || "00:00"); value("autoEnd", config.auto_window?.end || "23:59");
      value("autoCooldown", config.cooldown_minutes ?? 0); value("cfgSlice", config.slice_seconds); $("cfgDryRun").checked = config.dry_run === true;
    } else if (form.id === "domainForm") {
      value("cfgRecord", config.record_name); value("cfgType", config.record_type); value("cfgZone", config.zone_id); value("cfgTtl", config.record_ttl);
      $("cfgToken").value = "";
    }
    form.querySelectorAll("input,select").forEach((input) => input.setCustomValidity(""));
  }

  function hasProbe(node) { return !!node.last_check && typeof node.healthy === "boolean"; }
  function health(node) {
    if (!hasProbe(node)) return ["未探测", "neutral"];
    return node.healthy === true ? ["正常", "success"] : ["异常", "danger"];
  }
  function probeValue(probe) {
    if (probe?.status === "skipped") return ["已跳过", "neutral"];
    if (!probe || !probe.status || !["ok", "fail", "unknown"].includes(probe.status)) return ["未探测", "neutral"];
    if (probe.status === "fail") return ["失败", "danger"];
    if (probe.status === "unknown") return ["未确认", "warning"];
    const latency = Number(probe.latency);
    return [probe.latency !== null && probe.latency !== undefined && Number.isFinite(latency) && latency >= 0 ? `${latency} ms` : "成功", "success"];
  }
  function makeProbeLine(label) {
    const line = make("div", "probe-line");
    const labelElement = make("span", "probe-label", label);
    const valueElement = make("span", "probe-value", "未探测");
    line.append(labelElement, valueElement);
    line._value = valueElement;
    return line;
  }
  function updateProbeLine(line, probe, type) {
    const [value, level] = probeValue(probe);
    text(line._value, value); tone(line, level);
    line.title = probe?.error ? `${type === "ICMP" ? "国内探测" : "TCP 探测"}：${probe.error}` : `${type}：${value}`;
  }
  function nodeSync(node, status) {
    if (status.mode === "round_robin") {
      const value = node.sync && node.sync !== "-" ? node.sync : "等待同步";
      const levels = { "已同步": "success", "待同步": "warning", "待摘除": "warning", "保留外部记录": "warning", "模拟（未写 DNS）": "accent", "已禁用（仍有记录）": "warning" };
      return [value, levels[value] || "neutral"];
    }
    if (node.current === true && status.cf_loaded !== false) return [status.cf_stale ? "上次解析" : "当前解析", "accent"];
    if (status.mode === "failover" && status.nodes.find(n => n.enabled) === node) return ["主节点", "neutral"];
    if (status.mode === "weighted" && node.enabled) return ["参与轮换", "neutral"];
    return [node.enabled === false ? "不参与自动" : "备用节点", "neutral"];
  }
  function renderRoute(s, active, healthyCount) {
    const primary = active[0], current = s.nodes.find(n => n.current);
    const recovery = s.config.recovery_success_threshold ?? 20;
    const progress = $("routeProgress"); progress.hidden = true;
    let title = MODE_LABEL[s.mode], detail = "", level = "neutral";
    if (!active.length) { title = "没有参与调度的节点"; detail = "请在节点管理中启用节点。"; level = "warning"; }
    else if (!s.cf_loaded || s.cf_stale || s.cf_error) { title = "解析待确认"; detail = "请检查 Cloudflare 连接和最近读取时间。"; level = "warning"; }
    else if (!healthyCount) { title = "暂无已确认健康的候选节点"; detail = "保留当前解析，等待探测恢复。"; level = "warning"; }
    else if (s.mode === "round_robin") { detail = `${healthyCount} 个健康节点 · ${s.unmanaged_records?.length || 0} 条外部记录保留`; }
    else if (!current || current.enabled === false) { title = "当前解析不在启用列表"; detail = "允许调度时将重新选择健康节点。"; level = "warning"; }
    else if (current.healthy === false) { title = `当前节点连续失败 ${current.fail} 轮`; detail = current.fail >= s.threshold ? "已达到切换阈值，请核对调度状态。" : `切换阈值为 ${s.threshold} 轮，等待复测。`; level = "warning"; }
    else if (!hasProbe(current)) { title = "当前解析待探测"; detail = "等待节点返回结果。"; }
    else if (s.mode === "failover") {
      title = `${current === primary ? "主节点" : "备用节点"} · ${current.name || current.target}`;
      if (current === primary) { detail = `健康备用 ${healthyCount - 1} 个　·　连续失败 ${s.threshold} 轮切换　·　连续健康 ${recovery} 轮回切`; level = healthyCount > 1 ? "success" : "warning"; }
      else {
        const count = Math.min(primary.succ || 0, recovery);
        detail = `主节点 ${primary.name || primary.target} 连续健康 ${count} / ${recovery} 轮${count >= recovery ? "，已达到回切阈值" : ""}`;
        progress.max = recovery; progress.value = count; progress.hidden = false;
      }
    } else detail = `当前权重 ${current.weight}　·　每个时间片 ${s.config.slice_seconds} 秒`;
    text("routeTitle", title); text("routeDetail", detail); tone($("routeStrip"), level); $("routeStrip").hidden = false;
  }
  function renderStatus() {
    const s = state.status, c = state.config, nodes = s.nodes;
    const active = nodes.filter(n => n.enabled !== false), checked = active.filter(hasProbe);
    const healthyCount = checked.filter((node) => node.healthy === true).length;
    const abnormalCount = checked.filter((node) => node.healthy === false).length;
    text("headerDomain", s.record_name || "尚未配置主域名");
    const curEl = $("curTarget");
    const curLabel = s.current || (s.cf_loaded === false ? "尚未读取解析" : "暂无解析目标");
    const heroDot = make("span", "hero-live-dot");
    heroDot.dataset.tone = s.cf_loaded !== true ? "neutral" : s.cf_stale ? "warning" : "success";
    curEl.replaceChildren(heroDot, document.createTextNode(curLabel));
    const rrIps = s.mode === "round_robin" && Array.isArray(s.dns_records) ? s.dns_records.filter((r) => r.type === "A" && r.content).map((r) => r.content) : [];
    const ctxEl = $("currentContext");
    if (s.cf_loaded === true && !s.cf_stale && rrIps.length) {
      const wrap = make("span", "hero-ip-list");
      for (const ip of rrIps) {
        const pill = make("button", "hero-ip-pill");
        pill.type = "button";
        pill.title = "点击复制 IPv4";
        const dot = make("span", "hero-ip-dot");
        const txt = make("span", "", ip);
        pill.append(dot, txt);
        pill.addEventListener("click", async () => {
          try {
            if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(ip);
            pill.classList.add("is-copied");
            text(txt, `${ip} ✓`);
            window.setTimeout(() => { pill.classList.remove("is-copied"); text(txt, ip); }, 1300);
          } catch {}
        });
        wrap.append(pill);
      }
      ctxEl.replaceChildren(wrap);
    } else {
      text("currentContext", s.cf_loaded === true ? (s.cf_stale ? "上次读取的解析 · 信息待更新" : `Cloudflare 已读取 · ${s.record_type || "DNS"} 记录`) : "尚未确认 Cloudflare 的实际解析");
    }
    const healthElement = $("healthSummary");
    healthElement.replaceChildren(document.createTextNode(checked.length ? String(healthyCount) : "—"), make("span", "metric-unit", ` / ${active.length}`));
    tone(healthElement, !checked.length ? "neutral" : healthyCount < active.length ? "warning" : "success");
    text("healthContext", !nodes.length ? "暂无节点，请先添加探测目标" : `${abnormalCount} 异常 · ${active.length - checked.length} 待测 · ${nodes.length - active.length} 停用`);
    renderRoute(s, active, healthyCount);
    const gate = !s.auto_switch ? "已暂停" : s.in_window === false ? "时段外" : s.cooldown_remaining > 0 ? "冷却中" : s.dry_run ? "演练中" : "已开启";
    text("autoState", gate);
    tone($("autoState"), gate === "已开启" ? "success" : "warning");
    $("autoSwitch").setAttribute("aria-checked", String(s.auto_switch === true));
    text("autoContext", !s.auto_switch ? "仅监测健康，不自动更改解析" : gate === "冷却中" ? `剩余约 ${s.cooldown_remaining} 秒` : c.auto_window?.enabled ? `生效时间 ${c.auto_window.start} — ${c.auto_window.end}` : s.dry_run ? "不写入 DNS 变更" : "全天允许自动调度");
    text("lastRound", s.last_round ? String(s.last_round).slice(11) || s.last_round : "尚未探测");
    text("roundContext", s.probing === true || state.pendingProbe ? "正在执行新一轮探测…" : s.last_round ? `${String(s.last_round).slice(0, 10)} · 服务器时间` : "等待首轮探测完成");
    $("dryBadge").hidden = s.dry_run !== true;
    for (const id of ["navNodeCount", "overviewNodeCount", "nodeCount"]) text(id, nodes.length);
    text("modeSummary", MODE_LABEL[s.mode] || "未知模式"); text("intervalSummary", `${s.interval} 秒 / 轮`);
    text("thresholdSummary", `${s.threshold} 次`); text("decisionSummary", DECISION_LABEL[s.decision_mode] || s.decision_mode || "未配置");
    text("windowSummary", c.auto_window?.enabled ? `${c.auto_window.start} — ${c.auto_window.end}` : "全天");
    text("cooldownSummary", Number(c.cooldown_minutes) > 0 ? `${c.cooldown_minutes} 分钟` : "不限制");
    text("modeHint", s.mode === "weighted" ? "按权重分配 DNS 解析时间片；实际流量受 DNS 缓存影响。" : s.mode === "round_robin" ? "健康节点组成多 A 记录地址集合；仅管理本服务创建的记录。" : "按列表顺序选择健康备用节点；↑ ↓ 调整主备优先级。");
    text("appVersion", s.version ? `版本 ${s.version}` : "桃花酱出品");
    $("cfErrorNotice").hidden = !s.cf_error;
    text("cfErrorText", s.cf_error || "");
    renderCfSummary(); renderExtraNotices();
    renderTrendChart();
    renderNodes($("overviewNodeBody"), nodes, overviewRows, makeOverviewRow, updateOverviewRow, 4);
    renderNodes($("nodeBody"), nodes, managementRows, makeManagementRow, updateManagementRow, 5);
    filterNodes(); renderLogs(); renderFreshness();
  }
  function renderCfSummary() {
    const s = state.status;
    if ((s.cf_error || s.cf_stale === true) && state.cfTest && !state.cfTest.error) state.cfTest = null;
    let title, description;
    if (s.cf_error) { title = "Cloudflare 连接异常"; description = "检查域名配置、凭据与服务日志"; }
    else if (!s.has_token || !state.config.zone_id) { title = "Cloudflare 尚未配置"; description = "请补全主域名与访问凭据"; }
    else if (s.cf_loaded === true && !s.cf_stale) { title = "Cloudflare 已读取"; description = s.cf_observed_at ? `读取时间 ${s.cf_observed_at}` : "已取得实际 DNS 记录"; }
    else if (s.cf_loaded === true && s.cf_stale) { title = "Cloudflare 信息待更新"; description = "当前显示上次读取的解析记录"; }
    else { title = "Cloudflare 已配置"; description = "尚未确认连接，请手动测试"; }
    text("cfBadge", title); text("cfSummary", description);
    if (!state.cfTest) {
      text("cfTestTitle", s.cf_error ? "连接存在异常" : s.cf_loaded === true ? s.cf_stale ? "上次读取的信息已过期" : "已读取实际解析" : "尚未测试连接");
      text("cfTestDescription", s.cf_error ? "请检查配置，并手动重试连接检查。" : s.cf_observed_at ? `最近读取：${s.cf_observed_at}（服务器时间）` : "保存配置后，可检查 Token 权限和主域名记录是否可读取。");
      tone($("cfTestMarker"), s.cf_error ? "danger" : s.cf_loaded === true && !s.cf_stale ? "success" : "neutral");
      $("cfTestResult").hidden = true;
    }
  }
  function extraNotice(id, value, level = "warning") {
    let item = $(id);
    if (!item) {
      item = make("div", "notice"); item.id = id; item.setAttribute("role", "status");
      $("operationNotice").before(item);
    }
    item.hidden = !value; text(item, value); tone(item, level);
  }
  function renderExtraNotices() {
    const s = state.status;
    const external = Array.isArray(s.unmanaged_records) ? s.unmanaged_records : [];
    extraNotice("unmanagedNotice", s.mode === "round_robin" && external.length ? `保留 ${external.length} 条外部 A 记录：${external.join("、")}。这些记录不由本服务自动摘除；异常地址可能仍被解析。` : "");
    const simulation = s.simulation;
    const hasSimulation = simulation && typeof simulation === "object" && Object.keys(simulation).length;
    const target = hasSimulation ? simulation.current || (Array.isArray(simulation.ips) ? simulation.ips.join("、") || "保留现有记录" : "") : "";
    extraNotice("simulationNotice", s.dry_run === true && hasSimulation ? `最近演练：${target || "已计算调度方案"}${simulation.at ? `（${simulation.at}）` : ""}。仅为模拟结果，上方仍展示实际解析。` : "", "neutral");
    extraNotice("cfStaleNotice", s.cf_stale === true && s.cf_loaded === true && !s.cf_error ? `Cloudflare 解析信息待更新${s.cf_observed_at ? `，最近读取于 ${s.cf_observed_at}` : ""}。可到“域名与连接”手动检查。` : "");
  }

  function setEmptyTable(body, columns, title, description = "") {
    const row = make("tr", "placeholder-row"), cell = make("td"), content = make("div", "empty-state");
    cell.colSpan = columns; content.append(make("p", "", title));
    if (description) content.append(make("p", "field-help", description));
    if (state.status?.nodes?.length === 0) {
      const add = button("添加第一个节点", "add", "button primary");
      add.addEventListener("click", () => openNodeDialog()); content.append(add);
    }
    cell.append(content); row.append(cell); body.replaceChildren(row);
  }
  function renderNodes(body, nodes, map, create, update, columns) {
    const targets = new Set(nodes.map((node) => node.target));
    for (const [target, row] of map) if (!targets.has(target)) { row.remove(); map.delete(target); }
    if (!nodes.length) { setEmptyTable(body, columns, "还没有节点", "添加域名或 IPv4 地址后，才能查看探测结果与配置调度。"); return; }
    body.querySelector(".placeholder-row")?.remove();
    nodes.forEach((node, index) => {
      let row = map.get(node.target);
      if (!row) { row = create(); row.dataset.target = node.target; map.set(node.target, row); }
      row._node = node;
      update(row, node, index);
      if (body.children[index] !== row) body.insertBefore(row, body.children[index] || null);
    });
  }
  function makeOverviewRow() {
    const row = make("tr");
    const identity = make("td"), statusCell = make("td"), probes = make("td"), syncCell = make("td");
    const nameWrap = make("div", "node-name-line"), lamp = make("span", "node-lamp"), name = make("div", "node-name");
    nameWrap.append(lamp, name);
    const metaLine = make("div", "node-meta-line"), target = make("div", "node-target");
    const ipChip = make("button", "node-ip-chip"); ipChip.type = "button"; ipChip.title = "点击复制当前解析的 IPv4";
    ipChip.addEventListener("click", async () => {
      const ip = ipChip.dataset.ip || "";
      if (!ip) return;
      try {
        if (navigator.clipboard?.writeText) await navigator.clipboard.writeText(ip);
        ipChip.classList.add("is-copied");
        text(ipChip, `${ip} ✓`);
        window.setTimeout(() => { ipChip.classList.remove("is-copied"); if (ipChip.dataset.ip === ip) text(ipChip, ip); }, 1400);
      } catch {}
    });
    metaLine.append(target, ipChip);
    const verdict = badge("未探测");
    const apiLine = makeProbeLine("ICMP"), tcpLine = makeProbeLine("TCP"), sync = badge("待确认"), note = make("div", "node-status-note");
    const sparkRow = make("div", "node-spark-row"), sparkBars = make("span", "node-spark-bars"), uptime = make("span", "node-uptime");
    sparkRow.append(sparkBars, uptime); sparkRow.hidden = true;
    identity.append(nameWrap, metaLine, sparkRow); statusCell.append(verdict); probes.append(apiLine, tcpLine); syncCell.append(sync, note);
    row.append(identity, statusCell, probes, syncCell);
    row._refs = { lamp, name, target, ipChip, sparkRow, sparkBars, uptime, verdict, apiLine, tcpLine, sync, note };
    return row;
  }
  function updateOverviewRow(row, node) {
    const r = row._refs, s = state.status;
    const isDown = hasProbe(node) && node.healthy === false;
    const apiBad = node.api?.status && node.api.status !== "ok";
    const tcpBad = node.tcp?.status && node.tcp.status !== "ok";
    const lampState = !hasProbe(node) ? "idle" : isDown ? "down" : (apiBad || tcpBad) ? "warn" : "ok";
    r.lamp.dataset.lamp = lampState;
    r.lamp.title = lampState === "down" ? "故障 / 离线" : lampState === "warn" ? "单边探测异常" : lampState === "ok" ? "在线正常" : "等待探测";
    row.classList.toggle("is-down", isDown);
    row.classList.toggle("is-current", !isDown && node.current === true && s.cf_loaded && !s.cf_stale);
    text(r.name, node.name || node.target); text(r.target, node.target);
    const ipStr = node.ip ? String(node.ip) : "";
    r.ipChip.dataset.ip = ipStr;
    r.ipChip.classList.toggle("is-empty", !ipStr);
    if (!r.ipChip.classList.contains("is-copied")) text(r.ipChip, ipStr || "待解析 IPv4");
    const [value, level] = health(node); text(r.verdict, value); tone(r.verdict, level);
    updateProbeLine(r.apiLine, node.api, "ICMP"); updateProbeLine(r.tcpLine, node.tcp, "TCP");
    const [sync, syncLevel] = nodeSync(node, s); text(r.sync, sync); tone(r.sync, syncLevel);
    text(r.note, node.last_check ? `${String(node.last_check).slice(11)} 探测` : "暂无完成时间");
    renderNodeSpark(r, node);
  }
  function makeManagementRow() {
    const row = make("tr");
    const identity = make("td"), healthCell = make("td"), enabledCell = make("td"), weightCell = make("td"), actionsCell = make("td");
    const name = make("div", "node-name"), index = make("span", "node-index"), nameValue = make("span");
    const target = make("div", "node-target"), ip = make("div", "node-ip");
    name.append(index, nameValue); identity.append(name, target, ip);
    const healthBox = make("div", "node-health"), verdict = badge("未探测"), probeBox = make("div");
    const apiLine = makeProbeLine("ICMP"), tcpLine = makeProbeLine("TCP"), note = make("div", "node-status-note");
    probeBox.append(apiLine, tcpLine);
    const details = make("details", "probe-details"), detailsSummary = make("summary", "", "查看探测错误"), errors = make("p");
    details.append(detailsSummary, errors); healthBox.append(verdict, probeBox, note, details); healthCell.append(healthBox);
    const enabled = button("参与", "enabled", "node-enabled-button"); enabled.setAttribute("aria-pressed", "false"); enabledCell.append(enabled);
    const weight = make("div", "weight-value"), weightLabel = make("div", "weight-label"); weightCell.append(weight, weightLabel);
    const actions = make("div", "node-actions"), switchButton = button("切换", "switch"), edit = button("编辑", "edit");
    delete edit.dataset.write;
    const order = make("span", "node-order-actions"), up = button("↑", "up", "button order-button"), down = button("↓", "down", "button order-button");
    const remove = button("删除", "delete", "button small danger"); order.append(up, down); actions.append(switchButton, edit, order, remove); actionsCell.append(actions);
    row.append(identity, healthCell, enabledCell, weightCell, actionsCell);
    row._refs = { index, nameValue, target, ip, verdict, apiLine, tcpLine, note, details, errors, enabled, weight, weightLabel, switchButton, edit, up, down, remove };
    enabled.addEventListener("click", () => toggleNode(row._node, enabled));
    switchButton.addEventListener("click", () => switchNode(row._node, switchButton));
    edit.addEventListener("click", () => openNodeDialog(row._node));
    up.addEventListener("click", () => moveNode(row._node, -1, up)); down.addEventListener("click", () => moveNode(row._node, 1, down));
    remove.addEventListener("click", () => deleteNode(row._node, remove));
    return row;
  }
  function updateManagementRow(row, node, index) {
    const r = row._refs, s = state.status;
    text(r.index, String(index + 1).padStart(2, "0")); text(r.nameValue, node.name || node.target);
    text(r.target, `${node.target}:${node.port}`); text(r.ip, node.ip ? `解析 IP · ${node.ip}` : "解析 IP · 暂无结果");
    const [value, level] = health(node); text(r.verdict, value); tone(r.verdict, level);
    updateProbeLine(r.apiLine, node.api, "ICMP"); updateProbeLine(r.tcpLine, node.tcp, "TCP");
    const [sync] = nodeSync(node, s);
    text(r.note, `${s.mode === "round_robin" || node.current ? `${sync} · ` : ""}${node.last_check || "尚未完成探测"}${Number(node.fail) > 0 ? ` · 连续失败 ${node.fail} 次` : ""}`);
    const errors = [];
    if (node.api?.error && node.api.status !== "skipped") errors.push(`国内探测${node.api.status === "fail" ? "失败" : "未确认"}：${node.api.error}`);
    if (node.tcp?.error) errors.push(`TCP 探测${node.tcp.status === "fail" ? "失败" : "未确认"}：${node.tcp.error}`);
    text(r.errors, errors.join("\n")); r.details.hidden = !errors.length;
    text(r.enabled, node.enabled === false ? "已停用" : "参与中"); r.enabled.setAttribute("aria-pressed", String(node.enabled !== false));
    r.enabled.setAttribute("aria-label", `${node.name || node.target}：${node.enabled === false ? "启用参与自动调度" : "停用参与自动调度"}`);
    text(r.weight, node.weight ?? 1); text(r.weightLabel, s.mode === "weighted" ? "生效中" : "当前模式不使用");
    r.switchButton.hidden = s.mode === "round_robin";
    text(r.switchButton, node.current === true && s.cf_loaded !== false ? "当前" : "切换");
    setUnavailable(r.switchButton, node.current === true && s.cf_loaded !== false);
    row.classList.toggle("is-current", node.current === true && s.mode !== "round_robin" && s.cf_loaded !== false);
    r.switchButton.setAttribute("aria-label", `手动切换到 ${node.name || node.target}`);
    r.edit.setAttribute("aria-label", `编辑 ${node.name || node.target}`); r.edit.disabled = state.busy;
    r.up.setAttribute("aria-label", `上移 ${node.name || node.target}`); r.down.setAttribute("aria-label", `下移 ${node.name || node.target}`);
    r.remove.setAttribute("aria-label", `删除 ${node.name || node.target}`);
    setUnavailable(r.up, index === 0); setUnavailable(r.down, index === s.nodes.length - 1);
  }

  function filterNodes() {
    if (!state.status) return;
    const query = $("nodeSearch").value.trim().toLowerCase(), filter = $("nodeFilter").value;
    const limited = !!query || filter !== "all";
    let matched = 0;
    state.status.nodes.forEach((n, i) => {
      const row = managementRows.get(n.target);
      const include = { all: true, current: n.current, issue: !hasProbe(n) || !n.healthy, enabled: n.enabled, disabled: !n.enabled }[filter];
      row.hidden = !include || ![n.name, n.target, n.ip].some(v => String(v || "").toLowerCase().includes(query));
      if (!row.hidden) matched++;
      setUnavailable(row._refs.up, limited || i === 0);
      setUnavailable(row._refs.down, limited || i === state.status.nodes.length - 1);
    });
    $("clearFilter").hidden = !limited;
    text("nodeMatches", limited ? `${matched ? `匹配 ${matched} 个节点` : "没有匹配节点"} · 清空筛选后可排序` : `共 ${matched} 个节点`);
    syncInteractivity();
  }
  $("nodeSearch").addEventListener("input", filterNodes);
  $("nodeFilter").addEventListener("change", filterNodes);
  $("clearFilter").addEventListener("click", () => { $("nodeSearch").value = ""; $("nodeFilter").value = "all"; filterNodes(); $("nodeSearch").focus(); });
  function makeLog(log) {
    const level = log.level === "error" ? "danger" : log.level === "warn" || log.level === "warning" ? "warning" : "neutral";
    const labels = { error: "错误", warn: "警告", warning: "警告", info: "信息", debug: "调试" };
    const item = make("li", "activity-item"), time = make("time", "activity-time", log.ts || "时间未知");
    const type = make("span", "activity-level", labels[log.level] || "记录"), value = make("span", "activity-message", log.msg ?? "");
    tone(item, level); tone(type, level); item.append(time, type, value); return item;
  }
  function renderLogs() {
    const logs = Array.isArray(state.status?.logs) ? state.status.logs : [];
    const filter = $("logFilter").value;
    const q = ($("logSearch")?.value || "").trim().toLowerCase();
    const filtered = logs.filter((log) => {
      const levelOk = filter === "all" || log.level === filter || (filter === "warn" && log.level === "warning");
      if (!levelOk) return false;
      if (!q) return true;
      return `${log.ts || ""} ${log.msg || ""}`.toLowerCase().includes(q);
    });
    text("logCount", (filter === "all" && !q) ? `${logs.length} 条` : `${filtered.length} / ${logs.length} 条`);
    const signature = JSON.stringify([filter, q, logs]);
    if (signature !== state.logSignature) {
      const scrollTop = $("logBody").scrollTop;
      $("logBody").replaceChildren(...(filtered.length ? filtered.map(makeLog) : [make("li", "empty-text", logs.length ? "没有符合筛选条件的日志" : "暂无运行日志")]));
      $("logBody").scrollTop = scrollTop; state.logSignature = signature;
    }
    const recent = logs.slice(0, 5), recentSignature = JSON.stringify(recent);
    if (recentSignature !== state.recentLogSignature) {
      $("recentLogBody").replaceChildren(...(recent.length ? recent.map(makeLog) : [make("li", "empty-text", "暂无运行日志")])); state.recentLogSignature = recentSignature;
    }
  }

  let confirmationPending = false;
  async function confirmAction(title, description, accept = "确认操作") {
    if (confirmationPending || state.busy) return false;
    confirmationPending = true;
    const dialog = $("confirmDialog");
    text("confirmTitle", title); text("confirmDescription", description); text("confirmAccept", accept);
    dialog.returnValue = "cancel";
    return new Promise((resolve) => {
      dialog.addEventListener("close", () => { confirmationPending = false; resolve(dialog.returnValue === "confirm"); }, { once: true });
      dialog.showModal();
    });
  }
  async function mutate({ endpoint, payload = {}, method = "POST", trigger, msgId, success, onSuccess, onError, sessionAction = false }) {
    if (state.busy || state.redirecting) return false;
    if (!sessionAction && !canWrite()) {
      if (msgId) message(msgId, "状态暂不可确认，请刷新连接后重试。", "danger");
      else announce("状态暂不可确认，请刷新连接后重试。", "warning");
      return false;
    }
    state.busy = true; stopPolling(true); setButtonBusy(trigger, true);
    if (msgId) message(msgId, "正在提交，请稍候…");
    syncInteractivity();
    try {
      const result = await api(endpoint, { method, payload });
      if (onSuccess) await onSuccess(result);
      if (success) {
        const value = typeof success === "function" ? success(result) : success;
        if (msgId) message(msgId, value, "success"); else announce(value);
      }
      return true;
    } catch (error) {
      if (!state.redirecting) {
        if (msgId) message(msgId, error.message, "danger"); else announce(error.message, "danger");
        if (onError) onError(error);
        if (error.uncertain) state.statusError = "上次操作结果未获确认，请刷新状态核对。";
      }
      return false;
    } finally {
      setButtonBusy(trigger, false); state.busy = false;
      renderFreshness(); syncInteractivity();
      if (!state.redirecting) {
        if (state.fetching) schedulePoll(); else void loadStatus();
      }
    }
  }

  function normalizeHost(value) {
    const source = value.trim().replace(/\.$/, "");
    if (!source || source.length > 253 || /[\s/:\\?#@<>"'\[\]]/.test(source)) return null;
    let host;
    try { host = new URL(`http://${source}`).hostname.toLowerCase(); } catch { return null; }
    if (/^[0-9.]+$/.test(source)) {
      const parts = source.split(".");
      return parts.length === 4 && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255) ? parts.map(Number).join(".") : null;
    }
    if (host.length > 253 || !host.split(".").every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part))) return null;
    return host;
  }
  function validateHost(id, allowIp = true) {
    const input = $(id), host = normalizeHost(input.value);
    const valid = !!host && (allowIp || !/^\d+\.\d+\.\d+\.\d+$/.test(host));
    input.setCustomValidity(valid ? "" : allowIp ? "请填写有效的域名或 IPv4 地址，不含协议、端口与路径。" : "请填写有效的主域名，不含协议、端口与路径。");
    return valid ? host : null;
  }
  function number(id) { return Number($(id).value); }
  function formTrigger(event) { return event.submitter || event.target?.querySelector('button[type="submit"]'); }
  async function saveSettings(formId, payload, msgId, trigger, confirmation) {
    if (confirmation && !await confirmAction(...confirmation)) return;
    await mutate({ endpoint: "/api/config", payload, trigger, msgId, success: "已保存，后续操作使用新配置。", onSuccess(result) {
      if (result.config) applyConfig(result.config, formId);
      else markDirty($(formId), false);
      if (formId === "domainForm") { $("cfgToken").value = ""; state.cfTest = null; }
    } });
  }
  function openNodeDialog(node = null) {
    if (state.busy) return;
    state.editingTarget = node ? node.target : null; state.nodeDirty = false;
    $("nodeForm").reset();
    $("nodeTarget").readOnly = !!node;
    $("nodeName").value = node?.name || ""; $("nodeTarget").value = node?.target || "";
    $("nodePort").value = node?.port ?? 443; $("nodeWeight").value = node?.weight ?? 1; $("nodeEnabled").checked = node?.enabled !== false;
    $("nodeTarget").setCustomValidity("");
    text("nodeDialogTitle", node ? "编辑节点" : "添加节点"); text("saveNodeButton", node ? "保存节点" : "添加节点");
    text("nodeDialogDescription", node ? "修改名称、端口、权重与参与状态。目标地址作为节点标识，编辑时不可更改。" : "添加用于健康探测和解析调度的域名或 IPv4 地址。");
    text("nodeTargetHelp", node ? "目标地址不可修改。如需更换目标，请添加新节点。" : "填写域名或 IPv4 地址，不含协议、端口和路径。");
    message("nodeMsg", ""); $("nodeDialog").showModal(); $("nodeName").focus(); syncInteractivity();
  }
  async function switchNode(node, trigger) {
    const disabledNote = node.enabled === false ? "该节点已停用，自动调度可能在下一轮切走。\n" : state.status.auto_switch && state.status.mode === "failover" && node !== state.status.nodes.find(n => n.enabled) ? "主节点达到恢复阈值后可能自动回切。如需保持手动选择，请先暂停自动切换。\n" : "";
    const healthNote = node.healthy !== true || !hasProbe(node) ? "该节点尚未确认健康，请留意切换风险。\n" : "";
    const dry = state.status.dry_run === true;
    if (!await confirmAction(dry ? "模拟切换解析？" : "手动切换解析？", `${disabledNote}${healthNote}${dry ? "演练将模拟切换，不会写入 Cloudflare。" : "将向 Cloudflare 提交主域名解析变更，实际生效时间受 DNS 缓存影响。"}\n目标：${node.name || node.target}（${node.target}）`, dry ? "确认演练" : "确认切换")) return;
    await mutate({ endpoint: "/api/switch", payload: { target: node.target }, trigger,
      success: (result) => result.simulated === true ? "已记录模拟切换，实际 DNS 未更改。" : "服务端已确认解析切换，请留意 DNS 缓存的生效时间。" });
  }
  async function deleteNode(node, trigger) {
    if (!await confirmAction("删除这个节点？", `将移除 ${node.name || node.target}（${node.target}）的节点配置。${node.current ? "该节点当前仍在解析中；删除配置不代表 DNS 已切走。" : "已有 DNS 记录将按服务端调度规则处理。"}\n此操作无法直接撤销。`, "确认删除")) return;
    await mutate({ endpoint: `/api/nodes?target=${encodeURIComponent(node.target)}`, method: "DELETE", trigger, success: "节点已删除。实际解析变化请以状态与日志为准。" });
  }
  async function toggleNode(node, trigger) {
    const enabled = node.enabled === false;
    if (!enabled && !await confirmAction("停用参与自动调度？", `${node.name || node.target} 将不再参与自动调度，仍可查看探测结果与手动切换。${node.current ? "\n当前解析不会仅因本次停用立即切走，请核对调度规则。" : ""}`, "确认停用")) return;
    await mutate({ endpoint: "/api/nodes/update", payload: { target: node.target, enabled }, trigger,
      success: enabled ? "节点已参与自动调度。" : "节点已停用参与自动调度。" });
  }
  async function moveNode(node, delta, trigger) {
    const order = state.status.nodes.map((item) => item.target), index = order.indexOf(node.target), next = index + delta;
    if (index < 0 || next < 0 || next >= order.length) return;
    [order[index], order[next]] = [order[next], order[index]];
    await mutate({ endpoint: "/api/nodes/reorder", payload: { order }, trigger, success: "节点顺序已保存。" });
  }

  function changeView(focus = false) {
    const requested = location.hash.slice(1), view = Object.hasOwn(VIEWS, requested) ? requested : "overview";
    if (requested === "mainContent") { $("mainContent").focus(); return; }
    const [title, description] = VIEWS[view];
    document.querySelectorAll("[data-view-panel]").forEach((panel) => { panel.hidden = panel.dataset.viewPanel !== view; });
    document.querySelectorAll("[data-nav]").forEach((link) => {
      const active = link.dataset.nav === view; link.classList.toggle("active", active);
      if (active) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
    });
    text("pageTitle", title); text("breadcrumbCurrent", title); text("pageDescription", description);
    document.title = `${title} · 桃花源 GTM`;
    if (focus) { $("pageTitle").tabIndex = -1; $("pageTitle").focus({ preventScroll: true }); window.scrollTo({ top: 0, behavior: "auto" }); }
  }

  document.querySelectorAll("[data-config-form]").forEach((form) => {
    for (const eventName of ["input", "change"]) form.addEventListener(eventName, () => markDirty(form));
    form.addEventListener("focusout", () => {
      window.setTimeout(() => { if (state.config && !state.dirty.has(form.id) && !form.contains(document.activeElement)) fillForm(form, state.config); }, 0);
    });
  });
  document.querySelectorAll("input,select").forEach((input) => input.addEventListener("input", () => input.setCustomValidity("")));
  $("pwdNew").addEventListener("input", () => $("pwdConfirm").setCustomValidity(""));
  document.querySelectorAll("[data-reset-form]").forEach((trigger) => trigger.addEventListener("click", () => {
    const form = $(trigger.dataset.resetForm); if (!state.config || state.busy) return;
    fillForm(form, state.config); markDirty(form, false);
    form.querySelector(".form-message")?.replaceChildren(); applyConfig(state.config); syncInteractivity();
  }));
  $("autoWindowEnabled").addEventListener("change", () => { $("autoStart").required = $("autoWindowEnabled").checked; $("autoEnd").required = $("autoWindowEnabled").checked; });
  $("modeForm").addEventListener("submit", async (event) => {
    event.preventDefault(); const selected = event.currentTarget.querySelector('input[name="mode"]:checked')?.value;
    if (!selected || !Object.hasOwn(MODE_LABEL, selected)) { message("modeMsg", "请选择一种调度模式。", "danger"); return; }
    if (selected === "round_robin" && state.config.record_type !== "A") { message("modeMsg", "多 A 记录轮询需要先保存 A 记录类型。", "danger"); return; }
    await saveSettings("modeForm", { mode: selected }, "modeMsg", formTrigger(event), selected !== state.config.mode ? ["更改调度模式？", `将使用“${MODE_LABEL[selected]}”。后续探测将按该规则执行调度，可能改变实际解析；已有 DNS 缓存不会立即消失。`, "确认保存"] : null);
  });
  $("probeForm").addEventListener("submit", async (event) => {
    event.preventDefault(); const input = $("cfgApiUrl"), url = input.value.trim();
    let valid = false;
    try { const parsed = new URL(url); valid = ["http:", "https:"].includes(parsed.protocol) && !parsed.username && !parsed.password && url.includes("{target}"); } catch { valid = false; }
    input.setCustomValidity(valid ? "" : "请填写有效的 HTTP / HTTPS 地址，并包含 {target} 占位符，地址中不能包含登录凭据。");
    if (!event.currentTarget.reportValidity()) return;
    await saveSettings("probeForm", { interval_seconds: number("cfgInterval"), timeout_seconds: number("cfgTimeout"), fail_threshold: number("cfgThreshold"),
      recovery_success_threshold: number("cfgRecovery"), disabled_probe_interval_seconds: number("cfgDisabledInterval"),
      decision_mode: $("cfgDecision").value, api_url: url }, "cfgMsg", formTrigger(event));
  });
  $("autoForm").addEventListener("submit", async (event) => {
    event.preventDefault(); if (!event.currentTarget.reportValidity()) return;
    const dry = $("cfgDryRun").checked;
    await saveSettings("autoForm", { auto_window: { enabled: $("autoWindowEnabled").checked, start: $("autoStart").value || "00:00", end: $("autoEnd").value || "23:59" }, cooldown_minutes: number("autoCooldown"), slice_seconds: number("cfgSlice"), dry_run: dry }, "autoMsg", formTrigger(event), state.config.dry_run === true && !dry ? ["结束演练模式？", "保存后，手动切换与允许执行的自动调度将向 Cloudflare 写入真实 DNS 变更。请确认节点与调度规则。", "确认结束演练"] : null);
  });
  $("domainForm").addEventListener("submit", async (event) => {
    event.preventDefault(); const host = validateHost("cfgRecord", false), token = $("cfgToken").value.trim(), ttl = number("cfgTtl");
    $("cfgTtl").setCustomValidity(ttl === 1 || (Number.isInteger(ttl) && ttl >= 60 && ttl <= 86400) ? "" : "TTL 请填写 1（自动），或 60 至 86400 秒。");
    const masked = token === state.config.api_token_masked || token === "已配置" || token.includes("*") || token.includes("...") || token.includes("…");
    $("cfgToken").setCustomValidity(token && masked ? "请填写新的完整 Token；保留原 Token 时请留空，不可提交掩码。" : "");
    if (!event.currentTarget.reportValidity() || !host) return;
    if (state.config.mode === "round_robin" && $("cfgType").value !== "A") { message("domainMsg", "当前使用多 A 记录模式，请先切换到主备或权重模式，再保存 CNAME。", "danger"); return; }
    const payload = { record_name: host, record_type: $("cfgType").value, zone_id: $("cfgZone").value.trim(), record_ttl: ttl };
    if (token) payload.api_token = token;
    await saveSettings("domainForm", payload, "domainMsg", formTrigger(event), ["保存主域名配置？", `将保存 ${host}（${payload.record_type}）及本表单的 Cloudflare 配置。后续探测和切换使用这些设置，可能影响该域名的解析。Token 留空时保留原值。`, "确认保存"]);
  });
  $("nodeForm").addEventListener("input", () => { state.nodeDirty = true; });
  $("nodeForm").addEventListener("change", () => { state.nodeDirty = true; });
  $("nodeForm").addEventListener("submit", async (event) => {
    event.preventDefault(); const target = state.editingTarget || validateHost("nodeTarget");
    if (!event.currentTarget.reportValidity() || !target) return;
    if (!state.editingTarget && state.status.nodes.some((node) => node.target.toLowerCase() === target.toLowerCase())) { message("nodeMsg", "这个目标已存在，请编辑现有节点。", "danger"); return; }
    const payload = { name: $("nodeName").value.trim() || target, target, port: number("nodePort"), weight: number("nodeWeight"), enabled: $("nodeEnabled").checked };
    const previous = state.status.nodes.find((node) => node.target === target);
    if (previous && previous.enabled !== false && payload.enabled === false && !await confirmAction("停用参与自动调度？", `${previous.name || target} 将退出自动调度，仍保留探测与手动切换。当前实际解析不会仅因本次修改立即切走。`, "确认停用并保存")) return;
    await mutate({ endpoint: state.editingTarget ? "/api/nodes/update" : "/api/nodes", payload, trigger: formTrigger(event), msgId: "nodeMsg", onSuccess() {
      state.nodeDirty = false; $("nodeDialog").close(); announce(state.editingTarget ? "节点配置已保存。" : "节点已添加，健康状态将在完成探测后显示。");
    } });
  });
  $("passwordForm").addEventListener("submit", async (event) => {
    event.preventDefault(); const old = $("pwdOld").value, next = $("pwdNew").value;
    $("pwdConfirm").setCustomValidity(next === $("pwdConfirm").value ? "" : "两次新密码输入不一致。");
    if (!event.currentTarget.reportValidity()) return;
    await mutate({ endpoint: "/api/password", payload: { old, new: next }, trigger: formTrigger(event), msgId: "pwdMsg", success: "密码已更新，其他旧会话已失效。请妥善保存新密码。", onSuccess() { $("passwordForm").reset(); } });
  });
  $("addNodeButton").addEventListener("click", () => openNodeDialog());
  $("autoSwitch").addEventListener("click", async () => {
    if (!state.status) return; const enabled = state.status.auto_switch !== true;
    if (!await confirmAction(enabled ? "开启自动切换？" : "暂停自动切换？", enabled ? "服务将按已保存的模式、时间窗和冷却规则自动调度。关闭演练模式时，允许执行的调度会写入真实 DNS 变更。" : "服务继续探测节点，但暂停自动更新 DNS 解析。仍可手动探测和切换。", enabled ? "确认开启" : "确认暂停")) return;
    await mutate({ endpoint: "/api/auto", payload: { enabled }, trigger: $("autoSwitch"), success: enabled ? "自动切换已开启。" : "自动切换已暂停。", onSuccess(result) {
      state.status.auto_switch = result.auto_switch === true; if (state.config) state.config.auto_switch = result.auto_switch === true; renderStatus();
    } });
  });
  $("probeButton").addEventListener("click", async () => {
    if (!state.status || state.status.probing === true || state.pendingProbe) return;
    if (state.status.auto_switch === true && state.status.dry_run !== true && !await confirmAction("立即探测节点？", "探测将按当前策略判定健康。自动切换已开启，探测结果可能触发真实 DNS 变更。", "开始探测")) return;
    await mutate({ endpoint: "/api/probe", trigger: $("probeButton"), success: "探测请求已受理，正在等待本轮结果。", onSuccess() { state.pendingProbe = { at: Date.now(), baseline: state.status.last_round, seen: false }; renderProbeNotice(); } });
  });
  $("testCFButton").addEventListener("click", async () => {
    await mutate({ endpoint: "/api/test_cf", trigger: $("testCFButton"), onSuccess(result) {
      state.cfTest = { key: currentConfigKey(state.config), result };
      text("cfTestTitle", "已确认连接可读取"); text("cfTestDescription", `服务端返回 ${Number(result.count) || 0} 条主域名记录。${state.dirty.has("domainForm") ? "本次使用已保存的配置，未提交表单修改。" : "此次检查没有更改 DNS。"}`); tone($("cfTestMarker"), "success");
      const content = [make("strong", "", `${Number(result.count) || 0} 条 DNS 记录`)];
      for (const record of Array.isArray(result.records) ? result.records : []) content.push(make("p", "", `${record.type || "未知类型"} · ${record.content || "空内容"} · TTL ${record.ttl === 1 ? "自动" : record.ttl ?? "未知"}`));
      $("cfTestResult").replaceChildren(...content); $("cfTestResult").hidden = false;
      announce("Cloudflare 连接检查完成，结果见连接检查卡片。");
    }, onError(error) { state.cfTest = { error: true }; text("cfTestTitle", "连接检查失败"); text("cfTestDescription", error.message); tone($("cfTestMarker"), "danger"); $("cfTestResult").hidden = true; } });
  });
  document.querySelectorAll("[data-logout]").forEach((trigger) => trigger.addEventListener("click", async () => {
    if ((state.dirty.size || state.nodeDirty) && !await confirmAction("退出当前会话？", "仍有未保存的修改。退出后需要重新登录，未提交的输入将丢失。", "确认退出")) return;
    await mutate({ endpoint: "/logout", trigger, sessionAction: true, onSuccess() { state.dirty.clear(); state.nodeDirty = false; state.redirecting = true; location.assign("/login"); } });
  }));
  document.querySelectorAll("[data-close-dialog]").forEach((trigger) => trigger.addEventListener("click", () => { if (!state.busy) $(trigger.dataset.closeDialog).close(); }));
  $("nodeDialog").addEventListener("cancel", (event) => { if (state.busy) event.preventDefault(); });
  $("nodeDialog").addEventListener("close", () => { state.nodeDirty = false; });
  $("logFilter").addEventListener("change", renderLogs);
  $("dismissOperation").addEventListener("click", () => { $("operationNotice").hidden = true; });
  $("refreshButton").addEventListener("click", () => { void loadStatus(); });
  $("retryButton").addEventListener("click", () => { void loadStatus(); });
  window.addEventListener("hashchange", () => changeView(true));
  window.addEventListener("offline", () => { renderFreshness(); });
  window.addEventListener("online", () => { renderFreshness(); void loadStatus(); });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) { stopPolling(true); clearInterval(state.ticker); state.ticker = null; }
    else { renderFreshness(); if (!state.ticker) state.ticker = window.setInterval(renderFreshness, 1000); void loadStatus(); }
  });
  window.addEventListener("beforeunload", (event) => {
    if (!state.redirecting && (state.dirty.size || state.nodeDirty)) { event.preventDefault(); event.returnValue = ""; }
  });
  const pingApiInstaller = new URL("/tools/install-ping-api.sh", location.origin).href;
  $("pingApiInstallCommand").value = `curl -fsSL --retry 2 '${pingApiInstaller}' -o /tmp/cf-gtm-ping-api-install.sh && bash /tmp/cf-gtm-ping-api-install.sh`;
  $("copyPingApiCommand").addEventListener("click", async () => {
    const command = $("pingApiInstallCommand");
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard-unavailable");
      await navigator.clipboard.writeText(command.value);
      message("copyPingApiMsg", "安装命令已复制，请在国内服务器 root 终端执行。", "success");
    } catch {
      command.focus(); command.select();
      message("copyPingApiMsg", "已选中安装命令，请手动复制后在国内服务器执行。", "neutral");
    }
  });

  // === 主题切换、节点心跳条与延迟趋势图 (gtm6) ===
  const TREND_PALETTE = ["#a44d6d", "#2d8a6b", "#c97a2b", "#4b6fa8", "#8b5ca8", "#d95f59", "#2a8b9d", "#7b8c3b"];
  let trendMetric = "a";
  let trendFocusTarget = null;
  let trendLastSlots = [];
  let trendLastWidth = 760;

  function svgEl(tag, attrs = {}) {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    return el;
  }

  function applyTheme(theme) {
    const next = theme === "dark" ? "dark" : "light";
    document.documentElement.dataset.theme = next;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", next === "dark" ? "#141114" : "#fbf9f6");
    const btn = $("themeToggle");
    if (btn) btn.setAttribute("aria-label", next === "dark" ? "切换浅色模式" : "切换深色模式");
    try { localStorage.setItem("gtm-theme", next); } catch {}
  }
  (function initTheme() {
    let saved = null;
    try { saved = localStorage.getItem("gtm-theme"); } catch {}
    applyTheme(saved === "dark" ? "dark" : "light");
    const btn = $("themeToggle");
    if (btn) btn.addEventListener("click", () => {
      applyTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark");
      renderTrendChart();
    });
  })();

  function renderNodeSpark(refs, node) {
    const hist = Array.isArray(node.history) ? node.history.slice(-18) : [];
    if (!hist.length) { refs.sparkRow.hidden = true; return; }
    refs.sparkRow.hidden = false;
    const vals = hist.map((h) => h.a ?? h.c).filter((v) => typeof v === "number");
    const maxSqrt = Math.max(Math.sqrt(80), ...vals.map((v) => Math.sqrt(Math.max(1, v))));
    const frag = document.createDocumentFragment();
    for (const h of hist) {
      const partial = h.ok && (h.a == null || h.c == null);
      const cls = !h.ok ? "is-fail" : partial ? "is-warn" : "is-ok";
      const bar = make("span", `spark-bar ${cls}`);
      const ms = h.a ?? h.c;
      const pct = !h.ok ? 100 : Math.max(32, Math.min(100, Math.round((Math.sqrt(Math.max(1, ms ?? 25)) / maxSqrt) * 100)));
      bar.style.height = `${pct}%`;
      bar.title = `${h.t || ""} · ${!h.ok ? "故障离线" : partial ? `单边异常 (${ms ?? "—"}ms)` : `正常 ${ms ?? "—"}ms`}`;
      frag.append(bar);
    }
    refs.sparkBars.replaceChildren(frag);
    const up = typeof node.uptime_pct === "number" ? node.uptime_pct : null;
    refs.uptime.classList.toggle("is-down", up !== null && up < 80);
    refs.uptime.classList.toggle("is-warn", up !== null && up >= 80 && up < 100);
    text(refs.uptime, up !== null ? `可用 ${up}%` : "");
  }

  function renderTrendChart() {
    const svg = $("trendSvg"), empty = $("trendEmpty"), legend = $("trendLegend"), tt = $("trendTooltip");
    if (!svg || !state.status) return;
    const allNodes = Array.isArray(state.status.nodes) ? state.status.nodes : [];
    const nodes = allNodes.filter((n) => n.enabled !== false);
    const seriesList = nodes.map((n, idx) => ({
      node: n,
      color: TREND_PALETTE[idx % TREND_PALETTE.length],
      history: Array.isArray(n.history) ? n.history : [],
    }));
    const maxLen = Math.max(0, ...seriesList.map((s) => s.history.length));
    text("trendSampleCount", maxLen ? `最近 ${maxLen} 轮` : "等待采样");
    if (!seriesList.length || maxLen === 0) {
      svg.replaceChildren();
      empty.hidden = false;
      legend.replaceChildren();
      tt.hidden = true;
      trendLastSlots = [];
      return;
    }
    empty.hidden = true;

    const stage = $("trendStage");
    const rectW = stage ? Math.round(stage.clientWidth) : 0;
    const rectH = stage ? Math.round(stage.clientHeight) : 0;
    const W = Math.max(320, rectW || 760);
    const H = Math.max(176, rectH || 212);
    trendLastWidth = W;
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    const PL = 52, PR = 18, PT = 18, PB = 30;
    const plotW = W - PL - PR, plotH = H - PT - PB;
    const isDark = document.documentElement.dataset.theme === "dark";
    const gridColor = isDark ? "rgba(255,255,255,0.08)" : "rgba(68,34,56,0.09)";
    const baseColor = isDark ? "rgba(255,255,255,0.14)" : "rgba(68,34,56,0.16)";
    const axisColor = isDark ? "#a798a1" : "#786d73";

    const refSeries = seriesList.reduce((best, cur) => (cur.history.length >= best.history.length ? cur : best), seriesList[0]);
    const count = refSeries.history.length;
    const slots = [];
    for (let i = 0; i < count; i++) {
      const refItem = refSeries.history[i];
      slots.push({ t: refItem?.t || `#${i + 1}`, items: [] });
    }

    let maxMs = 40;
    for (const s of seriesList) {
      const offset = count - s.history.length;
      for (let i = 0; i < count; i++) {
        const h = i >= offset ? s.history[i - offset] : null;
        const val = h ? (trendMetric === "a" ? h.a : h.c) : null;
        if (typeof val === "number" && val > maxMs) maxMs = val;
        slots[i].items.push({ series: s, h, val });
      }
    }
    const yMax = Math.ceil((maxMs * 1.18) / 20) * 20;
    const xAt = (i) => count <= 1 ? PL + plotW * 0.5 : PL + (i / (count - 1)) * plotW;
    const yAt = (v) => PT + plotH - (Math.min(v, yMax) / yMax) * plotH;
    trendLastSlots = slots.map((slot, i) => ({ ...slot, x: xAt(i) }));

    const frag = document.createDocumentFragment();
    const defs = svgEl("defs");
    seriesList.forEach((s, idx) => {
      const grad = svgEl("linearGradient", { id: `tg-${idx}`, x1: "0", y1: "0", x2: "0", y2: "1" });
      grad.append(svgEl("stop", { offset: "0%", "stop-color": s.color, "stop-opacity": isDark ? "0.28" : "0.2" }));
      grad.append(svgEl("stop", { offset: "100%", "stop-color": s.color, "stop-opacity": "0.0" }));
      defs.append(grad);
    });
    frag.append(defs);

    const ticks = 4;
    for (let i = 0; i <= ticks; i++) {
      const v = Math.round((yMax / ticks) * i);
      const y = Math.round(yAt(v)) + 0.5;
      frag.append(svgEl("line", { x1: PL, y1: y, x2: W - PR, y2: y, stroke: i === 0 ? baseColor : gridColor, "stroke-dasharray": i === 0 ? "none" : "3 4", "stroke-width": 1 }));
      const lbl = svgEl("text", { x: PL - 10, y: y + 3.5, fill: axisColor, stroke: "none", "font-size": 11, "text-anchor": "end" });
      lbl.textContent = `${v}ms`;
      frag.append(lbl);
    }

    const xSteps = Math.min(count, W < 520 ? 3 : 6);
    const seenX = new Set();
    for (let k = 0; k < xSteps; k++) {
      const idx = xSteps === 1 ? 0 : Math.round((k / (xSteps - 1)) * (count - 1));
      if (seenX.has(idx)) continue;
      seenX.add(idx);
      const lbl = svgEl("text", { x: xAt(idx), y: H - 9, fill: axisColor, stroke: "none", "font-size": 11, "text-anchor": k === 0 ? "start" : k === xSteps - 1 ? "end" : "middle" });
      lbl.textContent = slots[idx]?.t || "";
      frag.append(lbl);
    }

    const cross = svgEl("line", { id: "trendCross", x1: 0, y1: PT, x2: 0, y2: PT + plotH, stroke: isDark ? "rgba(224,125,161,.55)" : "rgba(164,77,109,.45)", "stroke-width": 1, "stroke-dasharray": "3 3", visibility: "hidden" });
    frag.append(cross);

    seriesList.forEach((s, idx) => {
      const dimmed = trendFocusTarget && trendFocusTarget !== s.node.target;
      const isCur = s.node.current === true;
      const group = svgEl("g", { opacity: dimmed ? "0.18" : "1" });
      const segments = [];
      let seg = [];
      const fails = [];
      for (let i = 0; i < count; i++) {
        const entry = slots[i].items[idx];
        if (entry.h && typeof entry.val === "number") {
          seg.push([xAt(i), yAt(entry.val)]);
        } else {
          if (seg.length) { segments.push(seg); seg = []; }
          if (entry.h && !entry.h.ok) fails.push(xAt(i));
        }
      }
      if (seg.length) segments.push(seg);

      for (const pts of segments) {
        if (pts.length === 1) {
          group.append(svgEl("circle", { cx: pts[0][0], cy: pts[0][1], r: isCur ? 4.2 : 3.2, fill: s.color, stroke: isDark ? "#1c171c" : "#ffffff", "stroke-width": 1.5 }));
          continue;
        }
        let d = `M ${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
        for (let i = 1; i < pts.length; i++) {
          const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
          const cx = ((x0 + x1) / 2).toFixed(1);
          d += ` C ${cx} ${y0.toFixed(1)}, ${cx} ${y1.toFixed(1)}, ${x1.toFixed(1)} ${y1.toFixed(1)}`;
        }
        if (isCur || trendFocusTarget === s.node.target) {
          const areaD = `${d} L ${pts[pts.length - 1][0].toFixed(1)} ${(PT + plotH).toFixed(1)} L ${pts[0][0].toFixed(1)} ${(PT + plotH).toFixed(1)} Z`;
          group.append(svgEl("path", { d: areaD, fill: `url(#tg-${idx})`, stroke: "none" }));
        }
        group.append(svgEl("path", { d, fill: "none", stroke: s.color, "stroke-width": isCur ? 2.4 : 1.7, "stroke-linecap": "round", "stroke-linejoin": "round" }));
        const lastPt = pts[pts.length - 1];
        if (isCur) group.append(svgEl("circle", { cx: lastPt[0], cy: lastPt[1], r: 6, fill: s.color, stroke: "none", opacity: "0.22" }));
        group.append(svgEl("circle", { cx: lastPt[0], cy: lastPt[1], r: isCur ? 3.4 : 2.6, fill: s.color, stroke: isDark ? "#1c171c" : "#ffffff", "stroke-width": 1.5 }));
      }
      for (const fx of fails) {
        group.append(svgEl("circle", { cx: fx, cy: PT + plotH - 4, r: 3.2, fill: "#d64c5f", stroke: "none" }));
      }
      frag.append(group);
    });

    svg.replaceChildren(frag);

    const legFrag = document.createDocumentFragment();
    seriesList.forEach((s) => {
      const vals = s.history.map((h) => trendMetric === "a" ? h.a : h.c).filter((v) => typeof v === "number");
      const lastV = vals.length ? vals[vals.length - 1] : null;
      const avgV = vals.length ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length) : null;
      const chip = make("button", "trend-chip");
      chip.type = "button";
      if (trendFocusTarget === s.node.target) chip.classList.add("is-focused");
      else if (trendFocusTarget) chip.classList.add("is-dimmed");
      const dot = make("span", "trend-chip-dot"); dot.style.background = s.color;
      const name = make("span", "trend-chip-name", s.node.name || s.node.target);
      chip.append(dot, name);
      if (s.node.current) chip.append(make("span", "trend-chip-cur", "主"));
      const metaParts = [];
      if (lastV !== null) metaParts.push(`${lastV}ms`);
      if (avgV !== null && vals.length > 1) metaParts.push(`均 ${avgV}ms`);
      if (typeof s.node.uptime_pct === "number") metaParts.push(`${s.node.uptime_pct}%`);
      chip.append(make("span", "trend-chip-meta", metaParts.join(" · ") || "暂无数据"));
      chip.addEventListener("click", () => {
        trendFocusTarget = trendFocusTarget === s.node.target ? null : s.node.target;
        renderTrendChart();
      });
      legFrag.append(chip);
    });
    legend.replaceChildren(legFrag);
  }

  document.querySelectorAll("[data-trend-metric]").forEach((btn) => {
    btn.addEventListener("click", () => {
      trendMetric = btn.dataset.trendMetric;
      document.querySelectorAll("[data-trend-metric]").forEach((b) => {
        const active = b === btn;
        b.classList.toggle("active", active);
        b.setAttribute("aria-pressed", String(active));
      });
      renderTrendChart();
    });
  });

  const trendSvgEl = $("trendSvg");
  if (trendSvgEl) {
    trendSvgEl.addEventListener("mousemove", (event) => {
      if (!trendLastSlots.length) return;
      const rect = trendSvgEl.getBoundingClientRect();
      if (!rect.width) return;
      const mx = ((event.clientX - rect.left) / rect.width) * trendLastWidth;
      let nearest = trendLastSlots[0], bestDist = Math.abs(mx - nearest.x);
      for (const slot of trendLastSlots) {
        const d = Math.abs(mx - slot.x);
        if (d < bestDist) { bestDist = d; nearest = slot; }
      }
      const cross = $("trendCross");
      if (cross) { cross.setAttribute("x1", nearest.x); cross.setAttribute("x2", nearest.x); cross.setAttribute("visibility", "visible"); }
      const tt = $("trendTooltip");
      const head = make("div", "trend-tt-time");
      head.append(make("span", "", nearest.t), make("span", "", trendMetric === "a" ? "国内 ICMP" : "本地 TCP"));
      const rows = [head];
      for (const item of nearest.items) {
        const row = make("div", "trend-tt-row");
        const nm = make("span", "trend-tt-name");
        const dot = make("span", "trend-tt-dot"); dot.style.background = item.series.color;
        nm.append(dot, document.createTextNode(item.series.node.name || item.series.node.target));
        const valText = !item.h ? "未测" : typeof item.val === "number" ? `${item.val} ms` : item.h.ok ? "正常" : "异常";
        const valEl = make("span", "trend-tt-val", valText);
        if (item.h && !item.h.ok) valEl.style.color = "#ff8a9b";
        row.append(nm, valEl);
        rows.push(row);
      }
      tt.replaceChildren(...rows);
      tt.hidden = false;
      const flipLeft = (event.clientX - rect.left) > rect.width * 0.56;
      tt.style.left = flipLeft ? "12px" : "auto";
      tt.style.right = flipLeft ? "auto" : "12px";
    });
    trendSvgEl.addEventListener("mouseleave", () => {
      const cross = $("trendCross");
      if (cross) cross.setAttribute("visibility", "hidden");
      const tt = $("trendTooltip");
      if (tt) tt.hidden = true;
    });
  }

  if ($("logSearch")) $("logSearch").addEventListener("input", renderLogs);
  if (typeof ResizeObserver === "function" && $("trendStage")) {
    let resizeRaf = 0;
    new ResizeObserver(() => {
      cancelAnimationFrame(resizeRaf);
      resizeRaf = requestAnimationFrame(() => renderTrendChart());
    }).observe($("trendStage"));
  }

  changeView(); syncInteractivity();
  if (!document.hidden) { state.ticker = window.setInterval(renderFreshness, 1000); void loadStatus(); }
})();
