import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it } from "vitest";
import { useEngine } from "../stores/engine";
import { useSettings } from "../stores/settings";
import { App } from "./App";

describe("App shell", () => {
  beforeEach(() => {
    act(() =>
      useSettings.setState({ theme: "system", density: "comfortable", titleBar: "system" }),
    );
  });

  it("renders the layout regions", () => {
    render(<App />);
    expect(screen.getByRole("tablist", { name: "Open files" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Sidebar" })).toBeInTheDocument();
    expect(screen.getByRole("main")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Ready");
  });

  it.each(["custom", "system"] as const)(
    "keeps the menus and search on top and the tabs in a row above the file (%s title bar)",
    (titleBar) => {
      act(() => useSettings.setState({ titleBar }));
      render(<App />);
      const bar = within(screen.getByRole("banner"));
      expect(bar.getByRole("menubar", { name: "Menu bar" })).toBeInTheDocument();
      expect(bar.getByRole("combobox", { name: "Search commands" })).toBeInTheDocument();
      expect(bar.queryByRole("tablist")).not.toBeInTheDocument();
      expect(
        within(screen.getByRole("main")).getByRole("tablist", { name: "Open files" }),
      ).toBeInTheDocument();
    },
  );

  it("keeps the engine's version out of the status bar", () => {
    act(() => useEngine.setState({ version: "v1.5.6", error: null }));
    render(<App />);
    expect(screen.getByRole("status")).toHaveTextContent("Ready");
    expect(screen.getByRole("status")).not.toHaveTextContent("DuckDB");
  });

  it("shows the empty-state drop zone", () => {
    render(<App />);
    expect(
      screen.getByRole("heading", { name: "Drop a CSV, Parquet, JSON or Excel file" }),
    ).toBeInTheDocument();
    // The tab row's + and the drop zone's own button.
    const open = within(screen.getByRole("main")).getAllByRole("button", { name: /Open file/ });
    expect(open).toHaveLength(2);
    expect(open[1]).toHaveTextContent("Open file");
    expect(open[1]).toBeVisible();
    expect(screen.getByText("Files you open will show up here.")).toBeInTheDocument();
  });

  it("applies the theme to <html> and switches it from the status bar", async () => {
    const user = userEvent.setup();
    render(<App />);
    // jsdom has no matchMedia, so "system" resolves to light.
    expect(document.documentElement.dataset.theme).toBe("light");
    await user.click(screen.getByRole("button", { name: "Theme: follow system" }));
    expect(document.documentElement.dataset.theme).toBe("light");
    await user.click(screen.getByRole("button", { name: "Theme: light" }));
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(screen.getByRole("button", { name: "Theme: dark" })).toBeInTheDocument();
  });

  it("applies the density setting", () => {
    act(() => useSettings.setState({ density: "compact" }));
    render(<App />);
    expect(document.documentElement.dataset.density).toBe("compact");
  });
});
