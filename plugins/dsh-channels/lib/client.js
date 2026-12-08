/**
 * dsh-channels —— 客户端半边：DSH 设置里的「Channels」设置页。
 *
 * 与 surfcore 的设置窗口同款风格（qbw 卡片 / 状态点 / tab 分栏），但**独立成包**：
 * 不 import surfcore 的任何文件（拆包后的硬规矩），样式类前缀换成 cqw 避免冲突。
 *
 * 数据流：本组件 ⇄ /dsh-channels/api/*（同源 fetch）⇄ ~/.dsh/surfcore/channels.json。
 * 不制造第二份配置；保存走 store.js 同一套逻辑（写前备份、掩码不覆盖真实凭据）。
 *
 * 五个页签：总览 / QQ / B站 / 抖音 / 语音。
 * 敏感值（QQ accessToken / B站 cookie 状态）只显示掩码；
 * 提交时掩码原样传回 → host 侧保留真实凭据（client-api.js 的 isMasked）。
 *
 * ## 编码约定
 *
 * 本文件不使用逻辑与/或运算符（&& / || / ??），一律 if 分支或三元。
 */
window.__ModuleLoader__.load({
  id: "dsh-channels",
  factory: (require) => {
    const module = { exports: {} };
    const exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });

    const React = require("react");
    const { createElement: h, useCallback, useEffect, useRef, useState } = React;

    const API = "/dsh-channels/api";
    const CSS_TAG = "dsh-channels/section.css";

    const CSS = `
.cqw-app{max-width:1020px;margin:0 auto;color:var(--dsw-alias-label-primary);font-size:13px;line-height:20px;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:rgba(127,127,127,.04);box-shadow:0 10px 30px rgba(0,0,0,.12);overflow:hidden;display:flex;flex-direction:column;max-height:calc(100vh - 24px)}
.cqw-head{padding:18px 20px 14px;border-bottom:1px solid var(--dsw-alias-border-l2);background:linear-gradient(135deg,rgba(47,111,237,.10),rgba(63,191,113,.08));flex:0 0 auto}
.cqw-title{margin:0;font-size:19px;font-weight:600;line-height:28px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.cqw-sub{margin:4px 0 0;color:var(--dsw-alias-label-secondary);font-size:12px}
.cqw-dots{display:inline-flex;gap:6px;margin-left:auto;flex-wrap:wrap}
.cqw-dot{display:inline-flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary);background:rgba(127,127,127,.10);padding:2px 8px;border-radius:999px}
.cqw-dot i{width:7px;height:7px;border-radius:50%;background:var(--dsw-alias-label-tertiary,#8b93a2);display:inline-block}
.cqw-dot.ok i{background:var(--dsw-alias-state-success-primary,#2fbf71)}
.cqw-dot.warn i{background:var(--dsw-alias-state-warn-primary,#b97800)}
.cqw-dot.bad i{background:var(--dsw-alias-state-error-primary,#e5484d)}
.cqw-tabs{display:flex;gap:2px;padding:8px 12px 0;border-bottom:1px solid var(--dsw-alias-border-l2);overflow-x:auto;background:rgba(127,127,127,.025);flex:0 0 auto}
.cqw-tab{border:none;background:transparent;color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:8px 10px 9px;border-bottom:2px solid transparent;cursor:pointer;white-space:nowrap;border-radius:6px 6px 0 0;font:inherit}
.cqw-tab:hover{background:rgba(127,127,127,.08);color:var(--dsw-alias-label-primary)}
.cqw-tab.on{color:var(--dsw-alias-label-primary);border-bottom-color:var(--dsw-alias-brand-primary);font-weight:600}
.cqw-body{flex:1 1 auto;min-height:0;padding:16px 20px 8px;overflow:auto}
.cqw-card{border:1px solid var(--dsw-alias-border-l2);border-radius:10px;padding:12px 13px;background:rgba(127,127,127,.03);margin-bottom:10px}
.cqw-card h4{margin:0 0 6px;font-size:13px;font-weight:600}
.cqw-card p{margin:0;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:17px}
.cqw-row{display:flex;justify-content:space-between;align-items:flex-start;gap:12px 20px;padding:9px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);flex-wrap:wrap}
.cqw-row:last-child{border-bottom:none}
.cqw-row>div:first-child{flex:1;min-width:190px}
.cqw-label{font-size:13px;line-height:19px}
.cqw-hint{color:var(--dsw-alias-label-tertiary,#7c8494);margin-top:3px;font-size:11.5px;line-height:17px}
.cqw-input,.cqw-select{background:transparent;border:1px solid var(--dsw-alias-border-l2);border-radius:6px;color:var(--dsw-alias-label-primary);font-size:12.5px;height:28px;padding:0 8px;min-width:180px;outline:none;font:inherit}
.cqw-input.cqw-wide{min-width:300px}
.cqw-input:focus-visible,.cqw-select:focus-visible{border-color:var(--dsw-alias-brand-primary)}
.cqw-check{width:16px;height:16px;accent-color:var(--dsw-alias-brand-primary)}
.cqw-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:.5px solid var(--dsw-alias-border-l2)}
.cqw-btn{height:28px;padding:0 14px;border-radius:6px;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font-size:12.5px;cursor:pointer;font:inherit}
.cqw-btn:hover{border-color:var(--dsw-alias-border-l1)}
.cqw-btn.cqw-primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:#fff}
.cqw-btn:disabled{opacity:.5;cursor:default}
.cqw-msg{font-size:12.5px;line-height:18px;white-space:pre-wrap;margin-top:10px}
.cqw-ok{color:var(--dsw-alias-state-success-primary,#2fbf71)}
.cqw-err{color:var(--dsw-alias-state-error-primary,#e5484d)}
.cqw-warn{color:var(--dsw-alias-state-warn-primary,#b97800)}
.cqw-mono{font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11.5px;word-break:break-all}
.cqw-log{margin-top:8px;padding:8px 10px;border-radius:6px;background:var(--dsw-alias-bg-secondary,rgba(127,127,127,.06));font-family:var(--dsw-font-mono,ui-monospace,monospace);font-size:11px;line-height:16px;white-space:pre-wrap;word-break:break-all;max-height:260px;overflow:auto}
.cqw-badge{margin-left:6px;padding:0 5px;border-radius:4px;font-size:10.5px;background:var(--dsw-alias-bg-tertiary,rgba(127,127,127,.12));color:var(--dsw-alias-label-secondary)}
.cqw-kv{display:flex;justify-content:space-between;gap:10px;padding:5px 0;border-bottom:.5px solid var(--dsw-alias-border-l2);font-size:12px}
.cqw-kv:last-child{border-bottom:none}
.cqw-kv span:first-child{color:var(--dsw-alias-label-secondary)}
.cqw-kv span:last-child{text-align:right;word-break:break-all}
.cqw-modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;z-index:9999;padding:16px}
.cqw-modal{background:var(--dsw-alias-bg-primary,#fff);border:1px solid var(--dsw-alias-border-l2);border-radius:12px;padding:18px 20px;max-width:430px;width:100%;max-height:90vh;overflow:auto;box-shadow:0 20px 60px rgba(0,0,0,.35)}
.cqw-modal h3{margin:0 0 10px;font-size:15px}
.cqw-modal p{margin:6px 0;font-size:12.5px;color:var(--dsw-alias-label-secondary)}
.cqw-qr-img{display:block;margin:12px auto;width:220px;height:220px;background:#ffffff;padding:10px;border-radius:10px;image-rendering:pixelated}
`;

    function useCss() {
      useEffect(() => {
        if (!document.getElementById(CSS_TAG)) {
          const el = document.createElement("style");
          el.id = CSS_TAG;
          el.textContent = CSS;
          document.head.appendChild(el);
        }
      }, []);
    }

    async function apiGet(path, timeoutMs) {
      const res = await fetch(`${API}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs ? timeoutMs : 30000) });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, code: `HTTP_${res.status}`, error: data.error ? data.error : `HTTP ${res.status}`, hint: data.hint ? data.hint : "刷新页面重试" };
      return data;
    }

    async function apiPost(path, body, timeoutMs) {
      const res = await fetch(`${API}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ? body : {}),
        signal: AbortSignal.timeout(timeoutMs ? timeoutMs : 120000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, code: `HTTP_${res.status}`, error: data.error ? data.error : `HTTP ${res.status}`, hint: data.hint ? data.hint : "刷新页面重试" };
      return data;
    }

    async function apiPut(path, body) {
      const res = await fetch(`${API}${path}`, {
        method: "PUT",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body ? body : {}),
        signal: AbortSignal.timeout(30000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) return { ok: false, code: `HTTP_${res.status}`, error: data.error ? data.error : `HTTP ${res.status}`, hint: data.hint ? data.hint : "刷新页面重试" };
      return data;
    }

    function Btn({ kind, onClick, disabled, title, children }) {
      const cls = "cqw-btn" + (kind === "primary" ? " cqw-primary" : "");
      return h("button", { className: cls, onClick, disabled: disabled === true, title: title ? title : undefined }, children);
    }

    function Field({ label, hint, children }) {
      return h("div", { className: "cqw-row" },
        h("div", null, h("div", { className: "cqw-label" }, label), hint ? h("div", { className: "cqw-hint" }, hint) : null),
        children);
    }

    function Check({ checked, onChange }) {
      return h("input", { type: "checkbox", className: "cqw-check", checked: checked === true, onChange });
    }

    /** 通道状态灯（doctor 单通道结果）。 */
    function ChannelDot({ result, label }) {
      const cls = !result ? "" : (result.ready === true ? " ok" : " bad");
      const text = !result ? label : `${label} ${result.ready === true ? "已就绪" : "未就绪"}`;
      return h("span", { className: "cqw-dot" + cls, title: result ? (result.detail ? result.detail : "") : "还没自检过" }, h("i", null), text);
    }

    // dispatch-card:begin
    /**
     * 任务派发卡片（2026-12-03 泛化为全局 + 通道双 scope）。
     *
     * Phase C（2026-12-03 架构独立化）之后引擎与绑定数据都在本插件：
     * lib/task-dispatch.js（引擎）+ lib/dispatch-service.js（宿主进程内运行时），
     * 绑定落在 channels.json 顶层 bindings（channelBindings/globalBinding 已从
     * surfcore config.json 一次性迁移过来）。两张卡都 fetch /dsh-channels/api/dispatch，
     * 与记忆关联卡 / 情绪卡同源同闸门，不再依赖 SurfCore 控制台。
     *
     * scope='global'：全局卡（总览页），读写 bindings.global（开关字段 enabled，
     *   chat 对话工作区 / work 工作工作区），开着后三个通道共用，优先级高于通道绑定。
     * scope='channel'：通道卡（向后兼容保留），读写各自通道的绑定。
     *
     * **能用 api() 助手**：派发接口就在 /dsh-channels/api 下；但为保持与旧版
     * 相同的调用形状，这里仍然显式 fetch 常量路径。
     */
    const DISPATCH_API = "/dsh-channels/api/dispatch";

    /** 打一次派发接口。拿不到 JSON 一律按「接口不可用」处理，不抛未捕获异常。 */
    async function dispatchRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(DISPATCH_API, init);
      } catch (error) {
        return { ok: false, code: "DISPATCH_NETWORK", error: "连不上派发接口", hint: "确认 dsh-channels 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      let badShape = data === null;
      if (typeof data !== "object") badShape = true;
      if (Array.isArray(data)) badShape = true;
      if (badShape) {
        return { ok: false, code: "DISPATCH_UNAVAILABLE", error: "任务派发接口不可用", hint: "确认 dsh-channels 插件已启用后刷新本页" };
      }
      if (data.ok !== true) {
        if (!data.error) {
          return { ok: false, code: "DISPATCH_HTTP_" + res.status, error: "SurfCore 接口返回异常", hint: "刷新页面重试" };
        }
      }
      return data;
    }

    /** 把接口返回的绑定收成已知字段，缺字段补空值（全局绑定的开关字段是 enabled）。 */
    function dispatchBinding(raw) {
      let one = {};
      if (typeof raw === "object") {
        if (raw !== null) {
          if (!Array.isArray(raw)) one = raw;
        }
      }
      return {
        workspacePath: typeof one.workspacePath === "string" ? one.workspacePath : "",
        workspaceId: typeof one.workspaceId === "string" ? one.workspaceId : "",
        sessionId: typeof one.sessionId === "string" ? one.sessionId : "",
        sessionReuse: one.sessionReuse === "always-new" ? "always-new" : "reuse",
        dispatchEnabled: one.dispatchEnabled === true,
        enabled: one.enabled === true,
      };
    }

    // ── 下拉选项用的常量 ────────────────────────────────────────────────────
    const DISPATCH_MANUAL = "__manual__";
    const DISPATCH_SESSION_AUTO = "__auto__";
    const DISPATCH_SESSION_NONE = "__none__";

    /** 路径宽松比较：转小写 + 统一分隔符 + 去掉末尾斜杠（Windows 下两种斜杠混用）。 */
    function dispatchPathKey(value) {
      let text = "";
      if (typeof value === "string") text = value;
      return text.trim().toLowerCase().replace(/\\/g, "/").replace(/\/+$/, "");
    }

    /** 服务端 workspaces → [{ path, sessionCount, title }]（脏数据一律丢掉；title 是最后一个路径段，给级联下拉当短标签）。 */
    function dispatchWorkspaces(raw) {
      const out = [];
      if (!Array.isArray(raw)) return out;
      for (const one of raw) {
        if (typeof one !== "object") continue;
        if (one === null) continue;
        const p = typeof one.path === "string" ? one.path.trim() : "";
        if (p === "") continue;
        const count = Number(one.sessionCount);
        const t = typeof one.title === "string" ? one.title.trim() : "";
        out.push({ path: p, sessionCount: Number.isFinite(count) ? count : 0, title: t === "" ? p : t });
      }
      return out;
    }

    /** 服务端 sessions → [{ sessionId, title, cwd, updatedAt, running }]。 */
    function dispatchSessions(raw) {
      const out = [];
      if (!Array.isArray(raw)) return out;
      for (const one of raw) {
        if (typeof one !== "object") continue;
        if (one === null) continue;
        const id = typeof one.sessionId === "string" ? one.sessionId.trim() : "";
        if (id === "") continue;
        const title = typeof one.title === "string" ? one.title.trim() : "";
        const cwd = typeof one.cwd === "string" ? one.cwd.trim() : "";
        const ts = Number(one.updatedAt);
        out.push({
          sessionId: id,
          title: title === "" ? "未命名会话" : title,
          cwd,
          updatedAt: Number.isFinite(ts) ? ts : 0,
          running: one.running === true,
        });
      }
      return out;
    }

    /** 只收普通对象；数组 / null / 其它类型一律回 null。 */
    function dispatchObj(value) {
      if (typeof value !== "object") return null;
      if (value === null) return null;
      if (Array.isArray(value)) return null;
      return value;
    }

    /** 全局绑定收形（2026-12-03 拆分）：{ enabled, chat:{…}, work:{…} }。
     *  chat = 对话工作区（日常聊天会话住的地方），work = 工作工作区（工作工作区：与记忆 work 域配套，派发长任务的归属目录）。
     *  旧格式（顶层直接带 workspacePath / sessionId）按 work 段理解——旧的全局绑定本来就是派发用的，
     *  服务端落盘后顶层旧字段消失，这里只是为了读旧配置时不崩。 */
    function dispatchGlobalBinding(raw) {
      const g = dispatchObj(raw);
      const top = g === null ? {} : g;
      const part = (src) => {
        const one = dispatchObj(src);
        const safe = one === null ? {} : one;
        return {
          workspacePath: typeof safe.workspacePath === "string" ? safe.workspacePath : "",
          workspaceId: typeof safe.workspaceId === "string" ? safe.workspaceId : "",
          sessionId: typeof safe.sessionId === "string" ? safe.sessionId : "",
          sessionReuse: safe.sessionReuse === "always-new" ? "always-new" : "reuse",
        };
      };
      let workSrc = dispatchObj(top.work);
      if (workSrc === null) {
        let legacy = false;
        if (typeof top.workspacePath === "string") legacy = true;
        if (typeof top.workspaceId === "string") legacy = true;
        if (typeof top.sessionId === "string") legacy = true;
        if (legacy) workSrc = top;
      }
      const chatSrc = dispatchObj(top.chat);
      return {
        enabled: top.enabled === true,
        chat: part(chatSrc),
        work: part(workSrc),
      };
    }

    // ── 级联选择（2026-12-03 主人需求）：工作区下拉 → 会话下拉 ────────────────
    /**
     * WorkspaceSessionPicker：设置页工作区/会话绑定的共用级联组件。
     *
     * 数据源：GET /dsh-channels/api/sessions-list（只读端点，复用 dispatch-service
     * 的 listSessions，不写任何配置）。GlobalBindingCard（chat / work 两段）与
     * DispatchCard（各通道）共用这一个组件；卡片只传当前绑定与保存回调，
     * 清单的拉取 / 回显 / 刷新都收在这里。
     *
     * 交互口径（主人原话落地）：
     * · 工作区是点击式下拉，菜单自动列出 DSH 在用的工作区（cwd 去重聚合，附会话数）；
     * · 没选工作区时整个不渲染「绑定会话」区块，只留一行提示；
     * · 选了工作区，会话下拉只列该工作区（cwd 匹配）下的会话，选中后把 sessionId
     *   连同该会话的 cwd 一起交给卡片保存（bindings 的 workspacePath/sessionId 落盘口径不变）；
     * · 打开卡片时已保存的 workspacePath / sessionId 回显为默认选中项；
     * · 「刷新列表」重新拉 sessions-list（DSH 刚起时清单可能为空）。
     */
    const SESSIONS_LIST_API = "/dsh-channels/api/sessions-list";

    /** 打一次会话清单接口；拿不到 JSON 一律按「接口不可用」处理，不抛异常。 */
    async function sessionsListRequest() {
      let res = null;
      try {
        res = await fetch(SESSIONS_LIST_API, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(30000) });
      } catch (error) {
        return { ok: false, code: "SESSIONS_LIST_NETWORK", error: "连不上会话清单接口", hint: "确认 dsh-channels 插件已启用，然后点「刷新列表」重试" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      let badShape = data === null;
      if (typeof data !== "object") badShape = true;
      if (Array.isArray(data)) badShape = true;
      if (badShape) {
        return { ok: false, code: "SESSIONS_LIST_UNAVAILABLE", error: "会话清单接口不可用", hint: "确认 dsh-channels 插件已启用后点「刷新列表」重试" };
      }
      return data;
    }

    function WorkspaceSessionPicker({ binding, busy, firstWorkspaceOption, workspaceHint, sessionSpecialOptions, sessionHint, emptyHint, onPickWorkspace, onPickSession, onSaveManualPath }) {
      const [rows, setRows] = useState({ workspaces: [], sessions: [] });
      const [listStatus, setListStatus] = useState("loading");
      const [listError, setListError] = useState(null);
      const [manualMode, setManualMode] = useState(false);
      const [draft, setDraft] = useState("");

      const loadList = useCallback(async () => {
        setListStatus("loading");
        const r = await sessionsListRequest();
        if (r.ok === true) {
          setRows({ workspaces: dispatchWorkspaces(r.workspaces), sessions: dispatchSessions(r.items) });
          setListError(null);
          setListStatus("ready");
          return;
        }
        setListError(r);
        setListStatus("error");
      }, []);

      useEffect(() => { void loadList(); }, [loadList]);

      // 已保存的路径清空时，手动输入框跟着收起（与「未选工作区」同一个口径）。
      useEffect(() => {
        const saved = typeof binding.workspacePath === "string" ? binding.workspacePath.trim() : "";
        if (saved === "") {
          setManualMode(false);
          setDraft("");
          return;
        }
        setDraft(saved);
      }, [binding]);

      const currentPath = typeof binding.workspacePath === "string" ? binding.workspacePath.trim() : "";
      const workspaceOptions = [firstWorkspaceOption];
      for (const one of rows.workspaces) {
        workspaceOptions.push({ value: one.path, label: one.title + "（" + one.sessionCount + " 个会话）" });
      }
      workspaceOptions.push({ value: DISPATCH_MANUAL, label: "手动填写路径…" });

      let workspaceValue = firstWorkspaceOption.value;
      if (currentPath !== "") {
        let matchedPath = "";
        for (const one of workspaceOptions) {
          if (one.value === "") continue;
          if (one.value === DISPATCH_MANUAL) continue;
          if (dispatchPathKey(one.value) === dispatchPathKey(currentPath)) { matchedPath = one.value; break; }
        }
        workspaceValue = matchedPath === "" ? DISPATCH_MANUAL : matchedPath;
      }
      const manualVisible = manualMode ? true : (workspaceValue === DISPATCH_MANUAL);
      const sessionVisible = currentPath !== "";

      // 会话按当前工作区过滤（目录相同才列出来）；没选工作区时整个区块不渲染。
      const matchedSessions = [];
      for (const one of rows.sessions) {
        if (sessionVisible === false) continue;
        if (dispatchPathKey(one.cwd) === dispatchPathKey(currentPath)) matchedSessions.push(one);
      }
      const sessionOptions = [];
      for (const one of sessionSpecialOptions) {
        sessionOptions.push(one);
      }
      for (const one of matchedSessions) {
        sessionOptions.push({ value: one.sessionId, label: one.title + " · " + one.sessionId.slice(-8) });
      }
      const savedSession = typeof binding.sessionId === "string" ? binding.sessionId.trim() : "";
      if (savedSession !== "") {
        let known = false;
        for (const one of sessionOptions) {
          if (one.value === savedSession) { known = true; break; }
        }
        if (!known) {
          sessionOptions.push({ value: savedSession, label: "已绑定（当前工作区里没找到）· " + savedSession.slice(-8) });
        }
      }
      const sessionValue = savedSession !== "" ? savedSession : (sessionSpecialOptions.length > 0 ? sessionSpecialOptions[0].value : DISPATCH_SESSION_AUTO);

      const pickWorkspaceLocal = (value) => {
        if (value === DISPATCH_MANUAL) {
          setManualMode(true);
          onPickWorkspace(value);
          return;
        }
        setManualMode(false);
        onPickWorkspace(value);
      };

      const pickSessionLocal = (value) => {
        let picked = null;
        for (const one of matchedSessions) {
          if (one.sessionId === value) { picked = one; break; }
        }
        const cwd = picked === null ? "" : picked.cwd;
        const title = picked === null ? "" : picked.title;
        onPickSession(value, cwd, title);
      };

      const pickerActions = [];
      pickerActions.push(h(Btn, { onClick: () => { void loadList(); }, disabled: busy === true, title: "重新拉取工作区与会话清单（DSH 刚起时清单可能是空的）" },
        listStatus === "loading" ? "刷新列表…" : "刷新列表"));
      if (manualVisible) {
        pickerActions.push(h(Btn, { kind: "primary", onClick: () => { onSaveManualPath(draft); }, disabled: busy === true }, "保存路径"));
      }

      const workspaceSelectDisabled = busy === true ? true : (listStatus === "loading");

      return h("div", null,
        h(Field, { label: "工作区", hint: workspaceHint },
          h("select", {
            className: "cqw-select cqw-wide", value: workspaceValue, disabled: workspaceSelectDisabled,
            onChange: (e) => { pickWorkspaceLocal(e.target.value); },
          }, ...workspaceOptions.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label)))),
        manualVisible ? h(Field, { label: "手动填写工作区路径", hint: "目录绝对路径；失焦或点「保存路径」后生效" },
          h("input", {
            className: "cqw-input cqw-wide", value: draft, placeholder: "例如 C:\\紫轩工作区",
            onChange: (e) => setDraft(e.target.value), onBlur: () => { onSaveManualPath(draft); },
          })) : null,
        sessionVisible ? h(Field, { label: "绑定会话", hint: sessionHint },
          h("select", {
            className: "cqw-select cqw-wide", value: sessionValue, disabled: busy === true,
            onChange: (e) => { pickSessionLocal(e.target.value); },
          }, ...sessionOptions.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label)))) : null,
        sessionVisible === false ? h("div", { className: "cqw-hint", style: { marginTop: "4px" } }, emptyHint) : null,
        listError !== null ? h("div", { className: "cqw-msg cqw-warn" }, (listError.error ? listError.error : "会话清单读取失败") + "\n→ " + (listError.hint ? listError.hint : "点「刷新列表」重试")) : null,
        h("div", { className: "cqw-actions" }, ...pickerActions));
    }

    /**
     * 全局绑定卡（2026-12-03 拆分）：一张卡里上下两个子区块——
     * 「对话工作区（chat）」对话工作区：与记忆 emotional 域配套，日常聊天会话的归属目录，「工作工作区（work）」工作工作区：与记忆 work 域配套，派发长任务的归属目录；
     * 顶部共用一个「启用全局绑定」开关（enabled，不带 part 只改开关），两个区块各自独立保存
     * （set-binding 带 part，写 socialV2.globalBinding 的对应段）。
     */
    function GlobalBindingCard() {
      const [status, setStatus] = useState("loading");
      const [enabled, setEnabled] = useState(false);
      const [chat, setChat] = useState({ workspacePath: "", workspaceId: "", sessionId: "" });
      const [work, setWork] = useState({ workspacePath: "", workspaceId: "", sessionId: "" });
      const [listError, setListError] = useState("");
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState(null);
      const savingRef = useRef(false);

      const load = useCallback(async () => {
        const r = await dispatchRequest(null);
        if (r.ok === true) {
          const g = dispatchGlobalBinding(r.global);
          setEnabled(g.enabled);
          setChat(g.chat);
          setWork(g.work);
          let err = "";
          if (typeof r.listError === "object") {
            if (r.listError !== null) err = typeof r.listError.error === "string" ? r.listError.error : "";
          }
          setListError(err);
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "未检测到 SurfCore 控制台，任务派发不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      /** 统一的写绑定：落盘 + 刷新界面 + 报错可见（part 决定写 chat 段还是 work 段）。 */
      const savePart = useCallback(async (part, patch, okText) => {
        if (savingRef.current) return false;
        savingRef.current = true;
        setBusy(true);
        const r = await dispatchRequest({ action: "set-binding", scope: "global", part, patch });
        savingRef.current = false;
        setBusy(false);
        if (r.ok === true) {
          const g = dispatchGlobalBinding(r.binding);
          setEnabled(g.enabled);
          setChat(g.chat);
          setWork(g.work);
          setMsg({ kind: "ok", text: okText });
          return true;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
        return false;
      }, []);

      /** 顶部共用开关：不带 part、只带 enabled（服务端只改顶层 enabled）。 */
      const toggleEnabled = useCallback(async (value) => {
        setBusy(true);
        const r = await dispatchRequest({ action: "set-binding", scope: "global", enabled: value });
        setBusy(false);
        if (r.ok === true) {
          const g = dispatchGlobalBinding(r.binding);
          setEnabled(g.enabled);
          setMsg({ kind: "ok", text: g.enabled ? "✓ 已启用全局绑定" : "✓ 已关闭全局绑定（聊天与派发都回到各自默认）" });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "切换失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      /** 区块重置：带 part，清该段 sessionId（保留工作区路径）。 */
      const resetPart = useCallback(async (part, okText) => {
        setBusy(true);
        const r = await dispatchRequest({ action: "reset-binding", scope: "global", part });
        setBusy(false);
        if (r.ok === true) {
          const g = dispatchGlobalBinding(r.binding);
          setChat(g.chat);
          setWork(g.work);
          setMsg({ kind: "ok", text: okText });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "重置失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      /** 卡片级重置（不带 part）：清两段 workspaceId + sessionId，保留 workspacePath 与 enabled。 */
      const resetAll = useCallback(async () => {
        setBusy(true);
        const r = await dispatchRequest({ action: "reset-binding", scope: "global" });
        setBusy(false);
        if (r.ok === true) {
          setMsg({ kind: "ok", text: "✓ 绑定已重置，下次派发会自动重建工作区和会话" });
          await load();
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "重置失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [load]);

      /** 工作区级联：清空 / 挑一个现成目录（手动路径模式由 WorkspaceSessionPicker 托管）。 */
      const pickWorkspace = useCallback(async (part, value) => {
        if (value === DISPATCH_MANUAL) {
          setMsg({ kind: "warn", text: "填一个目录绝对路径，失焦或点「保存路径」后生效" });
          return;
        }
        if (value === "") {
          await savePart(part, { workspacePath: "", workspaceId: "", sessionId: "" },
            part === "chat" ? "✓ 对话工作区已清空：聊天维持现状" : "✓ 工作工作区已清空：派发回到自动创建");
          return;
        }
        await savePart(part, { workspaceId: value, workspacePath: value, sessionId: "" }, "✓ 工作区已切到 " + value);
      }, [savePart]);

      /** 手动路径：失焦或点按钮都提交一次（路径由级联组件的输入框给）。 */
      const saveManualPath = useCallback(async (part, raw) => {
        const next = typeof raw === "string" ? raw.trim() : "";
        if (next === "") {
          setMsg({ kind: "warn", text: "路径不能为空；想用自动创建就回下拉选第一项" });
          return;
        }
        await savePart(part, { workspacePath: next, workspaceId: next, sessionId: "" }, "✓ 工作区路径已保存：" + next);
      }, [savePart]);

      /** 会话级联：自动新建 / 取消指定 / 指定某一个会话（cwd 与标题由级联组件查清单传入）。 */
      const pickSession = useCallback(async (part, value, cwd, title) => {
        if (value === DISPATCH_SESSION_AUTO) {
          await savePart(part, { sessionId: "" }, "✓ 已改为自动新建会话");
          return;
        }
        if (value === DISPATCH_SESSION_NONE) {
          await savePart(part, { sessionId: "" }, "✓ 已取消指定会话");
          return;
        }
        const patch = { sessionId: value };
        if (cwd !== "") {
          patch.workspacePath = cwd;
          patch.workspaceId = cwd;
        }
        const label = title === "" ? value : title;
        await savePart(part, patch, "✓ 已绑定会话：" + label);
      }, [savePart]);

      /** 一个子区块（chat / work）：级联选择（工作区 → 会话）+ 独立保存。 */
      const renderPart = (kind, title, desc) => {
        const partBinding = kind === "chat" ? chat : work;
        const firstOption = kind === "chat"
          ? { value: "", label: "不绑定（聊天维持现状）" }
          : { value: "", label: "自动创建（state/dispatch/派发）" };
        const sessionSpecialOptions = [
          { value: DISPATCH_SESSION_AUTO, label: "自动新建会话" },
          { value: DISPATCH_SESSION_NONE, label: "不绑定会话" },
        ];
        const workspaceHint = kind === "chat"
          ? "下拉里是你在用过的目录；选「手动填写路径…」可以自己写一个。不绑定 = 聊天维持现状"
          : "下拉里是你在用过的目录；选「手动填写路径…」可以自己写一个。不绑定 = 派发自动建工作区";
        const sessionHint = "只列上面选的工作区里的会话；换工作区这里会跟着换。";
        const emptyHint = kind === "chat"
          ? "还没选工作区：想固定聊天会话的归属目录，先在上面的下拉里挑一个。"
          : "还没选工作区：先在上面的下拉里挑一个（或选自动创建），这里才会列出该目录下的会话。";
        // 会话复用策略只在「工作工作区」暴露：派发的长任务才谈复用/新建（chat 段由桥接自己管）。
        const reuseRows = [];
        if (kind === "work") {
          reuseRows.push(h(Field, { label: "会话复用策略", hint: "优先复用 = 派发前先在工作工作区里找最近的空闲会话接着用，不新建；每次新建 = 每次派发都开一个新会话，会话会越堆越多，慎选" },
            h("select", {
              className: "cqw-select",
              value: partBinding.sessionReuse,
              disabled: busy === true,
              onChange: (e) => {
                const next = e.target.value === "always-new" ? "always-new" : "reuse";
                void savePart("work", { sessionReuse: next }, next === "always-new" ? "✓ 会话复用策略：每次新建" : "✓ 会话复用策略：优先复用最近会话");
              },
            },
              h("option", { value: "reuse" }, "优先复用最近会话（默认）"),
              h("option", { value: "always-new" }, "每次新建"))));
        }
        return h("div", { className: "cqw-card", style: { marginTop: "10px" } },
          h("h5", null, title, h("span", { className: "cqw-badge" }, partBinding.sessionId === "" ? "会话未指定" : "已绑会话")),
          h("p", null, desc),
          h(WorkspaceSessionPicker, {
            binding: partBinding, busy: busy === true,
            firstWorkspaceOption: firstOption, workspaceHint,
            sessionSpecialOptions, sessionHint, emptyHint,
            onPickWorkspace: (value) => { void pickWorkspace(kind, value); },
            onPickSession: (value, cwd, sessionTitle) => { void pickSession(kind, value, cwd, sessionTitle); },
            onSaveManualPath: (raw) => { void saveManualPath(kind, raw); },
          }),
          ...reuseRows,
          h("div", { className: "cqw-kv" }, h("span", null, "当前绑定"),
            h("span", { className: "cqw-mono" },
              (partBinding.workspaceId === "" ? "工作区未指定" : partBinding.workspaceId) + " · "
              + (partBinding.sessionId === "" ? "会话未指定" : partBinding.sessionId))),
          h("div", { className: "cqw-actions" },
            h(Btn, { onClick: () => { void resetPart(kind, kind === "chat" ? "✓ 已解除对话工作区的会话绑定" : "✓ 已解除工作工作区的会话绑定"); }, disabled: busy === true }, "解除会话绑定")));
      };

      const rows = [];
      rows.push(h("p", null, "全局绑定分两个角色：对话工作区（日常聊天会话住的地方）和工作工作区（工作工作区：与记忆 work 域配套，派发长任务的归属目录）。顶部开关一起控制，两个区块各自独立保存；全局绑定是兜底：哪个通道在页签里单独绑定了工作区/会话，就按它自己的来，没单独绑定的通道才回落到这里的工作工作区。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取派发配置中…"));
      }
      if (status === "ready") {
        if (listError !== "") {
          rows.push(h("div", { className: "cqw-msg cqw-warn" }, listError + "\n→ 开关与绑定仍可用，只是下拉里暂时没有可选项。"));
        }
        rows.push(h(Field, { label: "启用全局绑定", hint: "关 = 一切照旧：聊天维持现状，长任务走各通道自己的绑定或正常 AI 回合" },
          h(Check, { checked: enabled, onChange: (e) => { void toggleEnabled(e.target.checked); } })));
        rows.push(renderPart("chat", "对话工作区", "对话工作区：与记忆 emotional 域配套，日常聊天会话的归属目录。启用全局绑定并填了路径后，新建或重建的聊天会话会固定在这个工作区（聊天本身不受影响，只是会话归属变了）；「绑定会话」只在主人私聊的会话（重）建时复用。"));
        rows.push(renderPart("work", "工作工作区", "派发的长任务在这里执行：启用后，QQ / B站 / 抖音收到的长任务（超过 40 字，或含帮我 / 整理 / 研究 / 实现 / 修复这类任务词）都下发到这个工作区的会话独立执行，每 60 秒盯一次、完成后回报；聊天消息不受影响，照常由当前对话处理。"));
        const cardActions = [];
        cardActions.push(h(Btn, { onClick: () => { void load(); }, disabled: busy === true }, "刷新清单"));
        cardActions.push(h(Btn, { onClick: () => { void resetAll(); }, disabled: busy === true }, "重置绑定（两段）"));
        rows.push(h("div", { className: "cqw-actions" }, ...cardActions));
      }
      if (msg !== null) {
        const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : (msg.kind === "warn" ? "cqw-msg cqw-warn" : "cqw-msg cqw-err");
        rows.push(h("div", { className: cls }, msg.text));
      }
      const badge = status === "ready" ? (enabled ? "开" : "关") : "不可用";
      return h("div", { className: "cqw-card" },
        h("h4", null, "全局绑定（对话工作区 / 工作工作区）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }

    function DispatchCard({ channel, scope }) {
      const isGlobal = scope === "global";
      // 全局卡（2026-12-03 拆分）：总览页挂载点不变，渲染交给 GlobalBindingCard。
      if (isGlobal) return h(GlobalBindingCard);
      const label = channel === "qq" ? "QQ" : (channel === "bili" ? "B站" : "抖音");
      const [status, setStatus] = useState("loading");
      const [binding, setBinding] = useState({ workspacePath: "", workspaceId: "", sessionId: "", dispatchEnabled: false, enabled: false });
      const [listError, setListError] = useState("");
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState(null);
      const savingRef = useRef(false);

      const load = useCallback(async () => {
        const r = await dispatchRequest(null);
        if (r.ok === true) {
          let all = {};
          if (typeof r.bindings === "object") {
            if (r.bindings !== null) all = r.bindings;
          }
          const next = dispatchBinding(all[channel]);
          setBinding(next);
          let err = "";
          if (typeof r.listError === "object") {
            if (r.listError !== null) err = typeof r.listError.error === "string" ? r.listError.error : "";
          }
          setListError(err);
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "未检测到 SurfCore 控制台，任务派发不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [channel]);

      useEffect(() => { void load(); }, [load]);

      /** 统一的写绑定：落盘 + 刷新界面 + 报错可见。 */
      const saveBinding = useCallback(async (patch, okText) => {
        if (savingRef.current) return false;
        savingRef.current = true;
        setBusy(true);
        const r = await dispatchRequest({ action: "set-binding", channel, scope: "channel", patch });
        savingRef.current = false;
        setBusy(false);
        if (r.ok === true) {
          const one = dispatchBinding(r.binding);
          setBinding(one);
          setMsg({ kind: "ok", text: okText });
          return true;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
        return false;
      }, [channel]);

      /** 工作区级联：自动创建 / 挑一个现成目录（手动路径模式由 WorkspaceSessionPicker 托管）。 */
      const pickWorkspace = useCallback(async (value) => {
        if (value === DISPATCH_MANUAL) {
          setMsg({ kind: "warn", text: "填一个目录绝对路径，失焦或点「保存路径」后生效" });
          return;
        }
        if (value === "") {
          await saveBinding({ workspacePath: "", workspaceId: "", sessionId: "" }, "✓ 改回自动创建工作区");
          return;
        }
        await saveBinding({ workspaceId: value, workspacePath: value, sessionId: "" }, "✓ 工作区已切到 " + value);
      }, [saveBinding]);

      /** 手动路径：失焦或点按钮都提交一次（路径由级联组件的输入框给）。 */
      const saveManualPath = useCallback(async (raw) => {
        const next = typeof raw === "string" ? raw.trim() : "";
        if (next === "") {
          setMsg({ kind: "warn", text: "路径不能为空；想用自动创建就回下拉选第一项" });
          return;
        }
        await saveBinding({ workspacePath: next, workspaceId: next, sessionId: "" }, "✓ 工作区路径已保存：" + next);
      }, [saveBinding]);

      /** 会话级联：自动新建 / 取消指定 / 指定某一个会话（cwd 与标题由级联组件查清单传入）。 */
      const pickSession = useCallback(async (value, cwd, title) => {
        if (value === DISPATCH_SESSION_AUTO) {
          await saveBinding({ sessionId: "" }, "✓ 已改为自动新建会话");
          return;
        }
        if (value === DISPATCH_SESSION_NONE) {
          await saveBinding({ sessionId: "" }, "✓ 已取消指定会话");
          return;
        }
        const patch = { sessionId: value };
        if (cwd !== "") {
          patch.workspacePath = cwd;
          patch.workspaceId = cwd;
        }
        const label = title === "" ? value : title;
        await saveBinding(patch, "✓ 已绑定会话：" + label);
      }, [saveBinding]);

      // 开关是立即生效项：拨动就直接落盘。通道开关写 dispatchEnabled。
      const toggleEnabled = useCallback(async (value) => {
        setBusy(true);
        const patch = { dispatchEnabled: value };
        const r = await dispatchRequest({ action: "set-binding", channel, scope: "channel", patch });
        setBusy(false);
        if (r.ok === true) {
          const one = dispatchBinding(r.binding);
          setBinding((prev) => ({ ...prev, dispatchEnabled: one.dispatchEnabled, enabled: one.enabled }));
          setMsg({ kind: "ok", text: one.dispatchEnabled ? "✓ 已开启任务派发" : "✓ 已关闭任务派发" });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "切换失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [channel]);

      const resetBinding = useCallback(async () => {
        setBusy(true);
        const r = await dispatchRequest({ action: "reset-binding", channel, scope: "channel" });
        setBusy(false);
        if (r.ok === true) {
          setMsg({ kind: "ok", text: "✓ 绑定已重置，下次派发会自动重建工作区和会话" });
          await load();
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "重置失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [channel, load]);

      // 下拉清单与级联选择都收在 WorkspaceSessionPicker 里（数据源 /dsh-channels/api/sessions-list）。
      const switchOn = binding.dispatchEnabled;
      const badge = status === "ready" ? (switchOn ? "开" : "关") : "不可用";
      const rows = [];
      rows.push(h("p", null, "长任务（超过 40 字，或含帮我 / 整理 / 研究 / 实现 / 修复这类任务词）不再占用当前对话。开着时，" + label + " 里发来的这类话会甩给绑定的 DSH 会话独立执行，每 60 秒盯一次，完成后回报；正常聊天不受影响。这里的绑定优先生效；没配（工作区、会话都空着）才回落到总览页的全局绑定（工作工作区）。三个通道各绑各的，可以同时用不同工作区。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取派发配置中…"));
      }
      if (status === "ready") {
        if (listError !== "") {
          rows.push(h("div", { className: "cqw-msg cqw-warn" }, listError + "\n→ 开关与绑定仍可用，只是下拉里暂时没有可选项。"));
        }
        rows.push(h(WorkspaceSessionPicker, {
          binding, busy: busy === true,
          firstWorkspaceOption: { value: "", label: "自动创建（state/dispatch/" + channel + "）" },
          workspaceHint: "下拉里是你在用过的目录（按会话数排序）；选「手动填写路径…」可以自己写一个",
          sessionSpecialOptions: [
            { value: DISPATCH_SESSION_AUTO, label: "自动新建会话（首次派发时创建）" },
            { value: DISPATCH_SESSION_NONE, label: "不绑定会话（每次派发新建）" },
          ],
          sessionHint: "只列上面选的工作区里的会话；换工作区这里会跟着换。",
          emptyHint: "还没选工作区：先在上面的下拉里挑一个（或选自动创建），这里才会列出该目录下的会话。",
          onPickWorkspace: (value) => { void pickWorkspace(value); },
          onPickSession: (value, cwd, sessionTitle) => { void pickSession(value, cwd, sessionTitle); },
          onSaveManualPath: (raw) => { void saveManualPath(raw); },
        }));
        rows.push(h(Field, { label: "会话复用策略", hint: "优先复用 = 派发前先在绑定工作区里找最近的空闲会话接着用，不新建；每次新建 = 每次派发都开一个新会话，会话会越堆越多，慎选" },
          h("select", {
            className: "cqw-select",
            value: binding.sessionReuse,
            disabled: busy === true,
            onChange: (e) => {
              const next = e.target.value === "always-new" ? "always-new" : "reuse";
              void saveBinding({ sessionReuse: next }, next === "always-new" ? "✓ 会话复用策略：每次新建" : "✓ 会话复用策略：优先复用最近会话");
            },
          },
            h("option", { value: "reuse" }, "优先复用最近会话（默认）"),
            h("option", { value: "always-new" }, "每次新建"))));
        rows.push(h(Field, { label: "开启任务派发", hint: "关 = 本通道一切照旧，长任务也走正常 AI 回合" },
          h(Check, { checked: switchOn, onChange: (e) => { void toggleEnabled(e.target.checked); } })));
        rows.push(h("div", { className: "cqw-kv" }, h("span", null, "当前绑定"),
          h("span", { className: "cqw-mono" },
            (binding.workspaceId === "" ? "工作区未指定" : binding.workspaceId) + " · "
            + (binding.sessionId === "" ? "会话未指定" : binding.sessionId))));
        const actions = [];
        actions.push(h(Btn, { onClick: () => { void load(); }, disabled: busy === true }, "刷新清单"));
        actions.push(h(Btn, { onClick: () => { void resetBinding(); }, disabled: busy === true }, "重置绑定"));
        rows.push(h("div", { className: "cqw-actions" }, ...actions));
      }
      if (msg !== null) {
        const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : (msg.kind === "warn" ? "cqw-msg cqw-warn" : "cqw-msg cqw-err");
        rows.push(h("div", { className: cls }, msg.text));
      }
      return h("div", { className: "cqw-card" },
        h("h4", null, "任务派发", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }
    // dispatch-card:end

    // emotion-card:begin
    /**
     * 「当前情绪」卡片（2026-12-03，语音页签；架构独立化 Phase A 后改调本插件端点）。
     *
     * 数据流：本组件 ⇄ fetch /dsh-channels/api/emotion ⇄ lib/emotion-state.js
     * ⇄ ~/.dsh/surfcore/channels-emotion.json（channels.json 同级）。
     * 桥接回合结束自动写（auto-turn，经 POST /emotion 推给本插件）；这里手动 set / clear
     * （source=manual）。语音合成（桥接 synthesizeVoiceText 与 dsh-channels test-tts）
     * 按同一套 mood → 风格 id 映射决定情绪念法。
     *
     * 保留独立 emotionRequest 助手（带降级文案，不白屏）；走 /dsh-channels/api 同源。
     */
    const EMOTION_API = "/dsh-channels/api/emotion";

    async function emotionRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(EMOTION_API, init);
      } catch (error) {
        return { ok: false, code: "EMOTION_NETWORK", error: "连不上 SurfCore 控制台", hint: "确认 SurfCore 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        if (Array.isArray(data)) data = null;
      }
      if (data === null) {
        return { ok: false, code: "EMOTION_UNAVAILABLE", error: "未检测到 SurfCore 控制台", hint: "安装并启用 SurfCore 插件后刷新本页" };
      }
      return data;
    }

    /** 情绪时间戳 → "MM-DD HH:mm"（本地时间）。 */
    function emotionTimeLabel(ms) {
      const n = Number(ms);
      if (!Number.isFinite(n)) return "时间未知";
      if (n <= 0) return "时间未知";
      const d = new Date(n);
      const pad = (v) => (v < 10 ? "0" + v : String(v));
      return pad(d.getMonth() + 1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
    }

    /** 手动情绪下拉选项（服务端给 knownMoods + 第一项「自动」）。 */
    const EMOTION_AUTO = "__auto__";

    function EmotionCard({ styles }) {
      const [status, setStatus] = useState("loading");
      const [emotion, setEmotion] = useState(null);
      const [moods, setMoods] = useState([]);
      const [styleId, setStyleId] = useState("");
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState(null);

      const load = useCallback(async () => {
        const r = await emotionRequest(null);
        if (r.ok === true) {
          setEmotion(typeof r.current === "object" && r.current !== null ? r.current : null);
          setMoods(Array.isArray(r.knownMoods) ? r.knownMoods : []);
          setStyleId(typeof r.styleId === "string" ? r.styleId : "");
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "未检测到 SurfCore 控制台") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const pickEmotion = useCallback(async (value) => {
        setBusy(true);
        let r = null;
        if (value === EMOTION_AUTO) {
          r = await emotionRequest({ action: "clear" });
        } else {
          r = await emotionRequest({ action: "set", mood: value, text: "手动设置（设置页）" });
        }
        setBusy(false);
        if (r.ok === true) {
          setMsg({ kind: "ok", text: value === EMOTION_AUTO ? "✓ 已切回自动（跟随对话）" : "✓ 已手动设为「" + value + "」" });
          await load();
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "设置失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [load]);

      if (status === "unavailable") {
        return h("div", { className: "cqw-card" },
          h("h4", null, "当前情绪", h("span", { className: "cqw-badge" }, "不可用")),
          msg !== null ? h("div", { className: "cqw-msg cqw-err" }, msg.text) : null);
      }

      const rows = [];
      rows.push(h("p", null, "语音的念法跟着这里走：AI 每次回复结束会按回复内容自动推断心情（自动跟随），也可以在下面手动定一个。手动设置后合成会一直用这个心情，直到选回「自动」。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取情绪状态中…"));
      }
      if (status === "ready") {
        const emo = emotion;
        rows.push(h("div", { className: "cqw-kv" }, h("span", null, "当前心情"),
          h("span", { className: "cqw-mono" }, emo
            ? `${emo.mood}（强度 ${emo.intensity} · ${emo.source === "manual" ? "手动" : "自动"} · ${emotionTimeLabel(emo.updatedAt)}）`
            : "（无记录，等下一次 AI 回复自动推断）")));
        if (emo && emo.text) {
          rows.push(h("div", { className: "cqw-hint", style: { marginTop: "4px" } }, `依据：${emo.text}`));
        }
        const isAuto = emotion === null;
        const options = [{ value: EMOTION_AUTO, label: "自动（跟随对话）" }];
        for (const one of moods) {
          const label = one === "平静" ? "平静（自动兜底）" : one;
          options.push({ value: one, label });
        }
        // 手动设了未知情绪时下拉要能回显它。
        if (!isAuto) {
          let known = false;
          for (const one of moods) {
            if (one === emotion.mood) { known = true; break; }
          }
          if (!known) options.push({ value: emotion.mood, label: emotion.mood + "（自定义）" });
        }
        rows.push(h(Field, { label: "手动设情绪", hint: "选「自动」恢复跟随；选具体情绪后语音一直用它" },
          h("select", {
            className: "cqw-select cqw-wide",
            value: isAuto ? EMOTION_AUTO : emotion.mood,
            disabled: busy === true,
            onChange: (e) => { void pickEmotion(e.target.value); },
          }, ...options.map((opt) => h("option", { key: opt.value, value: opt.value }, opt.label)))));
        if (!isAuto) {
          // 对应语音风格：服务端只回 styleId，文案用本页自己的 18 风格表查。
          let note = "";
          if (styleId !== "") {
            const list = Array.isArray(styles) ? styles : [];
            for (const one of list) {
              if (one) {
                if (one.id === styleId) {
                  note = one.instructions ? `${one.emoji} ${one.name}：${one.instructions}` : `${one.emoji} ${one.name}`;
                  break;
                }
              }
            }
          }
          if (note !== "") {
            rows.push(h("div", { className: "cqw-hint", style: { marginTop: "4px" } }, `对应语音风格：${note}`));
          } else {
            rows.push(h("div", { className: "cqw-hint", style: { marginTop: "4px" } }, "这个心情没有映射到内置语音风格，合成时按原样念。"));
          }
        }
        if (msg !== null) {
          const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : "cqw-msg cqw-err";
          rows.push(h("div", { className: cls }, msg.text));
        }
      }
      const badge = status === "ready" ? (emotion ? emotion.mood : "自动") : "加载中";
      return h("div", { className: "cqw-card" },
        h("h4", null, "当前情绪", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }
    // emotion-card:end

    // memory-v2-card:begin
    /**
     * 「记忆关联（dsh-memory-v2）」卡片（2026-12-03，总览页；架构独立化 Phase A 后
     * 改调本插件端点，功能主权归 dsh-channels）。
     *
     * 数据流：本组件 ⇄ fetch /dsh-channels/api/memory-v2 ⇄ lib/memory-v2-link.js
     * ⇄ dsh-memory-v2 工厂 API。开关存本插件 channels.json 顶层 memoryV2Enabled；
     * surfcore 桥接经 /memory-v2/context 与 /memory-v2/remember HTTP 回调拿上下文/写记忆。
     * 保留独立 memoryV2Request 助手（带降级文案，不白屏）；零跨包依赖：只 fetch。
     */
    const MEMORY_V2_API = "/dsh-channels/api/memory-v2";

    async function memoryV2Request(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(MEMORY_V2_API, init);
      } catch (error) {
        return { ok: false, code: "MEMORY_V2_NETWORK", error: "连不上 SurfCore 控制台", hint: "确认 SurfCore 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        return { ok: false, code: "MEMORY_V2_UNAVAILABLE", error: "未检测到 SurfCore 控制台", hint: "安装并启用 SurfCore 插件后刷新本页" };
      }
      return data;
    }

    function MemoryV2Card() {
      const [status, setStatus] = useState("loading");
      const [enabled, setEnabled] = useState(false);
      const [moduleLabel, setModuleLabel] = useState("");
      const [moduleFound, setModuleFound] = useState(null);
      const [busy, setBusy] = useState(false);
      const [msg, setMsg] = useState(null);
      const [aiEnabled, setAiEnabled] = useState(false);
      const [aiMode, setAiMode] = useState("session");
      const [aiModel, setAiModel] = useState("");
      const [aiBase, setAiBase] = useState("");
      const [aiKey, setAiKey] = useState("");
      const [aiHasKey, setAiHasKey] = useState(false);
      const [aiConf, setAiConf] = useState("0.6");

      const loadAi = useCallback(async () => {
        try {
          const r = await fetch("/dsh-channels/api/memory-v2/aiscope", { headers: { accept: "application/json" } });
          const d = await r.json();
          if (d && d.ok === true && d.scope) {
            const s = d.scope;
            setAiEnabled(s.enabled === true);
            setAiMode(s.mode === "api" ? "api" : "session");
            setAiConf(String(s.confidence != null ? s.confidence : 0.6));
            const first = (s.apis && s.apis[0]) ? s.apis[0] : null;
            setAiModel(first && first.model ? first.model : "");
            setAiBase(first && first.base ? first.base : "");
            setAiHasKey(first ? first.hasKey === true : false);
            setAiKey("");
          }
        } catch {}
      }, []);
      const saveAi = useCallback(async () => {
        try {
          const apis = (aiBase || aiModel || aiKey) ? [{ name: "primary", base: aiBase, model: aiModel, key: aiKey }] : [];
          const r = await fetch("/dsh-channels/api/memory-v2/aiscope", {
            method: "POST", headers: { "content-type": "application/json", accept: "application/json" },
            body: JSON.stringify({ enabled: aiEnabled, mode: aiMode, confidence: parseFloat(aiConf) || 0.6, apis, selectedApi: "primary" }),
          });
          const d = await r.json();
          setMsg({ kind: d && d.ok === true ? "ok" : "err", text: d && d.ok === true ? "✓ 记忆筛选模型配置已保存" : "✗ 保存失败" });
          if (d && d.ok === true) void loadAi();
        } catch (e) { setMsg({ kind: "err", text: "✗ 保存失败：" + (e && e.message ? e.message : "") }); }
      }, [aiEnabled, aiMode, aiModel, aiBase, aiKey, aiConf, loadAi]);

      const load = useCallback(async () => {
        const r = await memoryV2Request(null);
        if (r.ok === true) {
          setEnabled(r.enabled === true);
          setModuleLabel(typeof r.module === "string" ? r.module : "");
          setModuleFound(r.moduleFound === true);
          setStatus("ready");
          void loadAi();
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "未检测到 SurfCore 控制台") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const toggleEnabled = useCallback(async (next) => {
        setBusy(true);
        const r = await memoryV2Request({ action: "set", enabled: next === true });
        setBusy(false);
        if (r.ok === true) {
          setEnabled(r.enabled === true);
          setMsg({ kind: "ok", text: "✓ " + (r.note ? r.note : (next === true ? "已开启" : "已关闭")) });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      if (status === "unavailable") {
        return h("div", { className: "cqw-card" },
          h("h4", null, "记忆关联（dsh-memory-v2）", h("span", { className: "cqw-badge" }, "不可用")),
          msg !== null ? h("div", { className: "cqw-msg cqw-err" }, msg.text) : null);
      }

      const rows = [];
      rows.push(h("p", null, "开启后 QQ 聊天会按关键词从 memory-v2 自动召回相关记忆、结合当前心情组织上下文（只挂在系统上下文里，不动你的原话）；人格稳定内容会存进加密关键层，召回时只回键名不回明文。开关保存后，宿主重启时桥接的 HTTP 回调即按新开关生效。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取记忆关联状态中…"));
      }
      if (status === "ready") {
        rows.push(h("div", { className: "cqw-kv" }, h("span", null, "v2 模块"), h("span", { className: "cqw-mono" }, moduleLabel ? moduleLabel : "未知")));
        if (moduleFound === false) {
          rows.push(h("div", { className: "cqw-msg cqw-warn" }, "⚠ 没找到 dsh-memory-v2 插件模块：就算开着，聊天里也不会注入任何东西（安全降级，不影响正常聊天）。"));
        }
        rows.push(h(Field, { label: "启用记忆关联", hint: "写入 channels.json 顶层 memoryV2Enabled；宿主重启后桥接回调生效" },
          h(Check, { checked: enabled, onChange: (e) => { void toggleEnabled(e.target.checked); } })));
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "8px", borderTop: "1px solid rgba(255,255,255,.1)", paddingTop: "8px" } }, "记忆筛选模型（工作/感情自动分流）"));
        rows.push(Field({ label: "启用 AI 判定", hint: "开启后按所选模型判定记忆归属；失败自动回落关键词" },
          h(Check, { checked: aiEnabled, onChange: (e) => { setAiEnabled(e.target.checked); } })));
        rows.push(Field({ label: "判定来源", hint: "跟随会话模型零成本；自定义 API 需填地址与模型" },
          h("select", { className: "cqw-select", value: aiMode, onChange: (e) => { setAiMode(e.target.value); } },
            h("option", { value: "session" }, "跟随当前对话模型"),
            h("option", { value: "api" }, "自定义 API"))));
        if (aiMode === "api") {
          rows.push(Field({ label: "API 地址", hint: "OpenAI 兼容端点" },
            h("input", { className: "cqw-input cqw-wide", value: aiBase, onChange: (e) => { setAiBase(e.target.value); }, placeholder: "https://api.xxx.com/v1" })));
          rows.push(Field({ label: "模型名", hint: "如 gpt-4o-mini" },
            h("input", { className: "cqw-input", value: aiModel, onChange: (e) => { setAiModel(e.target.value); }, placeholder: "gpt-4o-mini" })));
          rows.push(Field({ label: "API Key", hint: aiHasKey ? "已保存，留空不变" : "填写密钥" },
            h("input", { type: "password", className: "cqw-input", value: aiKey, onChange: (e) => { setAiKey(e.target.value); }, placeholder: aiHasKey ? "已保存，留空不变" : "API Key" })));
        }
        rows.push(Field({ label: "置信度阈值", hint: "低于此值回落关键词判定" },
          h("input", { className: "cqw-input", value: aiConf, onChange: (e) => { setAiConf(e.target.value); }, placeholder: "0.6" })));
        rows.push(h("div", { className: "cqw-actions" }, h("button", { type: "button", className: "cqw-btn", onClick: () => { void saveAi(); } }, "保存记忆筛选设置")));
        if (msg !== null) {
          const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : "cqw-msg cqw-err";
          rows.push(h("div", { className: cls }, msg.text));
        }
      }
      const badge = status === "ready" ? (enabled ? "已开启" : "已关闭") : "加载中";
      return h("div", { className: "cqw-card" },
        h("h4", null, "记忆关联（dsh-memory-v2）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }
    /* ── 记忆页签（2026-12-08）────────────────────────────────────── */
    function MemorySection() {
      const [status, setStatus] = useState("loading");
      const [stats, setStats] = useState(null);
      const [q, setQ] = useState("");
      const [hits, setHits] = useState([]);
      const [searching, setSearching] = useState(false);
      const [err, setErr] = useState("");
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const r = await fetch("/dsh-channels/api/memory-stats", { headers: { accept: "application/json" } });
            const d = await r.json();
            if (!alive) return;
            if (d && d.ok === true) { setStats(d); setStatus("ready"); }
            else setStatus("unavailable");
          } catch { if (alive) setStatus("unavailable"); }
        })();
        return () => { alive = false; };
      }, []);
      const doSearch = async () => {
        const query = String(q || "").trim();
        if (query === "") return;
        setSearching(true); setErr("");
        try {
          const r = await fetch("/dsh-channels/api/memory-search?q=" + encodeURIComponent(query), { headers: { accept: "application/json" } });
          const d = await r.json();
          if (d && d.ok === true) setHits(Array.isArray(d.hits) ? d.hits : []);
          else setErr(d && d.error ? d.error : "搜索失败");
        } catch (e) { setErr("搜索失败：" + (e && e.message ? e.message : "")); }
        setSearching(false);
      };
      if (status === "loading") return h("div", { className: "cqw-card" }, h("h4", null, "记忆"), h("div", { className: "cqw-hint" }, "读取中…"));
      if (status === "unavailable") return h("div", { className: "cqw-card" }, h("h4", null, "记忆"), h("div", { className: "cqw-msg cqw-err" }, "记忆数据读取失败，请刷新重试。"));
      const rows = [];
      rows.push(h("p", null, "memory-v2 六层记忆分布与检索。数据全在本地。"));
      if (stats && stats.count) {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "8px" } }, "领域 × 层级分布"));
        rows.push(h("div", { className: "cqw-log" }, Object.keys(stats.count).filter((k) => stats.count[k] > 0).map((k, i) =>
          h("div", { key: i }, k + " = " + stats.count[k]))));
        if (stats.mood != null) rows.push(h("div", { className: "cqw-kv", style: { marginTop: "6px" } }, h("span", null, "心境层"), h("span", null, String(stats.mood) + " 条")));
      }
      rows.push(h("div", { className: "cqw-hint", style: { marginTop: "12px", borderTop: "1px solid rgba(255,255,255,.1)", paddingTop: "10px" } }, "检索记忆"));
      rows.push(h("div", { style: { display: "flex", gap: "8px", marginTop: "6px" } },
        h("input", { className: "cqw-input cqw-wide", value: q, placeholder: "输入要回忆的内容，如「人格红线」", onChange: (e) => { setQ(e.target.value); }, onKeyDown: (e) => { if (e.key === "Enter") { void doSearch(); } } }),
        h(Btn, { kind: "primary", onClick: () => { void doSearch(); }, disabled: searching }, searching ? "搜索中…" : "搜索")));
      if (err) rows.push(h("div", { className: "cqw-msg cqw-err" }, err));
      if (hits.length) {
        rows.push(h("div", { style: { marginTop: "10px" } }, hits.map((it, i) => h("div", { key: i, style: { borderTop: i ? "1px solid rgba(255,255,255,.08)" : "none", padding: "8px 0" } },
          h("div", { className: "cqw-hint" }, "[" + (it.domain || "?") + "/" + (it.tier || "?") + "] 匹配 " + (it.score != null ? it.score : "")) ,
          h("div", { style: { whiteSpace: "pre-wrap", fontSize: "12px", lineHeight: "19px", color: "var(--dsw-alias-label-secondary)" } }, String(it.text || "").slice(0, 500))))));
      }
      return h("div", { className: "cqw-card" }, h("h4", null, "记忆"), ...rows);
    }

    // memory-v2-card:end

    /* ── 日记页签（2026-12-08）────────────────────────────────────── */
    function DiarySection() {
      const [status, setStatus] = useState("loading");
      const [items, setItems] = useState([]);
      const [openIdx, setOpenIdx] = useState(-1);
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const r = await fetch("/dsh-channels/api/diary", { headers: { accept: "application/json" } });
            const d = await r.json();
            if (!alive) return;
            if (d && d.ok === true) { setItems(Array.isArray(d.items) ? d.items : []); setStatus("ready"); }
            else setStatus("unavailable");
          } catch { if (alive) setStatus("unavailable"); }
        })();
        return () => { alive = false; };
      }, []);
      if (status === "unavailable") return h("div", { className: "cqw-card" }, h("h4", null, "日记"), h("div", { className: "cqw-msg cqw-err" }, "日记数据读取失败，请刷新重试。"));
      if (status === "loading") return h("div", { className: "cqw-card" }, h("h4", null, "日记"), h("div", { className: "cqw-hint" }, "读取中…"));
      return h("div", { className: "cqw-card" },
        h("h4", null, "日记", h("span", { className: "cqw-badge" }, items.length + " 天")),
        h("p", null, "按天记录的摘录，存在 memory-v2 情感层。点开看全文。"),
        items.length === 0 ? h("div", { className: "cqw-hint" }, "还没有日记。") : h("div", { style: { marginTop: "10px" } },
          items.map((it, i) => h("div", { key: i, style: { borderTop: i ? "1px solid rgba(255,255,255,.08)" : "none", padding: "8px 0" } },
            h("div", { style: { cursor: "pointer", display: "flex", gap: "8px", alignItems: "center" }, onClick: () => setOpenIdx(openIdx === i ? -1 : i) },
              h("span", { style: { color: "var(--dsw-alias-label-primary)", fontWeight: 600 } }, it.date),
              h("span", { className: "cqw-hint" }, openIdx === i ? "收起" : "展开")),
            openIdx === i ? h("pre", { style: { whiteSpace: "pre-wrap", fontSize: "12px", lineHeight: "19px", margin: "6px 0 0", color: "var(--dsw-alias-label-secondary)" } }, it.text) : null))));
    }

    /* ── 心情页签（2026-12-08）────────────────────────────────────── */
    function MoodSection() {
      const [status, setStatus] = useState("loading");
      const [cur, setCur] = useState(null);
      const [dist, setDist] = useState([]);
      const [recent, setRecent] = useState([]);
      const [total, setTotal] = useState(0);
      useEffect(() => {
        let alive = true;
        (async () => {
          try {
            const [r1, r2] = await Promise.all([
              fetch("/dsh-channels/api/emotion", { headers: { accept: "application/json" } }).then((x) => x.json()).catch(() => null),
              fetch("/dsh-channels/api/mood-dist", { headers: { accept: "application/json" } }).then((x) => x.json()).catch(() => null),
            ]);
            if (!alive) return;
            let emoCur = null;
            if (r1 && r1.ok === true) emoCur = r1.current || null;
            if (r2 && r2.ok === true) {
              setDist(Array.isArray(r2.dist) ? r2.dist : []);
              setRecent(Array.isArray(r2.recent) ? r2.recent : []);
              setTotal(Number(r2.total) || 0);
              // 当前心情优先取记忆心境层最新一条；没有再回落到情绪状态
              const lt = r2.latest || null;
              if (lt && lt.mood) setCur({ mood: lt.mood, intensity: lt.intensity, at: lt.createdAt });
              else if (emoCur) setCur(emoCur);
              else setCur(null);
              setStatus("ready");
            } else { setCur(emoCur); setStatus("ready"); }
          } catch { if (alive) setStatus("unavailable"); }
        })();
        return () => { alive = false; };
      }, []);
      if (status === "loading") return h("div", { className: "cqw-card" }, h("h4", null, "心情"), h("div", { className: "cqw-hint" }, "读取中…"));
      if (status === "unavailable") return h("div", { className: "cqw-card" }, h("h4", null, "心情"), h("div", { className: "cqw-msg cqw-err" }, "心情数据读取失败，请刷新重试。"));
      const rows = [];
      rows.push(h("div", { style: { padding: "12px", border: "1px solid rgba(255,255,255,.1)", borderRadius: "8px", marginBottom: "12px" } },
        h("div", { className: "cqw-hint" }, "当前心情"),
        h("div", { style: { fontSize: "20px", fontWeight: 600, marginTop: "4px" } }, cur ? cur.mood : "无记录（自动跟随）"),
        cur && cur.intensity != null ? h("div", { className: "cqw-hint", style: { marginTop: "2px" } }, "强度 " + cur.intensity + (cur.at ? "　" + new Date(cur.at).toLocaleString() : "")) : null));
      rows.push(h("div", { className: "cqw-hint" }, "心情分布（心境层共 " + total + " 条）"));
      if (dist.length === 0) rows.push(h("div", { className: "cqw-hint" }, "还没有心情记录。"));
      else {
        const max = dist[0].count || 1;
        rows.push(h("div", { style: { marginTop: "8px" } }, dist.map((d, i) => h("div", { key: i, style: { display: "flex", alignItems: "center", gap: "8px", margin: "4px 0" } },
          h("span", { style: { minWidth: "56px", fontSize: "12px" } }, d.mood),
          h("div", { style: { flex: 1, height: "14px", background: "rgba(255,255,255,.06)", borderRadius: "3px", overflow: "hidden" } },
            h("div", { style: { width: Math.max(2, Math.round((d.count / max) * 100)) + "%", height: "100%", background: "rgba(120,160,255,.55)" } })),
          h("span", { className: "cqw-hint", style: { minWidth: "64px", textAlign: "right" } }, d.count + (d.avgIntensity != null ? " · " + d.avgIntensity : ""))))));
      }
      if (recent.length) {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "14px", borderTop: "1px solid rgba(255,255,255,.1)", paddingTop: "10px" } }, "最近记录"));
        rows.push(h("div", { className: "cqw-log" }, recent.map((m, i) => h("div", { key: i },
          (m.mood || "") + (m.intensity != null ? "（" + m.intensity + "）" : "") + (m.createdAt ? "  " + new Date(m.createdAt).toLocaleString() : "") + (m.text ? "  " + m.text : "")))));
      }
      return h("div", { className: "cqw-card" }, h("h4", null, "心情"), ...rows);
    }
    // memory-v2-card:end

    // qq-bridge-card:begin
    /**
     * 「独立 QQ 桥（bridge-lite）」卡片（2026-12-03，总览页；架构独立化 Phase D）。
     *
     * 数据流：本组件 ⇄ fetch /dsh-channels/api/qq-bridge ⇄ lib/qq-bridge.js
     * （@snowluma/sdk WS 收事件 + OneBot HTTP 发回，会话投递给 DSH）。
     * 开关/端点/白名单存 channels.json 顶层 qqBridge 段；accessToken 单独走 set-token，
     * 界面只回显掩码。降级：fetch 失败显示不可用文案，不白屏。
     */
    const QQ_BRIDGE_API = "/dsh-channels/api/qq-bridge";

    async function qqBridgeRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(QQ_BRIDGE_API, init);
      } catch (error) {
        return { ok: false, code: "QQ_BRIDGE_NETWORK", error: "连不上 dsh-channels 接口", hint: "确认 dsh-channels 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        return { ok: false, code: "QQ_BRIDGE_UNAVAILABLE", error: "独立 QQ 桥接口不可用", hint: "确认 dsh-channels 插件已启用后刷新本页" };
      }
      return data;
    }

    function BootstrapCard() {
      const [boot, setBoot] = useState(null);
      const [sup, setSup] = useState(null);
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null);

      const refresh = useCallback(async () => {
        const [b, s] = await Promise.all([apiGet("/bootstrap"), apiGet("/supervisor")]);
        setBoot(b);
        setSup(s);
      }, []);

      useEffect(() => { void refresh(); }, [refresh]);

      const startAll = useCallback(async () => {
        setBusy("start-all");
        try {
          const r = await apiPost("/bootstrap", { action: "start-all" }, 120000);
          if (r.ok === true) {
            setMsg({ kind: r.result.allOk === true ? "ok" : "warn", text: r.result.allOk === true ? "全部能力已就绪" : "部分能力没起来，看下面每项的提示" });
          } else {
            setMsg({ kind: "err", text: `一键启动失败：${r.error ? r.error : ""} → ${r.hint ? r.hint : ""}` });
          }
          await refresh();
        } catch (e) {
          setMsg({ kind: "err", text: `一键启动异常：${e ? (e.message ? e.message : e) : e}` });
        } finally {
          setBusy("");
        }
      }, [refresh]);

      const checkNow = useCallback(async () => {
        setBusy("check-now");
        try {
          const r = await apiPost("/supervisor", { action: "check-now" }, 120000);
          setMsg({ kind: r.ok === true ? "ok" : "err", text: r.ok === true ? "巡检完成，状态已刷新" : `巡检失败：${r.error ? r.error : ""}` });
          await refresh();
        } catch (e) {
          setMsg({ kind: "err", text: `巡检异常：${e ? (e.message ? e.message : e) : e}` });
        } finally {
          setBusy("");
        }
      }, [refresh]);

      const setAuto = useCallback(async (next) => {
        setBusy("set-auto");
        try {
          const r = await apiPost("/supervisor", { action: "set", supervisor: { enabled: next, autoStartOnBoot: next } }, 30000);
          setMsg({ kind: r.ok === true ? "ok" : "err", text: r.ok === true ? (next ? "自动启动与巡检已打开" : "自动启动与巡检已关闭") : `保存失败：${r.error ? r.error : ""}` });
          await refresh();
        } catch (e) {
          setMsg({ kind: "err", text: `保存异常：${e ? (e.message ? e.message : e) : e}` });
        } finally {
          setBusy("");
        }
      }, [refresh]);

      const items = boot ? (Array.isArray(boot.items) ? boot.items : []) : [];
      const lastRun = boot ? (boot.lastRun ? boot.lastRun : "") : "";
      const autoOn = sup ? (sup.enabled === true ? sup.autoStartOnBoot === true : false) : false;
      const intervalSec = sup ? (Number(sup.intervalMs) > 0 ? Math.round(Number(sup.intervalMs) / 1000) : 60) : 60;
      const statuses = sup ? (sup.statuses ? sup.statuses : {}) : {};
      const lastCheck = sup ? (sup.lastCheck ? sup.lastCheck : "") : "";

      return h("div", { className: "cqw-card", style: { borderLeft: "4px solid #22a06b" } },
        h("h4", null, "一键启动与自动巡检"),
        h("p", null, "按依赖顺序拉起 DSH 连接、QQ 桥、记忆、派发、B站、抖音；DSH 启动时自动跑一次，之后每 " + intervalSec + " 秒巡检，断线自动重连。凭据只在本地，卡片只看状态。"),
        h("div", { style: { marginTop: "10px", display: "flex", gap: "8px", flexWrap: "wrap" } },
          h(Btn, { kind: "primary", onClick: startAll, disabled: busy !== "" }, busy === "start-all" ? "启动中…" : "一键启动全部"),
          h(Btn, { onClick: checkNow, disabled: busy !== "" }, busy === "check-now" ? "巡检中…" : "立即巡检"),
          h(Btn, { onClick: refresh, disabled: busy !== "" }, "刷新状态"),
          h(Check, { checked: autoOn === true, onChange: (e) => setAuto(e.target.checked) })),
        h("span", { className: "cqw-hint" }, "自动启动 + 巡检"),
        boot ? h("div", { className: "cqw-log", style: { marginTop: "8px" } },
          items.map((it, i) => {
            const st = statuses[it.key] ? statuses[it.key] : {};
            const fail = st.failCount ? `（连败 ${st.failCount} 次${st.autoStopped === true ? "，已停自动重连" : ""}）` : "";
            return h("div", { key: i }, `${it.ok === true ? "✓" : "✗"} ${it.name}：${it.detail ? it.detail : ""}${fail}`);
          })
        ) : h("p", null, "状态读取中…"),
        lastRun ? h("p", { className: "cqw-hint" }, "上次一键启动：" + lastRun) : null,
        lastCheck ? h("p", { className: "cqw-hint" }, "最近巡检：" + lastCheck) : null,
        msg ? h("div", { className: "cqw-msg " + (msg.kind === "ok" ? "cqw-ok" : (msg.kind === "warn" ? "cqw-warn" : "cqw-err")) }, msg.text) : null);
    }

    function QqBridgeCard() {
      const [status, setStatus] = useState("loading");
      const [cfg, setCfg] = useState({ enabled: false, wsUrl: "", httpUrl: "", owner: "", whitelist: [], accessTokenMasked: "", tokenPresent: false, connected: false, sessions: [], lastError: "" });
      const [wsUrl, setWsUrl] = useState("");
      const [httpUrl, setHttpUrl] = useState("");
      const [whitelistText, setWhitelistText] = useState("");
      const [tokenInput, setTokenInput] = useState("");
      // 多条消息合并窗口（2026-12-04）：本地编辑态存秒，保存时换算成毫秒。
      const [mergeWindowSec, setMergeWindowSec] = useState("6");
      const [mergeMaxWaitSec, setMergeMaxWaitSec] = useState("20");
      // 回复等待上限（2026-12-04）：本地编辑态存分钟，保存时换算成毫秒。默认 30，范围 1~60。
      const [replyTimeoutMin, setReplyTimeoutMin] = useState("30");
      // 快速回复等待窗口（2026-12-04）：本地编辑态存秒，保存时换算成毫秒。默认 20，范围 5~60。
      const [quickReplySec, setQuickReplySec] = useState("20");
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null);

      const load = useCallback(async () => {
        const r = await qqBridgeRequest(null);
        if (r.ok === true) {
          setCfg(r);
          setWsUrl(typeof r.wsUrl === "string" ? r.wsUrl : "");
          setHttpUrl(typeof r.httpUrl === "string" ? r.httpUrl : "");
          setWhitelistText(Array.isArray(r.whitelist) ? r.whitelist.join(", ") : "");
          // 合并窗口回显（2026-12-04）：接口回毫秒，界面填秒；缺失/非法回落默认。
          const mwRaw = Number(r.mergeWindowMs === undefined ? 6000 : r.mergeWindowMs);
          const mxRaw = Number(r.mergeMaxWaitMs === undefined ? 20000 : r.mergeMaxWaitMs);
          setMergeWindowSec(String(Math.round((Number.isFinite(mwRaw) ? mwRaw : 6000) / 1000)));
          setMergeMaxWaitSec(String(Math.round((Number.isFinite(mxRaw) ? mxRaw : 20000) / 1000)));
          // 回复等待上限回显：接口回毫秒，界面填分钟；缺失/非法回落 30。
          const rtRaw = Number(r.replyTimeoutMs === undefined ? 1800000 : r.replyTimeoutMs);
          setReplyTimeoutMin(String(Math.round((Number.isFinite(rtRaw) ? rtRaw : 1800000) / 60000)));
          // 快速回复窗口回显（2026-12-04）：接口回毫秒，界面填秒；缺失/非法回落 20。
          const qrRaw = Number(r.quickReplyMs === undefined ? 20000 : r.quickReplyMs);
          setQuickReplySec(String(Math.round((Number.isFinite(qrRaw) ? qrRaw : 20000) / 1000)));
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "独立 QQ 桥接口不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const saveConfig = useCallback(async (nextEnabled) => {
        setBusy("save");
        const body = { action: "set", wsUrl, httpUrl, whitelist: whitelistText,
          // 合并窗口（2026-12-04）：界面填秒，接口收毫秒；空值/非数字回落 6 / 20。
          mergeWindowMs: (Number.isFinite(Number(mergeWindowSec)) ? Number(mergeWindowSec) : 6) * 1000,
          mergeMaxWaitMs: (Number.isFinite(Number(mergeMaxWaitSec)) ? Number(mergeMaxWaitSec) : 20) * 1000,
          // 回复等待上限：界面填分钟，接口收毫秒；空值/非数字回落 30。
          replyTimeoutMs: (Number.isFinite(Number(replyTimeoutMin)) ? Number(replyTimeoutMin) : 30) * 60000,
          // 快速回复窗口：界面填秒，接口收毫秒；空值/非数字回落 20。
          quickReplyMs: (Number.isFinite(Number(quickReplySec)) ? Number(quickReplySec) : 20) * 1000 };
        if (nextEnabled !== undefined) body.enabled = nextEnabled === true;
        const r = await qqBridgeRequest(body);
        setBusy("");
        if (r.ok === true) {
          await load();
          setMsg({ kind: "ok", text: "✓ " + (r.note ? r.note : "已保存") + (nextEnabled === true ? "；宿主重启后 bridge-lite 生效" : "") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [wsUrl, httpUrl, whitelistText, mergeWindowSec, mergeMaxWaitSec, replyTimeoutMin, quickReplySec, load]);

      const saveToken = useCallback(async () => {
        setBusy("token");
        const r = await qqBridgeRequest({ action: "set-token", token: tokenInput });
        setBusy("");
        if (r.ok === true) {
          setTokenInput("");
          await load();
          setMsg({ kind: "ok", text: "✓ " + (r.note ? r.note : "accessToken 已保存（只回掩码）") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [tokenInput, load]);

      const probe = useCallback(async () => {
        setBusy("probe");
        const r = await qqBridgeRequest({ action: "status" });
        setBusy("");
        if (r.ok === true && r.probe) {
          const p = r.probe;
          const lines = [];
          lines.push("WS：" + (p.ws ? p.ws : "未知") + "；HTTP：" + (p.http ? p.http : "未知"));
          if (p.login) {
            if (p.login.nickname) lines.push("登录号：" + p.login.nickname + (p.login.userId ? "（" + p.login.userId + "）" : ""));
          }
          if (p.error) lines.push("错误：" + p.error);
          setMsg({ kind: p.ok === true ? "ok" : "err", text: (p.ok === true ? "✓ 探活通过\n" : "✗ 探活未通过\n") + lines.join("\n") + (p.ok === true ? "" : "\n→ 确认 SnowLuma 网关在跑、wsUrl/httpUrl/accessToken 填对") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "探活失败") + "\n→ " + (r.hint ? r.hint : "确认 SnowLuma 网关在跑") });
      }, []);

      if (status === "unavailable") {
        return h("div", { className: "cqw-card" },
          h("h4", null, "独立 QQ 桥（bridge-lite）", h("span", { className: "cqw-badge" }, "不可用")),
          msg !== null ? h("div", { className: "cqw-msg cqw-err" }, msg.text) : null);
      }

      const rows = [];
      rows.push(h("p", null, "dsh-channels 自带的精简 QQ 桥：不装 SurfCore 也能收发 QQ 消息（主人私聊必回；群聊要在白名单里且被 @ 才回）。只带时间提示、记忆关联和情绪联动，黑话表、表情包、人格卡文件这些高级功能仍在 SurfCore 桥里。"));
      rows.push(h("div", { className: "cqw-msg cqw-warn" }, "⚠ 开启前先在 SurfCore 设置里关掉它的桥接：两个桥同时连同一个 SnowLuma 网关会重复回复。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取独立桥状态中…"));
      }
      if (status === "ready") {
        rows.push(h("div", { className: "cqw-kv" }, h("span", null, "连接"), h("span", { className: "cqw-mono" }, cfg.connected === true ? "已连接" : (cfg.enabled === true ? "已开启但未连接" : "未开启"))));
        rows.push(h("div", { className: "cqw-kv" }, h("span", null, "accessToken"), h("span", { className: "cqw-mono" }, cfg.tokenPresent === true ? cfg.accessTokenMasked : "（未填）")));
        if (cfg.lastError) {
          rows.push(h("div", { className: "cqw-msg cqw-err" }, "最近错误：" + cfg.lastError));
        }
        if (Array.isArray(cfg.sessions)) {
          if (cfg.sessions.length > 0) {
            rows.push(h("div", { className: "cqw-kv" }, h("span", null, "会话绑定"), h("span", { className: "cqw-mono" }, cfg.sessions.length + " 个会话（" + cfg.sessions.slice(0, 3).join("、") + (cfg.sessions.length > 3 ? " …" : "") + "）")));
          }
        }
        rows.push(h(Field, { label: "启用独立 QQ 桥", hint: "写入 channels.json 顶层 qqBridge.enabled；宿主重启后生效" },
          h(Check, { checked: cfg.enabled === true, onChange: (e) => { void saveConfig(e.target.checked); } })));
        rows.push(h(Field, { label: "WebSocket 地址（收消息）", hint: "SnowLuma 网关的 OneBot WebSocket，默认 ws://127.0.0.1:3001" },
          h("input", { className: "cqw-input", value: wsUrl, onChange: (e) => setWsUrl(e.target.value), placeholder: "ws://127.0.0.1:3001" })));
        rows.push(h(Field, { label: "HTTP 地址（发消息）", hint: "OneBot HTTP API，默认 http://127.0.0.1:3000；注意别填成 WS 端口" },
          h("input", { className: "cqw-input", value: httpUrl, onChange: (e) => setHttpUrl(e.target.value), placeholder: "http://127.0.0.1:3000" })));
        rows.push(h(Field, { label: "白名单", hint: "逗号分隔：private:主人QQ 之外的私聊、group:群号；主人私聊不用填，必回" },
          h("input", { className: "cqw-input", value: whitelistText, onChange: (e) => setWhitelistText(e.target.value), placeholder: "group:123456, private:654321" })));
        // 多条消息合并窗口（2026-12-04）：主人连发几条时先攒齐再统一回一条，不再一条一答。
        rows.push(h(Field, { label: "多条消息合并等待（秒）", hint: "连发多条时先攒齐再回：距最后一条静默满这个秒数，才把几条原话并成一条统一回。默认 6，范围 1~30；改完点「保存配置」，保存即生效" },
          h("input", { className: "cqw-input", type: "number", min: "1", max: "30", step: "1", value: mergeWindowSec, onChange: (e) => setMergeWindowSec(e.target.value) })));
        rows.push(h(Field, { label: "最长等待（秒）", hint: "从第一条消息起算的强制上限：一直在发、静默凑不满时，到点也会先回一条，防止永远不回。默认 20，范围 3~120，且不小于合并等待" },
          h("input", { className: "cqw-input", type: "number", min: "3", max: "120", step: "1", value: mergeMaxWaitSec, onChange: (e) => setMergeMaxWaitSec(e.target.value) })));
        // 回复等待上限（2026-12-04）：长任务（备份/工具链连跑很多轮）等得久一点，避免 5 分钟超时丢回复。
        rows.push(h(Field, { label: "回复等待上限（分钟）", hint: "发一句后最多等多久才拿 DSH 的最终答复：长任务会跑很多轮工具，5 分钟太短会丢回复。默认 30，范围 1~60；等满仍没结果会发一句短提示，同会话同轮只发一次。改完点保存配置，即时生效" },
          h("input", { className: "cqw-input", type: "number", min: "1", max: "60", step: "1", value: replyTimeoutMin, onChange: (e) => setReplyTimeoutMin(e.target.value) })));
        // 快速回复窗口（2026-12-04）：投给 DSH 后先只等这么久，拿到就立即回；没拿到登记待补发，
        // 后台等 DSH 做完再简化成短句主动发 QQ。短任务速度不变，长任务不再挂连接死等。
        rows.push(h(Field, { label: "快速回复等待（秒）", hint: "投给 DSH 后先等这个秒数：拿到回复立即回；没拿到就登记待补发，等 DSH 做完后台自动简化成短句发给你。默认 20，范围 5~60；改完点保存配置，即时生效" },
          h("input", { className: "cqw-input", type: "number", min: "5", max: "60", step: "1", value: quickReplySec, onChange: (e) => setQuickReplySec(e.target.value) })));
        rows.push(h("div", { style: { display: "flex", gap: "8px", marginTop: "10px" } },
          h(Btn, { onClick: () => { void saveConfig(undefined); }, disabled: busy === "save" }, busy === "save" ? "保存中…" : "保存配置"),
          h(Btn, { onClick: () => { void probe(); }, disabled: busy === "probe" }, busy === "probe" ? "探活中…" : "探活")));
        rows.push(h(Field, { label: "accessToken", hint: cfg.tokenPresent === true ? "已保存（" + cfg.accessTokenMasked + "）；输入新值再点保存即可重设" : "SnowLuma 网关令牌；首次启动会尝试从 SurfCore 配置迁移，读不到才需要手填" },
          h("input", { className: "cqw-input", type: "password", value: tokenInput, onChange: (e) => setTokenInput(e.target.value), placeholder: cfg.tokenPresent === true ? "已保存（" + cfg.accessTokenMasked + "）" : "粘贴网关 accessToken" })));
        rows.push(h("div", { style: { marginTop: "8px" } },
          h(Btn, { onClick: () => { void saveToken(); }, disabled: busy === "token" }, busy === "token" ? "保存中…" : "保存令牌")));
        if (msg !== null) {
          const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : (msg.kind === "err" ? "cqw-msg cqw-err" : "cqw-msg cqw-warn");
          rows.push(h("div", { className: cls, style: { whiteSpace: "pre-wrap" } }, msg.text));
        }
      }
      const badge = status === "ready"
        ? (cfg.connected === true ? "已连接" : (cfg.enabled === true ? "未连接" : "已关闭"))
        : "加载中";
      return h("div", { className: "cqw-card" },
        h("h4", null, "独立 QQ 桥（bridge-lite）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }
    // qq-bridge-card:end

    // proactive-card:begin
    const QQ_PROACTIVE_API = "/dsh-channels/api/qq-proactive";

    /** 主动开口手动测试端点（trigger-now 会真的发一条 QQ 消息）。 */
    async function qqProactiveRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(QQ_PROACTIVE_API, init);
      } catch (error) {
        return { ok: false, code: "QQ_PROACTIVE_NETWORK", error: "连不上 dsh-channels 接口", hint: "确认 dsh-channels 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        return { ok: false, code: "QQ_PROACTIVE_UNAVAILABLE", error: "主动开口接口不可用", hint: "确认 dsh-channels 插件已启用后刷新本页" };
      }
      return data;
    }
    // proactive-card:end

    /**
     * 「主动开口（自动聊天）」卡片（2026-12-04，QQ 页签）。
     * 数据流：本组件 ⇄ fetch /dsh-channels/api/qq-bridge（GET 读配置 / POST set 存配置）
     *        ⇄ fetch /dsh-channels/api/qq-proactive（trigger-now 手动试一次）。
     * 配置存 channels.json 顶层 qqBridge.proactive；默认全关，主人在此开启。
     */
    function ProactiveCard() {
      const [status, setStatus] = useState("loading");
      const [pro, setPro] = useState({ enabled: false, idleHours: "4", cooldownHours: "6", quietStart: "23:30", quietEnd: "08:30", maxPerDay: "3", chatRecallEnabled: false, chatRecallChance: "20", chatRecallMinTurns: "3", chatRecallMaxPerDay: "2", chatRecallMaxPerSession: "5" });
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null);
      const [recallKey, setRecallKey] = useState("");
      const [sessions, setSessions] = useState([]);
      // 语音优先回复（2026-12-04）：三个配置的本地编辑态；总开关直接由开关组件给值。
      const [voiceEnabled, setVoiceEnabled] = useState(false);
      const [voiceMaxChars, setVoiceMaxChars] = useState("80");
      const [voiceKeepText, setVoiceKeepText] = useState(true);

      const load = useCallback(async () => {
        const r = await qqBridgeRequest(null);
        if (r.ok === true) {
          const p = r.proactive ? r.proactive : {};
          setPro({
            enabled: p.enabled === true,
            idleHours: String(p.idleHours === undefined ? 4 : p.idleHours),
            cooldownHours: String(p.cooldownHours === undefined ? 6 : p.cooldownHours),
            quietStart: typeof p.quietStart === "string" ? p.quietStart : "23:30",
            quietEnd: typeof p.quietEnd === "string" ? p.quietEnd : "08:30",
            maxPerDay: String(p.maxPerDay === undefined ? 3 : p.maxPerDay),
            chatRecallEnabled: p.chatRecallEnabled === true,
            chatRecallChance: String(Math.round(Number(p.chatRecallChance === undefined ? 0.2 : p.chatRecallChance) * 100)),
            chatRecallMinTurns: String(p.chatRecallMinTurns === undefined ? 3 : p.chatRecallMinTurns),
            chatRecallMaxPerDay: String(p.chatRecallMaxPerDay === undefined ? 2 : p.chatRecallMaxPerDay),
            chatRecallMaxPerSession: String(p.chatRecallMaxPerSession === undefined ? 5 : p.chatRecallMaxPerSession),
          });
          const vr = r.voiceReply ? r.voiceReply : {};
          setVoiceEnabled(vr.enabled === true);
          setVoiceMaxChars(String(vr.maxChars === undefined ? 80 : vr.maxChars));
          setVoiceKeepText(vr.keepText !== false);
          const list = Array.isArray(r.sessions) ? r.sessions : [];
          setSessions(list);
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "主动开口接口不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const save = useCallback(async (nextEnabled) => {
        setBusy("save");
        const enabled = nextEnabled === undefined ? pro.enabled === true : nextEnabled === true;
        const r = await qqBridgeRequest({
          action: "set",
          proactive: {
            enabled,
            idleHours: Number(pro.idleHours),
            cooldownHours: Number(pro.cooldownHours),
            quietStart: pro.quietStart,
            quietEnd: pro.quietEnd,
            maxPerDay: Number(pro.maxPerDay),
            chatRecallEnabled: pro.chatRecallEnabled === true,
            chatRecallChance: Number(pro.chatRecallChance) / 100,
            chatRecallMinTurns: Number(pro.chatRecallMinTurns),
            chatRecallMaxPerDay: Number(pro.chatRecallMaxPerDay),
            chatRecallMaxPerSession: Number(pro.chatRecallMaxPerSession),
          },
        });
        setBusy("");
        if (r.ok === true) {
          await load();
          setMsg({ kind: "ok", text: "✓ " + (enabled ? "主动开口已开启：宿主重启后开始按时间检查" : "主动开口已关闭") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [pro, load]);

      const trigger = useCallback(async () => {
        setBusy("trigger");
        const r = await qqProactiveRequest({ action: "trigger-now" });
        setBusy("");
        if (r.ok === true) {
          const list = Array.isArray(r.triggered) ? r.triggered : [];
          const lines = [];
          if (list.length === 0) lines.push("这轮没有会话需要开口");
          for (const one of list) {
            const key = one.key ? one.key : "（未知会话）";
            if (one.sent === true) lines.push("✓ " + key + "：" + (one.preview ? one.preview : "（已发出）"));
            else lines.push("✗ " + key + "（" + (one.reason ? one.reason : "未发送") + "）");
          }
          const skipped = Array.isArray(r.skipped) ? r.skipped : [];
          if (skipped.length > 0) {
            lines.push("跳过：" + skipped.slice(0, 4).map((s) => (s.key ? s.key : "?") + "（" + (s.reason ? s.reason : "") + "）").join("、"));
          }
          const anySent = Number(r.sent) > 0;
          setMsg({ kind: anySent ? "ok" : "warn", text: (anySent ? "✓ 已主动发出\n" : "✗ 没发出去\n") + lines.join("\n") + "\n" + (r.note ? r.note : "") });
          await load();
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "触发失败") + "\n→ " + (r.hint ? r.hint : "确认独立 QQ 桥已开启、会话已存在") });
      }, [load]);

      // 聊天中联想：立即对该会话跑一次（忽略概率与间隔轮数，仍要求召回非空）。
      const recallNow = useCallback(async () => {
        const key = String(recallKey === "" ? (sessions.length > 0 ? sessions[0] : "") : recallKey).trim();
        if (key === "") {
          setMsg({ kind: "warn", text: "先填一个会话 key（形如 private:1427162657），或先让桥接跑过一轮对话" });
          return;
        }
        setBusy("recall");
        const r = await qqProactiveRequest({ action: "recall-now", key });
        setBusy("");
        if (r.ok === true) {
          if (r.sent === true) {
            setMsg({ kind: "ok", text: "✓ " + key + " 已追加一条联想：" + (r.preview ? r.preview : "（已发出）") + "\n" + (r.note ? r.note : "") });
          } else {
            setMsg({ kind: "warn", text: "✗ " + key + " 没发出去（" + (r.reason ? r.reason : "未知") + "）\n→ " + (r.note ? r.note : "") });
          }
          await load();
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "联想失败") + "\n→ " + (r.hint ? r.hint : "确认独立 QQ 桥已开启、会话已存在") });
      }, [recallKey, sessions, load]);

      // 语音优先（2026-12-04）：保存三个开关（不传 nextEnabled = 保持当前开关值，只改字数/文字版）。
      const saveVoiceReply = useCallback(async (nextEnabled) => {
        setBusy("voice");
        const r = await qqBridgeRequest({
          action: "set",
          voiceReplyEnabled: nextEnabled === undefined ? voiceEnabled === true : nextEnabled === true,
          voiceReplyMaxChars: Number(voiceMaxChars),
          voiceReplyKeepText: voiceKeepText === true,
        });
        setBusy("");
        if (r.ok === true) {
          await load();
          setMsg({ kind: "ok", text: "✓ " + (r.note ? r.note : "语音优先设置已保存") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, [voiceEnabled, voiceMaxChars, voiceKeepText, load]);

      // 语音优先（2026-12-04）：TTS 通路测试 —— 只合成不发送，不碰会话与配额。
      const runVoiceTest = useCallback(async () => {
        setBusy("voicetest");
        const r = await qqProactiveRequest({ action: "voice-test" });
        setBusy("");
        if (r.ok === true) {
          setMsg({ kind: "ok", text: "✓ TTS 通路正常\n" + (r.note ? r.note : "") + "\n测试音频（路径已脱敏）：" + (r.path ? r.path : "（未返回路径）") + (r.exists === true ? "（已落盘）" : "") });
          return;
        }
        setMsg({ kind: "err", text: "✗ " + (r.error ? r.error : "TTS 通路测试失败") + "\n→ " + (r.hint ? r.hint : "确认本地 TTS 服务（8765）在跑") + "\n聊天回复不受影响：语音失败会自动降级为文字" });
      }, []);

      if (status === "unavailable") {
        return h("div", { className: "cqw-card" },
          h("h4", null, "主动开口（自动聊天）", h("span", { className: "cqw-badge" }, "不可用")),
          msg !== null ? h("div", { className: "cqw-msg cqw-err" }, msg.text) : null);
      }
      const rows = [];
      rows.push(h("p", null, "最后一次聊天超过设定时长后，自己结合记忆联想主动说一句。只在独立 QQ 桥开启时工作；安静时段、两次间隔内、当天次数用完时都不会发。"));
      if (status === "loading") {
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "6px" } }, "读取主动开口配置中…"));
      }
      if (status === "ready") {
        rows.push(h(Field, { label: "启用主动开口", hint: "默认关；开启后每 5 分钟检查一次，宿主重启生效" },
          h(Check, { checked: pro.enabled === true, onChange: (e) => { void save(e.target.checked); } })));
        rows.push(h(Field, { label: "多久没说话触发（小时）", hint: "最后一次聊天距现在超过这个小时数才触发；默认 4" },
          h("input", { className: "cqw-input", type: "number", min: "0.5", step: "0.5", value: pro.idleHours, onChange: (e) => setPro({ ...pro, idleHours: e.target.value }) })));
        rows.push(h(Field, { label: "两次之间最少间隔（小时）", hint: "两次主动开口之间至少隔这么久；默认 6" },
          h("input", { className: "cqw-input", type: "number", min: "0.5", step: "0.5", value: pro.cooldownHours, onChange: (e) => setPro({ ...pro, cooldownHours: e.target.value }) })));
        rows.push(h(Field, { label: "每天最多几次", hint: "按本地日期算；默认 3；填 0 表示不限" },
          h("input", { className: "cqw-input", type: "number", min: "0", step: "1", value: pro.maxPerDay, onChange: (e) => setPro({ ...pro, maxPerDay: e.target.value }) })));
        rows.push(h(Field, { label: "安静时段（开始）", hint: "北京时间 HH:MM；支持跨午夜（如 23:30）" },
          h("input", { className: "cqw-input", value: pro.quietStart, onChange: (e) => setPro({ ...pro, quietStart: e.target.value }), placeholder: "23:30" })));
        rows.push(h(Field, { label: "安静时段（结束）", hint: "北京时间 HH:MM；两个时间填一样表示不设安静时段" },
          h("input", { className: "cqw-input", value: pro.quietEnd, onChange: (e) => setPro({ ...pro, quietEnd: e.target.value }), placeholder: "08:30" })));

        // ── 聊天中联想找话题（2026-12-04）──
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "12px", paddingTop: "10px", borderTop: ".5px solid var(--dsw-alias-border-l2)" } },
          "下面这组管聊天中的联想：正常回复发出之后，偶尔顺着记忆再补一句。补的那句是单独一条消息，不会混进正常回复里。每天和每段对话的次数到了上限就不再补。"));
        rows.push(h(Field, { label: "聊天中联想找话题", hint: "默认关；开启后按下面的概率偶尔追加一条，记忆召回为空就不发" },
          h(Check, { checked: pro.chatRecallEnabled === true, onChange: (e) => setPro({ ...pro, chatRecallEnabled: e.target.checked }) })));
        rows.push(h(Field, { label: "每轮触发概率（%）", hint: "0~100；默认 20。填 0 等于不发，填 100 每轮都试一次" },
          h("input", { className: "cqw-input", type: "number", min: "0", max: "100", step: "5", value: pro.chatRecallChance, onChange: (e) => setPro({ ...pro, chatRecallChance: e.target.value }) })));
        rows.push(h(Field, { label: "最少间隔轮数", hint: "距上次联想至少隔几轮；默认 3，防止连着补话" },
          h("input", { className: "cqw-input", type: "number", min: "0", step: "1", value: pro.chatRecallMinTurns, onChange: (e) => setPro({ ...pro, chatRecallMinTurns: e.target.value }) })));
        rows.push(h(Field, { label: "每天最多几次", hint: "聊天中联想每天最多补几句；按本地日期算，跨天自动重置；默认 2；填 0 表示不限" },
          h("input", { className: "cqw-input", type: "number", min: "0", step: "1", value: pro.chatRecallMaxPerDay, onChange: (e) => setPro({ ...pro, chatRecallMaxPerDay: e.target.value }) })));
        rows.push(h(Field, { label: "每段对话最多几次", hint: "同一段连续聊天里最多补几句；隔了 30 分钟没说话就算新一段；默认 5；填 0 表示不限" },
          h("input", { className: "cqw-input", type: "number", min: "0", step: "1", value: pro.chatRecallMaxPerSession, onChange: (e) => setPro({ ...pro, chatRecallMaxPerSession: e.target.value }) })));

        rows.push(h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
          h(Btn, { onClick: () => { void save(undefined); }, disabled: busy === "save" }, busy === "save" ? "保存中…" : "保存设置"),
          h(Btn, { onClick: () => { void trigger(); }, disabled: busy === "trigger" }, busy === "trigger" ? "触发中…" : "立即试一次")));

        rows.push(h(Field, { label: "联想手动测试（会话 key）", hint: "填 private:1427162657 或 group:123456；留空用最近一个会话" },
          h("input", { className: "cqw-input cqw-wide", value: recallKey, placeholder: sessions.length > 0 ? sessions[0] : "private:1427162657", onChange: (e) => setRecallKey(e.target.value) })));
        rows.push(h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
          h(Btn, { onClick: () => { void recallNow(); }, disabled: busy === "recall" }, busy === "recall" ? "联想中…" : "立即联想一次")));

        // ── 语音优先回复（2026-12-04）──
        rows.push(h("div", { className: "cqw-hint", style: { marginTop: "12px", paddingTop: "10px", borderTop: ".5px solid var(--dsw-alias-border-l2)" } },
          "下面这组管语音优先回复：开着的时候，不超过字数上限的回复会先合成一条语音发出来（用「语音」页签里配的音色），主动开口与聊天联想同样生效。TTS 失败或网关不支持语音时自动退回文字，不会卡住正常聊天；连续 3 次失败会自动停用本轮语音（重启 DSH 恢复）。"));
        rows.push(h(Field, { label: "语音优先回复", hint: "默认关；正常回复、主动开口、聊天联想三条路径统一生效" },
          h(Check, { checked: voiceEnabled === true, onChange: (e) => { setVoiceEnabled(e.target.checked); void saveVoiceReply(e.target.checked); } })));
        rows.push(h(Field, { label: "超过多少字仍发文字", hint: "回复超过这个字数就只发文字（长内容语音体验差）；默认 80，范围 10~600" },
          h("input", { className: "cqw-input", type: "number", min: "10", max: "600", step: "10", value: voiceMaxChars, onChange: (e) => setVoiceMaxChars(e.target.value) })));
        rows.push(h(Field, { label: "语音成功时同时发文字版（默认关）", hint: "默认关：语音发出去就不再发文字（互斥）；语音失败时永远只发文字；想要对照再打开，保存语音设置后生效" },
          h(Check, { checked: voiceKeepText === true, onChange: (e) => setVoiceKeepText(e.target.checked) })));
        rows.push(h("div", { style: { display: "flex", gap: "8px", marginTop: "8px" } },
          h(Btn, { onClick: () => { void saveVoiceReply(undefined); }, disabled: busy === "voice" }, busy === "voice" ? "保存中…" : "保存语音设置"),
          h(Btn, { onClick: () => { void runVoiceTest(); }, disabled: busy === "voicetest" }, busy === "voicetest" ? "合成中…" : "测一次 TTS 通路（不真发消息）")));

        if (msg !== null) {
          const cls = msg.kind === "ok" ? "cqw-msg cqw-ok" : (msg.kind === "err" ? "cqw-msg cqw-err" : "cqw-msg cqw-warn");
          rows.push(h("div", { className: cls, style: { whiteSpace: "pre-wrap" } }, msg.text));
        }
      }
      const badge = status === "ready" ? (pro.enabled === true ? "已开启" : "已关闭") : "加载中";
      return h("div", { className: "cqw-card" },
        h("h4", null, "主动开口（自动聊天）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }
    // proactive-card:end

    /**
     * 「B站调度器（独立）」卡片（2026-12-03，总览页；架构独立化 Phase E）。
     * 数据流：本组件 ⇄ fetch /dsh-channels/api/bili-scheduler ⇄ lib/bili/scheduler.js。
     * 开关/四类时段存 channels.json 顶层 biliScheduler 段；频控硬顶（评论每小时 ≤2、
     * 动态每类每日 ≤1）写在调度器里，配置只许更严。失败文案带下一步。
     */
    const BILI_SCHEDULER_API = "/dsh-channels/api/bili-scheduler";

    async function biliSchedulerRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(BILI_SCHEDULER_API, init);
      } catch (error) {
        return { ok: false, code: "BILI_SCHEDULER_NETWORK", error: "连不上 dsh-channels 接口", hint: "确认 dsh-channels 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        return { ok: false, code: "BILI_SCHEDULER_UNAVAILABLE", error: "B站 调度器接口不可用", hint: "确认 dsh-channels 插件已启用后刷新本页" };
      }
      return data;
    }

    function BiliSchedulerCard() {
      const [status, setStatus] = useState("loading");
      const [cfg, setCfg] = useState({ enabled: false, dynamics: {}, todaySent: {}, dueNow: [], commentsLastHour: 0, commentQuotaPerHour: 2, credPresent: false, credName: "", lastRun: "", lastError: "", note: "" });
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null);

      const load = useCallback(async () => {
        const r = await biliSchedulerRequest(null);
        if (r.ok === true) {
          setCfg(r);
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "B站 调度器接口不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const setEnabled = useCallback(async (next) => {
        setBusy("save");
        const r = await biliSchedulerRequest({ action: "set", enabled: next === true });
        setBusy("");
        if (r.ok === true) {
          await load();
          setMsg({ kind: "ok", text: "✓ " + (next === true ? "已开启（重启 DSH 后常驻；SurfCore 的 B站 调度必须先关掉）" : "已关闭") });
          return;
        }
        setMsg({ kind: "err", text: (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "重试一次") });
      }, [load]);

      const runOnce = useCallback(async (kind) => {
        setBusy(kind ? `run-${kind}` : "run");
        const body = kind ? { action: "run-once", kind } : { action: "run-once" };
        const r = await biliSchedulerRequest(body);
        setBusy("");
        if (r.ok === true) {
          await load();
          const res = r.result ? r.result : {};
          const why = res.why ? `（${res.why}）` : "";
          const warn = res.ok === false;
          setMsg({ kind: warn ? "warn" : "ok", text: `✓ 手动一轮完成${why}；状态行已刷新` });
          return;
        }
        setMsg({ kind: "err", text: (r.error ? r.error : "触发失败") + "\n→ " + (r.hint ? r.hint : "确认 DSH 在线、B站 绑定会话存在、cookie 有效") });
      }, [load]);

      const badge = status === "ready" ? (cfg.enabled === true ? "已开启" : "已关闭") : (status === "loading" ? "加载中" : "不可用");
      const kindLabels = { best: "一类·精选", game: "二类·游戏", anime: "三类·动画", gaming: "四类·游戏区" };
      const rows = [
        h("p", { className: "cqw-note", key: "note" },
          "开启前先在 SurfCore 设置里关掉它的 B站 调度（两套同跑会重复发动态/超频）。"
          + "频控硬顶：评论每小时 ≤2、动态每类每日 ≤1、私信回复间隔 ≥60 秒；过点不补。"),
        status === "ready"
          ? h("div", { key: "grid" },
              h(Field, { label: "启用独立调度器", hint: "写入 channels.json 顶层 biliScheduler.enabled；重启 DSH 后常驻" },
                h(Btn, { kind: cfg.enabled === true ? "ghost" : "primary", onClick: () => setEnabled(cfg.enabled !== true), disabled: busy === "save" },
                  busy === "save" ? "保存中…" : (cfg.enabled === true ? "关闭" : "开启"))),
              h(Field, { label: "四类动态时段", hint: `配额：评论 ${cfg.commentsLastHour}/${cfg.commentQuotaPerHour}（近 1 小时）；到点：${Array.isArray(cfg.dueNow) ? (cfg.dueNow.length ? cfg.dueNow.join(" / ") : "无") : "无"}` },
                h("div", null, ["best", "game", "anime", "gaming"].map((k) => {
                  const dyn = cfg.dynamics ? (cfg.dynamics[k] ? cfg.dynamics[k] : "-") : "-";
                  const sent = cfg.todaySent ? (cfg.todaySent[k] === true ? "✓已发" : "·未发") : "·未发";
                  return `${kindLabels[k]} ${dyn} ${sent}`;
                }).join("　"))),
              h(Field, { label: "凭据 / 状态", hint: cfg.lastError ? `上次错误：${cfg.lastError}` : "cookie 存在即代表可发；凭据本身永不回显" },
                h("div", null, `${cfg.credPresent === true ? `✓ cookie 有效${cfg.credName ? `（${cfg.credName}）` : ""}` : "✗ 凭据缺失：先在通道页完成 B站 登录"}${cfg.lastRun ? `　最近一轮：${cfg.lastRun.slice(0, 19).replace("T", " ")}` : ""}`)))
          : null,
        msg ? h("div", { className: msg.kind === "err" ? "cqw-err" : "cqw-ok", key: "msg" }, msg.text) : null,
        status === "ready"
          ? h("div", { style: { marginTop: "10px" }, key: "actions" },
              h(Btn, { onClick: () => runOnce(""), disabled: busy.startsWith("run") }, busy === "run" ? "触发中…" : "手动跑一轮（按当前时段）"),
              " ",
              h(Btn, { onClick: () => runOnce("best"), disabled: busy.startsWith("run") }, "跑一类"),
              " ",
              h(Btn, { onClick: () => runOnce("game"), disabled: busy.startsWith("run") }, "跑二类"),
              " ",
              h(Btn, { onClick: () => runOnce("anime"), disabled: busy.startsWith("run") }, "跑三类"),
              " ",
              h(Btn, { onClick: () => runOnce("gaming"), disabled: busy.startsWith("run") }, "跑四类"))
          : null,
      ];
      return h("div", { className: "cqw-card" },
        h("h4", null, "B站调度器（独立）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }

    /**
     * 「抖音行为（独立）」卡片（2026-12-03，总览页；架构独立化 Phase E）。
     * 开关存 channels.json 顶层 douyinBehavior 段；dsh-douyin-watch 插件缺失时
     * 开关开着也不跑（available=false 强制 disabled），卡片给出安装提示。
     */
    const DOUYIN_BEHAVIOR_API = "/dsh-channels/api/douyin-behavior";

    async function douyinBehaviorRequest(body) {
      let res = null;
      try {
        const init = { headers: { accept: "application/json" } };
        if (body !== null) {
          init.method = "POST";
          init.headers["content-type"] = "application/json";
          init.body = JSON.stringify(body);
        }
        res = await fetch(DOUYIN_BEHAVIOR_API, init);
      } catch (error) {
        return { ok: false, code: "DOUYIN_BEHAVIOR_NETWORK", error: "连不上 dsh-channels 接口", hint: "确认 dsh-channels 插件已启用，然后刷新本页" };
      }
      let text = "";
      try { text = await res.text(); } catch { text = ""; }
      let data = null;
      try { data = text === "" ? null : JSON.parse(text); } catch { data = null; }
      if (typeof data !== "object") data = null;
      if (data === null) {
        return { ok: false, code: "DOUYIN_BEHAVIOR_UNAVAILABLE", error: "抖音行为接口不可用", hint: "确认 dsh-channels 插件已启用后刷新本页" };
      }
      return data;
    }

    function DouyinBehaviorCard() {
      const [status, setStatus] = useState("loading");
      const [cfg, setCfg] = useState({ enabled: false, available: false, effectiveEnabled: false, intervalMinutes: 60, lastRun: "", wroteCount: 0, lastError: "", note: "" });
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null);

      const load = useCallback(async () => {
        const r = await douyinBehaviorRequest(null);
        if (r.ok === true) {
          setCfg(r);
          setStatus("ready");
          return;
        }
        setStatus("unavailable");
        setMsg({ kind: "err", text: (r.error ? r.error : "抖音行为接口不可用") + "\n→ " + (r.hint ? r.hint : "刷新页面重试") });
      }, []);

      useEffect(() => { void load(); }, [load]);

      const setEnabled = useCallback(async (next) => {
        setBusy("save");
        const r = await douyinBehaviorRequest({ action: "set", enabled: next === true });
        setBusy("");
        if (r.ok === true) {
          await load();
          setMsg({ kind: "ok", text: "✓ " + (next === true ? "已开启（插件缺失时不会跑；重启 DSH 后常驻）" : "已关闭") });
          return;
        }
        setMsg({ kind: "err", text: (r.error ? r.error : "保存失败") + "\n→ " + (r.hint ? r.hint : "重试一次") });
      }, [load]);

      const badge = status === "ready"
        ? (cfg.effectiveEnabled === true ? "运行中" : (cfg.available === true ? "已关闭" : "插件缺失"))
        : (status === "loading" ? "加载中" : "不可用");
      const rows = [
        h("p", { className: "cqw-note", key: "note" },
          "精简版只做「每小时整理一次刷到内容进 memory-v2」+ 私信收发（复用内置 douyin-send），不做自动发帖。"
          + "开启前先在 SurfCore 设置里关掉它的抖音行为（两套同跑会重复）。"),
        status === "ready"
          ? h("div", { key: "grid" },
              h(Field, { label: "启用独立抖音行为", hint: cfg.available === true ? `插件已探测到；每 ${cfg.intervalMinutes} 分钟一轮` : "dsh-douyin-watch 插件没探测到：装好插件并重启 DSH 后再打开开关" },
                h(Btn, { kind: cfg.enabled === true ? "ghost" : "primary", onClick: () => setEnabled(cfg.enabled !== true), disabled: busy === "save" },
                  busy === "save" ? "保存中…" : (cfg.enabled === true ? "关闭" : "开启"))),
              h(Field, { label: "插件探测", hint: cfg.lastError ? `上次错误：${cfg.lastError}` : "探测不到时开关开着也强制不跑" },
                h("div", null, `${cfg.available === true ? "✓ dsh-douyin-watch 已安装" : "✗ 未探测到 dsh-douyin-watch"}${cfg.wroteCount ? `　已写记忆 ${cfg.wroteCount} 条` : ""}${cfg.lastRun ? `　最近：${cfg.lastRun.slice(0, 19).replace("T", " ")}` : ""}`)))
          : null,
        msg ? h("div", { className: msg.kind === "err" ? "cqw-err" : "cqw-ok", key: "msg" }, msg.text) : null,
      ];
      return h("div", { className: "cqw-card" },
        h("h4", null, "抖音行为（独立）", h("span", { className: "cqw-badge" }, badge)),
        ...rows);
    }


    /**
     * B站 扫码绑定弹窗（照搬 SurfCore BiliQrModal 交互）。
     * 显示二维码 → 轮询 → 已扫码提示 → 成功刷新 → 取消/重新生成。
     * 二维码 img 固定白底（background #ffffff），否则扫不出来。
     */
    function BiliQrModal({ target = "owner", onClose, onConfirmed }) {
      const [state, setState] = useState({ phase: "starting" });
      const [allowSameAsOwner, setAllowSameAsOwner] = useState(false);
      const idRef = useRef("");
      const confirmedRef = useRef(onConfirmed);
      useEffect(() => { confirmedRef.current = onConfirmed; }, [onConfirmed]);

      const start = useCallback(async () => {
        idRef.current = "";
        setState({ phase: "starting" });
        try {
          const result = await apiPost("/bili/qr/start", { target: target, allowSameAsOwner: allowSameAsOwner }, 120000);
          if (!result.ok) throw new Error(result.error ? result.error : "扫码失败");
          if (!result.id) throw new Error("没拿到会话 id");
          if (!result.image) throw new Error("没拿到二维码");
          idRef.current = result.id;
          setState({ phase: "waiting", id: result.id, image: result.image, expected: result.expected ? result.expected : {} });
        } catch (e) {
          const message = String(e ? (e.message ? e.message : e) : "错误");
          const hint = message.indexOf("未知接口") >= 0 ? "（插件还是旧代码：重启 DSH 后这个接口才注册）" : "";
          setState({ phase: "error", error: message + hint });
        }
      }, [allowSameAsOwner, target]);

      useEffect(() => { start(); }, [start]);

      useEffect(() => {
        const id = state.id;
        if (!id || (state.phase !== "waiting" && state.phase !== "scanned")) return undefined;
        let stopped = false;
        const timer = setInterval(async () => {
          try {
            const result = await apiGet(`/bili/qr/poll?id=${encodeURIComponent(id)}`);
            if (stopped) return;
            const status = result.status ? result.status : "";
            if (status === "confirmed") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "confirmed", account: result.account ? result.account : {} });
              if (confirmedRef.current) confirmedRef.current(result.account ? result.account : {});
              return;
            }
            if (status === "scanned") {
              setState((s) => ({ ...s, phase: "scanned" }));
              return;
            }
            if (status === "expired") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "expired" });
              return;
            }
            if (status === "wrong-account") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "error", error: result.error ? result.error : "扫错账号" });
              return;
            }
            if (status === "failed") {
              stopped = true; clearInterval(timer); idRef.current = "";
              setState({ phase: "error", error: result.error ? result.error : "扫码失败" });
              return;
            }
          } catch {
            /* 网络抖动继续轮询；过期由宿主判 expired */
          }
        }, 1500);
        return () => { stopped = true; clearInterval(timer); };
      }, [state.id, state.phase]);

      useEffect(() => () => {
        const id = idRef.current;
        idRef.current = "";
        if (id) apiPost("/bili/qr/cancel", { id }).catch(() => {});
      }, []);

      const close = async () => {
        const id = idRef.current;
        idRef.current = "";
        if (id) await apiPost("/bili/qr/cancel", { id }).catch(() => {});
        if (onClose) onClose();
      };

      let live = false;
      if (state.phase === "waiting") live = true;
      if (state.phase === "scanned") live = true;
      return h("div", { className: "cqw-modal-backdrop", onClick: (e) => { if (e.target === e.currentTarget) close(); } },
        h("div", { className: "cqw-modal" },
          h("h3", null, target === "fish" ? "扫码绑定紫轩的 B站 账号" : "扫码绑定主人的 B站 账号"),
          state.phase === "starting" ? h("p", { className: "cqw-hint" }, "正在打开 B站 登录页并取二维码…（约 5~10 秒）") : null,
          live ? h("div", null,
            h("img", { src: state.image, alt: "B站登录二维码", className: "cqw-qr-img" }),
            h("p", { className: "cqw-hint", style: { textAlign: "center" } },
              state.phase === "scanned" ? "已扫码，请在手机上确认登录" : "打开 B站 App → 扫一扫 → 确认登录"),
            h("p", { className: "cqw-hint", style: { textAlign: "center" } }, "只保存 cookie 用来读取登录态；SESSDATA 不回显、不外发。"),
            state.expected ? (state.expected.mid ? h("p", { className: "cqw-hint", style: { textAlign: "center" } }, `期望账号：${state.expected.name ? state.expected.name : "主人"}（${state.expected.mid}）；扫错号会被拒绝。`) : null) : null
          ) : null,
          state.phase === "confirmed" ? h("div", null,
            h("p", { style: { textAlign: "center", color: "var(--dsw-alias-state-success-primary,#2fbf71)", fontWeight: 600 } }, "✅ 登录成功"),
            h("p", { style: { textAlign: "center" } }, `${state.account.name ? state.account.name : "（未取到昵称）"}（${state.account.mid ? state.account.mid : "?"}）`),
            h("p", { className: "cqw-hint", style: { textAlign: "center" } }, "已写入本地凭据文件。两个设置页（Channels / SurfCore）共用这份凭据，不用重复扫。")
          ) : null,
          state.phase === "expired" ? h("div", null,
            h("p", { className: "cqw-err" }, "二维码已过期。"),
            h("p", { className: "cqw-hint" }, "点下面「重新生成」再试一次。")) : null,
          state.phase === "error" ? h("div", null,
            h("p", { className: "cqw-err" }, `✗ ${state.error ? state.error : "扫码失败"}`),
            h("p", { className: "cqw-hint" }, "点「重新生成」再试；仍失败确认本机有 Edge，并重启 DSH 后重试。")) : null,
          h("div", { className: "cqw-actions", style: { justifyContent: "center" } },
            state.phase === "confirmed" ? h(Btn, { onClick: close }, "完成") : null,
            live ? null : (state.phase === "confirmed" ? null : h(Btn, { onClick: start }, "重新生成")),
            h(Btn, { onClick: close }, "取消"))
        )
      );
    }

    function App() {
      useCss();
      const [tab, setTab] = useState("overview");
      const [busy, setBusy] = useState("");
      const [msg, setMsg] = useState(null); // { kind: ok|err|warn, text }
      const [cfg, setCfg] = useState(null);
      const [doctor, setDoctor] = useState(null); // { channels: [...] }
      const [setupLog, setSetupLog] = useState("");
  const [qqSetup, setQqSetup] = useState(null);
  const [slLogin, setSlLogin] = useState(null);
      const [voiceTts, setVoiceTts] = useState(null);
      const [envReport, setEnvReport] = useState(null); // { items, summary }
      const [envLog, setEnvLog] = useState("");
      const [qrOpen, setQrOpen] = useState(""); // B站 扫码绑定弹窗：owner / fish
      const [dySelf, setDySelf] = useState(null);
  const [dyBindSelf, setDyBindSelf] = useState(null); // 抖音当前登录号（whoami）
  const [dyLogin, setDyLogin] = useState(null);
      const [dyClaim, setDyClaim] = useState(null); // 抖音认领结果

      // 表单态（config GET 一次，编辑全在本地，保存一次性 PUT）
      const [form, setForm] = useState(null);
      const [voiceForm, setVoiceForm] = useState(null);
      // 音色/情绪选项（GET /voice/options 一次；失败则前端降级，不白屏）
      const [voiceOptions, setVoiceOptions] = useState(null); // { voices, styles, currentVoice, currentStyleId, currentStyleInstructions }

      const load = useCallback(async () => {
        const r = await apiGet("/config");
        if (r.ok) {
          setCfg(r);
          setForm({
            ownerQQ: r.ownerQQ ? String(r.ownerQQ) : "",
            qq: {
              enabled: r.channels.qq.enabled === true,
              httpUrl: r.channels.qq.httpUrl ? String(r.channels.qq.httpUrl) : "",
              wsUrl: r.channels.qq.wsUrl ? String(r.channels.qq.wsUrl) : "",
              accessToken: r.channels.qq.tokenMasked ? String(r.channels.qq.tokenMasked) : "",
            },
            bili: {
              enabled: r.channels.bili.enabled === true,
              credFile: r.channels.bili.credFile ? String(r.channels.bili.credFile) : "",
              biliTools: r.channels.bili.biliTools ? String(r.channels.bili.biliTools) : "",
            },
            douyin: {
              enabled: r.channels.douyin.enabled === true,
              homeDir: r.channels.douyin.homeDir ? String(r.channels.douyin.homeDir) : "",
              imSend: r.channels.douyin.imSend ? String(r.channels.douyin.imSend) : "",
              browser: r.channels.douyin.browser ? String(r.channels.douyin.browser) : "",
            },
          });
          setVoiceForm({
            enabled: r.voice.enabled === true,
            localUrl: r.voice.localUrl ? String(r.voice.localUrl) : "",
            cloudUrl: r.voice.cloudUrl ? String(r.voice.cloudUrl) : "",
            route: r.voice.route ? String(r.voice.route) : "local",
            timeoutMs: String(r.voice.timeoutMs ? r.voice.timeoutMs : 60000),
            maxChars: String(r.voice.maxChars ? r.voice.maxChars : 120),
            character: r.voice.character ? String(r.voice.character) : "",
            outDir: r.voice.outDir ? String(r.voice.outDir) : "",
            styleId: r.voice.styleId ? String(r.voice.styleId) : "",
            styleInstructions: r.voice.styleInstructions ? String(r.voice.styleInstructions) : "",
            emotionFollow: r.voice.emotionFollow !== false,
          });
        } else {
          setMsg({ kind: "err", text: `读配置失败：${r.error}\n→ ${r.hint}` });
        }
        // 音色/情绪清单：失败就静默降级（下拉退化成当前音色 + 18 内置情绪），不白屏不抛。
        const o = await apiGet("/voice/options");
        if (o && o.ok === true) {
          setVoiceOptions({
            voices: Array.isArray(o.voices) ? o.voices : [],
            styles: Array.isArray(o.styles) ? o.styles : [],
            currentVoice: o.currentVoice ? String(o.currentVoice) : "",
            currentStyleId: o.currentStyleId ? String(o.currentStyleId) : "",
          });
        } else {
          setVoiceOptions({ voices: [], styles: [], currentVoice: "", currentStyleId: "" });
        }
      }, []);

      // 静默拉 doctor 填顶部状态灯：页面加载不拉会让三个灯一直停在灰色「未自检」态，
      // 即使后端 /doctor 正常。手动「自检」按钮仍走 runDoctor 显示完整反馈。
      const fetchDoctor = useCallback(async () => {
        const r = await apiPost("/doctor", {}, 60000);
        if (r.ok !== false) {
          setDoctor(r);
          if (r.voice) setVoiceTts(r.voice);
        }
        return r;
      }, []);

      const runDoctor = useCallback(async () => {
        setBusy("doctor");
        const r = await fetchDoctor();
        setBusy("");
        if (r.ok !== false) {
          setMsg({ kind: r.ok === true ? "ok" : "warn", text: `三通道自检完成：就绪 ${r.ready}/${r.total}` + (r.voice ? `；语音：${r.voice.detail ? r.voice.detail : ""}` : "") });
        } else {
          setMsg({ kind: "err", text: `自检失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [fetchDoctor]);

      useEffect(() => { load(); void fetchDoctor(); }, [load, fetchDoctor]);

      const runDyWhoami = useCallback(async () => {
        setBusy("dy-whoami");
        setDySelf(null);
        const r = await apiGet("/douyin/whoami", 120000);
        setBusy("");
        if (r.ok === true) {
          setDySelf({ ok: true, nick: r.nick ? String(r.nick) : "", sec_uid: r.sec_uid ? String(r.sec_uid) : "", uid: r.uid ? String(r.uid) : "" });
          setMsg({ kind: "ok", text: `当前登录号：${r.nick ? r.nick : "（没取到昵称）"}` });
        } else {
          setDySelf({ ok: false, error: r.error ? String(r.error) : "检测失败", hint: r.hint ? String(r.hint) : "" });
          setMsg({ kind: "err", text: `检测失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, []);

      const runDyLogin = useCallback(async () => {
    setBusy("dy-login");
    setDyLogin(null);
    try {
      // 要等人在浏览器窗口里手动登录，最多 5 分钟 —— 超时给足
      const r = await apiPost("/douyin/login", {}, 400000);
      setDyLogin(r);
      if (r.ok) load();
    } catch (e) {
      setDyLogin({ ok: false, error: String(e && e.message ? e.message : e), hint: "" });
    } finally {
      setBusy("");
    }
  }, [load]);
  const runDyBindSelf = useCallback(async () => {
    setBusy("dy-bind-self");
    setDyBindSelf(null);
    try {
      const r = await apiPost("/douyin/bind-self", {}, 150000);
      setDyBindSelf(r);
      if (r.ok) load();
    } catch (e) {
      setDyBindSelf({ ok: false, error: String(e && e.message ? e.message : e), hint: "" });
    } finally {
      setBusy("");
    }
  }, [load]);
  const runDyClaim = useCallback(async () => {
        setBusy("dy-claim");
        setDyClaim(null);
        const r = await apiPost("/douyin/claim", {}, 120000);
        setBusy("");
        if (r.ok === true) {
          setDyClaim({ ok: true, nick: r.nick ? String(r.nick) : "", sec_uid: r.sec_uid ? String(r.sec_uid) : "", savedAt: r.savedAt ? String(r.savedAt) : "" });
          setMsg({ kind: "ok", text: `已认领「${r.nick ? r.nick : "?"}」为主人（写 owner.json）；正在刷新状态…` });
          load();
        } else {
          setDyClaim({ ok: false, error: r.error ? String(r.error) : "认领失败", hint: r.hint ? String(r.hint) : "" });
          setMsg({ kind: "err", text: `认领失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [load]);

      const save = useCallback(async () => {
        if (!form) return;
        setBusy("save");
        const r = await apiPut("/config", {
          ownerQQ: form.ownerQQ,
          channels: {
            qq: { enabled: form.qq.enabled, httpUrl: form.qq.httpUrl, wsUrl: form.qq.wsUrl, accessToken: form.qq.accessToken },
            bili: { enabled: form.bili.enabled, credFile: form.bili.credFile, biliTools: form.bili.biliTools },
            douyin: { enabled: form.douyin.enabled, homeDir: form.douyin.homeDir, imSend: form.douyin.imSend, browser: form.douyin.browser },
          },
        });
        setBusy("");
        if (r.ok) {
          setMsg({ kind: "ok", text: "已保存（掩码字段没有变化，真实凭据未动）" });
          await load();
        } else {
          setMsg({ kind: "err", text: `保存失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [form, load]);

      const runSlDownloadPage = useCallback(async () => {
    setBusy("sl-page");
    try {
      const r = await apiPost("/qq/snowluma-download-page", {}, 30000);
      if (r.ok !== true) setSlLogin({ ok: false, error: r.error ? r.error : "打不开下载页", hint: r.hint ? r.hint : "" });
    } catch (e) {
      setSlLogin({ ok: false, error: String(e && e.message ? e.message : e), hint: "" });
    } finally {
      setBusy("");
    }
  }, []);

  const runSlLogin = useCallback(async () => {
    setBusy("sl-login");
    setSlLogin(null);
    try {
      const r = await apiPost("/qq/snowluma-login", {}, 400000);
      setSlLogin(r);
      if (r.ok) load();
    } catch (e) {
      setSlLogin({ ok: false, error: String(e && e.message ? e.message : e), hint: "" });
    } finally {
      setBusy("");
    }
  }, [load]);

  const runQqSetup = useCallback(async () => {
    setBusy("qq-setup");
    setQqSetup(null);
    try {
      const r = await apiPost("/setup", { only: "qq" }, 120000);
      setQqSetup(r);
      if (r.ok) load();
    } catch (e) {
      setQqSetup({ ok: false, error: String(e && e.message ? e.message : e), hint: "" });
    } finally {
      setBusy("");
    }
  }, [load]);
  const runSetup = useCallback(async () => {
        setBusy("setup");
        setSetupLog("向导运行中（探测三通道凭据并写回 channels.json）…");
        const r = await apiPost("/setup", {}, 180000);
        setBusy("");
        if (r.ok !== false) {
          const rep = r.report ? r.report : {};
          const lines = [];
          const order = ["qq", "bili", "douyin"];
          const label = { qq: "QQ（SnowLuma / OneBot）", bili: "B站（cookie 直连）", douyin: "抖音（浏览器自动化）" };
          for (let i = 0; i < order.length; i += 1) {
            const ch = rep[order[i]];
            if (!ch) continue;
            lines.push(`${ch.ready === true ? "✓" : "✗"} ${label[order[i]]}`);
            const steps = Array.isArray(ch.steps) ? ch.steps : [];
            for (let j = 0; j < steps.length; j += 1) {
              const s = steps[j];
              lines.push(`  ${s.ok === true ? "✓" : "✗"} ${s.step}：${s.detail ? s.detail : ""}`);
              if (s.ok !== true) {
                if (s.fix) lines.push(`      → ${s.fix}`);
              }
            }
          }
          const sum = rep.summary ? rep.summary : {};
          lines.push("", `已就绪：${sum.ready ? sum.ready.join(" / ") : "（无）"}`);
          lines.push(`还差：${sum.notReady ? sum.notReady.join(" / ") : "（无）"}`);
          setSetupLog(lines.join("\n"));
          setMsg({ kind: sum.ok === true ? "ok" : "warn", text: `向导完成：就绪 ${sum.ready ? sum.ready.length : 0}/3` });
          await load();
        } else {
          setSetupLog(r.error ? `${r.error}\n→ ${r.hint ? r.hint : ""}` : "向导失败");
          setMsg({ kind: "err", text: `向导失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [load]);

      const testSend = useCallback(async () => {
        setBusy("test-send");
        const r = await apiPost("/test-send", {}, 60000);
        setBusy("");
        if (r.ok) {
          setMsg({ kind: "ok", text: `QQ 发送测试成功：${r.detail ? r.detail : ""}` });
        } else {
          setMsg({ kind: "err", text: `QQ 发送测试失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, []);

      const saveVoice = useCallback(async () => {
        if (!voiceForm) return;
        setBusy("save-voice");
        const r = await apiPut("/voice", {
          voice: {
            enabled: voiceForm.enabled,
            localUrl: voiceForm.localUrl,
            cloudUrl: voiceForm.cloudUrl,
            route: voiceForm.route === "cloud" ? "cloud" : "local",
            timeoutMs: Number(voiceForm.timeoutMs) > 0 ? Number(voiceForm.timeoutMs) : 60000,
            maxChars: Number(voiceForm.maxChars) > 0 ? Number(voiceForm.maxChars) : 120,
            character: voiceForm.character,
            outDir: voiceForm.outDir,
            styleId: voiceForm.styleId ? String(voiceForm.styleId) : "",
            styleInstructions: voiceForm.styleInstructions ? String(voiceForm.styleInstructions) : "",
            emotionFollow: voiceForm.emotionFollow !== false,
          },
        });
        setBusy("");
        if (r.ok) {
          setMsg({ kind: "ok", text: "语音配置已保存" });
          await load();
        } else {
          setMsg({ kind: "err", text: `语音保存失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [voiceForm, load]);

      const testTts = useCallback(async () => {
        setBusy("test-tts");
        const r = await apiPost("/voice/test-tts", {}, 120000);
        setBusy("");
        if (r.ok) {
          setMsg({ kind: "ok", text: r.detail ? r.detail : "合成成功" });
        } else {
          setMsg({ kind: "err", text: `TTS 测试失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, []);

      const testVoiceSend = useCallback(async () => {
        setBusy("test-voice-send");
        const r = await apiPost("/voice/test-send", {}, 120000);
        setBusy("");
        if (r.ok) {
          setMsg({ kind: "ok", text: `语音发送测试成功：${r.detail ? r.detail : ""}` });
        } else {
          setMsg({ kind: "err", text: `语音发送失败（${r.step ? r.step : "?"}）：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, []);

      const chResult = (name) => {
        if (!doctor) return null;
        if (!doctor.channels) return null;
        for (let i = 0; i < doctor.channels.length; i += 1) {
          if (doctor.channels[i].channel === name) return doctor.channels[i];
        }
        return null;
      };

      // ── 环境体检 / 一键安装（第三棒）──
      const runEnvCheck = useCallback(async () => {
        setBusy("env-check");
        setEnvLog("体检中（探测 DSH / SnowLuma / Chrome / TTS / ffmpeg / Node）…");
        const r = await apiGet("/env-check");
        setBusy("");
        if (r.ok !== false) {
          setEnvReport(r);
          const s = r.summary ? r.summary : {};
          setEnvLog(r.text ? r.text : `就绪 ${s.ready}/${s.total}`);
          setMsg({ kind: r.ok === true ? "ok" : "warn", text: `环境体检完成：就绪 ${s.ready ? s.ready : 0}/${s.total ? s.total : 0}` });
        } else {
          setEnvLog(`${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}`);
          setMsg({ kind: "err", text: `环境体检失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, []);

      const runEnvInstall = useCallback(async (confirm) => {
        setBusy("env-install");
        const doDry = confirm !== true;
        setEnvLog(doDry ? "预览中（dry-run：只列步骤清单，不动任何东西）…" : "执行中（按清单逐项安装）…");
        const r = await apiPost("/env-install", { dry: doDry, confirm: confirm === true }, 660000);
        setBusy("");
        if (r.ok !== false) {
          setEnvLog(r.text ? r.text : JSON.stringify(r.plan ? r.plan : r.steps ? r.steps : {}, null, 1));
          if (r.dry === true) {
            setMsg({ kind: "warn", text: `dry-run 完成：待执行 ${r.todoCount ? r.todoCount : 0} 步。核对上面清单，没问题再点「确认执行安装」。` });
          } else {
            setMsg({ kind: r.ok === true ? "ok" : "warn", text: r.ok === true ? "安装动作执行完成。指引类步骤（SnowLuma/TTS/登录）按上面提示手动做完，再点「重新体检」复核。" : "部分步骤失败，看日志里的 ✗ 行与 → 修复提示。" });
          }
          await runEnvCheck();
        } else {
          setEnvLog(`${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}`);
          setMsg({ kind: "err", text: `安装失败：${r.error ? r.error : ""}\n→ ${r.hint ? r.hint : ""}` });
        }
      }, [runEnvCheck]);

      const setF = (path, value) => {
        setForm((prev) => {
          if (!prev) return prev;
          const next = JSON.parse(JSON.stringify(prev));
          const parts = path.split(".");
          let node = next;
          for (let i = 0; i < parts.length - 1; i += 1) node = node[parts[i]];
          node[parts[parts.length - 1]] = value;
          return next;
        });
      };
      const setV = (key, value) => {
        setVoiceForm((prev) => {
          if (!prev) return prev;
          const next = { ...prev };
          next[key] = value;
          return next;
        });
      };

      const globalMsg = msg ? h("div", { className: "cqw-msg " + (msg.kind === "ok" ? "cqw-ok" : (msg.kind === "warn" ? "cqw-warn" : "cqw-err")) }, msg.text) : null;

      let body = null;
      if (tab === "overview") {
        const qq = chResult("qq");
        const bili = chResult("bili");
        const dy = chResult("douyin");
        body = h("div", null,
          h(BootstrapCard),
          h("div", { className: "cqw-card" },
            h("h4", null, "通道状态"),
            h("p", null, "三个社交通道的就绪状态（凭据一律掩码，不显示明文）。点「自检」刷新。"),
            h("div", { style: { marginTop: "10px", display: "flex", gap: "8px", flexWrap: "wrap" } },
              h(ChannelDot, { result: qq, label: "QQ" }),
              h(ChannelDot, { result: bili, label: "B站" }),
              h(ChannelDot, { result: dy, label: "抖音" })),
            doctor ? h("div", { className: "cqw-log" },
              doctor.channels.map((c, i) => {
                let tail = "";
                if (c.ready !== true) {
                  if (c.fix) tail = `  → ${c.fix}`;
                }
                return h("div", { key: i }, `${c.ready === true ? "✓" : "✗"} ${c.channel}：${c.detail ? c.detail : ""}${tail}`);
              })
            ) : null),
          h(DispatchCard, { channel: "", scope: "global" }),
          h(MemoryV2Card),
          h("div", { className: "cqw-card" },
            h("h4", null, "首次运行向导"),
            h("p", null, "一条命令把三通道的凭据自动探测出来写进 channels.json（SnowLuma token、B站 cookie 文件、抖音 home）。换电脑后先跑这个。"),
            h("div", { style: { marginTop: "10px" } },
              h(Btn, { kind: "primary", onClick: runSetup, disabled: busy === "setup" }, busy === "setup" ? "向导运行中…" : "一键运行向导")),
            setupLog ? h("div", { className: "cqw-log" }, setupLog) : null),
          h("div", { className: "cqw-card" },
            h("h4", null, "配置文件"),
            h("div", { className: "cqw-kv" }, h("span", null, "路径"), h("span", { className: "cqw-mono" }, cfg ? (cfg.file ? cfg.file : "~/.dsh/surfcore/channels.json") : "…")),
            h("div", { className: "cqw-kv" }, h("span", null, "主人 QQ"), h("span", { className: "cqw-mono" }, cfg ? cfg.ownerQQ : "…")),
            h("div", { className: "cqw-kv" }, h("span", null, "语音通道"), h("span", null, voiceTts ? `${voiceTts.ready === true ? "✓ " : "✗ "}${voiceTts.detail ? voiceTts.detail : ""}` : "…"))),
          h("div", { style: { display: "flex", gap: "8px" } },
            h(Btn, { onClick: runDoctor, disabled: busy === "doctor" }, busy === "doctor" ? "自检中…" : "自检"),
            h(Btn, { onClick: () => load(), disabled: busy === "save" }, "重新读取")));
      } else if (tab === "qq") {
        body = form ? h("div", null,
          h("div", { className: "cqw-card" },
            h("h4", null, "一键绑定 QQ（推荐）"),
            h("p", null, "本机 SnowLuma 登录着就能用：点一下自动找到它的 token 和端口、写好配置、顺便验活。token 只写本地文件，不回显、不外发。"),
            h("div", { className: "cqw-actions" },
              h(Btn, { kind: "primary", onClick: runQqSetup, disabled: busy === "qq-setup" }, busy === "qq-setup" ? "绑定中…" : "一键绑定 QQ"),
              h(Btn, { onClick: runSlLogin, disabled: busy === "sl-login" }, busy === "sl-login" ? "等 QQ 客户端登录…" : "一键启动 SnowLuma"),
              h(Btn, { onClick: runDoctor, disabled: busy === "doctor" }, busy === "doctor" ? "验活中…" : "验活（连通性）"),
              h(Btn, { onClick: testSend, disabled: busy === "test-send" }, busy === "test-send" ? "发送中…" : "发消息测试（发给自己）")),
            qqSetup ? h("div", { className: "cqw-msg " + (qqSetup.ok === true ? "cqw-ok" : "cqw-err") },
              qqSetup.ok === true
                ? `✓ QQ 已绑定${qqSetup.report && qqSetup.report.config && qqSetup.report.config.ownerQQ ? "（主人 " + qqSetup.report.config.ownerQQ + "）" : ""}`
                : `✗ ${qqSetup.error ? qqSetup.error : "绑定没成功"}\n→ ${qqSetup.hint ? qqSetup.hint : ""}`) : null,
            qqSetup && qqSetup.text ? h("div", { className: "cqw-log" }, qqSetup.text) : null),
            slLogin ? h("div", { className: "cqw-msg " + (slLogin.ok === true ? "cqw-ok" : "cqw-err") },
              slLogin.ok === true
                ? "✓ SnowLuma 已登录（QQ " + (slLogin.uin ? slLogin.uin : "?") + "），配置已自动写好"
                : "✗ " + (slLogin.error ? slLogin.error : "没等到登录") + "\n→ " + (slLogin.hint ? slLogin.hint : "")) : null,
          h("div", { className: "cqw-card" },
            h("h4", null, "手动填写（备选）"),
            h("p", null, "自动绑定不了时才用；凭据只显示掩码，掩码原样传回不会覆盖真实值。"),
            h(Field, { label: "启用 QQ 通道" }, h(Check, { checked: form.qq.enabled, onChange: (e) => setF("qq.enabled", e.target.checked) })),
            h(Field, { label: "主人 QQ 号", hint: "私聊/语音只发给这个人；改这里以后所有闸门跟着变" },
              h("input", { className: "cqw-input", value: form.ownerQQ, onChange: (e) => setF("ownerQQ", e.target.value) })),
            h(Field, { label: "HTTP 地址", hint: "OneBot HTTP 服务（默认 3000）" },
              h("input", { className: "cqw-input cqw-wide", value: form.qq.httpUrl, onChange: (e) => setF("qq.httpUrl", e.target.value) })),
            h(Field, { label: "WebSocket 地址", hint: "OneBot WS（默认 3001，桥接用）" },
              h("input", { className: "cqw-input cqw-wide", value: form.qq.wsUrl, onChange: (e) => setF("qq.wsUrl", e.target.value) })),
            h(Field, { label: "accessToken（掩码）", hint: "与 SnowLuma onebot_*.json 一致；没改就保持掩码" },
              h("input", { className: "cqw-input cqw-wide", value: form.qq.accessToken, onChange: (e) => setF("qq.accessToken", e.target.value) })),
            h("div", { className: "cqw-actions" },
              h(Btn, { kind: "primary", onClick: save, disabled: busy === "save" }, busy === "save" ? "保存中…" : "保存")),
            globalMsg),
          h(ProactiveCard),
          h(DispatchCard, { channel: "qq", scope: "channel" }),
          h("div", { style: { height: "1px" } })) : h("p", null, "配置读取中…");
      } else if (tab === "bili") {
        body = form ? h("div", null,
          h("div", { className: "cqw-card" },
            h("h4", null, "扫码绑定账号（推荐）"),
            h("p", null, "用 B站 App 扫二维码绑定主人账号，和 SurfCore 设置页同一套。扫码只写本地凭据文件，SESSDATA 不回显、不外发；与 SurfCore 共用同一份凭据，扫一次两边都可用（会校验 mid 防串号）。"),
            h("div", { className: "cqw-actions" },
              h("div", { style: { display: "flex", gap: "8px", flexWrap: "wrap" } }, h(Btn, { kind: "primary", onClick: () => setQrOpen("owner") }, "扫码绑定主人账号"), h(Btn, { onClick: () => setQrOpen("fish") }, "扫码绑定紫轩账号")),
              h(Btn, { onClick: runDoctor, disabled: busy === "doctor" }, busy === "doctor" ? "验活中…" : "验活（登录态）"))),
          h("div", { className: "cqw-card" },
            h("h4", null, "手动填 cookie（备选）"),
            h("p", null, "Edge 不可用 / 扫码失败时才用。cookie 存在凭据文件里，界面只显示路径与状态，不显示 cookie 内容。"),
            h(Field, { label: "启用 B站 通道" }, h(Check, { checked: form.bili.enabled, onChange: (e) => setF("bili.enabled", e.target.checked) })),
            h(Field, { label: "凭据文件（cookie）", hint: '{"sessdata":"…","bili_jct":"…","buvid3":"…"}；路径改动只在保存后生效' },
              h("input", { className: "cqw-input cqw-wide", value: form.bili.credFile, onChange: (e) => setF("bili.credFile", e.target.value) })),
            h(Field, { label: "B站 工具链覆盖", hint: "留空用包内置工具链；仅换工具链时才填 cli.mjs 绝对路径" },
              h("input", { className: "cqw-input cqw-wide", value: form.bili.biliTools, onChange: (e) => setF("bili.biliTools", e.target.value) })),
            h("div", { className: "cqw-actions" },
              h(Btn, { kind: "primary", onClick: save, disabled: busy === "save" }, busy === "save" ? "保存中…" : "保存")),
            globalMsg),
          h(BiliSchedulerCard),
          h(DispatchCard, { channel: "bili", scope: "channel" }),
          h("div", { style: { height: "1px" } })) : h("p", null, "配置读取中…");
      } else if (tab === "douyin") {
        body = form ? h("div", null,
          h("div", { className: "cqw-card" },
            h("h4", null, "抖音账号绑定"),
            h("p", null, "抖音不扫码，登录态就是浏览器里的 cookie。要绑别的号：点「打开浏览器登录抖音号」，在弹出的窗口里登录想绑的那个号，登录完脚本自动存下来并记为紫轩号（self.json）。「认领当前会话为主人」= 把你点开的私信对端记为主人（owner.json）。两个身份分开存。"),
            cfg ? h("div", null,
              h("div", { className: "cqw-kv" }, h("span", null, "已认领主人（昵称）"), h("span", { className: "cqw-mono" }, cfg.channels.douyin.ownerName ? String(cfg.channels.douyin.ownerName) : "（未认领）")),
              h("div", { className: "cqw-kv" }, h("span", null, "已认领主人（sec_uid）"), h("span", { className: "cqw-mono" }, cfg.channels.douyin.ownerSecUid ? String(cfg.channels.douyin.ownerSecUid) : "（未认领）"))) : null,
            dySelf ? h("div", { className: "cqw-msg " + (dySelf.ok === true ? "cqw-ok" : "cqw-err") },
              dySelf.ok === true
                ? `当前登录号：${dySelf.nick ? dySelf.nick : "（没取到昵称）"}（sec_uid ${dySelf.sec_uid ? dySelf.sec_uid : "?"}）`
                : `✗ ${dySelf.error ? dySelf.error : "检测失败"}\n→ ${dySelf.hint ? dySelf.hint : ""}`) : null,
            dyClaim ? h("div", { className: "cqw-msg " + (dyClaim.ok === true ? "cqw-ok" : "cqw-err") },
              dyClaim.ok === true
                ? `✓ 已认领「${dyClaim.nick ? dyClaim.nick : "?"}」为主人`
                : `✗ ${dyClaim.error ? dyClaim.error : "认领失败"}\n→ ${dyClaim.hint ? dyClaim.hint : ""}`) : null,
            h("div", { className: "cqw-actions" },
              h(Btn, { onClick: runDyWhoami, disabled: busy === "dy-whoami" }, busy === "dy-whoami" ? "检测中…" : "检测当前登录号"),
              h(Btn, { kind: "primary", onClick: runDyClaim, disabled: busy === "dy-claim" }, busy === "dy-claim" ? "认领中…" : "认领当前会话为主人"),
              h(Btn, { kind: "primary", onClick: runDyLogin, disabled: busy === "dy-login" }, busy === "dy-login" ? "等你在窗口里登录…" : "打开浏览器登录抖音号"),
              h(Btn, { onClick: runDyBindSelf, disabled: busy === "dy-bind-self" }, busy === "dy-bind-self" ? "读取中…" : "读取当前登录号并绑定"))),            dyLogin ? h("div", { className: "cqw-msg " + (dyLogin.ok === true ? "cqw-ok" : "cqw-err") },
              dyLogin.ok === true
                ? `✓ 已登录并绑定「${dyLogin.nick ? dyLogin.nick : "?"}」${dyLogin.cookie_saved ? "（登录态已保存）" : ""}`
                : `✗ ${dyLogin.error ? dyLogin.error : "登录没完成"}\n→ ${dyLogin.hint ? dyLogin.hint : ""}`) : null,
            dyBindSelf ? h("div", { className: "cqw-msg " + (dyBindSelf.ok === true ? "cqw-ok" : "cqw-err") },
              dyBindSelf.ok === true
                ? `✓ 已把「${dyBindSelf.nick ? dyBindSelf.nick : "?"}」绑定为紫轩账号`
                : `✗ ${dyBindSelf.error ? dyBindSelf.error : "绑定失败"}\n→ ${dyBindSelf.hint ? dyBindSelf.hint : ""}`) : null,
          h("div", { className: "cqw-card" },
            h("h4", null, "抖音（浏览器自动化）"),
            h("p", null, "home 目录带 chrome-profile 与登录痕迹；认领人/浏览器由向导探测，可手动改。"),
            h(Field, { label: "启用 抖音 通道" }, h(Check, { checked: form.douyin.enabled, onChange: (e) => setF("douyin.enabled", e.target.checked) })),
            h(Field, { label: "home 目录", hint: "~/.dsh/douyin-duty（含 chrome-profile / cookie）" },
              h("input", { className: "cqw-input cqw-wide", value: form.douyin.homeDir, onChange: (e) => setF("douyin.homeDir", e.target.value) })),
            h(Field, { label: "im-send 脚本覆盖", hint: "留空用包内置 douyin-send/im-send.mjs；仅特殊需要时填绝对路径" },
              h("input", { className: "cqw-input cqw-wide", value: form.douyin.imSend, onChange: (e) => setF("douyin.imSend", e.target.value) })),
            h(Field, { label: "浏览器", hint: "Chrome / Edge 可执行文件路径；留空自动找" },
              h("input", { className: "cqw-input cqw-wide", value: form.douyin.browser, onChange: (e) => setF("douyin.browser", e.target.value) })),
            h("div", { className: "cqw-actions" },
              h(Btn, { kind: "primary", onClick: save, disabled: busy === "save" }, busy === "save" ? "保存中…" : "保存"),
              h(Btn, { onClick: runDoctor, disabled: busy === "doctor" }, "浏览器检查（自检）")),
            globalMsg),
          h(DouyinBehaviorCard),
          h(DispatchCard, { channel: "douyin", scope: "channel" }),
          h("div", { style: { height: "1px" } })) : h("p", null, "配置读取中…");
      } else if (tab === "diary") {
        body = h(DiarySection);
      } else if (tab === "mood") {
        body = h(MoodSection);
      } else if (tab === "memory") {
        body = h(MemorySection);
      } else if (tab === "toutiao") {
        body = h(ToutiaoSection);
      } else if (tab === "env") {
        body = h("div", null,
          h("div", { className: "cqw-card" },
            h("h4", null, "环境体检（一键安装/修复）"),
            h("p", null, "换新电脑后点这里：体检逐项探测 DSH / SnowLuma / Chrome / TTS / ffmpeg / Node。Chrome、ffmpeg 这类公开包会自动装；SnowLuma 是第三方专有软件（EULA 禁止自动部署），装好后会给出完整配置步骤：官方渠道下载→扫码登录 QQ→启用 OneBot 3000/3001→回来体检→QQ 页签一键绑定。登录那步只能你本人做，其余自动接。还没装 SnowLuma？看下面「获取 SnowLuma」卡片：复制那段提示词发给任意 DSH 对话，AI 会带你下载安装；装完回 QQ 页签点「一键启动 SnowLuma」自动绑定。"),
            envReport ? h("div", { style: { marginTop: "10px", display: "flex", gap: "8px", flexWrap: "wrap" } },
              envReport.items.map((it, i) => {
                const cls = it.level === "ok" ? " ok" : (it.level === "warn" ? " warn" : " bad");
                const mark = it.level === "ok" ? "已就绪" : (it.level === "warn" ? "提醒" : "缺失");
                return h("span", { key: i, className: "cqw-dot" + cls, title: it.detail ? it.detail : "" }, h("i", null), `${it.label} ${mark}`);
              })) : null,
            h("div", { style: { marginTop: "10px", display: "flex", gap: "8px", flexWrap: "wrap" } },
              h(Btn, { onClick: runEnvCheck, disabled: ((__lv1) => { if (__lv1) return __lv1; return busy === "env-install"; })(busy === "env-check") }, busy === "env-check" ? "体检中…" : "环境体检"),
              h(Btn, { kind: "primary", onClick: () => runEnvInstall(false), disabled: ((__lv2) => { if (__lv2) return __lv2; return busy === "env-install"; })(busy === "env-check") }, busy === "env-install" ? "安装处理中…" : "一键安装 / 修复（预览）"),
              envLog.indexOf("dry-run") >= 0 ? h(Btn, { onClick: () => runEnvInstall(true), disabled: ((__lv3) => { if (__lv3) return __lv3; return busy === "env-install"; })(busy === "env-check") }, "确认执行安装") : null)),
          h("div", { className: "cqw-card", style: { borderLeft: "4px solid #4a7dff" } },
            h("h4", null, "获取 SnowLuma —— 复制下面的提示词发给对话"),
            h("p", null, "把下面这段提示词整段复制，发给任意 DSH 对话（新会话即可），AI 会一步步带你下载并安装 SnowLuma。下载必须由你亲手点击完成（EULA 不允许机器代下），其余步骤 AI 和一键启动会自动做完。"),
            h("div", { className: "cqw-log", style: { userSelect: "all", whiteSpace: "pre-wrap" } }, "帮我安装 SnowLuma（QQ 网关）：打开官方下载页 https://github.com/SnowLuma/SnowLuma/releases/latest ，让我下载 win-x64 完整版 zip 到「下载」或「桌面」文件夹，然后到设置 Channels 的 QQ 页签点「一键启动 SnowLuma」完成解压、启动、绑定。")),
          envLog ? h("div", { className: "cqw-log" }, envLog) : null);
      } else {
        // voice
        body = voiceForm ? h("div", null,
          h(EmotionCard, { styles: voiceOptions ? voiceOptions.styles : [] }),
          h("div", { className: "cqw-card" },
            h("h4", null, "语音通道（TTS → QQ 语音条）"),
            h("p", null, "合成走本地 TTS 服务（voxd 同款协议 /v1/speak/file）；发送走 OneBot record 段（SnowLuma 自动 SILK 转码）。语音只发给主人。"),
            h(Field, { label: "启用语音通道" }, h(Check, { checked: voiceForm.enabled, onChange: (e) => setV("enabled", e.target.checked) })),
            h(Field, { label: "本地 TTS 地址", hint: "local 路（默认 8765）" },
              h("input", { className: "cqw-input cqw-wide", value: voiceForm.localUrl, onChange: (e) => setV("localUrl", e.target.value) })),
            h(Field, { label: "云端 TTS 地址（可选）", hint: "cloud 路（默认 8767）；留空则禁用云路" },
              h("input", { className: "cqw-input cqw-wide", value: voiceForm.cloudUrl, onChange: (e) => setV("cloudUrl", e.target.value) })),
            h(Field, { label: "合成路线", hint: "local = 本地（默认）；cloud = 云端" },
              h("select", { className: "cqw-select", value: voiceForm.route, onChange: (e) => setV("route", e.target.value) },
                h("option", { value: "local" }, "local（本地）"),
                h("option", { value: "cloud" }, "cloud（云端）"))),
            h(Field, { label: "超时（毫秒）", hint: "合成请求的超时预算" },
              h("input", { className: "cqw-input", value: voiceForm.timeoutMs, onChange: (e) => setV("timeoutMs", e.target.value) })),
            h(Field, { label: "单条最大字数", hint: "超过就拒绝合成（防长文本卡死服务）" },
              h("input", { className: "cqw-input", value: voiceForm.maxChars, onChange: (e) => setV("maxChars", e.target.value) })),
            h(Field, { label: "音色 / 角色名", hint: "TTS 服务的 character 字段；从下拉选已装音色会自动填进来，也可手输任意角色名" },
              (() => {
                const opts = voiceOptions ? voiceOptions.voices : [];
                const cur = voiceForm.character ? String(voiceForm.character) : "";
                const inList = opts.some((vv) => vv.name === cur);
                return h("div", null,
                  opts.length > 0 ? h("select", { className: "cqw-select cqw-wide", value: inList ? cur : "", onChange: (e) => setV("character", e.target.value) },
                    inList ? null : h("option", { value: "" }, `${cur}（不在已装清单里，选一个覆盖）`),
                    opts.map((vv, i) => {
                      const secs = Number(vv.seconds) > 0 ? `（${vv.seconds.toFixed(2)}s 参考）` : "";
                      return h("option", { key: i, value: vv.name }, `${vv.name}${secs}`);
                    })) : null,
                  h("input", { className: "cqw-input" + (opts.length > 0 ? " cqw-wide" : ""), style: opts.length > 0 ? { marginTop: "6px" } : null, value: voiceForm.character, onChange: (e) => setV("character", e.target.value) }));
              })()),
            h(Field, { label: "语音情绪", hint: "选了情绪后合成会带对应的念法；第一项是原样念" },
              (() => {
                const styles = voiceOptions ? voiceOptions.styles : [];
                const curId = voiceForm.styleId ? String(voiceForm.styleId) : "";
                const cur = styles.find((s) => s.id === curId);
                const shown = cur ? cur.instructions : (voiceForm.styleInstructions ? String(voiceForm.styleInstructions) : "");
                return h("div", null,
                  h("select", { className: "cqw-select cqw-wide", value: curId, onChange: (e) => setV("styleId", e.target.value) },
                    h("option", { value: "" }, "不加情绪（原样念）"),
                    styles.map((s, i) => h("option", { key: i, value: s.id }, `${s.emoji} ${s.name}`))),
                  shown ? h("div", { className: "cqw-hint", style: { marginTop: "4px" } }, `会这样念：${shown}`) : null,
                  h("input", { className: "cqw-input cqw-wide", style: { marginTop: "6px" }, placeholder: "自定义情绪描述（填了优先用这个；清空则按上面选的内置情绪念）", value: voiceForm.styleInstructions, onChange: (e) => setV("styleInstructions", e.target.value) }));
              })()),
            h(Field, { label: "情绪跟随当前心情", hint: "开着且上面没选固定情绪时，合成会按「当前情绪」自动选念法；关掉就完全不加情绪" },
              h(Check, { checked: voiceForm.emotionFollow !== false, onChange: (e) => setV("emotionFollow", e.target.checked) })),
            h(Field, { label: "语音输出目录", hint: "合成音频的缓存目录；留空用默认（~/.dsh/surfcore/voice-tts）" },
              h("input", { className: "cqw-input cqw-wide", value: voiceForm.outDir, onChange: (e) => setV("outDir", e.target.value) })),
            h("div", { className: "cqw-actions" },
              h(Btn, { kind: "primary", onClick: saveVoice, disabled: busy === "save-voice" }, busy === "save-voice" ? "保存中…" : "保存"),
              h(Btn, { onClick: testTts, disabled: busy === "test-tts" }, busy === "test-tts" ? "合成中…" : "TTS 连通测试"),
              h(Btn, { onClick: testVoiceSend, disabled: busy === "test-voice-send" }, busy === "test-voice-send" ? "发送中…" : "语音发送测试（发给自己）")),
            voiceTts ? h("div", { className: "cqw-msg " + (voiceTts.ready === true ? "cqw-ok" : "cqw-err") },
              (() => {
                let tail = "";
                if (voiceTts.ready !== true) {
                  if (voiceTts.fix) tail = `\n→ ${voiceTts.fix}`;
                }
                return `${voiceTts.ready === true ? "✓" : "✗"} ${voiceTts.detail ? voiceTts.detail : ""}${tail}`;
              })()) : null,
            globalMsg)) : h("p", null, "配置读取中…");
      }

      const tabs = [
        ["overview", "总览"],
        ["qq", "QQ"],
        ["bili", "B站"],
        ["douyin", "抖音"],
        ["diary", "日记"],
        ["mood", "心情"],
        ["memory", "记忆"],
        ["toutiao", "头条"],
        ["voice", "语音"],
        ["env", "环境"],
      ];

      const onQrConfirmed = useCallback(() => {
        setMsg({ kind: "ok", text: "B站 账号已扫码绑定，凭据已写本地；正在刷新状态…" });
        load();
      }, [load]);

      return h("div", null,
        qrOpen ? h(BiliQrModal, { target: qrOpen, onClose: () => setQrOpen(""), onConfirmed: onQrConfirmed }) : null,
        h("div", { className: "cqw-app" },
        h("div", { className: "cqw-head" },
          h("h3", { className: "cqw-title" }, "Channels 通道设置",
            h("span", { className: "cqw-dots" },
              h(ChannelDot, { result: chResult("qq"), label: "QQ" }),
              h(ChannelDot, { result: chResult("bili"), label: "B站" }),
              h(ChannelDot, { result: chResult("douyin"), label: "抖音" }))),
          h("p", { className: "cqw-sub" }, "统一社交通道层：QQ（SnowLuma/OneBot）· B站（cookie 直连）· 抖音（浏览器自动化）· 语音（TTS → QQ 语音条）。配置统一落在 ~/.dsh/surfcore/channels.json")),
        h("div", { className: "cqw-tabs" },
          tabs.map(([id, label]) => h("button", { key: id, className: "cqw-tab" + (tab === id ? " on" : ""), onClick: () => setTab(id) }, label))),
          h("div", { className: "cqw-body" }, body)));
    }

    /**
     * 头条创作功能页（2026-12-08）：独立的 settings.section。
     * 通用能力（不限领域）由 toutiao_* 五个工具提供；本页展示工具清单、
     * 配图策略说明、发布前检查，并可一键复制「交给 agent 执行」的提示词。
     */
    function ToutiaoSection() {
      const [msg, setMsg] = useState({ kind: "", text: "" });
      const copy = (text) => {
        try {
          navigator.clipboard.writeText(text);
          setMsg({ kind: "ok", text: "提示词已复制，粘到对话里就能让我跑整条链路。" });
        } catch (e) {
          setMsg({ kind: "err", text: "复制失败，请手动选中文本复制。" });
        }
      };
      const tools = [
        ["toutiao_topics", "通用选题", "领域不限：科技/汽车/星座/情感/健康/美食…返回标题、切入角度、人群、痛点、钩子"],
        ["toutiao_outline", "写作蓝图", "标题备选、开头钩子、分段结构、结尾互动、配图建议、字数"],
        ["toutiao_checklist", "改稿清单", "标题/开头/结构/语言/深度/合规逐项自查"],
        ["toutiao_image_plan", "配图策略", "事实类→头条免费正版图库找图；玄学星座类→豆包/MiniMax 自生成图；图插在段落后、不堆积"],
        ["toutiao_publish", "一键发布", "填标题正文→自动插图（分散）→预览并发布→确认发布；内置本地图防重复"],
      ];
      const prompt = "帮我用头条工具写一篇内容：领域【填领域】、主题【填主题】。按 toutiao_topics 选题 → toutiao_outline 出蓝图 → 写稿 → toutiao_checklist 改稿 → toutiao_image_plan 定配图（事实类找真实合法图，玄学星座类用 doubao_paint 生图）→ toutiao_publish 发布。配图放在对应段落后、不要堆在一起，发完去作品管理页核验带图、无重复。";
      return h("div", { className: "cqw-app" },
        h("div", { className: "cqw-head" },
          h("h3", { className: "cqw-title" }, "头条创作（通用）"),
          h("p", { className: "cqw-sub" }, "不限金融领域：自动选题 · 写稿蓝图 · 改稿清单 · 配图策略 · 一键发布带图。工具由 agent 调用，本页是能力与用法说明。")),
        msg.text ? h("p", { className: "cqw-" + (msg.kind === "err" ? "err" : "hint") }, msg.text) : null,
        h("h4", null, "可用工具"),
        h("div", { className: "cqw-list" }, tools.map(([n, t, d]) =>
          h("div", { key: n, className: "cqw-kv" },
            h("span", null, t),
            h("span", { className: "cqw-mono", title: d }, n)))),
        h("h4", null, "配图规则"),
        h("p", { className: "cqw-hint" }, "事实类（新闻/科技/财经/健康）用真实合法图：头条免费正版图库，或明确可商用的免费图库，保留出处；玄学/星座/情感类与真实事件无关，可用豆包/MiniMax 生成无水印图。每张图插在对应段落后，按顺序分散，不堆在开头。"),
        h("h4", null, "发布前检查"),
        h("p", { className: "cqw-hint" }, "① mp.toutiao.com 已在弹窗浏览器登录过（没登录会提示扫码）；② 标题≤30字、无绝对化用语；③ 正文600-1200字、文末有风险/娱乐提示；④ 发布后到作品管理页看是否带图、有无重复。"),
        h("h4", null, "一键提示词"),
        h("textarea", { readOnly: true, value: prompt, style: { width: "100%", minHeight: "110px", marginTop: "6px" } }),
        h("button", { className: "cqw-btn", onClick: () => copy(prompt), style: { marginTop: "8px" } }, "复制提示词"));
    }

    const inject = ["slots"];
    const NS = "dsh-channels";

    function apply(ctx) {
      ctx.effect(
        () =>
          ctx.slots.inject("settings.section", () =>
            ctx.slots.register(
              { name: "settings.section", id: NS, order: 9, label: () => "Channels" },
              App,
            ),
            "dsh-channels: settings section",
          ),
        "dsh-channels: settings section",
      );
      // 头条创作不再单独占设置入口（2026-12-08）：已并入 Channels 的「头条」页签。
    }

    exports.apply = apply;
    exports.inject = inject;
    exports.ChannelsSection = App;
    exports.__test = { apiGet, apiPost, apiPut };
    return module.exports;
  },
});
