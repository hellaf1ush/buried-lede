import type { AppView, Health } from "../types";
import { Icon } from "../Icon";

export function Toast({ toast }: { toast: { message: string; key: number } | null }) {
  return (
    <div className={toast ? "toast show" : "toast"}>
      {toast && (
        <>
          <Icon name="check" /> {toast.message}
        </>
      )}
    </div>
  );
}

export function TopBar(props: {
  view: AppView;
  health: Health | null;
  adminAuthed: boolean;
  onWorkspace: () => void;
  onHistory: () => void;
  onConsole: () => void;
  onLogin: () => void;
  onLogout: () => void;
}) {
  return (
    <header className="topBar">
      <button className="brand" type="button" onClick={props.onWorkspace}>
        <span className="brandMark">
          <span className="bm">L</span>
        </span>
        <span className="name">
          <strong>Lede</strong>
          <small>字幕 · 生成报告</small>
        </span>
      </button>

      <nav className="topNav" aria-label="Primary">
        <button className={props.view === "workspace" ? "navItem active" : "navItem"} onClick={props.onWorkspace} type="button">
          <Icon name="workspace" /> 工作台
        </button>
        <button className={props.view === "history" ? "navItem active" : "navItem"} onClick={props.onHistory} type="button">
          <Icon name="history" /> 历史
        </button>
        <button className={props.view === "console" ? "navItem active" : "navItem"} onClick={props.onConsole} type="button">
          <Icon name="console" /> 控制台
        </button>
      </nav>

      <span className="spacer" />
      <span className="chip">
        <span className="dot" /> API {props.health?.ok ? "99.8%" : "..."}
      </span>
      <span className="chip">
        <span className="dot" /> Workers {props.health?.env ?? "local"}
      </span>
      <button className={props.adminAuthed ? "adminBtn live" : "adminBtn"} type="button" onClick={props.adminAuthed ? props.onLogout : props.onLogin}>
        <Icon name={props.adminAuthed ? "unlock" : "lock"} /> {props.adminAuthed ? "已登录" : "未登录"}
      </button>
    </header>
  );
}
