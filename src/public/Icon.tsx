export type IconName =
  | "workspace" | "console" | "lock" | "unlock" | "chevron" | "chevronR" | "pulse" | "caption"
  | "storage" | "proxy" | "sequence" | "restore" | "spark" | "copy" | "download"
  | "history" | "jobs" | "events" | "settings" | "search" | "more" | "check" | "bulb" | "doc";

export function Icon({ name }: { name: IconName }) {
  const paths: Record<IconName, string> = {
    workspace: "M4 5h16v14H4z M8 9h8 M8 13h5",
    console: "M4 5h16v14H4z M7 9l3 3-3 3 M12 15h5",
    lock: "M7 10h10v9H7z M9 10V8a3 3 0 0 1 6 0v2",
    unlock: "M7 10h10v9H7z M9 10V8a3 3 0 0 1 5.5-1.7",
    chevron: "M8 10l4 4 4-4",
    chevronR: "M10 8l4 4-4 4",
    pulse: "M4 13h4l2-6 4 10 2-4h4",
    caption: "M4 6h16v12H4z M7 14h4 M13 14h4",
    storage: "M5 7c0-2 14-2 14 0v10c0 2-14 2-14 0z M5 12c0 2 14 2 14 0",
    proxy: "M7 12a5 5 0 0 1 10 0 M5 18h14 M12 12v6",
    sequence: "M7 7h10 M7 12h10 M7 17h10",
    restore: "M8 8H4V4 M5 9a7 7 0 1 1 1 8",
    spark: "M12 3l2 6 6 2-6 2-2 6-2-6-6-2 6-2z",
    copy: "M8 8h10v10H8z M6 16H4V4h12v2",
    download: "M12 4v10 M8 10l4 4 4-4 M5 19h14",
    history: "M4 12a8 8 0 1 0 2-5.3 M4 5v5h5 M12 8v5l3 2",
    jobs: "M5 5h14v14H5z M8 9h8 M8 13h8 M8 17h5",
    events: "M12 4v16 M6 8h12 M8 16h8",
    settings: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z M4 12h2 M18 12h2 M12 4v2 M12 18v2",
    search: "M10 17a7 7 0 1 1 5-2l5 5",
    more: "M6 12h.1 M12 12h.1 M18 12h.1",
    check: "M5 12l4 4 10-10",
    bulb: "M9 18h6 M10 21h4 M12 3a6 6 0 0 0-4 10c1 1 1 2 1 3h6c0-1 0-2 1-3a6 6 0 0 0-4-10z",
    doc: "M7 3h7l4 4v14H7z M14 3v4h4 M10 13h5 M10 16h5"
  };
  return (
    <svg className="ic" viewBox="0 0 24 24" aria-hidden="true">
      {paths[name].split(" M").map((segment, index) => (
        <path key={index} d={index === 0 ? segment : `M${segment}`} />
      ))}
    </svg>
  );
}
