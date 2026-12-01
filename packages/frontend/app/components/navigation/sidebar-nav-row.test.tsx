import { cloneElement } from "react";

import { fireEvent, render, screen } from "@testing-library/react";
import { Sparkles } from "lucide-react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

const navigate = vi.hoisted(() => vi.fn());
vi.mock("react-router", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react-router")>()),
  useNavigate: () => navigate,
}));

const sidebar = vi.hoisted(() => ({
  current: null as null | {
    isMobile: boolean;
    setOpenMobile: (open: boolean) => void;
  },
}));
vi.mock("../ui/sidebar", () => ({
  SidebarMenuButton: ({
    children,
    asChild,
    isActive,
    ...props
  }: {
    children: React.ReactElement<Record<string, unknown>>;
    asChild?: boolean;
    isActive?: boolean;
  } & React.ButtonHTMLAttributes<HTMLButtonElement>) =>
    asChild ? (
      cloneElement(children, { ...props, "data-active": isActive })
    ) : (
      <button type="button" data-active={isActive} {...props}>
        {children}
      </button>
    ),
  useSidebarOptional: () => sidebar.current,
}));

import { SidebarNavRow } from "./sidebar-nav-row";

beforeEach(() => {
  navigate.mockReset();
  sidebar.current = { isMobile: false, setOpenMobile: vi.fn() };
});

function renderRow(
  props: Partial<React.ComponentProps<typeof SidebarNavRow>> = {},
) {
  return render(
    <MemoryRouter>
      <SidebarNavRow
        label="Knowledge"
        icon={Sparkles}
        isActive={false}
        to="/knowledge"
        {...props}
      />
    </MemoryRouter>,
  );
}

function link(): HTMLElement {
  return screen.getByRole("link", { name: "Knowledge" });
}

describe("a row with a destination", () => {
  it("is a real link to that destination", () => {
    renderRow();

    expect(link()).toHaveAttribute("href", "/knowledge");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("routes a plain click through the router", () => {
    renderRow();

    const notPrevented = fireEvent.click(link());

    expect(navigate).toHaveBeenCalledWith("/knowledge");
    // Prevented, so the browser does not also follow the href.
    expect(notPrevented).toBe(false);
  });

  it.each([
    ["Cmd", { metaKey: true }],
    ["Ctrl", { ctrlKey: true }],
    ["Shift", { shiftKey: true }],
    ["a middle button", { button: 1 }],
  ])("leaves a %s click to the browser", (_label, init) => {
    renderRow();

    const notPrevented = fireEvent.click(link(), init);

    expect(navigate).not.toHaveBeenCalled();
    expect(notPrevented).toBe(true);
  });

  it("closes the phone drawer after a plain click", () => {
    const setOpenMobile = vi.fn();
    sidebar.current = { isMobile: true, setOpenMobile };
    renderRow();

    fireEvent.click(link());

    expect(setOpenMobile).toHaveBeenCalledWith(false);
  });

  it("leaves the drawer alone on a wide screen", () => {
    const setOpenMobile = vi.fn();
    sidebar.current = { isMobile: false, setOpenMobile };
    renderRow();

    fireEvent.click(link());

    expect(setOpenMobile).not.toHaveBeenCalled();
  });

  it("marks the current page", () => {
    renderRow({ isActive: true });

    expect(link()).toHaveAttribute("aria-current", "page");
    expect(link()).toHaveAttribute("data-active", "true");
  });
});

describe("a row without a destination", () => {
  it("stays a button and runs its onClick", () => {
    const onClick = vi.fn();
    renderRow({ to: undefined, onClick });

    fireEvent.click(screen.getByRole("button", { name: "Knowledge" }));

    expect(onClick).toHaveBeenCalled();
    expect(screen.queryByRole("link")).toBeNull();
  });
});
