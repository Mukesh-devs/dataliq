import type { ReactNode } from "react";
import { PanelBottom, PanelLeft, PanelRight } from "lucide-react";
import icon from "../../../assets/icon-small.svg";
import { modKey } from "../../lib/platform";
import { IconButton } from "../ui/Button";
import { WindowControls } from "./WindowControls";

interface TitleBarProps {
  /**
   * There's no system title bar above it, so this row is the window's title
   * bar: it starts with the app's icon, and its empty parts move the window
   * (a double click maximises it). The rest of the row is the same either way.
   */
  own: boolean;
  /** Draws the window's minimise, maximise and close buttons (own title bar, in the app). */
  controls?: boolean;
  /** The menu bar (Windows and Linux). */
  menu?: ReactNode;
  /** The search box (the command search), in the middle of the row. */
  search?: ReactNode;
  /** Which panels are shown, and toggling them. */
  panels?: { left: boolean; right: boolean; bottom: boolean };
  onTogglePanel?: (panel: "left" | "right" | "bottom") => void;
}

const PANELS = [
  { id: "left", icon: PanelLeft, name: "sidebar", key: "Ctrl+B" },
  { id: "bottom", icon: PanelBottom, name: "SQL panel", key: "Ctrl+J" },
  { id: "right", icon: PanelRight, name: "column profile", key: "Ctrl+Alt+B" },
] as const;

/** Moves the window when pressed (Tauri's drag regions); only where nothing else is. */
const DRAG = { "data-tauri-drag-region": "" };

/**
 * The window's top row, as in VS Code: the menus, the search in the middle
 * and the panel buttons (and the window's own, when there's no system title
 * bar). The file tabs are never here: they have their own row above the file.
 */
export function TitleBar({ own, controls, menu, search, panels, onTogglePanel }: TitleBarProps) {
  const drag = own ? DRAG : undefined;
  // Three columns so the search sits in the middle of the window: the sides
  // share the room equally but never get narrower than what's in them (the
  // menus, the window buttons); the search gives way first.
  return (
    <header
      {...drag}
      className="grid h-[var(--chrome-height)] shrink-0 grid-cols-[minmax(max-content,1fr)_minmax(0,30rem)_minmax(max-content,1fr)] items-center overflow-hidden border-b border-border bg-surface"
    >
      <div {...drag} className="flex h-full items-center pl-1">
        {own && (
          <span {...drag} className="grid h-full w-8 shrink-0 place-items-center">
            <img src={icon} alt="" className="pointer-events-none size-4" draggable={false} />
          </span>
        )}
        {menu}
        <div {...drag} className="h-full min-w-4 flex-1" />
      </div>
      {/* Its column stays, so the sides keep their places without a search. */}
      {search ?? <div {...drag} className="h-full" />}
      <div {...drag} className="flex h-full items-center justify-end pl-4">
        <div {...drag} className="h-full flex-1" />
        {panels && onTogglePanel && (
          <div className="ml-1 flex shrink-0 items-center" role="group" aria-label="Panels">
            {PANELS.map(({ id, icon: Icon, name, key }) => {
              const on = panels[id];
              return (
                <IconButton
                  key={id}
                  label={`${on ? "Hide" : "Show"} ${name} (${key.replace("Ctrl", modKey)})`}
                  aria-pressed={on}
                  onClick={() => onTogglePanel(id)}
                  className={on ? "text-fg" : "text-fg-subtle"}
                >
                  <Icon className="size-4" aria-hidden />
                </IconButton>
              );
            })}
          </div>
        )}
        {controls ? <WindowControls /> : <div className="w-2 shrink-0" />}
      </div>
    </header>
  );
}
